/**
 * 图片落地存储 —— 同源图片通道的服务端一半
 *
 * 🔴 为什么图片要存到自己的服务器（2026-12-10 第三次「一条横线」后定案）：
 *   图床的**投递**域（res.cloudinary.com）解析到 Cloudflare 104.16.x 段，
 *   国内手机直连拿不到字节；而**上传**域（api.cloudinary.com）走 AWS 能通。
 *   于是症状是「上传成功、图片看不到」，只有一条地址可切，无从挽回。
 *   同源之后，显示链路里不再有第三方 CDN —— CSP、证书、DNS、图床策略
 *   任何一侧变化都影响不到"能不能看"。
 *
 * 设计上刻意做的四个取舍：
 *  1. **不存 meta 明文**。备地址已经存在笔记真源（imgBak）里，
 *     服务端再存一份图片地址等于凭空多一份明文落盘，与"服务端不碰笔记内容"
 *     的零知识口径相悖。恢复线索在客户端，不在服务端。
 *  2. **内容哈希命名 + 幂等**。同一张图重传只占一份盘；文件名即内容指纹。
 *  3. **原子写**（临时文件 + rename）。半截文件配上 `immutable` 长缓存
 *     = 永久坏图，且浏览器一年内不会再来取。
 *  4. **只认 32 位十六进制**。文件名即白名单，路径穿越没有着力点。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** 单图上限。压缩后一般是 150~350KB，1.5MB 是"异常但不至于误伤"的位置。 */
export const IMG_MAX_BYTES = 1.5 * 1024 * 1024;

/**
 * 内容不可变 ⇒ 可以永久缓存。
 * 🔴 这一行是把月流量压到 GB 级的唯一原因：没有它，每次打开笔记都全量重传。
 */
export const IMG_CACHE = 'public, max-age=31536000, immutable';

/** 文件名白名单：32 位小写十六进制 + 允许的扩展名。也是防穿越的唯一入口。 */
export const IMG_NAME_RE = /^[a-f0-9]{32}\.(?:jpg|png|webp)$/;

/** 允许的入站类型 → 落盘扩展名。不在表里的一律 415（否则本接口成了任意文件暂存盘）。 */
const EXT_BY_MIME = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

const MIME_BY_EXT = new Map([
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
]);

export function extFromMime(ct) {
  // `Content-Type: image/jpeg; charset=...` 这种尾巴要削掉再查表。
  // `?? ''`：noUncheckedIndexedAccess 下 split()[0] 是 `string | undefined`
  const base = (String(ct || '').split(';')[0] ?? '').trim().toLowerCase();
  return EXT_BY_MIME.get(base) || '';
}

/**
 * 按**内容**判图片类型，返回扩展名（判不出返回空串）。
 *
 * 🔴 为什么不能只信 Content-Type：文件名是内容哈希、缓存又是 `immutable`
 *   一年 —— 一旦把 PNG 存成 `.jpg` 并以 `image/jpeg` 送出去，浏览器会
 *   一年内都拿这张打不开的图，而且换不掉（URL 已经写进笔记真源）。
 *   扩展名由字节决定，这条永久坏图的路就断了。
 */
export function sniffExt(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'png';
  }
  // RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return '';
}

export function mimeFromName(name) {
  const ext = name.slice(name.lastIndexOf('.') + 1);
  return MIME_BY_EXT.get(ext) || 'application/octet-stream';
}

export function hashName(buf, ext) {
  const h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  return `${h}.${ext}`;
}

/**
 * 清扫上次进程被杀/磁盘满留下的 `.tmp-*` 残档。
 *
 * 🔴 单图 1.5MB，残档不清会随每次故障累积；而它们永远没人读、也没人会想起来删。
 *   启动时扫一次是最便宜的兜底（正常路径已经会在失败时自己删）。
 */
export async function sweepTmp(imgDir) {
  let names;
  try {
    names = await fsp.readdir(imgDir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!name.startsWith('.tmp-')) continue;
    try {
      await fsp.unlink(path.join(imgDir, name));
      n += 1;
    } catch {
      /* 被占用就下次再清 */
    }
  }
  return n;
}

/**
 * 落盘（幂等 + 原子）。
 *
 * @returns {Promise<{name: string, reused: boolean}>}
 */
export async function saveImg(imgDir, buf, ext) {
  const name = hashName(buf, ext);
  const file = path.join(imgDir, name);

  // 已存在**且长度一致**才算命中。只比存在性不比长度，会让"上次写到一半"
  // 留下的残档永久占位（而它的名字已经等于这份内容的正确名字）。
  try {
    const st = await fsp.stat(file);
    if (st.size === buf.length) return { name, reused: true };
  } catch {
    /* 不存在，继续写 */
  }

  const tmp = path.join(
    imgDir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  // 🔴 writeFile 必须在 try 里：磁盘满（ENOSPC）时它会抛，而临时文件可能
  //   已经落了半截。不在这里删掉，每次失败再吃 1.5MB —— 越坏越写，越写越坏。
  try {
    await fsp.writeFile(tmp, buf);
  } catch (e) {
    try {
      await fsp.unlink(tmp);
    } catch {
      /* 没落盘就没得删 */
    }
    throw e;
  }
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    // 并发同字节上传：别人先写完了。让位并把临时文件收掉。
    try {
      await fsp.unlink(tmp);
    } catch {
      /* 临时文件可能已被别人清掉 */
    }
    try {
      const st = await fsp.stat(file);
      if (st.size === buf.length) return { name, reused: true };
    } catch {
      /* 落到下面抛出 */
    }
    throw e;
  }
  return { name, reused: false };
}
