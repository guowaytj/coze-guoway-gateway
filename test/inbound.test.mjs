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

test('Coze 请求预算收敛在 60s 窗口内，不再用完整 cozeRequestTimeoutMs', async () => {
  const api = makeApi();
  let received;
  const { pipeline } = build({
    api,
    coze: makeCoze(async (args) => {
      received = args;
      return { text: 'ok', conversationId: 'c' };
    }),
  });
  await pipeline.handle(msg({ msg_id: 'b1', session_id: 's1', content: '怎么退货' }));
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.ok(received.timeoutMs <= 59000, `预算 ${received.timeoutMs} 应 ≤ 59000`);
  assert.equal(received.timeoutMs, Math.min(
    makeCfg().cozeRequestTimeoutMs,
    makeCfg().replyTimeoutMs + makeCfg().lateReplyGraceMs,
  ), '预算应为 min(cozeTimeout, 回复超时+迟到宽限)');
});

test('分块发送部分失败时计入 failed，不谎报已回复', async () => {
  const api = makeApi();
  let n = 0;
  api.sendMessage = async (args) => {
    n += 1;
    if (n === 2) throw new Error('network down');
    api.sent.push(args);
  };
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => ({ text: 'x'.repeat(4300), conversationId: 'c' })),
  });
  await pipeline.handle(msg({ msg_id: 'p1', session_id: 's1', content: '长回复' }));
  assert.ok(await waitFor(() => pipeline.stats.failed === 1));
  assert.equal(pipeline.stats.replied, 0);
});

test('同会话洪发时被限流，不再无限排队', async () => {
  const api = makeApi();
  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  const { pipeline } = build({
    api,
    coze: makeCoze(() => late.then(() => ({ text: 'ok', conversationId: 'c' }))),
  });
  const r1 = await pipeline.handle(msg({ msg_id: 'f1', session_id: 's1', content: '问题一' }));
  const r2 = await pipeline.handle(msg({ msg_id: 'f2', session_id: 's1', content: '问题二' }));
  const r3 = await pipeline.handle(msg({ msg_id: 'f3', session_id: 's1', content: '问题三' }));
  const r4 = await pipeline.handle(msg({ msg_id: 'f4', session_id: 's1', content: '问题四' }));
  assert.equal(r1.queued, true);
  assert.equal(r2.queued, true);
  assert.equal(r3.queued, true);
  assert.equal(r4.skipped, 'throttled');
  assert.equal(pipeline.stats.throttled, 1);
  assert.ok(await waitFor(() => api.sent.some((s) => /正在处理中/.test(s.content))));
  resolveLate({ text: 'ok', conversationId: 'c' });
  await waitFor(() => pipeline.queued.size === 0, 2000);
});

test('超长访客消息被截断后才送模型', async () => {
  const api = makeApi();
  let received;
  const { pipeline } = build({
    api,
    coze: makeCoze(async (args) => {
      received = args;
      return { text: 'ok', conversationId: 'c' };
    }),
  });
  await pipeline.handle(msg({ msg_id: 'L1', session_id: 's1', content: '啊'.repeat(5000) }));
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.ok(received.text.length < 4200, `包裹后长度 ${received.text.length} 应接近 4000+固定前缀`);
});

test('beginStop 后新消息直接丢弃', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  pipeline.beginStop();
  const result = await pipeline.handle(msg({ msg_id: 'st1', session_id: 's1', content: '在吗' }));
  assert.equal(result.skipped, 'stopping');
  assert.equal(api.sent.length, 0);
});

test('会话事件：session_transfer 后消息不再进入模型', async () => {
  const api = makeApi();
  let cozeCalls = 0;
  const { pipeline } = build({
    api,
    coze: makeCoze(async () => {
      cozeCalls += 1;
      return { text: 'ok', conversationId: 'c' };
    }),
  });

  assert.equal(pipeline.handleSessionEvent('session_transfer', { session_id: 's1', reason: 'agent_accepted' }), true);
  assert.equal(pipeline.stats.sessionEvents, 1);

  const result = await pipeline.handle(msg({ msg_id: 'e1', session_id: 's1', content: '在吗' }));
  assert.equal(result.skipped, 'muted');
  assert.equal(cozeCalls, 0);
  assert.equal(api.sent.length, 0);
});

test('会话事件：session_closed 只静默本会话，其他会话照常回复', async () => {
  const api = makeApi();
  const { pipeline } = build({ api });
  pipeline.handleSessionEvent('session_closed', { session_id: 's1', reason: 'closed' });

  const blocked = await pipeline.handle(msg({ msg_id: 'c1', session_id: 's1', content: '在吗' }));
  assert.equal(blocked.skipped, 'muted');

  await pipeline.handle(msg({ msg_id: 'c2', session_id: 's2', content: '在吗' }));
  assert.ok(await waitFor(() => api.sent.length === 1));
  assert.equal(api.sent[0].sessionId, 's2');
});

test('会话事件：未知事件与空 session_id 被忽略', () => {
  const { pipeline } = build();
  assert.equal(pipeline.handleSessionEvent('unknown_event', { session_id: 's1' }), false);
  assert.equal(pipeline.handleSessionEvent('session_transfer', {}), false);
  assert.equal(pipeline.handleSessionEvent('session_transfer', { sessionId: '' }), false);
  assert.equal(pipeline.stats.sessionEvents, 0);
  assert.equal(pipeline.muted.size, 0);
});

test('静默表：TTL 到期后自动解除', () => {
  const { pipeline } = build();
  pipeline.handleSessionEvent('session_closed', { session_id: 's1' });
  assert.equal(pipeline.isMuted('s1'), true);
  assert.equal(pipeline.mute('s2', 'bot_transfer:keyword'), true);
  assert.equal(pipeline.snapshot().mutedSessions, 2);

  pipeline.muted.get('s1').expireAt = Date.now() - 1;
  assert.equal(pipeline.isMuted('s1'), false);
  assert.equal(pipeline.muted.size, 1);
});

test('转人工成功后立即静默，并记录排队态势', async () => {
  const api = makeApi();
  api.transferToHuman = async (args) => {
    api.transfers.push(args);
    return { session_id: args.sessionId, status: 'transferred', queue: { online_agents: 2, queue_position: 1 } };
  };
  const { pipeline } = build({ api });

  const result = await pipeline.handle(msg({ msg_id: 't1', session_id: 's1', content: '我要转人工' }));
  assert.equal(result.handled, 'transfer');
  assert.equal(pipeline.isMuted('s1'), true);

  const second = await pipeline.handle(msg({ msg_id: 't2', session_id: 's1', content: '还在吗' }));
  assert.equal(second.skipped, 'muted');
  assert.equal(api.sent.length, 0);
});

test('排队期间被静默：在飞任务与排队任务都不再发送', async () => {
  const api = makeApi();
  let release;
  const late = new Promise((resolve) => {
    release = resolve;
  });
  const { pipeline } = build({
    api,
    coze: makeCoze(() => late.then(() => ({ text: '迟到的答案', conversationId: 'c' }))),
  });

  await pipeline.handle(msg({ msg_id: 'q1', session_id: 's1', content: '问题一' }));
  await pipeline.handle(msg({ msg_id: 'q2', session_id: 's1', content: '问题二' }));

  pipeline.handleSessionEvent('session_transfer', { session_id: 's1' });
  release({ text: '迟到的答案', conversationId: 'c' });

  await waitFor(() => pipeline.queued.size === 0, 2000);
  assert.equal(api.sent.length, 0);
  assert.ok(pipeline.stats.muted >= 1);
});
