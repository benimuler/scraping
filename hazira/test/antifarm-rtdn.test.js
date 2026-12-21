'use strict';
// Anti-farm (תגמול חוזר מול אותו יריב, הפניה עצמית) + Play RTDN (החזר).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const TEST_DB = process.env.TEST_DATABASE_URL;
const T = TEST_DB ? test : test.skip;
const antifarm = require('../server/antifarm');
const economy = require('../server/economy');
const features = require('../server/features');
const { verifyGoogleJwt, _test: googleTest } = require('../server/google-auth');

const prof = (over = {}) => economy.withEconomy({
  coins: 10000, gems: 0, tickets: 0, energy: 6, trophyPoints: 1000,
  highestTrophyPoints: 1000, rankedWins: 0, rankedLosses: 0, rankedWinStreak: 0, ...over,
});

test('antifarm: first 3 wins vs same opponent full, then half, then tenth', () => {
  let w = prof(), l = prof();
  const gains = [];
  for (let i = 0; i < 8; i++) {
    const r = economy.settleMatch('classic', w, l, { winnerId: 'W', loserId: 'L', day: '2026-12-21' });
    assert.equal(r.settled, true);
    gains.push([r.winner.delta.trophies, r.winner.delta.coins, r.antiFarm.factor, r.antiFarm.countedForMissions]);
    w = r.winner.profile; l = r.loser.profile;
    w.rankedWinStreak = 0; // isolate room reward from streak bonus
  }
  assert.deepEqual(gains.slice(0, 3).map(g => g[0]), [30, 30, 30]);
  assert.deepEqual(gains.slice(3, 6).map(g => g[0]), [15, 15, 15]);
  assert.deepEqual(gains.slice(6).map(g => g[0]), [3, 3]);
  // coins: entry back always, profit scaled (100 -> 75 -> 55)
  assert.deepEqual([gains[0][1], gains[3][1], gains[6][1]], [100, 75, 55]);
  assert.deepEqual(gains.map(g => g[3]), [true, true, true, false, false, false, false, false]);
});

test('antifarm: different opponent and new day reset to full reward', () => {
  let w = prof(), l = prof();
  for (let i = 0; i < 4; i++) {
    const r = economy.settleMatch('classic', w, l, { winnerId: 'W', loserId: 'L', day: '2026-12-21' });
    w = r.winner.profile; l = r.loser.profile; w.rankedWinStreak = 0;
  }
  const other = economy.settleMatch('classic', w, prof(), { winnerId: 'W', loserId: 'X', day: '2026-12-21' });
  assert.equal(other.antiFarm.factor, 1);
  const nextDay = economy.settleMatch('classic', w, l, { winnerId: 'W', loserId: 'L', day: '2026-12-22' });
  assert.equal(nextDay.antiFarm.factor, 1);
});

test('antifarm: daily trophy cap per opponent', () => {
  let w = prof({ trophyPoints: 5000, highestTrophyPoints: 5000 });
  let l = prof({ trophyPoints: 5000, highestTrophyPoints: 5000 });
  let total = 0;
  for (let i = 0; i < 10; i++) {
    const r = economy.settleMatch('champions', w, l, { winnerId: 'W', loserId: 'L', day: '2026-12-21' });
    total += r.winner.delta.trophies;
    w = r.winner.profile; l = r.loser.profile; w.rankedWinStreak = 0;
  }
  assert.ok(total <= antifarm.DAILY_TROPHY_CAP_PER_OPPONENT, `total=${total}`);
});

test('antifarm: missions and category bonus not counted for repeat opponent', () => {
  const p = { coins: 0 };
  features.applyMatch(p, { key: 'a', won: true, friend: true, counted: false });
  assert.equal(p.missions.play, 0);
  assert.equal(p.missions.wins, 0);
  features.applyMatch(p, { key: 'b', won: true, friend: true, counted: true });
  assert.equal(p.missions.play, 1);
});

test('antifarm: email alias normalization', () => {
  assert.equal(antifarm.emailAliasKey('A.B+farm@googlemail.com'), 'ab@gmail.com');
  assert.equal(antifarm.emailAliasKey('ab@gmail.com'), 'ab@gmail.com');
  assert.notEqual(antifarm.emailAliasKey('a.b@example.com'), antifarm.emailAliasKey('ab@example.com'));
});

test('rtdn: Pub/Sub OIDC JWT verification (signature, aud, iss, email, exp)', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }); jwk.kid = 'test-kid';
  googleTest.setFetch(async () => ({
    ok: true, headers: { get: () => 'max-age=3600' }, json: async () => ({ keys: [jwk] }),
  }));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims) => {
    const unsigned = `${b64({ alg: 'RS256', kid: 'test-kid' })}.${b64(claims)}`;
    return `${unsigned}.${crypto.createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url')}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const good = { iss: 'https://accounts.google.com', aud: 'https://x/api/play/rtdn',
    email: 'pubsub@proj.iam.gserviceaccount.com', email_verified: true, iat: now, exp: now + 600 };
  const opts = { audience: 'https://x/api/play/rtdn', email: 'pubsub@proj.iam.gserviceaccount.com' };
  assert.ok(await verifyGoogleJwt(sign(good), opts));
  assert.equal(await verifyGoogleJwt(sign({ ...good, aud: 'https://evil/' }), opts), null);
  assert.equal(await verifyGoogleJwt(sign({ ...good, email: 'other@proj.iam.gserviceaccount.com' }), opts), null);
  assert.equal(await verifyGoogleJwt(sign({ ...good, exp: now - 10 }), opts), null);
  assert.equal(await verifyGoogleJwt(sign({ ...good, iss: 'https://evil.example' }), opts), null);
  const tampered = sign(good).slice(0, -4) + 'AAAA';
  assert.equal(await verifyGoogleJwt(tampered, opts), null);
  googleTest.reset();
});

// ---- DB-backed: referral gates + RTDN clawback ----
const { server, db } = require('../server/index');
const accounts = require('../server/accounts');
const referrals = require('../server/referrals');
const rtdn = require('../server/rtdn');
let base; let n = 0;
test.before(async () => {
  if (!TEST_DB) return;
  await db.init(TEST_DB);
  if (!server.listening) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (!TEST_DB) return;
  rtdn._test.reset();
  server.closeAllConnections(); server.close();
  await db.query('DROP TABLE IF EXISTS play_notifications, voided_purchase_tokens, referral_milestones, referrals, ranked_entries, purchases, duels, profiles, sessions, users CASCADE').catch(() => {});
  await db.close();
});
async function newUser(extra = {}, headers = {}) {
  const k = `${Date.now().toString(36)}${n++}`;
  const r = await fetch(`http://${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ username: `af${k}`, email: `af${k}@example.test`, password: 'Passw0rd!x9', displayName: 'שחקן', ...extra }),
  }).then(async (x) => ({ status: x.status, body: await x.json() }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, body: r.body };
}
const coinsOf = async (id) => (await db.query("SELECT (data->>'coins')::int AS c, (data->>'gems')::int AS g FROM profiles WHERE user_id=$1", [id])).rows[0];

T('referral: too-new invitee does not qualify yet, qualifies when old enough', async () => {
  const inviter = await newUser();
  const code = await referrals.ensureCode(inviter.id);
  const invitee = await newUser({ referralCode: code });
  assert.equal(invitee.body.referralRecorded, true);
  const early = await referrals.qualify(invitee.id);
  assert.equal(early.qualified, false); assert.equal(early.reason, 'too-new');
  await db.query("UPDATE users SET created_at = now() - interval '1 hour' WHERE id=$1", [invitee.id]);
  assert.equal((await referrals.qualify(invitee.id)).qualified, true);
});

T('referral: same signup fingerprint and email alias are blocked', async () => {
  const inviter = await newUser();
  const code = await referrals.ensureCode(inviter.id);
  const fp = 'f'.repeat(64);
  await db.query('UPDATE users SET signup_fingerprint=$2 WHERE id=$1', [inviter.id, fp]);
  const alt = await newUser();
  await db.query('UPDATE users SET signup_fingerprint=$2 WHERE id=$1', [alt.id, fp]);
  const blocked = await referrals.record(alt.id, code);
  assert.equal(blocked.recorded, false); assert.equal(blocked.reason, 'same-device');

  const inv2 = await newUser({ email: 'a.b.farm@gmail.com' });
  const code2 = await referrals.ensureCode(inv2.id);
  const alt2 = await newUser({ email: 'abfarm+1@googlemail.com' });
  const blocked2 = await referrals.record(alt2.id, code2);
  assert.equal(blocked2.recorded, false); assert.equal(blocked2.reason, 'email-alias');
});

T('referral: daily qualified cap per inviter', async () => {
  const inviter = await newUser();
  const code = await referrals.ensureCode(inviter.id);
  const invitees = [];
  for (let i = 0; i < referrals.MAX_QUALIFIED_PER_DAY + 1; i++) {
    const u = await newUser({ referralCode: code });
    await db.query("UPDATE users SET created_at = now() - interval '1 hour' WHERE id=$1", [u.id]);
    invitees.push(u);
  }
  for (let i = 0; i < referrals.MAX_QUALIFIED_PER_DAY; i++) {
    assert.equal((await referrals.qualify(invitees[i].id)).qualified, true);
  }
  const capped = await referrals.qualify(invitees.at(-1).id);
  assert.equal(capped.qualified, false); assert.equal(capped.reason, 'daily-cap');
});

T('rtdn: voided purchase claws back gems and first-purchase bonus once', async () => {
  const u = await newUser();
  const before = await coinsOf(u.id);
  const token = `tok-${Date.now()}-${n++}`;
  const credited = await accounts.creditPurchase(u.id, { token, productId: 'gems_100', orderId: 'GPA.1', gems: 100 });
  assert.ok(credited);
  assert.equal(await accounts.grantFirstPurchaseBonus(u.id, token, 1000), 1000);
  let now = await coinsOf(u.id);
  assert.equal(now.g, before.g + 100); assert.equal(now.c, before.c + 1000);

  const out = await accounts.refundPurchase(token, { orderId: 'GPA.1', reason: 'voided-1', messageId: `m-${token}` });
  assert.equal(out.result, 'refunded');
  now = await coinsOf(u.id);
  assert.equal(now.g, before.g); assert.equal(now.c, before.c);
  // idempotent: same message and a second message both no-op
  assert.equal((await accounts.refundPurchase(token, { reason: 'voided-1', messageId: `m-${token}` })).result, 'duplicate-message');
  assert.equal((await accounts.refundPurchase(token, { reason: 'voided-1', messageId: `m2-${token}` })).result, 'already-refunded');
  now = await coinsOf(u.id);
  assert.equal(now.g, before.g); assert.equal(now.c, before.c);
  // bonus can be granted again on a genuinely new first purchase
  const token2 = `tok2-${Date.now()}-${n++}`;
  await accounts.creditPurchase(u.id, { token: token2, productId: 'gems_100', gems: 100 });
  assert.equal(await accounts.grantFirstPurchaseBonus(u.id, token2, 1000), 1000);
});

T('rtdn: voided-before-credit blocks later credit of same token', async () => {
  const u = await newUser();
  const token = `tokv-${Date.now()}-${n++}`;
  assert.equal((await accounts.refundPurchase(token, { reason: 'voided-1', messageId: `mv-${token}` })).result, 'voided-before-credit');
  assert.equal(await accounts.creditPurchase(u.id, { token, productId: 'gems_100', gems: 100 }), null);
  const st = await accounts.purchaseState(token);
  assert.equal(st.refunded, true);
});

T('rtdn endpoint: 503 unconfigured, 401 bad auth, 200 voided with auth', async () => {
  const u = await newUser();
  const token = `toke-${Date.now()}-${n++}`;
  await accounts.creditPurchase(u.id, { token, productId: 'gems_550', gems: 550 });
  const envelope = (mid) => ({ message: { messageId: mid, data: Buffer.from(JSON.stringify({
    version: '1.0', packageName: 'com.picduel.app', eventTimeMillis: String(Date.now()),
    voidedPurchaseNotification: { purchaseToken: token, orderId: 'GPA.2', productType: 2, refundType: 1 },
  })).toString('base64') }, subscription: 'projects/x/subscriptions/y' });
  const post = (body, auth) => fetch(`http://${base}/api/play/rtdn`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  delete process.env.PLAY_RTDN_AUDIENCE; delete process.env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL;
  assert.equal((await post(envelope('e1'), 'x')).status, 503);

  process.env.PLAY_RTDN_AUDIENCE = 'https://hazira-c3uh.onrender.com/api/play/rtdn';
  process.env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL = 'pubsub@proj.iam.gserviceaccount.com';
  process.env.PLAY_PACKAGE_NAME = 'com.picduel.app';
  rtdn._test.setVerifier(async (tok) => (tok === 'good' ? { email: 'pubsub@proj.iam.gserviceaccount.com' } : null));
  assert.equal((await post(envelope('e2'), 'bad')).status, 401);
  const ok = await post(envelope('e3'), 'good');
  assert.equal(ok.status, 200); assert.equal(ok.body.result, 'refunded');
  const dup = await post(envelope('e3'), 'good');
  assert.equal(dup.body.result, 'duplicate-message');
  delete process.env.PLAY_RTDN_AUDIENCE; delete process.env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL;
  rtdn._test.reset();
});
