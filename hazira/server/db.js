'use strict';

/**
 * db.js — אחסון מתמיד למשתמשים, להתקדמות ולהיסטוריה.
 *
 * המשחק חייב לעבוד גם בלי מסד נתונים: בפיתוח מקומי, וגם אם החיבור נופל
 * בהרצה. לכן כל הקובץ מתנהג כשכבה אופציונלית — `enabled` אומר אם יש חיבור,
 * וכשאין, המשחק ממשיך במצב אורח בלבד ואפשרות ההרשמה פשוט לא מוצעת.
 */

const { Pool } = require('pg');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            uuid PRIMARY KEY,
    username      text UNIQUE NOT NULL,
    display_name  text NOT NULL,
    password_hash text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen  timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS profiles (
    user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data       jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS duels (
    id            uuid PRIMARY KEY,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    played_at     timestamptz NOT NULL DEFAULT now(),
    opponent_name text,
    category      text,
    won           boolean NOT NULL,
    correct       integer NOT NULL DEFAULT 0,
    passes        integer NOT NULL DEFAULT 0,
    best_streak   integer NOT NULL DEFAULT 0,
    fastest_ms    integer,
    clock_left_ms integer,
    xp_gained     integer NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS duels_by_user ON duels (user_id, played_at DESC);
  ALTER TABLE duels ADD COLUMN IF NOT EXISTS duel_key text;
  ALTER TABLE duels ADD COLUMN IF NOT EXISTS reward jsonb;
  CREATE UNIQUE INDEX IF NOT EXISTS duels_user_key ON duels (user_id, duel_key) WHERE duel_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS purchases (
    token      text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id text NOT NULL,
    order_id   text,
    coins      integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  ALTER TABLE users ADD COLUMN IF NOT EXISTS email text;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub text;
  ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (lower(email)) WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_key ON users (google_sub) WHERE google_sub IS NOT NULL;
  ALTER TABLE purchases ADD COLUMN IF NOT EXISTS energy integer NOT NULL DEFAULT 0;
  ALTER TABLE purchases ADD COLUMN IF NOT EXISTS gems integer NOT NULL DEFAULT 0;

  CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions (user_id);

  CREATE TABLE IF NOT EXISTS ranked_entries (
    id uuid PRIMARY KEY,
    user_a uuid REFERENCES users(id) ON DELETE SET NULL,
    user_b uuid REFERENCES users(id) ON DELETE SET NULL,
    cost jsonb NOT NULL,
    state text NOT NULL CHECK (state IN ('open', 'settled', 'refunded')),
    opened_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS ranked_entries_open ON ranked_entries (opened_at) WHERE state = 'open';

  ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code text;
  CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_key ON users (referral_code) WHERE referral_code IS NOT NULL;
  CREATE TABLE IF NOT EXISTS referrals (
    invitee_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    inviter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    qualified_at timestamptz,
    CHECK (invitee_id <> inviter_id)
  );
  CREATE INDEX IF NOT EXISTS referrals_by_inviter ON referrals (inviter_id, qualified_at);
  CREATE TABLE IF NOT EXISTS referral_milestones (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    milestone integer NOT NULL,
    coins integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, milestone)
  );

  -- Anti-farm / RTDN (2026-12-21): טביעת הרשמה מגובבת, סימון החזר רכישה,
  -- טוקנים שבוטלו ב-Play לפני זיכוי, ויומן התראות RTDN לאידמפוטנטיות.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_fingerprint text;
  ALTER TABLE purchases ADD COLUMN IF NOT EXISTS bonus_coins integer NOT NULL DEFAULT 0;
  ALTER TABLE purchases ADD COLUMN IF NOT EXISTS refunded_at timestamptz;
  ALTER TABLE purchases ADD COLUMN IF NOT EXISTS refund_reason text;
  CREATE TABLE IF NOT EXISTS voided_purchase_tokens (
    token text PRIMARY KEY,
    order_id text,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS play_notifications (
    message_id text PRIMARY KEY,
    kind text NOT NULL,
    result text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
`;

let pool = null;
let ready = false;

/**
 * מתחבר ומוודא שהסכמה קיימת. כישלון אינו מפיל את השרת — הוא רק משאיר
 * את המשחק במצב אורח, וזה עדיף על אתר שלא עולה בכלל.
 */
async function init(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    console.log('  ℹ️  אין DATABASE_URL — המשחק ירוץ במצב אורח בלבד (בלי הרשמה).');
    return false;
  }
  try {
    pool = new Pool({
      connectionString,
      // Neon מציג תעודה ציבורית תקפה ולכן מאמתים אותה; חיבור פנימי של
      // Render (dpg-…-a) בלי שם ציבורי לתעודה, ושם אין אימות אפשרי.
      ssl: /localhost|127\.0\.0\.1/.test(connectionString)
        ? false
        : { rejectUnauthorized: /\.neon\.tech(?::|\/|$)/.test(connectionString) },
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
    });
    await pool.query(SCHEMA);
    ready = true;
    console.log('  ✓ מסד נתונים מחובר — חשבונות, היסטוריה וטבלת שיאים פעילים.');
    return true;
  } catch (err) {
    console.error(`  ⚠️  מסד הנתונים לא זמין (${err.message}) — המשחק ירוץ במצב אורח בלבד.`);
    pool = null;
    ready = false;
    return false;
  }
}

const enabled = () => ready;

async function query(text, params = []) {
  if (!ready) throw new Error('מסד הנתונים לא זמין');
  return pool.query(text, params);
}

async function transaction(fn) {
  if (!ready) throw new Error('מסד הנתונים לא זמין');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function close() {
  if (pool) await pool.end();
  pool = null;
  ready = false;
}

module.exports = { init, enabled, query, transaction, close, SCHEMA };
