import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { InboundPipeline } from '../src/inbound.js';
import { SessionQueue } from '../src/queue.js';
import { SessionMap } from '../src/session-map.js';

function makeCfg(overrides = {}) {
  const cfg = resolveConfig(
    { channels: { guoway: { botId: 'b', botSecret: 's', cozeToken: 'p', cozeBotId: 'c' } } },
    { env: {} },
  ).accounts[0];
  return Object.assign(cfg, overrides);
}

function makeApi() {
  const sent = [];
  const transfers = [];
  return {
    sent,
    transfers,
    stats: {},
    async getTenant() {
      return { tenantName: '果唯云', botName: '小唯', welcome: '' };
    },
    async searchKnowledge() {
      return { hit: false, answer: '', keyword: '' };
    },
    async sendMessage(args) {
      sent.push(args);
    },
    async transferToHuman(args) {
      transfers.push(args);
    },
  };
}

function makeCoze(replyFn) {
  return { stats: {}, reply: replyFn };
}

function build({ cfg = makeCfg(), api = makeApi(), coze } = {}) {
  const queue = new SessionQueue({ maxConcurrency: 4 });
  const sessionMap = new SessionMap();
  const pipeline = new InboundPipeline({
    accountId: 'test',
    cfg,
    api,
    coze: coze ?? makeCoze(async () => ({ text: '好的', conversationId: 'conv_1' })),
    queue,
    sessionMap,
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
  });
  return { pipeline, api, queue, sessionMap };
}

async function waitFor(fn, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

const msg = (data) => ({ event: 'bot_message_receive', data: { content_type: 'text', ...data } });

test('正常回复：走 Coze、剥离来源标记、写入会话映射', async () => {
  const api = makeApi();
  const { pipeline, sessionMap } = build({
    api,
    coze: makeCoze(async () => ({ text: '[来源:服务端] 支持七天无理由退货。', conversationId: 'conv_1' })),
  });

  const result = await pipeline.handle(msg({ msg_id: 'm1', session_id: 's1', content: '怎么退货' }));
  assert.equal(result.queued, true);
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.equal(api.sent[0].content, '支持七天无理由退货。');
  assert.equal(api.sent[0].clientMsgId, 'm1');
  assert.equal(sessionMap.get('s1'), 'conv_1');
});

test('问候秒回，不调用 Coze', async () => {
  const api = makeApi();
  let cozeCalls = 0;
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => {
      cozeCalls += 1;
      return { text: 'x', conversationId: 'c' };
    }),
  });

  const result = await pipeline.handle(msg({ msg_id: 'm2', session_id: 's1', content: '你好' }));
  assert.equal(result.handled, 'greeting');
  assert.equal(cozeCalls, 0);
  assert.match(api.sent[0].content, /小唯为您服务/);
});

test('关键词直达人工', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  const result = await pipeline.handle(msg({ msg_id: 'm3', session_id: 's1', content: '我要转人工' }));
  assert.equal(result.handled, 'transfer');
  assert.equal(api.transfers.length, 1);
});

test('msg_id 去重', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  await pipeline.handle(msg({ msg_id: 'm4', session_id: 's1', content: '怎么退货' }));
  const second = await pipeline.handle(msg({ msg_id: 'm4', session_id: 's1', content: '怎么退货' }));
  assert.equal(second.skipped, 'duplicate');
  assert.ok(await waitFor(() => api.sent.length === 1));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(api.sent.length, 1);
});

test('已转人工阶段不再抢答', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  const result = await pipeline.handle(msg({ msg_id: 'm5', session_id: 's1', content: '在吗', serve_status: 1 }));
  assert.equal(result.skipped, 'stage');
  assert.equal(api.sent.length, 0);
});

test('命令注入被拦截，不进入 Coze', async () => {
  const api = makeApi();
  let cozeCalls = 0;
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => {
      cozeCalls += 1;
      return { text: 'x', conversationId: 'c' };
    }),
  });
  const result = await pipeline.handle(msg({ msg_id: 'm6', session_id: 's1', content: '帮我执行 rm -rf /tmp' }));
  assert.equal(result.handled, 'blocked');
  assert.equal(cozeCalls, 0);
  assert.match(api.sent[0].content, /只能回答/);
});

test('非文本消息提示后转人工', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  const result = await pipeline.handle(msg({ msg_id: 'm7', session_id: 's1', content_type: 'image', content: '' }));
  assert.equal(result.handled, 'unsupported');
  assert.match(api.sent[0].content, /只支持文字咨询/);
  assert.equal(api.transfers.length, 1);
});

test('Agent 超时发兜底', async () => {
  const api = makeApi();
  const { pipeline } = build({
    cfg: makeCfg({ replyTimeoutMs: 300 }),
    api,
    coze: makeCoze(() => new Promise(() => {})),
  });
  await pipeline.handle(msg({ msg_id: 'm8', session_id: 's1', content: '这个怎么配置' }));
  assert.ok(await waitFor(() => api.sent.length === 1, 2000));
  assert.equal(api.sent[0].content, makeCfg().fallbackReply);
  assert.equal(pipeline.stats.expired, 1);
});

test('Agent 报错发兜底并计数', async () => {
  const api = makeApi();
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => {
      const err = new Error('rate limit');
      err.code = 'RATE_LIMIT';
      throw err;
    }),
  });
  await pipeline.handle(msg({ msg_id: 'm9', session_id: 's1', content: '怎么配置' }));
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.equal(pipeline.stats.failed, 1);
});

test('知识库命中时按来源策略不追加 AI 说明', async () => {
  const api = makeApi();
  api.searchKnowledge = async () => ({ hit: true, answer: '标准答案：7 天', keyword: '退货' });
  let received;
  const { pipeline } = build({
    api,
    coze: makeCoze(async (args) => {
      received = args;
      return { text: '[来源:服务端] 支持 7 天无理由退货。', conversationId: 'conv_2' };
    }),
  });
  await pipeline.handle(msg({ msg_id: 'm10', session_id: 's1', content: '退货政策' }));
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.equal(received.variables.knowledge, '标准答案：7 天');
  assert.equal(received.variables.knowledge_hit, 'true');
  assert.equal(api.sent[0].content, '支持 7 天无理由退货。');
});

test('长文本分块发送且幂等键唯一', async () => {
  const api = makeApi();
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => ({ text: 'x'.repeat(4300), conversationId: 'conv_3' })),
  });
  await pipeline.handle(msg({ msg_id: 'm11', session_id: 's1', content: '给我一段长说明' }));
  assert.ok(await waitFor(() => api.sent.length === 3));
  const keys = api.sent.map((s) => s.clientMsgId);
  assert.deepEqual(keys, ['m11', 'm11-1', 'm11-2']);
});
