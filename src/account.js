import { join } from 'node:path';
import { CozeClient } from './coze-client.js';
import { GuowayApi } from './guoway-api.js';
import { GuowayWs } from './guoway-ws.js';
import { InboundPipeline } from './inbound.js';
import { SessionQueue } from './queue.js';
import { SessionMap } from './session-map.js';

/** 一个账号 = 1 个果唯云 Bot + 1 个 Coze Bot */
export class Account {
  constructor(cfg, { rootLogger, storeDir = null }) {
    this.cfg = cfg;
    this.id = cfg.id;
    this.logger = rootLogger.child(`[${cfg.id}] `);

    this.api = new GuowayApi({
      baseUrl: cfg.baseUrl,
      botId: cfg.botId,
      botSecret: cfg.botSecret,
      endpoints: cfg.endpoints,
      logger: this.logger,
    });

    this.coze = new CozeClient({
      baseUrl: cfg.cozeBaseUrl,
      token: cfg.cozeToken,
      botId: cfg.cozeBotId,
      requestTimeoutMs: cfg.cozeRequestTimeoutMs,
      logger: this.logger,
    });

    this.queue = new SessionQueue({ maxConcurrency: cfg.maxConcurrency, logger: this.logger });

    this.sessionMap = new SessionMap({
      storePath: storeDir ? join(storeDir, `sessions-${cfg.id}.json`) : null,
      logger: this.logger,
    });

    this.pipeline = new InboundPipeline({
      accountId: cfg.id,
      cfg,
      api: this.api,
      coze: this.coze,
      queue: this.queue,
      sessionMap: this.sessionMap,
      logger: this.logger,
    });

    this.ws = new GuowayWs({
      baseUrl: cfg.baseUrl,
      wsPath: cfg.wsPath,
      botId: cfg.botId,
      api: this.api,
      logger: this.logger,
    });

    this.ws.on('message', (payload) => {
      this.pipeline.handle(payload).catch((err) => this.logger.error(`处理入站失败：${err?.message ?? err}`));
    });
    this.ws.on('session', ({ event, data }) => {
      try {
        this.pipeline.handleSessionEvent(event, data);
      } catch (err) {
        this.logger.error(`处理会话事件失败：${err?.message ?? err}`);
      }
    });
    this.ws.on('blocked', () => {
      this.logger.error('渠道已熔断，需人工介入排查多实例占用');
    });
  }

  async start() {
    this.logger.info(`启动中 baseUrl=${this.cfg.baseUrl} cozeBot=${this.cfg.cozeBotId}`);
    await this.ws.start();
  }

  async stop() {
    // 先断新入站，再关通道，最后排空在飞任务，避免退出时留下半发消息
    this.pipeline.beginStop();
    await this.ws.stop();
    await this.queue.drain(10_000);
    await this.sessionMap.flush();
    this.pipeline.destroy();
    this.logger.info('已停止');
  }

  async probe() {
    try {
      const info = await this.api.ping();
      return { ok: true, info };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  snapshot() {
    return {
      id: this.id,
      name: this.cfg.name,
      status: this.ws.status,
      ws: this.ws.stats,
      pipeline: this.pipeline.snapshot(),
    };
  }
}
