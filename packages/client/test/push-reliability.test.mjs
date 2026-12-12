/**
 * 推送可靠性判据（PUSHREL-* 系列）—— 2026-12-11 用户报障
 *
 * 症状：手机上编辑完立刻锁屏/切走，下次打开老弹「保留本机 / 使用云端」。
 *
 * 根因链（main.ts pagehide / client.ts push 已核实）：
 *   编辑 → 700ms 防抖 → push（普通 fetch）→ 锁屏后页面冻结 → fetch 被系统丢弃
 *   → 最后一段编辑只在本机草稿、云端还是旧版 → 下次打开裁决 conflict → 弹窗。
 *   弹 = 那段编辑真没到服务端（到了的话草稿=云端会静默清不弹）。
 *
 * 修复两条：
 *   ① push 的 POST 加 keepalive: true —— 页面卸载后浏览器仍把请求发完
 *     （信封几 KB，远小于 keepalive 的 64KB 上限）。
 *   ② visibilitychange → hidden 也抢推一次 —— 比 pagehide 更早触发且页面还活着，
 *     成功率更高。🔴 hidden 不是离开笔记：绝不能调 markJumped（返回键抑制标记，
 *     误打会破坏"冷启动自动跳回末篇"的判定）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '..', 'src');
const STRIP = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const client = STRIP(readFileSync(resolve(SRC, 'sync', 'client.ts'), 'utf8'));
const main = STRIP(readFileSync(resolve(SRC, 'main.ts'), 'utf8'));

test('PUSHREL-01: 笔记推送的 POST 带 keepalive（锁屏/杀进程后浏览器仍把请求发完）', () => {
  // 🔴 同形态调用有三处（GET 拉 ×2 + POST 推 ×1）。钉语义而不是钉行号：
  //   **凡是 POST 的笔记请求必须带 keepalive**；GET 是读操作，丢了重新拉，不约束。
  const calls = [...client.matchAll(
    /fetchTextWithTimeout\(`\/api\/note\/\$\{encodeURIComponent\(this\.d\.noteId\)\}`, \{[\s\S]{0,400}?\}\);/g,
  )];
  assert.ok(calls.length >= 3, `笔记 fetch 调用点应 ≥3，实得 ${calls.length}（结构变了先改判据再改码）`);
  const posts = calls.filter((m) => /method:\s*'POST'/.test(m[0]));
  assert.equal(posts.length, 1, `POST 调用点应恰 1 个，实得 ${posts.length}`);
  assert.match(posts[0][0], /keepalive:\s*true/, 'POST 推送必须带 keepalive: true');
});

test('PUSHREL-02: visibilitychange hidden 时抢推一次（草稿落盘 + flushPending）', () => {
  const handler = main.match(/hiddenHandler\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n  \};/);
  assert.ok(handler, '模块级 hiddenHandler 缺失');
  assert.match(handler[0], /flushDraftNow\(/, 'hidden 必须先抢落草稿');
  assert.match(handler[0], /flushPending\(\)/, 'hidden 必须抢推在途内容');
});

test('PUSHREL-03: hidden 处理器绝不能调 markJumped（hidden≠离开笔记）', () => {
  const handler = main.match(/hiddenHandler\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n  \};/);
  assert.ok(handler, '模块级 hiddenHandler 缺失');
  assert.doesNotMatch(handler[0], /markJumped/);
});

test('PUSHREL-04: hidden 处理器随笔记切换换绑（pagehide 同款事故：漏摘旧闭包）', () => {
  // v1.13.0 实锤过：不摘旧的会累积 listener、闭包持有已 stop 的旧 SyncClient
  assert.match(main, /prevHidden\s*=\s*hiddenHandler/);
  assert.match(main, /removeEventListener\('visibilitychange', prevHidden\)/);
  assert.match(main, /addEventListener\('visibilitychange', hiddenHandler\)/);
});

/* ================= PUSHREL-05 去抖上限（2026-12-12） ================= */

test('PUSHREL-05: 去抖必须有上限（连续打字不许无限顺延 → B 设备永远看不到）', () => {
  assert.match(client, /PUSH_MAX_WAIT_MS\s*=\s*\d+/, '必须有 PUSH_MAX_WAIT_MS 常量');
  const fn = client.match(/private schedulePush\(\): void \{[\s\S]*?\n  \}/);
  assert.ok(fn, 'schedulePush 缺失');
  // 🔴 判据钉语义不钉行号：定时器延迟必须由「上限剩余时间」参与计算，
  //   否则就是旧的纯重置语义（每次编辑把 700ms 重新计时，永远不会到点）。
  assert.match(fn[0], /PUSH_MAX_WAIT_MS/, 'schedulePush 必须用上限计算延迟');
  assert.match(fn[0], /pushDeadline/, 'schedulePush 必须记账"最晚什么时候必须推"');
});

test('PUSHREL-06: 回到前台也要补推一次（上次锁屏抢推被系统丢掉的那一段）', () => {
  const handler = main.match(/hiddenHandler\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n  \};/);
  assert.ok(handler, '模块级 hiddenHandler 缺失');
  // hidden 分支必须显式判 —— 它的另一支就是"回到前台"
  assert.match(handler[0], /visibilityState\s*===\s*'hidden'/, 'hidden 分支要显式判');
  // 🔴 判据钉"return 之后还有一次 flushPending"：只数总数的话，
  //   把 visible 分支删掉、把 hidden 里的调用写两遍也能骗绿。
  assert.match(
    handler[0],
    /return;[\s\S]{1,800}syncRef\?\.flushPending\(\)/,
    'return 之后（即回到前台）必须补推一次',
  );
  assert.doesNotMatch(handler[0], /markJumped/, 'visible 不是离开笔记，同样不许打跳转标记');
});
