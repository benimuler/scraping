'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('../server/index');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });

test('HTML no-cache and assets versioned; versioned immutable, unversioned revalidate', async () => {
  const res = await fetch(base + '/');
  assert.match(res.headers.get('cache-control'), /no-cache/);
  const html = await res.text();
  const js = html.match(/src="(\/js\/player\.js\?v=[0-9a-f]{12})"/);
  const css = html.match(/href="(\/css\/player\.css\?v=[0-9a-f]{12})"/);
  assert.ok(js && css, 'versioned js/css in html');
  assert.equal(js[1].split('=')[1], css[1].split('=')[1]);
  for (const u of [js[1], css[1]]) {
    const r = await fetch(base + u);
    assert.match(r.headers.get('cache-control'), /immutable/);
    await r.text();
  }
  const body = await (await fetch(base + js[1])).text();
  assert.match(body, /from '\.\/net\.js\?v=[0-9a-f]{12}'/);
  assert.match(body, /from '\.\/auth\.mjs\?v=[0-9a-f]{12}'/);
  for (const u of ['/js/player.js', '/css/player.css', '/admin.html', '/board.html']) {
    const r = await fetch(base + u);
    assert.match(r.headers.get('cache-control'), /no-cache/, u);
    await r.text();
  }
});
