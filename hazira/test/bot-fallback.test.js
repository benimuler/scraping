'use strict';
// מעבר אוטומטי לבוט אחרי 10 שניות בלי יריב. חלק ה-DB רץ עם TEST_DATABASE_URL.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { ContentLibrary } = require('../server/content');
const { RoomRegistry } = require('../server/room');
const { Game } = require('../server/game');
const { Matchmaker, BOT_FALLBACK_MS } = require('../server/matchmaking');

const content = new ContentLibrary();
function setup(opts) {
  const clock = { now: 1_000_000 };
  const rooms = new RoomRegistry(content, {});
  const mm = new Matchmaker(rooms, () => clock.now, opts);
  let bots = 0;
  mm.createBotRoom = () => { bots++; const r = rooms.create({ mode: 'duel', bot: true, ranked: null }); r.game.addPlayer({ name: 'בוט', bot: true }); return r; };
  return { clock, rooms, mm, bots: () => bots };
}
const J = (u, roomId = 'classic') => ({ name: u, roomId, userId: u });

test('בוט רק אחרי 10 שניות, פעם אחת, והכרטיס יוצא מהתור', () => {
  const { clock, rooms, mm, bots } = setup();
  const a = mm.join(J('u1'));
  assert.equal(a.botInMs, BOT_FALLBACK_MS);
  clock.now += 9_999;
  assert.equal(mm.status(a.ticket).status, 'waiting');
  clock.now += 1;
  const out = mm.status(a.ticket);
  assert.equal(out.status, 'matched'); assert.equal(out.bot, true);
  assert.equal(rooms.get(out.code).game.ranked, null);
  assert.deepEqual(mm.status(a.ticket), out, 'תשאול חוזר מקבל אותו חדר');
  assert.equal(bots(), 1);
  // מי שנכנס עכשיו לא משובץ מול מי שכבר משחק נגד בוט
  assert.equal(mm.join(J('u2')).status, 'waiting');
});

test('יריב אנושי קודם לבוט, גם ברגע ה-10 שניות', () => {
  const { clock, rooms, mm, bots } = setup();
  const a = mm.join(J('u1'));
  clock.now += 10_500; // עבר הזמן אבל עוד לא היה תשאול
  const b = mm.join(J('u2'));
  assert.equal(b.status, 'matched'); assert.equal(b.bot, undefined);
  assert.equal(mm.status(a.ticket).code, b.code);
  assert.deepEqual(rooms.get(b.code).game.ranked, { roomId: 'classic' });
  assert.equal(bots(), 0);
});

test('יריב שביטל: הנשאר משובץ מול אדם שכבר מחכה, לא מול בוט', () => {
  const { mm, bots } = setup();
  const a = mm.join(J('u1')); const b = mm.join(J('u2')); const c = mm.join(J('u3'));
  assert.equal(c.status, 'waiting');
  mm.leave(a.ticket);
  const back = mm.status(b.ticket);
  assert.equal(back.status, 'matched');
  assert.equal(mm.status(c.ticket).code, back.code);
  assert.equal(bots(), 0);
});

test('חיפוש נטוש לא משובץ מול שחקן חי, וחזרה אליו מתחילה 10 שניות מחדש', () => {
  const { clock, mm } = setup({ staleMs: 8_000 });
  const ghost = mm.join(J('u1'));
  clock.now += 60_000;
  const live = mm.join(J('u2'));
  assert.equal(live.status, 'waiting'); assert.equal(live.waiting, 1);
  mm.leave(live.ticket);
  const again = mm.join(J('u1'));
  assert.equal(again.ticket, ghost.ticket); assert.equal(again.botInMs, BOT_FALLBACK_MS);
  assert.equal(again.sameAccount, undefined);
});

test('ביטול לפני 10 שניות לא פותח חדר בוט', () => {
  const { clock, mm, bots } = setup();
  const a = mm.join(J('u1')); mm.leave(a.ticket);
  clock.now += 20_000;
  assert.equal(mm.status(a.ticket), null); assert.equal(bots(), 0);
});

test('חדרי בוט נטושים מתפנים, חדר בוט פעיל נשאר', () => {
  const rooms = new RoomRegistry(content, {});
  const old = rooms.create({ mode: 'duel', bot: true }); old.createdAt -= 10 * 60_000;
  const live = rooms.create({ mode: 'duel', bot: true }); live.createdAt -= 10 * 60_000; live.sockets.add({ readyState: 1, close() {} });
  const human = rooms.create({ mode: 'duel' }); human.createdAt -= 10 * 60_000;
  rooms.sweepBots();
  assert.equal(rooms.get(old.code), null);
  assert.ok(rooms.get(live.code)); assert.ok(rooms.get(human.code));
});

test('ניתוק וחזרה בתור של הבוט: הבוט ממשיך לשחק ולא נתקע', () => {
  const game = new Game({ content, config: { mode: 'duel', bot: true, randomCategories: true, introMs: 0 } });
  const bot = game.addPlayer({ name: 'בוט', bot: true });
  const me = game.addPlayer({ name: 'א', userId: 'u1' });
  game.start(); game._tick();
  assert.equal(game.phase, 'duel');
  game.duel.activeId = bot;
  game.setConnected(me, false);
  clearTimeout(game._botTimer); game._botTimer = null; // הטיימר פקע בזמן ההשהיה
  game.setConnected(me, true);
  game.requestReady(me, 'resume', game.readinessEpoch);
  game._tick();
  assert.equal(game.phase, 'duel');
  assert.ok(game._botTimer, 'תור הבוט תוזמן מחדש');
  game.dispose();
});

const TEST_DB = process.env.TEST_DATABASE_URL;
const T = TEST_DB ? test : test.skip;
T('קצה לקצה: 10 שניות אמיתיות, בוט מסומן, ובסוף המשחק היתרות זהות', { timeout: 60_000 }, async () => {
  const { server, db, rooms, matchmaker } = require('../server/index');
  const accounts = require('../server/accounts');
  await db.init(TEST_DB);
  if (!server.listening) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `127.0.0.1:${server.address().port}`;
  const api = async (method, path, token, body) => {
    const r = await fetch(`http://${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const username = `bot${Date.now().toString(36)}`;
    const reg = await api('POST', '/api/auth/register', null, { username, email: `${username}@example.test`, password: 'Passw0rd!x9' });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const { token } = reg.body; const uid = reg.body.user.id;
    const wallet = async () => { const p = await accounts.getProfile(uid); return { coins: p.coins, gems: p.gems, energy: p.energy, tickets: p.tickets, trophies: p.trophyPoints, xp: p.xp }; };
    const t0 = Date.now();
    const q = await api('POST', '/api/quickmatch', token, { roomId: 'classic' });
    const before = await wallet();
    let out = q.body;
    while (out.status !== 'matched') {
      assert.ok(Date.now() - t0 < 14_000, 'לא עבר לבוט בזמן');
      await new Promise((r) => setTimeout(r, 250));
      out = (await api('GET', `/api/quickmatch/${q.body.ticket}`, token)).body;
    }
    assert.ok(Date.now() - t0 >= 9_900); assert.equal(out.bot, true);

    const sock = new WebSocket(`ws://${base}/ws`); let state = null; let id = null;
    sock.on('message', (raw) => { const m = JSON.parse(raw); if (m.t === 'joined') id = m.playerId; if (m.state) state = m.state; });
    await new Promise((r) => sock.on('open', r));
    sock.send(JSON.stringify({ t: 'hello', role: 'player', code: out.code, token }));
    const until = async (fn) => { const end = Date.now() + 8000; while (!fn()) { assert.ok(Date.now() < end, `תקוע ב-${state?.phase}`); await new Promise((r) => setTimeout(r, 20)); } };
    await until(() => state?.phase === 'duel_intro');
    assert.equal(state.bot, true); assert.equal(state.ranked, null);
    assert.ok(state.players.some((p) => p.bot && /בוט/.test(p.name)));

    const room = rooms.get(out.code); assert.equal(room.entryCharged, undefined);
    sock.send(JSON.stringify({ t: 'leave' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(state?.matchWinnerId, null, 'עזיבת אימון מול בוט אינה הפסד טכני');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await wallet(), before, 'הפסד מול בוט לא נוגע ביתרות');
    assert.equal((await db.query('SELECT count(*)::int n FROM ranked_entries')).rows[0].n, 0);
    assert.equal([...matchmaker.tickets.values()].filter((e) => !e.code).length, 0, 'לא נשאר חיפוש פתוח');
    sock.close();

    // יריב ששובץ ולא הגיע: מי שהגיע חוזר לתור, בלי חיוב
    const reg2 = await api('POST', '/api/auth/register', null, { username: `${username}b`, email: `${username}b@example.test`, password: 'Passw0rd!x9' });
    await api('POST', '/api/quickmatch', reg2.body.token, { roomId: 'classic' });
    const m = (await api('POST', '/api/quickmatch', token, { roomId: 'classic' })).body;
    assert.equal(m.status, 'matched'); assert.equal(m.bot, undefined);
    const s2 = new WebSocket(`ws://${base}/ws`); let st2 = null;
    s2.on('message', (raw) => { const x = JSON.parse(raw); if (x.state) st2 = x.state; });
    await new Promise((r) => s2.on('open', r));
    s2.send(JSON.stringify({ t: 'hello', role: 'player', code: m.code, token }));
    const end = Date.now() + 12_000;
    while (!st2?.cancelled) { assert.ok(Date.now() < end, 'נתקע מול יריב שלא הגיע'); await new Promise((r) => setTimeout(r, 50)); }
    assert.equal((await api('GET', `/api/quickmatch/${m.ticket}`, token)).body.status, 'waiting');
    assert.deepEqual(await wallet(), before);
    s2.close();
  } finally {
    await Promise.all([...rooms.rooms.values()].map((r) => r.dispose()));
    server.closeAllConnections(); server.close();
    await db.query('DROP TABLE IF EXISTS ranked_entries, purchases, duels, profiles, sessions, users CASCADE').catch(() => {});
    await db.close();
  }
});

test('לבוט אין רצף, לאדם מולו כן', () => {
  const game = new Game({ content, config: { mode: 'duel', bot: true, randomCategories: true, introMs: 0 } });
  const bot = game.addPlayer({ name: 'בוט', bot: true });
  const me = game.addPlayer({ name: 'א', userId: 'u1' });
  game.start(); game._tick();
  assert.equal(game.phase, 'duel');
  for (let i = 0; i < 2; i++) {
    game.duel.activeId = bot; clearTimeout(game._botTimer);
    game.submitText(bot, game.duel.item.answer);
    game.duel.activeId = me;
    game.submitText(me, game.duel.item.answer);
  }
  assert.equal(game.duel.perPlayer[bot].correct, 2);
  assert.equal(game.duel.perPlayer[bot].streak, 0);
  assert.equal(game.duel.perPlayer[bot].bestStreak, 0);
  assert.equal(game.snapshot(me).duel.streak[bot], 0);
  assert.equal(game.duel.perPlayer[me].streak, 2);
  game.dispose();
});
