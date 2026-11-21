import assert from 'node:assert/strict';
import test from 'node:test';
import { GuowayWs } from '../src/guoway-ws.js';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeWs() {
  return new GuowayWs({
    baseUrl: 'https://guoway.test',
    botId: 'bot-1',
    api: { getToken: async () => 'tk', invalidateToken() {} },
    logger: silentLogger,
  });
}

test('WS：session_transfer / session_closed 触发 session 事件，不进消息流', () => {
  const ws = makeWs();
  const events = [];
  const messages = [];
  ws.on('session', (payload) => events.push(payload));
  ws.on('message', (payload) => messages.push(payload));

  ws.handleRaw(
    JSON.stringify({ type: 'notify', event: 'session_transfer', data: { session_id: 's1', reason: 'agent_accepted' } }),
  );
  ws.handleRaw(JSON.stringify({ type: 'notify', event: 'session_closed', data: { session_id: 's2' } }));

  assert.deepEqual(events.map((e) => e.event), ['session_transfer', 'session_closed']);
  assert.equal(events[0].data.session_id, 's1');
  assert.equal(ws.stats.sessionEvents, 2);
  assert.equal(messages.length, 0);
});

test('WS：bot_message_receive 仍走消息事件，未知事件静默忽略', () => {
  const ws = makeWs();
  const events = [];
  const messages = [];
  ws.on('session', (payload) => events.push(payload));
  ws.on('message', (payload) => messages.push(payload));

  ws.handleRaw(
    JSON.stringify({ type: 'notify', event: 'bot_message_receive', data: { session_id: 's1', msg_id: 'm1' } }),
  );
  ws.handleRaw(JSON.stringify({ type: 'notify', event: 'unknown_event', data: { session_id: 's1' } }));

  assert.equal(messages.length, 1);
  assert.equal(events.length, 0);
});

test('WS：bot_auth_revoked 优先走刷新 token 分支，不触发会话事件', () => {
  let invalidated = 0;
  const ws = makeWs();
  ws.api.invalidateToken = () => {
    invalidated += 1;
  };
  const events = [];
  ws.on('session', (payload) => events.push(payload));

  ws.handleRaw(JSON.stringify({ event: 'bot_auth_revoked' }));
  assert.equal(invalidated, 1);
  assert.equal(events.length, 0);
});
