'use strict';
// בדיקת קצה־לקצה של משחק מדורג מול PostgreSQL אמיתי. רצה רק עם TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

const TEST_DB = process.env.TEST_DATABASE_URL;
const T = TEST_DB ? test : test.skip;
const { server, bootstrap, db, rooms, matchmaker } = require('../server/index');
const accounts = require('../server/accounts');

let base;
test.before(async () => {
  if (!TEST_DB) return;
  await db.init(TEST_DB);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await Promise.all([...rooms.rooms.values()].map(r => r.dispose()));
  server.closeAllConnections(); server.close();
  if (TEST_DB) { await db.query('DROP TABLE IF EXISTS ranked_entries, purchases, duels, profiles, sessions, users CASCADE').catch(() => {}); await db.close(); }
});

const post = (path, body, token) => fetch(`http://${base}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const get = (path, token) => fetch(`http://${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
  .then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
async function newUser(label) {
  const username = `${label}${Date.now().toString(36)}${n++}`;
  const r = await post('/api/auth/register', { username, email: `ranked${n}@example.test`, password: 'Passw0rd!x9', displayName: label });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, name: label };
}
function ws(code, user) {
  const sock = new WebSocket(`ws://${base}/ws`);
  const c = { sock, state: null, id: null, errors: [] };
  sock.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'joined') c.id = m.playerId;
    if (m.state) c.state = m.state;
    if (m.t === 'error') c.errors.push(m.message);
  });
  sock.on('open', () => sock.send(JSON.stringify({ t: 'hello', role: 'player', code, name: user.name, token: user.token })));
  c.send = (p) => sock.send(JSON.stringify(p));
  c.until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (c.state && fn(c.state)) return c.state; await sleep(25); }
    throw new Error(`timeout; errors=${c.errors}; phase=${c.state?.phase}`);
  };
  return c;
}
const profileOf = (u) => accounts.getProfile(u.id);
async function match(a, b, roomId = 'classic') {
  const first = await post('/api/quickmatch', { name: a.name, roomId }, a.token);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await post('/api/quickmatch', { name: b.name, roomId }, b.token);
  assert.equal(second.body.status, 'matched');
  return second.body.code;
}
async function startBoth(code, a, b) {
  const ca = ws(code, a); const cb = ws(code, b);
  await ca.until((s) => s.players.length === 2); await cb.until((s) => s.players.length === 2);
  ca.send({ t: 'start', epoch: ca.state.readiness.epoch });
  cb.send({ t: 'start', epoch: cb.state.readiness.epoch });
  await ca.until((s) => s.phase === 'duel_intro');
  await sleep(150); // גביית דמי הכניסה אסינכרונית
  return [ca, cb];
}

T('משחק מדורג: כניסה נגבית, עזיבה = הפסד טכני וסליקה מלאה', async () => {
  const a = await newUser('אלון'); const b = await newUser('בר');
  assert.equal((await profileOf(a)).coins, 500);
  const code = await match(a, b);
  const [ca, cb] = await startBoth(code, a, b);
  assert.equal((await profileOf(a)).coins, 450);
  assert.equal((await profileOf(b)).coins, 450);
  assert.equal(ca.state.ranked.roomId, 'classic');

  ca.send({ t: 'leave' });
  const s = await cb.until((st) => st.phase === 'finished' && st.settlement?.settled);
  assert.equal(s.matchWinnerId, cb.id);
  assert.equal(s.lastResult.technical, 'left');
  const pa = await profileOf(a); const pb = await profileOf(b);
  assert.equal(pb.coins, 450 + 100); assert.equal(pb.trophyPoints, 30); assert.equal(pb.rankedWins, 1);
  assert.equal(pa.coins, 450); assert.equal(pa.trophyPoints, 0); assert.equal(pa.rankedLosses, 1);
  ca.sock.close(); cb.sock.close();
});

T('חשבון ותיק בלי חבילת פתיחה מקבל +500 פעם אחת, בתוספת בלבד', async () => {
  const a = await newUser('גל');
  // מדמה חשבון ותיק: יתרה קיימת 120 ובלי סימון חבילת פתיחה
  const p = await profileOf(a);
  delete p.welcomeGranted; p.coins = 120; p.xp = 777; p.gems = 42;
  await accounts.saveProfile(a.id, p);
  const username = (await db.query('SELECT username FROM users WHERE id=$1', [a.id])).rows[0].username;
  await post('/api/auth/login', { username, password: 'Passw0rd!x9' });
  let after = await profileOf(a);
  assert.equal(after.coins, 620); assert.equal(after.gems, 42); assert.equal(after.xp, 777); assert.equal(after.welcomeGranted, true);
  // התחברויות נוספות ובקשות מקבילות לא מעניקות שוב
  await Promise.all([1, 2, 3].map(() => get('/api/me', a.token)));
  await post('/api/auth/login', { username, password: 'Passw0rd!x9' });
  after = await profileOf(a);
  assert.equal(after.coins, 620);
  assert.equal(after.gems, 42);
});

T('חשבון שכבר קיבל חבילה ויתרתו 0 לא מקבל שוב ולא נכנס לחדר', async () => {
  const a = await newUser('גל2');
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), coins: 0 });
  const r = await post('/api/quickmatch', { name: a.name, roomId: 'classic' }, a.token);
  assert.equal(r.status, 403);
  assert.equal((await profileOf(a)).coins, 0);
});

T('חדר מדורג בלי טוקן נדחה', async () => {
  const r = await post('/api/quickmatch', { name: 'x', roomId: 'classic' });
  assert.equal(r.status, 401);
});

T('המנצח מקבל בונוס רצף בניצחון שני ברצף', async () => {
  const a = await newUser('דור'); const b = await newUser('הדס');
  let streakWinner = null;
  for (let i = 0; i < 2; i++) {
    const code = await match(a, b);
    const [ca, cb] = await startBoth(code, a, b);
    cb.send({ t: 'leave' });
    await ca.until((st) => st.phase === 'finished' && st.settlement?.settled);
    ca.sock.close(); cb.sock.close();
    await sleep(100);
  }
  const pa = await profileOf(a);
  assert.equal(pa.rankedWinStreak, 2);
  assert.equal(pa.trophyPoints, 30 + 35); // 30 ועוד 30 + 5 בונוס
  // +100 אם הקטגוריה האקראית הייתה קטגוריית היום (בונוס יומי חד־פעמי)
  const catBonus = pa.categoryBonusDay === require('../server/features').dayKey() ? 100 : 0;
  assert.equal(pa.coins, 500 - 50 + 100 - 50 + 100 + catBonus);
});

T('פרס יומי: פעם אחת ביום, גם בבקשות מקבילות, ושוב למחרת', async () => {
  const a = await newUser('יומי');
  const before = (await profileOf(a)).coins;
  const results = await Promise.all([1, 2, 3, 4].map(() => post('/api/me/daily', {}, a.token)));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 3);
  assert.equal((await profileOf(a)).coins, before + 100);
  assert.equal((await post('/api/me/daily', {}, a.token)).status, 409);
  assert.equal((await profileOf(a)).coins, before + 100);
  // מחר: מדמים יום קודם שנתבע
  const p = await profileOf(a);
  await accounts.saveProfile(a.id, { ...p, lastDailyClaimDay: '2000-01-01' });
  const next = await post('/api/me/daily', {}, a.token);
  assert.equal(next.status, 200);
  assert.equal((await profileOf(a)).coins, before + 200);
  assert.equal((await post('/api/me/daily', {})).status, 401);
  const cfg = await get('/api/economy');
  assert.equal(cfg.dailyCoins, 100);
  assert.match(cfg.today, /^\d{4}-\d{2}-\d{2}$/);
});

// ---------------------------------------------------------------- רכישות

const crypto = require('crypto');
const billing = require('../server/billing');

function fakePlay({ state = 0, consumption = 0 } = {}) {
  const calls = [];
  billing._test.setFetch(async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${String(url).replace(/^https:\/\/[^/]+/, '').split('/applications/')[1] || 'token'}`);
    if (String(url).includes('oauth2')) return { ok: true, json: async () => ({ access_token: 't', expires_in: 3600 }) };
    if (String(url).endsWith(':consume') || String(url).endsWith(':acknowledge')) return { ok: true, json: async () => ({}) };
    if (String(url).includes('badtoken')) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, json: async () => ({ purchaseState: state, consumptionState: consumption, orderId: 'GPA.TEST-1' }) };
  });
  return calls;
}

T('רכישה: כבוי כברירת מחדל, בלי הגדרות Play אין זיכוי', async () => {
  const a = await newUser('קנה0');
  const r = await post('/api/me/purchase', { productId: 'gems_100', purchaseToken: 'x'.repeat(30) }, a.token);
  assert.equal(r.status, 503, 'בקשה תקינה כשהחיוב כבוי היא 503');
  assert.equal((await get('/api/economy')).billing.enabled, false);
  assert.equal((await profileOf(a)).coins, 500);
  // באג 9: בקשה לא תקינה היא 400 גם כשהחיוב כבוי — לא 503
  for (const body of [
    { productId: 'nope_999', purchaseToken: 'x'.repeat(30) },
    { productId: 'coins_500', purchaseToken: 'x'.repeat(30) }, // legacy
    { productId: 'bolts_6', purchaseToken: 'x'.repeat(30) }, // legacy
    { purchaseToken: 'x'.repeat(30) }, // חסר מוצר
    { productId: 'gems_100' }, // חסר טוקן
    { productId: 'gems_100', purchaseToken: 'short' },
    {},
  ]) {
    const bad = await post('/api/me/purchase', body, a.token);
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  assert.equal((await profileOf(a)).gems, 100, 'אף בקשה לא זיכתה');
});

T('רכישה מאומתת מזכה פעם אחת, גם במקביל, וצורכת מול Google', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.PLAY_PACKAGE_NAME = 'com.test.app';
  process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'sa@test.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const calls = fakePlay();
  try {
    const a = await newUser('קנה1'); const b = await newUser('קנה2');
    const token = `tok-${Date.now()}-aaaaaaaaaa`;
    assert.equal((await get('/api/economy')).billing.enabled, true);
    const rs = await Promise.all([1, 2, 3].map(() => post('/api/me/purchase', { productId: 'gems_550', purchaseToken: token }, a.token)));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
    assert.equal(rs.filter((r) => r.body.credited).length, 1);
    assert.equal((await profileOf(a)).gems, 100 + 550);
    assert.ok(calls.some((c) => c.startsWith('POST') && c.includes(':consume')));
    // אותו טוקן בחשבון אחר נדחה
    assert.equal((await post('/api/me/purchase', { productId: 'gems_550', purchaseToken: token }, b.token)).status, 409);
    assert.equal((await profileOf(b)).gems, 100);
    // מוצר לא מוכר וטוקן קצר נדחים
    assert.equal((await post('/api/me/purchase', { productId: 'coins_999999', purchaseToken: token }, a.token)).status, 400);
    assert.equal((await post('/api/me/purchase', { productId: 'gems_100', purchaseToken: 'short' }, a.token)).status, 400);
    // Google אומרת שהטוקן לא קיים: אין זיכוי
    assert.equal((await post('/api/me/purchase', { productId: 'gems_100', purchaseToken: 'badtoken-aaaaaaaaaaaa' }, a.token)).status, 400);
    assert.equal((await profileOf(a)).gems, 650);
    // רכישה ממתינה (state 2) לא מזכה
    fakePlay({ state: 2 });
    assert.equal((await post('/api/me/purchase', { productId: 'gems_100', purchaseToken: 'pending-aaaaaaaaaaaa' }, a.token)).status, 400);
    assert.equal((await profileOf(a)).gems, 650);
    // בלי התחברות
    assert.equal((await post('/api/me/purchase', { productId: 'gems_550', purchaseToken: token })).status, 401);
  } finally {
    billing._test.reset();
    delete process.env.PLAY_PACKAGE_NAME; delete process.env.PLAY_SERVICE_ACCOUNT_JSON;
  }
});

T('ברקים: מדורג עולה שני ברקים, אפס חוסם, אחד חוזר אחרי רבע שעה; ידידות חופשי', async () => {
  const a = await newUser('ברק1'); const b = await newUser('ברק2');
  let me = await get('/api/me', a.token);
  assert.equal(me.profile.energy, 10);
  const code = await match(a, b);
  const [ca, cb] = await startBoth(code, a, b);
  assert.equal((await profileOf(a)).energy, 8); // 10 - 2 ברקים
  assert.equal((await profileOf(b)).energy, 8);
  ca.sock.close(); cb.sock.close();
  // אפס ברקים: מדורג נחסם, ואין יותר משחק חינם בלי חדר
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), energy: 0, energyAt: Date.now() });
  const blocked = await post('/api/quickmatch', { name: a.name, roomId: 'classic' }, a.token);
  assert.equal(blocked.status, 403);
  assert.equal((await profileOf(a)).coins <= 500, true);
  const friendly = await post('/api/quickmatch', { name: a.name }, a.token);
  assert.equal(friendly.status, 400); // חייבים לבחור חדר; אין משחק חינם
  // 31 דקות אחרי: ברק אחד חזר, ו-/api/me מדווח נכון
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), energy: 0, energyAt: Date.now() - 16 * 60 * 1000 });
  me = await get('/api/me', a.token);
  assert.equal(me.profile.energy, 1);
  assert.equal((await post('/api/quickmatch', { name: a.name, roomId: 'classic' }, a.token)).status, 403); // 1 < 2
  assert.ok(me.profile.energyNextInMs > 13 * 60 * 1000 && me.profile.energyNextInMs <= 15 * 60 * 1000);
});

T('חבילות legacy לא ניתנות לרכישה, גם עם Play מוגדר', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.PLAY_PACKAGE_NAME = 'com.test.app';
  process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'sa@test.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  fakePlay();
  try {
    const a = await newUser('ברק3');
    for (const productId of ['coins_500', 'bolts_6', 'adfree']) {
      const r = await post('/api/me/purchase', { productId, purchaseToken: `legacy-${Date.now()}-aaaaaaaaaa` }, a.token);
      assert.equal(r.status, 400, productId);
    }
    const p = await profileOf(a);
    assert.equal(p.coins, 500); assert.equal(p.gems, 100); assert.equal(p.energy, 10);
  } finally {
    billing._test.reset();
    delete process.env.PLAY_PACKAGE_NAME; delete process.env.PLAY_SERVICE_ACCOUNT_JSON;
  }
});

T('חנות: קנייה אטומית גם במקביל, חוסר יתרה נדחה, ויתרות לא נדרסות', async () => {
  const a = await newUser('חנות1');
  const me = await get('/api/me', a.token);
  assert.equal(me.profile.gems, 100);
  assert.equal(me.profile.coins, 500);
  // 3 קניות מקבילות של פריט ב-50 קריסטלים: רק שתיים מצליחות מתוך 100
  const rs = await Promise.all([1, 2, 3].map(() => post('/api/me/store/buy', { itemId: 'coins_100' }, a.token)));
  assert.equal(rs.filter((r) => r.status === 200).length, 2, JSON.stringify(rs.map((r) => r.status)));
  assert.equal(rs.filter((r) => r.status === 402).length, 1);
  const p = await profileOf(a);
  assert.equal(p.gems, 0); assert.equal(p.coins, 700);
  assert.equal((await post('/api/me/store/buy', { itemId: 'nope' }, a.token)).status, 400);
  assert.equal((await post('/api/me/store/buy', { itemId: 'energy_2' })).status, 401);
  // כרטיסים במטבעות
  const t = await post('/api/me/store/buy', { itemId: 'ticket_10' }, a.token);
  assert.equal(t.status, 200); assert.equal(t.body.profile.tickets, 10); assert.equal(t.body.profile.coins, 160);
  // אנרגיה בקריסטלים מעל התקרה
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), gems: 400 });
  const e = await post('/api/me/store/buy', { itemId: 'energy_26' }, a.token);
  assert.equal(e.body.profile.energy, 36); // 10 + 26 מעל התקרה
});

T('פרס יומי: רצף, וקריסטלים ביום השביעי', async () => {
  const a = await newUser('יומי2');
  const first = await post('/api/me/daily', {}, a.token);
  assert.equal(first.status, 200); assert.equal(first.body.streak, 1); assert.equal(first.body.gems, 0);
  // קופצים לסוף הסבב: יום אחרון שנתבע אתמול ורצף 6
  const yesterday = new Date(Date.parse(`${economy().todayKey()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), lastDailyClaimDay: yesterday, dailyStreak: 6 });
  const seventh = await post('/api/me/daily', {}, a.token);
  assert.equal(seventh.body.streak, 7); assert.equal(seventh.body.gems, 20);
  assert.equal((await profileOf(a)).gems, 120);
});
function economy() { return require('../server/economy'); }

T('קריסטלים מזוכים פעם אחת; מוצר להסרת פרסומות אינו קיים', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.PLAY_PACKAGE_NAME = 'com.test.app';
  process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'sa@test.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const calls = fakePlay();
  try {
    const a = await newUser('גמ1');
    const before = await profileOf(a);
    const t1 = `g-${Date.now()}-aaaaaaaaaaa`;
    const rs = await Promise.all([1, 2].map(() => post('/api/me/purchase', { productId: 'gems_550', purchaseToken: t1 }, a.token)));
    assert.equal(rs.filter((r) => r.body.credited).length, 1);
    assert.equal((await profileOf(a)).gems, (before.gems | 0) + 550);
    const ids = (await get('/api/economy')).billing.packs.map((p) => p.id);
    assert.deepEqual(ids.sort(), ['gems_100', 'gems_1200', 'gems_2800', 'gems_550']);
    const t2 = `f-${Date.now()}-aaaaaaaaaaa`;
    const ad = await post('/api/me/purchase', { productId: 'adfree', purchaseToken: t2 }, a.token);
    assert.equal(ad.status, 400);
    assert.notEqual((await profileOf(a)).adFree, true);
    assert.ok(!calls.some((c) => c.includes('adfree')));
    assert.equal((await profileOf(a)).coins, before.coins + 1000); // בונוס רכישה ראשונה פעם אחת
    assert.equal(rs.find((r) => r.body.credited).body.firstPurchaseBonusCoins, 1000);
  } finally { billing._test.reset(); delete process.env.PLAY_PACKAGE_NAME; delete process.env.PLAY_SERVICE_ACCOUNT_JSON; }
});

T('אירוע: בלי כרטיס נדחה, עם כרטיס נכנס לתור', async () => {
  if (!require('../server/economy').eventActive('sprint')) return; // האירוע סגור היום
  const u = await newUser('אירוע1');
  assert.equal((await post('/api/quickmatch', { name: 'ev', roomId: 'sprint' }, u.token)).status, 403);
  assert.equal((await post('/api/me/store/buy', { itemId: 'ticket_1' }, u.token)).status, 200);
  const yes = await post('/api/quickmatch', { name: 'ev', roomId: 'sprint' }, u.token);
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal((await get('/api/events/sprint/board')).players !== undefined, true);
});

T('QA: חדר נעול, אירוע בלי כרטיס, אפס ברקים, ושחקן אחד לא משובץ מול עצמו', async () => {
  if (!require('../server/economy').eventActive('sprint')) return; // האירוע סגור היום
  matchmaker.tickets.clear(); // תורים שנשארו מבדיקות קודמות
  const a = await newUser('נועה');
  // מתקדם נעול עד 100 גביעים
  let r = await post('/api/quickmatch', { name: a.name, roomId: 'advanced' }, a.token);
  assert.equal(r.status, 403);
  // אירוע בלי כרטיס
  r = await post('/api/quickmatch', { name: a.name, roomId: 'sprint' }, a.token);
  assert.equal(r.status, 403, 'אירוע בלי כרטיס חייב להידחות');
  // קונה כרטיס ב-60 מטבעות ונכנס
  r = await post('/api/me/store/buy', { itemId: 'ticket_1' }, a.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.profile.tickets, 1); assert.equal(r.body.profile.coins, 440);
  // אפס ברקים חוסם גם עם כרטיס
  const p0 = await profileOf(a);
  await accounts.saveProfile(a.id, { ...p0, energy: 1, energyAt: Date.now() });
  r = await post('/api/quickmatch', { name: a.name, roomId: 'sprint' }, a.token);
  assert.equal(r.status, 403, 'פחות מ-2 ברקים חוסם');
  await accounts.saveProfile(a.id, { ...(await profileOf(a)), energy: 6, energyAt: Date.now() });
  // שני כרטיסי תור של אותו משתמש לא מתחברים זה לזה
  const t1 = await post('/api/quickmatch', { name: a.name, roomId: 'sprint' }, a.token);
  const t2 = await post('/api/quickmatch', { name: a.name, roomId: 'sprint' }, a.token);
  assert.equal(t1.body.status, 'waiting');
  assert.notEqual(t2.body.status, 'matched', 'שחקן שובץ מול עצמו');
  assert.equal(t2.body.ticket, t1.body.ticket, 'בקשה כפולה אמורה להחזיר את הכרטיס הממתין');
  if (t1.body.ticket) await fetch(`http://${base}/api/quickmatch/${t1.body.ticket}`, { method: 'DELETE' });
  if (t2.body.ticket) await fetch(`http://${base}/api/quickmatch/${t2.body.ticket}`, { method: 'DELETE' });
});

T('QA: אירוע עם כרטיס: נגבים כרטיס ושני ברקים, והנקודות בטבלת האירוע', async () => {
  if (!require('../server/economy').eventActive('sprint')) return; // האירוע סגור היום
  matchmaker.tickets.clear(); // תורים שנשארו מבדיקות קודמות
  const a = await newUser('דנה'); const b = await newUser('עידו');
  for (const u of [a, b]) {
    const r = await post('/api/me/store/buy', { itemId: 'ticket_1' }, u.token);
    assert.equal(r.status, 200);
  }
  const code = await match(a, b, 'sprint');
  const [ca, cb] = await startBoth(code, a, b);
  const pa = await profileOf(a);
  assert.equal(pa.tickets, 0); assert.equal(pa.energy, 8); assert.equal(pa.coins, 440); // 10 - 2 ברקים
  ca.send({ t: 'leave' });
  await cb.until((st) => st.phase === 'finished' && st.settlement?.settled);
  const pb = await profileOf(b);
  assert.equal(pb.trophyPoints, 0, 'אירוע לא נוגע בגביעים');
  assert.equal(pb.coins, 440, 'אירוע לא מחלק מטבעות');
  const board = await get(`/api/events/sprint/board`);
  const mine = board.players.filter((x) => [a.name, b.name].includes(x.name));
  assert.ok(mine.length >= 1, 'הנקודות לא הגיעו לטבלת האירוע');
  ca.sock.close(); cb.sock.close();
});

T('דמי כניסה יתומים מוחזרים פעם אחת, בלי לדרוס יתרה שנוספה בינתיים', async () => {
  const a = await newUser('התאוששותא'); const b = await newUser('התאוששותב');
  const code = await match(a, b);
  const [ca, cb] = await startBoth(code, a, b);
  const receipt = rooms.get(code).entryCharged;
  assert.ok(receipt?.id);
  await accounts.mutateProfile(a.id, p => ({ profile: { ...p, coins: p.coins + 7 } }));
  await db.query("UPDATE ranked_entries SET opened_at = now() - interval '7 hours' WHERE id=$1", [receipt.id]);
  const { recoverStaleEntries } = require('../server/index');
  await Promise.all([recoverStaleEntries(), recoverStaleEntries()]);
  assert.equal((await profileOf(a)).coins, 507);
  assert.equal((await profileOf(b)).gems, 100);
  assert.equal((await db.query('SELECT state FROM ranked_entries WHERE id=$1', [receipt.id])).rows[0].state, 'refunded');
  ca.sock.close(); cb.sock.close();
});

T('Play recovery: pending/declined do not credit, consumption retry does not duplicate crystals', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.PLAY_PACKAGE_NAME = 'com.test.app';
  process.env.PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify({
    client_email: 'fixture@example.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const first = 'stub-pending-then-paid';
  const repeat = 'stub-second-purchase';
  const decline = 'stub-declined-purchase';
  const states = new Map([[first, 2], [repeat, 0], [decline, 1]]);
  const consumed = new Set();
  let failConsume = true;
  billing._test.setFetch(async (url) => {
    if (url === 'https://oauth2.googleapis.com/token') return { ok: true, json: async () => ({ access_token: 'test', expires_in: 3600 }) };
    const token = url.split('/').at(-1).split(':')[0];
    assert.ok(states.has(token));
    if (url.endsWith(':consume')) {
      if (failConsume) return { ok: false, status: 503 };
      consumed.add(token);
      return { ok: true };
    }
    return { ok: true, json: async () => ({ purchaseState: states.get(token), consumptionState: consumed.has(token) ? 1 : 0 }) };
  });
  try {
    const a = await newUser('Recovery');
    const send = (purchaseToken) => post('/api/me/purchase', { productId: 'gems_100', purchaseToken }, a.token);
    const initial = (await profileOf(a)).gems;
    assert.equal((await send(first)).body.reason, 'pending');
    assert.equal((await send(decline)).body.reason, 'canceled');
    assert.equal((await profileOf(a)).gems, initial);
    states.set(first, 0);
    const afterPayment = await send(first);
    assert.equal(afterPayment.body.gemsAdded, 100);
    assert.equal(afterPayment.body.consumed, false);
    failConsume = false;
    const recovery = await send(first);
    assert.equal(recovery.body.gemsAdded, 0);
    assert.equal(recovery.body.consumed, true);
    assert.equal((await send(first)).body.consumed, true);
    assert.equal((await profileOf(a)).gems, initial + 100);
    const repurchase = await send(repeat);
    assert.equal(repurchase.body.gemsAdded, 100);
    assert.equal(repurchase.body.consumed, true);
    assert.equal((await profileOf(a)).gems, initial + 200);
  } finally {
    billing._test.reset();
    delete process.env.PLAY_PACKAGE_NAME;
    delete process.env.PLAY_SERVICE_ACCOUNT_JSON;
  }
});

T('באג 1: אורח לא פותח חדר board ולא מצטרף אליו כשחקן (401)', async () => {
  const guest = await post('/api/rooms', { config: { mode: 'board' } });
  assert.equal(guest.status, 401, JSON.stringify(guest.body));
  const a = await newUser('לוח1');
  const created = await post('/api/rooms', { config: { mode: 'board' } }, a.token);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  // אורח שמנסה להצטרף כשחקן לחדר board נדחה ב-WebSocket
  const sock = new WebSocket(`ws://${base}/ws`);
  const err = await new Promise((resolve) => {
    sock.on('open', () => sock.send(JSON.stringify({ t: 'hello', role: 'player', code: created.body.code, name: 'אורח' })));
    sock.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'error') resolve(m);
    });
    setTimeout(() => resolve(null), 3000);
  });
  assert.ok(err && /רשומים/.test(err.message), JSON.stringify(err));
  sock.close();
});

T('באג 4: הפניה לא תקינה מחזירה referralRecorded:false ואזהרה בעברית', async () => {
  const stamp = Date.now().toString(36);
  const unknown = await post('/api/auth/register', {
    username: `refbad${stamp}`, email: `refbad${stamp}@example.test`,
    password: 'Passw0rd!x9', displayName: 'refbad', referralCode: 'NOPE1234',
  });
  assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
  assert.equal(unknown.body.referralRecorded, false);
  assert.match(unknown.body.referralWarning, /קוד ההזמנה לא תקין/);

  const malformed = await post('/api/auth/register', {
    username: `refbad2${stamp}`, email: `refbad2${stamp}@example.test`,
    password: 'Passw0rd!x9', displayName: 'refbad2', referralCode: '!!',
  });
  assert.equal(malformed.body.referralRecorded, false);
  assert.match(malformed.body.referralWarning, /קוד ההזמנה/);

  // קוד תקין עדיין נרשם ומדווח true
  const inviter = await newUser('מזמין');
  const mine = await get('/api/me/referral', inviter.token);
  const valid = await post('/api/auth/register', {
    username: `refok${stamp}`, email: `refok${stamp}@example.test`,
    password: 'Passw0rd!x9', displayName: 'refok', referralCode: mine.code,
  });
  assert.equal(valid.body.referralRecorded, true, JSON.stringify(valid.body));

  // בלי קוד בכלל אין שדה — לא אזהרת שווא
  const none = await newUser('בלי_קוד');
  assert.ok(none.token);
});

T('באג 3: סליקת שרת רושמת היסטוריה ו-XP, דיווח לקוח כפול לא מזכה שוב', async () => {
  matchmaker.tickets.clear();
  const a = await newUser('סליקהא'); const b = await newUser('סליקהב');
  const code = await match(a, b);
  const [ca, cb] = await startBoth(code, a, b);
  const duelId = ca.state.duel.id;
  assert.ok(duelId);
  ca.send({ t: 'leave' });
  await cb.until((st) => st.phase === 'finished' && st.settlement?.settled);

  // בלי שום דיווח לקוח: ההיסטוריה וה-XP כבר בשרת מהסליקה
  const histB = (await get('/api/me/history', b.token)).duels;
  const histA = (await get('/api/me/history', a.token)).duels;
  assert.equal(histB.length, 1);
  assert.equal(histA.length, 1);
  assert.equal(histB[0].duelId, duelId);
  assert.equal(histB[0].won, true);
  const xpB = (await profileOf(b)).xp;
  assert.ok(xpB > 0, 'המנצח קיבל XP מהשרת');
  assert.equal(histB[0].xpGained, xpB);

  // דיווח לקוח על אותו סיבוב: duplicate, בלי XP או היסטוריה נוספים
  const report = await post('/api/me/duel', {
    duelId,
    round: { won: true, correct: 0, passes: 0, bestStreak: 0, fastestMs: null, clockLeftMs: 45000, categoryId: histB[0].category },
    opponentName: a.name, categoryName: histB[0].category,
  }, b.token);
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.equal(report.body.duplicate, true);
  assert.equal(report.body.xpGained, xpB, 'אותו תגמול מקורי');
  assert.equal((await profileOf(b)).xp, xpB, 'אין XP כפול');
  assert.equal((await get('/api/me/history', b.token)).duels.length, 1, 'אין שורת היסטוריה כפולה');

  // גם במקביל: שני דיווחים חוזרים לא משנים כלום
  const again = await Promise.all([1, 2].map(() => post('/api/me/duel', {
    duelId, round: { won: true, correct: 9, passes: 0, bestStreak: 9, fastestMs: 500, clockLeftMs: 1000 },
  }, b.token)));
  assert.ok(again.every((r) => r.body.duplicate === true));
  assert.equal((await profileOf(b)).xp, xpB);
  ca.sock.close(); cb.sock.close();
});

T('באג 2: בעליית שרת דמי כניסה תקועים מוחזרים מיד ופעם אחת', async () => {
  matchmaker.tickets.clear();
  const a = await newUser('תקועא'); const b = await newUser('תקועב');
  const code = await match(a, b);
  const [ca, cb] = await startBoth(code, a, b);
  assert.equal((await profileOf(a)).coins, 450);
  assert.equal((await profileOf(b)).coins, 450);
  const { recoverStaleEntries } = require('../server/index');

  // ריצה תקופתית לא נוגעת ברישום טרי של משחק פעיל
  await recoverStaleEntries();
  assert.equal((await profileOf(a)).coins, 450);

  // עליית שרת: הרישום תקוע מהתהליך הקודם ומוחזר מיד, גם במקביל
  await Promise.all([
    recoverStaleEntries({ startup: true }),
    recoverStaleEntries({ startup: true }),
  ]);
  assert.equal((await profileOf(a)).coins, 500);
  assert.equal((await profileOf(b)).coins, 500);
  // ריצה נוספת לא מזכה שוב
  await recoverStaleEntries({ startup: true });
  assert.equal((await profileOf(a)).coins, 500);
  assert.equal((await profileOf(b)).coins, 500);
  ca.sock.close(); cb.sock.close();
});
