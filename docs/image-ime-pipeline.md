# 图片链路与输入法（IME）链路

> 本文回答两个问题：**笔记里的图片是怎么存和显示的**、**打拼音时正文为什么会被改坏**。
> 两块都是 2026-12 集中整治的领域，踩过的坑写在这里，避免下次只堵住其中一条。

---

## 一、图片链路：双通道

### 为什么要有两条通道

图片原本只传第三方图床（Cloudinary）。问题出在**两个域名走的是不同网络**：

| 域名 | 用途 | 国内手机 |
|---|---|---|
| `api.cloudinary.com` | 上传（走 AWS） | ✅ 通 |
| `res.cloudinary.com` | 显示（走 **Cloudflare 104.16.x**） | ❌ 直连拿不到字节 |

结果是「上传成功、图片显示成一条横线」。`<img>` 加载失败时高度为 0，只剩 1px 边框——用户看到的就是一条细线。

⚠️ 排查时别用本机 `curl` 判断「图床通不通」：走代理时得到的 200 不代表手机能拿到。要看**真实 A 记录落点**。

### 数据模型

真源 `Block` 的图片块有两个字段：

```ts
{ t: 'img', src: '/api/img/<sha32>.jpg', imgBak?: 'https://res.cloudinary.com/...' }
```

- `src`：**同源相对路径**，用户实际看到的地址
- `imgBak`：图床地址，作为第二地址保留

🔴 **新增字段必须在四处同步**，漏一处就是「新笔记一同步就整篇打不开」（`E_BLOCK_SHAPE` 未知键硬拒）：

1. `shared-schema/src/types.ts` — 类型与键序
2. `shared-schema/src/canonical.ts` — `canonBlock` / `normalizeBlock` 两个 case
3. `shared-schema/src/validate.ts` — `known` 键白名单 + 字符串类型校验
4. `shared-schema/src/merge.ts` — img 分支的三方合并

🔴 **跨版本风险**：老客户端（含本地 MCP）的 schema 白名单没有新键，读到新数据会**整篇拒收**，不是丢字段。加真源字段前先想清楚读端能不能一起升级。

### 上传

`client/src/image/dual-upload.ts` 并行双发：

- **主通道** `POST /api/img`（同源）——必须成功，失败即整单失败
- **备通道** 图床直传——6 秒上限，失败不阻塞，`imgBak` 留空

压缩后上传 JPEG；图床返回地址要做**域前缀校验**（`https://res.cloudinary.com/`），因为这个地址会写进真源，成为失败时用户可点的跳转目标。

### 渲染三态

`client/src/nodes.ts` 的 `buildImg`：

| 阶段 | 行为 |
|---|---|
| 0 | 用 `src`（同源）；`onerror` → 切 `imgBak` |
| 1 | 用 `imgBak`；再失败 → 占位 |
| 2 | 可见占位（虚线卡「图片加载失败 · 点此用浏览器打开」） |

🔴 **切换只改 DOM，绝不回写真源**：一次网络抖动不该让笔记永久降级成备地址。
🔴 占位链接必须过 `safeImgHref`（只放行同源相对路径与 `http(s)`），否则畸形 `imgBak` 会变成可点的 `javascript:`。

### 服务端 `/api/img`

`packages/server/src/img.js` + `server.js` 里两段路由：

- `POST /api/img`：Content-Type 白名单（jpg/png/webp）→ 1.5MB 上限 → 按 IP 配额（20/min、300/day）→ 落盘
- `GET /api/img/<sha32>.<ext>`：`immutable` 长缓存 + ETag/304

关键设计：

- **命名即内容哈希**（`sha256(buf)` 前 32 位）⇒ 天然幂等，同字节重复上传不会产生新文件
- **原子写**：临时文件 + rename，读端永远看不到半截文件
- 🔴 **扩展名按内容判**（`sniffExt` 读 magic bytes），不信 Content-Type：客户端把 PNG 标成 jpeg 很常见，配上 `immutable` 一年缓存就是**永久坏图**，而且 URL 已进真源、换不掉
- 🔴 **GET 的读流必须挂 `error` 监听**：`stat` 通过后文件仍可能在读的时候消失/读错，`ReadStream` 的 error 没人接就是 uncaughtException——本项目没有全局兜底，一次磁盘读错会把整个 Node 进程带走、全站 502

### CSP

线上 `img-src` 必须同时含 `'self'`（新图）与 `https://res.cloudinary.com`（历史图仍是图床直链）。**收窄任何一边都会让一批图变横线。**

---

## 一·五、图片与折叠组（2026-12-12，v3.4.11~v3.4.12）

图片能进折叠组，靠的是两条独立通道都通；断任何一条，用户都会遇到"图片进不了组"。

### 数据层（本来就支持，别重复建设）

真源 `fold.children` 是 `Block[]` 不限类型，`{t:'fold',children:[...,{t:'img'}]}` 在
schema/validate/canonical/merge/序列化往返/MCP HTML 导出/收起 CSS（`.ns-fold[data-open=false] > :not(:first-child){display:none}`）全链路合法。收起时图片必须是**非首子节点**才会隐藏（fold 的 index 0 恒为标题段，图片从 index 1 起，天然满足）。

### 吸收通道（v3.4.11）：建组那一刻图片进组

`behaviors.ts` 的 `$collectFoldAbsorb` 吸收把手下方兄弟块。图片是 `ImageBlockNode`
（**DecoratorNode**，`isInline()=false`、`getTextContent()=''`、type=`'image-block'`）：

- 🔴 循环入口必须同时认 `$isElementNode(cur) || $isImageBlockNode(cur)`——只认 ElementNode 会在图片处 break，图片连同它后面的正文一起掉出组（吸收提前终止）。
- R1~R3 三条边界（闭合锚 / 下一把手 / 空行）逐字不动；`absorbed` 类型放宽 `LexicalNode[]`，闭合锚与 `$hasImageChild` 入参用 `$isElementNode` 收窄。
- 🔴 实测：额外的 `isImage` 空行豁免是**冗余**（`$isElementNode` 守卫已把图片挡在空行判定外），别加回来——变异验证撤掉它判据不红。

### 插入通道（v3.4.12）：光标在组内上传，图片落组内

`image/upload.ts` 的 `insertImageAtCaret` 是 file input / 粘贴 / 拖拽三条用户路径的唯一插入点：

- 🔴🔴 **绝不能对组内选区用 `$insertNodes`**：真浏览器 e2e 实测（2026-12-12 DIAG 探针），选区位于 FoldNode 内段落时 `$insertNodes(块级 Decorator)` **静默失败**——异常被 Lexical 的 update 吞进 `_onError`，不抛给调用方、console 无错、无 toast，`handleImageUpload` 照常走成功分支，**图片凭空消失**。同一页面选区在 root 段落则完全正常。headless 单测测不出（headless 下 `$insertNodes` 会把图插到 root，行为与真浏览器分叉）——**这类判据必须落 e2e**。
- 静默失败三件套（诊断口诀）：**无提示条 + MutationObserver 空 + 真源无变化** ⇒ 直接怀疑 update 吞异常。
- 修法：组内选区走 `para.insertAfter(node)`（新建游离 ImageBlockNode，headless+e2e 双实测可用；behaviors.ts 记的「insertAfter 游离目标 no-op」坑是 replace/$insertNodes 场景，不适用此处）。插入后**刻意不动选区**——用户光标留在原段落，上传完成不打断打字。
- 组外路径保持 `$insertNodes` 不变；无选区保持追加文末。
- `$getParentFold` 在 `nodes.ts`（从 behaviors.ts 上移），upload/behaviors 共用一份。

### 判据索引

| 前缀 | 文件 | 钉什么 |
|---|---|---|
| `FOLD-IMG` | `client/test/fold-absorb.test.mjs` | 01 建组吸收图片+正文 / 02 图片后空行仍截断（R2 反向闸） |
| `IMG-FOLD` | `client/test/img-insert-fold.test.mjs` | 01 组内正文段插图进组 / 02 组外插图不进组（反向闸）/ 03 标题行插图进组 |
| `FOLD-16` | `client/test/e2e/11-fold-autocreate.test.js` | 真浏览器组内上传落组内（钉真源任意位置出 img——**判据等待别只扫顶层 blocks**） |

---

## 二、输入法链路：三条把拼音写进正文的路径

症状一句话：**打拼音的过程中，正文里出现了字母串**（如 `zhe'liang'ge`）。

这个症状有**三条互相独立的成因**，2026-12 逐条堵完。任何一条没堵，症状都会复发——所以先说清楚三条，别只认一条。

### 路径 1：组字接管把拼音当正文写进模型

`main.ts` 的 `onFlightI` 里有个"接管"机制，原意是治 Android `InputConnection`「长组字被浏览器应用后文档随机腰斩」：

```ts
if (insertCompositionText && isComposing && ie.data.length >= 12) {
  applyCompositionTakeover(ie.data);   // 把组字串直接写进 TextNode
}
```

它隐含假设「长组字 = 语音 = 已经是汉字」。**PC 拼音同样能很长**，`zhe'liang'ge` 13 字符就过线了。

现行规则（两条同时成立才接管）：

```ts
let wdTakeoverEnabled = isNativeApp();        // 🔴 PC 浏览器一律不接管
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
... && CJK_RE.test(ie.data)                    // 🔴 必须真的含汉字
```

- PC 上没有 `InputConnection` 腰斩问题，接管只有副作用
- 判据必须是「含汉字」而不是「含非 ASCII」：豆包 PC 会用**全角空格 `U+3000`** 分隔拼音，全角字符也 > 0x7F
- e2e 用 `setTakeover(true)` 显式打开来测接管逻辑本身

### 路径 2：撤稿守卫把拼音峰值回滚进正文

`WithdrawGuard` 在组字期按「长度创新高」记峰值快照：

```ts
if (currentLen > peakLen) { peakLen = currentLen; peakDoc = exported; }
```

豆包拼音串**越打越长** ⇒ 峰值帧恰好是拼音串。选字上屏后汉字更短 ⇒ `drop` 超过 `max(12, 15%)` 阈值 ⇒ 判「撤稿」⇒ 回写 `peakDoc` ⇒ **拼音进正文**。

修法：`compose-guard.ts` 的 `looksLikePinyinTail(doc)`，峰值快照只接受「末尾不是拼音形态」的帧：

```ts
export function looksLikePinyinTail(d: unknown): boolean {
  const text = docPlainText(d);
  if (text === '') return false;
  const m = /[a-zA-Z'\u2019\u00b7 \u3000]+$/.exec(text);  // 末尾连续字母/分隔符
  return m !== null && /[a-zA-Z]{2,}/.test(m[0]);
}
```

两个**必须**的细节：

- 🔴 **不能用固定长度切片**（`slice(-48)`）：拼音尾巴只有十来字符时，切片会把前面的汉字算进来 ⇒ 判据**静默失效**
- 🔴 **不能加「整篇须含汉字」的前提**：用户在空段落/新笔记里打拼音时整篇几乎没有汉字，前提一加就漏判（加过，被真机打回）

### 路径 3：真正需要修的是判据形状，不是加时间窗

前两条修完之前，试过「把打字活跃期从 1.5s 拉长」「补 beforeinput 信号」等方案，都不是治本——因为问题不在「多久算在打字」，而在**「这一帧的内容配不配当恢复目标」**。

---

## 三、两条通用教训

### 1. 形态判据 > 量的判据

三条路径里有两条（路径 1 的长度门槛、路径 2 的 15% 阈值）都是**用"量"去代理"语义"**：

- 「≥12 字符」被当成「语音」
- 「掉 15%」被当成「撤稿」

量在边界上一定被真实场景击穿。能区分语义的是**形态**：含不含汉字、末尾是不是纯字母。

### 2. 造数的形状不能凌驾于真实场景

为了让既有判据（用 `'x'.repeat(n)` 造数据）通过，给新判据加了「整篇须含汉字」的前提——结果空段落场景整条漏掉。

**正确做法**：改造数（`'x'` → `'字'`），而不是放宽判据。造数是判据的一部分，它决定了判据能发现哪类 bug。

### 3. 判据形态要匹配「哪一层能观察到」

- 路径 1（接管）：e2e 可观察（真浏览器派 InputEvent，看真源有没有被污染）
- 路径 2（守卫）：e2e **不可**观察（合成事件不真改文档，构造不出「峰值帧=拼音串」），只能用单测直接驱动 `WithdrawGuard`

硬凑 e2e 的结果是假绿：曾经写过一版，正向恒绿、反向恒红，两边都不成立。

---

## 判据索引

| 前缀 | 文件 | 钉什么 |
|---|---|---|
| `IMG-BAK` | `shared-schema/test/core.test.mjs` | imgBak 的 schema/canonical/merge 契约 |
| `IMGS` | `server/test/img.test.mjs` | `/api/img` 幂等、ETag、413/415、按内容判型、真实 CSP 头 |
| `UPLOAD-L` | `client/test/img-local-upload.test.mjs` | 双通道编排、超时、迟到 rejection |
| `IMG-L` | `client/test/e2e/17-img-local.test.js` | 真浏览器：像素可见、三态切换、不改真源、占位 |
| `IMGIN` | `client/test/e2e/13-image-input.test.js` | 粘贴/拖拽入口 |
| `COMPOSE-TO` | `client/test/e2e/19-compose-takeover.test.js` | 拼音不落正文 / 语音仍接管 / PC 默认不接管 |
| `UNDO-P` | `client/test/undo-guard-pinyin.test.mjs` | 拼音峰值不得成为恢复目标、汉字峰值仍救、空段落不漏判 |
| `SYNC-IME-BI` | `client/test/sync-ime-beforeinput.test.mjs` | 不派 compositionstart 的输入法仍关门控 |
