'use strict';
// משחק חבר מדורג + רשומים בלבד. רץ מול PostgreSQL אמיתי עם TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');

const TEST_DB = process.env.TEST_DATABASE_URL;
const T = TEST_DB ? test : test.skip;
const { server, db, rooms } = require('../server/index');
const accounts = require('../server/accounts');

let base;
test.before(async () => {
  if (!TEST_DB) return;
  await db.init(TEST_DB);
  if (!server.listening) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (!TEST_DB) return;
  await Promise.all([...rooms.rooms.values()].map(r => r.dispose()));
  server.closeAllConnections(); server.close();
  await db.query('DROP TABLE IF EXISTS ranked_entries, purchases, duels, profiles, sessions, users CASCADE').catch(() => {});
  await db.close();
});

const post = (path, body, token) => fetch(`http://${base}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
async function newUser(label) {
  const username = `friend${Date.now().toString(36)}${n++}`;
  const r = await post('/api/auth/register', { username, email: `friend${n}@example.test`, password: 'Passw0rd!x9', displayName: label });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, name: label };
}
function ws(code, user, categoryId) {
  const sock = new WebSocket(`ws://${base}/ws`);
  const c = { sock, state: null, id: null, errors: [] };
  sock.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.t === 'joined') c.id = m.playerId;
    if (m.state) c.state = m.state;
    if (m.t === 'error') c.errors.push(m);
  });
  sock.on('open', () => sock.send(JSON.stringify({
    t: 'hello', role: 'player', code, name: user?.name || 'אורח',
    categoryId, token: user?.token,
  })));
  c.send = (p) => sock.send(JSON.stringify(p));
  c.until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn(c)) return c; await sleep(25); }
    throw new Error(`timeout; errors=${JSON.stringify(c.errors)}; phase=${c.state?.phase}`);
  };
  return c;
}
const profileOf = (u) => accounts.getProfile(u.id);

T('אורח לא יכול לשחק: לא אקראי, לא חבר, לא הצטרפות עם קוד', async () => {
  assert.equal((await post('/api/quickmatch', { name: 'אורח', roomId: 'classic' })).status, 401);
  assert.equal((await post('/api/rooms', { roomId: 'classic' })).status, 401);
  const host = await newUser('מארח');
  const created = await post('/api/rooms', { roomId: 'classic' }, host.token);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const guest = ws(created.body.code, null);
  await guest.until((c) => c.errors.length > 0);
  assert.match(guest.errors[0].message, /רק משתמשים רשומים/);
  assert.equal(guest.id, null);
  guest.sock.close();
});

T('משחק חבר: קוד הזמנה, דמי כניסה וברקים נגבים, גביעים מסולקים, קטגוריה בבחירה', async () => {
  const a = await newUser('חברא'); const b = await newUser('חברב');
  const created = await post('/api/rooms', { roomId: 'classic' }, a.token);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match(created.body.code, /^[A-Z0-9]{6}$/);
  assert.equal(created.body.friend, true);

  const ca = ws(created.body.code, a, 'flags-europe');
  const cb = ws(created.body.code, b, 'mammals');
  await ca.until((c) => c.state?.players.length === 2);
  assert.equal(ca.state.friend, true);
  assert.equal(ca.state.ranked.roomId, 'classic');
  assert.equal(ca.state.randomCategories, false);
  const cats = ca.state.players.map((p) => p.categoryId).sort();
  assert.deepEqual(cats, ['flags-europe', 'mammals']);

  ca.send({ t: 'start', epoch: ca.state.readiness.epoch });
  cb.send({ t: 'start', epoch: cb.state.readiness.epoch });
  await ca.until((c) => c.state?.phase === 'duel_intro');
  await sleep(200);
  assert.equal((await profileOf(a)).coins, 450); // 500 - 50 כניסה
  assert.equal((await profileOf(b)).coins, 450);
  assert.equal((await profileOf(a)).energy, 8); // 10 - 2 ברקים
  assert.equal((await profileOf(b)).energy, 8); // 10 - 2 ברקים

  ca.send({ t: 'leave' });
  await cb.until((c) => c.state?.phase === 'finished' && c.state?.settlement?.settled);
  const pa = await profileOf(a); const pb = await profileOf(b);
  assert.equal(pb.coins, 550); assert.equal(pb.trophyPoints, 30); assert.equal(pb.rankedWins, 1);
  assert.equal(pa.coins, 450); assert.equal(pa.trophyPoints, 0); assert.equal(pa.rankedLosses, 1);
  ca.sock.close(); cb.sock.close();
});

T('אותו חשבון לא מצטרף למשחק החבר של עצמו, ואירוע לא זמין כחבר', async () => {
  const a = await newUser('עצמי');
  assert.equal((await post('/api/rooms', { roomId: 'sprint' }, a.token)).status, 400);
  const created = await post('/api/rooms', { roomId: 'classic' }, a.token);
  const c1 = ws(created.body.code, a, 'flags-europe');
  await c1.until((c) => c.state?.players.length === 1);
  const c2 = ws(created.body.code, a, 'mammals');
  await c2.until((c) => c.errors.length > 0);
  assert.match(c2.errors[0].message, /כבר הצטרפת/);
  c1.sock.close(); c2.sock.close();
});

T('משחק אקראי עדיין עובד לרשומים ודורש חדר', async () => {
  const a = await newUser('אקראיא'); const b = await newUser('אקראיב');
  assert.equal((await post('/api/quickmatch', { name: a.name }, a.token)).status, 400);
  const first = await post('/api/quickmatch', { name: a.name, roomId: 'classic' }, a.token);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await post('/api/quickmatch', { name: b.name, roomId: 'classic' }, b.token);
  assert.equal(second.body.status, 'matched');
  const ca = ws(second.body.code, a); const cb = ws(second.body.code, b);
  await ca.until((c) => c.state?.players.length === 2);
  assert.equal(ca.state.quick, true);
  assert.equal(ca.state.randomCategories, true);
  ca.sock.close(); cb.sock.close();
});

T('באג 5: משחק חבר הבא — כל שחקן בוחר קטגוריה והבחירה נכנסת לתוקף', async () => {
  const a = await newUser('הבאא'); const b = await newUser('הבב');
  const created = await post('/api/rooms', { roomId: 'classic' }, a.token);
  const ca = ws(created.body.code, a, 'flags-europe');
  const cb = ws(created.body.code, b, 'mammals');
  await ca.until((c) => c.state?.players.length === 2);
  ca.send({ t: 'start', epoch: ca.state.readiness.epoch });
  cb.send({ t: 'start', epoch: cb.state.readiness.epoch });
  await ca.until((c) => c.state?.phase === 'duel_intro');
  await sleep(200);
  ca.send({ t: 'leave' });
  await cb.until((c) => c.state?.phase === 'finished' && c.state?.settlement?.settled);
  assert.equal(cb.state.friend, true);
  assert.equal(cb.state.randomCategories, false, 'חבר מדורג בוחר קטגוריות, לא אקראי');

  const cats = require('../server/content').ContentLibrary
    ? new (require('../server/content').ContentLibrary)().list().map((c) => c.id)
    : [];
  const [catA, catB] = cats.filter((id) => id !== 'flags-europe' && id !== 'mammals');
  const epoch = cb.state.readiness.epoch;
  ca.send({ t: 'newmatch', epoch, categoryId: catA });
  await cb.until((c) => c.state?.pendingCategory?.[ca.id] === catA);
  cb.send({ t: 'newmatch', epoch, categoryId: catB });
  await cb.until((c) => c.state?.phase === 'duel_intro' && c.state?.series?.round === 1);
  const byId = Object.fromEntries(cb.state.players.map((p) => [p.id, p.categoryId]));
  assert.equal(byId[ca.id], catA);
  assert.equal(byId[cb.id], catB);
  await sleep(200);
  assert.equal((await profileOf(a)).coins, 400, 'דמי כניסה למשחק החדש נגבו');
  assert.equal((await profileOf(b)).coins, 500);
  ca.sock.close(); cb.sock.close();
});
