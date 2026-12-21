'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const billing = require('../server/billing');

test('all four crystal SKUs use the matching Play product and require a completed purchase', async () => {
  const packageName = process.env.PLAY_PACKAGE_NAME;
  const accountJson = process.env.PLAY_SERVICE_ACCOUNT_JSON;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.PLAY_PACKAGE_NAME = 'com.picduel.app';
  process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({
    client_email: 'fixture@example.test',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const expected = [
    { id: 'gems_100', gems: 100, priceIls: 3.5 }, { id: 'gems_550', gems: 550, priceIls: 14.9 },
    { id: 'gems_1200', gems: 1200, priceIls: 29.9 }, { id: 'gems_2800', gems: 2800, priceIls: 59.9 },
  ];
  let outcome, expectedPath, calls = [];
  try {
    billing._test.setFetch(async (url, opts) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return { ok: true, json: async () => ({ access_token: 'fixture', expires_in: 3600 }) };
      }
      assert.equal(opts.headers.authorization, 'Bearer fixture');
      assert.equal(url, `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.picduel.app${expectedPath}`);
      calls.push(opts.method);
      return { ok: true, json: async () => outcome };
    });
    assert.deepEqual(billing.publicConfig(), { enabled: true, packs: expected });
    for (const { id } of expected) {
      const token = `fixture-${id}`;
      const purchase = `/purchases/products/${id}/tokens/${token}`;
      for (const state of [1, 2, 0]) {
        calls = [];
        expectedPath = purchase;
        outcome = { purchaseState: state, consumptionState: 0, orderId: 'GPA.FIXTURE' };
        const result = await billing.verify(id, token);
        assert.deepEqual(result, state === 0
          ? { ok: true, orderId: 'GPA.FIXTURE', consumed: false, acknowledged: false }
          : { ok: false, reason: 'not-purchased' });
        assert.deepEqual(calls, ['GET']);
      }
      expectedPath = `${purchase}:consume`;
      await billing.consume(id, token);
      assert.deepEqual(calls, ['GET', 'POST']);
    }
  } finally {
    billing._test.reset();
    if (packageName === undefined) delete process.env.PLAY_PACKAGE_NAME;
    else process.env.PLAY_PACKAGE_NAME = packageName;
    if (accountJson === undefined) delete process.env.PLAY_SERVICE_ACCOUNT_JSON;
    else process.env.PLAY_SERVICE_ACCOUNT_JSON = accountJson;
  }
});

test('only the four crystal packs are sellable; legacy and adfree are rejected', () => {
  for (const id of ['gems_100', 'gems_550', 'gems_1200', 'gems_2800']) {
    assert.ok(billing.sellablePack(id), id);
  }
  for (const id of ['coins_500', 'coins_1500', 'coins_4000', 'bolts_6', 'bolts_20', 'adfree', 'nope', '']) {
    assert.equal(billing.sellablePack(id), null, id);
  }
  // תיעוד המחירים תואם את טיוטות Play; המחיר הקובע הוא מה ש-Play מחזיר.
  assert.deepEqual(
    ['gems_100', 'gems_550', 'gems_1200', 'gems_2800'].map((id) => billing.PACKS[id].proposedIls),
    [3.5, 14.9, 29.9, 59.9],
  );
});

test('crystal packs are visible with prices even when billing is disabled', () => {
  billing._test.force(false);
  try { assert.deepEqual(billing.publicConfig().packs.map(p=>p.priceIls),[3.5,14.9,29.9,59.9]); assert.equal(billing.publicConfig().enabled,false); }
  finally { billing._test.reset(); }
});
