/**
 * 服务端图片接口测试（IMGS 系列）—— 起真进程打真 HTTP
 *
 * 🔴 为什么图片要落到自己的服务器：图床投递域名（res.cloudinary.com）
 *   已解析到 Cloudflare 段，国内手机直连拿不到字节 ⇒ `<img>` 零高度 +
 *   1px 边框 = 一条横线。同源之后，链路里不再有第三方 CDN。
 *
 * 但"存自己服务器"会把四件事变成攻击面/事故面，本文件逐条钉住：
 *  1. **幂等**：同字节重复上传只占一份盘（否则用户重试几次就把盘塞满）
 *  2. **体积闸**：超限直接 413（否则有人塞 30MB 原图进来）
 *  3. **类型闸**：非 image/* 一律 415（否则可以当任意文件暂存盘用）
 *  4. **不可枚举**：文件名只认 32 位十六进制，路径穿越/任意读一律挡
 *  5. **304 生效**：ETag 不生效 ⇒ 每次打开笔记都全量重传，流量翻十倍
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'src', 'server.js');

let child = null;
let base = '';
let dataDir = '';

async function boot() {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-img-'));
  const wwwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-imgwww-'));
  fs.writeFileSync(path.join(wwwDir, 'index.html'), '<!doctype html><div id="app"></div>', 'utf8');
  const deployDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-imgdep-'));
  fs.mkdirSync(path.join(deployDir, 'apk'), { recursive: true });

  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      NS_BJ_PORT: String(port),
      NOTESYNC_BJ_DATA_DIR: dataDir,
      NOTESYNC_BJ_WWW: wwwDir,
      NOTESYNC_BJ_DEPLOY: deployDir,
      NS_BJ_VERSION: '9.9.9-test',
      NS_BJ_BUILD_DATE: '2026-10-05',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch {
      /* 还没起 */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server 未就绪');
}

test.before(boot);
test.after(() => {
  if (child) child.kill();
});

/** 一张最小的"真 JPEG"字节（SOI + 注释段 + EOI），用于判字节往返。 */
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  Buffer.from([0xff, 0xfe, 0x00, 0x08]),
  Buffer.from('ns-img-probe'),
  Buffer.from([0xff, 0xd9]),
]);

const sha32 = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 32);

test('IMGS-01 🔴 POST 图片 → 返回同源相对地址，且 GET 回来的字节完全一致', async () => {
  const r = await fetch(`${base}/api/img`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: JPEG,
  });
  assert.equal(r.status, 200, '写图应 200，实际 ' + r.status);
  const j = await r.json();
  assert.equal(typeof j.url, 'string');
  assert.match(
    j.url,
    /^\/api\/img\/[a-f0-9]{32}\.jpg$/,
    'URL 必须是同源相对路径且不可枚举，实际=' + j.url,
  );
  assert.equal(j.url, `/api/img/${sha32(JPEG)}.jpg`, '文件名应是内容 sha256 前 32 位（幂等的基础）');

  const g = await fetch(base + j.url);
  assert.equal(g.status, 200);
  const back = Buffer.from(await g.arrayBuffer());
  assert.equal(
    crypto.createHash('md5').update(back).digest('hex'),
    crypto.createHash('md5').update(JPEG).digest('hex'),
    '存回来的字节必须与上传字节 md5 相同（A 档承诺的"零质量变化"）',
  );
});

test('IMGS-02 🔴 同字节重复 POST → reused=true 且磁盘只有一份', async () => {
  const r = await fetch(`${base}/api/img`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: JPEG,
  });
  const j = await r.json();
  assert.equal(j.reused, true, '同内容应幂等命中，实际 reused=' + j.reused);
  const files = fs.readdirSync(path.join(dataDir, 'img')).filter((f) => f.endsWith('.jpg'));
  assert.equal(files.length, 1, '同字节重复上传不该产生第二份文件，实际=' + files.join(','));
});

test('IMGS-03 🔴 ETag 命中必须 304（否则每次打开笔记都全量重传）', async () => {
  const r = await fetch(`${base}/api/img`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: JPEG,
  });
  const { url } = await r.json();
  const first = await fetch(base + url);
  const etag = first.headers.get('etag');
  assert.ok(etag, '必须返回 ETag，否则无法 304');
  const cc = first.headers.get('cache-control') || '';
  assert.ok(/max-age=\d{6,}/.test(cc), 'Cache-Control 必须长缓存，实际=' + cc);
  assert.ok(/immutable/.test(cc), 'Cache-Control 必须带 immutable（内容哈希命名，永不变），实际=' + cc);

  const second = await fetch(base + url, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304, '带 ETag 复访必须 304，实际=' + second.status);
});

test('IMGS-04 不存在的图片 → 404 且是 JSON，绝不能回落成 index.html', async () => {
  const r = await fetch(`${base}/api/img/${'0'.repeat(32)}.jpg`);
  assert.equal(r.status, 404);
  const ct = r.headers.get('content-type') || '';
  assert.ok(/json/.test(ct), '必须是 JSON，实际 content-type=' + ct);
  const body = await r.text();
  assert.ok(
    !body.toLowerCase().includes('<html'),
    '回落到 HTML 会让 <img> 拿到一页 HTML（症状还是横线，且报错离真相极远）',
  );
});

test('IMGS-05 🔴 超过 1.5MB 必须 413', async () => {
  const big = Buffer.alloc(1.5 * 1024 * 1024 + 1024, 0x41);
  const r = await fetch(`${base}/api/img`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: big,
  });
  assert.equal(r.status, 413, '超大图必须挡，实际 ' + r.status);
});

test('IMGS-06 🔴 非图片 content-type 必须 415（否则成了任意文件暂存盘）', async () => {
  const r = await fetch(`${base}/api/img`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/html' },
    body: Buffer.from('<script>alert(1)</script>'),
  });
  assert.equal(r.status, 415, '非图片类型必须拒，实际 ' + r.status);
});

test('IMGS-07 文件名注入/路径穿越一律挡（不得读到 data 目录外的东西）', async () => {
  // 🔴 形状说明（实测踩过）：`/api/img/../../meta/x` 里两层 `..` 会把
  //   `/api/img` 整个消解掉，客户端与服务端都不会把它当图片路径 ——
  //   它落到 SPA 回落返回 index.html。**那不是穿越**，不必断言 400。
  //   真正要防的是「编码形态走到图片分支」和「读出 data 目录内容」：
  //   - `%2f` 在 pathname 里不被解码，会原样进到图片分支 → 必须被白名单挡
  //   - 任何一条都不许把笔记 JSON / 凭据哈希吐出来
  const probes = [
    { url: '/api/img/..%2f..%2fnotes.json', mustBlock: true },
    { url: '/api/img/../../meta/x', mustBlock: false },
    { url: '/api/img/' + 'z'.repeat(40) + '.jpg', mustBlock: true },
    { url: '/api/img/' + 'a'.repeat(32) + '..jpg', mustBlock: true },
  ];
  for (const { url, mustBlock } of probes) {
    const r = await fetch(base + url);
    if (mustBlock) {
      assert.ok(r.status === 400 || r.status === 404, `${url} 应被挡，实际 ${r.status}`);
    }
    const body = await r.text();
    assert.ok(!body.includes('"v":'), `${url} 疑似读到了笔记 JSON`);
    assert.ok(!/wkHash|kdf/.test(body), `${url} 疑似读到了凭据/信封字段`);
  }
});

test('IMGS-08 🔴 真实响应的 img-src 必须同时放行 self 与历史图的图床域', async () => {
  // 🔴 必须读**真实响应头**，不能 grep server.js 源码：
  //   源码改了拼接写法就会假红，而真正的风险（第二个 CSP 头覆盖、Caddy 层又加一份）
  //   只有看实际响应才发现。本项目 v3.1.5 就栽在"多份 CSP 按交集生效"。
  const r = await fetch(base + '/');
  const csp = r.headers.get('content-security-policy') || '';
  const m = /img-src ([^;]+)/.exec(csp);
  assert.ok(m, '响应头里没有 img-src。实际 CSP=' + JSON.stringify(csp));
  const v = m[1];
  assert.ok(v.includes("'self'"), 'img-src 必须含 self —— 新图走同源 /api/img，实际=' + v);
  assert.ok(
    v.includes('res.cloudinary.com'),
    'img-src 必须保留图床域 —— 历史图片仍是图床直链，收窄它们就全部变横线，实际=' + v,
  );
});

test('IMGS-09 🔴 CT 与内容不符时按内容定扩展名（否则长缓存会永久坏图）', async () => {
  // 客户端把 PNG 标成 image/jpeg 是很常见的（canvas / 系统相册回调都可能）。
  // 若信 CT 存成 .jpg、又以 image/jpeg 送出，配上 immutable 一年缓存，
  // 用户会**长期**看到一张打不开的图，而且 URL 已进真源，换不掉。
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const r = await fetch(base + '/api/img', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' }, // 故意谎报
    body: png,
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.match(j.url, /\.png$/, '内容是 PNG 就该存成 .png，实际=' + j.url);
  const g = await fetch(base + j.url);
  assert.equal(g.headers.get('content-type'), 'image/png', '送出的类型必须与内容一致');
  const back = Buffer.from(await g.arrayBuffer());
  assert.equal(back.subarray(1, 4).toString('hex'), '504e47', '回来的字节必须是 PNG');
});
