import { sleep } from './util.js';

/**
 * 会话级串行 + 全局并发上限。
 * - 同一 sessionId 的任务严格按顺序执行（Coze 一个会话只允许一个进行中的对话）
 * - 不同会话并行，受 maxConcurrency 约束
 */
export class SessionQueue {
  constructor({ maxConcurrency = 8, logger = null } = {}) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.logger = logger;
    this.active = 0;
    this.waiters = [];
    this.chains = new Map();
    this.stopped = false;
    this.stats = { started: 0, completed: 0, failed: 0, peakActive: 0 };
  }

  isBusy(sessionId) {
    return this.chains.has(sessionId);
  }

  acquire() {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      this.stats.peakActive = Math.max(this.stats.peakActive, this.active);
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  /**
   * @param {string} sessionId
   * @param {() => Promise<any>} task
   */
  run(sessionId, task) {
    if (this.stopped) return Promise.reject(new Error('队列已关闭，不再接受新任务'));
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        await this.acquire();
        this.stats.started += 1;
        try {
          const result = await task();
          this.stats.completed += 1;
          return result;
        } catch (err) {
          this.stats.failed += 1;
          this.logger?.warn(`会话任务失败：${err?.message ?? err}`);
          throw err;
        } finally {
          this.release();
        }
      });

    this.chains.set(sessionId, next);
    next
      .catch(() => {})
      .finally(() => {
        if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
      });

    return next;
  }

  /** 优雅退出：停止接新任务，等待已在飞/排队中的任务排空 */
  async drain(timeoutMs = 10000) {
    this.stopped = true;
    const start = Date.now();
    while ((this.active > 0 || this.chains.size > 0) && Date.now() - start < timeoutMs) {
      await sleep(50);
    }
    if (this.active > 0 || this.chains.size > 0) {
      this.logger?.warn(`排空超时（${timeoutMs}ms），仍有 ${this.active} 个在飞任务未完成`);
    }
  }

  snapshot() {
    return {
      ...this.stats,
      active: this.active,
      waiting: this.waiters.length,
      sessions: this.chains.size,
    };
  }
}
