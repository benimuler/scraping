'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const economy = require('../server/economy');

// כל הערכים הנבדקים כאן הם הערכים המתועדים במרכז המידע הרשמי של
// CleverGames. אם הם ישתנו שם — הבדיקות האלה צריכות להשתנות איתם.

test('ערכי החדרים המתועדים: קלאסי, מתקדם, אלופים', () => {
  const { classic, advanced, champions } = economy.ROOMS;
  assert.deepEqual(
    [classic.entryCoins, classic.winCoins, classic.winTrophies, classic.unlockTrophies],
    [50, 100, 30, 0],
  );
  assert.deepEqual(
    [advanced.entryCoins, advanced.winCoins, advanced.winTrophies, advanced.unlockTrophies],
    [250, 500, 125, 100],
  );
  assert.deepEqual(
    [champions.entryCoins, champions.winCoins, champions.winTrophies, champions.unlockTrophies],
    [2500, 5000, 400, 600],
  );
});

test('טבלות ההפסד המתועדות לפי מדרגות גביעים', () => {
  // קלאסי: ‎-5/-15/-20/-25/-36
  assert.equal(economy.lossFor('classic', 0), 5);
  assert.equal(economy.lossFor('classic', 3799), 5);
  assert.equal(economy.lossFor('classic', 3800), 15);
  assert.equal(economy.lossFor('classic', 8999), 15);
  assert.equal(economy.lossFor('classic', 9000), 20);
  assert.equal(economy.lossFor('classic', 17999), 20);
  assert.equal(economy.lossFor('classic', 18000), 25);
  assert.equal(economy.lossFor('classic', 29999), 25);
  assert.equal(economy.lossFor('classic', 30000), 36);
  assert.equal(economy.lossFor('classic', 999999), 36);
  // מתקדם: ‎-21/-63/-83/-104/-150
  assert.equal(economy.lossFor('advanced', 100), 21);
  assert.equal(economy.lossFor('advanced', 3800), 63);
  assert.equal(economy.lossFor('advanced', 9000), 83);
  assert.equal(economy.lossFor('advanced', 18000), 104);
  assert.equal(economy.lossFor('advanced', 30000), 150);
});

test('13 הליגות בספים המתועדים', () => {
  assert.equal(economy.LEAGUES.length, 13);
  assert.deepEqual(
    economy.LEAGUES.map((l) => l.threshold),
    [100, 1200, 2600, 3800, 5000, 6500, 9000, 12000, 15000, 18000, 22500, 26000, 30000],
  );
  assert.equal(economy.leagueFor(0), null);
  assert.equal(economy.leagueFor(99), null);
  assert.equal(economy.leagueFor(100).id, 'rookie-1');
  assert.equal(economy.leagueFor(2599).id, 'rookie-2');
  assert.equal(economy.leagueFor(3800).id, 'advanced-1');
  assert.equal(economy.leagueFor(29999).id, 'master-3');
  assert.equal(economy.leagueFor(30000).id, 'legend');
});

test('נעילת חדרים לפי שיא היסטורי — לא לפי יתרה נוכחית', () => {
  assert.equal(economy.roomUnlocked('advanced', 0), false);
  assert.equal(economy.roomUnlocked('advanced', 99), false);
  assert.equal(economy.roomUnlocked('advanced', 100), true);
  assert.equal(economy.roomUnlocked('champions', 599), false);
  assert.equal(economy.roomUnlocked('champions', 600), true);
});

test('חבילת פתיחה: 500 מטבעות, פעם אחת בלבד', () => {
  assert.equal(economy.WELCOME_COINS, 500);
  const first = economy.grantWelcome({});
  assert.equal(first.granted, true);
  assert.equal(first.profile.coins, 500);
  const second = economy.grantWelcome(first.profile);
  assert.equal(second.granted, false);
  assert.equal(second.profile.coins, 500);
});

test('החזר כניסה מלא בתיקו', () => {
  const out = economy.settleDraw('classic', { coins: 0 }, { coins: 25, rankedWinStreak: 3 });
  assert.equal(out.settled, true);
  assert.equal(out.a.profile.coins, 50);
  assert.equal(out.b.profile.coins, 75);
  assert.equal(out.b.profile.rankedWinStreak, 0); // תיקו מאפס רצף
});

test('withEconomy: יתרות לא שליליות ושיא שמור', () => {
  const p = economy.withEconomy({ coins: -5, trophyPoints: 100, highestTrophyPoints: 40 });
  assert.equal(p.coins, 0);
  assert.equal(p.highestTrophyPoints, 100);
});


// ערכים שהם עיצוב שלנו (לא מתועדים ב"ראש בראש"): אלופים והבונוס.
test('אלופים: טבלת הפסד בעיצוב שלנו, החדרים כולם זמינים', () => {
  assert.deepEqual(economy.ROOMS.champions.lossTrophies, [70, 200, 260, 330, 450]);
  assert.equal(economy.lossFor('champions', 1000), 70);
  assert.equal(economy.lossFor('champions', 30000), 450);
  for (const id of ['classic', 'advanced', 'champions']) assert.equal(economy.roomAvailable(id), true);
});

test('בונוס רצף: 0, 5, 10, 15 ומעלה', () => {
  assert.deepEqual([1, 2, 3, 4, 9].map((n) => economy.streakBonusFor(n)), [0, 5, 10, 15, 15]);
  const winner = { coins: 0, trophyPoints: 40, highestTrophyPoints: 40, rankedWinStreak: 2 };
  const out = economy.settleMatch('classic', winner, { coins: 0, trophyPoints: 10 });
  assert.equal(out.settled, true);
  assert.equal(out.winner.delta.trophies, 30 + 10); // ניצחון שלישי ברצף (+10)
  assert.equal(out.winner.profile.rankedWinStreak, 3);
});

test('ערך לא מוגדר (null) סוגר חדרים בלי להזיז כלום', () => {
  economy._setStreakBonusForTest(null);
  try {
    assert.equal(economy.roomAvailable('classic'), false);
    const out = economy.settleMatch('classic', { coins: 5 }, { coins: 5, trophyPoints: 50 });
    assert.equal(out.settled, false);
    assert.ok(out.missing.includes('streak-bonus'));
    assert.equal(economy.chargeEntry({ coins: 9999 }, 'classic').reason, 'room-unavailable');
  } finally {
    economy._setStreakBonusForTest(undefined);
  }
});

test('גביית כניסה: רק עם כיסוי מלא, בלי ניכוי חלקי', () => {
  const ok = economy.chargeEntry({ coins: 50 }, 'classic');
  assert.equal(ok.ok, true);
  assert.equal(ok.profile.coins, 0);
  const no = economy.chargeEntry({ coins: 49 }, 'classic');
  assert.equal(no.ok, false);
  assert.equal(no.reason, 'insufficient-coins');
  assert.equal(no.profile.coins, 49);
});

test('הגדרות ציבוריות: כל החדרים זמינים והבונוס מסומן כעיצוב שלנו', () => {
  const cfg = economy.publicConfig();
  assert.ok(cfg.rooms.every((r) => r.available));
  assert.equal(cfg.streakBonusPublished, false);
  assert.deepEqual(cfg.streakBonusTable, [0, 5, 10, 15]);
});

// ------------------------------------------------------------- ברקים

test('ברקים: חשבון בלי שדה מתחיל מלא (10), בלי טיימר', () => {
  const s = economy.energyState({}, 1_000_000);
  assert.equal(s.energy, 10); assert.equal(s.nextInMs, 0);
});

test('ברקים: אחד חוזר כל 15 דקות מחותמת הזמן, עד תקרה של 10', () => {
  const t0 = 10_000_000;
  const half = 15 * 60 * 1000;
  const p = { energy: 2, energyAt: t0 };
  assert.deepEqual(economy.energyState(p, t0 + 1000).energy, 2);
  assert.equal(economy.energyState(p, t0 + 1000).nextInMs, half - 1000);
  const after70 = economy.energyState(p, t0 + 70 * 60 * 1000);
  assert.equal(after70.energy, 6); assert.equal(after70.nextInMs, 5 * 60 * 1000);
  assert.equal(economy.energyState(p, t0 + 100 * half).energy, 10);
  assert.equal(economy.energyState(p, t0 + 100 * half).nextInMs, 0);
});

test('ברקים: כניסה למדורג עולה 2 ברקים; אפס ברקים חוסם בלי לגעת במטבעות', () => {
  const ok = economy.chargeEntry({ coins: 500 }, 'classic');
  assert.equal(ok.ok, true); assert.equal(ok.profile.energy, 8); assert.equal(ok.profile.coins, 450);
  const none = economy.chargeEntry({ coins: 500, energy: 0, energyAt: Date.now() }, 'classic');
  assert.equal(none.ok, false); assert.equal(none.reason, 'no-energy'); assert.equal(none.profile.coins, 500);
});

test('ברקים: החזר כניסה מחזיר גם את הברק; ברקים שנקנו מעל 6 לא נחתכים', () => {
  const spent = economy.chargeEntry({ coins: 500 }, 'classic').profile;
  assert.equal(economy.refundEntry(spent, 'classic').profile.energy, 10);
  const rich = economy.chargeEntry({ coins: 500, energy: 9 }, 'classic').profile;
  assert.equal(rich.energy, 7);
  assert.equal(economy.withEconomy(rich).energy, 7);
});

// ------------------------------------------------------- חנות וקריסטלים

test('חנות: קנייה בקריסטלים מנכה ומוסיפה, כישלון לא משנה כלום', () => {
  const p = { coins: 10, gems: 120, energy: 1, energyAt: Date.now() };
  const r = economy.buyItem(p, 'coins_300');
  assert.equal(r.ok, true); assert.equal(r.profile.gems, 0); assert.equal(r.profile.coins, 310);
  const fail = economy.buyItem({ gems: 49 }, 'energy_2');
  assert.equal(fail.ok, false); assert.equal(fail.reason, 'insufficient-gems');
  assert.equal(economy.buyItem({ gems: 5 }, 'nope').reason, 'unknown-item');
});

test('חנות: אנרגיה נוספת על מה שחזר, ומעל התקרה בלי טיימר', () => {
  const t = 5_000_000;
  const r = economy.buyItem({ gems: 100, energy: 1, energyAt: t - 65 * 60 * 1000 }, 'energy_2', t);
  assert.equal(r.profile.energy, 7); // 1 + 4 שחזרו + 2 שנקנו
  assert.ok(r.profile.energyNextInMs > 0);
  const big = economy.buyItem({ gems: 400, energy: 4, energyAt: t }, 'energy_26', t);
  assert.equal(big.profile.energy, 30); assert.equal(big.profile.energyNextInMs, 0);
});

test('חנות: כרטיסים נקנים במטבעות בלבד', () => {
  const r = economy.buyItem({ coins: 600, gems: 0 }, 'ticket_10');
  assert.equal(r.profile.tickets, 10); assert.equal(r.profile.coins, 60);
  assert.equal(economy.buyItem({ coins: 59 }, 'ticket_1').ok, false);
});

test('חבילת פתיחה: 500 מטבעות ו-100 קריסטלים, פעם אחת', () => {
  const g = economy.grantWelcome({});
  assert.equal(g.profile.coins, 500); assert.equal(g.profile.gems, 100);
  assert.equal(economy.grantWelcome(g.profile).granted, false);
});

test('פרס יומי: סרגל רצף, בונוס קריסטלים ביום השביעי, שבירה אחרי פספוס', () => {
  let p = {};
  for (let d = 1; d <= 6; d++) {
    const r = economy.dailyClaim(p, `2026-12-0${d}`);
    assert.equal(r.ok, true); assert.equal(r.gems, 0); assert.equal(r.streak, d); p = r.profile;
  }
  assert.equal(economy.dailyClaim(p, '2026-12-06').ok, false);
  const seventh = economy.dailyClaim(p, '2026-12-07');
  assert.equal(seventh.streak, 7); assert.equal(seventh.gems, 20); p = seventh.profile;
  assert.equal(economy.dailyClaim(p, '2026-12-08').streak, 1); // אחרי 7 מתחילים סבב
  assert.equal(economy.dailyClaim(p, '2026-12-10').streak, 1); // פספוס שובר
});

test('אירוע: חלון, כניסה בכרטיס, נקודות', () => {
  const e = require('../server/economy');
  const w = e.eventWindow('sprint', Date.parse('2026-12-05T12:00:00Z'));
  assert.equal(w.active, true);
  assert.equal(e.eventWindow('sprint', Date.parse('2026-12-07T12:00:00Z')).active, false);
  assert.equal(e.eventWindow('classic'), null);
  const p = e.withEconomy({ coins: 0, tickets: 0 });
  if (e.eventActive('sprint')) assert.equal(e.chargeEntry({ ...p, tickets: 0 }, 'sprint').reason, 'no-tickets');
  if (e.eventActive('sprint')) {
    const ok = e.chargeEntry({ ...p, tickets: 1, energy: 6 }, 'sprint');
    assert.equal(ok.ok, true);
    assert.equal(ok.profile.tickets, 0);
  }
  const out = e.settleMatch('sprint', { coins: 5 }, { coins: 5 });
  assert.equal(out.winner.profile.eventCyclePoints, 100);
  assert.equal(out.loser.profile.eventCyclePoints, 10);
  assert.equal(out.winner.profile.coins, 5);
  assert.equal(out.winner.profile.trophyPoints | 0, 0);
});
