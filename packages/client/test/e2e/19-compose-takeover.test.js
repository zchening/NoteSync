/**
 * e2e：组字接管（takeover）不得把**拼音中间态**写进正文
 * （COMPOSE-TAKEOVER 系列）
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 🔴🔴🔴 用户报障（2026-12-10，第三次同样的症状，但根因与前两次都不同）：
 *   「PC 网页用豆包输入法打『这两个』，还在拼 zhe'liang'ge 的阶段，
 *    正文直接变成 zhe'liang'ge，后面全乱。」
 *
 * ── 真凶（用户 diag 截图 + 代码定位，不是推断）─────────────────────────────
 *   `main.ts` 的 onFlightI 里有这段：
 *     if (insertCompositionText && isComposing && ie.data.length >= 12) {
 *       applyCompositionTakeover(ie.data);   // 把 ie.data 直接写进 TextNode
 *     }
 *   它的原意是治 Android 的「语音口述长串被浏览器应用后文档腰斩」：
 *   长串 = 语音 = 已经是**汉字**，用完整串覆盖 DOM 是安全的。
 *
 *   但「长度 ≥12」这个判据**假定了长组字一定是语音**。PC 拼音同样能很长：
 *   `zhe'liang'ge` 恰好 13 字符 ⇒ 越过门槛 ⇒ 拼音被当正文写进模型。
 *   用户 diag 里两次 `wd:takeover d=13` 就是这个。
 *
 * ── 修法 ───────────────────────────────────────────────────────────────────
 *   判据从「长度」换成「形态」：**纯 ASCII 的组字串绝不接管**。
 *   语音 ASR 的 data 一定含汉字（非 ASCII）；拼音/英文中间态一定纯 ASCII。
 *   这条不需要新信号、不依赖事件时序，也不会误伤语音（语音串含汉字）。
 *
 * ── 判据纪律 ───────────────────────────────────────────────────────────────
 *   
 * 本文件钉的是**用户可见结果**：真源里有没有出现拼音串。不是"某个函数被调用"。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHarness, openEditor } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WWW = resolve(HERE, '..', '..', '..', '..', 'www');

const h = installHarness(test, { dir: WWW });

/** 派一个真实的组字 input 帧（与浏览器在输入法组字时派发的形状一致）。 */
const composeInput = (page, data) =>
  page.evaluate((d) => {
    const host = document.querySelector('.ns-editor');
    if (!host) throw new Error('未找到 .ns-editor');
    host.dispatchEvent(
      new InputEvent('input', {
        inputType: 'insertCompositionText',
        isComposing: true,
        data: d,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, data);

const docText = (page) => page.evaluate(() => JSON.stringify(window.__NOTESYNC_DOC__()));
const flight = (page) =>
  page.evaluate(() =>
    typeof window.__NOTESYNC_COMPOSE_TEST__?.flightLines === 'function'
      ? window.__NOTESYNC_COMPOSE_TEST__.flightLines().join('\n')
      : '',
  );

test('COMPOSE-TO-01 🔴 拼音中间态（zhe\'liang\'ge，13 字符）绝不能被写进真源', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'cto01', 'pw');
  try {
    await page.evaluate(() => localStorage.removeItem('notesync_bj_flight'));
    await page.click('.ns-editor');
    await page.keyboard.type('基线');
    const before = await docText(page);

    // 用户真实场景：三个音节连着打，长度越过 12 的门槛
    await composeInput(page, "zhe'liang'ge");
    await page.waitForTimeout(400);

    const after = await docText(page);
    assert.ok(
      !after.includes("zhe'liang'ge"),
      '拼音串被写进了真源 —— 这就是用户看到的「文字变成 zhe\'liang\'ge」。真源=' + after,
    );
    assert.equal(after, before, '纯拼音帧不该改变真源一个字');
  } finally {
    await page.close();
  }
});

test('COMPOSE-TO-02 反向闸：语音形态的长组字（含汉字）仍必须接管', async () => {
  // 🔴 这条防的是"为了修拼音把语音也一起关掉"。
  //   语音 ASR 的 data 是汉字，接管是它的原始用途（治 Android 文档腰斩）。
  //   🔴 v3.4.7：takeover 默认只在原生壳启用（PC 没有 InputConnection 腰斩问题），
  //   所以这里必须显式 setTakeover(true) 来模拟 Android 场景 —— 显式开比"依赖默认"
  //   更准确：这条判据要钉的是"语音能不能被接管"，不是"默认值是多少"。
  const page = await openEditor(h.browser(), h.baseUrl(), 'cto02', 'pw');
  try {
    await page.evaluate(() => localStorage.removeItem('notesync_bj_flight'));
    await page.evaluate(() => window.__NOTESYNC_COMPOSE_TEST__.setTakeover(true));
    await page.click('.ns-editor');
    const spoken = '今天天气不错我们出去走走吧好不好呀';
    await composeInput(page, spoken);
    await page.waitForFunction(
      (s) => JSON.stringify(window.__NOTESYNC_DOC__()).includes(s),
      spoken,
      { timeout: 5000 },
    );
    const f = await flight(page);
    assert.ok(
      /wd:takeover d=\d+/.test(f),
      '含汉字的长组字必须继续接管（语音场景），flight=' + f.slice(-300),
    );
  } finally {
    await page.close();
  }
});

test('COMPOSE-TO-04 🔴 PC 浏览器默认不接管（Android 的腰斩问题在 PC 不存在）', async () => {
  // 🔴 这条是 v3.4.7 的主修：takeover 是治 Android InputConnection 的，
  //   PC 浏览器没有那个问题，接管只会制造问题（两次实锤：zhe'liang'ge 13 字、
  //   de ming ming... 15 字）。
  //   注意**不加** setTakeover(true) —— 测的就是默认值。
  const page = await openEditor(h.browser(), h.baseUrl(), 'cto04', 'pw');
  try {
    await page.evaluate(() => localStorage.removeItem('notesync_bj_flight'));
    await page.click('.ns-editor');
    await page.keyboard.type('基线');
    const before = await docText(page);

    // 即使 data 含汉字（最"像语音"的形状），PC 默认也不接管
    await composeInput(page, '今天天气不错我们出去走走吧好不好呀');
    await page.waitForTimeout(400);

    assert.equal(await docText(page), before, 'PC 默认不该接管，真源不该被改动');
    const f = await flight(page);
    assert.ok(!/wd:takeover/.test(f), 'PC 默认路径不该出现 wd:takeover，flight=' + f.slice(-300));
  } finally {
    await page.close();
  }
});

test('COMPOSE-TO-05 🔴 含全角空格/标点的长拼音串也不得接管（非 ASCII ≠ 汉字）', async () => {
  // 🔴 v3.4.6 的判据是 `/[^\x00-\x7F]/`（任何非 ASCII），被全角空格 U+3000 绕过：
  //   豆包 PC 会吐 `de\u3000ming\u3000ming...` 这种带全角分隔的拼音串，
  //   于是 d=15 通过了检查 ⇒ 拼音进正文（用户第二次截图 wd:takeover d=15）。
  //   判据必须收到「真的含汉字」：CJK 统一表意文字。
  const page = await openEditor(h.browser(), h.baseUrl(), 'cto05', 'pw');
  try {
    await page.evaluate(() => localStorage.removeItem('notesync_bj_flight'));
    await page.evaluate(() => window.__NOTESYNC_COMPOSE_TEST__.setTakeover(true));
    await page.click('.ns-editor');
    await page.keyboard.type('基线');
    const before = await docText(page);

    const withFullWidth = 'de\u3000ming\u3000ming\u3000tian\u3000luan';
    await composeInput(page, withFullWidth);
    await page.waitForTimeout(400);

    assert.equal(await docText(page), before, '全角空格不是汉字，不该触发接管；真源=' + (await docText(page)));
  } finally {
    await page.close();
  }
});

test('COMPOSE-TO-03 短拼音（<12）本来就不接管，回归钉住', async () => {
  const page = await openEditor(h.browser(), h.baseUrl(), 'cto03', 'pw');
  try {
    await page.click('.ns-editor');
    await page.keyboard.type('基线');
    const before = await docText(page);
    await composeInput(page, 'zhe');
    await page.waitForTimeout(300);
    assert.equal(await docText(page), before, '短拼音不该改变真源');
  } finally {
    await page.close();
  }
});
