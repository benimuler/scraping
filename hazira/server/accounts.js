'use strict';

/**
 * accounts.js — הרשמה, כניסה, והתקדמות ששמורה בצד השרת.
 *
 * הסיסמאות נשמרות כגיבוב scrypt עם מלח אקראי לכל משתמש. scrypt מגיע
 * מובנה ב-Node, ולכן אין כאן תלות חיצונית לניהול סודות — וההשוואה נעשית
 * בזמן קבוע, כדי שלא יהיה אפשר ללמוד מהזמן אם הגיבוב קרוב.
 */

const crypto = require('crypto');
const { promisify } = require('util');
const db = require('./db');

const scrypt = promisify(crypto.scrypt);
const KEYLEN = 64;
const SESSION_DAYS = 90;

// ------------------------------------------------------------------ סיסמה

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, KEYLEN);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hex) return false;
  const derived = await scrypt(password, salt, KEYLEN);
  const expected = Buffer.from(hex, 'hex');
  // אורך שונה יפיל את timingSafeEqual, ולכן נבדק קודם
  if (expected.length !== derived.length) return false;
  return crypto.timingSafeEqual(expected, derived);
}

// ------------------------------------------------------------------ תקינות

const USERNAME_RE = /^[a-zA-Z0-9֐-׿_.-]{3,20}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const MIN_PASSWORD = 8;
// סיסמאות נפוצות (באותיות קטנות): נדחות גם עם אותיות גדולות
const COMMON = new Set([
  '12345678', '123456789', '1234567890', '12345678910', '123123123', '112233445',
  '11223344', 'password', 'password1', 'password12', 'password123', 'passw0rd',
  'pass1234', 'qwertyui', 'qwerty123', 'qwerty12', 'qwertyuiop', 'qwerty1234',
  '1q2w3e4r', '1q2w3e4r5t', '1qaz2wsx', 'q1w2e3r4', 'zaq12wsx', 'asdfghjk',
  'asdfghjkl', 'asdf1234', 'zxcvbnm1', 'abcd1234', 'abcdefgh', 'abcdefg1',
  'abcdefgh1', 'abc12345', 'abc123456', '11111111', '00000000', '22222222',
  '88888888', '99999999', '12341234', '12121212', '87654321', '98765432',
  '987654321', 'iloveyou', 'iloveyou1', 'iloveyou2', 'letmein1', 'letmein12',
  'letmein123', 'welcome1', 'welcome12', 'welcome123', 'admin123', 'admin1234',
  'administrator', 'monkey123', 'dragon12', 'dragon123', 'football', 'football1',
  'baseball', 'baseball1', 'superman', 'superman1', 'batman123', 'master123',
  'michael1', 'jordan23', 'shadow12', 'sunshine', 'sunshine1', 'princess',
  'princess1', 'trustno1', 'starwars', 'starwars1', 'whatever', 'whatever1',
  'freedom1', 'mustang1', 'access14', 'hello123', 'hello1234', 'helloworld',
  'hunter12', 'changeme', 'changeme1', 'test1234', 'testtest', 'testing1',
  'qazwsxedc', 'qazwsx123', 'minecraft', 'minecraft1', 'pokemon1', 'picduel1',
  'picduel123', '12345678a', 'a1234567', 'a12345678', 'aa123456', 'aaaa1111',
  'aaaaaaa1', '1234abcd', '1234qwer', '123456aa', '123456789a', '123qweasd',
  '1qazxsw2', 'samsung1', 'google123', 'football123', 'israel123', 'shalom123',
  'benny123',
]);

const normEmail = (email) => String(email || '').trim().toLowerCase();

/** @returns {string|null} הודעת שגיאה, או null אם תקין. */
function validate(username, password, email) {
  if (!USERNAME_RE.test(String(username || '').trim())) {
    return 'שם משתמש: 3 עד 20 תווים, אותיות, ספרות, נקודה, מקף או קו תחתון';
  }
  if (email !== undefined) {
    const e = normEmail(email);
    if (e.length > 254 || !EMAIL_RE.test(e)) return 'כתובת המייל לא תקינה';
  }
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD) return `הסיסמה צריכה להיות באורך ${MIN_PASSWORD} תווים לפחות`;
  if (pw.length > 200) return 'הסיסמה ארוכה מדי';
  if (COMMON.has(pw.toLowerCase()) || /^(.)\1+$/.test(pw)) return 'הסיסמה קלה מדי לניחוש, בחרו אחרת';
  // סיסמה שמכילה את שם המשתמש או את תחילת המייל קלה לניחוש
  const low = pw.toLowerCase();
  const user = String(username).trim().toLowerCase();
  const local = (email !== undefined ? normEmail(email).split('@')[0] : '');
  if (low === user || (user.length >= 3 && low.includes(user))) return 'הסיסמה לא יכולה להכיל את שם המשתמש';
  if (local.length >= 3 && low.includes(local)) return 'הסיסמה לא יכולה להכיל את המייל שלך';
  return null;
}

// ----------------------------------------------------------------- הרשמה

const userOut = (row) => ({ id: row.id, username: row.username, displayName: row.display_name });

async function register({ username, password, displayName, email }, starterProfile = null, opts = {}) {
  const problem = validate(username, password, email ?? '');
  if (problem) throw Object.assign(new Error(problem), { status: 400 });

  const name = String(username).trim();
  const key = name.toLowerCase();
  const mail = normEmail(email);
  const exists = await db.query('SELECT 1 FROM users WHERE lower(username) = $1', [key]);
  if (exists.rowCount) {
    throw Object.assign(new Error('שם המשתמש כבר תפוס'), { status: 409 });
  }
  const mailTaken = await db.query('SELECT 1 FROM users WHERE lower(email) = $1', [mail]);
  if (mailTaken.rowCount) {
    throw Object.assign(new Error('כבר יש חשבון עם המייל הזה. אפשר להיכנס אליו'), { status: 409 });
  }

  const id = crypto.randomUUID();
  const shown = String(displayName || name).replace(/[<>&"'\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || name;
  try {
    await db.query(
      `WITH created AS (
         INSERT INTO users (id, username, display_name, password_hash, email, signup_fingerprint) VALUES ($1, $2, $3, $4, $5, $7)
         RETURNING id
       )
       INSERT INTO profiles (user_id, data) SELECT id, $6::jsonb FROM created WHERE $6::jsonb IS NOT NULL`,
      [id, name, shown, await hashPassword(password), mail, starterProfile?.(shown) ?? null, opts.signupFingerprint || null],
    );
  } catch (err) {
    // מירוץ בין שתי הרשמות לאותו שם/מייל: האינדקס הייחודי מכריע, לא שגיאת 500
    if (err.code === '23505') throw Object.assign(new Error('שם המשתמש או המייל כבר תפוסים'), { status: 409 });
    throw err;
  }
  return { id, username: name, displayName: shown };
}

/** כניסה עם שם משתמש או מייל. חשבונות ישנים בלי מייל נכנסים עם שם המשתמש. */
async function login({ username, email, password }) {
  const invalid = () => Object.assign(new Error('שם משתמש (או מייל) או סיסמה שגויים'), { status: 401 });
  const who = String(username ?? email ?? '').trim().toLowerCase();
  const found = await db.query(
    'SELECT id, username, display_name, password_hash FROM users WHERE lower(username) = $1 OR lower(email) = $1 ORDER BY (lower(username) = $1) DESC LIMIT 1',
    [who],
  );
  const row = found.rows[0];
  // גם כשאין משתמש (או שהחשבון נוצר דרך גוגל, בלי סיסמה) מריצים גיבוב, כדי שהזמן לא יסגיר
  const ok = await verifyPassword(password, row && row.password_hash ? row.password_hash : 'scrypt$00$00');
  if (!row || !row.password_hash || !ok) throw invalid();
  return userOut(row);
}

/**
 * כניסה עם גוגל. profile מגיע מאימות הטוקן בשרת: {sub, email, name}.
 * מייל מאומת שכבר קיים בחשבון מחבר אליו; אחרת נוצר חשבון חדש בלי סיסמה.
 * @returns {{user, created:boolean}}
 */
async function loginWithGoogle({ sub, email, name }, starterProfile = null, opts = {}) {
  const mail = normEmail(email);
  let found = await db.query('SELECT id, username, display_name FROM users WHERE google_sub = $1', [sub]);
  if (!found.rowCount && mail) {
    found = await db.query('SELECT id, username, display_name, google_sub FROM users WHERE lower(email) = $1', [mail]);
    // החשבון כבר מקושר לחשבון גוגל אחר (למשל כתובת מייל שהוקצתה מחדש): לא נכנסים אליו
    if (found.rowCount && found.rows[0].google_sub && found.rows[0].google_sub !== sub) {
      throw Object.assign(new Error('המייל הזה כבר מקושר לחשבון גוגל אחר'), { status: 409 });
    }
    if (found.rowCount) {
      // ההרשמה בסיסמה לא מאמתת בעלות על המייל, אז מי שרשם מייל של מישהו אחר
      // לא יכול להישאר עם גישה. גוגל מוכיחה בעלות: מקשרים, מבטלים את הסיסמה
      // ואת המושבים הקיימים, והחשבון נכנס מעכשיו דרך גוגל.
      const uid = found.rows[0].id;
      await db.query('UPDATE users SET google_sub = $1, password_hash = NULL WHERE id = $2 AND google_sub IS NULL', [sub, uid]);
      await db.query('DELETE FROM sessions WHERE user_id = $1', [uid]);
    }
  }
  if (found.rowCount) return { user: userOut(found.rows[0]), created: false };

  const base = (String(mail.split('@')[0] || 'player').replace(/[^a-zA-Z0-9_.-]/g, '') || 'player').slice(0, 14).padEnd(3, '_');
  let username = base;
  for (let i = 0; i < 8; i++) {
    const taken = await db.query('SELECT 1 FROM users WHERE lower(username) = $1', [username.toLowerCase()]);
    if (!taken.rowCount) break;
    username = `${base}${Math.floor(100 + Math.random() * 9000)}`;
  }
  const id = crypto.randomUUID();
  const shown = String(name || base).replace(/[<>&"'\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || base;
  try {
    await db.query(
      `WITH created AS (
         INSERT INTO users (id, username, display_name, password_hash, email, google_sub, signup_fingerprint)
         VALUES ($1, $2, $3, NULL, $4, $5, $7) RETURNING id
       )
       INSERT INTO profiles (user_id, data) SELECT id, $6::jsonb FROM created WHERE $6::jsonb IS NOT NULL`,
      [id, username, shown, mail || null, sub, starterProfile?.(shown) ?? null, opts.signupFingerprint || null],
    );
  } catch (err) {
    if (err.code !== '23505') throw err;
    // כניסה כפולה במקביל יצרה את החשבון קודם: נכנסים אליו
    const again = await db.query('SELECT id, username, display_name FROM users WHERE google_sub = $1', [sub]);
    if (again.rowCount) return { user: userOut(again.rows[0]), created: false };
    throw Object.assign(new Error('שם המשתמש או המייל כבר תפוסים'), { status: 409 });
  }
  return { user: { id, username, displayName: shown }, created: true };
}

// ---------------------------------------------------------------- מושבים

/** במסד נשמר רק גיבוב הטוקן: דליפת מסד לא נותנת מושבים חיים. */
const sessionHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const MAX_SESSIONS = 10;

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db.query('INSERT INTO sessions (token, user_id) VALUES ($1, $2)', [sessionHash(token), userId]);
  // תקרה למושבים פעילים: הישנים ביותר נסגרים, כדי שטוקן שנשכח לא יחיה לנצח
  await db.query(
    `DELETE FROM sessions WHERE user_id = $1 AND token NOT IN (
       SELECT token FROM sessions WHERE user_id = $1 ORDER BY last_seen DESC LIMIT $2)`,
    [userId, MAX_SESSIONS],
  ).catch(() => {});
  return token;
}

async function userForToken(token) {
  if (!token || typeof token !== 'string' || token.length > 256) return null;
  const hashed = sessionHash(token);
  const found = await db.query(
    `SELECT u.id, u.username, u.display_name, s.token AS stored
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token IN ($1, $2)
        AND s.last_seen > now() - interval '${SESSION_DAYS} days'
        AND s.created_at > now() - interval '${SESSION_DAYS * 2} days'`,
    [hashed, token],
  );
  const row = found.rows[0];
  if (!row) return null;
  if (row.stored === token && token !== hashed) {
    // מושב ותיק מטרם הגיבוב: משדרגים במקום בלי לנתק את המשתמש
    db.query('UPDATE sessions SET token = $1, last_seen = now() WHERE token = $2', [hashed, token]).catch(() => {});
  } else {
    db.query('UPDATE sessions SET last_seen = now() WHERE token = $1', [hashed]).catch(() => {});
  }
  return { id: row.id, username: row.username, displayName: row.display_name };
}

async function endSession(token) {
  if (token) await db.query('DELETE FROM sessions WHERE token IN ($1, $2)', [sessionHash(token), String(token)]);
}

// --------------------------------------------------------- פרופיל והיסטוריה

async function getProfile(userId) {
  const found = await db.query('SELECT data FROM profiles WHERE user_id = $1', [userId]);
  return found.rows[0]?.data || null;
}

/**
 * חבילת פתיחה חד־פעמית לחשבון ותיק: מוסיפה מטבעות רק אם החשבון עוד לא
 * קיבל אותה, בפעולה אטומית אחת. תוספת בלבד: מעולם לא דורסת יתרה קיימת.
 * @returns {Promise<boolean>} true אם ניתנה עכשיו.
 */
async function grantWelcomeOnce(userId, coins = 500) {
  const done = await db.query(
    `UPDATE profiles
        SET data = data || jsonb_build_object(
              'coins', COALESCE((data->>'coins')::int, 0) + $2::int,
              'welcomeGranted', true),
            updated_at = now()
      WHERE user_id = $1 AND COALESCE(data->>'welcomeGranted', 'false') <> 'true'`,
    [userId, coins],
  );
  return done.rowCount > 0;
}

/**
 * אִתחול לחשבון ותיק ללא פרופיל, בלי לדרוס יתרות או התקדמות שנכתבו בינתיים.
 * לא מוסיפים קריסטלים לחשבון ותיק; חבילת חשבון חדש נכתבת בזמן יצירת החשבון.
 */
async function loadLegacyProfile(userId, emptyProfile, coins = 500) {
  await db.query(
    'INSERT INTO profiles (user_id, data) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
    [userId, emptyProfile],
  );
  await grantWelcomeOnce(userId, coins);
  return getProfile(userId);
}

/**
 * עדכון פרופיל אטומי: קוראים, מחשבים, וכותבים רק אם הפרופיל לא השתנה בינתיים
 * (השוואה לערך שנקרא). בהתנגשות חוזרים על הקריאה, כך שבקשות מקבילות לא
 * דורסות זו את זו. fn מקבלת את הפרופיל ומחזירה {profile, ...תוצאה} או {error}.
 * @returns {Promise<object|null>} התוצאה של fn, או null אם אין פרופיל.
 */
async function mutateProfile(userId, fn, tries = 8) {
  for (let i = 0; i < tries; i++) {
    const found = await db.query('SELECT data FROM profiles WHERE user_id = $1', [userId]);
    if (!found.rows[0]) return null;
    const before = found.rows[0].data;
    const out = fn(JSON.parse(JSON.stringify(before)));
    if (!out || out.error || out.ok === false || !out.profile) return out;
    const done = await db.query(
      'UPDATE profiles SET data = $3::jsonb, updated_at = now() WHERE user_id = $1 AND data = $2::jsonb RETURNING data',
      [userId, JSON.stringify(before), JSON.stringify(out.profile)],
    );
    if (done.rowCount) return { ...out, profile: done.rows[0].data };
  }
  throw Object.assign(new Error('העדכון נתקע, נסו שוב'), { status: 409 });
}

// Lock both wallet rows in a common order. Single-player CAS mutations
// and purchase UPDATEs wait/retry, rather than replacing newer balances.
async function mutateProfiles(userIds, fn, options = {}) {
  const ids = [...new Set(userIds)];
  if (ids.length !== userIds.length) return null;
  return db.transaction(async (client) => {
    const found = await client.query(
      'SELECT user_id, data FROM profiles WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE',
      [ids],
    );
    if (!options.allowMissing && found.rows.length !== ids.length) return null;
    const before = new Map(found.rows.map(row => [row.user_id, row.data]));
    const receipt = options.lock ? await options.lock(client) : null;
    if (options.lock && !receipt) return null;
    const out = fn(before, receipt);
    for (const [id, profile] of out?.updates ?? []) {
      if (!before.has(id)) throw new Error('פרופיל לא שייך לעסקה');
      await client.query('UPDATE profiles SET data = $2::jsonb, updated_at = now() WHERE user_id = $1', [id, profile]);
    }
    if (out?.updates && options.commit) await options.commit(client, out);
    return out;
  });
}

async function openRankedEntry(id, userIds, cost, fn) {
  return mutateProfiles(userIds, fn, {
    commit: client => client.query(
      "INSERT INTO ranked_entries (id, user_a, user_b, cost, state) VALUES ($1, $2, $3, $4, 'open')",
      [id, ...userIds, cost],
    ),
  });
}

async function closeRankedEntry(id, userIds, fn) {
  return mutateProfiles(userIds, fn, {
    allowMissing: true,
    lock: async (client) => (await client.query(
      "SELECT cost FROM ranked_entries WHERE id = $1 AND state = 'open' FOR UPDATE", [id],
    )).rows[0],
    commit: (client, result) => client.query(
      'UPDATE ranked_entries SET state = $2, closed_at = now() WHERE id = $1',
      [id, result.state],
    ),
  });
}

async function staleRankedEntries(maxAgeMs = 6 * 60 * 60 * 1000) {
  return (await db.query(
    `SELECT id, user_a, user_b FROM ranked_entries
      WHERE state = 'open' AND opened_at < now() - ($1::bigint * interval '1 millisecond')
      ORDER BY opened_at LIMIT 100`,
    [Math.max(0, Math.floor(maxAgeMs))],
  )).rows;
}

/**
 * פרס יומי: התנאי (היום שונה מהיום האחרון שנתבע) נבדק בתוך העדכון האטומי,
 * כך שגם בקשות מקבילות לא יוצרות כפל. תוספת בלבד.
 */
async function claimDaily(userId, day, dailyFn) {
  const r = await mutateProfile(userId, (p) => dailyFn(p, day));
  return r && r.ok ? r : null;
}

/**
 * מזכה מטבעות על רכישה מאומתת. הטוקן ייחודי: הכנסה לטבלה והזיכוי הם
 * שאילתה אחת, כך שאותה רכישה לעולם לא מזכה פעמיים, גם בבקשות מקבילות.
 * @returns {Promise<{coins:number}|null>} null אם הטוקן כבר נוצל.
 */
async function creditPurchase(userId, { token, productId, orderId, coins = 0, energy = 0, gems = 0, adFree = false, now = Date.now() }) {
  const done = await db.query(
    `WITH ins AS (
       INSERT INTO purchases (token, user_id, product_id, order_id, coins, energy, gems)
       SELECT $2, $1, $3, $4, $5::int, $6::int, $8::int
        WHERE NOT EXISTS (SELECT 1 FROM voided_purchase_tokens WHERE token = $2)
       ON CONFLICT (token) DO NOTHING
       RETURNING 1)
     UPDATE profiles
        SET data = data || jsonb_build_object(
              'coins', LEAST(1000000000, COALESCE((data->>'coins')::bigint, 0) + $5::int),
              'gems', LEAST(1000000000, COALESCE((data->>'gems')::bigint, 0) + $8::int),
              'adFree', COALESCE((data->>'adFree')::boolean, false) OR $9::boolean,
              'energy', $6::int + CASE
                 WHEN $6::int = 0 THEN COALESCE((data->>'energy')::int, 6)
                 WHEN data->>'energy' IS NULL THEN 6
                 WHEN (data->>'energy')::int >= 6 THEN (data->>'energy')::int
                 ELSE LEAST(6, (data->>'energy')::int
                      + floor(GREATEST(0, $7::bigint - COALESCE((data->>'energyAt')::bigint, $7::bigint)) / 1800000.0)::int)
                 END,
              'energyAt', CASE WHEN $6::int = 0 THEN COALESCE((data->>'energyAt')::bigint, $7::bigint) ELSE $7::bigint END),
            updated_at = now()
      WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ins)
      RETURNING (data->>'coins')::int AS coins`,
    [userId, token, productId, orderId || null, coins, energy, now, gems, adFree],
  );
  return done.rowCount ? { coins: done.rows[0].coins } : null;
}

async function purchaseOwner(token) {
  const r = await db.query('SELECT user_id FROM purchases WHERE token = $1', [token]);
  return r.rows[0]?.user_id || null;
}

/** מצב רכישה ביומן: {userId, refunded} או null. */
async function purchaseState(token) {
  const r = await db.query('SELECT user_id, refunded_at FROM purchases WHERE token = $1', [token]);
  if (!r.rows[0]) {
    const v = await db.query('SELECT 1 FROM voided_purchase_tokens WHERE token = $1', [token]);
    return v.rowCount ? { userId: null, refunded: true, voidedBeforeCredit: true } : null;
  }
  return { userId: r.rows[0].user_id, refunded: !!r.rows[0].refunded_at };
}

/**
 * בונוס רכישה ראשונה, אטומי מול החזר: נועל את שורת הרכישה, מוודא שלא
 * הוחזרה, מזכה ורושם bonus_coins כדי ש־RTDN מאוחר יוכל לבטל גם אותו.
 */
async function grantFirstPurchaseBonus(userId, token, bonusCoins) {
  return db.transaction(async (client) => {
    const pur = await client.query(
      'SELECT refunded_at, bonus_coins FROM purchases WHERE token = $1 AND user_id = $2 FOR UPDATE',
      [token, userId]);
    if (!pur.rows[0] || pur.rows[0].refunded_at || pur.rows[0].bonus_coins > 0) return 0;
    const prof = await client.query('SELECT data FROM profiles WHERE user_id = $1 FOR UPDATE', [userId]);
    if (!prof.rows[0] || prof.rows[0].data.firstPurchaseBonus) return 0;
    const data = { ...prof.rows[0].data, firstPurchaseBonus: true,
      coins: Math.min(1_000_000_000, (prof.rows[0].data.coins | 0) + bonusCoins) };
    await client.query('UPDATE profiles SET data = $2::jsonb, updated_at = now() WHERE user_id = $1', [userId, data]);
    await client.query('UPDATE purchases SET bonus_coins = $2 WHERE token = $1', [token, bonusCoins]);
    return bonusCoins;
  });
}

/**
 * ביטול זיכוי רכישה בעקבות החזר/chargeback מ־Play (RTDN). אידמפוטנטי:
 * refunded_at הוא השער היחיד. מנכה קריסטלים/מטבעות/אנרגיה/בונוס עד
 * רצפת אפס (מה שכבר בוזבז לא יוצר חוב), ורושם את הטוקן כמבוטל כדי
 * שזיכוי מאוחר מאותו טוקן ייחסם. messageId נרשם באותה עסקה.
 */
async function refundPurchase(token, { orderId = null, reason = 'voided', messageId = null } = {}) {
  return db.transaction(async (client) => {
    if (messageId) {
      const seen = await client.query(
        `INSERT INTO play_notifications (message_id, kind, result) VALUES ($1, $2, 'processing')
         ON CONFLICT (message_id) DO NOTHING RETURNING message_id`, [messageId, reason]);
      if (!seen.rowCount) return { result: 'duplicate-message' };
    }
    await client.query(
      `INSERT INTO voided_purchase_tokens (token, order_id, reason) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO NOTHING`, [token, orderId, reason]);
    const pur = await client.query(
      'SELECT user_id, coins, energy, gems, bonus_coins, refunded_at FROM purchases WHERE token = $1 FOR UPDATE',
      [token]);
    let result;
    if (!pur.rows[0]) {
      result = 'voided-before-credit';
    } else if (pur.rows[0].refunded_at) {
      result = 'already-refunded';
    } else {
      const row = pur.rows[0];
      const prof = await client.query('SELECT data FROM profiles WHERE user_id = $1 FOR UPDATE', [row.user_id]);
      if (prof.rows[0]) {
        const d = { ...prof.rows[0].data };
        d.gems = Math.max(0, (d.gems | 0) - (row.gems | 0));
        d.coins = Math.max(0, (d.coins | 0) - (row.coins | 0) - (row.bonus_coins | 0));
        if (row.energy) d.energy = Math.max(0, (Number.isFinite(d.energy) ? d.energy : 6) - (row.energy | 0));
        if (row.bonus_coins) d.firstPurchaseBonus = false;
        await client.query('UPDATE profiles SET data = $2::jsonb, updated_at = now() WHERE user_id = $1', [row.user_id, d]);
      }
      await client.query(
        'UPDATE purchases SET refunded_at = now(), refund_reason = $2 WHERE token = $1', [token, reason]);
      result = 'refunded';
    }
    if (messageId) {
      await client.query('UPDATE play_notifications SET result = $2 WHERE message_id = $1', [messageId, result]);
    }
    return { result };
  });
}

/** רישום התראת RTDN שאינה החזר (בדיקה/רכישה) — אידמפוטנטי לפי messageId. */
async function recordPlayNotification(messageId, kind, result) {
  if (!messageId) return { result };
  const done = await db.query(
    `INSERT INTO play_notifications (message_id, kind, result) VALUES ($1, $2, $3)
     ON CONFLICT (message_id) DO NOTHING RETURNING message_id`, [messageId, kind, result]);
  return { result: done.rowCount ? result : 'duplicate-message' };
}

async function saveProfile(userId, profile) {
  await db.query(
    `INSERT INTO profiles (user_id, data, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET data = $2, updated_at = now()`,
    [userId, profile],
  );
  return profile;
}

async function recordDuel(userId, duel) {
  const done = await db.query(
    `INSERT INTO duels (id, user_id, opponent_name, category, won, correct, passes,
                        best_streak, fastest_ms, clock_left_ms, xp_gained, duel_key, reward)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (user_id, duel_key) WHERE duel_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      crypto.randomUUID(), userId, duel.opponentName || null, duel.category || null,
      !!duel.won, duel.correct | 0, duel.passes | 0, duel.bestStreak | 0,
      duel.fastestMs ?? null, duel.clockLeftMs ?? null, duel.xpGained | 0,
      duel.duelKey || null, duel.reward ? JSON.stringify(duel.reward) : null,
    ],
  );
  return done.rowCount > 0;
}

async function findDuel(userId, duelKey) {
  if (!duelKey) return null;
  const found = await db.query(
    'SELECT xp_gained, reward FROM duels WHERE user_id = $1 AND duel_key = $2',
    [userId, duelKey],
  );
  const row = found.rows[0];
  return row ? { xpGained: row.xp_gained | 0, reward: row.reward || null } : null;
}

/**
 * מקפל סיבוב לפרופיל ורושם אותו בהיסטוריה בפעולה אטומית אחת, פעם אחת
 * לכל (משתמש, duelKey). כך סליקת השרת ודיווח הלקוח על אותו סיבוב —
 * בכל סדר ובמקביל — מזכים XP ורושמים היסטוריה פעם אחת בלבד, והדיווח
 * הכפול מקבל את התגמול המקורי שנשמר.
 * fn(profile) מחזירה {profile, xpGained, reward, ...}.
 */
async function applyDuelOnce(userId, duel, fn) {
  return db.transaction(async (client) => {
    const found = await client.query(
      'SELECT data FROM profiles WHERE user_id = $1 FOR UPDATE', [userId],
    );
    if (!found.rows[0]) return null;
    const profile = found.rows[0].data;
    if (duel.duelKey) {
      const existing = await client.query(
        'SELECT xp_gained, reward FROM duels WHERE user_id = $1 AND duel_key = $2',
        [userId, duel.duelKey],
      );
      if (existing.rows[0]) {
        return {
          duplicate: true, profile,
          xpGained: existing.rows[0].xp_gained | 0,
          reward: existing.rows[0].reward || null,
        };
      }
    }
    const out = fn(JSON.parse(JSON.stringify(profile)));
    if (!out?.profile) return out;
    await client.query(
      'UPDATE profiles SET data = $2::jsonb, updated_at = now() WHERE user_id = $1',
      [userId, JSON.stringify(out.profile)],
    );
    await client.query(
      `INSERT INTO duels (id, user_id, opponent_name, category, won, correct, passes,
                          best_streak, fastest_ms, clock_left_ms, xp_gained, duel_key, reward)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        crypto.randomUUID(), userId, duel.opponentName || null, duel.category || null,
        !!duel.won, duel.correct | 0, duel.passes | 0, duel.bestStreak | 0,
        duel.fastestMs ?? null, duel.clockLeftMs ?? null, out.xpGained | 0,
        duel.duelKey || null, out.reward ? JSON.stringify(out.reward) : null,
      ],
    );
    return { ...out, duplicate: false };
  });
}

async function history(userId, limit = 30) {
  const found = await db.query(
    `SELECT played_at, opponent_name, category, won, correct, passes,
            best_streak, fastest_ms, clock_left_ms, xp_gained, duel_key
       FROM duels WHERE user_id = $1 ORDER BY played_at DESC LIMIT $2`,
    [userId, Math.min(100, Math.max(1, Math.floor(Number(limit)) || 1))],
  );
  return found.rows.map((r) => ({
    playedAt: r.played_at,
    opponentName: r.opponent_name,
    category: r.category,
    won: r.won,
    correct: r.correct,
    passes: r.passes,
    bestStreak: r.best_streak,
    fastestMs: r.fastest_ms,
    clockLeftMs: r.clock_left_ms,
    xpGained: r.xp_gained,
    duelId: r.duel_key || null,
  }));
}

/**
 * טבלת השיאים. שני דירוגים:
 *  - trophies (ברירת מחדל): גביעי הדירוג של המשחק המדורג — כמו טבלת
 *    הגביעים של "ראש בראש" (כל הזמן).
 *  - xp: הניסיון המצטבר, שמאחד גם ותק וגם איכות במשחק הידידות.
 */
async function eventBoard(cycleId, limit = 20) {
  const found = await db.query(
    `SELECT u.display_name, (p.data->>'eventCyclePoints')::int AS pts
       FROM profiles p JOIN users u ON u.id = p.user_id
      WHERE p.data->>'eventCycleId' = $1
      ORDER BY pts DESC NULLS LAST LIMIT $2`,
    [cycleId, Math.min(50, Math.max(1, Math.floor(Number(limit)) || 1))],
  );
  return found.rows.map((r, i) => ({ rank: i + 1, name: r.display_name, points: r.pts | 0 }));
}

async function leaderboard(limit = 25, by = 'trophies') {
  const order = by === 'xp'
    ? `(p.data->>'xp')::int DESC NULLS LAST, u.id ASC`
    : `(p.data->>'trophyPoints')::int DESC NULLS LAST, (p.data->>'xp')::int DESC NULLS LAST, u.id ASC`;
  const found = await db.query(
    `SELECT u.display_name, p.data
       FROM profiles p JOIN users u ON u.id = p.user_id
      ORDER BY ${order}
      LIMIT $1`,
    [Math.min(100, Math.max(1, Math.floor(Number(limit)) || 1))],
  );
  return found.rows.map((r, i) => {
    const d = r.data || {};
    return {
      rank: i + 1,
      name: r.display_name,
      trophyPoints: d.trophyPoints || 0,
      rankedWins: d.rankedWins || 0,
      rankedLosses: d.rankedLosses || 0,
      xp: d.xp || 0,
      wins: d.wins || 0,
      duels: d.duels || 0,
      correct: d.correct || 0,
      bestStreak: d.bestStreak || 0,
      fastestMs: d.fastestMs ?? null,
      achievements: Object.keys(d.trophies || {}).length,
    };
  });
}


/**
 * מחיקת חשבון מלאה. כל הטבלאות המקושרות (sessions, profiles, duels)
 * מוגדרות ON DELETE CASCADE מ-users, ולכן מחיקת שורת המשתמש מוחקת
 * גם את ההפעלות, הפרופיל והיסטוריית הדו־קרבות שלו.
 */
async function deleteUser(userId) {
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
}

module.exports = {
  hashPassword, verifyPassword, validate,
  register, login, loginWithGoogle, createSession, userForToken, endSession, deleteUser,
  getProfile, saveProfile, grantWelcomeOnce, loadLegacyProfile, claimDaily, mutateProfile, mutateProfiles, openRankedEntry, closeRankedEntry, staleRankedEntries, eventBoard, creditPurchase, purchaseOwner, purchaseState, grantFirstPurchaseBonus, refundPurchase, recordPlayNotification, recordDuel, findDuel, applyDuelOnce, history, leaderboard,
};
