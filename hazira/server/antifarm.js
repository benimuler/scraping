'use strict';
/**
 * antifarm.js — בלימת חקלאות תגמולים (alt accounts שמפסידים בכוונה).
 * עיקרון: משחקים רגילים מול אותו יריב לא נפגעים; רק חזרתיות חריגה באותו
 * יום (שעון ישראל) מול אותו חשבון מקבלת תגמול מופחת, עד תקרה יומית.
 *  - משחקים 1–3 מול אותו יריב ביום: תגמול מלא.
 *  - משחקים 4–6: חצי תגמול (גביעים, מטבעות מעל החזר הכניסה, הפסד גביעים).
 *  - משחק 7 ומעלה: עשירית תגמול.
 *  - תקרה: לכל היותר 500 גביעים ביום מיריב אחד.
 *  - משימות יומיות ובונוס קטגוריה נספרים רק ב־3 המשחקים הראשונים מול
 *    אותו יריב ביום.
 * המצב נשמר בפרופיל (antiFarm) ומתאפס ביום חדש; הסליקה עצמה אטומית
 * דרך closeRankedEntry, אז אי אפשר לעקוף במקביליות.
 */
const crypto = require('crypto');

const FULL_MATCHES = 3;
const HALF_MATCHES = 6;
const DAILY_TROPHY_CAP_PER_OPPONENT = 500;

function factorFor(priorMatches) {
  const n = Math.max(0, priorMatches | 0);
  if (n < FULL_MATCHES) return 1;
  if (n < HALF_MATCHES) return 0.5;
  return 0.1;
}

/** רשומת היריב ביום הנתון; יום חדש מאפס את הספר. */
function opponentRecord(profile, opponentId, day) {
  if (!profile.antiFarm || profile.antiFarm.day !== day) {
    profile.antiFarm = { day, opponents: {} };
  }
  if (!profile.antiFarm.opponents || typeof profile.antiFarm.opponents !== 'object') {
    profile.antiFarm.opponents = {};
  }
  const key = String(opponentId);
  if (!profile.antiFarm.opponents[key]) {
    profile.antiFarm.opponents[key] = { matches: 0, wins: 0, trophyGain: 0 };
  }
  return profile.antiFarm.opponents[key];
}

/**
 * מחשב את מקדם התגמול למשחק הנוכחי מול היריב ומעדכן את הספר של שני
 * הצדדים. נקרא מתוך סליקת המשחק (אטומית), פעם אחת למשחק.
 * @returns {{factor:number, countedForMissions:boolean, priorMatches:number}}
 */
function applyMatchLedger(winnerProfile, loserProfile, winnerId, loserId, day) {
  const w = opponentRecord(winnerProfile, loserId, day);
  const l = opponentRecord(loserProfile, winnerId, day);
  // שני הספרים אמורים להיות מסונכרנים; לוקחים את הגבוה כדי שמחיקת
  // צד אחד לא תאפס את ההגנה.
  const prior = Math.max(w.matches | 0, l.matches | 0);
  const factor = factorFor(prior);
  w.matches = prior + 1; w.wins = (w.wins | 0) + 1;
  l.matches = prior + 1;
  return { factor, countedForMissions: prior < FULL_MATCHES, priorMatches: prior, winnerRecord: w };
}

/** מגביל רווח גביעים לתקרה היומית מול אותו יריב ורושם אותו בספר. */
function capTrophyGain(record, gain) {
  const already = Math.max(0, record.trophyGain | 0);
  const allowed = Math.max(0, Math.min(gain, DAILY_TROPHY_CAP_PER_OPPONENT - already));
  record.trophyGain = already + allowed;
  return allowed;
}

/**
 * נרמול מייל להשוואת כינויים: a.b+tag@gmail.com ו־ab@googlemail.com הם
 * אותה תיבה. משמש לחסימת הפניה עצמית דרך כתובת חלופית.
 */
function emailAliasKey(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return null;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  local = local.split('+')[0];
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/**
 * טביעת אצבע להרשמה: HMAC של IP + User-Agent. לא נשמר IP גולמי, והמפתח
 * מהסביבה (או נגזר מ־DATABASE_URL) כך שהערך לא ניתן להיפוך במילון.
 * אותו מכשיר+רשת ייתן אותו ערך; משפחה במכשירים שונים — ערך שונה.
 */
function signupFingerprint(ip, userAgent) {
  if (!ip) return null;
  const secret = process.env.SIGNUP_FINGERPRINT_SECRET
    || (process.env.RENDER_EXTERNAL_URL && process.env.DATABASE_URL
      ? `db:${process.env.DATABASE_URL}` : null);
  if (!secret) return null;
  return crypto.createHmac('sha256', secret)
    .update(`${String(ip)}|${String(userAgent || '').slice(0, 200)}`)
    .digest('hex');
}

module.exports = {
  FULL_MATCHES, HALF_MATCHES, DAILY_TROPHY_CAP_PER_OPPONENT,
  factorFor, opponentRecord, applyMatchLedger, capTrophyGain,
  emailAliasKey, signupFingerprint,
};
