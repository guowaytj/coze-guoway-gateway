import { createHash } from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** 指数退避 + 抖动，1s..30s */
export function backoffDelay(attempt, { baseMs = 1000, maxMs = 30000, jitter = 0.2 } = {}) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const delta = raw * jitter * (Math.random() * 2 - 1);
  return Math.max(baseMs, Math.round(raw + delta));
}

/** 长文本按码点切块（默认 2000），不拆断 UTF-16 代理对（Emoji/生僻字） */
export function chunkText(text, size = 2000) {
  const s = String(text ?? '');
  if (!s) return [];
  if (s.length <= size) return [s];
  const chars = [...s]; // 按码点展开，避免 slice 拆断代理对
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

export function shortHash(input, len = 16) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, len);
}

/** 日志里出现的 ID 一律脱敏 */
export function maskId(id) {
  const s = String(id ?? '');
  if (!s) return '***';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

/**
 * 与 promise 竞速的超时封装。超时返回 { timedOut: true }，不取消原 promise。
 * 用于 60s 窗口控制：窗口到点先兜底，Agent 结果另走迟到宽限。
 */
export function raceTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 从多种可能的响应外壳里取业务数据 */
export function unwrapData(body) {
  if (!body || typeof body !== 'object') return body;
  if (body.data !== undefined) return body.data;
  if (body.result !== undefined) return body.result;
  return body;
}
