'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const receipts = (m = new Map()) => ({
  get length() { return m.size; },
  key(i) { return [...m.keys()][i]; },
  getItem: (k) => m.get(k) ?? null,
  setItem: (k, v) => m.set(k, v),
  removeItem: (k) => m.delete(k),
});
const alice = { id: 'alice', token: 'session-a' };
const bob = { id: 'bob', token: 'session-b' };
const order = { productId: 'gems_100', purchaseToken: 'stub-receipt-111' };

test('a receipt is scoped to the starting account and retried after interruption and restart', async () => {
  const { createPurchaseRecovery } = await import('../public/js/purchase-recovery.mjs');
  const store = receipts();
  let active = alice;
  let calls = 0;
  const results = [];
  const client = (post) => createPurchaseRecovery({
    storage: () => store, post, onResult: (r) => results.push(r),
    isCurrent: (ctx) => ctx.id === active.id && ctx.token === active.token,
  });
  const old = client(async () => { calls++; throw new Error('network interruption'); });
  old.remember(alice.id, order);
  assert.equal(await old.submit(alice, order), 'retry');
  const restored = client(async (ctx, receipt) => {
    calls++;
    assert.deepEqual(ctx, active);
    assert.deepEqual(receipt, order);
    return { ok: true, status: 200, body: { consumed: true, gemsAdded: 100 } };
  });
  active = bob;
  await restored.retry(bob);
  assert.equal(calls, 1);
  active = { ...alice, token: 'next-session-a' };
  await Promise.all([restored.retry(active), restored.retry(active)]);
  assert.equal(calls, 2);
  assert.deepEqual(results, [{ consumed: true, gemsAdded: 100 }]);
  assert.equal(restored.pending(alice.id, order.productId), false);
});

test('pending and consume failures retain a receipt; canceled orders and consumed receipts are cleared', async () => {
  const { createPurchaseRecovery } = await import('../public/js/purchase-recovery.mjs');
  const store = receipts();
  const replies = [
    { ok: false, status: 400, body: { reason: 'pending' } },
    { ok: true, status: 200, body: { consumed: false, gemsAdded: 100 } },
    { ok: true, status: 200, body: { consumed: true, gemsAdded: 0 } },
    { ok: false, status: 400, body: { reason: 'canceled' } },
  ];
  const results = [];
  const client = () => createPurchaseRecovery({
    storage: () => store,
    post: async () => replies.shift(),
    isCurrent: () => true,
    onResult: (r) => results.push(r.gemsAdded),
  });
  const initial = client();
  initial.remember(alice.id, order);
  assert.equal(await initial.submit(alice, order), 'retry');
  await client().retry(alice);
  assert.equal(client().pending(alice.id, order.productId), true);
  await client().retry(alice);
  assert.equal(client().pending(alice.id, order.productId), false);
  const declined = { ...order, purchaseToken: 'stub-receipt-222' };
  initial.remember(alice.id, declined);
  assert.equal(await initial.submit(alice, declined), 'rejected');
  assert.equal(initial.pending(alice.id, order.productId), false);
  assert.deepEqual(results, [100, 0]);
});
