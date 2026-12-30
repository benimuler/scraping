'use strict';
const test=require('node:test');const assert=require('node:assert');
const {adminEmailOk,collect}=require('../server/metrics');
const {verifyGoogleIdToken}=require('../server/google-auth');
const db=require('../server/db');
const TEST_DB=process.env.TEST_DATABASE_URL;
const describeDb=TEST_DB?test:test.skip;
test.before(async()=>{if(TEST_DB)await db.init(TEST_DB);});
test.after(async()=>{if(TEST_DB)await db.close();});
test('metrics access is Benny Google email only',()=>{
 assert.equal(adminEmailOk('benimuler100@gmail.com'),true);
 assert.equal(adminEmailOk('Benimuler100@Gmail.com'),true);
 assert.equal(adminEmailOk('dookravtmunot@gmail.com'),false);
 assert.equal(adminEmailOk(''),false);
 assert.equal(adminEmailOk(null),false);
 assert.equal(adminEmailOk('a@x.test','a@x.test, b@x.test'),true);
 assert.equal(adminEmailOk('benimuler100@gmail.com','a@x.test'),false);
});
test('forged google token is rejected',async()=>{
 assert.equal(await verifyGoogleIdToken('aaa.bbb.ccc',{clientId:'x'}),null);
 assert.equal(await verifyGoogleIdToken('',{clientId:'x'}),null);
});
test('no admin-token path remains',()=>{
 const fs=require('fs'),path=require('path');
 for(const f of ['server/index.js','server/metrics.js','public/admin.html','public/js/admin.js']){
  assert.ok(!fs.readFileSync(path.join(__dirname,'..',f),'utf8').includes('ADMIN_TOKEN'),f);
 }
});
test('metrics sql has no personal fields',()=>{
 const src=require('fs').readFileSync(require('path').join(__dirname,'../server/metrics.js'),'utf8');
 for(const f of ['display_name','username','password','opponent_name FROM','SELECT email'])assert.ok(!src.includes(f),f);
});
// collect() מול DB אמיתי: תופס שגיאות SQL (למשל אליאס שמור כמו day)
// שבדיקת מקור סטטית לא רואה, ומוודא שאין PII מהזרע בתוצאה.
describeDb('collect runs against a real DB and leaks no personal data',async()=>{
 const crypto=require('node:crypto');
 const marker='pii-marker-'+crypto.randomUUID();
 const u1=crypto.randomUUID(),u2=crypto.randomUUID(),rankedId=crypto.randomUUID();
 const email=marker+'@example.test';
 try{
  await db.query(`INSERT INTO users(id,username,display_name,email,google_sub,created_at)
    VALUES($1,$2,$3,$4,$5,now()-interval '8 days'),($6,$7,$8,NULL,NULL,now())`,
    [u1,marker+'-user',marker+'-name',email,marker+'-google',u2,marker+'-invitee',marker+'-invitee-name']);
  await db.query('INSERT INTO sessions(token,user_id) VALUES($1,$2)',[marker+'-session',u1]);
  await db.query('INSERT INTO profiles(user_id,data) VALUES($1,$2)',
    [u1,JSON.stringify({coins:111,gems:2,tickets:3,trophyPoints:44,rankedWins:1,rankedLosses:0,dailyStreak:1})]);
  await db.query(`INSERT INTO duels(id,user_id,opponent_name,category,won,correct,passes,best_streak,fastest_ms,xp_gained)
    VALUES($1,$2,$3,'synthetic-category',true,5,1,3,900,10)`,[crypto.randomUUID(),u1,marker+'-opponent']);
  await db.query(`INSERT INTO purchases(token,user_id,product_id,order_id,coins,gems,bonus_coins)
    VALUES($1,$2,'synthetic_pack',$3,100,5,10)`,[marker+'-purchase-token',u1,marker+'-order']);
  await db.query('INSERT INTO referrals(invitee_id,inviter_id,code,qualified_at) VALUES($1,$2,$3,now())',
    [u2,u1,marker+'-code']);
  await db.query(`INSERT INTO ranked_entries(id,user_a,cost,state) VALUES($1,$2,'{}','open')`,[rankedId,u1]);

  const m=await collect();
  assert.equal(m.daily.length,30,'daily series must cover 30 days');
  assert.match(m.daily[29].day,/^\d{4}-\d{2}-\d{2}$/);
  assert.ok(m.users.total>=2);
  assert.ok(Number(m.games.total)>=1);
  assert.ok(Number(m.purchases.total)>=1);
  assert.ok(Number(m.referrals.qualified)>=1);
  assert.ok(Number(m.ranked.open)>=1);
  const json=JSON.stringify(m);
  for(const secret of [marker,email,u1,u2])assert.ok(!json.includes(secret),'leaked: '+secret);
 }finally{
  await db.query('DELETE FROM ranked_entries WHERE id=$1',[rankedId]).catch(()=>{});
  await db.query('DELETE FROM users WHERE id IN ($1,$2)',[u1,u2]).catch(()=>{});
 }
});
