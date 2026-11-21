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

/** 访客消息长度上限：防成本失控与注入面扩大 */
const MAX_INPUT_CHARS = 4000;

/** 单会话排队上限：防洪发时排队任务全部到点后批量发兜底，放大上下游请求 */
const MAX_QUEUED_PER_SESSION = 3;
const THROTTLE_NOTICE_MS = 30_000;

/** 会话静默：坐席接入 / 会话关闭后 Bot 不再回复；TTL 到期自动解除，避免事件丢失导致永久失联 */
const MUTED_TTL_MS = 30 * 60 * 1000;
const MAX_MUTED_SESSIONS = 1000;

/** 兼容多种入站载荷外形，字段缺失时尽量降级而不是抛错 */
export function normalizeInbound(raw) {
  const d = raw && typeof raw.data === 'object' && raw.data !== null ? raw.data : raw;
  if (!d || typeof d !== 'object') return null;

  const sessionId = d.session_id ?? d.sessionId ?? d.conversation_id ?? d.conv_id;
  if (!sessionId) return null;

  const visitorId = d.visitor_id ?? d.visitorId ?? d.user_id ?? d.userId ?? '';
  // 报文缺 msg_id 时退化键带上时间戳，避免同会话后续消息被误判为 duplicate
  const msgId =
    d.msg_id ?? d.msgId ?? d.message_id ?? d.messageId ?? d.id ?? `${sessionId}:${d.ts ?? d.timestamp ?? Date.now()}`;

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
    this.muted = new Map(); // sessionId -> { reason, expireAt }
    this.rounds = new Map();
    this.lastMsgTs = new Map();
    this.queued = new Map(); // 会话级排队计数（洪发限流）
    this.throttleNoticeAt = new Map();
    this.stopping = false;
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
      throttled: 0,
      sessionEvents: 0,
      muted: 0,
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
        this.throttleNoticeAt.delete(sid);
      }
    }
    const now = Date.now();
    for (const [sid, entry] of this.muted) {
      if (entry.expireAt <= now) this.muted.delete(sid);
    }
  }

  beginStop() {
    this.stopping = true;
  }

  destroy() {
    this.stopping = true;
    this.muted.clear();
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
      mutedSessions: this.muted.size,
      queue: this.queue.snapshot(),
      coze: this.coze.stats,
      api: this.api.stats,
    };
  }

  mute(sessionId, reason) {
    const key = String(sessionId ?? '');
    if (!key) return false;
    // 重新插入到队尾，上限淘汰时优先丢最久未更新的会话
    this.muted.delete(key);
    this.muted.set(key, { reason: String(reason || 'muted'), expireAt: Date.now() + MUTED_TTL_MS });
    while (this.muted.size > MAX_MUTED_SESSIONS) {
      this.muted.delete(this.muted.keys().next().value);
    }
    return true;
  }

  isMuted(sessionId) {
    const key = String(sessionId ?? '');
    if (!key) return false;
    const entry = this.muted.get(key);
    if (!entry) return false;
    if (entry.expireAt <= Date.now()) {
      this.muted.delete(key);
      return false;
    }
    return true;
  }

  /**
   * 服务端会话事件：session_transfer 坐席已接入，session_closed 会话已结束。
   * 事件只是加速通道，缺失时由消息体 serve_status 兜底。
   */
  handleSessionEvent(event, data) {
    if (event !== 'session_transfer' && event !== 'session_closed') return false;
    const sessionId = String(data?.session_id ?? data?.sessionId ?? '');
    if (!sessionId) return false;
    this.stats.sessionEvents += 1;
    const reason = String(data?.reason ?? '') || (event === 'session_transfer' ? 'agent_accepted' : 'closed');
    this.mute(sessionId, `${event}:${reason}`);
    // 会话已结束：清掉轮次状态，迟到的补发不再有依据
    this.rounds.delete(sessionId);
    this.logger.info(
      `会话${event === 'session_transfer' ? '已转人工' : '已关闭'}，Bot 停止回复 session=${maskId(sessionId)} reason=${reason}`,
    );
    return true;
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
    if (this.stopping) {
      this.stats.filtered += 1;
      return { skipped: 'stopping' };
    }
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
    // WS 会话事件先到而消息体 serve_status 尚未刷新时，仍按静默处理
    if (this.isMuted(msg.sessionId)) {
      this.stats.muted += 1;
      return { skipped: 'muted' };
    }

    const rawText = msg.text.trim();
    let text = rawText;
    if (text.length > MAX_INPUT_CHARS) {
      this.logger.debug(`访客消息过长（${text.length} 字），截断至 ${MAX_INPUT_CHARS} 字`);
      text = [...text].slice(0, MAX_INPUT_CHARS).join('');
    }
    const isText = msg.contentType === 'text' || msg.contentType === 'txt';
    if (!isText) return this.handleUnsupported(msg);

    if (!text) return { skipped: 'empty' };
    if (this.shouldTransfer(text)) return this.transfer(msg, 'keyword');

    if (this.cfg.greetingFastReply && isGreeting(text)) {
      const tenant = await this.getTenant();
      try {
        await this.send(msg.sessionId, buildGreetingReply(tenant), msg.msgId);
      } catch (err) {
        this.stats.failed += 1;
        this.logger.warn(`问候回复发送失败：${err?.message ?? err}`);
        return { handled: 'greeting', sendFailed: true };
      }
      this.stats.greeting += 1;
      this.stats.replied += 1;
      return { handled: 'greeting' };
    }

    if (this.cfg.blockCommandInput) {
      const verdict = checkInbound(text);
      if (verdict.blocked) {
        this.stats.blocked += 1;
        this.logger.warn(`访客消息命中命令/注入拦截 session=${maskId(msg.sessionId)} ${verdict.reason}`);
        try {
          await this.send(msg.sessionId, this.cfg.commandBlockReply, msg.msgId);
          this.stats.replied += 1;
        } catch (err) {
          this.stats.failed += 1;
          this.logger.warn(`拦截回复发送失败：${err?.message ?? err}`);
        }
        return { handled: 'blocked' };
      }
    }

    const deadline = Date.now() + WINDOW_MS;
    const queuedAt = Date.now();

    // 洪发限流：同会话排队超上限时不再入队，避免批量到期后集中发兜底放大上下游请求
    const pending = this.queued.get(msg.sessionId) ?? 0;
    if (pending >= MAX_QUEUED_PER_SESSION) {
      this.stats.throttled += 1;
      const lastNotice = this.throttleNoticeAt.get(msg.sessionId) ?? 0;
      if (Date.now() - lastNotice > THROTTLE_NOTICE_MS) {
        this.throttleNoticeAt.set(msg.sessionId, Date.now());
        await this.send(msg.sessionId, '您的问题正在处理中，请稍候～', `${msg.msgId}-th`).catch(() => {});
      }
      return { skipped: 'throttled' };
    }

    this.queued.set(msg.sessionId, pending + 1);
    const task = this.queue
      .run(msg.sessionId, () => this.dispatch(msg, text, deadline, queuedAt));
    task.catch((err) => this.logger.error(`dispatch 异常：${err?.message ?? err}`));
    task.finally(() => {
      const n = (this.queued.get(msg.sessionId) ?? 1) - 1;
      if (n > 0) this.queued.set(msg.sessionId, n);
      else this.queued.delete(msg.sessionId);
    });

    return { queued: true };
  }

  async dispatch(msg, text, deadline, queuedAt) {
    // 排队期间可能已被坐席接入或会话已关闭：不再调用模型
    if (this.isMuted(msg.sessionId)) {
      this.stats.muted += 1;
      this.logger.info(`会话已转人工或已关闭，跳过排队消息 session=${maskId(msg.sessionId)}`);
      return;
    }
    const waited = Date.now() - queuedAt;
    if (deadline - Date.now() < this.cfg.minBudgetMs) {
      this.stats.expired += 1;
      this.logger.warn(`排队 ${waited}ms 后剩余预算不足，直接兜底 session=${maskId(msg.sessionId)}`);
      await this.sendFallback(msg, 'queue-budget');
      return;
    }

    const round = (this.rounds.get(msg.sessionId) ?? 0) + 1;
    this.rounds.set(msg.sessionId, round);

    // tenant 与知识库检索无依赖，并行以压缩前置耗时
    const [tenant, knowledge] = await Promise.all([this.getTenant(), this.searchKnowledge(text)]);

    const conversationId = this.sessionMap.get(msg.sessionId);
    const userId = `guoway_${shortHash(msg.sessionId, 24)}`;
    const timeoutMs = Math.max(1000, Math.min(this.cfg.replyTimeoutMs, deadline - Date.now() - 1000));
    // BUG-7: Coze 请求预算收敛到「窗口 + 迟到宽限」内：
    // 超时后不再让请求在后台继续烧额度，也不会让同会话下一条消息撞 4016（会话已有进行中对话）
    const requestBudget = Math.max(
      1000,
      Math.min(this.cfg.cozeRequestTimeoutMs, timeoutMs + this.cfg.lateReplyGraceMs, deadline - Date.now() - 500),
    );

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
        timeoutMs: requestBudget,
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

    try {
      if (await this.send(msg.sessionId, finalText, msg.msgId)) {
        this.stats.replied += 1;
        this.logger.info(`已回复访客 session=${maskId(msg.sessionId)} 长度=${finalText.length}`);
      }
    } catch (err) {
      this.stats.failed += 1;
      this.logger.error(`回复发送失败 session=${maskId(msg.sessionId)}：${err?.message ?? err}`);
    }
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
      if (await this.send(msg.sessionId, `补充：${finalText}`, `${msg.msgId}-late`)) {
        this.stats.lateReply += 1;
      }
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
    // 提示发送失败不阻断转人工
    await this.send(msg.sessionId, UNSUPPORTED_NOTICE, `${msg.msgId}-nt`).catch((err) =>
      this.logger.warn(`非文本提示发送失败：${err?.message ?? err}`),
    );
    if (this.cfg.transferOnUnsupported) await this.transfer(msg, 'unsupported');
    return { handled: 'unsupported' };
  }

  async transfer(msg, reason) {
    try {
      const data = await this.api.transferToHuman({ sessionId: msg.sessionId, reason });
      this.stats.transferred += 1;
      // 转人工成功后立即静默：WS 事件可能延迟，等待期间的在飞回复不应再发出
      this.mute(msg.sessionId, `bot_transfer:${reason}`);
      this.logger.info(
        `已转人工 session=${maskId(msg.sessionId)} reason=${reason} queue=${JSON.stringify(data?.queue ?? null)}`,
      );
      return { handled: 'transfer' };
    } catch (err) {
      this.logger.warn(`转人工失败：${err?.message ?? err}`);
      await this.send(msg.sessionId, this.cfg.fallbackReply, `${msg.msgId}-tr`).catch((e) =>
        this.logger.error(`转人工失败后的兜底发送也失败：${e?.message ?? e}`),
      );
      return { handled: 'transfer-failed' };
    }
  }

  async sendFallback(msg, reason) {
    try {
      if (!(await this.send(msg.sessionId, this.cfg.fallbackReply, `${msg.msgId}-fb`))) return;
      this.logger.info(`已发兜底 reason=${reason} session=${maskId(msg.sessionId)}`);
    } catch (err) {
      this.stats.failed += 1;
      this.logger.error(`兜底发送失败：${err?.message ?? err}`);
    }
  }

  async send(sessionId, text, clientMsgId) {
    // 转人工 / 会话关闭后不再发送任何 Bot 消息（含分块续发）
    if (this.isMuted(sessionId)) {
      this.logger.debug(`会话已转人工或已关闭，丢弃待发送消息 session=${maskId(sessionId)}`);
      return false;
    }
    const parts = chunkText(text, 2000);
    let sentChunks = 0;
    let lastErr = null;
    for (let i = 0; i < parts.length; i += 1) {
      const key = i === 0 ? clientMsgId : `${clientMsgId}-${i}`;
      try {
        await this.api.sendMessage({ sessionId, content: parts[i], clientMsgId: key });
        sentChunks += 1;
      } catch (err) {
        lastErr = err;
        this.logger.error(`分块发送失败 chunk=${i}/${parts.length} session=${maskId(sessionId)} err=${err?.message ?? err}`);
        // 后续分块不再尝试，避免产生更混乱的部分消息
        break;
      }
    }
    if (sentChunks < parts.length) {
      // 任何分块失败（含部分成功）都抛出，让调用方能感知消息不完整
      throw new Error(`消息发送不完整（成功 ${sentChunks}/${parts.length} 分块）：${lastErr?.message ?? lastErr}`);
    }
    return true;
  }
}
