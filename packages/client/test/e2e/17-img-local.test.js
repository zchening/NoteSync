/**
 * e2e：图片双通道与失败切换（IMG-L 系列）—— 真浏览器
 *
 * 🔴 这一组存在的理由，是前三次报障都「修好了又复发」：
 *   v3.0.1 修懒加载、v3.2.4 修 CSP、2026-12 图床投递域解析到 Cloudflare 段
 *   国内手机直连拿不到字节。三次都改对了代码，三次都没有任何判据能抓住
 *   「用户其实看不到图」——因为旧判据全在比字符串（src 是不是那个域名、
 *   CSP 里有没有那一段），**没有一条去问浏览器"这张图到底渲染出来了吗"**。
 *
 *   所以本文件的判据一律是**行为级**：拿 `naturalWidth` 说话，
 *   拿 `.ns-img-fail` 的可见高度说话。字符串断言只留一条（CSP 不许收窄）。
 *
 * 三态契约（nodes.ts buildImg）：
 *   主 src 成功           → 正常图
 *   主 src 失败且有 backup → 自动换 backup（用户无感）
 *   两者都失败             → 可见占位（不再是零高度 + 1px 边框的"一条横线"）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHarness, openEditor, withTimeout } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WWW = resolve(HERE, '..', '..', '..', '..', 'www');

const h = installHarness(test, { dir: WWW });

/** 1x1 透明 PNG：能算出 naturalWidth=1，足以判"浏览器到底有没有拿到像素"。 */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');

const CLOUD_BAK = 'https://res.cloudinary.com/bjtest/image/upload/v1/notesync/bak.jpg';
const LOCAL_URL = '/api/img/' + 'a'.repeat(32) + '.jpg';

/** 让 file input 收到一张图（与 06-image 同法，避免两套造数方式漂移）。 */
async function attachImage(page) {
  await page.evaluate(async (dataB64) => {
    const bin = atob(dataB64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], '测试图片.png', { type: 'image/png' });
    const input = document.getElementById('nsUploadInput');
    if (!input) throw new Error('未找到 nsUploadInput');
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, PNG_B64);
}

/**
 * 装假后端。
 * @param {{local?: 'ok'|'404'|'500', cloud?: 'ok'|'500', cloudGet?: 'ok'|'404'}} mode
 */
async function installFakes(page, mode = {}) {
  const localMode = mode.local ?? 'ok';
  const cloudMode = mode.cloud ?? 'ok';
  const cloudGet = mode.cloudGet ?? 'ok';
  const cloudUrl = mode.cloudUrl ?? CLOUD_BAK;
  const seen = { localPost: 0, cloudPost: 0, localGet: 0, cloudGet: 0, localBytes: null };

  // 主通道：POST 写图 / GET 取图
  await page.route('**/api/img**', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      seen.localPost += 1;
      seen.localBytes = req.postDataBuffer();
      if (localMode === '500') {
        await route.fulfill({ status: 500, body: '{"error":"disk"}', contentType: 'application/json' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: LOCAL_URL, reused: false }),
      });
      return;
    }
    seen.localGet += 1;
    if (localMode === '404' || localMode === '500') {
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });

  // 备通道：Cloudinary 投递（GET 图片）
  await page.route('**/res.cloudinary.com/**', async (route) => {
    seen.cloudGet += 1;
    if (cloudGet === '404') {
      await route.fulfill({ status: 404, body: 'nope' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });

  // 备通道：Cloudinary 上传（POST）
  await page.route('**/api.cloudinary.com/**', async (route) => {
    seen.cloudPost += 1;
    if (cloudMode === '500') {
      await route.fulfill({ status: 500, body: '{"error":"boom"}', contentType: 'application/json' });
      return;
    }
    // 只回 secure_url —— 签名是否合规由 06-image 的 IMG-01 专钉，这里不重复
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ secure_url: cloudUrl }),
    });
  });

  // 仍然要给签发端点回一张合法票（客户端会先取票再直传）
  await page.route('**/api/upsign', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cloudName: 'bjtest',
        apiKey: 'k',
        timestamp: 1759600000,
        signature: 's',
        uploadPreset: 'p',
        folder: 'f',
      }),
    });
  });

  return seen;
}

const waitOk = (page) =>
  withTimeout(
    page.waitForFunction(() => document.querySelector('#uploadNote')?.dataset.kind === 'ok', { timeout: 15000 }),
    20000,
    '等上传成功提示',
  );

const imgInfo = (page) =>
  page.evaluate(() => {
    const fig = document.querySelector('.ns-img');
    const img = fig ? fig.querySelector('img') : null;
    const fail = fig ? fig.querySelector('.ns-img-fail') : null;
    return {
      hasFig: !!fig,
      broken: fig ? fig.classList.contains('ns-img-broken') : false,
      src: img ? img.getAttribute('src') : null,
      naturalWidth: img ? img.naturalWidth : -1,
      imgVisible: img ? img.getBoundingClientRect().height > 0 : false,
      failVisible: fail ? fail.getBoundingClientRect().height > 0 : false,
      failHeight: fail ? Math.round(fail.getBoundingClientRect().height) : 0,
    };
  });

test('IMG-L01 🔴 上传后真源 src 指同源 /api/img，备地址存进 imgBak', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il01', 'pw');
  try {
    const seen = await installFakes(page);
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    const doc = await page.evaluate(() => window.__NOTESYNC_DOC__());
    const blocks = (doc.blocks || []).filter((b) => b.t === 'img');
    assert.equal(blocks.length, 1, '真源应有一个 img 块，实际=' + JSON.stringify(doc.blocks));
    assert.match(
      String(blocks[0].src || ''),
      /^\/api\/img\/[a-f0-9]{32}\.jpg$/,
      'src 必须是同源相对路径（这是绕开第三方 CDN 的唯一办法），实际=' + blocks[0].src,
    );
    assert.equal(
      blocks[0].imgBak,
      CLOUD_BAK,
      '备地址必须存进真源，否则服务器挂了没有任何可切换的地址，备份等于没做',
    );
    assert.equal(seen.localPost, 1, '主通道应只写一次');
    assert.equal(seen.cloudPost, 1, '备通道应直传一次');
  } finally {
    await page.close();
  }
});

test('IMG-L02 🔴 图片必须真的渲染出像素（naturalWidth > 0，不是一条横线）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il02', 'pw');
  try {
    await installFakes(page);
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    await withTimeout(
      page.waitForFunction(() => {
        const img = document.querySelector('.ns-img img');
        return !!img && img.naturalWidth > 0;
      }, { timeout: 8000 }),
      12000,
      '等图片真的渲染',
    );
    const info = await imgInfo(page);
    assert.ok(
      String(info.src || '').startsWith('/api/img/'),
      '显示源必须走同源（第三方 CDN 是国内手机拿不到字节的根源），实际=' + info.src,
    );
    assert.ok(info.naturalWidth > 0, 'naturalWidth=' + info.naturalWidth + ' ⇒ 浏览器没拿到像素，用户看到的就是横线');
    assert.equal(info.broken, false, '加载成功时不该被标成失败态');
  } finally {
    await page.close();
  }
});

test('IMG-L03 🔴 主通道 404 → 自动切到 imgBak，图仍然可见（用户无感）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il03', 'pw');
  try {
    const seen = await installFakes(page, { local: '404' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    await withTimeout(
      page.waitForFunction(
        (bak) => {
          const img = document.querySelector('.ns-img img');
          return !!img && img.getAttribute('src') === bak && img.naturalWidth > 0;
        },
        CLOUD_BAK,
        { timeout: 8000 },
      ),
      12000,
      '等切换到备地址',
    );

    const info = await imgInfo(page);
    assert.equal(info.src, CLOUD_BAK, '主通道 404 后 src 应切到备地址，实际=' + info.src);
    assert.ok(info.naturalWidth > 0, '切到备地址后必须真的显示出来');
    assert.equal(seen.localGet > 0, true, '主通道应该被真的请求过（否则没验证到失败）');
    assert.equal(seen.cloudGet > 0, true, '备通道应该被真的请求过');
  } finally {
    await page.close();
  }
});

test('IMG-L04 🔴 切换只改 DOM，不许把真源 src 改写（否则一次抖动就永久降级）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il04', 'pw');
  try {
    await installFakes(page, { local: '404' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);
    await withTimeout(
      page.waitForFunction(
        (bak) => {
          const img = document.querySelector('.ns-img img');
          return !!img && img.getAttribute('src') === bak;
        },
        CLOUD_BAK,
        { timeout: 8000 },
      ),
      12000,
      '等切换到备地址',
    );

    const doc = await page.evaluate(() => window.__NOTESYNC_DOC__());
    const b = (doc.blocks || []).find((x) => x.t === 'img');
    assert.ok(b, '真源里应有 img 块');
    assert.match(
      String(b.src || ''),
      /^\/api\/img\//,
      '真源 src 被改成备地址了 —— 主通道恢复后这张图也回不去了，实际=' + b.src,
    );
  } finally {
    await page.close();
  }
});

test('IMG-L05 🔴 两个通道都失败 → 出现可见占位（不再是一条横线）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il05', 'pw');
  try {
    await installFakes(page, { local: '404', cloudGet: '404' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    await withTimeout(
      page.waitForFunction(() => {
        const f = document.querySelector('.ns-img-fail');
        return !!f && f.getBoundingClientRect().height > 8;
      }, { timeout: 10000 }),
      14000,
      '等失败占位出现',
    );
    const info = await imgInfo(page);
    assert.equal(info.failVisible, true, '两边都失败必须给用户看得见的原因');
    assert.ok(info.failHeight > 8, '占位高度必须可读（>8px），实际=' + info.failHeight);
    assert.equal(info.imgVisible, false, '失败时原 img 必须收起来，否则仍是那条 1px 边框');
  } finally {
    await page.close();
  }
});

test('IMG-L06 备通道 500 → 上传仍成功，imgBak 留空，主图正常显示', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il06', 'pw');
  try {
    await installFakes(page, { cloud: '500' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    const doc = await page.evaluate(() => window.__NOTESYNC_DOC__());
    const b = (doc.blocks || []).find((x) => x.t === 'img');
    assert.ok(b, '备通道失败不该影响主图插入');
    assert.equal(b.imgBak, undefined, '没备上就是没备上，不能编一个地址，实际=' + JSON.stringify(b.imgBak));
    await withTimeout(
      page.waitForFunction(() => {
        const img = document.querySelector('.ns-img img');
        return !!img && img.naturalWidth > 0;
      }, { timeout: 8000 }),
      12000,
      '主图应正常显示',
    );
  } finally {
    await page.close();
  }
});

test('IMG-L08 🔴 图床返回非预期域时，绝不写进备份地址', async () => {
  // 这个地址会写进真源，并在主地址失败时成为**用户可点的跳转目标**。
  // 响应被中间人改写、或云端异常返回时，不校验就等于在笔记里埋一个
  // 指向任意地址的链接（`javascript:` 形态最危险）。
  const page = await openEditor(h.browser(), h.baseUrl(), 'il08', 'pw');
  try {
    await installFakes(page, { cloudUrl: 'javascript:alert(1)' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    const doc = await page.evaluate(() => window.__NOTESYNC_DOC__());
    const b = (doc.blocks || []).find((x) => x.t === 'img');
    assert.ok(b, '主通道成功，图应该插进去');
    assert.equal(
      b.imgBak,
      undefined,
      '非预期域的地址被写进了 imgBak，实际=' + JSON.stringify(b.imgBak),
    );
  } finally {
    await page.close();
  }
});

test('IMG-L09 🔴 占位给出可点的自救入口，且 href 只认同源相对路径', async () => {
  // 🔴 范围说明（别把这条当"测过 javascript: 注入"）：
  //   恶意 imgBak 从**上传通道**进不来 —— upload.ts 有图床域前缀校验
  //   （IMG-L08 钉住）。能带畸形 imgBak 的只剩同步/历史数据，那条路径由
  //   nodes.ts 的 safeImgHref 兜（只放行同源相对路径与 http(s)）。
  //
  //   本条钉的是用户可见的那一面：两个地址都取不到时，占位必须给出
  //   **一个真正能点的入口**（而不是一段死文字），且链接形态必须是
  //   同源相对路径 —— 不是任意字符串。
  const page = await openEditor(h.browser(), h.baseUrl(), 'il09', 'pw');
  try {
    // 主地址 404 且无合法备地址 → 必走占位
    await installFakes(page, { local: '404', cloudUrl: '/api/img/' + 'e'.repeat(32) + '.jpg' });
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);
    await withTimeout(
      page.waitForFunction(() => {
        const f = document.querySelector('.ns-img-fail');
        return !!f && f.getBoundingClientRect().height > 8;
      }, { timeout: 10000 }),
      14000,
      '等失败占位出现',
    );
    const box = await page.evaluate(() => {
      const el = document.querySelector('.ns-img-fail');
      return {
        tag: el ? el.tagName : '',
        href: el ? el.getAttribute('href') : null,
        text: el ? el.textContent : '',
      };
    });
    assert.equal(box.tag, 'A', '占位必须可点（同源地址是合法的），实际 tag=' + box.tag);
    assert.match(
      String(box.href || ''),
      /^\/api\/img\/[a-z0-9]+\.(jpg|png|webp)$/,
      '占位链接只能是同源相对图片路径，实际=' + box.href,
    );
    assert.ok(box.text.includes('加载失败'), '占位文案应说明原因，实际=' + box.text);
  } finally {
    await page.close();
  }
});

test('IMG-L07 🔴 序列化往返：imgBak 必须原样活到重载之后', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'il07', 'pw');
  try {
    await installFakes(page);
    await page.click('.ns-editor');
    await attachImage(page);
    await waitOk(page);

    const before = await page.evaluate(() => window.__NOTESYNC_CANON__(window.__NOTESYNC_DOC__()));
    assert.ok(before.includes('imgBak'), 'canonical 里应该出现 imgBak，实际=' + before);

    await page.evaluate(() => window.__NOTESYNC_RELOAD_FROM_DOC__());
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => window.__NOTESYNC_CANON__(window.__NOTESYNC_DOC__()));
    assert.equal(after, before, `含 imgBak 的文档往返后不等。\n前=${before}\n后=${after}`);
    assert.ok(after.includes('imgBak'), '重载后 imgBak 丢了');
  } finally {
    await page.close();
  }
});
