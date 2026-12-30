'use strict';
/** metrics.js — מטריקות מצטברות בלבד לבעל המשחק. בלי שמות, מיילים או מזהים. */
const db = require('./db');

// גישת מטריקות: כניסת Google של בעל המשחק בלבד (אומתה בשרת מול JWKS).
// ADMIN_EMAILS יכולה לעקוף את ברירת המחדל; אין נתיב טוקן.
const DEFAULT_ADMIN_EMAILS = 'benimuler100@gmail.com';
function adminEmailOk(email, allowed = process.env.ADMIN_EMAILS || DEFAULT_ADMIN_EMAILS) {
  if (!email) return false;
  const given = String(email).trim().toLowerCase();
  return String(allowed).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean).includes(given);
}
const n = (v) => Number(v) || 0;
async function one(sql) { const r = await db.query(sql); return r.rows[0] || {}; }
async function many(sql) { const r = await db.query(sql); return r.rows; }

async function collect() {
  const [users, activity, games, purchases, economy, referrals, ranked] = await Promise.all([
    one(`SELECT count(*) total,
      count(*) FILTER (WHERE created_at>now()-interval '1 day') new_1d,
      count(*) FILTER (WHERE created_at>now()-interval '7 days') new_7d,
      count(*) FILTER (WHERE created_at>now()-interval '30 days') new_30d,
      count(*) FILTER (WHERE google_sub IS NOT NULL) google,
      count(*) FILTER (WHERE email IS NOT NULL) with_email FROM users`),
    one(`SELECT
      (SELECT count(DISTINCT user_id) FROM duels WHERE played_at>now()-interval '1 day') players_1d,
      (SELECT count(DISTINCT user_id) FROM duels WHERE played_at>now()-interval '7 days') players_7d,
      (SELECT count(DISTINCT user_id) FROM duels WHERE played_at>now()-interval '30 days') players_30d,
      (SELECT count(DISTINCT user_id) FROM sessions WHERE last_seen>now()-interval '1 day') sessions_1d,
      (SELECT count(*) FROM sessions) sessions_total`),
    one(`SELECT count(*) total,
      count(*) FILTER (WHERE played_at>now()-interval '1 day') last_1d,
      count(*) FILTER (WHERE played_at>now()-interval '7 days') last_7d,
      count(*) FILTER (WHERE played_at>now()-interval '30 days') last_30d,
      count(*) FILTER (WHERE won) wins,
      count(*) FILTER (WHERE opponent_name LIKE '%בוט%') vs_bot,
      count(*) FILTER (WHERE opponent_name NOT LIKE '%בוט%' OR opponent_name IS NULL) vs_human,
      round(avg(correct)::numeric,2) avg_correct, round(avg(passes)::numeric,2) avg_passes,
      round(avg(best_streak)::numeric,2) avg_streak, round(avg(fastest_ms)::numeric) avg_fastest_ms,
      round(avg(xp_gained)::numeric,1) avg_xp, count(DISTINCT user_id) players_ever,
      count(DISTINCT category) categories_played FROM duels`),
    one(`SELECT count(*) total, count(DISTINCT user_id) buyers,
      count(*) FILTER (WHERE created_at>now()-interval '30 days') last_30d,
      count(*) FILTER (WHERE refunded_at IS NOT NULL) refunded,
      coalesce(sum(gems),0) gems_sold, coalesce(sum(coins),0) coins_granted,
      coalesce(sum(bonus_coins),0) bonus_coins FROM purchases`),
    one(`SELECT count(*) profiles,
      coalesce(sum((data->>'coins')::numeric),0) coins_in_wallets,
      coalesce(sum((data->>'gems')::numeric),0) gems_in_wallets,
      coalesce(sum((data->>'tickets')::numeric),0) tickets_in_wallets,
      coalesce(round(avg((data->>'trophyPoints')::numeric)),0) avg_trophies,
      coalesce(max((data->>'trophyPoints')::numeric),0) max_trophies,
      coalesce(sum((data->>'rankedWins')::numeric),0) ranked_wins,
      coalesce(sum((data->>'rankedLosses')::numeric),0) ranked_losses,
      count(*) FILTER (WHERE (data->>'dailyStreak')::numeric>0) daily_streak_active FROM profiles`),
    one(`SELECT count(*) total, count(qualified_at) qualified,
      count(DISTINCT inviter_id) inviters FROM referrals`),
    one(`SELECT count(*) total, count(*) FILTER (WHERE state='settled') settled,
      count(*) FILTER (WHERE state='refunded') refunded,
      count(*) FILTER (WHERE state='open') open FROM ranked_entries`),
  ]);
  const [daily, categories, products, retention] = await Promise.all([
    many(`SELECT to_char(d,'YYYY-MM-DD') AS "day",
      (SELECT count(*) FROM users u WHERE u.created_at::date=d) new_users,
      (SELECT count(*) FROM duels x WHERE x.played_at::date=d) games,
      (SELECT count(DISTINCT user_id) FROM duels x WHERE x.played_at::date=d) players,
      (SELECT count(*) FROM purchases p WHERE p.created_at::date=d) purchases
      FROM generate_series(current_date-29,current_date,'1 day') d ORDER BY d`),
    many(`SELECT coalesce(category,'—') category,count(*) games,
      round(100.0*avg(won::int),1) win_pct,round(avg(correct)::numeric,2) avg_correct
      FROM duels GROUP BY category ORDER BY games DESC LIMIT 20`),
    many(`SELECT product_id,count(*) purchases,count(DISTINCT user_id) buyers
      FROM purchases GROUP BY product_id ORDER BY purchases DESC`),
    one(`SELECT
      count(*) FILTER (WHERE created_at<now()-interval '1 day') cohort_d1,
      count(*) FILTER (WHERE created_at<now()-interval '1 day' AND EXISTS(
        SELECT 1 FROM duels d WHERE d.user_id=users.id
        AND d.played_at>=users.created_at+interval '1 day'
        AND d.played_at<users.created_at+interval '2 days')) retained_d1,
      count(*) FILTER (WHERE created_at<now()-interval '7 days') cohort_d7,
      count(*) FILTER (WHERE created_at<now()-interval '7 days' AND EXISTS(
        SELECT 1 FROM duels d WHERE d.user_id=users.id
        AND d.played_at>=users.created_at+interval '7 days'
        AND d.played_at<users.created_at+interval '8 days')) retained_d7
      FROM users`),
  ]);
  const pct = (a,b)=> b? Math.round(1000*n(a)/n(b))/10 : null;
  return { generatedAt:new Date().toISOString(),
    users:{...users,total:n(users.total)}, activity, games:{...games,winPct:pct(games.wins,games.total)},
    purchases, economy, referrals, ranked, daily, categories, products,
    retention:{...retention,d1Pct:pct(retention.retained_d1,retention.cohort_d1),d7Pct:pct(retention.retained_d7,retention.cohort_d7)} };
}
module.exports={collect,adminEmailOk};
