'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { server } = require('../server/index');

let base;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

test('הבית נכנס ישר למשחק האקראי בלי מסך ביניים', async () => {
  for (const path of ['/', '/index.html']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    const html = await res.text();
    // מסך השחקן עצמו: חדרים/בונוס/חנות וכניסת רשומים.
    assert.match(html, /id="rooms-field"/);
    assert.match(html, /id="daily-claim"/);
    assert.match(html, /רק משתמשים רשומים יכולים לשחק/);
    // משחק חבר הוא פעולה משנית בתוך המסך.
    assert.match(html, /id="friend-link" href="\/player\.html\?friend=1"/);
    // אין מסך ביניים עם כפתורי בחירה והסברים.
    assert.doesNotMatch(html, /class="choice"/);
    assert.doesNotMatch(html, /דו־קרב ראש בראש\. שני טלפונים/);
  }
});
