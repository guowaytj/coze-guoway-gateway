/**
 * Coze 发起对话客户端（/v3/chat，流式）。
 * 只取 type=answer 的最终文本，其余 function_call / tool_response / follow_up / verbose 全部丢弃。
 */

export const CozeErrorCode = {
  AUTH: 'AUTH',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',   // BUG-6: 401 token 可能过期/无效
  FORBIDDEN: 'FORBIDDEN',           // BUG-6: 403 权限不足（token 对 botId 无权限）
  CONVERSATION_BUSY: 'CONVERSATION_BUSY',
  RATE_LIMIT: 'RATE_LIMIT',
  BAD_REQUEST: 'BAD_REQUEST',
  CHAT_FAILED: 'CHAT_FAILED',
  REQUIRES_ACTION: 'REQUIRES_ACTION',
  TIMEOUT: 'TIMEOUT',
  NETWORK: 'NETWORK',
  EMPTY: 'EMPTY',
};

export class CozeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CozeError';
    this.code = code;
    Object.assign(this, extra);
  }

  get retryable() {
    return this.code === CozeErrorCode.RATE_LIMIT || this.code === CozeErrorCode.NETWORK;
  }
}

function mapHttpError(status, bodyText) {
  let code;
  let msg = '';
  try {
    const parsed = JSON.parse(bodyText);
    code = parsed.code;
    msg = parsed.msg ?? parsed.message ?? '';
  } catch {
    msg = String(bodyText ?? '').slice(0, 300);
  }
  const detail = `HTTP ${status}${code ? ` code=${code}` : ''}${msg ? ` ${msg}` : ''}`;

  // 一个会话中只能有一个进行中的对话
  if (String(code) === '4016') {
    return new CozeError(CozeErrorCode.CONVERSATION_BUSY, `会话已有进行中的对话：${detail}`, { status, remoteCode: code });
  }
  if (status === 401) {
    return new CozeError(CozeErrorCode.TOKEN_EXPIRED, `Coze token 无效或已过期：${detail}`, { status, remoteCode: code });
  }
  if (status === 403) {
    return new CozeError(CozeErrorCode.FORBIDDEN, `Coze token 对该 botId 无权限：${detail}`, { status, remoteCode: code });
  }
  if (status === 429) {
    return new CozeError(CozeErrorCode.RATE_LIMIT, `Coze 限流：${detail}`, { status, remoteCode: code });
  }
  if (status === 400 || status === 404 || status === 422) {
    return new CozeError(CozeErrorCode.BAD_REQUEST, `Coze 请求被拒绝：${detail}`, { status, remoteCode: code });
  }
  return new CozeError(CozeErrorCode.NETWORK, `Coze 服务异常：${detail}`, { status, remoteCode: code });
}

function parseSseBlock(block) {
  let event = 'message';
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  const raw = dataLines.join('\n');
  if (!raw) return { event, data: null };
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: null };
  }
}

export class CozeClient {
  constructor({
    baseUrl = 'https://api.coze.cn',
    token,
    botId,
    requestTimeoutMs = 120000,
    fetchImpl = globalThis.fetch,
    logger = null,
  } = {}) {
    if (!token) throw new Error('CozeClient 缺少访问令牌');
    if (!botId) throw new Error('CozeClient 缺少 botId');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.botId = botId;
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetch = fetchImpl;
    this.logger = logger;
    this.stats = { calls: 0, ok: 0, failed: 0, timedOut: 0, busy: 0 };
  }

  /**
   * @param {object} params
   * @param {string} params.userId        脱敏后的访客标识
   * @param {string} [params.conversationId]
   * @param {string} params.text          已包裹护栏的访客消息
   * @param {Record<string,string>} [params.variables] 传给智能体 prompt 的变量
   * @param {number} [params.timeoutMs]
   * @returns {Promise<{text:string, conversationId:string|null, chatId:string|null, usage:object|null}>}
   */
  async reply({ userId, conversationId, text, variables, timeoutMs }) {
    if (!userId) throw new CozeError(CozeErrorCode.BAD_REQUEST, '缺少 userId');
    if (!text) throw new CozeError(CozeErrorCode.EMPTY, '消息内容为空');

    const url = new URL(`${this.baseUrl}/v3/chat`);
    if (conversationId) url.searchParams.set('conversation_id', conversationId);

    const payload = {
      bot_id: this.botId,
      user_id: userId,
      stream: true,
      auto_save_history: true,
      additional_messages: [{ role: 'user', content: text, content_type: 'text' }],
    };
    if (variables && Object.keys(variables).length) payload.custom_variables = variables;

    const controller = new AbortController();
    const budget = Math.max(300, Math.min(timeoutMs ?? this.requestTimeoutMs, this.requestTimeoutMs));
    const timer = setTimeout(() => controller.abort(), budget);
    if (typeof timer.unref === 'function') timer.unref();

    this.stats.calls += 1;
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        this.stats.timedOut += 1;
        throw new CozeError(CozeErrorCode.TIMEOUT, `Coze 请求超时（${budget}ms）`);
      }
      this.stats.failed += 1;
      throw new CozeError(CozeErrorCode.NETWORK, `Coze 请求失败：${err?.message ?? err}`);
    }

    if (!res.ok) {
      // 读错误体时保持 timer 生效：服务端挂死时由超时 abort 终止读取，避免永久悬挂
      const bodyText = await res.text().catch(() => '');
      clearTimeout(timer);
      const error = mapHttpError(res.status, bodyText);
      if (error.code === CozeErrorCode.CONVERSATION_BUSY) this.stats.busy += 1;
      this.stats.failed += 1;
      throw error;
    }
    if (!res.body) {
      clearTimeout(timer);
      this.stats.failed += 1;
      throw new CozeError(CozeErrorCode.NETWORK, 'Coze 返回了空响应体');
    }

    const answers = [];
    let deltaText = '';
    let convId = conversationId ?? null;
    let chatId = null;
    let usage = null;
    let failure = null;

    const consume = (block) => {
      const { event, data } = parseSseBlock(block);
      if (!data) return;
      if (data.conversation_id) convId = data.conversation_id;
      if (data.chat_id) chatId = data.chat_id;

      switch (event) {
        case 'conversation.message.completed':
          if (data.type === 'answer' && typeof data.content === 'string' && data.content.trim()) {
            answers.push(data.content);
          }
          break;
        case 'conversation.message.delta':
          if (data.type === 'answer' && typeof data.content === 'string') deltaText += data.content;
          break;
        case 'conversation.chat.completed':
          usage = data.usage ?? null;
          break;
        case 'conversation.chat.failed':
          failure = data.last_error ?? { code: data.code, msg: data.msg };
          break;
        case 'conversation.chat.requires_action':
          failure = { code: CozeErrorCode.REQUIRES_ACTION, msg: '智能体要求端插件执行，网关模式不支持' };
          break;
        case 'error':
          failure = { code: data.code, msg: data.msg ?? data.message };
          break;
        default:
          break;
      }
    };

    const decoder = new TextDecoder();
    let buffer = '';
    // SSE 规范允许 LF/CR/CRLF 任意行结束符，块分隔按兼容模式匹配
    const SEP = /\r?\n\r?\n/;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let m;
        while ((m = SEP.exec(buffer)) !== null) {
          const block = buffer.slice(0, m.index);
          buffer = buffer.slice(m.index + m[0].length);
          if (block.trim()) consume(block);
        }
      }
      if (buffer.trim()) consume(buffer);
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        this.stats.timedOut += 1;
        throw new CozeError(CozeErrorCode.TIMEOUT, `Coze 流式响应超时（${budget}ms）`);
      }
      this.stats.failed += 1;
      throw new CozeError(CozeErrorCode.NETWORK, `Coze 流式读取失败：${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }

    if (failure) {
      this.stats.failed += 1;
      throw new CozeError(CozeErrorCode.CHAT_FAILED, `Coze 对话失败：${failure.msg ?? JSON.stringify(failure)}`, {
        remoteCode: failure.code,
      });
    }

    const text2 = (answers.join('\n').trim() || deltaText.trim()).trim();
    if (!text2) {
      this.stats.failed += 1;
      throw new CozeError(CozeErrorCode.EMPTY, 'Coze 返回了空回复');
    }

    this.stats.ok += 1;
    return { text: text2, conversationId: convId, chatId, usage };
  }
}
