/**
 * e2e 29：离线草稿全链路 —— **静默恢复**（2026-12-12 用户拍板）
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 这一版钉的是**行为反转**，不是补丁
 * ══════════════════════════════════════════════════════════════════════════
 *
 * 用户原话（2026-12-12）：「动不动就弹出来一个干扰我，让我点，太麻烦了。
 * 我要的是 A 设备输入的文字自动同步到 B 设备。」
 *
 * 旧行为（v3.1.1 ~ v3.4.10）：推送没确认成功 ⇒ 草稿残留 ⇒ 下次打开弹
 * 「检测到同步冲突 / 保留本机 / 使用云端」，**逼用户裁决他自己的字**。
 * 手机上「打完字就锁屏」是常态，于是几乎每次打开都被问一遍。
 *
 * 新行为（本文件钉的）：
 *   · 草稿一定是**本机用户自己敲的**，默认本机优先、自动装回编辑器、自动推；
 *   · 草稿条 `#draftBar` **永不因草稿显示**（只在真冲突 = 两台设备改同一处时才用）；
 *   · 用户全程零点击，内容自己回来、自己上云、换设备拿得到。
 *
 * 🔴 判据一律查**用户可见终态**：条显不显、正文里有没有那段字、云端（换设备）
 *   拿没拿到、被覆盖的旧版能不能从历史快照找回 —— 不查任何内部状态。
 * 🔴 「应有」必须配「不应有」：内容回来 + 条**不出现**，两条都要断。
 * 🔴 变异验证：把 main.ts 的静默采纳改回 `showDraftBar(name)` ⇒ E1/E2 必须红
 *   （条可见、正文等不到）；把 `PUSH_MAX_WAIT_MS` 去掉 ⇒ S5-N5b 必须红。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installHarness, openEditor, withTimeout } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..', '..');
const WWW = join(ROOT, 'www');

const PASS = '测试口令';

const h = installHarness(test, { dir: WWW });

// 🔴 多设备竞争构造：每次导航前清掉本机离线缓存键 —— 模拟「另一台设备覆盖了云端、
//   本机缓存不可用（清数据/换浏览器），只剩一份未上云的离线草稿」。此后 unlock 走
//   在线拉取，开篇内容=云端版，草稿（含离线段）与开篇不一致 ⇒ 正是旧版弹条的场景。
//   🔴 这个构造是**故意让 base 不等于草稿祖先**的最坏情况：静默采纳必须仍能保住本机内容。
h.addInitScript(() => {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('notesync_bj_cache_')) localStorage.removeItem(k);
    }
  } catch { /* 环境不具备就算了 */ }
});

/**
 * 🔴🔴 「这卡/这个状态**曾经**出现过吗」—— 采样抓不到的瞬时闪现也得抓到。
 *
 * 起因（2026-12-12 变异实测）：把静默采纳改回"先弹卡再采纳"，条只显示了一帧就被
 * 紧随的 onSnapshot 收掉 —— 每 250ms 采样一次的循环漏掉它，判据**假绿**。
 * 行为级判据必须记录**全过程**，不是快照。
 *   · `barEverShown`：`#draftBar` 的 class 里 hidden 一旦被摘掉就置真（永不回退）；
 *   · `statesSeen`：底栏 `data-sync-state` 的所有取值（草稿采纳不该产生 conflict）。
 */
h.addInitScript(() => {
  window.__NS_BAR_EVER_SHOWN__ = false;
  window.__NS_STATES_SEEN__ = [];
  const noteState = () => {
    const sh = document.getElementById('shell');
    const st = sh && sh.dataset ? sh.dataset.syncState : undefined;
    if (st && window.__NS_STATES_SEEN__.indexOf(st) < 0) window.__NS_STATES_SEEN__.push(st);
  };
  const noteBar = (el) => {
    if (!el || el.nodeType !== 1) return;
    if (el.id === 'draftBar' && !el.classList.contains('hidden')) window.__NS_BAR_EVER_SHOWN__ = true;
    const inner = el.querySelector ? el.querySelector('#draftBar') : null;
    if (inner && !inner.classList.contains('hidden')) window.__NS_BAR_EVER_SHOWN__ = true;
  };
  const mo = new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === 'attributes') {
        if (r.target && r.target.id === 'draftBar' && !r.target.classList.contains('hidden')) {
          window.__NS_BAR_EVER_SHOWN__ = true;
        }
        noteState();
      } else {
        for (const n of r.addedNodes) noteBar(n);
      }
    }
  });
  window.__NS_MO_ERR__ = '';
  try {
    mo.observe(document, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-sync-state'],
    });
    window.__NS_MO_OK__ = true;
  } catch (e) {
    window.__NS_MO_ERR__ = String(e && e.message ? e.message : e);
    window.__NS_MO_OK__ = false;
  }
});

/** 等底栏状态落到某个值（#shell 的 data-sync-state，与 03-sync 同款）。 */
async function waitSyncState(page, want, ms = 15_000) {
  await withTimeout(
    page.waitForFunction((w) => document.querySelector('#shell')?.dataset.syncState === w, want, { timeout: ms }),
    ms + 5_000,
    `等同步状态 ${want}`,
  );
}

/** 草稿记录在不在盘上（localStorage，按笔记名隔离 —— draft.ts draftKeyOf 的形状）。 */
const hasDraftKey = (page, note) =>
  page.evaluate((n) => localStorage.getItem('notesync_bj_draft_' + n) !== null, note);

function waitDraftKey(page, note, want) {
  const cond = want
    ? (n) => localStorage.getItem('notesync_bj_draft_' + n) !== null
    : (n) => localStorage.getItem('notesync_bj_draft_' + n) === null;
  return withTimeout(
    page.waitForFunction(cond, note, { timeout: 8_000 }).then(() => true).catch(() => false),
    10_000,
    `等草稿记录${want ? '出现' : '消失'}（${note}）`,
  );
}

/**
 * 🔴🔴 「草稿裁决条不许出现」—— 本文件最重要的一条「不应有」。
 *
 * 判据必须**行为级**（`isVisible`）而不是源码顺序级：
 *   · 只查 class 的话，将来任何 CSS 改动让条漏出来都发现不了；
 *   · 只查一次的话，restore 是 unlock 之后的异步链，可能晚 1~2 秒才弹 —— 会假绿。
 * 所以这里给一个**真实观察窗**（轮询 2.5 秒），窗内任何一刻可见都算失败。
 */
/**
 * 🔴🔴 草稿裁决卡**不许出现**（用户 2026-12-12 拍板）。
 *
 * 判据分工（别指望一条判据吃两个形态）：
 *   · 本函数 = **行为级**：抓"卡持续可见"（真的弹出来让用户点）。
 *     记录靠 init script 的 MutationObserver（`#draftBar` 的 hidden 一旦被摘就置真），
 *     所以一帧闪现也会被记到 —— 但有个边界要知道：
 *     🔴 MutationObserver 回调是**批处理**的，回调里读的是 target 的**当前** class；
 *       若"显 → 隐"落在同一批记录里，读到的仍是 hidden ⇒ 抓不到。
 *       那个形态由 `draft-wiring` 的 WIRE-03（源码结构级，钉"冲突分支里不许调
 *       showConflictBar/showDraftBar"）兜住。变异实测过：只靠本函数会假绿。
 *   · 顺带断"不许进 conflict 态"：草稿采纳是合并前的事，真冲突只能来自另一端改同一处。
 */
async function assertDraftBarNeverShown(page, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < 2_500) {
    const shown = await page.evaluate(() => ({
      ever: window.__NS_BAR_EVER_SHOWN__ === true,
      states: (window.__NS_STATES_SEEN__ ?? []).join(','),
    }));
    if (shown.ever) {
      const diag = await page.evaluate(() => ({
        barText: document.getElementById('draftBar')?.textContent?.replace(/\s+/g, ' ').slice(0, 60) ?? '',
        states: (window.__NS_STATES_SEEN__ ?? []).join(','),
      }));
      assert.fail(`${label}: 草稿裁决卡出现过（哪怕一帧），${JSON.stringify(diag)}`);
    }
    if (shown.states.split(',').includes('conflict')) {
      assert.fail(`${label}: 打开笔记时不该进入 conflict 态（草稿采纳不该制造冲突），实得 states=${shown.states}`);
    }
    await page.waitForTimeout(250);
  }
}

/** 🔴 等"推送真的落云"：node 侧轮询内存 API（03-sync E2E-S5 同款）。
 *   idle 不可区分"初拉的 idle"（新笔记初拉也回 idle，与推送成功同值）。 */
async function waitCloud(note) {
  const until = Date.now() + 15_000;
  for (;;) {
    if (h.api.notes.get(note) !== undefined) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** 当前真源拼成的纯文本（生产代码暴露的正式接口）。 */
const docText = (page) =>
  page.evaluate(() => {
    const d = window.__NOTESYNC_DOC__();
    return (d?.blocks ?? []).map((b) => (b.spans ?? []).map((s) => s.t).join('')).join('');
  });

/** 等编辑器正文里出现某段字（本篇判据的"用户看见什么"主入口）。 */
function waitText(page, want, ms = 12_000) {
  return withTimeout(
    page.waitForFunction((s) => {
      const d = window.__NOTESYNC_DOC__();
      const txt = (d?.blocks ?? []).map((b) => (b.spans ?? []).map((x) => x.t).join('')).join('');
      return txt.includes(s);
    }, want, { timeout: ms }),
    ms + 3_000,
    `等正文出现「${want}」`,
  );
}

/**
 * 🔴 断 POST 保 GET：只拦**这一篇**笔记的推送（POST /api/note/<id>）。
 *
 * 🔴🔴 v3.4.10 起"断推"必须走 **harness 服务端故障注入**（h.blockPush）：
 *   推送带 keepalive（PUSHREL-01）后有两层拦截全部失效（实测）——
 *   ① page.route：页面卸载瞬间的抢推请求由浏览器网络栈接管，route 拦不到；
 *   ② JS 层 fetch mock：页面一卸载 JS 全销毁，在途请求照样直达。
 *   唯一可靠的拦截层是**服务端本身**（503 = 客户端 network-fail 分支，
 *   与真实断网/服务不可用同一形状）。GET / claim / SSE 全不受影响。
 */
async function blockPush(page, note) {
  void page;
  h.blockPush(note);
}
const unblockPush = (page, note) => { void page; h.unblockPush(note); };

/** reload 后不输口令直接等编辑器回来（同 context 记忆解锁）。 */
async function waitEditorBack(page) {
  await withTimeout(
    page.waitForFunction(() => !!window.__NOTESYNC_EDITOR__, null, { timeout: 20_000 }),
    25_000,
    'reload 后等编辑器挂载（记忆解锁）',
  );
}

/* ============ DRAFT-E1 断推 → 重开：零点击、内容自己回来、自己上云 ============ */

test('DRAFT-E1 🔴 断推打字→重开自动装回草稿（不弹任何条）→自动推上云→换设备拿得到', async () => {
  const NOTE = 'e2e-draft1';
  const OFFLINE = '离线草稿XYZ';
  const page = await openEditor(h.browser(), h.baseUrl(), NOTE, PASS);
  try {
    // ① 基线内容正常推上云（🔴 轮询等真落云：idle 不可区分"初拉的 idle"）
    await page.click('#editor-host');
    await page.keyboard.type('基线内容');
    assert.equal(await waitCloud(NOTE), true, '基线内容应已推上云（内存 API 收到密文）');
    assert.equal(await hasDraftKey(page, NOTE), false, '正常推送后不应有草稿残留');

    // ② 只断推送：再打一段 —— 每键都该记进草稿
    await blockPush(page, NOTE);
    await page.keyboard.type(OFFLINE);
    await waitText(page, OFFLINE, 10_000);
    assert.equal(await waitDraftKey(page, NOTE, true), true, '🔴 推不上去的内容必须已经落进离线草稿');

    // ③ 刷新重开（同 context 记忆解锁）—— init script 已清缓存 ⇒ 开篇=云端版，
    //    草稿与开篇不一致。旧版这里必弹条；新版必须**静默把草稿装回编辑器**。
    await page.reload();
    await waitEditorBack(page);

    // 🔴 先断「不应有」：整个 restore 窗口内一次都不许出现裁决条
    await assertDraftBarNeverShown(page, 'DRAFT-E1 重开后');

    // 🔴 再断「应有」：用户零点击就该看到自己刚打的字
    await waitText(page, OFFLINE, 12_000);
    const text = await docText(page);
    assert.ok(text.includes('基线内容'), `草稿回灌不许吞掉基线内容，实得 ${text.slice(0, 60)}`);

    // ④ 解除拦截：静默采纳之后必须**自动推送**（这是"无感同步"的另一半）
    await unblockPush(page, NOTE);
    // 兜底：用户不做任何操作，回到前台/下一轮轮询就该把它推走
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await withTimeout(
      page.waitForFunction(
        (n) => (localStorage.getItem('notesync_bj_draft_' + n) ?? null) === null,
        NOTE,
        { timeout: 15_000 },
      ).then(() => true).catch(() => false),
      18_000,
      '等草稿被推送成功自动清掉',
    );
    assert.equal(await hasDraftKey(page, NOTE), false, '🔴 第二次推送成功后草稿必须自动清（onPushed → clearDraft）');
    await waitSyncState(page, 'idle', 20_000);

    // ⑤ 数真通道：换一台"设备"（全新 context、手输口令）从云端拿回离线内容
    const ctx = await h.browser().newContext();
    const p2 = await ctx.newPage();
    await p2.goto(h.baseUrl() + encodeURIComponent(NOTE));
    await p2.waitForSelector('#pw', { timeout: 20_000 });
    await p2.fill('#pw', PASS);
    await p2.click('#ok');
    await withTimeout(
      p2.waitForFunction(() => !!window.__NOTESYNC_EDITOR__, null, { timeout: 20_000 }),
      25_000,
      '第二台设备等编辑器挂载',
    );
    await withTimeout(
      p2.waitForFunction((s) => JSON.stringify(window.__NOTESYNC_DOC__()).includes(s), OFFLINE, { timeout: 15_000 }),
      20_000,
      '第二台设备等离线内容从云端回来',
    );
    await ctx.close();
  } finally {
    await unblockPush(page, NOTE);
    await page.close();
  }
});

/* ============ DRAFT-E2 本机优先的代价：被覆盖的云端版必须能从历史快照找回 ============ */

test('DRAFT-E2 🔴 静默采纳后云端被本机覆盖：那一版必须进历史快照（可找回，不是静默销毁）', async () => {
  const NOTE = 'e2e-draft2';
  const OFFLINE = '本机未上云DEF';
  const CLOUD_BASE = '云端独有基线';
  const page = await openEditor(h.browser(), h.baseUrl(), NOTE, PASS);
  try {
    await page.click('#editor-host');
    await page.keyboard.type(CLOUD_BASE);
    assert.equal(await waitCloud(NOTE), true, '基线应已推上云');

    await blockPush(page, NOTE);
    await page.keyboard.type(OFFLINE);
    await waitText(page, OFFLINE, 10_000);
    assert.equal(await waitDraftKey(page, NOTE, true), true, '草稿应已落盘');

    await page.reload();
    await waitEditorBack(page);
    await assertDraftBarNeverShown(page, 'DRAFT-E2 重开后');
    await waitText(page, OFFLINE, 12_000);

    // 解封并等自动推送完成（草稿消失 = 云端确认收到这一版）
    await unblockPush(page, NOTE);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await withTimeout(
      page.waitForFunction(
        (n) => (localStorage.getItem('notesync_bj_draft_' + n) ?? null) === null,
        NOTE,
        { timeout: 15_000 },
      ).then(() => true).catch(() => false),
      18_000,
      '等草稿被推送成功自动清掉',
    );
    assert.equal(await hasDraftKey(page, NOTE), false, '推送成功后草稿必须自动清');

    // 🔴 本机优先的**代价条款**：被覆盖的那一版必须在历史快照里留痕。
    //   没有这条，"静默采纳"就退化成"静默销毁对方的字"——那是老项目铁律禁区。
    const histSize = () => {
      const m = h.api.history.get(NOTE);
      return m ? m.size : 0;
    };
    // 快照是异步挂上的（onArchive → pushAutoHistory），给一小段真实时间
    const until = Date.now() + 5_000;
    while (histSize() === 0 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const histCount = histSize();
    assert.ok(histCount >= 1, `被覆盖的云端版必须进历史快照，实际 history.size=${histCount}`);
  } finally {
    await unblockPush(page, NOTE);
    await page.close();
  }
});

/* ============ DRAFT-E3 没有草稿时重开：条必须保持收起（不误弹） ============ */

test('DRAFT-E3 🔴 没有离线草稿时重开：条必须保持收起（不误弹）', async () => {
  const NOTE = 'e2e-draft3';
  const page = await openEditor(h.browser(), h.baseUrl(), NOTE, PASS);
  try {
    await page.click('#editor-host');
    await page.keyboard.type('普通内容');
    assert.equal(await waitCloud(NOTE), true, '基线应已推上云');
    // onPushed 的 clearDraft 在收到 200 后同步跑：等盘上 key 真消失再断言
    await page
      .waitForFunction((n) => localStorage.getItem('notesync_bj_draft_' + n) === null, NOTE, { timeout: 8_000 })
      .catch(() => {});
    assert.equal(await hasDraftKey(page, NOTE), false, '推送成功后不该有草稿');

    await page.reload();
    await waitEditorBack(page);
    await assertDraftBarNeverShown(page, 'DRAFT-E3 重开后');
    assert.equal(await hasDraftKey(page, NOTE), false, '正常重开也不该凭空多出草稿');
  } finally {
    await page.close();
  }
});
