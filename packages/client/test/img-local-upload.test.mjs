/**
 * 图片双通道上传的编排单测（UPLOAD-L 系列）
 *
 * 🔴 判据为什么落在这个模块：`upload.ts` 顶层 import Lexical，
 *   在 node 里一加载就碰 DOM，测不了行为。把**编排**（谁先谁后、失败怎么降级、
 *   超时多久）抽成零依赖的 `dual-upload.ts`，判据才能直接驱动真代码，
 *   而不是在测试里手抄一份"我以为的逻辑"——手抄的那份永远绿。
 *
 * 编排的四条硬承诺（对应四条判据）：
 *  1. 主通道成功才算成功（主挂了整张图就不插，别插一条横线进去）
 *  2. 备通道失败/超时**不阻塞**用户（备份是冗余，不是前置条件）
 *  3. 两个请求**并行**发（串行会让用户多等一个 Cloudinary 往返）
 *  4. 备通道超时 6s（2026-12-10 用户拍板：冗余比那 3 秒值钱）
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { dualUpload, BACKUP_TIMEOUT_MS } from '../src/image/dual-upload.ts';

const BLOB = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('UPLOAD-L1 两通道都成功 → src 取主、backup 取备', async () => {
  const r = await dualUpload(BLOB, {
    postLocal: async () => '/api/img/abc.jpg',
    postCloud: async () => 'https://res.cloudinary.com/x/y.jpg',
  });
  assert.deepEqual(r, {
    src: '/api/img/abc.jpg',
    backup: 'https://res.cloudinary.com/x/y.jpg',
  });
});

test('UPLOAD-L2 🔴 主通道失败 → 整体失败（绝不插一条注定横线的图）', async () => {
  await assert.rejects(
    () =>
      dualUpload(BLOB, {
        postLocal: async () => {
          throw new Error('磁盘满');
        },
        postCloud: async () => 'https://res.cloudinary.com/x/y.jpg',
      }),
    /磁盘满/,
  );
});

test('UPLOAD-L3 备通道失败 → 仍然成功，backup 为空串（有主图，只是没冗余）', async () => {
  const r = await dualUpload(BLOB, {
    postLocal: async () => '/api/img/abc.jpg',
    postCloud: async () => {
      throw new Error('云端 500');
    },
  });
  assert.equal(r.src, '/api/img/abc.jpg');
  assert.equal(r.backup, '', '备通道挂了就是没备份，不能编一个地址出来');
});

test('UPLOAD-L4 🔴 备通道超时 → 不拖住用户，按无备份成功返回', async () => {
  const t0 = Date.now();
  const r = await dualUpload(BLOB, {
    postLocal: async () => '/api/img/abc.jpg',
    postCloud: async () => {
      await tick(2000);
      return 'https://res.cloudinary.com/x/y.jpg';
    },
    timeoutMs: 60,
  });
  assert.equal(r.src, '/api/img/abc.jpg');
  assert.equal(r.backup, '');
  assert.ok(Date.now() - t0 < 1000, '超时后必须立刻返回，实际等了 ' + (Date.now() - t0) + 'ms');
});

test('UPLOAD-L5 🔴 两个请求必须并行发（总耗时≈较慢那个，不是两者之和）', async () => {
  const t0 = Date.now();
  await dualUpload(BLOB, {
    postLocal: async () => {
      await tick(150);
      return '/api/img/abc.jpg';
    },
    postCloud: async () => {
      await tick(150);
      return 'https://res.cloudinary.com/x/y.jpg';
    },
    timeoutMs: 5000,
  });
  const cost = Date.now() - t0;
  assert.ok(cost < 280, '串行会 ≈300ms，并行应 ≈150ms，实际 ' + cost + 'ms');
});

test('UPLOAD-L6 备通道超时常量必须是 6 秒（用户 2026-12-10 拍板）', () => {
  assert.equal(BACKUP_TIMEOUT_MS, 6000, '用户明确按 6 秒出，改成 3 秒要重新拍板');
});

test('UPLOAD-L7 🔴 备通道超时后迟到的失败不得炸成 unhandledRejection', async () => {
  // 🔴 上一版这条是恒真的：断言 `r.backup === ''`，而 `r` 是 return 出来的
  //   字面量，迟到的 then 根本改不到它 —— 怎么写都绿。
  //   真正会出事的形态是：主通道先失败提前抛出，备通道的 rejection 没人接，
  //   Node 会把它当 unhandledRejection（默认直接终止进程）。
  const seen = [];
  const onUnhandled = (e) => seen.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const r = await dualUpload(BLOB, {
      postLocal: async () => '/api/img/abc.jpg',
      postCloud: async () => {
        await tick(120);
        throw new Error('迟到的备通道失败');
      },
      timeoutMs: 30,
    });
    assert.equal(r.backup, '');
    await tick(260); // 让迟到的 rejection 落地
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(seen, [], '迟到的备通道失败没人接 —— 会变成 unhandledRejection');
});
