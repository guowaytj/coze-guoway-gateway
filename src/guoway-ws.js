import { EventEmitter } from 'node:events';
import { backoffDelay } from './util.js';

/**
 * 果唯云 Bot WebSocket 客户端。
 * - 指数退避重连（1s–30s + 抖动）
 * - 401 / bot_auth_revoked 自动刷新 token 后重连
 * - 连续「连上就被踢」判定多实例占用，熔断为 blocked
 */
export class GuowayWs extends EventEmitter {
  constructor({
    baseUrl,
    wsPath = '/ws',
    botId,
    api,
    logger,
    heartbeatMs = 30000,
    maxKicked = 5,
    WebSocketImpl = globalThis.WebSocket,
  }) {
    super();
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.wsPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
    this.botId = botId;
    this.api = api;
    this.logger = logger;
    this.heartbeatMs = heartbeatMs;
    this.maxKicked = maxKicked;
    this.WebSocketImpl = WebSocketImpl;

    this.ws = null;
    this.stopped = false;
    this.attempt = 0;
    this.kickedCount = 0;
    this.connectedAt = 0;
    this.lastActivityAt = 0; // BUG-5: 最近一次收到对端数据的时间
    this.status = 'idle';
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.halfOpenTimer = null; // BUG-5: 半开连接检测定时器
    this.stats = { received: 0, reconnects: 0, kicks: 0, sessionEvents: 0 };
  }

  buildUrl(token) {
    const url = new URL(`${this.baseUrl}${this.wsPath}`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('bot_id', this.botId);
    url.searchParams.set('token', token);
    return url.toString();
  }

  async start() {
    // reconnecting 等待中（ws=null、定时器在等）时不得直接 connect，否则与定时器重连形成双连接，
    // 可能触发服务端互踢并误判为多实例占用；熔断（blocked）后也不允许绕过重启
    if (this.ws || this.stopped || this.reconnectTimer || this.status === 'blocked') return;
    this.stopped = false;
    await this.connect();
  }

  async connect() {
    if (this.stopped) return;
    let token;
    try {
      token = await this.api.getToken();
    } catch (err) {
      this.logger?.error(`获取 token 失败：${err.message}`);
      this.scheduleReconnect();
      return;
    }

    const url = this.buildUrl(token);
    this.status = 'connecting';
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (err) {
      this.logger?.error(`创建 WebSocket 失败：${err.message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.status = 'connected';
      this.connectedAt = Date.now();
      this.lastActivityAt = Date.now();
      this.logger?.info('Bot 已连接');
      this.startHeartbeat();
      this.emit('open');
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.lastActivityAt = Date.now(); // BUG-5: 任何消息都算活性证明
      const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      this.handleRaw(raw);
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.stopHalfOpenCheck();
      this.lastActivityAt = 0;
      const lived = this.connectedAt ? Date.now() - this.connectedAt : 0;
      this.connectedAt = 0;
      this.logger?.warn(`连接关闭 code=${event?.code ?? '-'} 存活=${Math.round(lived / 1000)}s`);

      if (this.stopped) {
        this.status = 'stopped';
        return;
      }
      if (lived > 0 && lived < 3000) {
        this.kickedCount += 1;
        this.stats.kicks += 1;
        if (this.kickedCount >= this.maxKicked) {
          this.status = 'blocked';
          this.logger?.error(
            `连续 ${this.kickedCount} 次「连上就被踢」，判定同一 Bot 被多实例占用，已熔断停止重连`,
          );
          this.emit('blocked');
          return;
        }
      } else {
        this.kickedCount = 0;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close 事件会紧随其后，这里只做状态记录，避免重复重连
      if (this.ws === ws) this.status = 'error';
    });
  }

  handleRaw(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger?.debug(`收到非 JSON 帧：${raw.slice(0, 120)}`);
      return;
    }

    const code = parsed?.code ?? parsed?.error_code;
    if (code === 401 || code === 403 || parsed?.event === 'bot_auth_revoked' || parsed?.type === 'bot_auth_revoked') {
      this.logger?.warn('凭证被吊销或失效，刷新 token 后重连');
      this.api.invalidateToken();
      this.ws?.close();
      return;
    }

    const event = parsed?.event ?? parsed?.type;
    // 坐席接入 / 会话关闭：交给流水线立即静默该会话，不等下一条消息的 serve_status
    if (event === 'session_transfer' || event === 'session_closed') {
      this.stats.sessionEvents += 1;
      this.emit('session', { event, data: parsed?.data ?? {} });
      return;
    }
    if (event === 'bot_message_receive' || event === 'message' || parsed?.msg_id) {
      this.stats.received += 1;
      this.emit('message', parsed);
      return;
    }
    this.logger?.debug(`忽略事件 ${event ?? 'unknown'}`);
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      try {
        this.ws?.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch (err) {
        this.logger?.debug(`心跳发送失败：${err.message}`);
      }
    }, this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();

    // BUG-5: 启动半开连接检测 — 连续 3 个心跳周期没收到任何对端数据则主动重连
    this.startHalfOpenCheck();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  startHalfOpenCheck() {
    this.stopHalfOpenCheck();
    const interval = this.heartbeatMs;
    this.halfOpenTimer = setInterval(() => {
      const sinceLast = Date.now() - this.lastActivityAt;
      const threshold = interval * 3;
      if (this.lastActivityAt > 0 && sinceLast > threshold) {
        this.logger?.warn(`连续 ${Math.round(sinceLast / 1000)}s 未收到任何对端数据，判定半开连接，主动关闭重连`);
        try { this.ws?.close(4000, 'half-open detected'); } catch { /* */ }
      }
    }, interval);
    if (typeof this.halfOpenTimer.unref === 'function') this.halfOpenTimer.unref();
  }

  stopHalfOpenCheck() {
    if (this.halfOpenTimer) {
      clearInterval(this.halfOpenTimer);
      this.halfOpenTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.attempt += 1;
    this.stats.reconnects += 1;
    const delay = backoffDelay(this.attempt, { baseMs: 1000, maxMs: 30000 });
    this.status = 'reconnecting';
    this.logger?.info(`将在 ${delay}ms 后重连（第 ${this.attempt} 次）`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => this.logger?.error(`重连失败：${err.message}`));
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  async stop() {
    this.stopped = true;
    this.status = 'stopped';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.stopHalfOpenCheck();
    this.lastActivityAt = 0;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'stop');
      } catch {
        // 忽略关闭异常
      }
    }
  }
}
