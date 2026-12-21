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
const HUNDREDS = { 'מאה': 100, 'מאתיים': 200,
  // English number words (speech recognition may return them)
  'zero':0,'one':1,'two':2,'three':3,'four':4,'five':5,'six':6,'seven':7,'eight':8,'nine':9,
  'ten':10,'eleven':11,'twelve':12,'thirteen':13,'fourteen':14,'fifteen':15,'sixteen':16,
  'seventeen':17,'eighteen':18,'nineteen':19,'twenty':20,'thirty':30,'forty':40,'fifty':50,
  'sixty':60,'seventy':70,'eighty':80,'ninety':90,'hundred':100,'thousand':1000 };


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
    if (w === 'hundred' && total > 0 && total < 10) { total *= 100; any = true; i++; continue; }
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


const normDigits = (text) => String(text ?? '')
  .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  .replace(/[\uff10-\uff19]/g, (d) => String(d.charCodeAt(0) - 0xff10));

const CLOCK_FILLERS = new Set(['השעה','שעה','בשעה','עכשיו','זה','זו','the','time','is','its','it','at','oclock','o','clock','בדיוק','עגול','am','pm','בבוקר','בערב','בלילה','בצהריים','אחר','הצהריים','לפנות','בוקר']);
const stripClockFillers = (tokens) => tokens.filter((t) => !CLOCK_FILLERS.has(t) && t !== 'לפנות');
const canonClock = (hour, minute) => {
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour === 24 && minute === 0) return 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return (hour % 12) * 60 + minute;
};
// Parse a number phrase occupying tokens[from..to), allowing a leading vav/and.
function numPhrase(tokens) {
  if (!tokens.length) return null;
  const t = [...tokens];
  if (t[0] === 'and') t.shift();
  if (t.length && t[t.length-1] === 'דקות') t.pop();
  if (t.length && t[t.length-1] === 'minutes') t.pop();
  if (t.length && t[t.length-1] === 'minute') t.pop();
  if (!t.length) return null;
  // minutes spoken digit by digit: "אפס חמש" / "oh five" / "0 5"
  if (t.length === 2) {
    const a = t[0] === 'oh' || t[0] === 'o' ? 0 : parseNumber(t[0]);
    const b = parseNumber(t[1]);
    if (a !== null && b !== null && a <= 5 && b <= 9 && (/^\d$/.test(t[0]) || t[0]==='oh' || t[0]==='o' || a===0)) return a*10+b;
  }
  return parseNumber(t.join(' '));
}
function hourPhrase(tokens) {
  // Strict: an hour is one number token, a Hebrew teen (אחת עשרה),
  // or English twenty-one..twenty-three. Summing arbitrary phrases would
  // read "אחת עשרים וחמש" (1:25) as hour 21 + 5 minutes.
  if (tokens.length === 1) {
    const v = parseNumber(tokens[0]);
    return v !== null && v >= 0 && v <= 24 ? v : null;
  }
  if (tokens.length === 2 && TEN_WORDS.has(tokens[1])) {
    const u = parseNumber(tokens[0]);
    return u !== null && u >= 1 && u <= 9 ? 10 + u : null;
  }
  if (tokens.length === 2 && tokens[0] === 'twenty') {
    const u = parseNumber(tokens[1]);
    return u !== null && u >= 1 && u <= 3 ? 20 + u : null;
  }
  return null;
}
/**
 * Parse a spoken clock time (Hebrew/English words or digits) to canonical
 * minutes on a 12-hour dial (0..719), or null. Accepts 3:30, 03:30, 15:45,
 * 3 30, 330, שלוש וחצי, רבע לארבע, three thirty, quarter to four, etc.
 */
function parseClock(text) {
  if (text === null || text === undefined) return null;
  let raw = normDigits(text).trim().toLowerCase();
  if (!raw) return null;
  raw = raw.replace(/(\d)\s*[:.]\s*(\d)/g, '$1 $2').replace(/['’]/g, '');
  let tokens = stripClockFillers(normalize(raw).split(' ').filter(Boolean));
  if (!tokens.length) return null;
  // compact digits: 330 / 0330 / 1545 / 945 / 1200
  if (tokens.length === 1 && /^\d{3,4}$/.test(tokens[0])) {
    const d = tokens[0].padStart(4, '0');
    return canonClock(Number(d.slice(0,2)), Number(d.slice(2)));
  }
  const joined = tokens.join(' ');
  // "רבע ל<שעה>" / "עשרים ל<שעה>" / "<דקות> דקות ל<שעה>" — minutes before hour
  for (let i = 1; i < tokens.length; i++) {
    const m = tokens[i].match(/^ל(.+)$/);
    if (m && !/^\d+$/.test(tokens[i])) {
      const before = tokens.slice(0, i);
      const mins = before.length === 1 && (before[0] === 'רבע' || before[0] === 'quarter') ? 15
        : before.length === 1 && before[0] === 'חצי' ? 30 : numPhrase(before);
      const hour = hourPhrase([m[1], ...tokens.slice(i+1)]);
      if (mins !== null && mins > 0 && mins < 60 && hour !== null) return canonClock(hour - 1, 60 - mins);
    }
    if (tokens[i] === 'to' && i > 0) {
      const before = tokens.slice(0, i);
      const mins = before.length === 1 && before[0] === 'quarter' ? 15
        : before.length === 1 && before[0] === 'half' ? 30 : numPhrase(before);
      const hour = hourPhrase(tokens.slice(i+1));
      if (mins !== null && mins > 0 && mins < 60 && hour !== null) return canonClock(hour - 1, 60 - mins);
    }
  }
  // "half past three" / "quarter past three" / "<minutes> past <hour>"
  const pastAt = tokens.indexOf('past');
  if (pastAt > 0) {
    const before = tokens.slice(0, pastAt);
    const mins = before.length === 1 && before[0] === 'quarter' ? 15
      : before.length === 1 && before[0] === 'half' ? 30 : numPhrase(before);
    const hour = hourPhrase(tokens.slice(pastAt+1));
    if (mins !== null && hour !== null) return canonClock(hour, mins);
    return null;
  }
  // "<hour> וחצי / ורבע / and a half / and a quarter"
  const halfAt = tokens.findIndex((t) => t === 'וחצי' || t === 'חצי' || t === 'half');
  if (halfAt > 0) {
    const hour = hourPhrase(tokens.slice(0, halfAt).filter((t) => t !== 'and' && t !== 'a'));
    if (hour !== null && tokens.slice(halfAt+1).every((t) => t === 'a')) return canonClock(hour, 30);
  }
  const quarterAt = tokens.findIndex((t) => t === 'ורבע' || t === 'רבע' || t === 'quarter');
  if (quarterAt > 0) {
    const hour = hourPhrase(tokens.slice(0, quarterAt).filter((t) => t !== 'and' && t !== 'a'));
    if (hour !== null && tokens.slice(quarterAt+1).every((t) => t === 'a')) return canonClock(hour, 15);
  }
  // A bare teen hour ("שתים עשרה" = 12:00) must not split into 2:10.
  if (tokens.length === 2 && hourPhrase(tokens) !== null) return canonClock(hourPhrase(tokens), 0);
  // "<hour> <minutes>" — try every split; longest hour phrase first so
  // "אחת עשרה שלושים" is 11:30, not 1:??.
  for (let split = tokens.length - 1; split >= 1; split--) {
    const hour = hourPhrase(tokens.slice(0, split));
    if (hour === null) continue;
    let rest = tokens.slice(split);
    if (rest[0] === 'and') rest = rest.slice(1);
    const mins = numPhrase(rest);
    if (mins !== null && mins >= 0 && mins <= 59) return canonClock(hour, mins);
  }
  // hour only
  const hour = hourPhrase(tokens);
  if (hour !== null) return canonClock(hour, 0);
  return null;
}

module.exports = { parseNumber, parseClock };

