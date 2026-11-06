import { readFileSync, writeFile, rename, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const writeFileAsync = promisify(writeFile);
const renameAsync = promisify(rename);

/**
 * 果唯云 session_id ↔ Coze conversation_id 映射。
 * - LRU + TTL 淘汰
 * - 可选落盘（原子写），重启后会话上下文不丢
 */
export class SessionMap {
  constructor({ ttlMs = 6 * 60 * 60 * 1000, maxSize = 20000, storePath = null, logger = null } = {}) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.storePath = storePath;
    this.logger = logger;
    this.map = new Map();
    this.persistTimer = null;
    this.persistChain = Promise.resolve(); // 串行化落盘，避免并发写同一 tmp 文件
    if (storePath) this.load();
  }

  get(sessionId) {
    const entry = this.map.get(sessionId);
    if (!entry) return undefined;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.map.delete(sessionId);
      return undefined;
    }
    // LRU：命中后移到队尾
    this.map.delete(sessionId);
    this.map.set(sessionId, entry);
    return entry.conversationId;
  }

  set(sessionId, conversationId) {
    if (!sessionId || !conversationId) return;
    this.map.delete(sessionId);
    this.map.set(sessionId, { conversationId, updatedAt: Date.now() });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.schedulePersist();
  }

  delete(sessionId) {
    this.map.delete(sessionId);
    this.schedulePersist();
  }

  get size() {
    return this.map.size;
  }

  schedulePersist() {
    if (!this.storePath || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist().catch(() => {}); // 异步失败不抛出，已在 persist 内部记录
    }, 2000);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  async persist() {
    if (!this.storePath) return;
    // 所有写盘请求排队串行执行，flush 能等到自己之前的全部写入完成
    this.persistChain = this.persistChain
      .then(() => this.persistNow())
      .catch((err) => this.logger?.warn(`会话映射落盘失败：${err.message}`));
    return this.persistChain;
  }

  async persistNow() {
    mkdirSync(dirname(this.storePath), { recursive: true });
    const payload = { savedAt: Date.now(), entries: [...this.map.entries()] };
    const tmp = `${this.storePath}.tmp`;
    await writeFileAsync(tmp, JSON.stringify(payload));
    await renameAsync(tmp, this.storePath);
  }

  load() {
    try {
      const payload = JSON.parse(readFileSync(this.storePath, 'utf8'));
      const cutoff = Date.now() - this.ttlMs;
      for (const [key, entry] of payload.entries ?? []) {
        if (entry?.conversationId && entry.updatedAt > cutoff) this.map.set(key, entry);
      }
      this.logger?.info(`已加载 ${this.map.size} 条会话映射`);
    } catch {
      // 文件不存在或损坏时静默重建
    }
  }

  async flush() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.persist();
  }
}
