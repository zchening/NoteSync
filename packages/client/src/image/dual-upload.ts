/**
 * 图片双通道上传 —— 纯编排，零依赖（不碰 DOM、不碰网络实现）
 *
 * 🔴 为什么单独成文件而不是塞在 upload.ts 里：
 *   `upload.ts` 顶层 import Lexical 与 nodes.ts，在 node 里一加载就碰不到 DOM，
 *   行为判据只能靠 e2e（慢、且 CI 要装 Chromium）。把"谁先谁后、失败怎么降级、
 *   超时多久"抽出来，判据就能直接驱动真实现 —— 而不是在测试里手抄一份
 *   我以为的逻辑（手抄的那份永远绿）。
 *
 * 三条承诺（每条都有对应判据 UPLOAD-L）：
 *  1. **主通道成功才算成功**。主通道（自家服务器，同源）是用户实际看到的地址；
 *     它挂了还硬插节点，插进去就是一条横线，等于把故障藏进笔记里。
 *  2. **备通道失败/超时不阻塞**。备通道是冗余，不是前置条件 ——
 *     不能因为图床慢或挂了，让用户连图都插不进去。
 *  3. **两个请求并行发**。串行会让用户多等一整个 Cloudinary 往返（实测 1~3 秒）。
 */

/**
 * 备通道等待上限。
 *
 * 🔴 6 秒是 2026-12-10 用户拍板的取值：宁可让上传慢一点，也要大概率把冗余备上。
 *   改小等于牺牲冗余换时间，属于产品取舍，必须重新拍板 —— 有判据钉着这个数。
 */
export const BACKUP_TIMEOUT_MS = 6000;

export interface DualUploadDeps {
  /** 主通道：写到自家服务器，返回同源相对地址。必成，失败即整体失败。 */
  postLocal: (blob: Blob) => Promise<string>;
  /** 备通道：直传图床，返回 secure_url。失败/超时都不影响主流程。 */
  postCloud: (blob: Blob) => Promise<string>;
  /** 备通道等待上限，默认 BACKUP_TIMEOUT_MS。测试可注入更小的值。 */
  timeoutMs?: number;
  /** 备通道失败时的留痕（写日志/diag），绝不弹给用户。 */
  onWarn?: (msg: string) => void;
}

export interface DualUploadResult {
  /** 主地址（同源相对路径），写进真源的 src */
  src: string;
  /** 备地址，写进真源的 imgBak；空串表示这次没备上 */
  backup: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export async function dualUpload(
  blob: Blob,
  deps: DualUploadDeps,
): Promise<DualUploadResult> {
  const timeoutMs = deps.timeoutMs ?? BACKUP_TIMEOUT_MS;

  // 🔴 必须先同时**发起**再 await，否则就是串行。
  const localP = deps.postLocal(blob);
  const cloudP = deps.postCloud(blob);

  // 备通道的 rejection 必须有归属：主通道先失败时下面会提前抛出，
  // 那时 cloudP 还在飞，没人接它的 rejection 会炸成 unhandledRejection。
  // 给原 promise 挂一个空 handler 不影响后面再 await 它。
  cloudP.catch(() => {});

  // 主通道：这是用户看到的地址，失败就整体失败。
  const src = await localP;

  let backup = '';
  try {
    backup = await withTimeout(cloudP, timeoutMs, `备通道超时（${timeoutMs}ms）`);
  } catch (e) {
    // 备通道失败不打扰用户，但必须留痕：否则事后无法区分
    // "本来就没备" 和 "备通道坏了"。
    deps.onWarn?.(`图片备份通道未完成：${e instanceof Error ? e.message : String(e)}`);
  }

  return { src, backup };
}
