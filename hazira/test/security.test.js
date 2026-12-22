'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { verifyGoogleIdToken, _test: googleTest } = require('../server/google-auth');
const { createLimiter } = require('../server/rate-limit');
const db = require('../server/db');
const accounts = require('../server/accounts');

const TEST_DB = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DB ? test : test.skip;

// ------------------------------------------------------- Google ID token

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');

function makeToken(claims = {}, { kid = 'test-kid', key = privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64({
    iss: 'https://accounts.google.com', aud: 'client-123', sub: 'google-sub-1',
    email: 'dana@example.com', email_verified: true, given_name: 'דנה',
    iat: now, exp: now + 3600, ...claims,
  })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url');
  return `${unsigned}.${sig}`;
}

test.before(() => {
  googleTest.setFetch(async () => ({
    ok: true,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => ({ keys: [jwk] }),
  }));
});
test.after(() => googleTest.reset());

test('Google: טוקן תקין מאומת מול JWKS ומחזיר פרופיל', async () => {
  const out = await verifyGoogleIdToken(makeToken(), { clientId: 'client-123' });
  assert.deepEqual(out, { sub: 'google-sub-1', email: 'dana@example.com', name: 'דנה' });
});

test('Google: aud שגוי, פג תוקף, מייל לא מאומת וחתימה זרה נדחים', async () => {
  assert.equal(await verifyGoogleIdToken(makeToken({ aud: 'other' }), { clientId: 'client-123' }), null);
  const past = Math.floor(Date.now() / 1000) - 10;
  assert.equal(await verifyGoogleIdToken(makeToken({ exp: past }), { clientId: 'client-123' }), null);
  assert.equal(await verifyGoogleIdToken(makeToken({ email_verified: false }), { clientId: 'client-123' }), null);
  assert.equal(await verifyGoogleIdToken(makeToken({ iss: 'https://evil.example' }), { clientId: 'client-123' }), null);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal(await verifyGoogleIdToken(makeToken({}, { key: other.privateKey }), { clientId: 'client-123' }), null);
  assert.equal(await verifyGoogleIdToken('לא.טוקן', { clientId: 'client-123' }), null);
  assert.equal(await verifyGoogleIdToken(makeToken(), { clientId: '' }), null);
});

// ---------------------------------------------------------- הגבלת קצב

test('הגבלת קצב חוסמת אחרי התקרה עם 429 ו-Retry-After', async () => {
  const limiter = createLimiter({ limit: 3, windowMs: 60_000, keyOf: () => 'ip1' });
  const run = () => new Promise((resolve) => {
    const res = {
      headers: {}, statusCode: 200,
      set(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json() { resolve(this); },
    };
    limiter({}, res, () => resolve(res));
  });
  for (let i = 0; i < 3; i++) assert.equal((await run()).statusCode, 200);
  const blocked = await run();
  assert.equal(blocked.statusCode, 429);
  assert.ok(blocked.headers['Retry-After']);
});

// ------------------------------------------------------ כותרות אבטחה

test('כותרות אבטחה על תשובות HTTP ובלי X-Powered-By', async () => {
  const { server } = require('../server/index');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.match(res.headers.get('content-security-policy') || '', /connect-src[^;]*https:\/\/play\.google\.com\/billing/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ------------------------------------------------- מושבים מגובבים במסד

describeDb('טוקן מושב נשמר מגובב בלבד, ומושב ותיק משודרג בלי ניתוק', async () => {
  await db.init(TEST_DB);
  try {
    const suffix = Date.now().toString(36);
    const user = await accounts.register(
      { username: `sec${suffix}`, password: 'סיסמה-חזקה-456', email: `sec${suffix}@example.test` },
      () => ({ coins: 0 }),
    );
    const token = await accounts.createSession(user.id);
    const rows = await db.query('SELECT token FROM sessions WHERE user_id = $1', [user.id]);
    assert.equal(rows.rowCount, 1);
    assert.notEqual(rows.rows[0].token, token, 'הטוקן הגולמי לא אמור להיות במסד');
    assert.match(rows.rows[0].token, /^[0-9a-f]{64}$/);
    assert.equal((await accounts.userForToken(token)).id, user.id);

    // מושב ותיק עם טוקן גולמי (מטרם הגיבוב) ממשיך לעבוד ומשודרג
    const legacy = `legacy-${suffix}-token`;
    await db.query('INSERT INTO sessions (token, user_id) VALUES ($1, $2)', [legacy, user.id]);
    assert.equal((await accounts.userForToken(legacy)).id, user.id);
    await new Promise((r) => setTimeout(r, 50));
    const upgraded = await db.query('SELECT token FROM sessions WHERE user_id = $1', [user.id]);
    assert.ok(upgraded.rows.every((r) => r.token !== legacy), 'המושב הוותיק היה אמור להשתדרג לגיבוב');

    await accounts.endSession(token);
    assert.equal(await accounts.userForToken(token), null);
    await accounts.deleteUser(user.id);
  } finally {
    await db.close();
  }
});


// ------------------------------------------------- ביקורת התקפית
const economy = require('../server/economy');
const { RoomRegistry, CODE_LENGTH } = require('../server/room');
const billing = require('../server/billing');

test('מפתחות prototype לא עוקפים חנות/חדרים', () => {
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.equal(economy.buyItem({ coins: 9999, gems: 9999 }, id).ok, false);
    assert.equal(economy.roomAvailable(id), false);
    assert.equal(economy.chargeEntry({ coins: 9999, energy: 6 }, id).ok, false);
    assert.equal(billing.sellablePack(id), null);
  }
});

test('קוד חדר ארוך מספיק נגד סריקה', () => {
  assert.ok(CODE_LENGTH >= 6);
  const rooms = new RoomRegistry({ category: () => null, pickCategory: () => null, deck: () => [], list: () => [] });
  assert.equal(rooms.create({ mode: 'duel' }).code.length, CODE_LENGTH);
});

test('יתרות לא מתהפכות מעל תקרת בטיחות', () => {
  const p = economy.withEconomy({ coins: 5e9, gems: 5e9, trophyPoints: 5e9 });
  assert.ok(p.coins <= 1e9 && p.gems <= 1e9 && p.trophyPoints <= 1e9);
});

test('round 2026-12-22 hardening: truncation, hasOwn actions, hello fail cap, no source leak', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const idx = fs.readFileSync(path.join(__dirname, '..', 'server/index.js'), 'utf8');
  const game = fs.readFileSync(path.join(__dirname, '..', 'server/game.js'), 'utf8');
  assert.match(idx, /Object\.hasOwn\(ACTIONS, msg\.t\)/);
  assert.match(idx, /helloFails >= 5/);
  assert.match(idx, /String\(msg\.transcript \|\| ''\)\.slice\(0, 300\)/);
  assert.match(idx, /app\.get\('\/api\/leaderboard', codeLimiter/);
  assert.doesNotMatch(game, /source: duel\.item\.source/);
});
