import { AsyncLocalStorage } from 'node:async_hooks';

// Each request has a private counter. No percentage is invented for a remote job.
const current = new AsyncLocalStorage();
export function withProgress(token, send, work) {
  const notify = typeof token === 'string' || Number.isFinite(token);
  return current.run({ token, send: notify ? send : undefined, step: 0 }, work);
}

export function observeProgress(listener, work) {
  return current.run({ ...current.getStore(), step: 0, listener }, work);
}

export function progress(stage, message) {
  const ctx = current.getStore();
  if (!ctx) return;
  const step = ++ctx.step;
  try { ctx.listener?.({ stage, message, step }); } catch { /* Local status is best effort. */ }
  try {
    ctx.send?.({ jsonrpc: '2.0', method: 'notifications/progress',
      params: { progressToken: ctx.token, progress: step, message } });
  } catch { /* A disconnected client must not invalidate a paid result. */ }
}

export async function waitingForImage(work) {
  const start = Date.now();
  const timer = setInterval(() => {
    progress('waiting', '正在等待 Figma 返回图片，已等待 ' + Math.floor((Date.now() - start) / 1000) + ' 秒，请勿重复提交。');
  }, 10000);
  timer.unref();
  try { return await work(); } finally { clearInterval(timer); }
}
