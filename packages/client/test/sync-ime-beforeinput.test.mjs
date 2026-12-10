/**
 * 「PC 豆包输入法：打拼音时正文被整篇重建、拼音落成字母」判据
 * （SYNC-IME-BEFOREINPUT 系列）
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 🔴🔴🔴 用户报障（2026-12-10）：
 *   「PC 网页打开笔记，用豆包输入法打拼音，打『今天』还在拼 jin 的阶段，
 *    底下从『已同步』变成『保存中』，然后啪一下把字变成 jin，后面全乱。」
 *
 * ── 病根 ───────────────────────────────────────────────────────────────────
 *   `docToLexical()` 是 `root.clear()` + 整篇重建。Chrome 一旦发现正在组字的
 *   contenteditable 被整体替换，会**强制提交当前 composition** ⇒ 未上屏的拼音串
 *   `jin` 变成正文；随后按新内容重建 ⇒ 光标与行结构全乱。
 *
 *   而 ime-gate 的五个信号全都漏得掉：
 *     composing        ← compositionstart/end（输入法不派就漏）
 *     composeCooling   ← 由真实 compositionend 起算（不派就不起算）
 *     typingActive     ← 1.5s 时间窗（打完 jin 想一下 >1.5s 就过期）
 *     bulkActive       ← 本次编辑删 ≥8 字（正常打字不触发）
 *     lexicalComposing ← Lexical 自己也是靠 composition 事件，同源漏
 *   ⇒ **没有一条是「输入法正在组字」的结构痕迹**。
 *
 * ── 修法 ───────────────────────────────────────────────────────────────────
 *   把两条**只要在组字就必然派发**的信号接进门控，续 4 秒冷却窗：
 *     · `beforeinput` 的 `inputType === 'insertCompositionText'` / `'deleteCompositionText'`
 *     · `beforeinput` / `keydown` 的 `isComposing === true`
 *   刻意**不**设 `composing = true`：那个标志只能由 compositionend 复位，
 *   输入法不派 end 就会把门永久关死（症状是「同步再也不回灌」，比丢字更难查）。
 *   续冷却窗是自愈的 —— 组字停下 4 秒后自动开门。
 *
 * ── 判据纪律 ───────────────────────────────────────────────────────────────
 *   · 时间相关判据必须注入时钟（createImeGate 的第一个参数）。
 *   · **输入形状**是本组判据的重点：全程**不派 compositionstart**，
 *     只派 beforeinput/keydown —— 这才能发现"依赖 composition 事件"的整套漏判。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImeGate, COMPOSE_COOLDOWN_MS } from '../src/sync/ime-gate.ts';

/** 一张假宿主：把 addEventListener 的处理器抓出来，供判据直接调用。 */
function fakeHost() {
  const handlers = {};
  return {
    handlers,
    el: {
      addEventListener: (k, f) => {
        handlers[k] = f;
      },
      removeEventListener: () => undefined,
    },
  };
}

test('SYNC-IME-BI-01 🔴 attach 必须挂 beforeinput 与 keydown（组字的结构痕迹）', () => {
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);
  assert.ok(
    handlers['beforeinput'],
    '未挂 beforeinput —— 不派 compositionstart 的输入法（PC 豆包等）将完全绕过门控',
  );
  assert.ok(
    handlers['keydown'],
    '未挂 keydown —— 少一条兜底信号；KeyboardEvent.isComposing 是标准字段',
  );
});

test('SYNC-IME-BI-02 🔴 只派 beforeinput(insertCompositionText)、不派 compositionstart，门也必须关', () => {
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);

  // 用户在打 "jin" 的途中（此刻没有 compositionstart —— 这正是漏判的入口）
  t += 5000; // 先让 1.5s 打字活跃期过期，模拟"打完 jin 想了一下"
  assert.equal(gate.canEditTree(), true, '前置：没有任何组字痕迹时门应开着');

  handlers['beforeinput']({ inputType: 'insertCompositionText', isComposing: true });

  assert.equal(
    gate.canEditTree(),
    false,
    'insertCompositionText 已经是明确的组字痕迹，门必须关 —— 否则整篇重建会把拼音固化进正文',
  );
  assert.equal(gate.canApply(), false, 'canApply 也必须被这条挡住（它是更宽的那道门）');
});

test('SYNC-IME-BI-03 退格删拼音（deleteCompositionText）同样是组字痕迹', () => {
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);
  t += 5000;
  handlers['beforeinput']({ inputType: 'deleteCompositionText', isComposing: true });
  assert.equal(gate.canEditTree(), false, '删拼音也是组字中，不能当普通退格');
});

test('SYNC-IME-BI-04 keydown 的 isComposing 单独也能关门（最后一道兜底）', () => {
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);
  t += 5000;
  handlers['keydown']({ isComposing: true });
  assert.equal(gate.canEditTree(), false, 'KeyboardEvent.isComposing=true 时门必须关');
});

test('SYNC-IME-BI-05 🔴 组字停下后必须自愈放行（不能永久关死）', () => {
  // 🔴 这是本条修法最容易写坏的地方：把 composing 置 true 却没人置回 false，
  //   表现为"同步再也不回灌"，而用户只觉得"内容不更新了"，极难自查。
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);
  handlers['beforeinput']({ inputType: 'insertCompositionText', isComposing: true });
  assert.equal(gate.canEditTree(), false);
  t += COMPOSE_COOLDOWN_MS + 1;
  assert.equal(gate.canEditTree(), true, '冷却结束后必须自己开门（下几轮轮询会重试回灌）');
});

test('SYNC-IME-BI-06 普通打字（insertText）不得享受组字冷却（否则同步永久延迟）', () => {
  // 反向闸：如果把"所有 beforeinput"都当组字，键盘英文/数字输入会把门关 4 秒，
  // 同步看起来"永远在等"，那是把丢字换成延迟 —— 不算修好。
  let t = 1000;
  const gate = createImeGate(() => t);
  const { handlers, el } = fakeHost();
  gate.attach(el);
  t += 5000; // 1.5s 活跃期已过
  handlers['beforeinput']({ inputType: 'insertText', isComposing: false });
  assert.equal(
    gate.canEditTree(),
    true,
    '普通 insertText 只该受 1.5s 活跃期约束，不该套 4s 组字冷却',
  );
});
