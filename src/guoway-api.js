import { unwrapData } from './util.js';

export const GuowayErrorCode = {
  AUTH: 'AUTH',
  SESSION_CLOSED: 'SESSION_CLOSED',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMIT: 'RATE_LIMIT',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  HTTP: 'HTTP',
};

export class GuowayError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'GuowayError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** 读取并丢弃未消费的响应体，undici 下不消费 body 会占用连接直到 GC */
async function discardBody(res) {
  try {
    await res.text();
  } catch {
    /* 忽略读取失败 */
  }
}

/** 把 /sessions/{sessionId}/messages 这类模板填成真实路径 */
function fillPath(template, sessionId) {
  const tpl = String(template ?? '');
  const id = encodeURIComponent(String(sessionId ?? ''));
  if (tpl.includes('{sessionId}')) return tpl.split('{sessionId}').join(id);
  if (tpl.includes(':sessionId')) return tpl.split(':sessionId').join(id);
  // 模板没有占位符时抛异常，避免静默拼接出错误路径难排查
  throw new Error(`endpoint 模板 "${tpl}" 未包含 {sessionId} 或 :sessionId 占位符`);
}

/**
 * 果唯云 Bot HTTP 客户端。
 * 端点路径可通过 config.endpoints 覆盖，未确认的接口不需要改代码。
 */
export class GuowayApi {
  constructor({
    baseUrl,
    botId,
    botSecret,
    endpoints,
    timeoutMs = 10000,
    fetchImpl = globalThis.fetch,
    logger = null,
  } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.botId = botId;
    this.botSecret = botSecret;
    this.endpoints = endpoints;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.logger = logger;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.tokenPromise = null; // BUG-2: 并发 token 刷新合并
    this.stats = { requests: 0, failures: 0, tokenRefreshes: 0, sent: 0, transferred: 0 };
  }

  invalidateToken() {
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  async getToken(force = false) {
    if (!force && this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;

    // BUG-2: 并发刷新合并；force 时先等已在飞的刷新完成，避免多路 401 同时重复取 token
    if (this.tokenPromise) {
      if (!force) return this.tokenPromise;
      await this.tokenPromise.catch(() => {});
      if (this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    }

    const p = (async () => {
      const body = await this.request('POST', this.endpoints.token, {
        auth: false,
        body: { bot_id: this.botId, bot_secret: this.botSecret },
        retryAuth: false,
      });
      const data = unwrapData(body) ?? {};
      const token = data.access_token ?? data.token ?? data.accessToken;
      if (!token) throw new GuowayError(GuowayErrorCode.AUTH, '获取 Bot token 失败：响应中没有 access_token');
      const expiresIn = Number(data.expires_in ?? data.expiresIn ?? 7200);
      this.token = token;
      this.tokenExpiresAt = Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 7200) * 1000;
      this.stats.tokenRefreshes += 1;
      return token;
    })();

    this.tokenPromise = p;
    try {
      return await p;
    } finally {
      // 只清理自己创建的那次，不覆盖后继刷新
      if (this.tokenPromise === p) this.tokenPromise = null;
    }
  }

  async request(method, path, { body, query, auth = true, timeoutMs, retryAuth = true } = {}) {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }

    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${await this.getToken()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    this.stats.requests += 1;
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.stats.failures += 1;
      if (err?.name === 'AbortError') throw new GuowayError(GuowayErrorCode.TIMEOUT, `${method} ${path} 超时`);
      throw new GuowayError(GuowayErrorCode.NETWORK, `${method} ${path} 失败：${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 401 && auth && retryAuth) {
      await discardBody(res); // 不丢弃旧 body 会泄漏连接
      this.invalidateToken();
      await this.getToken(true);
      return this.request(method, path, { body, query, auth, timeoutMs, retryAuth: false });
    }
    if (res.status === 409) {
      await discardBody(res);
      throw new GuowayError(GuowayErrorCode.SESSION_CLOSED, `${method} ${path} 409：会话已转人工或已关闭`, {
        status: 409,
      });
    }
    if (res.status === 429) {
      await discardBody(res);
      throw new GuowayError(GuowayErrorCode.RATE_LIMIT, `${method} ${path} 429：限流`, { status: 429 });
    }
    if (!res.ok) {
      this.stats.failures += 1;
      const code = res.status === 401 || res.status === 403 ? GuowayErrorCode.AUTH : GuowayErrorCode.HTTP;
      // SEC-3: 只保留 status 和简短提示，完整 body 只在 debug 级别记录
      const safeMsg = `${method} ${path} 返回 ${res.status}`;
      try {
        const text = await res.text();
        this.logger?.debug(`HTTP ${res.status} body=${text.slice(0, 300)}`);
      } catch { /* 忽略读取失败 */ }
      throw new GuowayError(code, safeMsg, { status: res.status });
    }
    if (res.status === 204) return {};
    const text = await res.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  async sendMessage({ sessionId, content, clientMsgId }) {
    if (!sessionId) throw new GuowayError(GuowayErrorCode.HTTP, 'sendMessage 缺少 sessionId');
    if (!content) return null;
    const body = await this.request('POST', this.endpoints.messages, {
      body: {
        session_id: sessionId,
        content,
        content_type: 'text',
        msg_type: 'text',
        client_msg_id: clientMsgId,
      },
    });
    this.stats.sent += 1;
    return unwrapData(body);
  }

  async transferToHuman({ sessionId, reason }) {
    if (!sessionId) throw new GuowayError(GuowayErrorCode.HTTP, 'transferToHuman 缺少 sessionId');
    const body = await this.request('POST', fillPath(this.endpoints.transfer, sessionId), {
      body: { reason: reason ?? 'visitor_request' },
    });
    this.stats.transferred += 1;
    return unwrapData(body);
  }

  async getTenant() {
    const body = await this.request('GET', this.endpoints.tenant);
    const data = unwrapData(body) ?? {};
    return {
      tenantName: data.tenant_name ?? data.tenantName ?? data.name ?? '',
      botName: data.bot_name ?? data.botName ?? data.robot_name ?? '',
      welcome: data.welcome ?? data.welcome_text ?? data.greeting ?? '',
      workTime: data.work_time ?? data.workTime ?? '',
    };
  }

  /** @returns {Promise<{hit:boolean, answer:string, keyword:string}>} */
  async searchKnowledge(query, { timeoutMs } = {}) {
    const body = await this.request('GET', this.endpoints.knowledge, {
      query: { q: query },
      timeoutMs: timeoutMs ?? 3000,
    });
    const data = unwrapData(body) ?? {};
    const hit = Boolean(data.hit ?? data.matched ?? data.found ?? data.answer);
    return {
      hit,
      answer: String(data.answer ?? data.content ?? data.text ?? ''),
      keyword: String(data.keyword ?? data.matched_keyword ?? ''),
    };
  }

  async getHistory({ sessionId, limit = 30 } = {}) {
    if (!sessionId) throw new GuowayError(GuowayErrorCode.HTTP, 'getHistory 缺少 sessionId');
    const body = await this.request('GET', fillPath(this.endpoints.history, sessionId), {
      query: { limit },
    });
    const data = unwrapData(body);
    return Array.isArray(data) ? data : (data?.messages ?? data?.list ?? []);
  }

  async listSessions({ page = 1, pageSize = 20, status } = {}) {
    const body = await this.request('GET', this.endpoints.sessions, {
      query: { page, page_size: pageSize, status },
    });
    const data = unwrapData(body);
    return Array.isArray(data) ? data : (data?.list ?? data?.sessions ?? []);
  }

  async ping() {
    const body = await this.request('GET', this.endpoints.ping);
    return unwrapData(body);
  }
}
