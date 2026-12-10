/**
 * e2e：IME 门控在**真浏览器**里能不能接住"不派 composition 事件"的输入法
 * （SYNC-IME-BI-E 系列）
 *
 * 🔴 为什么还要一条 e2e（单测已经钉了"信号 → 门关"的因果）：
 *   单测用的是**假宿主**，它只能证明"函数被调到了"，
 *   证明不了两件在真机上才会出错的事：
 *     ① main.ts 是不是真的把门控 attach 到了 Lexical 的根元素上
 *        （attach 到 document 或挂错元素，composition 事件永远收不到）
 *     ② 浏览器派来的真的是 `InputEvent` 且 `inputType` 原样保留
 *        （不是所有输入路径都走自定义事件）
 *
 *   历史教训的形状就在这儿：移动端所有 IME 判据都从 `compositionstart` 开始，
 *   **输入形状决定了它能发现哪类 bug** —— 形状不对，测一辈子也测不出
 *   「PC 豆包只派 beforeinput」这一类。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHarness, openEditor } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WWW = resolve(HERE, '..', '..', '..', '..', 'www');

const h = installHarness(test, { dir: WWW });

const ime = (page) => page.evaluate(() => window.__NOTESYNC_IME__());

/** 在编辑器根上派一个真 InputEvent。 */
const fireBeforeInput = (page, inputType, extra = {}) =>
  page.evaluate(
    ({ it, ex }) => {
      const host = document.querySelector('.ns-editor');
      if (!host) throw new Error('未找到 .ns-editor（Lexical 根元素）');
      host.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: it,
          data: 'jin',
          bubbles: true,
          cancelable: true,
          ...ex,
        }),
      );
    },
    { it: inputType, ex: extra },
  );

test('SYNC-IME-BI-E01 🔴 真浏览器派 insertCompositionText → 门控立刻关闭', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'ime01', 'pw');
  try {
    await page.click('.ns-editor');
    const before = await ime(page);
    assert.ok(before, '门控钩子没挂上（__NOTESYNC_IME__ 返回 null）—— attach 可能没执行');

    await fireBeforeInput(page, 'insertCompositionText');

    const after = await ime(page);
    assert.equal(
      after.canEditTree,
      false,
      'insertCompositionText 已在真浏览器里派发，门控必须关闭；实际=' + JSON.stringify(after),
    );
    assert.equal(after.composeCooling, true, '应是「续冷却窗」生效，而不是别的信号碰巧挡住');
  } finally {
    await page.close();
  }
});

test('SYNC-IME-BI-E02 普通 insertText 不该关门（反向闸，防"一切都关"）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'ime02', 'pw');
  try {
    await page.click('.ns-editor');
    await fireBeforeInput(page, 'insertText');
    const st = await ime(page);
    // 只受 1.5s 打字活跃期约束：此刻 typingActive 为真，但**不是**组字冷却
    assert.equal(st.composeCooling, false, '普通插入不该触发组字冷却，实际=' + JSON.stringify(st));
  } finally {
    await page.close();
  }
});

test('SYNC-IME-BI-E03 组字信号停了之后，冷却窗口自己过期（不会永久关死）', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'ime03', 'pw');
  try {
    await page.click('.ns-editor');
    await fireBeforeInput(page, 'insertCompositionText');
    assert.equal((await ime(page)).composeCooling, true);
    // 冷却 4s：等 4.5s 再判（右界要跨过整段窗口，不是采样瞬时值）
    await page.waitForTimeout(4500);
    const st = await ime(page);
    assert.equal(st.composeCooling, false, '冷却没有自动过期 —— 同步会被永久推迟');
    assert.equal(st.canEditTree, true, '冷却过期后门必须开（下几轮轮询要能回灌）');
  } finally {
    await page.close();
  }
});
