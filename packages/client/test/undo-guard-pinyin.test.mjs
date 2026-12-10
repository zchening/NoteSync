/**
 * 撤稿守卫的「拼音峰值」判据（UNDO-PINYIN 系列）
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 🔴🔴🔴 第三次症状的真机制（2026-12-10 第三张 diag 截图）：
 *   109633 gate:withdraw withdraw 413->350 drop=63>61.9
 *   110841 tree:setdoc len=413          ← 把 413 回写回去
 *
 *   `WithdrawGuard.observe` 在组字期按「长度创新高」更新峰值快照：
 *     if (currentLen > peakLen) { peakLen = currentLen; peakDoc = exported; }
 *   豆包的拼音串**越来越长**（zhe'liang'ge 之后还有 de ming ming tian…），
 *   于是峰值帧恰好是**拼音串**。选字上屏后汉字更短 ⇒ drop 越过 15% 阈值
 *   ⇒ 判定「撤稿」⇒ 回写 peakDoc ⇒ **拼音被写回正文**。
 *
 *   移动端没事：逐音节上屏，拼音态从不成为峰值。
 *
 * ── 修法 ───────────────────────────────────────────────────────────────────
 *   峰值快照只接受「不含拼音尾巴」的帧。恢复的前置条件是 `peakDoc != null`，
 *   所以拼音帧一旦不进快照，就永远不会被回滚进正文。
 *   ⚠️ 真撤稿不受影响：真撤稿的峰值是组字**之前/之后**的汉字帧。
 *
 * ── 为什么是单测而不是 e2e ─────────────────────────────────────────────────
 *   这条判据的关键是「某一帧能不能成为峰值快照」。e2e 里合成事件不会真的
 *   改变文档，构造不出「峰值帧=拼音串」这个条件（试过一版，UNDO-G01 假绿、
 *   G02 假红，已删）。把判断放进 guard 之后，用纯逻辑判据直接驱动真实现。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { WithdrawGuard, looksLikePinyinTail } from '../src/sync/compose-guard.ts';

/** 造一个只含一段文本的 Doc。 */
const docWith = (text) => ({
  v: 1,
  blocks: [{ t: 'p', spans: [{ t: text, m: [] }] }],
});

test('UNDO-P01 looksLikePinyinTail：中文+拼音尾巴判 true，纯字母/汉字尾巴判 false', () => {
  // 🔴 真实场景的形状一定是「已有中文 + 末尾在拼拼音」。
  const zh = '今天天气不错'.repeat(6);
  assert.equal(looksLikePinyinTail(docWith(zh + "zhe'liang'ge")), true, '中文正文 + 分音节拼音尾巴');
  assert.equal(looksLikePinyinTail(docWith(zh + 'de\u3000ming\u3000ming')), true, '全角空格分隔');
  assert.equal(looksLikePinyinTail(docWith(zh + 'de ming ming tian')), true, '半角空格分隔');
  assert.equal(looksLikePinyinTail(docWith('我今天天气不错')), false, '汉字结尾不算拼音');
  assert.equal(looksLikePinyinTail(docWith('第1个a')), false, '单个尾字母不算拼音（词组正常输入）');
  // 纯英文/纯字母：无法与拼音区分，判 true。方向是**宁可少记峰值**
  // （英文输入本来不会塌方），也绝不把拼音回滚进正文。
  assert.equal(looksLikePinyinTail(docWith('hello world')), true, '纯英文按拼音处理（保守）');
  assert.equal(looksLikePinyinTail(docWith('z'.repeat(413))), true, '整篇纯字母也判拼音');
  assert.equal(looksLikePinyinTail(docWith('')), false, '空文档不算');
});

test('UNDO-P02 🔴 拼音形态的峰值帧不得成为恢复目标', () => {
  const g = new WithdrawGuard();
  // 组字开始：中文正文 + 末尾拼音，共 413 字
  const pinyinPeak = docWith('字'.repeat(401) + "zhe'liang'ge");
  g.observe(413, true, 400, pinyinPeak);
  // 选字上屏：汉字更短（350 字），掉 63 > 15%
  const d = g.observe(350, false, 413, docWith('字'.repeat(350)));
  assert.equal(
    d.restore,
    false,
    '拼音峰值被当成撤稿目标了 —— 回写它就是「正文变回拼音」。reason=' + d.reason,
  );
});

test('UNDO-P03 🔴 反向闸：汉字峰值仍必须被救回（真撤稿不能丢字）', () => {
  const g = new WithdrawGuard();
  g.observe(413, true, 400, docWith('字'.repeat(413)));
  const d = g.observe(350, false, 413, docWith('字'.repeat(350)));
  assert.equal(d.restore, true, '汉字峰值必须能被恢复，否则真塌方就没兜底了');
  assert.ok(d.doc, '恢复必须带上峰值文档');
  assert.equal(d.peakLen, 413, '恢复锚应是 413');
});

test('UNDO-P05 🔴 空段落里打拼音（整篇几乎无汉字）也必须挡住回滚', () => {
  // 🔴🔴 这条是 v3.4.8 栽的地方（第四张 diag 截图）：
  //   18669 cmp:start mb=0 len=0      ← 文档是空的
  //   21212 tree:frag dom=1[1]         ← 只有一个字符
  //   44757 gate:withdraw 164->102     ← 拼音峰值被回滚
  //   v3.4.8 加了「整篇须含汉字」的前提 ⇒ 这个形状直接漏判。
  const g = new WithdrawGuard();
  // 组字开始：整篇就是拼音（0 → 164）
  g.observe(164, true, 0, docWith("zhe'liang'ge"));
  // 选字上屏：汉字 102 字，掉 62 > 24.6
  const d = g.observe(102, false, 164, docWith('这两个'.repeat(34)));
  assert.equal(
    d.restore,
    false,
    '空段落打拼音时整篇没有汉字，仍然不许回滚拼音。reason=' + d.reason,
  );
});

test('UNDO-P06 反向闸：空段落里的汉字峰值仍必须被救回', () => {
  const g = new WithdrawGuard();
  g.observe(164, true, 0, docWith('字'.repeat(164)));
  const d = g.observe(102, false, 164, docWith('字'.repeat(102)));
  assert.equal(d.restore, true, '汉字峰值必须能恢复（真塌方兜底）');
  assert.equal(d.peakLen, 164);
});

test('UNDO-P04 组字中长度创新高但内容是拼音时，不推进峰值快照', () => {
  const g = new WithdrawGuard();
  g.observe(100, true, 90, docWith('字'.repeat(100))); // 汉字峰值 100
  // 拼音涨到 413（中文正文 + 末尾拼音）：不许顶掉汉字峰值
  g.observe(413, true, 100, docWith('字'.repeat(401) + "zhe'liang'ge"));
  // 组字结束仍掉字：应恢复的是 100 字的汉字帧，而不是 413 字的拼音帧
  const d = g.observe(50, false, 413, docWith('字'.repeat(50)));
  assert.equal(d.restore, true, '掉字必须被救');
  assert.equal(d.peakLen, 100, '恢复锚应停在最后一个汉字帧（100），实际=' + d.peakLen);
  assert.ok(
    String(JSON.stringify(d.doc ?? '')).includes('字'),
    '恢复目标必须是汉字帧，不能是拼音帧',
  );
});
