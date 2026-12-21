'use strict';
// הפניית חבר: 500/500 אחרי משחק גביעים ראשון, מדרגות 3/10, אידמפוטנטי.
const test = require('node:test');
const assert = require('node:assert/strict');
const TEST_DB = process.env.TEST_DATABASE_URL;
const T = TEST_DB ? test : test.skip;
const { server, db } = require('../server/index');
const referrals = require('../server/referrals');
let base; let n = 0;
test.before(async () => {
  if (!TEST_DB) return;
  await db.init(TEST_DB);
  if (!server.listening) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (!TEST_DB) return;
  server.closeAllConnections(); server.close();
  await db.query('DROP TABLE IF EXISTS referral_milestones, referrals, ranked_entries, purchases, duels, profiles, sessions, users CASCADE').catch(() => {});
  await db.close();
});
const post = (path, body, token) => fetch(`http://${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
async function newUser(extra = {}) {
  const k = `${Date.now().toString(36)}${n++}`;
  const r = await post('/api/auth/register', { username: `ref${k}`, email: `ref${k}@example.test`, password: 'Passw0rd!x9', displayName: 'שחקן', ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, coins: r.body.profile.coins };
}
const coins = async (id) => (await db.query("SELECT (data->>'coins')::int AS c FROM profiles WHERE user_id=$1", [id])).rows[0].c;

T('referral pays 500/500 once after first trophy game, milestones at 3', async () => {
  const inviter = await newUser();
  const st = await fetch(`http://${base}/api/me/referral`, { headers: { authorization: `Bearer ${inviter.token}` } }).then(r => r.json());
  assert.match(st.code, /^[A-Z0-9]{8}$/);
  assert.ok(st.link.includes(`?ref=${st.code}`));
  const inv0 = await coins(inviter.id);
  const invitees = [];
  for (let i = 0; i < 3; i++) invitees.push(await newUser({ referralCode: st.code }));
  // no reward before qualifying game
  assert.equal(await coins(inviter.id), inv0);
  for (const inv of invitees) {
    // anti-farm: חשבון מוזמן צריך להיות בן 10 דקות לפחות כדי לזכות
    await db.query("UPDATE users SET created_at = now() - interval '1 hour' WHERE id=$1", [inv.id]);
    const before = await coins(inv.id);
    const q = await referrals.qualify(inv.id);
    assert.equal(q.qualified, true);
    assert.equal(await coins(inv.id), before + 500);
    const again = await referrals.qualify(inv.id);
    assert.equal(again.qualified, false);
    assert.equal(await coins(inv.id), before + 500);
  }
  // inviter: 3*500 + 1000 milestone
  assert.equal(await coins(inviter.id), inv0 + 2500);
  const st2 = await referrals.status(inviter.id);
  assert.equal(st2.qualified, 3);
});
T('self and unknown codes do not record', async () => {
  const u = await newUser();
  const code = await referrals.ensureCode(u.id);
  assert.equal((await referrals.record(u.id, code)).recorded, false);
  const v = await newUser({ referralCode: 'ZZZZZZZZ' });
  assert.equal((await referrals.status(v.id)).invitedByFriend, false);
  // existing user re-recording is blocked by PK once recorded
  const w = await newUser({ referralCode: code });
  assert.equal((await referrals.record(w.id, code)).recorded, false);
});
