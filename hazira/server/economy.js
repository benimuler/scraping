'use strict';

/**
 * economy.js — מנגנון הגביעים והמטבעות, בהתאם לחוקים המתועדים של
 * "ראש בראש" (CleverGames) ממרכז המידע הרשמי שלהם.
 *
 * כל ערך כאן מסומן במקורו:
 *  - 'doc'    — פורסם במרכז המידע (clevergames.org/en/help/headtohead/...)
 *  - null     — לא פורסם בשום מקור ציבורי. חדר או מנגנון עם ערך חסר
 *               נשאר כבוי — אף פעם לא מנחשים מספר ואף פעם לא גובים או
 *               מזכים על בסיס ערך חסר.
 *
 * כללים מתועדים כלליים:
 *  - אין דמי כניסה בגביעים; גביעים זזים רק עם התוצאה.
 *  - תיקו: דמי הכניסה במטבעות מוחזרים, אין שינוי בגביעים.
 *  - יתרת גביעים אף פעם לא יורדת מתחת לאפס.
 *  - נעילת חדרים וליגות נקבעת לפי שיא הגביעים ההיסטורי — פעם שנפתח,
 *    נשאר פתוח לנצח.
 */

// מדרגות ההפסד בגביעים — אותן חמש מדרגות בכל החדרים (מתועד).
const antifarm = require('./antifarm');

const LOSS_BRACKETS = [0, 3800, 9000, 18000, 30000];

const ROOMS = {
  classic: {
    id: 'classic',
    nameHe: 'קלאסי',        // מתועד: "Classic / קלאסי" (מחרוזות התרגום שלהם)
    entryCoins: 50,         // doc: rooms-entry-and-rewards
    winCoins: 100,          // doc
    winTrophies: 30,        // doc
    unlockTrophies: 0,      // doc: "Open to everyone from the start"
    lossTrophies: [5, 15, 20, 25, 36], // doc: trophies-and-points
  },
  advanced: {
    id: 'advanced',
    nameHe: 'מתקדם',        // doc: "Advanced / מתקדם"
    entryCoins: 250,        // doc
    winCoins: 500,          // doc
    winTrophies: 125,       // doc
    unlockTrophies: 100,    // doc
    lossTrophies: [21, 63, 83, 104, 150], // doc
  },
  champions: {
    id: 'champions',
    nameHe: 'אלופים',       // doc: "Champions / אלופים"
    entryCoins: 2500,       // doc
    winCoins: 5000,         // doc
    winTrophies: 400,       // doc
    unlockTrophies: 600,    // doc
    // עיצוב שלנו (לא מתועד ב"ראש בראש"): טבלת ההפסדים של אלופים לא
    // פורסמה, אז היא נגזרת מהיחס בין ההפסדים לזכייה בחדר המתקדם.
    lossTrophies: [70, 200, 260, 330, 450],
  },
  // אירוע (עיצוב שלנו): מרוץ שעון קצר. כניסה בכרטיס אחד ו-2 אנרגיה,
  // הפרס הוא נקודות אירוע, בלי מטבעות וגביעים, ולא נוגע בסטטיסטיקת הדירוג.
  sprint: {
    id: 'sprint',
    nameHe: 'מרוץ הברקים',
    event: true,
    entryCoins: 0,
    entryTickets: 1,
    winCoins: 0,
    winTrophies: 0,
    winPoints: 100,
    lossPoints: 10,
    unlockTrophies: 0,
    clockMs: 30_000,
    lossTrophies: [0, 0, 0, 0, 0],
  },
};

// חלון האירוע: יומיים פעיל, יומיים סגור, לפי יום ישראלי. נגזר מהשעון,
// בלי תזמון בשרת. הקיזוז נבחר כך שהימים הראשונים אחרי ההשקה פעילים.
const EVENT_CYCLE_DAYS = 4;
const EVENT_ACTIVE_DAYS = 2;
const EVENT_EPOCH = Date.parse('2026-01-01T00:00:00Z');
function israelParts(now) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const o = {}; for (const part of f.formatToParts(now)) o[part.type] = part.value;
  return ((+o.hour) * 3600 + (+o.minute) * 60 + (+o.second)) * 1000;
}
function eventWindow(roomId, now = Date.now()) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room?.event) return null;
  const idx = Math.floor((Date.parse(`${todayKey(new Date(now))}T00:00:00Z`) - EVENT_EPOCH) / 86400000);
  const phase = (idx + 2) % EVENT_CYCLE_DAYS;
  const intoDay = israelParts(new Date(now));
  const active = phase < EVENT_ACTIVE_DAYS;
  return {
    active,
    cycleId: `${roomId}-${idx - phase}`,
    endsInMs: active ? (EVENT_ACTIVE_DAYS - phase) * 86400000 - intoDay : null,
    startsInMs: active ? null : (EVENT_CYCLE_DAYS - phase) * 86400000 - intoDay,
  };
}
const eventActive = (roomId, now) => !!eventWindow(roomId, now)?.active;

// בונוס רצף ניצחונות: קיים ומתועד, אבל הגובה לא פורסם ("מוצג על מסך
// הניצחון"). null = הרצף נספר ומוצג, אבל בונוס לא מחושב עד שיהיה ערך.
// עיצוב שלנו: הגובה לא פורסם, אז בונוס קטן ועולה: ניצחון שני ברצף +5,
// שלישי +10, רביעי ומעלה +15 גביעים. טבלה אחת, בלי מטבעות נוספים.
const STREAK_BONUS_TABLE = [0, 5, 10, 15];
let STREAK_BONUS = undefined; // undefined = הטבלה; מספר = דריסה לבדיקות

// לבדיקות בלבד: מדמה מצב שבו הערך פורסם. בקוד הייצור הערך משתנה רק
// בעריכת הקובץ, אחרי שהמספר מתועד ממקור מהימן.
function _setStreakBonusForTest(value) {
  STREAK_BONUS = value === undefined ? undefined : value;
}

// חבילת פתיחה לחשבון חדש (מתועד: "currently starts with 500 coins").
// במשחק שלהם יש גם אבנים ואנרגיה — מחוץ לטווח הבקשה.
const WELCOME_COINS = 500;

// פרס יומי (עיצוב שלנו, לא ממנגנון ראש בראש): פעם ביום קלנדרי בשעון
// ישראל, בלי הצטברות ימים שלא נתבעו.
const DAILY_COINS = 100;
const DAILY_REWARDS = [100, 150, 200, 250, 300, 400, 600];

// ברקים: עד 6, משחק מדורג אחד עולה שני ברקים,
// ואחד חוזר כל חצי שעה. הכול מחושב מחותמות זמן; אין שעון רקע בשרת.
// ברקים שנקנו יכולים להיות מעל התקרה; החזרה האוטומטית פועלת רק מתחתיה.
const ENERGY_MAX = 10; // הטבת השקה: תקרה נדיבה
const RANKED_ENERGY_COST = 2; // משחק מדורג עולה 2 ברקים (שלוש כניסות ממלא)
const WELCOME_GEMS = 100;
const DAILY_STREAK_LEN = 7;       // סרגל התקדמות לפרס הגדול
const DAILY_STREAK_BONUS_GEMS = 20;

// חנות (עיצוב שלנו; הערכים הם הצעה ולא מחיר סופי). קריסטלים הם המטבע
// היחיד שנקנה בכסף אמיתי; אנרגיה ומטבעות נקנים בהם, וכרטיסים במטבעות.
const STORE = {
  energy_2:   { kind: 'energy',  amount: 2,  cost: { gems: 50 } },
  energy_10:  { kind: 'energy',  amount: 10, cost: { gems: 200 } },
  energy_26:  { kind: 'energy',  amount: 26, cost: { gems: 400 } },
  coins_100:  { kind: 'coins',   amount: 100,  cost: { gems: 50 } },
  coins_300:  { kind: 'coins',   amount: 300,  cost: { gems: 120 } },
  coins_800:  { kind: 'coins',   amount: 800,  cost: { gems: 260 } },
  coins_2000: { kind: 'coins',   amount: 2000, cost: { gems: 500 } },
  ticket_1:   { kind: 'tickets', amount: 1,  cost: { coins: 60 } },
  ticket_10:  { kind: 'tickets', amount: 10, cost: { coins: 540 } },
  ticket_50:  { kind: 'tickets', amount: 50, cost: { coins: 2400 } },
};
const ENERGY_REGEN_MS = 15 * 60 * 1000; // הטבת השקה: טעינה מהירה

/** מצב ברקים בנקודת זמן: {energy, energyAt, nextInMs}. שדה חסר = מלא. */
function energyState(profile, now = Date.now()) {
  let e = Number.isFinite(profile?.energy) ? Math.max(0, Math.floor(profile.energy)) : ENERGY_MAX;
  let at = Number.isFinite(profile?.energyAt) ? Math.min(profile.energyAt, now) : now;
  if (e >= ENERGY_MAX) return { energy: e, energyAt: now, nextInMs: 0 };
  const gained = Math.floor((now - at) / ENERGY_REGEN_MS);
  if (gained > 0) { e = Math.min(ENERGY_MAX, e + gained); at += gained * ENERGY_REGEN_MS; }
  if (e >= ENERGY_MAX) return { energy: e, energyAt: now, nextInMs: 0 };
  return { energy: e, energyAt: at, nextInMs: at + ENERGY_REGEN_MS - now };
}
const DAILY_TZ = 'Asia/Jerusalem';
function todayKey(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DAILY_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// שלוש עשרה הליגות לפי שיא גביעים היסטורי (מתועד). שמות המשפחות
// בעברית הם תרגום שלנו; הספים עצמם מתועדים.
const LEAGUES = [
  { id: 'rookie-1', nameHe: 'רוקי 1', threshold: 100 },
  { id: 'rookie-2', nameHe: 'רוקי 2', threshold: 1200 },
  { id: 'rookie-3', nameHe: 'רוקי 3', threshold: 2600 },
  { id: 'advanced-1', nameHe: 'מתקדם 1', threshold: 3800 },
  { id: 'advanced-2', nameHe: 'מתקדם 2', threshold: 5000 },
  { id: 'advanced-3', nameHe: 'מתקדם 3', threshold: 6500 },
  { id: 'champion-1', nameHe: 'אלופים 1', threshold: 9000 },
  { id: 'champion-2', nameHe: 'אלופים 2', threshold: 12000 },
  { id: 'champion-3', nameHe: 'אלופים 3', threshold: 15000 },
  { id: 'master-1', nameHe: 'מאסטר 1', threshold: 18000 },
  { id: 'master-2', nameHe: 'מאסטר 2', threshold: 22500 },
  { id: 'master-3', nameHe: 'מאסטר 3', threshold: 26000 },
  { id: 'legend', nameHe: 'אגדי', threshold: 30000 },
];

// ------------------------------------------------------------- שאילתות

/**
 * האם לחדר יש את כל הערכים הנדרשים לסליקה מלאה. בלי זה הוא סגור.
 * בונוס הרצף חובה גם הוא: דמי כניסה נגבים בפתיחת המשחק, וסליקה שלא
 * יכולה להסתיים הייתה משאירה שחקן ששילם בלי הכרעה מוגדרת. לכן אף חדר
 * לא נפתח עד שכל הערכים שסליקה צריכה פורסמו.
 */
function roomAvailable(roomId) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  return !!room && Array.isArray(room.lossTrophies) && STREAK_BONUS !== null && (!room.event || eventActive(roomId));
}

/** מדרגת ההפסד לפי יתרת הגביעים הנוכחית של המפסיד. */
function bracketIndex(trophies) {
  const t = Math.max(0, trophies | 0);
  let idx = 0;
  for (let i = 0; i < LOSS_BRACKETS.length; i++) {
    if (t >= LOSS_BRACKETS[i]) idx = i;
  }
  return idx;
}

/**
 * עלות הפסד בגביעים בחדר נתון ויתרה נתונה.
 * @returns {number|null} null כשהערך לא פורסם — אסור לנחש.
 */
function lossFor(roomId, trophies) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room || !Array.isArray(room.lossTrophies)) return null;
  return room.lossTrophies[bracketIndex(trophies)];
}

/** בונוס רצף לניצחון. @returns {number|null} null כשלא פורסם. */
function streakBonusFor(winStreak) {
  if (STREAK_BONUS !== undefined) return STREAK_BONUS;
  const n = Math.max(1, winStreak | 0);
  return STREAK_BONUS_TABLE[Math.min(n, STREAK_BONUS_TABLE.length) - 1];
}

/** הליגה לפי שיא הגביעים ההיסטורי (מתחת ל-100 — עוד לפני הליגה הראשונה). */
function leagueFor(highestTrophies) {
  const t = Math.max(0, highestTrophies | 0);
  let current = null;
  for (const league of LEAGUES) {
    if (t >= league.threshold) current = league;
  }
  return current;
}

/** האם החדר פתוח לשחקן — לפי שיא הגביעים ההיסטורי, לא היתרה הנוכחית. */
function roomUnlocked(roomId, highestTrophies) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room) return false;
  return Math.max(0, highestTrophies | 0) >= room.unlockTrophies;
}

// ------------------------------------------------------- שדות כלכלה בפרופיל

/** ברירות המחדל הכלכליות שמתווספות לפרופיל (בלי לדרוס קיים). */
function economyDefaults() {
  return {
    coins: 0,
    gems: 0,
    tickets: 0,
    dailyStreak: 0,
    trophyPoints: 0,
    highestTrophyPoints: 0,
    rankedWins: 0,
    rankedLosses: 0,
    rankedWinStreak: 0,
    bestRankedWinStreak: 0,
    welcomeGranted: false,
    lastDailyClaimDay: null,
  };
}

/** ממלא שדות כלכלה חסרים בפרופיל קיים (או יוצר בסיס לחדש). */
function withEconomy(profile, now = Date.now()) {
  const p = { ...economyDefaults(), ...(profile || {}) };
  const en = energyState(p, now);
  p.energy = en.energy;
  p.energyAt = en.energyAt;
  p.energyNextInMs = en.nextInMs; // לתצוגה בלבד; נגזר מחדש בכל קריאה
  const cap = (v) => Math.min(1_000_000_000, Math.max(0, Math.floor(Number(v)) || 0));
  p.coins = cap(p.coins); p.gems = cap(p.gems); p.tickets = cap(p.tickets); p.trophyPoints = cap(p.trophyPoints);
  p.highestTrophyPoints = Math.max(p.trophyPoints, p.highestTrophyPoints | 0);
  return p;
}

/** קונה פריט מהחנות. כישלון לא משנה כלום. מחזיר {ok, profile} או {ok:false, reason}. */
function buyItem(profile, itemId, now = Date.now()) {
  const item = Object.hasOwn(STORE, itemId) ? STORE[itemId] : null;
  if (!item) return { ok: false, reason: 'unknown-item' };
  const p = withEconomy(profile, now);
  for (const [cur, price] of Object.entries(item.cost)) {
    if (p[cur] < price) return { ok: false, reason: `insufficient-${cur}` };
  }
  for (const [cur, price] of Object.entries(item.cost)) p[cur] -= price;
  if (item.kind === 'energy') {
    const before = p.energy;
    p.energy = before + item.amount;
    if (p.energy >= ENERGY_MAX) p.energyAt = now; // מעל התקרה אין טיימר
  } else {
    p[item.kind] += item.amount;
  }
  return { ok: true, profile: withEconomy(p, now), item };
}

/** פרס יומי עם סרגל רצף: 100 מטבעות, ובכל יום שביעי ברצף גם קריסטלים. */
function dailyClaim(profile, day) {
  const p = withEconomy(profile);
  if (p.lastDailyClaimDay === day) return { ok: false };
  const yesterday = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const prev = p.lastDailyClaimDay === yesterday ? (p.dailyStreak | 0) : 0;
  const streak = (prev % DAILY_STREAK_LEN) + 1;
  const gems = streak === DAILY_STREAK_LEN ? DAILY_STREAK_BONUS_GEMS : 0;
  const coins = DAILY_REWARDS[streak - 1] || DAILY_COINS;
  p.coins += coins; p.gems += gems;
  p.dailyStreak = streak; p.lastDailyClaimDay = day;
  return { ok: true, profile: p, coins, gems, streak };
}

/** חבילת הפתיחה — פעם אחת לחשבון. אידמפוטנטי. */
function grantWelcome(profile) {
  const p = withEconomy(profile);
  if (p.welcomeGranted) return { profile: p, granted: false };
  p.coins += WELCOME_COINS;
  p.gems += WELCOME_GEMS;
  p.welcomeGranted = true;
  return { profile: p, granted: true };
}

// ------------------------------------------------------------ גביית כניסה

/**
 * גובה דמי כניסה במטבעות. כישלון בכיסוי אינו גובה חלקית ואינו משנה
 * את היתרה — אין ניכוי מקרי.
 */
function chargeEntry(profile, roomId) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room) return { ok: false, reason: 'unknown-room' };
  if (!roomAvailable(roomId)) return { ok: false, reason: 'room-unavailable' };
  const p = withEconomy(profile);
  if (p.coins < room.entryCoins) return { ok: false, reason: 'insufficient-coins', profile: p };
  if ((room.entryTickets || 0) > p.tickets) return { ok: false, reason: 'no-tickets', profile: p };
  if (p.energy < RANKED_ENERGY_COST) return { ok: false, reason: 'no-energy', profile: p };
  if (p.energy >= ENERGY_MAX) p.energyAt = Date.now(); // ההחזרה מתחילה ברגע שיורדים מתחת למלא
  p.energy -= RANKED_ENERGY_COST;
  p.coins -= room.entryCoins;
  p.tickets -= room.entryTickets || 0;
  return { ok: true, profile: p, charged: room.entryCoins };
}

/** החזר דמי כניסה (תיקו, או משחק שלא הושלם מסיבה שאינה אשמת השחקן). */
function refundEntry(profile, roomId) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room) return { profile: withEconomy(profile) };
  const p = withEconomy(profile);
  p.coins += room.entryCoins;
  p.tickets += room.entryTickets || 0;
  p.energy += RANKED_ENERGY_COST; // משחק שלא הושלם לא עולה אנרגיה
  return { profile: p };
}

// ------------------------------------------------------------- סליקת משחק

/**
 * מסלק משחק מדורג שהוכרע.
 *
 * @param {string} roomId
 * @param {object} winnerProfile פרופיל המנצח (אחרי withEconomy או גולמי)
 * @param {object} loserProfile פרופיל המפסיד
 * @returns {{
 *   settled: boolean,
 *   missing: string[],          // ערכים חסרים שמנעו סליקה מלאה
 *   winner?: object,            // {profile, delta:{coins,trophies}, streak, leagueBefore, leagueAfter, streakBonusApplied}
 *   loser?: object,             // {profile, delta:{trophies}}
 * }}
 *
 * עקרון הבטיחות: אם חסר ערך כלשהו (למשל טבלת ההפסדים של החדר) לא זז
 * אף מטבע ואף גביע — settled:false, והמנגנון ממשיך לחייב תשובה מדויקת
 * במקום לנחש.
 */
function settleMatch(roomId, winnerProfile, loserProfile, opts = {}) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room) return { settled: false, missing: ['unknown-room'] };

  if (room.event) return settleEventMatch(room, winnerProfile, loserProfile);
  const winner = withEconomy(winnerProfile);
  const loser = withEconomy(loserProfile);
  const loss = lossFor(roomId, loser.trophyPoints);
  const streakBonus = streakBonusFor(winner.rankedWinStreak + 1);

  const missing = [];
  if (loss === null) missing.push('loss-trophies');
  if (streakBonus === null) missing.push('streak-bonus');
  if (missing.length) return { settled: false, missing };

  const leagueBefore = leagueFor(winner.highestTrophyPoints);

  // Anti-farm: חזרתיות חריגה מול אותו יריב באותו יום מקבלת תגמול מופחת
  // (ראו antifarm.js). בלי מזהי שחקנים (בדיקות יחידה) — תגמול מלא.
  let factor = 1, countedForMissions = true, priorMatches = 0;
  if (opts.winnerId && opts.loserId && opts.winnerId !== opts.loserId) {
    const ledger = antifarm.applyMatchLedger(winner, loser, opts.winnerId, opts.loserId, opts.day || todayKey());
    factor = ledger.factor; countedForMissions = ledger.countedForMissions; priorMatches = ledger.priorMatches;
    var winnerRecord = ledger.winnerRecord;
  }
  const trophyGainRaw = Math.floor((room.winTrophies + streakBonus) * factor);
  const trophyGain = winnerRecord ? antifarm.capTrophyGain(winnerRecord, trophyGainRaw) : trophyGainRaw;
  // מטבעות: החזר דמי הכניסה תמיד, הרווח מעליו מופחת באותו מקדם —
  // כך אי אפשר להעביר מטבעות מחשבון חלופי שמפסיד בכוונה.
  const coinGain = room.entryCoins + Math.floor(Math.max(0, room.winCoins - room.entryCoins) * factor);
  const scaledLoss = Math.floor(loss * factor);

  // המנצח: מטבעות הזכייה + גביעי החדר + בונוס רצף (רק ניצחון מדורג)
  winner.coins += coinGain;
  winner.trophyPoints += trophyGain;
  winner.highestTrophyPoints = Math.max(winner.highestTrophyPoints, winner.trophyPoints);
  winner.rankedWins += 1;
  winner.rankedWinStreak += 1;
  winner.bestRankedWinStreak = Math.max(winner.bestRankedWinStreak, winner.rankedWinStreak);

  // המפסיד: דמי הכניסה כבר נגבו בפתיחת המשחק; כאן יורדים רק גביעים,
  // אף פעם לא מתחת לאפס. הדלתא המדווחת היא הירידה בפועל אחרי הרצפה,
  // לא ההפסד הנקוב בטבלה (למשל יתרה 3 והפסד 5 => דלתא ‎-3).
  const loserTrophiesBefore = loser.trophyPoints;
  loser.trophyPoints = Math.max(0, loser.trophyPoints - scaledLoss);
  const loserTrophyDelta = loser.trophyPoints - loserTrophiesBefore;
  loser.rankedLosses += 1;
  loser.rankedWinStreak = 0;

  const leagueAfter = leagueFor(winner.highestTrophyPoints);

  return {
    settled: true,
    missing: [],
    antiFarm: { factor, countedForMissions, priorMatches },
    winner: {
      profile: winner,
      delta: { coins: coinGain, trophies: trophyGain },
      streak: winner.rankedWinStreak,
      streakBonusApplied: streakBonus > 0,
      leagueBefore,
      leagueAfter,
    },
    loser: {
      profile: loser,
      delta: { coins: 0, trophies: loserTrophyDelta },
      streak: 0,
    },
  };
}

/** נקודות אירוע: מתאפסות בתחילת כל חלון פעיל חדש, וגם נצברות לכל החיים. */
function addEventPoints(p, room, pts, now) {
  const w = eventWindow(room.id, now);
  if (p.eventCycleId !== w.cycleId) { p.eventCycleId = w.cycleId; p.eventCyclePoints = 0; }
  p.eventCyclePoints = (p.eventCyclePoints | 0) + pts;
  p.eventPoints = (p.eventPoints | 0) + pts;
}

function settleEventMatch(room, winnerProfile, loserProfile, now = Date.now()) {
  const winner = withEconomy(winnerProfile);
  const loser = withEconomy(loserProfile);
  addEventPoints(winner, room, room.winPoints, now);
  addEventPoints(loser, room, room.lossPoints, now);
  return {
    settled: true, missing: [],
    winner: { profile: winner, delta: { coins: 0, trophies: 0, eventPoints: room.winPoints }, streak: 0, streakBonusApplied: false, leagueBefore: null, leagueAfter: null },
    loser: { profile: loser, delta: { coins: 0, trophies: 0, eventPoints: room.lossPoints }, streak: 0 },
  };
}

/** סליקת תיקו: דמי הכניסה חוזרים לשני הצדדים, הגביעים לא זזים. */
function settleDraw(roomId, profileA, profileB) {
  const room = Object.hasOwn(ROOMS, roomId) ? ROOMS[roomId] : null;
  if (!room) return { settled: false, missing: ['unknown-room'] };
  const a = refundEntry(profileA, roomId).profile;
  const b = refundEntry(profileB, roomId).profile;
  if (!room.event) { a.rankedWinStreak = 0; b.rankedWinStreak = 0; }
  return {
    settled: true,
    missing: [],
    a: { profile: a, delta: { coins: room.entryCoins, trophies: 0 } },
    b: { profile: b, delta: { coins: room.entryCoins, trophies: 0 } },
  };
}

/** תצוגה ציבורית של ההגדרות — מה שהלקוח צריך כדי לצייר את כרטיסי החדרים. */
function publicConfig() {
  return {
    events: Object.values(ROOMS).filter((r) => r.event).map((r) => ({
      id: r.id, nameHe: r.nameHe, entryTickets: r.entryTickets, winPoints: r.winPoints, lossPoints: r.lossPoints,
      clockMs: r.clockMs, ...eventWindow(r.id),
    })),
    rooms: Object.values(ROOMS).filter((r) => !r.event).map((r) => ({
      id: r.id,
      nameHe: r.nameHe,
      entryCoins: r.entryCoins,
      winCoins: r.winCoins,
      winTrophies: r.winTrophies,
      unlockTrophies: r.unlockTrophies,
      available: roomAvailable(r.id),
    })),
    leagues: LEAGUES,
    welcomeCoins: WELCOME_COINS,
    dailyCoins: DAILY_COINS,
    dailyRewards: DAILY_REWARDS,
    dailyStreakLen: DAILY_STREAK_LEN,
    dailyStreakBonusGems: DAILY_STREAK_BONUS_GEMS,
    rankedEnergyCost: RANKED_ENERGY_COST,
    welcomeGems: WELCOME_GEMS,
    store: Object.entries(STORE).map(([id, i]) => ({ id, kind: i.kind, amount: i.amount, cost: i.cost })),
    energyMax: ENERGY_MAX,
    energyRegenMs: ENERGY_REGEN_MS,
    launchPerk: { energyMax: ENERGY_MAX, energyRegenMs: ENERGY_REGEN_MS, label: "הטבת השקה: ברקים נדיבים" },
    today: todayKey(),
    streakBonusPublished: false, // הבונוס והטבלה של אלופים הם עיצוב שלנו
    streakBonusTable: STREAK_BONUS_TABLE,
  };
}

module.exports = {
  ROOMS, LOSS_BRACKETS, LEAGUES, WELCOME_COINS, DAILY_COINS, DAILY_REWARDS, todayKey,
  ENERGY_MAX, ENERGY_REGEN_MS, energyState, RANKED_ENERGY_COST, WELCOME_GEMS, STORE, buyItem, dailyClaim, eventWindow, eventActive,
  roomAvailable, bracketIndex, lossFor, streakBonusFor, leagueFor, roomUnlocked,
  economyDefaults, withEconomy, grantWelcome,
  chargeEntry, refundEntry, settleMatch, settleDraw, publicConfig,
  _setStreakBonusForTest,
};
