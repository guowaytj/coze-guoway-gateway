import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionMap } from '../src/session-map.js';

test('读写与删除', () => {
  const map = new SessionMap();
  assert.equal(map.get('s1'), undefined);
  map.set('s1', 'conv_1');
  assert.equal(map.get('s1'), 'conv_1');
  map.delete('s1');
  assert.equal(map.get('s1'), undefined);
});

test('超过 maxSize 时淘汰最旧', () => {
  const map = new SessionMap({ maxSize: 2 });
  map.set('a', 'c1');
  map.set('b', 'c2');
  map.set('c', 'c3');
  assert.equal(map.size, 2);
  assert.equal(map.get('a'), undefined);
  assert.equal(map.get('c'), 'c3');
});

test('TTL 过期后失效', async () => {
  const map = new SessionMap({ ttlMs: 30 });
  map.set('s1', 'conv_1');
  assert.equal(map.get('s1'), 'conv_1');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(map.get('s1'), undefined);
});

test('落盘后可恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guoway-session-'));
  const path = join(dir, 'sessions.json');
  try {
    const map = new SessionMap({ storePath: path });
    map.set('s1', 'conv_1');
    await map.flush();

    const restored = new SessionMap({ storePath: path });
    assert.equal(restored.get('s1'), 'conv_1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
