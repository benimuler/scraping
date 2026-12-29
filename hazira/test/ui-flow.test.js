'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=(f)=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const html=read('public/player.html');
const js=read('public/js/player.js');
const css=read('public/css/theme.css');
test('loading skeleton first, no wrong auth-state flash',()=>{
  assert.match(html,/id="s-loading"/);
  assert.match(html,/class="spinner"/);
  assert.match(html,/id="s-welcome" hidden/);
  assert.match(html,/מוכנים לשחק/);
  assert.match(html,/יצירת חשבון חדש/);
});
test('only one adjacent yellow primary in friend actions',()=>{
  const friend=html.slice(html.indexOf('id="friend-create"')-80,html.indexOf('id="referral-box"'));
  assert.equal((friend.match(/btn primary/g)||[]).length,1);
  assert.match(friend,/btn secondary[^>]*id="join-submit"/);
  assert.match(css,/#s-join \.join-card\{display:grid;gap:12px/);
  assert.match(css,/\.btn\.secondary/);
});
test('unregistered users cannot reach game or invite actions',()=>{
  assert.match(js,/\['welcome','auth','loading'\]/);
  assert.match(js,/async function startQuickMatch[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.match(js,/friend-create[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.match(js,/referral-share[\s\S]*?if \(!account\) return showWelcomeError/);
  assert.doesNotMatch(js,/show\('join'\);\n  \}\);\n  \$\('btn-delete-account'\)/);
});
test('shop always shows crystal packs and prices, purchase only in app',()=>{
  assert.match(js,/קריסטלים בתשלום/);
  for(const price of ['3.5','14.9','29.9','59.9']) assert.ok(js.includes(price),price);
  assert.match(js,/Google Play Billing לא זמין בחלון הזה/);
  assert.match(js,/canBuy \? '' : 'disabled'/);
});

test('queue timer, waiting count, inline errors, opaque overlays',()=>{
  assert.match(html,/id="queue-timer"/); assert.match(html,/id="queue-count"/);
  assert.match(js,/function showJoinError/); assert.match(js,/scrollIntoView/);
  const css2=read('public/css/player.css');
  assert.match(css2,/\.screen\.overlay\{max-width:560px/);
  assert.match(css2,/body\.overlay-open\{overflow:hidden\}/);
  assert.doesNotMatch(html,/המשך כאורח/);
});
test('friend screen, referral landing, best value, daily rewards',()=>{
  assert.match(html,/id="join-title"[^>]*>משחק חבר/);
  assert.match(html,/id="invite-copy"/);
  assert.match(js,/הזמין\/ה אותך לדו קרב תמונות/);
  assert.doesNotMatch(js,/הכי משתלם/); // חנות שקטה assert.match(js,/dailyRewards/);
});
test('purchase click initializes Play billing and never fails silently',()=>{
  assert.match(js,/async function ensureDigitalGoods/);
  assert.match(js,/const service = await ensureDigitalGoods\(\)/);
  assert.match(js,/itemUnavailable/);
  assert.match(js,/purchaseErrorText\(err\)/);
  assert.doesNotMatch(js,/if \(!btn \|\| !digitalGoods/);
});
test('small phones fit without side clipping',()=>{
  assert.match(css,/overflow-x:clip/);
  assert.match(css,/safe-area-inset-left/);
  assert.match(css,/\.store-grid,\.trophy-grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}/);
  assert.match(css,/@media \(max-width:400px\)/);
  assert.match(css,/@media \(max-width:340px\)/);
  assert.match(css,/@media \(max-height:620px\)/);
});
test('purchase failure re-enables pack buttons and shows exact reason',()=>{
  assert.match(js,/function reenablePackButtons/);
  assert.match(js,/btn\.disabled = false;\s+reenablePackButtons\(\)/);
  assert.match(js,/function showPurchaseNote/);
  assert.match(js,/Google Play Billing לא זמין בחלון הזה/);
  assert.match(js,/const canBuy = !!economyConfig\.billing\?\.enabled;/);
  assert.doesNotMatch(js,/canBuy = .*getDigitalGoodsService/);
});
test('compact home: missions/referral collapsible, short copy',()=>{
  assert.match(html,/home-more/); assert.match(js,/ליגה ומשימות/);
  assert.match(css,/Compact home/); assert.match(css,/\.room-card \.art\{height:34px\}/);
});

test('invite code field accepts full 6-char room code',()=>{
  assert.match(html,/id="f-code"[^>]*maxlength="6"/);
  assert.match(read('server/room.js'),/CODE_LENGTH = 6/);
});
test('design round polish present',()=>{
  assert.match(css,/Design round 2026-12-22/);
  assert.match(css,/prefers-reduced-motion/);
});
test('bottom nav highlights the pressed tab, not always game',()=>{
  assert.match(js,/function setActiveNav/);
  assert.match(js,/NAV_FOR_OVERLAY = \{ store: 'nav-store', board: 'nav-board', history: 'nav-history', trophies: 'nav-profile' \}/);
  assert.match(js,/function showOverlay\(name\) \{\s+setActiveNav/);
  assert.match(js,/function closeOverlay[\s\S]*?setActiveNav\('nav-home'\)/);
});
test('homepage buttons spaced, referral summary matches button height',()=>{
  assert.match(css,/Homepage buttons spacing\/design fix/);
  assert.match(css,/#s-join \.join-card>\.btn\{min-height:58px/);
  assert.match(css,/#s-join \.home-more>summary\{[^}]*min-height:58px/);
  assert.match(css,/\.wallet\{gap:8px\}/);
  assert.match(html,/class="muted home-legal"/);
});
test('Hebrew grammar: second person surrender, no הכנע סיבוב',()=>{
  assert.match(js,/turn\.playerId === me\.id \? 'ויתרת'/);
  assert.doesNotMatch(html,/הכנע סיבוב/);
  assert.match(html,/ויתור על הסיבוב/);
  assert.doesNotMatch(js,/להכניע את הסיבוב|לזכות אותה/);
});
test('sound toggle does not float over duel controls',()=>{
  assert.match(js,/name === 'duel' \? document\.querySelector\('\.listen-head'\)/);
  assert.match(css,/\.listen-head \.sound-toggle\{position:static/);
});

test('username rule in the form equals the server rule, Hebrew included',()=>{
  const server=require('node:fs').readFileSync(require('node:path').join(__dirname,'../server/accounts.js'),'utf8');
  const pick=(src)=>new RegExp(src.match(/const USERNAME_RE = \/(.+)\/;/)[1]);
  const [c,s]=[pick(js),pick(server)];
  for(const name of ['שמולי','דני_12','abc.d-1','אב','a b c','שם עם רווח','x'.repeat(21),'<b>x']) assert.equal(c.test(name),s.test(name),name);
  assert.ok(c.test('שמולי'));
});
test('round not settled yet (403) is not shown as a sync failure',()=>{
  const body=js.slice(js.indexOf('async function scoreOnServer('),js.indexOf('/** תוצאת הסדרה'));
  assert.match(body,/err\.status === 403/);
  assert.ok(body.indexOf('403) {')<body.indexOf("toast('ההתקדמות"));
});

test('streak chip sits on my side, not under the bot tag',()=>{
  const mySide=html.slice(html.indexOf('id="my-side"'),html.indexOf('class="cat-stack"'));
  assert.match(mySide,/id="streak-chip"/);
  const center=html.slice(html.indexOf('class="cat-stack"'),html.indexOf('id="rival-side"'));
  assert.doesNotMatch(center,/streak-chip/);
  assert.match(js,/רצף שלך/);
});
