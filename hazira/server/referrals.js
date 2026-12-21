'use strict';
const crypto = require('crypto');
const db = require('./db');
const { emailAliasKey } = require('./antifarm');
const MIN_INVITEE_AGE_MIN = 10; // חשבון חדש לא מזכה מיד
const MAX_QUALIFIED_PER_DAY = 5; // תקרה יומית למזמין; העודף מתעכב למחר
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
/** Record once at registration only. Existing users never call this.
 * Anti-farm: חוסם הפניה עצמית עקיפה — אותו מכשיר/רשת (טביעת הרשמה),
 * כינוי מייל של אותה תיבה, או מעגל בגרף ההפניות (A→B→…→A). */
async function record(inviteeId, rawCode) {
  const code = norm(rawCode);
  if (!CODE_RE.test(code)) return { recorded: false, reason: 'invalid-code' };
  const inv = await db.query(
    `SELECT i.id AS inviter_id, i.email AS inviter_email, i.signup_fingerprint AS inviter_fp,
            e.email AS invitee_email, e.signup_fingerprint AS invitee_fp
       FROM users i, users e WHERE i.referral_code = $1 AND e.id = $2`, [code, inviteeId]);
  const row = inv.rows[0];
  if (!row) return { recorded: false, reason: 'unknown-code' };
  const inviterId = row.inviter_id;
  if (inviterId === inviteeId) return { recorded: false, reason: 'self' };
  if (row.inviter_fp && row.invitee_fp && row.inviter_fp === row.invitee_fp) {
    return { recorded: false, reason: 'same-device' };
  }
  const a = emailAliasKey(row.inviter_email), b = emailAliasKey(row.invitee_email);
  if (a && b && a === b) return { recorded: false, reason: 'email-alias' };
  // מעגל: המוזמן הוא אב קדמון של המזמין בגרף ההפניות
  const cycle = await db.query(
    `WITH RECURSIVE ancestors AS (
       SELECT inviter_id AS id FROM referrals WHERE invitee_id = $1
       UNION
       SELECT r.inviter_id FROM referrals r JOIN ancestors a ON r.invitee_id = a.id
     ) SELECT 1 FROM ancestors WHERE id = $2`, [inviterId, inviteeId]);
  if (cycle.rowCount) return { recorded: false, reason: 'cycle' };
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
    // שערי anti-farm: חשבון מוזמן חדש מדי לא מזכה עדיין (יזוכה במשחק
    // הבא אחרי 10 דקות), ומזמין לא מזכה יותר מ־5 הפניות ביום.
    const gate = await client.query(
      `SELECT r.inviter_id,
              (e.created_at <= now() - ($2::int * interval '1 minute')) AS old_enough,
              (SELECT count(*) FROM referrals q
                WHERE q.inviter_id = r.inviter_id
                  AND q.qualified_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Jerusalem')
                                        AT TIME ZONE 'Asia/Jerusalem') AS today_count
         FROM referrals r JOIN users e ON e.id = r.invitee_id
        WHERE r.invitee_id = $1 AND r.qualified_at IS NULL`,
      [inviteeId, MIN_INVITEE_AGE_MIN]);
    if (!gate.rowCount) return { qualified: false };
    if (!gate.rows[0].old_enough) return { qualified: false, reason: 'too-new' };
    if (Number(gate.rows[0].today_count) >= MAX_QUALIFIED_PER_DAY) {
      return { qualified: false, reason: 'daily-cap' };
    }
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
module.exports = { REWARD, MILESTONES, MIN_INVITEE_AGE_MIN, MAX_QUALIFIED_PER_DAY, norm, ensureCode, record, qualify, status, inviterForCode };
