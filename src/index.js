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
    await Promise.allSettled(accounts.map((a) => a.stop()));
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error(`未处理的 Promise 拒绝：${reason}`));
  process.on('uncaughtException', (err) => logger.error(`未捕获异常：${err?.stack ?? err}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
