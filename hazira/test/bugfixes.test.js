'use strict';
// רגרסיות לתשעת הבאגים שנמצאו בבדיקת כל הפיצ'רים (21.12.2026).
// חלק ה-DB שלהם נמצא ב-ranked-e2e.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const economy = require('../server/economy');
const { Game } = require('../server/game');
const { ContentLibrary } = require('../server/content');
const { RoomRegistry } = require('../server/room');
const { Matchmaker } = require('../server/matchmaking');

const content = new ContentLibrary();
const playerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'player.js'), 'utf8');

test('באג 6: דלתת גביעים של מפסיד היא הירידה בפועל אחרי רצפת האפס', () => {
  // קלאסי, מדרגה ראשונה: הפסד נקוב 5
  const partial = economy.settleMatch('classic', {}, { trophyPoints: 3 });
  assert.equal(partial.loser.profile.trophyPoints, 0);
  assert.equal(partial.loser.delta.trophies, -3, 'לא ‎-5 שלא ירדו באמת');

  const zero = economy.settleMatch('classic', {}, { trophyPoints: 0 });
  assert.equal(zero.loser.delta.trophies, 0);

  const full = economy.settleMatch('classic', {}, { trophyPoints: 100 });
  assert.equal(full.loser.profile.trophyPoints, 95);
  assert.equal(full.loser.delta.trophies, -5);
});

test('באג 7: ביטול אחרי שיבוץ מחזיר את היריב לתור וסוגר את החדר', () => {
  const rooms = new RoomRegistry(content, {});
  const mm = new Matchmaker(rooms);
  const first = mm.join({ name: 'א', roomId: 'classic', userId: 'u1' });
  const second = mm.join({ name: 'ב', roomId: 'classic', userId: 'u2' });
  assert.equal(second.status, 'matched');
  assert.equal(mm.status(first.ticket).status, 'matched');

  mm.leave(first.ticket);
  const back = mm.status(second.ticket);
  assert.equal(back.status, 'waiting', 'היריב חזר לתור ולא תלוי בחדר מת');
  assert.equal(back.opponentCancelled, true);
  assert.match(back.message, /היריב ביטל/);
  assert.equal(rooms.get(second.code), null, 'החדר המבוטל נסגר');
  assert.equal(mm.status(first.ticket), null);

  // היריב שהוחזר לתור משובץ מול הבא בתור
  const third = mm.join({ name: 'ג', roomId: 'classic', userId: 'u3' });
  assert.equal(third.status, 'matched');
  assert.equal(mm.status(second.ticket).status, 'matched');
  assert.equal(mm.status(second.ticket).code, third.code);
});

test('באג 7: עזיבת לובי במשחק מהיר מבטלת את הזוג ומודיעה ליריב', () => {
  const rooms = new RoomRegistry(content, {});
  const mm = new Matchmaker(rooms);
  const first = mm.join({ name: 'א', roomId: 'classic', userId: 'u1' });
  const second = mm.join({ name: 'ב', roomId: 'classic', userId: 'u2' });
  const room = rooms.get(second.code);
  const a = room.game.addPlayer({ name: 'א', userId: 'u1' });
  const b = room.game.addPlayer({ name: 'ב', userId: 'u2' });

  room.game.leave(a);
  assert.equal(room.game.cancelled.reason, 'opponent-cancelled');
  assert.equal(room.game.cancelled.byPlayerId, a);
  assert.equal(room.game.snapshot(b).cancelled.byPlayerId, a, 'היריב רואה את הביטול במצב');
  assert.equal(mm.status(second.ticket).status, 'waiting');
  assert.equal(mm.status(second.ticket).opponentCancelled, true);
  assert.equal(mm.status(first.ticket), null);
  assert.equal(rooms.get(second.code), null);
});

test('באג 7: ביטול כרטיס אחרי שהמשחק התחיל לא מבטל את המשחק', () => {
  const rooms = new RoomRegistry(content, {});
  const mm = new Matchmaker(rooms);
  const first = mm.join({ name: 'א', roomId: 'classic', userId: 'u1' });
  const second = mm.join({ name: 'ב', roomId: 'classic', userId: 'u2' });
  const room = rooms.get(second.code);
  room.game.addPlayer({ name: 'א', userId: 'u1' });
  room.game.addPlayer({ name: 'ב', userId: 'u2' });
  room.game.start();
  mm.leave(first.ticket);
  assert.equal(room.game.cancelled, null, 'משחק פעיל לא מתבטל מביטול כרטיס');
  assert.ok(rooms.get(second.code), 'החדר נשאר');
  room.game.dispose();
});

test('באג 8: קטגוריה תפוסה או לא תקפה משובצת מחדש עם הודעה, לא בשקט', () => {
  const game = new Game({ content, config: { mode: 'duel', friend: true, randomCategories: false } });
  const cat = content.list()[0].id;
  const a = game.addPlayer({ name: 'א', categoryId: cat });
  const b = game.addPlayer({ name: 'ב', categoryId: cat });
  const pb = game.players.get(b);
  assert.notEqual(pb.categoryId, cat);
  assert.equal(pb.categoryReassigned.reason, 'taken');
  assert.equal(pb.categoryReassigned.requestedId, cat);
  assert.equal(pb.categoryReassigned.assignedId, pb.categoryId);
  assert.ok(pb.categoryReassigned.assignedName);
  assert.equal(game.snapshot(b).me.categoryReassigned.reason, 'taken');
  assert.equal(game.players.get(a).categoryReassigned, null, 'מי שקיבל את בחירתו לא מקבל הודעה');
  game.dispose();

  const game2 = new Game({ content, config: { mode: 'duel', friend: true, randomCategories: false } });
  const c = game2.addPlayer({ name: 'ג', categoryId: 'no-such-category' });
  assert.equal(game2.players.get(c).categoryReassigned.reason, 'invalid');
  game2.dispose();

  // והלקוח באמת מציג את ההודעה בעברית
  assert.match(playerJs, /categoryReassigned/);
  assert.match(playerJs, /שובצתם לקטגוריה/);
});

test('באג 5: בורר קטגוריה למשחק הבא מוצג במשחק חבר מדורג', () => {
  // הבורר הוסתר לכל חדר מדורג, כולל חבר שבו הקטגוריה בבחירת השחקנים
  assert.doesNotMatch(playerJs, /field\.hidden = !show \|\| !allCategories\.length \|\| !!state\.ranked/);
  assert.match(playerJs, /field\.hidden = !show \|\| !allCategories\.length \|\| !!state\.randomCategories/);
  // בחירת היריב למשחק הבא חוסמת את האופציה ומודיעה
  assert.match(playerJs, /pendingCategory\?\.\[rival\.id\]/);
  assert.match(playerJs, /next-cat-note/);
});

test('באג 4: הלקוח מציג אזהרת הפניה בעברית כש-referralRecorded הוא false', () => {
  assert.match(playerJs, /referralRecorded === false/);
  assert.match(playerJs, /קוד ההזמנה לא תקין או לא נמצא/);
});

test('באג 3: דיווח הלקוח שולח duelId לדה־דופ מול סליקת השרת', () => {
  assert.match(playerJs, /duelId: result\.duelId/);
});
