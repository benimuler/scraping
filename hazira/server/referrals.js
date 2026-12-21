'use strict';
const crypto = require('crypto');
const db = require('./db');
const REWARD = 500;
const MILESTONES = [{ count: 3, coins: 1000 }, { count: 10, coins: 5000 }];
const CODE_RE = /^[A-Z0-9]{6,10}$/;
const norm = (c) => String(c || '').trim().toUpperCase();
async function ensureCode(userId) {
  const found = await db.query('SELECT referral_code FROM users WHERE id=$1', [userId]);
  if (!found.rowCount) return null;
  if (found.rows[0].referral_code) return found.rows[0].referral_code;
  for (let i = 0; i < 20; i++) {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 8);
    const done = await db.query(
      'UPDATE users SET referral_code=$2 WHERE id=$1 AND referral_code IS NULL RETURNING referral_code',
      [userId, code]);
    if (done.rowCount) return done.rows[0].referral_code;
    const again = await db.query('SELECT referral_code FROM users WHERE id=$1', [userId]);
    if (again.rows[0]?.referral_code) return again.rows[0].referral_code;
  }
  throw new Error('referral code generation failed');
}
/** Record once at registration only. Existing users never call this. */
async function record(inviteeId, rawCode) {
  const code = norm(rawCode);
  if (!CODE_RE.test(code)) return { recorded: false, reason: 'invalid-code' };
  const inv = await db.query('SELECT id FROM users WHERE referral_code=$1', [code]);
  const inviterId = inv.rows[0]?.id;
  if (!inviterId) return { recorded: false, reason: 'unknown-code' };
  if (inviterId === inviteeId) return { recorded: false, reason: 'self' };
  const done = await db.query(
    `INSERT INTO referrals (invitee_id, inviter_id, code) VALUES ($1,$2,$3)
     ON CONFLICT (invitee_id) DO NOTHING RETURNING invitee_id`,
    [inviteeId, inviterId, code]);
  return { recorded: done.rowCount > 0, inviterId };
}
async function credit(client, userId, coins) {
  await client.query(
    `UPDATE profiles SET data=data || jsonb_build_object('coins', COALESCE((data->>'coins')::int,0)+$2::int), updated_at=now() WHERE user_id=$1`,
    [userId, coins]);
}
/** Idempotent: qualified_at transition is the single gate for all credits. */
async function qualify(inviteeId) {
  if (!db.enabled()) return { qualified: false };
  return db.transaction(async (client) => {
    const claimed = await client.query(
      `UPDATE referrals SET qualified_at=now() WHERE invitee_id=$1 AND qualified_at IS NULL
       RETURNING inviter_id`, [inviteeId]);
    if (!claimed.rowCount) return { qualified: false };
    const inviterId = claimed.rows[0].inviter_id;
    await credit(client, inviteeId, REWARD);
    await credit(client, inviterId, REWARD);
    const count = (await client.query(
      'SELECT count(*)::int AS n FROM referrals WHERE inviter_id=$1 AND qualified_at IS NOT NULL',
      [inviterId])).rows[0].n;
    const milestones = [];
    for (const m of MILESTONES) {
      if (count < m.count) continue;
      const ins = await client.query(
        `INSERT INTO referral_milestones (user_id, milestone, coins) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, milestone) DO NOTHING RETURNING milestone`,
        [inviterId, m.count, m.coins]);
      if (ins.rowCount) { await credit(client, inviterId, m.coins); milestones.push(m); }
    }
    return { qualified: true, inviterId, reward: REWARD, qualifiedCount: count, milestones };
  });
}
async function status(userId) {
  const code = await ensureCode(userId);
  const counts = await db.query(
    `SELECT count(*)::int AS invited,
            count(*) FILTER (WHERE qualified_at IS NOT NULL)::int AS qualified
       FROM referrals WHERE inviter_id=$1`, [userId]);
  const mine = await db.query(
    'SELECT qualified_at FROM referrals WHERE invitee_id=$1', [userId]);
  return {
    code, reward: REWARD, milestones: MILESTONES,
    invited: counts.rows[0].invited, qualified: counts.rows[0].qualified,
    invitedByFriend: mine.rowCount > 0,
    myRewardClaimed: !!(mine.rows[0]?.qualified_at),
  };
}
async function inviterForCode(rawCode) {
  const code = norm(rawCode);
  if (!CODE_RE.test(code) || !db.enabled()) return null;
  const found = await db.query('SELECT display_name FROM users WHERE referral_code=$1', [code]);
  return found.rows[0] ? { inviterName: found.rows[0].display_name, reward: REWARD } : null;
}
module.exports = { REWARD, MILESTONES, norm, ensureCode, record, qualify, status, inviterForCode };
