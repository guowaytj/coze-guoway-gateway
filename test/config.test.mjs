import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, describeConfig, resolveConfig } from '../src/config.js';

const base = {
  botId: 'bot_1',
  botSecret: 'secret_1',
  cozeToken: 'pat_1',
  cozeBotId: '7400000000000000001',
};

const creds = {
  botSecret: 'secret_1',
  cozeBotId: '7400000000000000001',
};

test('单账号：顶层字段直接生效', () => {
  const cfg = resolveConfig({ channels: { guoway: { ...base } } }, { env: {} });
  assert.equal(cfg.accounts.length, 1);
  assert.equal(cfg.accounts[0].id, 'default');
  assert.equal(cfg.accounts[0].cozeBotId, base.cozeBotId);
});

test('多账号：顶层是默认值，accounts 覆盖；配置了 accounts 后不额外启动 default', () => {
  const cfg = resolveConfig(
    {
      channels: {
        guoway: {
          baseUrl: 'https://kf.guoway.net',
          cozeToken: 'pat_shared',
          accounts: {
            sales: { ...creds, botId: 'bot_sales', name: '售前' },
            support: { ...creds, botId: 'bot_support', cozeBotId: '7400000000000000002', replyTimeoutMs: 30000 },
          },
        },
      },
    },
    { env: {} },
  );
  assert.equal(cfg.accounts.length, 2);
  assert.deepEqual(
    cfg.accounts.map((a) => a.id),
    ['sales', 'support'],
  );
  const support = cfg.accounts[1];
  assert.equal(support.botId, 'bot_support');
  assert.equal(support.replyTimeoutMs, 30000);
  assert.equal(support.cozeToken, 'pat_shared');
  assert.equal(support.baseUrl, 'https://kf.guoway.net');
});

test('缺少 cozeBotId 直接报错（1:1 映射是硬要求）', () => {
  assert.throws(
    () => resolveConfig({ channels: { guoway: { ...base, cozeBotId: '' } } }, { env: {} }),
    (err) => err instanceof ConfigError && /cozeBotId/.test(err.message),
  );
});

test('超时参数被钳制，迟到宽限不会越过 60s 窗口', () => {
  const cfg = resolveConfig(
    { channels: { guoway: { ...base, replyTimeoutMs: 99999, lateReplyGraceMs: 99999 } } },
    { env: {} },
  );
  assert.equal(cfg.accounts[0].replyTimeoutMs, 55000);
  assert.equal(cfg.accounts[0].lateReplyGraceMs, 4000);
});

test('多个果唯云 Bot 共用一个 Coze Bot 时给出告警', () => {
  const cfg = resolveConfig(
    {
      channels: {
        guoway: {
          cozeToken: 'pat_1',
          accounts: {
            a: { ...base, botId: 'bot_a' },
            b: { ...base, botId: 'bot_b' },
          },
        },
      },
    },
    { env: {} },
  );
  assert.equal(cfg.warnings.length, 1);
  assert.match(cfg.warnings[0], /共用同一个 Coze Bot/);
});

test('describeConfig 不泄露密钥', () => {
  const cfg = resolveConfig({ channels: { guoway: { ...base } } }, { env: {} });
  const text = JSON.stringify(describeConfig(cfg));
  assert.ok(!text.includes('secret_1'));
  assert.ok(!text.includes('pat_1'));
});

test('环境变量可作为兜底', () => {
  const cfg = resolveConfig(
    { channels: { guoway: {} } },
    { env: { GUOWAY_BOT_ID: 'bot_env', GUOWAY_BOT_SECRET: 'sec_env', COZE_API_TOKEN: 'pat_env', COZE_BOT_ID: '7409' } },
  );
  assert.equal(cfg.accounts[0].botId, 'bot_env');
  assert.equal(cfg.accounts[0].cozeBotId, '7409');
});
