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
