'use strict';
/** Retention features: weekly league, daily missions, category of day,
 * first-purchase bonus, notifications, tutorial. State lives in profile
 * JSON (server-side, atomic via mutateProfile) — idempotent by keys. */
const TZ = 'Asia/Jerusalem';
const dayKey = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
function weekKey(now = new Date()) {
  const d = new Date(dayKey(now) + 'T12:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
const WEEKLY_LEAGUES = [
  { id: 'bronze', nameHe: 'ארד', min: 0 }, { id: 'silver', nameHe: 'כסף', min: 90 },
  { id: 'gold', nameHe: 'זהב', min: 250 }, { id: 'diamond', nameHe: 'יהלום', min: 600 },
  { id: 'legend', nameHe: 'אגדי', min: 1200 },
];
const weeklyLeague = (pts) => [...WEEKLY_LEAGUES].reverse().find(l => (pts | 0) >= l.min) || WEEKLY_LEAGUES[0];
const MISSIONS = [
  { id: 'play3', nameHe: 'שחקו 3 משחקים', target: 3, reward: 150 },
  { id: 'win1', nameHe: 'נצחו משחק אחד', target: 1, reward: 200 },
  { id: 'friend1', nameHe: 'שחקו משחק חבר או הזמינו חבר', target: 1, reward: 250 },
];
const CATEGORY_BONUS = 100, FIRST_PURCHASE_BONUS_COINS = 1000;
function ensure(p, now = new Date()) {
  const day = dayKey(now), week = weekKey(now);
  if (!p.missions || p.missions.day !== day) p.missions = { day, play: 0, wins: 0, friend: 0, claimed: [] };
  if (!p.weekly || p.weekly.week !== week) {
    const prev = p.weekly ? weeklyLeague(p.weekly.points) : null;
    p.weekly = { week, points: 0, prevLeague: prev?.id || null, prevLeagueName: prev?.nameHe || null };
  }
  if (!Array.isArray(p.featureKeys)) p.featureKeys = [];
  return p;
}
function categoryOfDay(categories, now = new Date()) {
  if (!categories?.length) return null;
  const day = dayKey(now); let h = 0;
  for (const c of day) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return categories[h % categories.length];
}
/** Apply one settled trophy match. key makes retries idempotent. */
function applyMatch(p, { key, won, friend = false, categoryId = null, categories = [], trophyDelta = 0, counted = true }, now = new Date()) {
  ensure(p, now);
  if (key && p.featureKeys.includes(key)) return { duplicate: true };
  if (key) p.featureKeys = [...p.featureKeys.slice(-99), key];
  // Anti-farm: משחק חוזר מול אותו יריב מעבר ל־3 ביום לא מקדם משימות.
  if (counted) { p.missions.play++; if (won) p.missions.wins++; if (friend) p.missions.friend++; }
  p.weekly.points = Math.max(0, p.weekly.points + (trophyDelta | 0));
  let categoryBonus = 0;
  const cat = categoryOfDay(categories, now);
  if (counted && won && cat && categoryId === cat.id && p.categoryBonusDay !== dayKey(now)) {
    p.categoryBonusDay = dayKey(now); categoryBonus = CATEGORY_BONUS; p.coins = (p.coins | 0) + categoryBonus;
  }
  return { duplicate: false, categoryBonus };
}
function claimMission(p, id, now = new Date()) {
  ensure(p, now);
  const m = MISSIONS.find(x => x.id === id); if (!m) return { ok: false, reason: 'unknown' };
  const progress = id === 'play3' ? p.missions.play : id === 'win1' ? p.missions.wins : p.missions.friend;
  if (progress < m.target) return { ok: false, reason: 'incomplete', progress };
  if (p.missions.claimed.includes(id)) return { ok: false, reason: 'claimed' };
  p.missions.claimed.push(id); p.coins = (p.coins | 0) + m.reward;
  return { ok: true, reward: m.reward };
}
function firstPurchaseBonus(p) {
  if (p.firstPurchaseBonus) return 0;
  p.firstPurchaseBonus = true; p.coins = (p.coins | 0) + FIRST_PURCHASE_BONUS_COINS;
  return FIRST_PURCHASE_BONUS_COINS;
}
function status(p, { categories = [], friendsOnline = [], energy = 0, energyMax = 6 } = {}, now = new Date()) {
  ensure(p, now);
  const league = weeklyLeague(p.weekly.points);
  const idx = WEEKLY_LEAGUES.findIndex(l => l.id === league.id);
  const next = WEEKLY_LEAGUES[idx + 1] || null;
  const notifications = [];
  if (energy >= energyMax) notifications.push({ type: 'energy-full', text: 'הברקים מלאים — זמן לשחק!' });
  for (const f of friendsOnline) notifications.push({ type: 'friend-online', text: `${f} מחובר עכשיו` });
  return {
    day: dayKey(now), week: weekKey(now),
    weekly: { points: p.weekly.points, league, next, toNext: next ? next.min - p.weekly.points : 0, prevLeagueName: p.weekly.prevLeagueName, promotionZone: !!next && p.weekly.points >= next.min * 0.8, demotionRisk: idx > 0 && p.weekly.points < league.min * 1.2 },
    missions: MISSIONS.map(m => ({ ...m, progress: Math.min(m.target, m.id === 'play3' ? p.missions.play : m.id === 'win1' ? p.missions.wins : p.missions.friend), claimed: p.missions.claimed.includes(m.id) })),
    categoryOfDay: categoryOfDay(categories, now), categoryBonus: CATEGORY_BONUS, categoryBonusClaimed: p.categoryBonusDay === dayKey(now),
    firstPurchaseBonusAvailable: !p.firstPurchaseBonus, firstPurchaseBonusCoins: FIRST_PURCHASE_BONUS_COINS,
    tutorialDone: !!p.tutorialDone, notifications,
  };
}
module.exports = { dayKey, weekKey, WEEKLY_LEAGUES, weeklyLeague, MISSIONS, CATEGORY_BONUS, FIRST_PURCHASE_BONUS_COINS, ensure, categoryOfDay, applyMatch, claimMission, firstPurchaseBonus, status };
