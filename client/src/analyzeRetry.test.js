import test from 'node:test';
import assert from 'node:assert/strict';
import { withNetworkRetry, whenVisible } from './analyzeRetry.js';

const netErr = () => Object.assign(new Error('Lost connection to the server'), { network: true });
const fast = { sleep: async () => {}, waitVisible: async () => {} };

test('retries connection failures until the request answers', async () => {
  let calls = 0;
  const retries = [];
  const result = await withNetworkRetry(async () => {
    calls++;
    if (calls < 3) throw netErr();
    return 'info';
  }, { ...fast, onRetry: (n) => retries.push(n) });
  assert.equal(result, 'info');
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);
});

test('does not retry errors the server reported', async () => {
  let calls = 0;
  await assert.rejects(withNetworkRetry(async () => {
    calls++;
    throw new Error('Video unavailable');
  }, fast), /Video unavailable/);
  assert.equal(calls, 1);
});

test('gives up after the last delay', async () => {
  let calls = 0;
  await assert.rejects(withNetworkRetry(async () => {
    calls++;
    throw netErr();
  }, { ...fast, delays: [1, 1] }), /Lost connection/);
  assert.equal(calls, 3);
});

test('stops retrying once the link is removed', async () => {
  let calls = 0;
  await assert.rejects(withNetworkRetry(async () => {
    calls++;
    throw netErr();
  }, { ...fast, shouldStop: () => calls >= 1 }), /Lost connection/);
  assert.equal(calls, 1);
});

test('whenVisible waits for a hidden page to come back', async () => {
  const listeners = new Set();
  const doc = {
    visibilityState: 'hidden',
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
  };
  let resolved = false;
  const p = whenVisible(doc).then(() => { resolved = true; });
  await Promise.resolve();
  assert.equal(resolved, false);
  doc.visibilityState = 'visible';
  for (const fn of [...listeners]) fn();
  await p;
  assert.equal(resolved, true);
  assert.equal(listeners.size, 0);
});
