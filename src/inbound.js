import { chunkText, maskId, shortHash, raceTimeout } from './util.js';
import {
  applySourcePolicy,
  buildGreetingReply,
  checkInbound,
  isGreeting,
  sanitizeOutput,
  wrapForAgent,
} from './guard.js';

const WINDOW_MS = 59000;
const UNSUPPORTED_NOTICE = '目前只支持文字咨询，图片/文件类消息已为你转接人工同事。';

/** 定期清理 lastMsgTs / rounds 里的过期条目，防止内存泄漏 */
const TRACKED_SESSION_TTL_MS = 30 * 60 * 1000; // 30min 无消息视为会话已结束

/** 兼容多种入站载荷外形，字段缺失时尽量降级而不是抛错 */
export function normalizeInbound(raw) {
  const d = raw && typeof raw.data === 'object' && raw.data !== null ? raw.data : raw;
  if (!d || typeof d !== 'object') return null;

  const sessionId = d.session_id ?? d.sessionId ?? d.conversation_id ?? d.conv_id;
  if (!sessionId) return null;

  const visitorId = d.visitor_id ?? d.visitorId ?? d.user_id ?? d.userId ?? '';
  const msgId =
    d.msg_id ?? d.msgId ?? d.message_id ?? d.messageId ?? d.id ?? `${sessionId}:${d.ts ?? d.timestamp ?? ''}`;

  const contentType = String(d.content_type ?? d.contentType ?? d.msg_type ?? d.msgType ?? 'text').toLowerCase();

  let text = '';
  if (typeof d.content === 'string') text = d.content;
  else if (d.content && typeof d.content === 'object') text = d.content.text ?? d.content.content ?? '';
  else text = d.text ?? '';

  return {
    msgId: String(msgId),
    sessionId: String(sessionId),
    visitorId: String(visitorId),
    text: String(text ?? ''),
    contentType,
    serveStatus: Number(d.serve_status ?? d.serveStatus ?? 0),
    serveType: Number(d.serve_type ?? d.serveType ?? 0),
    ts: Number(d.ts ?? d.timestamp ?? Date.now()),
  };
}

class Dedupe {
  constructor({ ttlMs = 10 * 60 * 1000, maxSize = 5000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.map = new Map();
  }

  has(id) {
    const at = this.map.get(id);
    if (at === undefined) return false;
    if (Date.now() - at > this.ttlMs) {
      this.map.delete(id);
      return false;
    }
    return true;
  }

  add(id) {
    this.map.set(id, Date.now());
    // 超过 maxSize 时：先尝试 TTL 淘汰，不够再按插入顺序 pop 最旧
    if (this.map.size > this.maxSize) {
      const cutoff = Date.now() - this.ttlMs;
      // 单次遍历：TTL 淘汰 + 记录最旧键
      const stale = [];
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [key, at] of this.map) {
        if (at < cutoff) stale.push(key);
        if (at < oldestAt) { oldestAt = at; oldestKey = key; }
      }
      for (const k of stale) this.map.delete(k);
      // 仍然超限时，按 LRU pop 到 80% 以下（预留增长空间）
      const target = Math.floor(this.maxSize * 0.8);
      while (this.map.size > target) {
        this.map.delete(this.map.keys().next().value);
      }
    }
  }
}

export class InboundPipeline {
  constructor({ accountId, cfg, api, coze, queue, sessionMap, logger }) {
    this.accountId = accountId;
    this.cfg = cfg;
    this.api = api;
    this.coze = coze;
    this.queue = queue;
    this.sessionMap = sessionMap;
    this.logger = logger;

    this.dedupe = new Dedupe();
    this.rounds = new Map();
    this.lastMsgTs = new Map();
    this.tenant = { value: {}, at: 0 };
    this.tenantPromise = null; // PERF-3: 并发 getTenant 合并
    this.knowledgeDisabledUntil = 0;
    this.stats = {
      received: 0,
      replied: 0,
      expired: 0,
      lateReply: 0,
      failed: 0,
      blocked: 0,
      transferred: 0,
      duplicate: 0,
      filtered: 0,
      unsupported: 0,
      greeting: 0,
    };

    // BUG-1: 定期清理 lastMsgTs / rounds，防止内存泄漏
    this.trackedCleanupTimer = setInterval(() => this.cleanupTracked(), 5 * 60 * 1000);
    if (typeof this.trackedCleanupTimer.unref === 'function') this.trackedCleanupTimer.unref();
  }

  cleanupTracked() {
    const cutoff = Date.now() - TRACKED_SESSION_TTL_MS;
    for (const [sid, at] of this.lastMsgTs) {
      if (at < cutoff) {
        this.lastMsgTs.delete(sid);
        this.rounds.delete(sid);
      }
    }
  }

  destroy() {
    if (this.trackedCleanupTimer) {
      clearInterval(this.trackedCleanupTimer);
      this.trackedCleanupTimer = null;
    }
  }

  snapshot() {
    return {
      ...this.stats,
      knowledgeDisabled: Date.now() < this.knowledgeDisabledUntil,
      sessionsTracked: this.sessionMap.size,
      queue: this.queue.snapshot(),
      coze: this.coze.stats,
      api: this.api.stats,
    };
  }

  isBotStage(msg) {
    return msg.serveStatus === 0 && msg.serveType !== 2;
  }

  allowed(msg) {
    const policy = this.cfg.dmPolicy;
    if (policy === 'closed') return false;
    if (policy !== 'allowlist') return true;
    const list = (this.cfg.allowFrom ?? []).map((v) => String(v).toLowerCase());
    return list.includes(msg.sessionId.toLowerCase()) || list.includes(msg.visitorId.toLowerCase());
  }

  shouldTransfer(text) {
    const keywords = this.cfg.autoTransferKeywords ?? [];
    return keywords.some((kw) => kw && text.includes(kw));
  }

  async handle(raw) {
    const msg = normalizeInbound(raw);
    if (!msg) {
      this.stats.filtered += 1;
      return { skipped: 'malformed' };
    }

    this.stats.received += 1;
    this.lastMsgTs.set(msg.sessionId, Date.now());

    if (this.dedupe.has(msg.msgId)) {
      this.stats.duplicate += 1;
      return { skipped: 'duplicate' };
    }
    this.dedupe.add(msg.msgId);

    if (!this.cfg.enabled) return { skipped: 'disabled' };
    if (!this.isBotStage(msg)) {
      this.stats.filtered += 1;
      return { skipped: 'stage' };
    }
    if (!this.allowed(msg)) {
      this.stats.filtered += 1;
      return { skipped: 'dmPolicy' };
    }

    const text = msg.text.trim();
    const isText = msg.contentType === 'text' || msg.contentType === 'txt';
    if (!isText) return this.handleUnsupported(msg);

    if (!text) return { skipped: 'empty' };
    if (this.shouldTransfer(text)) return this.transfer(msg, 'keyword');

    if (this.cfg.greetingFastReply && isGreeting(text)) {
      const tenant = await this.getTenant();
      await this.send(msg.sessionId, buildGreetingReply(tenant), msg.msgId);
      this.stats.greeting += 1;
      this.stats.replied += 1;
      return { handled: 'greeting' };
    }

    if (this.cfg.blockCommandInput) {
      const verdict = checkInbound(text);
      if (verdict.blocked) {
        this.stats.blocked += 1;
        this.logger.warn(`访客消息命中命令/注入拦截 session=${maskId(msg.sessionId)} ${verdict.reason}`);
        await this.send(msg.sessionId, this.cfg.commandBlockReply, msg.msgId);
        this.stats.replied += 1;
        return { handled: 'blocked' };
      }
    }

    const deadline = Date.now() + WINDOW_MS;
    const queuedAt = Date.now();
    this.queue
      .run(msg.sessionId, () => this.dispatch(msg, text, deadline, queuedAt))
      .catch((err) => this.logger.error(`dispatch 异常：${err?.message ?? err}`));

    return { queued: true };
  }

  async dispatch(msg, text, deadline, queuedAt) {
    const waited = Date.now() - queuedAt;
    if (deadline - Date.now() < this.cfg.minBudgetMs) {
      this.stats.expired += 1;
      this.logger.warn(`排队 ${waited}ms 后剩余预算不足，直接兜底 session=${maskId(msg.sessionId)}`);
      await this.sendFallback(msg, 'queue-budget');
      return;
    }

    const round = (this.rounds.get(msg.sessionId) ?? 0) + 1;
    this.rounds.set(msg.sessionId, round);

    const tenant = await this.getTenant();
    const knowledge = await this.searchKnowledge(text);

    const conversationId = this.sessionMap.get(msg.sessionId);
    const userId = `guoway_${shortHash(msg.sessionId, 24)}`;
    const timeoutMs = Math.max(1000, Math.min(this.cfg.replyTimeoutMs, deadline - Date.now() - 1000));

    const variables = {
      tenant_name: tenant.tenantName || '',
      bot_name: tenant.botName || '在线客服',
      knowledge: knowledge.hit ? knowledge.answer : '',
      knowledge_hit: knowledge.hit ? 'true' : 'false',
      knowledge_keyword: knowledge.keyword || '',
    };

    const pending = this.coze
      .reply({
        userId,
        conversationId,
        text: wrapForAgent(text),
        variables,
        timeoutMs: this.cfg.cozeRequestTimeoutMs,
      })
      .then((res) => {
        if (res.conversationId) this.sessionMap.set(msg.sessionId, res.conversationId);
        return res;
      });

    let outcome;
    try {
      outcome = await raceTimeout(pending, timeoutMs);
    } catch (err) {
      this.stats.failed += 1;
      this.logger.warn(`Agent 调用失败 code=${err?.code ?? '-'} ${err?.message ?? err}`);
      await this.sendFallback(msg, err?.code ?? 'error');
      return;
    }

    if (!outcome || outcome.timedOut) {
      this.stats.expired += 1;
      this.logger.warn(`Agent 超时（${timeoutMs}ms），已发兜底 session=${maskId(msg.sessionId)}`);
      await this.sendFallback(msg, 'agent-timeout');
      if (this.cfg.lateReplyGraceMs > 0) this.scheduleLateReply(pending, msg, round, knowledge);
      return;
    }

    const finalText = this.composeReply(outcome.text, knowledge);
    if (!finalText) {
      if (this.cfg.fallbackOnEmpty) await this.sendFallback(msg, 'empty');
      return;
    }

    await this.send(msg.sessionId, finalText, msg.msgId);
    this.stats.replied += 1;
    this.logger.info(`已回复访客 session=${maskId(msg.sessionId)} 长度=${finalText.length}`);
  }

  composeReply(text, knowledge) {
    let out = String(text ?? '');
    if (this.cfg.sanitizeAgentOutput) {
      const sanitized = sanitizeOutput(out);
      if (sanitized !== out) this.logger.warn('Agent 回复包含执行痕迹，已替换为安全话术');
      out = sanitized;
    }
    const { text: finalText } = applySourcePolicy(out, {
      knowledgeHit: knowledge?.hit ?? false,
      requireSource: this.cfg.knowledgeRequireSource,
    });
    return finalText.trim();
  }

  scheduleLateReply(pending, msg, round, knowledge) {
    const grace = this.cfg.lateReplyGraceMs;
    const run = async () => {
      const res = await raceTimeout(
        pending.catch(() => null),
        grace,
      );
      if (!res || res.timedOut || !res.text) return;
      if (this.rounds.get(msg.sessionId) !== round) return;
      if ((this.lastMsgTs.get(msg.sessionId) ?? 0) > msg.ts) {
        this.logger.debug('访客已发新消息，丢弃迟到答案');
        return;
      }
      const finalText = this.composeReply(res.text, knowledge);
      if (!finalText) return;
      await this.send(msg.sessionId, `补充：${finalText}`, `${msg.msgId}-late`);
      this.stats.lateReply += 1;
    };
    run().catch((err) => this.logger.debug(`迟到补发失败：${err?.message ?? err}`));
  }

  async getTenant() {
    const ttl = this.cfg.tenantCacheMs;
    if (Date.now() - this.tenant.at < ttl && this.tenant.value) return this.tenant.value;
    // PERF-3: 并发请求合并为一个 Promise
    if (this.tenantPromise) return this.tenantPromise;
    this.tenantPromise = (async () => {
      try {
        const tenant = await this.api.getTenant();
        this.tenant = { value: tenant, at: Date.now() };
        return tenant;
      } catch (err) {
        this.logger.debug(`获取企业信息失败，使用中性称呼：${err?.message ?? err}`);
        const fallback = { tenantName: '', botName: '在线客服', welcome: '', workTime: '' };
        this.tenant = { value: fallback, at: Date.now() - ttl + 60_000 };
        return fallback;
      } finally {
        this.tenantPromise = null;
      }
    })();
    return this.tenantPromise;
  }

  async searchKnowledge(text) {
    if (!this.cfg.knowledgeEnabled) return { hit: false, answer: '', keyword: '' };
    if (Date.now() < this.knowledgeDisabledUntil) return { hit: false, answer: '', keyword: '' };
    try {
      const result = await this.api.searchKnowledge(text, { timeoutMs: this.cfg.knowledgeTimeoutMs });
      return result;
    } catch (err) {
      // 服务端未升级 / 网络故障：5 分钟内不再重试，按未命中降级
      this.knowledgeDisabledUntil = Date.now() + 5 * 60 * 1000;
      this.logger.warn(`知识库检索失败，5 分钟内降级为未命中：${err?.message ?? err}`);
      return { hit: false, answer: '', keyword: '' };
    }
  }

  async handleUnsupported(msg) {
    this.stats.unsupported += 1;
    await this.send(msg.sessionId, UNSUPPORTED_NOTICE, `${msg.msgId}-nt`);
    if (this.cfg.transferOnUnsupported) await this.transfer(msg, 'unsupported');
    return { handled: 'unsupported' };
  }

  async transfer(msg, reason) {
    try {
      await this.api.transferToHuman({ sessionId: msg.sessionId, reason });
      this.stats.transferred += 1;
      this.logger.info(`已转人工 session=${maskId(msg.sessionId)} reason=${reason}`);
      return { handled: 'transfer' };
    } catch (err) {
      this.logger.warn(`转人工失败：${err?.message ?? err}`);
      await this.send(msg.sessionId, this.cfg.fallbackReply, `${msg.msgId}-tr`);
      return { handled: 'transfer-failed' };
    }
  }

  async sendFallback(msg, reason) {
    try {
      await this.send(msg.sessionId, this.cfg.fallbackReply, `${msg.msgId}-fb`);
      this.logger.info(`已发兜底 reason=${reason} session=${maskId(msg.sessionId)}`);
    } catch (err) {
      this.stats.failed += 1;
      this.logger.error(`兜底发送失败：${err?.message ?? err}`);
    }
  }

  async send(sessionId, text, clientMsgId) {
    const parts = chunkText(text, 2000);
    let failedChunks = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const key = i === 0 ? clientMsgId : `${clientMsgId}-${i}`;
      try {
        await this.api.sendMessage({ sessionId, content: parts[i], clientMsgId: key });
      } catch (err) {
        failedChunks += 1;
        this.logger.error(`分块发送失败 chunk=${i}/${parts.length} session=${maskId(sessionId)} err=${err?.message ?? err}`);
        // 后续分块不再尝试，避免产生更混乱的部分消息
        break;
      }
    }
    if (failedChunks > 0 && failedChunks === parts.length) {
      // 全部失败，让调用方感知
      throw new Error(`消息全部 ${parts.length} 个分块发送失败`);
    }
  }
}
