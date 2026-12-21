'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNumber } = require('../server/hebrew-number');
const { judge, prepareItem } = require('../server/judge');

test('parseNumber: שני המינים, מספרים מורכבים וספרות', () => {
  const cases = { 'שלוש': 3, 'שלושה': 3, 'שתיים': 2, 'שתי': 2, 'שנים עשר': 12, 'שתים עשרה': 12, 'אחד עשר': 11,
    'עשרים ואחד': 21, 'עשרים ושלוש': 23, 'מאה וחמישים': 150, 'שלוש מאות': 300, 'מאתיים': 200, 'אלף': 1000,
    'אלפיים': 2000, 'שלושת אלפים': null, '17': 17, 'כלב': null, 'שלוש כלב': null };
  for (const [text, want] of Object.entries(cases)) assert.equal(parseNumber(text), want, text);
});

const item = (answer, alias) => prepareItem({ image: '/x.svg', answer, aliases: [alias] });

test('מספר בכל צורה נכונה מתקבל, מספר סמוך לא', () => {
  const three = item('שלושה', '3');
  for (const said of ['שלוש', 'שלושה', '3', 'נראה לי שלוש']) assert.equal(judge(said, three).verdict, 'correct', said);
  for (const said of ['ארבע', '4', 'שלושים']) assert.notEqual(judge(said, three).verdict, 'correct', said);
  const twenty = item('עשרים', '20');
  assert.equal(judge('עשרים', twenty).verdict, 'correct');
  assert.notEqual(judge('עשרים ואחד', twenty).verdict, 'correct');
  const twelve = item('שנים עשר', '12');
  for (const said of ['שתים עשרה', 'שנים עשר', '12']) assert.equal(judge(said, twelve).verdict, 'correct', said);
});

test('פריט בלי כינוי ספרתי (שעון) לא נשפט כמספר', () => {
  const clock = prepareItem({ image: '/c.svg', answer: 'תשע שלושים וחמש', aliases: [] });
  assert.notEqual(judge('ארבעים וארבע', clock).verdict, 'correct');
});

const { parseClock } = require('../server/hebrew-number');
const { prepareCategory } = require('../server/judge');

test('parseClock: ספרות, מילים בעברית ובאנגלית לאותה שעה', () => {
  const cases = {
    '3:30': 210, '03:30': 210, '15:30': 210, '3 30': 210, '330': 210,
    'שלוש וחצי': 210, 'שלוש שלושים': 210, 'three thirty': 210, 'half past three': 210,
    '15:45': 225, 'רבע לארבע': 225, 'quarter to four': 225, 'שלוש ארבעים וחמש': 225,
    '9:35': 575, 'תשע שלושים וחמש': 575, 'nine thirty five': 575,
    '12:00': 0, 'שתים עשרה': 0, '0:30': 30, 'אחת עשרה וחצי': 690,
    '1:25': 85, 'אחת עשרים וחמש': 85, '9:05': 545, 'תשע אפס חמש': 545,
    'השעה שלוש וחצי': 210, 'בשעה 3:30': 210, 'עשרים לארבע': 220,
    '3:60': null, '25:00': null, 'כלב': null, 'ארבעים וארבע': null,
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(parseClock(text), want, text);
});

test('קטגוריית שעון: כל פריט מתקבל בספרות ובמילים, שעה שגויה נדחית', () => {
  const clock = prepareCategory(require('../content/packs/clock.json').items);
  assert.equal(clock.length, 84);
  for (const it of clock) {
    const [, h, min] = it.image.match(/(\d+)-(\d+)\.svg/).map(Number);
    const mm = String(min).padStart(2, '0');
    for (const said of [it.answer, `${h}:${mm}`, `${String(h).padStart(2, '0')}:${mm}`,
      ...(h < 12 ? [`${h + 12}:${mm}`] : []), `נראה לי ${h}:${mm}`]) {
      assert.equal(judge(said, it).verdict, 'correct', `${said} → ${it.answer}`);
    }
    const wrong = `${h}:${String((min + 1) % 60).padStart(2, '0')}`;
    assert.notEqual(judge(wrong, it).verdict, 'correct', `${wrong} → ${it.answer}`);
  }
});
