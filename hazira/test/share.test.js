'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('קישור משותף מקבל תצוגה מקדימה מלאה, גם הזמנה, בלי להחזיר קלט מהכתובת', async () => {
  const { server } = require('../server/index');
  const started = !server.listening;
  if (started) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await (await fetch(`${base}/`)).text();
    assert.match(home, /og:title" content="דו קרב תמונות"/);
    assert.match(home, /og:image" content="https?:\/\/[^"]+\/icons\/share\.jpg"/);
    const inviteRes = await fetch(`${base}/player.html?code="><script>x</script>`);
    const invite = await inviteRes.text();
    assert.match(inviteRes.headers.get('content-type'), /text\/html/);
    assert.match(invite, /הוזמנת לדו־קרב/);
    assert.ok(!invite.includes('<script>x'));
    assert.ok(!/__BASE__|__OG_TITLE__/.test(home + invite));
    const img = await fetch(`${base}/icons/share.jpg`);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
  } finally { if (started) { server.closeAllConnections(); server.close(); } }
});

test('טקסט השיתוף: ריבועים וקישור אישי, בלי תשובות', () => {
  const js = fs.readFileSync(path.join(__dirname, '../public/js/player.js'), 'utf8');
  const src = js.slice(js.indexOf('function shareText('), js.indexOf('/**', js.indexOf('function shareText(')));
  const make = new Function('me', 'referralState', 'location', `${src}; return shareText;`);
  const share = make({ id: 'a' }, { link: 'https://x/?ref=ABC123' }, { origin: 'https://x' });
  const out = share({ winnerId: 'a', categoryName: 'חיות', rounds: [
    { playerId: 'a', outcome: 'correct', item: 'אריה' }, { playerId: 'b', outcome: 'pass', item: 'נמר' }, { playerId: 'a', outcome: 'pass', item: 'זאב' }] });
  assert.match(out, /🟩🟥/); assert.match(out, /\?ref=ABC123/); assert.match(out, /ניצחתי/);
  assert.ok(!/אריה|נמר|זאב/.test(out));
  assert.match(share({ winnerId: 'b', rounds: [] }), /הפסדתי/);
});
