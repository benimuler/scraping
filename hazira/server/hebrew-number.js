'use strict';

/**
 * hebrew-number.js — הבנת מספרים בעברית מדוברת, בשני המינים.
 *
 * מי שסופר חפצים אומר "שלוש", מי שסופר אנשים "שלושה"; זיהוי הדיבור מחזיר
 * את שתי הצורות וגם ספרות. כאן ממירים תמלול למספר שלם (או null) כדי
 * שפריט שהתשובה שלו מספר יתקבל בכל צורה נכונה.
 */

const { normalize } = require('./judge');

const UNITS = {
  'אחד': 1, 'אחת': 1,
  'שניים': 2, 'שתיים': 2, 'שנים': 2, 'שתים': 2, 'שני': 2, 'שתי': 2,
  'שלושה': 3, 'שלוש': 3, 'ארבעה': 4, 'ארבע': 4, 'חמישה': 5, 'חמש': 5,
  'שישה': 6, 'שש': 6, 'שבעה': 7, 'שבע': 7, 'שמונה': 8, 'תשעה': 9, 'תשע': 9,
  'עשרה': 10, 'עשר': 10, 'אפס': 0,
};
const TENS = {
  'עשרים': 20, 'שלושים': 30, 'ארבעים': 40, 'חמישים': 50,
  'שישים': 60, 'שבעים': 70, 'שמונים': 80, 'תשעים': 90,
};
const HUNDREDS = { 'מאה': 100, 'מאתיים': 200 };

// המפתחות עוברים אותו נרמול כמו התמלול (אותיות סופיות וכו')
const norm = (map) => Object.fromEntries(Object.entries(map).map(([k, v]) => [normalize(k), v]));
const U = norm(UNITS); const T = norm(TENS); const H = norm(HUNDREDS);
const MEOT = normalize('מאות'); const ELEF = normalize('אלף'); const ALAFIM = normalize('אלפיים');
const TEN_WORDS = new Set([normalize('עשר'), normalize('עשרה')]);

function stripAnd(word) {
  // "ושלוש" → "שלוש" (רק כשהמילה לא קיימת כמות שהיא)
  return word.length > 2 && word.startsWith('ו') ? word.slice(1) : word;
}

/** ממיר טקסט למספר שלם לא־שלילי עד 9999, או null אם זה לא מספר שלם ונקי. */
function parseNumber(text) {
  const tokens = normalize(text).split(' ').filter(Boolean).map((w) => (w in U || w in T || w in H ? w : stripAnd(w)));
  if (!tokens.length) return null;
  if (tokens.length === 1 && /^\d{1,4}$/.test(tokens[0])) return Number(tokens[0]);
  let total = 0; let i = 0; let any = false;
  const take = (v) => { total += v; any = true; };
  while (i < tokens.length) {
    const w = tokens[i]; const next = tokens[i + 1];
    if (w === ALAFIM) { take(2000); i++; continue; }
    if (w === ELEF) { total += 1000; any = true; i++; continue; }
    if (w in U && next === ELEF) { take(U[w] * 1000); i += 2; continue; }
    if (w in U && next === MEOT) { take(U[w] * 100); i += 2; continue; }
    if (w in H) { take(H[w]); i++; continue; }
    if (w in T) { take(T[w]); i++; continue; }
    if (w in U) {
      // "אחד עשר", "שתים עשרה" → 11..19
      if (TEN_WORDS.has(next) && U[w] >= 1 && U[w] <= 9) { take(10 + U[w]); i += 2; continue; }
      take(U[w]); i++; continue;
    }
    return null;
  }
  return any ? total : null;
}

module.exports = { parseNumber };
