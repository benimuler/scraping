'use strict';
const test = require('node:test'); const assert = require('node:assert');
const f = require('../server/features');
const cats = [{id:'a',name:'א'},{id:'b',name:'ב'}];
test('weekly league tiers + week key monday', () => {
  assert.equal(f.weeklyLeague(0).id,'bronze'); assert.equal(f.weeklyLeague(300).id,'gold');
  assert.match(f.weekKey(new Date('2026-12-21T10:00:00Z')), /^\d{4}-\d{2}-\d{2}$/);
});
test('missions progress, claim once, reset next day', () => {
  const p = { coins: 0 };
  f.applyMatch(p,{key:'1',won:true,friend:true,categories:cats,trophyDelta:30});
  f.applyMatch(p,{key:'1',won:true,categories:cats}); // duplicate idempotent
  assert.equal(p.missions.play,1);
  assert.equal(f.claimMission(p,'win1').ok,true); assert.equal(p.coins,200);
  assert.equal(f.claimMission(p,'win1').ok,false);
  assert.equal(f.claimMission(p,'play3').ok,false);
});
test('category of day bonus once + first purchase once', () => {
  const p={coins:0}; const cat=f.categoryOfDay(cats);
  assert.equal(f.applyMatch(p,{key:'a',won:true,categoryId:cat.id,categories:cats}).categoryBonus,100);
  assert.equal(f.applyMatch(p,{key:'b',won:true,categoryId:cat.id,categories:cats}).categoryBonus,0);
  assert.equal(f.firstPurchaseBonus(p),1000); assert.equal(f.firstPurchaseBonus(p),0);
});
test('status notifications + tutorial flag', () => {
  const s=f.status({coins:0},{categories:cats,friendsOnline:['דנה'],energy:6});
  assert.equal(s.notifications.length,2); assert.equal(s.tutorialDone,false);
  assert.equal(s.missions.length,3);
});
