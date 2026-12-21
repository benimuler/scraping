'use strict';

/**
 * judge.js — מנוע ההאזנה והניתוח.
 *
 * הטלפון שולח תמלול חי (interim + final) מה-Web Speech API. המודול הזה מנרמל
 * עברית, משווה מול התשובות הקבילות של הפריט הנוכחי, ומחזיר הכרעה:
 * "correct" / "near" (כמעט — לפידבק חי) / "none".
 *
 * העברית מכניסה כמה מכשולים שחייבים טיפול לפני השוואה:
 *  - ניקוד וטעמים שמנוע הדיבור לפעמים מחזיר
 *  - אותיות סופיות (ך ם ן ף ץ)
 *  - כתיב מלא/חסר ("דגל" מול "דיגל", "וו" מול "ו")
 *  - אותיות שימוש בתחילת מילה (ו/ה/ב/ל/כ/מ/ש) — "הכלב" מול "כלב"
 *  - שגיאות זיהוי דיבור שמחליפות עיצורים דומים (ת/ט, כ/ק, א/ע/ה, ס/ש, ב/ו)
 */

const NIQQUD = /[֑-ׇ]/g;
const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
const PUNCT = /[־.,!?;:()\[\]{}\-–—_/\\|*+=~^<>@#$%&]/g;
const GERESH = /['"`׳״’‘“”]/g;

// אותיות שנשמעות כמעט זהה למנוע זיהוי דיבור. כל קבוצה מתכווצת לתו נציג אחד
// רק בהשוואה ה"רכה", אחרי שההשוואה המדויקת נכשלה.
const HOMOPHONES = [
  ['א', 'ע', 'ה'],
  ['ת', 'ט'],
  ['כ', 'ק'],
  ['ס', 'ש'],
  ['ב', 'ו'],
  ['י', 'י'],
];
const HOMOPHONE_MAP = (() => {
  const map = new Map();
  for (const group of HOMOPHONES) for (const ch of group) map.set(ch, group[0]);
  return map;
})();

// אותיות שימוש שאפשר לקלף מתחילת מילה (כולל צירופים כמו "וה", "שה", "כש")
const PREFIXES = ['וה', 'שה', 'כש', 'מה', 'לה', 'בה', 'ו', 'ה', 'ב', 'ל', 'כ', 'מ', 'ש'];

// מילות מילוי שמנוע הדיבור קולט ואין להן ערך תוכני
const FILLERS = new Set([
  'אה', 'אהh', 'אמ', 'המ', 'הא', 'נו', 'רגע', 'זה', 'זהו', 'הנה', 'אז', 'כאילו',
  'אני', 'חושב', 'חושבת', 'יודע', 'יודעת', 'נראה', 'לי', 'שזה', 'זאת', 'את',
  'של', 'עם', 'יש', 'כן', 'לא', 'אולי', 'בטח', 'באמת', 'וואי', 'איזה', 'מה', 'נכון', 'בדיוק', 'אוקיי', 'טוב',
]);

/** נרמול בסיסי: הורדת ניקוד, אותיות סופיות, פיסוק, רווחים כפולים. */
function normalize(text) {
  if (!text) return '';
  let s = String(text).normalize('NFKC').replace(NIQQUD, '');
  s = s.replace(/[ךםןףץ]/g, (ch) => FINALS[ch]);
  s = s.replace(GERESH, ''); // ג׳ירפה/צ׳יפס/דנ״א הן מילה אחת, לא שתי מילים
  s = s.replace(PUNCT, ' ');
  s = s.replace(/[‎‏‪-‮]/g, ''); // סימני כיווניות
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** נרמול "רך" נוסף — לשימוש רק כשההשוואה המדויקת נכשלה. */
function soften(word) {
  let s = word
    .replace(/וו/g, 'ו')
    .replace(/יי/g, 'י')
    .replace(/ג'/g, 'ג');
  s = s.replace(/[֐-׿]/g, (ch) => HOMOPHONE_MAP.get(ch) || ch);
  return s;
}

// שארית קצרה מזו הופכת את הקילוף למסוכן: "מתח" ו"שטח" שתיהן מתחילות באות
// שימוש, ובלי המינימום הזה שתיהן מתכווצות ל"תח" ונחשבות לאותה תשובה.
const MIN_STEM = 3;

/** מסיר אות שימוש מתחילת מילה, כל עוד נשאר גזע ארוך מספיק כדי להיות מילה. */
function stripPrefix(word) {
  for (const p of PREFIXES) {
    if (word.length - p.length >= MIN_STEM && word.startsWith(p)) return word.slice(p.length);
  }
  return word;
}

function tokenize(text, { dropFillers = false } = {}) {
  const tokens = normalize(text).split(' ').filter(Boolean);
  return dropFillers ? tokens.filter((t) => !FILLERS.has(t)) : tokens;
}

/** מרחק לוינשטיין עם גג — מפסיק מוקדם כשברור שהמרחק גדול מדי. */
function levenshtein(a, b, cap = Infinity) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > cap) return cap + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

/** דמיון 0..1 בין שתי מחרוזות. */
function similarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const max = Math.max(a.length, b.length);
  const cap = Math.ceil(max * 0.5);
  const d = levenshtein(a, b, cap);
  if (d > cap) return 0;
  return 1 - d / max;
}


// צורות חריגות של רבים/זוגי שאי אפשר לגזור בסיומת בלבד. המפתח אחרי נרמול
// (אותיות סופיות כבר הוחלפו), והערך הוא צורת היחיד הקנונית להשוואה.
const IRREGULAR = {
  'נשימ': 'אישה', 'אנשימ': 'איש', 'בתימ': 'בית', 'עצימ': 'עצ',
  'ימימ': 'יומ', 'שנימ': 'שנה', 'אחימ': 'אח', 'אחיות': 'אחות',
  'בנימ': 'בן', 'בנות': 'בת', 'אמהות': 'אמא', 'אבות': 'אבא',
  'ראשימ': 'ראש', 'רגליימ': 'רגל', 'עיניימ': 'עינ', 'אוזניימ': 'אוזנ',
  'שיניימ': 'שינ', 'ידיימ': 'יד', 'פנימ': 'פנימ', 'מימ': 'מימ',
  'חיימ': 'חיימ', 'שמיימ': 'שמיימ', 'ירושלימ': 'ירושלימ',
};

/**
 * צורה מורפולוגית קנונית: רבים/זוגי/סמיכות מתכווצים ליחיד, כדי ש"כלבים",
 * "בננות", "מכוניות", "עיניים" ו"תפוחי אדמה" ייפגשו עם התשובה ביחיד.
 * שמרני במכוון: לא מקלף ה' נקבה כללית (בננה≠בנן, ילדה≠ילד), ומילים כמו
 * מים/פנים/ירושלים מוגנות בחריגים. התנגשויות בתוך קטגוריה (כפפה מול
 * כפפות כפריטים נפרדים) נחסמות ב-prepareCategory.
 */
function morphWord(word) {
  if (!word || /[a-z0-9]/.test(word) || NUMBER_WORDS?.has(word)) return word;
  if (IRREGULAR[word]) return IRREGULAR[word];
  let w = word;
  if (w.endsWith('יות') && w.length >= 5) w = `${w.slice(0, -3)}ית`; // מכוניות→מכונית
  else if (w.endsWith('ות') && w.length >= 5) w = `${w.slice(0, -2)}ה`; // בננות→בננה, ילדות→ילדה
  else if (w.endsWith('יימ') && w.length >= 4) w = w.slice(0, -3); // עיניים→עין
  else if (w.endsWith('ימ') && w.length >= 4) w = w.slice(0, -2); // כלבים→כלב, עצים→עצ
  else if (w.endsWith('י') && w.length >= 4) w = w.slice(0, -1); // תפוחי→תפוח (סמיכות)
  return IRREGULAR[w] || w;
}

const NUMBER_WORDS = new Set(['עשרימ', 'שלושימ', 'ארבעימ', 'חמישימ', 'שישימ', 'שבעימ', 'שמונימ', 'תשעימ', 'מאתיימ', 'אלפיימ', 'עשרות', 'מאות', 'אלפימ']);
function morphVariants(word) {
  const bare = word.startsWith('וה') ? word.slice(2) : word.startsWith('ה') ? word.slice(1) : word;
  const out = new Set([morphWord(word), morphWord(bare)]);
  if (word.endsWith('יות') && word.length >= 5) out.add(`${word.slice(0, -3)}ייה`); // עגבניות→עגבנייה
  if (word.endsWith('ות') && word.length >= 5) out.add(`${word.slice(0, -2)}ת`);
  return [...out];
}
const morphForm = (tokens) => tokens.map((t) => morphWord(t)).join(' ');
function morphForms(tokens) {
  let forms = [''];
  for (const token of tokens) {
    const next = [];
    for (const base of forms) for (const v of morphVariants(token)) next.push(base ? `${base} ${v}` : v);
    forms = [...new Set(next)].slice(0, 32);
  }
  return forms;
}

/** תעתיק לטיני→עברי גס למנוע דיבור שמחזיר אנגלית למילים שאולות/שמות. */
function transliterate(word) {
  if (!/^[a-z]+$/.test(word)) return word;
  let w = word.replace(/(.)\1+/g, '$1');
  const digraphs = { sh: 'ש', ch: 'צ', ts: 'צ', tz: 'צ', kh: 'ח', ph: 'פ', th: 'ת', ck: 'ק', qu: 'קו' };
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const two = w.slice(i, i + 2);
    if (digraphs[two]) { out += digraphs[two]; i++; continue; }
    const ch = w[i];
    const last = i === w.length - 1;
    if ('aeiou'.includes(ch)) {
      if (i === 0 && (ch === 'a' || ch === 'e')) out += 'א';
      else if (i === 0 && (ch === 'o' || ch === 'u')) out += 'או';
      else if (last && ch === 'a') out += 'ה';
      else if (last && ch === 'e') out += 'ה';
      else if (ch === 'i') out += 'י';
      else if (ch === 'o' || ch === 'u') out += 'ו';
      // a/e פנימיות לרוב אינן נכתבות בעברית: banana→בננה, giraffe→גירפה
      continue;
    }
    out += { b: 'ב', c: 'ק', d: 'ד', f: 'פ', g: 'ג', h: 'ה', j: 'ג', k: 'ק', l: 'ל', m: 'מ', n: 'נ', p: 'פ', q: 'ק', r: 'ר', s: 'ס', t: 'ט', v: 'ב', w: 'ו', x: 'קס', y: 'י', z: 'ז' }[ch] || ch;
  }
  return out;
}

const translitForm = (tokens) => tokens.map(transliterate).join(' ');

// שמות חלופיים נפוצים שהתוכן לא תמיד נושא ככינוי. רק שקילויות בטוחות
// בהקשר משחק תמונות; אנגליה לא נכנסת לממלכה המאוחדת כי זו לא אותה ישות.
const SYNONYMS = {
  'ארצות הברית': ['אמריקה', 'ארהב', 'usa', 'america', 'united states'],
  'צרפת': ['france'], 'ספרד': ['spain'], 'גרמניה': ['germany'],
  'איטליה': ['italy'], 'רוסיה': ['russia'], 'סין': ['china'],
  'יפן': ['japan'], 'הודו': ['india'], 'מצרים': ['egypt'],
  'ישראל': ['israel'], 'ירושלים': ['jerusalem'],
  'פיל': ['elephant'], 'כלב': ['dog'], 'חתול': ['cat'],
  'אריה': ['lion'], 'נמר': ['tiger'], 'סוס': ['horse'],
  'פרה': ['cow'], 'כבש': ['sheep'], 'עז': ['goat'],
  'תרנגולת': ['chicken'], 'ברווז': ['duck'], 'דג': ['fish'],
  'ציפור': ['bird'], 'תפוח': ['apple'], 'תפוז': ['orange'],
  'לימון': ['lemon'], 'ענבים': ['grapes'], 'תות': ['strawberry'],
  'מכונית': ['car'], 'אוטובוס': ['bus'], 'רכבת': ['train'],
  'מטוס': ['plane', 'airplane'], 'אופניים': ['bicycle', 'bike'],
  'טלפון': ['phone'], 'מחשב': ['computer'], 'טלוויזיה': ['television', 'tv'],
  'טניס': ['tennis'], 'כדורגל': ['כדור רגל', 'football', 'soccer'], 'כדורסל': ['כדור סל', 'basketball'], 'בננה': ['banana'], 'פיצה': ['pizza'],
  'גירפה': ['giraffe'], 'ג׳ירפה': ['giraffe'],
};

// צירופים שבהם מילת הראש לבדה היא תשובה אחרת לגמרי. בלי זה חלון הזנב
// היה מקבל "כלב ים" כ"כלב" גם כשכלב ים אינו פריט באותה קטגוריה.
const COMPOUND_RIVALS = [
  'כלב ים', 'סוס ים', 'אריה ים', 'פיל ים', 'דג זהב', 'בית ספר',
  'בית חולים', 'בית כנסת', 'גן ילדים', 'גן חיות', 'תחנת רכבת',
  'כדור רגל', 'טניס שולחן', 'תפוח אדמה',
];

// שם עצם + תואר: אמירת שם העצם לבדו היא תשובה חלקית סבירה
const PARTIAL_MODIFIERS = new Set(['נייד', 'חכם', 'אלחוטי', 'סלולרי', 'גדול', 'קטן', 'חדש']);

/**
 * מכין תשובה קבילה לכמה צורות השוואה: מדויקת, בלי אותיות שימוש, ורכה.
 */
function forms(tokens, { morph = true } = {}) {
  // "הכלב" ו-"כלב" חייבים להיפגש, אבל אסור לקלף את ה-כ' של "כלב" עצמו —
  // ולכן כל צד מחזיק גם את הצורה המלאה וגם את המקולפת, ומחפשים חיתוך.
  const exact = tokens.join(' ');
  const bare = tokens.map(stripPrefix).join(' ');
  const plain = new Set([exact, bare].filter(Boolean));
  if (morph) for (const f of morphForms(tokens)) plain.add(f);
  // מילה מחוברת מול מופרדת: כדור רגל = כדורגל, בית ספר = ביתספר
  for (const f of [...plain]) if (f.includes(' ')) plain.add(f.replace(/ /g, ''));
  // תמלול אנגלי של מילה שאולה/שם: pizza/banana/tel aviv
  if (tokens.some((t) => /^[a-z]+$/.test(t))) {
    const tr = translitForm(tokens);
    plain.add(tr);
    if (morph) for (const f of morphForms(tr.split(' '))) plain.add(f);
    if (tr.includes(' ')) plain.add(tr.replace(/ /g, ''));
  }
  plain.delete('');
  const soft = new Set([...plain].map((f) => f.split(' ').map(soften).join(' ')));
  return { exact, bare, plain, soft };
}

// חלוקת האותיות לתאים: עשרים ושבע אותיות עבריות, רווח, ספרה, וכל השאר יחד.
// איחוד ה"שאר" לתא אחד רק מקטין את החוסר שנמדד, ולכן אינו יכול לגרום לדילוג
// על התאמה אמיתית — וזה הכיוון היחיד שאסור לטעות בו כאן.
const CHAR_SLOTS = 30;

function charSlot(ch) {
  const code = ch.codePointAt(0);
  if (code >= 0x05d0 && code <= 0x05ea) return code - 0x05d0;
  if (ch === ' ') return 27;
  if (code >= 48 && code <= 57) return 28;
  return 29;
}

/** מניית אותיות אחרי מיפוי הומופונים, בלי צמצום דיגרפים — תמיד קבוצה מכילה. */
function charProfile(text) {
  const counts = new Int16Array(CHAR_SLOTS);
  let mask = 0;
  for (const ch of text) {
    const slot = charSlot(HOMOPHONE_MAP.get(ch) || ch);
    counts[slot] += 1;
    mask |= 1 << slot;
  }
  return { counts, mask };
}

function prepareAnswer(raw, { morph = true, partial = true } = {}) {
  const tokens = tokenize(raw);
  const f = forms(tokens, { morph });
  if (partial && tokens.length > 1 && PARTIAL_MODIFIERS.has(tokens[tokens.length - 1])) {
    const head = tokens.slice(0, -1).join(' ');
    f.plain.add(head); f.soft.add(head.split(' ').map(soften).join(' '));
  }
  // מניית האותיות של כל צורה שמשווים מולה — בשירות המסנן הזול שלמטה
  const needs = [...f.plain, ...f.soft].map(charProfile);
  return { raw: String(raw), ...f, words: tokens.length, needs };
}

/** הערך המספרי של התשובה (ספרות בכינוי, או מילות מספר), או null. */
/** Canonical clock time of an item answer, or null if not a clock item. */
function itemClock(item) {
  const { parseClock } = require('./hebrew-number');
  const explicit = item.clock === true || /\/media\/clock\//.test(String(item.image || ''));
  const value = parseClock(item.answer);
  if (value === null) return null;
  if (explicit) return value;
  // Non-clock categories: only a phrase that unambiguously says a time
  // (חצי/רבע/דקות or hour+minutes) counts, so a plain count answer
  // like "שלוש" is never judged as 3:00.
  const tokens = normalize(item.answer).split(' ').filter(Boolean);
  // Whole tokens only: "ארבעים" contains רבע as a substring but is a
  // plain number, and "שש עשרה" (16) must not become 6:10.
  return tokens.some((t) => ['וחצי', 'ורבע', 'חצי', 'רבע', 'דקות'].includes(t) || /^ל(אחת|שתיים|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר)$/.test(t)) ? value : null;
}

function itemNumber(item) {
  const digits = (item.aliases || []).find((a) => /^\d{1,4}$/.test(String(a).trim()));
  if (digits !== undefined) return Number(String(digits).trim());
  return null; // בלי כינוי ספרתי הפריט אינו מספרי (למשל שעון: "תשע שלושים וחמש")
}

/** מכין פריט תוכן פעם אחת, כדי לא לנרמל מחדש בכל צ'אנק של דיבור. */
function prepareItem(item) {
  const synonyms = SYNONYMS[normalize(item.answer)] || SYNONYMS[item.answer] || [];
  const all = [...new Set([item.answer, ...(item.aliases || []), ...synonyms].filter(Boolean))];
  // כינוי של אות אחת (א לאלף) מסוכן בקול: "הא" מתקלף ל"א". רק בהקלדה.
  const single = all.filter((a) => normalize(a).length === 1 && normalize(a) !== normalize(item.answer));
  const accepted = all.filter((a) => !single.includes(a));
  item = { ...item, typedAliases: [...new Set([...(item.typedAliases || []), ...single])] };
  return {
    ...item,
    _number: itemNumber(item),
    _clock: itemClock(item),
    _accepted: accepted.map((a) => prepareAnswer(a, { morph: !item.noMorph && itemNumber(item) === null && itemClock(item) === null, partial: !item.noPartial })),
    _maxWords: Math.max(1, ...accepted.map((a) => tokenize(a).length)),
    _rivals: (item.rivals || []).map((r) => prepareAnswer(r)),
  };
}


/**
 * מכין קטגוריה שלמה: יריבים מוכלים + חסימת מורפולוגיה כשיחיד ורבים הם
 * פריטים שונים באותה קטגוריה (כפפה מול כפפות, עין מול עיניים).
 */
function prepareCategory(items) {
  const rivals = findAllRivals(items.map((i) => i.answer));
  const byMorph = new Map();
  for (const item of items) {
    const key = morphForm(tokenize(item.answer));
    if (!byMorph.has(key)) byMorph.set(key, new Set());
    byMorph.get(key).add(normalize(item.answer));
  }
  const flagged = new Set();
  const build = () => items.map((item, i) => prepareItem({
    ...item,
    rivals: rivals.get(item.answer),
    noMorph: item.noMorph || flagged.has(i)
      || byMorph.get(morphForm(tokenize(item.answer))).size > 1,
    noPartial: item.noPartial || flagged.has(i),
  }));
  let prepared = build();
  // שומר התנגשויות: אם תשובת פריט אחד מתקבלת לפריט אחר באותה קטגוריה
  // בגלל מורפולוגיה/חלקי/כינוי, מכבים את ההרחבות לשני הפריטים ובונים מחדש.
  // קטגוריות ענק מספריות מדולגות — שם ההכרעה המספרית ממילא קודמת.
  if (items.length <= 250) {
    const profiles = items.map((i) => transcriptProfile(i.answer));
    // רק זוגות שחולקים טוקן מורפולוגי/מדויק יכולים להתנגש מההרחבות
    const byToken = new Map();
    items.forEach((item, i) => {
      const tokens = new Set();
      for (const a of [item.answer, ...(item.aliases || [])]) {
        for (const t of tokenize(a)) { tokens.add(t); tokens.add(morphWord(t)); tokens.add(morphWord(stripPrefix(t))); }
      }
      for (const t of tokens) {
        if (!byToken.has(t)) byToken.set(t, []);
        byToken.get(t).push(i);
      }
    });
    const pairs = new Set();
    for (const list of byToken.values()) {
      for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
        pairs.add(`${list[x]}:${list[y]}`);
      }
    }
    for (const pair of pairs) {
      const [i, j] = pair.split(':').map(Number);
      {
        if (items[i].answer === items[j].answer) continue;
        const hit = (couldMatchProfile(profiles[i], prepared[j])
            && judge(items[i].answer, prepared[j]).verdict === 'correct')
          || (couldMatchProfile(profiles[j], prepared[i])
            && judge(items[j].answer, prepared[i]).verdict === 'correct');
        if (hit) { flagged.add(i); flagged.add(j); }
      }
    }
    if (flagged.size) prepared = build();
  }
  return prepared;
}

/**
 * תשובות של פריטים אחרים באותה קטגוריה שמכילות את התשובה הזו. "סודאן"
 * ו"דרום סודאן" הן שתי מדינות שונות, ובלי ההבחנה הזו מי שרואה את סודאן
 * ואומר "דרום סודאן" היה זוכה בנקודה — כי התשובה הקצרה משובצת בארוכה.
 */
const containsWord = (haystack, needle) =>
  haystack === needle || haystack.startsWith(`${needle} `)
  || haystack.endsWith(` ${needle}`) || haystack.includes(` ${needle} `);

// ההשוואה חייבת להיות על אותן צורות שההכרעה עובדת עליהן. "עשרים ואחת"
// מכילה את "אחת" רק אחרי שה-ו' יורדת, ו"שתים עשרה" מכילה את "שתיים" רק
// אחרי שכתיב מלא/חסר מתאחד — שתי השכבות נדרשות.
//
// ו' החיבור מקבלת צורה בפני עצמה, שבה היא יורדת ושאר אותיות השימוש נשארות.
// בלעדיה "מאה ושלושים ואחת" לא נמצאת כמכילה את "שלושים ואחת": בצורה
// המדויקת ה-ו' דבוקה למילה וחוסמת התאמת מילה שלמה, ובצורה המקולפת המילה
// "שלושים" מאבדת את ה-ש' שלה רק כשהיא ראשונה בביטוי — ולכן שני הצדדים
// מתקלפים אחרת. זו בדיוק המחרוזת שמבדילה בין מאה שלושים ואחת ובין שלושים
// ואחת, וזה בדיוק המקום שבו אסור לפספס יריבה.
const dropVav = (word) => (word.length > 3 && word.startsWith('ו') ? word.slice(1) : word);

const comparableForms = (value) => {
  const tokens = tokenize(value);
  const f = forms(tokens);
  const vavless = forms(tokens.map(dropVav));
  return [...f.plain, ...f.soft, ...vavless.plain, ...vavless.soft];
};

/**
 * מחשב יריבים לכל התשובות בקטגוריה בבת אחת.
 *
 * ההשוואה הישירה היא כל תשובה מול כל השאר, וזה נסבל בקטגוריה של חמישים
 * מדינות אבל לא באלף ומאתיים תרגילי חשבון — שם זה היה שניות שלמות בכל עליית
 * שרת. במקום זה נבנה אינדקס: כל רצף מילים רצוף בתוך כל תשובה מצביע על
 * התשובה שמכילה אותו, ואז מציאת היריבים של תשובה היא חיפוש של הצורות שלה
 * באינדקס. יריבה היא בדיוק תשובה שמכילה את הצורה כרצף מילים שלם, וזה מה
 * שהאינדקס שומר — ולכן התוצאה זהה, רק מהירה.
 */
function findAllRivals(allAnswers) {
  const unique = [...new Set(allAnswers)];
  const prepared = unique.map((answer) => ({ answer, forms: comparableForms(answer) }));

  const index = new Map();
  for (const { answer, forms } of prepared) {
    const pieces = new Set();
    for (const form of forms) {
      const words = form.split(' ');
      for (let from = 0; from < words.length; from += 1) {
        for (let to = from + 1; to <= words.length; to += 1) {
          const piece = words.slice(from, to).join(' ');
          // רק תת-רצף ממש: תשובה אינה יריבה של עצמה
          if (piece.length < form.length) pieces.add(piece);
        }
      }
    }
    for (const piece of pieces) {
      if (!index.has(piece)) index.set(piece, new Set());
      index.get(piece).add(answer);
    }
  }

  const result = new Map();
  for (const { answer, forms } of prepared) {
    const rivals = new Set();
    for (const form of forms) {
      for (const other of index.get(form) || []) if (other !== answer) rivals.add(other);
    }
    result.set(answer, [...rivals]);
  }
  return result;
}

/** נוחות לשימוש נקודתי; לקטגוריה שלמה עדיף findAllRivals. */
function findRivals(answer, allAnswers) {
  return findAllRivals(allAnswers).get(answer) || [];
}

/**
 * מחלץ חלונות רצופים של מילים מזנב התמלול. הדיבור זורם, ולכן התשובה הנכונה
 * עשויה להיות משובצת בתוך מלמול ("אהh רגע זה... צרפת נכון?").
 */
function tailWindows(transcript, maxWords) {
  const tokens = tokenize(transcript, { dropFillers: false });
  const clean = tokens.filter((t) => !FILLERS.has(t));
  const windows = new Set();
  for (const source of [tokens, clean]) {
    const start = Math.max(0, source.length - (maxWords + 4));
    for (let i = start; i < source.length; i++) {
      for (let n = 1; n <= maxWords && i + n <= source.length; n++) {
        windows.add(source.slice(i, i + n).join(' '));
      }
    }
  }
  return [...windows].filter(Boolean);
}

// שכבת ההשוואה ה"רכה" כבר בולעת את שגיאות הזיהוי הפונטיות במדויק, ולכן שכבת
// דמיון-המחרוזות יכולה להיות מחמירה. סף נמוך מדי היה מקבל "אוסטריה" כתשובה
// ל"אוסטרליה" — הבדל של אות אחת שמשנה את התשובה לגמרי.
function intersects(a, b) {
  for (const value of a) if (value && b.has(value)) return true;
  return false;
}

const CORRECT_THRESHOLD = 0.9;
const NEAR_THRESHOLD = 0.62;

/**
 * הסף הוא יחסי, ולכן לבד הוא מתיר לתשובות ארוכות יותר טעויות — וזה בדיוק
 * הפוך ממה שצריך. "מאתיים ועשרים ושתיים" ו"מאתיים ותשעים ושתיים" הם שני
 * מספרים שונים לגמרי שנבדלים בשתי אותיות מתוך עשרים, כלומר 0.9 עגול, והיו
 * מתקבלים זה במקום זה. שגיאת זיהוי דיבור אמיתית היא כמעט תמיד אות אחת, ולכן
 * רשת הביטחון מוגבלת גם במרחק המוחלט ולא רק ביחסי.
 */
const MAX_CORRECT_EDITS = 1;

/**
 * תנאי הכרחי וזול לכך שתמלול יכול בכלל להתקבל כתשובה לפריט.
 *
 * למה זה קיים: בדיקת ההתנגשויות בזמן הבנייה משווה כל תשובה בקטגוריה מול כל
 * השאר, ובקטגוריה של אלף ומאתיים תרגילי חשבון זה שבע מאות אלף הכרעות מלאות —
 * דקה שלמה על קטגוריה אחת. כאן ההשוואה היא מניית אותיות בלבד.
 *
 * למה זה נכון: שלושת מסלולי הקבלה משווים חלון רצוף של מילים מהתמלול מול
 * התשובה. חלון הוא תת-קבוצה של מילות התמלול, קילוף אותיות שימוש רק מוריד
 * אותיות, וההמרה הרכה ממפה כל אות לנציג קבוע או מוחקת אותה. לכן אוסף האותיות
 * של כל צורה בצד התמלול מוכל באוסף הממופה של התמלול כולו. אם התשובה דורשת
 * יותר מאות אחת שאינה שם, אין התאמה מדויקת ואין גם דמיון במרחק עריכה אחד.
 */
/**
 * כמה אותיות חסרות בתמלול כדי שהתשובה תוכל להתקבל.
 *
 * הבדיקה הראשונה היא על מסכת הביטים — אות שאין בתמלול בכלל דורשת עריכה, ושתי
 * אותיות כאלה מספיקות כדי לפסול. זו פעולה אחת, והיא זו שמסלקת את רוב הזוגות
 * לפני שנוגעים בכלל במניית האותיות.
 */
const deficit = (need, have) => {
  let absent = need.mask & ~have.mask;
  let kinds = 0;
  while (absent) {
    absent &= absent - 1;
    if (++kinds > MAX_CORRECT_EDITS) return kinds;
  }
  let missing = 0;
  for (let slot = 0; slot < CHAR_SLOTS; slot += 1) {
    missing += Math.max(0, need.counts[slot] - have.counts[slot]);
    if (missing > MAX_CORRECT_EDITS) return missing;
  }
  return missing;
};

/** האותיות שיש בתמלול. מחושב פעם אחת כשאותו תמלול נבדק מול פריטים רבים. */
const transcriptProfile = (transcript) => charProfile(translitForm(tokenize(transcript)));

function couldMatchProfile(profile, preparedItem) {
  const item = preparedItem._accepted ? preparedItem : prepareItem(preparedItem);
  return item._accepted.some((answer) =>
    answer.needs.some((need) => deficit(need, profile) <= MAX_CORRECT_EDITS));
}

const couldMatch = (transcript, preparedItem) =>
  couldMatchProfile(transcriptProfile(transcript), preparedItem);

/**
 * מכריע אם התמלול החי מכיל תשובה נכונה לפריט.
 * @returns {{verdict:'correct'|'near'|'none', score:number, matched:string|null, heard:string|null}}
 */
function judge(transcript, preparedItem, { typed = false } = {}) {
  const item = preparedItem._accepted ? preparedItem : prepareItem(preparedItem);
  // תשובה מוקלדת אינה עוברת זיהוי דיבור, ולכן אין בה בלבול הומופונים. אות
  // בודדת (ב, ו, ה...) שאי אפשר לקבל בקול בלי להתנגש בפריט אחר מתקבלת כאן
  // בהתאמה מדויקת בלבד, על המילה האחרונה שהוקלדה.
  if (typed) {
    const last = tokenize(transcript).pop();
    if (last && item.typedAliases?.some((a) => normalize(a) === last)) {
      return { verdict: 'correct', score: 1, matched: item.answer, heard: last };
    }
    // אות בודדת מוקלדת היא מדויקת או כלום: בלי הומופונים ובלי מרחק עריכה
    // "ניז׳ר" או "דנ״א" מתפצלות בנרמול לאות בודדת בסוף: הכלל הזה מופעל רק
    // כשהמילה האחרונה שהוקלדה היא באמת אות אחת (בלי גרש/גרשיים)
    const typedWord = String(transcript).trim().split(/\s+/).pop().replace(/[׳״'"`’‘“”]/g, '');
    if (last && last.length === 1 && typedWord.length === 1 && /[א-ת]/.test(typedWord)) {
      const exact = item._accepted.some((a) => a.exact === last);
      return exact
        ? { verdict: 'correct', score: 1, matched: item.answer, heard: last }
        : { verdict: 'none', score: 0, matched: null, heard: last };
    }
  }
  // תשובת שעון: ספרות (3:30, 15:45), מילים בעברית או באנגלית — כולן
  // מתנרמלות לאותה שעה קנונית. החלון הארוך ביותר שהוא שעה קובע.
  if (item._clock !== null && item._clock !== undefined) {
    const { parseClock } = require('./hebrew-number');
    const tokens = tokenize(transcript);
    for (let len = Math.min(8, tokens.length); len >= 1; len--) {
      const heard = tokens.slice(-len).join(' ');
      const value = parseClock(heard);
      if (value === null) continue;
      return value === item._clock
        ? { verdict: 'correct', score: 1, matched: item.answer, heard }
        : { verdict: 'none', score: 0, matched: null, heard };
    }
    return { verdict: 'none', score: 0, matched: null, heard: null };
  }
  // תשובה מספרית: כל צורה נכונה של המספר (זכר/נקבה, ספרות) מתקבלת.
  // החלון הארוך ביותר שהוא מספר קובע, כך ש"עשרים ואחד" אינו "עשרים".
  if (item._number !== null && item._number !== undefined) {
    const { parseNumber } = require('./hebrew-number');
    const tokens = tokenize(transcript);
    for (let len = Math.min(6, tokens.length); len >= 1; len--) {
      const value = parseNumber(tokens.slice(-len).join(' '));
      if (value === null) continue;
      if (value === item._number) {
        return { verdict: 'correct', score: 1, matched: item.answer, heard: tokens.slice(-len).join(' ') };
      }
      // נאמר מספר אחר: זו לא התשובה, ואין טעם בהשוואת מחרוזות מקורבת
      return { verdict: 'none', score: 0, matched: null, heard: tokens.slice(-len).join(' ') };
    }
  }
  const windows = tailWindows(transcript, item._maxWords);
  if (windows.length === 0) return { verdict: 'none', score: 0, matched: null, heard: null };

  // צירוף מוכר שראשו הוא התשובה אבל משמעותו אחרת (כלב ים ≠ כלב)
  {
    const clean = tokenize(transcript).filter((t) => !FILLERS.has(t)).join(' ');
    for (const compound of COMPOUND_RIVALS) {
      if (containsWord(clean, normalize(compound))
        && !item._accepted.some((a) => a.exact === normalize(compound))) {
        const head = normalize(compound).split(' ')[0];
        if (item._accepted.some((a) => a.exact === head)) {
          return { verdict: 'none', score: 0, matched: null, heard: compound, rival: compound };
        }
      }
    }
  }

  // אם נאמרה תשובה של פריט אחר בקטגוריה שמכילה את זו — זו לא התשובה הזו
  if (item._rivals?.length) {
    const rivalWords = Math.max(...item._rivals.map((r) => r.words));
    for (const window of tailWindows(transcript, rivalWords)) {
      const heardForms = forms(window.split(' '));
      for (const rival of item._rivals) {
        if (intersects(heardForms.plain, rival.plain) || intersects(heardForms.soft, rival.soft)) {
          return { verdict: 'none', score: 0, matched: null, heard: window, rival: rival.raw };
        }
      }
    }
  }

  let best = { verdict: 'none', score: 0, matched: null, heard: null };

  for (const window of windows) {
    const heardForms = forms(window.split(' '), { morph: !item.noMorph });

    for (const answer of item._accepted) {
      // 1. התאמה מדויקת אחרי נרמול — עם או בלי אות שימוש בפתח המילה
      if (intersects(heardForms.plain, answer.plain)) {
        return { verdict: 'correct', score: 1, matched: answer.raw, heard: window };
      }
      // 2. התאמה רכה: הומופונים (ת/ט, כ/ק, א/ע/ה) וכתיב מלא/חסר
      if (intersects(heardForms.soft, answer.soft)) {
        return { verdict: 'correct', score: 0.97, matched: answer.raw, heard: window };
      }
      // 3. דמיון מחרוזות — רשת ביטחון אחרונה לשגיאות זיהוי ארוכות.
      // מרחק העריכה מחושב פעם אחת לכל זוג ומשמש גם לציון וגם לתקרה: חישוב
      // שני היה משלש את עלות ההשוואה, וכאן משווים אלפי זוגות בזמן הבנייה.
      let score = 0;
      let edits = Infinity;
      for (const [heard, known] of [
        [heardForms.exact, answer.exact],
        [heardForms.bare, answer.bare],
        [[...heardForms.soft][0] || '', [...answer.soft][0] || ''],
      ]) {
        if (!heard || !known) continue;
        const max = Math.max(heard.length, known.length);
        const cap = Math.ceil(max * 0.5);
        const distance = levenshtein(heard, known, cap);
        if (distance > cap) continue;
        score = Math.max(score, 1 - distance / max);
        edits = Math.min(edits, distance);
      }
      if (score > best.score) {
        const correct = score >= CORRECT_THRESHOLD && edits <= MAX_CORRECT_EDITS;
        best = {
          verdict: correct ? 'correct' : score >= NEAR_THRESHOLD ? 'near' : 'none',
          score: Number(score.toFixed(3)),
          matched: score >= NEAR_THRESHOLD ? answer.raw : null,
          heard: window,
        };
      }
    }
    if (best.verdict === 'correct') return best;
  }
  return best;
}

module.exports = {
  normalize,
  soften,
  stripPrefix,
  tokenize,
  levenshtein,
  similarity,
  prepareItem,
  prepareCategory,
  prepareAnswer,
  morphWord,
  morphForm,
  transliterate,
  findRivals,
  findAllRivals,
  forms,
  tailWindows,
  judge,
  couldMatch,
  couldMatchProfile,
  transcriptProfile,
  CORRECT_THRESHOLD,
  NEAR_THRESHOLD,
};
