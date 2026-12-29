'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../server/game');
const { ContentLibrary } = require('../server/content');
const content = new ContentLibrary();

function setup(config = {}) {
  const calls = { matchEnd: [], abandon: 0 };
  const g = new Game({
    content,
    config: { disconnectGraceMs: 40, readyTimeoutMs: 40, ...config },
    hooks: {},
  });
  g.hooks.matchEnd = (_g, ids) => calls.matchEnd.push(ids);
  g.hooks.abandon = () => { calls.abandon++; };
  const ids = ['a', 'b'].map((name) => g.addPlayer({ name }));
  return { g, ids, calls };
}
function accept(g, ids, action) { const e = g.readinessEpoch; for (const id of ids) g.requestReady(id, action, e); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function toDuel(g) { if (g.phase === 'duel_intro') { g._deadline.at = Date.now() - 1; g._tick(); } }

test('עזיבה באמצע סיבוב: ניצחון טכני ליריב והכרעת המשחק', () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  assert.equal(g.phase, 'duel');
  g.leave(a);
  assert.equal(g.phase, 'finished');
  assert.equal(g.matchWinnerId, b);
  assert.equal(g.lastResult.technical, 'left');
  assert.equal(g.lastResult.loserId, a);
  assert.equal(g.duel, null);
  assert.deepEqual(calls.matchEnd, [{ winnerId: b, loserId: a, technical: 'left' }]);
  g.leave(a); // כפילות לא מכריעה שוב
  assert.equal(calls.matchEnd.length, 1);
  g.dispose();
});

test('עזיבה בין סיבובים (1:0) מכריעה את המשחק', () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.surrender(b); g._deadline.at = Date.now() - 1; g._tick();
  assert.equal(g.phase, 'finished'); assert.equal(g.matchWinnerId, null);
  g.leave(b);
  assert.equal(g.matchWinnerId, a);
  assert.equal(calls.matchEnd.length, 1);
  g.dispose();
});

test('עזיבה בלובי פשוט מסירה את השחקן בלי הכרעה', () => {
  const { g, ids: [a], calls } = setup();
  g.leave(a);
  assert.equal(g.players.size, 1);
  assert.equal(calls.matchEnd.length, 0);
  g.dispose();
});

test('עזיבה אחרי שהמשחק הוכרע היא בלי עונש', () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.leave(a);
  g.leave(b);
  assert.equal(calls.matchEnd.length, 1);
  g.dispose();
});

test('התנתקות ללא חזרה: ניצחון טכני אחרי תקופת החסד', async () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.setConnected(b, false);
  assert.equal(g.phase, 'duel_paused');
  assert.ok(g.snapshot(a).disconnectMs[b] > 0);
  await sleep(90);
  assert.equal(g.matchWinnerId, a);
  assert.equal(g.lastResult.technical, 'disconnect');
  assert.equal(calls.matchEnd.length, 1);
  g.dispose();
});

test('חזרה בתוך תקופת החסד מבטלת את הניצחון הטכני', async () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.setConnected(b, false);
  await sleep(10);
  g.setConnected(b, true);
  await sleep(80);
  assert.equal(g.matchWinnerId, null);
  assert.equal(g.phase, 'duel_paused');
  assert.equal(calls.matchEnd.length, 0);
  g.dispose();
});

test('שניהם מתנתקים: אין מנצח, המשחק נעצר ונקרא abandon', async () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.setConnected(a, false); g.setConnected(b, false);
  await sleep(90);
  assert.equal(g.matchWinnerId, null);
  assert.equal(calls.matchEnd.length, 0);
  assert.equal(calls.abandon, 1);
  g.dispose();
});

test('התנתקות בלובי לפני תחילת המשחק לא מכריעה כלום', async () => {
  const { g, ids: [a, b], calls } = setup();
  g.setConnected(b, false);
  await sleep(80);
  assert.equal(g.matchWinnerId, null);
  assert.equal(calls.matchEnd.length, 0);
  g.dispose();
});

test('מגבלת זמן ללחיצת אישור: מי שלא לוחץ בזמן מפסיד טכנית', async () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.surrender(b); g._deadline.at = Date.now() - 1; g._tick(); // סיבוב 1 הסתיים
  g.requestReady(a, 'rematch', g.readinessEpoch);
  assert.ok(g.snapshot(a).readiness.deadlineMs > 0);
  await sleep(90);
  assert.equal(g.matchWinnerId, a);
  assert.equal(g.lastResult.technical, 'timeout');
  assert.equal(g.lastResult.loserId, b);
  assert.equal(calls.matchEnd.length, 1);
  g.dispose();
});

test('אם שניהם לוחצים בזמן אין ניצחון טכני', async () => {
  const { g, ids: [a, b], calls } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  g.surrender(b); g._deadline.at = Date.now() - 1; g._tick();
  g.requestReady(a, 'rematch', g.readinessEpoch);
  g.requestReady(b, 'rematch', g.readinessEpoch);
  await sleep(90);
  assert.equal(g.matchWinnerId, null);
  assert.equal(g.series.round, 2);
  assert.equal(calls.matchEnd.length, 0);
  g.dispose();
});

test('משחק חדש בקטגוריה אחרת: בחירה נכנסת לתוקף, אותה קטגוריה של היריב נדחית', () => {
  const { g, ids: [a, b] } = setup();
  accept(g, [a, b], 'start'); toDuel(g);
  const catA = g.players.get(a).categoryId; const catB = g.players.get(b).categoryId;
  g.leave(a); // המשחק הוכרע
  const other = [...g.content.categories.keys()].find((id) => id !== catA && id !== catB);
  const e = g.readinessEpoch;
  assert.throws(() => g.requestReady(a, 'newmatch', e, catB), /בחרו אחרת/);
  assert.throws(() => g.requestReady(a, 'newmatch', e, 'לא-קיים'), /לא מוכרת/);
  assert.equal(g.readyIds.size, 0);
  g.requestReady(a, 'newmatch', e, other);
  assert.throws(() => g.requestReady(b, 'newmatch', e, other), /בחרו אחרת/);
  g.requestReady(b, 'newmatch', e);
  assert.equal(g.players.get(a).categoryId, other);
  assert.equal(g.players.get(b).categoryId, catB);
  assert.equal(g.series.round, 1);
  assert.deepEqual(g.pendingCategory, {});
  g.dispose();
});

test('מול בוט: ניתוק ארוך לא מכריע הפסד טכני, חזרה ממשיכה', async () => {
  const { g, calls } = setup({ bot: true });
  const [a, extra] = [...g.players.keys()];
  g.players.delete(extra);
  g.addPlayer({ name: 'בוט אימון', bot: true });
  g.requestReady(a, 'start', g.readinessEpoch); toDuel(g);
  g.setConnected(a, false);
  await sleep(120);
  assert.equal(g.matchWinnerId, null);
  assert.equal(g.lastResult?.technical, undefined);
  assert.equal(calls.matchEnd.length, 0);
  g.setConnected(a, true);
  g.requestReady(a, 'resume', g.readinessEpoch);
  assert.equal(g.phase, 'duel_intro');
  g.dispose();
});

test('מול בוט: עזיבה היא יציאה רגילה בלי הפסד טכני', () => {
  const { g, calls } = setup({ bot: true });
  const [a, extra] = [...g.players.keys()];
  g.players.delete(extra);
  g.addPlayer({ name: 'בוט אימון', bot: true });
  g.requestReady(a, 'start', g.readinessEpoch); toDuel(g);
  g.leave(a);
  assert.equal(g.matchWinnerId, null);
  assert.equal(calls.matchEnd.length, 0);
  g.dispose();
});
