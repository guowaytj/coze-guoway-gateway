import { readFileSync } from 'node:fs';

export const DEFAULTS = {
  enabled: true,
  name: 'Guoway IM',
  baseUrl: 'https://kf.guoway.net',
  wsPath: '/ws', // 与探测核对结果一致：仅 /ws 响应 upgrade（见 README）
  dmPolicy: 'open',
  allowFrom: [],
  autoTransferKeywords: ['转人工', '人工客服', '找人工', '人工'],
  transferOnUnsupported: true,
  fallbackReply: '抱歉，这个问题我这边暂时没法准确回答，已经为你转接人工同事，请稍候。',
  fallbackOnEmpty: true,
  replyTimeoutMs: 45000,
  lateReplyGraceMs: 0,
  greetingFastReply: true,
  greetingText: '',
  maxConcurrency: 8,
  blockCommandInput: true,
  commandBlockReply: '抱歉，我只能回答产品与使用相关问题。',
  sanitizeAgentOutput: true,
  knowledgeRequireSource: true,
  knowledgeEnabled: true,
  knowledgeTimeoutMs: 3000,
  tenantCacheMs: 10 * 60 * 1000,
  minBudgetMs: 3000,
  logLevel: 'info',
  healthPort: 0, // 0 = 不启用健康检查 HTTP 端点
  cozeBaseUrl: 'https://api.coze.cn',
  cozeToken: '',
  cozeRequestTimeoutMs: 120000,
  endpoints: {
    token: '/api/v1/bot/token',
    messages: '/api/v1/bot/messages',
    transfer: '/api/v1/bot/sessions/{sessionId}/transfer',
    history: '/api/v1/bot/sessions/{sessionId}/messages',
    sessions: '/api/v1/bot/sessions',
    tenant: '/api/v1/bot/tenant',
    knowledge: '/api/v1/bot/knowledge/search',
    ping: '/api/v1/bot/ping',
  },
};

const NUMBER_RULES = [
  ['replyTimeoutMs', 5000, 55000],
  ['maxConcurrency', 1, 64],
  ['knowledgeTimeoutMs', 200, 10000],
  ['minBudgetMs', 0, 20000],
  ['cozeRequestTimeoutMs', 10000, 300000],
];

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function envOverrides(env = process.env) {
  const out = {};
  if (env.GUOWAY_BASE_URL) out.baseUrl = env.GUOWAY_BASE_URL;
  if (env.GUOWAY_BOT_ID) out.botId = env.GUOWAY_BOT_ID;
  if (env.GUOWAY_BOT_SECRET) out.botSecret = env.GUOWAY_BOT_SECRET;
  if (env.COZE_API_BASE) out.cozeBaseUrl = env.COZE_API_BASE;
  if (env.COZE_API_TOKEN) out.cozeToken = env.COZE_API_TOKEN;
  if (env.COZE_BOT_ID) out.cozeBotId = env.COZE_BOT_ID;
  if (env.LOG_LEVEL) out.logLevel = env.LOG_LEVEL;
  if (env.GUOWAY_HEALTH_PORT) out.healthPort = Number(env.GUOWAY_HEALTH_PORT);
  return out;
}

function clampNumbers(cfg) {
  for (const [key, min, max] of NUMBER_RULES) {
    const n = Number(cfg[key]);
    cfg[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : DEFAULTS[key];
  }
  // healthPort：0（禁用）或合法端口
  const hp = Number(cfg.healthPort);
  cfg.healthPort = Number.isFinite(hp) && hp >= 0 && hp <= 65535 ? Math.trunc(hp) : 0;
  // 迟到宽限永远不能把回复推出服务端 60s 窗口
  const graceCap = Math.max(0, 59000 - cfg.replyTimeoutMs);
  const grace = Number(cfg.lateReplyGraceMs);
  cfg.lateReplyGraceMs = Number.isFinite(grace) ? Math.min(graceCap, Math.max(0, Math.trunc(grace))) : 0;
  return cfg;
}

function validateAccount(cfg, id) {
  const missing = [];
  if (!cfg.botId) missing.push('botId');
  if (!cfg.botSecret) missing.push('botSecret');
  if (!cfg.cozeBotId) missing.push('cozeBotId');
  if (missing.length) {
    throw new ConfigError(`账号 [${id}] 配置不完整，缺少：${missing.join(', ')}`);
  }
  if (!/^https?:\/\//i.test(String(cfg.baseUrl))) {
    throw new ConfigError(`账号 [${id}] 的 baseUrl 必须以 http(s) 开头：${cfg.baseUrl}`);
  }
  if (!/^https?:\/\//i.test(String(cfg.cozeBaseUrl))) {
    throw new ConfigError(`账号 [${id}] 的 cozeBaseUrl 必须以 http(s) 开头：${cfg.cozeBaseUrl}`);
  }
  if (!cfg.cozeToken) {
    throw new ConfigError(`账号 [${id}] 缺少 Coze 访问令牌（cozeToken / COZE_API_TOKEN）`);
  }
  return cfg;
}

/**
 * 解析 channels.guoway 配置。
 * 规则：顶层字段是默认值，accounts.<id> 覆盖；一旦配置了 accounts，只有其中的账号会启动。
 * 每个账号 = 1 个果唯云 Bot + 1 个 Coze Bot（1:1）。
 */
export function resolveConfig(raw, { env = process.env } = {}) {
  const root = isPlainObject(raw) ? raw : {};
  const channel = root.channels?.guoway ?? root.guoway ?? root;
  const withEnv = deepMerge(channel, envOverrides(env));

  const globalCfg = clampNumbers(deepMerge(DEFAULTS, { ...withEnv, accounts: undefined }));

  const accountsRaw = withEnv.accounts;
  const list = [];

  if (isPlainObject(accountsRaw) && Object.keys(accountsRaw).length > 0) {
    for (const [id, patch] of Object.entries(accountsRaw)) {
      const merged = clampNumbers(deepMerge(globalCfg, patch));
      list.push(validateAccount({ ...merged, id }, id));
    }
  } else {
    list.push(validateAccount({ ...globalCfg, id: 'default' }, 'default'));
  }

  // 1:1 映射校验：同一个 Coze Bot 被多个果唯云 Bot 复用通常是配置失误
  const warnings = [];
  const seen = new Map();
  for (const acc of list) {
    if (seen.has(acc.cozeBotId)) {
      warnings.push(
        `账号 [${acc.id}] 与 [${seen.get(acc.cozeBotId)}] 共用同一个 Coze Bot（${acc.cozeBotId}），知识库与人设会混在一起`,
      );
    } else {
      seen.set(acc.cozeBotId, acc.id);
    }
  }

  return {
    global: globalCfg,
    accounts: list,
    warnings,
    secrets: list.flatMap((a) => [a.botSecret, a.cozeToken]).filter(Boolean),
  };
}

export function loadConfig(path = process.env.GUOWAY_CONFIG || './config.json') {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`读取配置文件失败（${path}）：${err.message}`);
  }
  return resolveConfig(raw);
}

/** 对外展示用，剔除密钥 */
export function describeConfig(cfg) {
  return {
    warnings: cfg.warnings,
    accounts: cfg.accounts.map((a) => ({
      id: a.id,
      name: a.name,
      baseUrl: a.baseUrl,
      botId: a.botId,
      cozeBotId: a.cozeBotId,
      enabled: a.enabled,
      replyTimeoutMs: a.replyTimeoutMs,
      lateReplyGraceMs: a.lateReplyGraceMs,
      maxConcurrency: a.maxConcurrency,
      dmPolicy: a.dmPolicy,
    })),
  };
}
