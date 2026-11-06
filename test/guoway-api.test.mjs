import assert from 'node:assert/strict';
import test from 'node:test';
import { GuowayApi, GuowayErrorCode } from '../src/guoway-api.js';
import { resolveConfig } from '../src/config.js';

const endpoints = resolveConfig(
  { channels: { guoway: { botId: 'b', botSecret: 's', cozeToken: 'p', cozeBotId: 'c' } } },
  { env: {} },
).accounts[0].endpoints;

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    const u = new URL(String(url));
    calls.push({
      method: init.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      body: init.body ? JSON.parse(init.body) : undefined,
      auth: init.headers?.Authorization,
    });
    const handler = routes[`${init.method} ${u.pathname}`] ?? routes['*'];
    const res = typeof handler === 'function' ? handler(calls) : handler;
    if (!res) throw new Error(`未 mock 的路由：${init.method} ${u.pathname}`);
    return new Response(JSON.stringify(res.body ?? {}), {
      status: res.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fn, calls };
}

const tokenRoute = { body: { code: 0, data: { access_token: 'tk_1', expires_in: 7200 } } };

function api(fetchImpl) {
  return new GuowayApi({
    baseUrl: 'https://kf.example.com',
    botId: 'b1',
    botSecret: 's1',
    endpoints,
    fetchImpl,
  });
}

test('token 只取一次，后续请求带 Bearer', async () => {
  const { fn, calls } = mockFetch({
    'POST /api/v1/bot/token': tokenRoute,
    'POST /api/v1/bot/messages': { body: { code: 0, data: { msg_id: 'm1' } } },
  });
  const client = api(fn);
  await client.sendMessage({ sessionId: 's1', content: '你好', clientMsgId: 'c1' });
  await client.sendMessage({ sessionId: 's1', content: '在吗', clientMsgId: 'c2' });

  assert.equal(calls.filter((c) => c.path === '/api/v1/bot/token').length, 1);
  const sends = calls.filter((c) => c.path === '/api/v1/bot/messages');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].auth, 'Bearer tk_1');
  assert.deepEqual(sends[0].body, {
    session_id: 's1',
    content: '你好',
    content_type: 'text',
    msg_type: 'text',
    client_msg_id: 'c1',
  });
});

test('转人工走 /sessions/{id}/transfer', async () => {
  const { fn, calls } = mockFetch({
    'POST /api/v1/bot/token': tokenRoute,
    'POST /api/v1/bot/sessions/s%2F1/transfer': { body: { code: 0 } },
  });
  const client = api(fn);
  await client.transferToHuman({ sessionId: 's/1', reason: 'keyword' });
  const call = calls.find((c) => c.path.includes('/transfer'));
  assert.equal(call.path, '/api/v1/bot/sessions/s%2F1/transfer');
  assert.equal(call.body.reason, 'keyword');
  assert.equal(client.stats.transferred, 1);
});

test('历史消息走 /sessions/{id}/messages', async () => {
  const { fn, calls } = mockFetch({
    'POST /api/v1/bot/token': tokenRoute,
    'GET /api/v1/bot/sessions/s1/messages': { body: { code: 0, data: { list: [{ id: 'm1' }] } } },
  });
  const client = api(fn);
  const list = await client.getHistory({ sessionId: 's1', limit: 30 });
  assert.deepEqual(list, [{ id: 'm1' }]);
  const call = calls.find((c) => c.path.endsWith('/messages'));
  assert.equal(call.path, '/api/v1/bot/sessions/s1/messages');
  assert.equal(call.query.limit, '30');
});

test('401 自动刷新 token 并重试一次', async () => {
  let attempt = 0;
  const { fn, calls } = mockFetch({
    'POST /api/v1/bot/token': (all) => ({ body: { code: 0, data: { access_token: `tk_${all.length}`, expires_in: 7200 } } }),
    'GET /api/v1/bot/tenant': () => {
      attempt += 1;
      return attempt === 1 ? { status: 401, body: { code: 401 } } : { body: { code: 0, data: { tenant_name: '果唯云' } } };
    },
  });
  const client = api(fn);
  const tenant = await client.getTenant();
  assert.equal(tenant.tenantName, '果唯云');
  assert.equal(calls.filter((c) => c.path === '/api/v1/bot/token').length, 2);
});

test('409 映射为 SESSION_CLOSED', async () => {
  const { fn } = mockFetch({
    'POST /api/v1/bot/token': tokenRoute,
    'POST /api/v1/bot/messages': { status: 409, body: { code: 409, message: '会话已转人工' } },
  });
  await assert.rejects(api(fn).sendMessage({ sessionId: 's1', content: 'x' }), (err) => {
    assert.equal(err.code, GuowayErrorCode.SESSION_CLOSED);
    return true;
  });
});

test('知识库检索命中解析', async () => {
  const { fn } = mockFetch({
    'POST /api/v1/bot/token': tokenRoute,
    'GET /api/v1/bot/knowledge/search': {
      body: { code: 0, data: { hit: true, answer: '7 天无理由', keyword: '退货' } },
    },
  });
  const res = await api(fn).searchKnowledge('怎么退货');
  assert.deepEqual(res, { hit: true, answer: '7 天无理由', keyword: '退货' });
});

test('并发 getToken(true) 强制刷新合并为一次请求', async () => {
  let tokenCalls = 0;
  const { fn } = mockFetch({
    'POST /api/v1/bot/token': () => {
      tokenCalls += 1;
      return { body: { code: 0, data: { access_token: `tk_${tokenCalls}`, expires_in: 7200 } } };
    },
  });
  const a = api(fn);
  const [t1, t2] = await Promise.all([a.getToken(true), a.getToken(true)]);
  assert.equal(tokenCalls, 1, `期望只请求一次 token，实际 ${tokenCalls} 次`);
  assert.equal(t1, t2);
});
