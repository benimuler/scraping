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
