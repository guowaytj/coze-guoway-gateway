import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Account } from './account.js';
import { ConfigError, describeConfig, loadConfig } from './config.js';
import { createLogger } from './logger.js';

const STATUS_INTERVAL_MS = 60_000;

async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`配置错误：${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger({ level: cfg.global.logLevel, secrets: cfg.secrets });
  const described = describeConfig(cfg);
  logger.info(`加载配置：${described.accounts.length} 个账号`);
  for (const warning of described.warnings) logger.warn(warning);

  const storeDir = join(process.cwd(), '.data');
  mkdirSync(storeDir, { recursive: true });

  const accounts = cfg.accounts
    .filter((a) => a.enabled)
    .map((a) => new Account(a, { rootLogger: logger, storeDir }));

  if (!accounts.length) {
    logger.error('没有启用中的账号，退出');
    process.exit(1);
  }

  await Promise.all(accounts.map((a) => a.start()));

  // 可选健康检查端点：GET /healthz 返回各账号状态快照，供负载均衡/监控探活
  let healthServer = null;
  if (cfg.global.healthPort > 0) {
    healthServer = createServer((req, res) => {
      if (req.method === 'GET' && req.url.split('?')[0] === '/healthz') {
        const snapshot = {
          uptimeSec: Math.round(process.uptime()),
          accounts: accounts.map((a) => a.snapshot()),
        };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(snapshot));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    healthServer.on('error', (err) => logger.error(`健康检查端口 ${cfg.global.healthPort} 启动失败：${err.message}`));
    healthServer.listen(cfg.global.healthPort, '127.0.0.1');
    logger.info(`健康检查端点已启用：http://127.0.0.1:${cfg.global.healthPort}/healthz`);
  }

  const statusTimer = setInterval(() => {
    for (const account of accounts) {
      logger.info(`状态 ${JSON.stringify(account.snapshot())}`);
    }
  }, STATUS_INTERVAL_MS);
  if (typeof statusTimer.unref === 'function') statusTimer.unref();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`收到 ${signal}，开始优雅退出`);
    clearInterval(statusTimer);
    if (healthServer) healthServer.close();
    await Promise.allSettled(accounts.map((a) => a.stop()));
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error(`未处理的 Promise 拒绝：${reason}`));
  // 未捕获异常意味着进程状态可能已不一致：记录后退出，由 pm2/systemd 等守护进程重启
  process.on('uncaughtException', (err) => {
    logger.error(`未捕获异常，进程退出：${err?.stack ?? err}`);
    process.exit(1);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
