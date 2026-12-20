'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=(f)=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const html=read('public/player.html');
const js=read('public/js/player.js');
const css=read('public/css/theme.css');
test('registration screen is visible before JS/bootstrap',()=>{
  assert.match(html,/id="s-welcome">/);
  assert.doesNotMatch(html,/id="s-welcome" hidden/);
  assert.match(html,/הרשמה למשחק/);
  assert.match(html,/יצירת חשבון חדש/);
});
test('only one adjacent yellow primary in friend actions',()=>{
  const friend=html.slice(html.indexOf('id="friend-create"')-80,html.indexOf('id="referral-box"'));
  assert.equal((friend.match(/btn primary/g)||[]).length,1);
  assert.match(friend,/btn secondary[^>]*id="join-submit"/);
  assert.match(css,/\.join-card > \.btn \{ margin-top:14px/);
  assert.match(css,/\.btn\.secondary/);
});
test('unregistered users cannot reach game or invite actions',()=>{
  assert.match(js,/if \(!account && name !== 'welcome' && name !== 'auth'\) name = 'welcome'/);
  assert.match(js,/async function startQuickMatch[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.match(js,/friend-create[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.match(js,/referral-share[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.doesNotMatch(js,/show\('join'\);\n  \}\);\n  \$\('btn-delete-account'\)/);
});
test('shop always shows crystal packs and prices, purchase only in app',()=>{
  assert.match(js,/קריסטלים בתשלום/);
  for(const price of ['3.5','14.9','29.9','59.9']) assert.ok(js.includes(price),price);
  assert.match(js,/הרכישה זמינה באפליקציית Android דרך Google Play/);
  assert.match(js,/canBuy \? '' : 'disabled'/);
});
