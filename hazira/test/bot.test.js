'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const read=(f)=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
test('bot practice: clearly marked, unranked, no resources',()=>{
  const idx=read('server/index.js'), game=read('server/game.js'), html=read('public/player.html');
  assert.match(idx,/\/api\/botmatch/);
  assert.match(idx,/bot: true, ranked: null/);
  assert.match(idx,/🤖 בוט אימון/);
  assert.doesNotMatch(idx.slice(idx.indexOf('/api/botmatch'),idx.indexOf('const LOCAL_HOST')),/attachEconomyHooks|roomEntryError/);
  assert.match(game,/bot: !!this\.bot/);
  assert.match(html,/אימון מול בוט · בלי גביעים/);
});
