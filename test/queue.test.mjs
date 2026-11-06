import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionQueue } from '../src/queue.js';
import { backoffDelay, chunkText, maskId, raceTimeout, shortHash } from '../src/util.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('同一会话严格串行', async () => {
  const queue = new SessionQueue({ maxConcurrency: 8 });
  const order = [];
  const task = (id) => async () => {
    order.push(`start-${id}`);
    await sleep(20);
    order.push(`end-${id}`);
  };
  await Promise.all([queue.run('s1', task(1)), queue.run('s1', task(2)), queue.run('s1', task(3))]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('不同会话并行但受全局并发上限约束', async () => {
  const queue = new SessionQueue({ maxConcurrency: 2 });
  let running = 0;
  let peak = 0;
  const task = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await sleep(15);
    running -= 1;
  };
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map((sid) => queue.run(sid, task)));
  assert.ok(peak <= 2, `peak=${peak}`);
  assert.equal(queue.active, 0);
});

test('任务抛错不会阻塞后续任务', async () => {
  const queue = new SessionQueue({ maxConcurrency: 4 });
  await assert.rejects(queue.run('s1', async () => { throw new Error('boom'); }));
  const value = await queue.run('s1', async () => 'ok');
  assert.equal(value, 'ok');
});

test('isBusy 反映会话占用', async () => {
  const queue = new SessionQueue({ maxConcurrency: 4 });
  const p = queue.run('s1', () => sleep(30));
  assert.equal(queue.isBusy('s1'), true);
  await p;
  await sleep(0);
  assert.equal(queue.isBusy('s1'), false);
});

test('chunkText 按 2000 字切块且不丢内容', () => {
  const text = 'a'.repeat(4500);
  const parts = chunkText(text, 2000);
  assert.equal(parts.length, 3);
  assert.equal(parts.join(''), text);
  assert.deepEqual(chunkText(''), []);
});

test('chunkText 不拆断 UTF-16 代理对（Emoji/生僻字）', () => {
  const text = 'A'.repeat(1999) + '😀😀尾部文本';
  const parts = chunkText(text, 2000);
  assert.equal(parts.join(''), text);
  for (const p of parts) {
    assert.equal(/[\uD800-\uDBFF]$/.test(p), false, '块末尾不应是孤立高代理');
    assert.equal(/^[\uDC00-\uDFFF]/.test(p), false, '块首不应是孤立低代理');
  }
});

test('backoffDelay 落在 1s..30s 区间', () => {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const d = backoffDelay(attempt);
    assert.ok(d >= 800 && d <= 36000, `attempt=${attempt} delay=${d}`);
  }
});

test('raceTimeout 超时返回 timedOut', async () => {
  const result = await raceTimeout(sleep(50).then(() => 'ok'), 10);
  assert.equal(result.timedOut, true);
  const fast = await raceTimeout(Promise.resolve('ok'), 100);
  assert.equal(fast, 'ok');
});

test('脱敏与哈希稳定', () => {
  assert.equal(maskId('session_abcdefg'), 'ses***efg');
  assert.equal(shortHash('s1'), shortHash('s1'));
  assert.equal(shortHash('s1').length, 16);
});

test('drain 等待在飞任务完成后拒绝新任务', async () => {
  const queue = new SessionQueue({ maxConcurrency: 2 });
  let done = false;
  const p = queue.run('s1', async () => {
    await sleep(50);
    done = true;
  });
  await queue.drain(1000);
  assert.equal(done, true);
  await p;
  await assert.rejects(queue.run('s2', async () => 'x'), /已关闭/);
});
