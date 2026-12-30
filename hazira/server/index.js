'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { randomUUID, createHash } = require('node:crypto');

const { ContentLibrary } = require('./content');
const { RoomRegistry } = require('./room');
const { Matchmaker } = require('./matchmaking');
const db = require('./db');
const accounts = require('./accounts');
const economy = require('./economy');
const billing = require('./billing');
const referrals = require('./referrals');
const antifarm = require('./antifarm');
const rtdn = require('./rtdn');
const features = require('./features');
const metrics = require('./metrics');
const { verifyGoogleIdToken } = require('./google-auth');
const { createLimiter, ipOf, ipAndId } = require('./rate-limit');

// לוגיקת הניסיון והגביעים משותפת לשרת ולטלפון.
let progression = null;
const loadProgression = import('../public/js/profile.mjs')
  .then((mod) => { progression = mod; })
  .catch((err) => console.error('טעינת מודול ההתקדמות נכשלה:', err.message));

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MEDIA_DIR = path.join(__dirname, '..', 'content', 'media');
const CERT_DIR = path.join(__dirname, '..', 'certs');

const content = new ContentLibrary();
const rooms = new RoomRegistry(content, {
  clockMs: Number(process.env.CLOCK_MS || 45_000),
  passLockMs: Number(process.env.PASS_LOCK_MS || 3_000),
});
setInterval(() => rooms.sweep(), 15 * 60 * 1000).unref();
// הלקוח מתשאל כל 1.5 שניות; שמונה שניות של שקט = מי שכבר לא שם
const matchmaker = new Matchmaker(rooms, () => Date.now(), { staleMs: 8_000 });
matchmaker.createBotRoom = (entry) => createBotRoom(entry.userId, {
  autoBot: true, clockMs: economy.ROOMS[entry.roomId]?.clockMs,
});
// כל חדר מדורג שנוצר מהשיבוץ מקבל את ווידג'טי הסליקה שלו (דמי כניסה
// בפתיחת הסידרה, הכרעה בסוף המשחק, החזר בסגירה לפני הכרעה).
matchmaker.onRoomCreated = (room) => {
  attachEconomyHooks(room);
  setTimeout(() => releaseNoShow(room), NO_SHOW_MS).unref();
};
// שובצו, אבל אחד מהם לא הגיע (סגר את האפליקציה): מי שכן הגיע חוזר לתור,
// ושם ימצא יריב אחר או יעבור לבוט, במקום להיתקע בלובי. עוד לא נגבה כלום.
const NO_SHOW_MS = 10_000;
function releaseNoShow(room) {
  if (room.game.phase !== 'lobby' || room.game.cancelled || !room.rankedUsers) return;
  const here = [...room.game.players.values()].filter((p) => p.connected).map((p) => p.userId);
  if (here.length !== 1) return;
  const absent = [...room.rankedUsers].find((id) => id !== here[0]);
  if (absent) matchmaker.cancelMatched(room.code, absent);
}

const app = express();
app.disable('x-powered-by');
// מאחורי הפרוקסי של Render הכתובת האמיתית ב-X-Forwarded-For; בלי זה
// הגבלת הקצב הייתה חוסמת את כל המשתמשים יחד ככתובת אחת.
if (process.env.RENDER_EXTERNAL_URL || process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

// כותרות אבטחה. CSP מתיר רק את עצמנו, כניסת Google, מזהה Play Billing
// (בלי זה Chrome חוסם PaymentRequest) 
// ותמונות חיצוניות (ויקימדיה); בלי eval ובלי סקריפטים מוטבעים.
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' https://accounts.google.com",
      "style-src 'self' 'unsafe-inline' https://accounts.google.com",
      "img-src 'self' data: https:",
      "connect-src 'self' ws: wss: https://accounts.google.com https://play.google.com/billing",
      "frame-src https://accounts.google.com",
      "font-src 'self' data:",
      "media-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=(self)',
  });
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https' || req.secure) {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
app.use(express.json({ limit: '32kb' }));

// הגבלות קצב: כניסה/הרשמה נגד ניחוש סיסמאות ויצירת חשבונות המונית,
// רכישות וחדרים נגד הצפה, בדיקת קודים נגד סריקת קודי חדר/הזמנה.
const authLimiter = createLimiter({ limit: 30, windowMs: 15 * 60 * 1000, keyOf: ipAndId('username') });
const registerLimiter = createLimiter({ limit: 100, windowMs: 60 * 60 * 1000, keyOf: ipOf });
const authIpLimiter = createLimiter({ limit: 100, windowMs: 15 * 60 * 1000, keyOf: ipOf });
const googleLimiter = createLimiter({ limit: 100, windowMs: 15 * 60 * 1000, keyOf: ipOf });
const purchaseLimiter = createLimiter({ limit: 60, windowMs: 15 * 60 * 1000, keyOf: ipOf });
const roomLimiter = createLimiter({ limit: 120, windowMs: 15 * 60 * 1000, keyOf: ipOf });
// תשאול התור הוא כמה בקשות לכל חיפוש, ומאחורי NAT סלולרי יש הרבה שחקנים
const pollLimiter = createLimiter({ limit: 1500, windowMs: 15 * 60 * 1000, keyOf: ipOf });
const codeLimiter = createLimiter({ limit: 120, windowMs: 15 * 60 * 1000, keyOf: ipOf });
// תמונות המשחק המאוחסנות אצלנו (במקום hotlinking לוויקימדיה) — שמות מגובבי
// תוכן, אז אפשר לשמור במטמון הדפדפן לתמיד. לפני הסטטי הכללי כדי שיתפוס קודם.
app.use('/img', express.static(path.join(PUBLIC_DIR, 'img'), { maxAge: '30d', immutable: true }));
// הבית נכנס ישר למשחק האקראי — בלי מסך ביניים. משחק חבר הוא פעולה
// משנית בתוך אותו מסך (?friend=1 או קישור הזמנה עם קוד).
// אותו דף גם לקישורי הזמנה. וואטסאפ וטיקטוק צריכים כתובת תמונה מלאה
// בתוך ה-HTML עצמו, אז היא מוזרקת כאן; הכותרת קבועה ולא מגיעה מהלקוח.
// גרסת נכסים לפי תוכן: ה-HTML תמיד מתאמת מחדש (no-cache), וכל JS/CSS
// מקבל ?v=<hash>. בלי זה TWA/דפדפן עלול להגיש JS/CSS ישנים מהמטמון מול
// HTML חדש אחרי פריסה — בית שבור שרק התקנה מחדש תיקנה (30.12.2026).
function assetVersion() {
  const hash = createHash('sha256');
  for (const dir of ['js', 'css']) {
    for (const name of fs.readdirSync(path.join(PUBLIC_DIR, dir)).sort()) {
      hash.update(name); hash.update(fs.readFileSync(path.join(PUBLIC_DIR, dir, name)));
    }
  }
  hash.update(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest')));
  return hash.digest('hex').slice(0, 12);
}
const ASSET_VERSION = assetVersion();
const versionAssets = (html) => html.replace(
  /((?:href|src)="\/(?:js|css)\/[^"?]+|(?:href)="\/manifest\.webmanifest)"/g,
  `$1?v=${ASSET_VERSION}"`);
const readHtml = (name) => versionAssets(fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8'));
const PLAYER_HTML = readHtml('player.html');
app.get(['/', '/index.html', '/player.html'], (req, res) => {
  const invited = req.query.code || req.query.ref;
  res.set('Cache-Control', 'no-cache, must-revalidate').type('html').send(PLAYER_HTML
    .replaceAll('__BASE__', publicBase(req))
    .replace('__OG_TITLE__', invited ? '⚔️ הוזמנת לדו־קרב תמונות' : 'דו קרב תמונות'));
});
for (const name of ['board.html', 'admin.html', 'privacy.html']) {
  const html = readHtml(name);
  app.get('/' + name, (_req, res) =>
    res.set('Cache-Control', 'no-cache, must-revalidate').type('html').send(html));
}
// JS: גם הייבואים היחסיים מגורסאים, אחרת net.js/auth.mjs יישארו ישנים.
// עם ?v= הנכון — immutable לשנה; בלי גרסה — תמיד לאמת מחדש.
app.get(/^\/js\/([\w.-]+\.(?:js|mjs))$/, (req, res, next) => {
  const file = path.join(PUBLIC_DIR, 'js', req.params[0]);
  if (!fs.existsSync(file)) return next();
  const body = fs.readFileSync(file, 'utf8').replace(
    /(from\s+['"]\.\/[\w.-]+\.(?:js|mjs))(['"])/g, `$1?v=${ASSET_VERSION}$2`);
  res.set('Cache-Control', req.query.v === ASSET_VERSION
    ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
  res.type('js').send(body);
});
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (/\.(?:css|webmanifest)$/.test(filePath)) {
      res.set('Cache-Control', res.req.query.v === ASSET_VERSION
        ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
    } else if (/\.html$/.test(filePath)) {
      res.set('Cache-Control', 'no-cache, must-revalidate');
    }
  },
}));
app.use('/media', express.static(MEDIA_DIR, { maxAge: '1h' }));
// שירות קובץ assetlinks.json לאימות TWA (Express מתעלם מ-dotfiles כברירת מחדל)
app.use('/.well-known', express.static(path.join(PUBLIC_DIR, '.well-known')));

// ממשקים וירטואליים (Docker, VPN, מכונות וירטואליות) — לטלפון אין דרך להגיע
// אליהם, ולכן הם יורדים לתחתית הרשימה ולא נבחרים כל עוד יש חלופה אמיתית.
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|utun|tun|tap|zt|tailscale|wg|awdl|llw)/i;
const PHYSICAL_IFACE = /^(en|eth|wl|wlan|wlp|enp|eno)/i;

/**
 * מדרג כתובת לפי הסיכוי שטלפון באותה רשת Wi-Fi יוכל להגיע אליה.
 * ציון גבוה = מועמדת טובה יותר.
 */
function scoreAddress(name, address) {
  let score = 0;
  if (VIRTUAL_IFACE.test(name)) score -= 100;
  if (PHYSICAL_IFACE.test(name)) score += 10;
  if (address.startsWith('192.168.')) score += 30;
  else if (address.startsWith('10.')) score += 20;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 15;
  if (address.startsWith('169.254.')) score -= 50; // link-local, בלי DHCP
  return score;
}

/** כל כתובות ה-IPv4 החיצוניות, מהמועמדת הסבירה ביותר ומטה. */
function lanAddresses() {
  const found = [];
  let interfaces;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    // Some containers allow listening but prohibit network interface enumeration.
    return found;
  }
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        found.push({ name, address: entry.address, score: scoreAddress(name, entry.address) });
      }
    }
  }
  return found.sort((a, b) => b.score - a.score);
}

/**
 * הכתובת שהטלפונים יקבלו בקוד ה-QR. אפשר לכפות אותה עם HOST_IP כשהניחוש
 * האוטומטי שגוי — מה שקורה בקלות במחשב עם Docker או VPN פעיל.
 */
function lanAddress() {
  if (process.env.HOST_IP) return process.env.HOST_IP;
  return lanAddresses()[0]?.address || 'localhost';
}

// שרתים מתארחים בודקים נתיב כזה כדי לדעת שהשירות עלה
app.get('/healthz', (_req, res) =>
  res.json({ ok: true, rooms: rooms.rooms.size, accounts: db.enabled() }));

// מטריקות פרטיות לבעל המשחק: מצטבר בלבד, כניסת Google שלו בלבד.
// הלקוח שולח Google ID token; השרת מאמת חתימה/תוקף/מייל מאומת ורשימת מורשים.
const adminLimiter = createLimiter({ limit: 30, windowMs: 15 * 60 * 1000, keyOf: ipOf });
app.get('/api/admin/metrics', adminLimiter, async (req, res) => {
  const identity = await verifyGoogleToken(bearer(req));
  if (!identity) return res.status(401).json({ error: 'unauthorized' });
  if (!metrics.adminEmailOk(identity.email)) return res.status(403).json({ error: 'forbidden' });
  if (!db.enabled()) return res.status(503).json({ error: 'db unavailable' });
  try { res.set('Cache-Control', 'no-store'); return res.json(await metrics.collect()); }
  catch (err) { return sendError(res, err); }
});

// ---------------------------------------------------------- חשבונות ו-API

const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null;

/** עוטף נתיב שדורש מסד נתונים ומשתמש מחובר. */
/** שגיאות עם status (אימות קלט, התחברות) מציגות את ההודעה; תקלות לא צפויות (למשל מסד נתונים) לא מדליפות פרטים. */
function sendError(res, err) {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error('שגיאת שרת:', err.message);
  return res.status(err.status || 500).json({ error: 'תקלה זמנית, נסו שוב בעוד רגע' });
}

function withUser(handler) {
  return async (req, res) => {
    if (!db.enabled()) {
      return res.status(503).json({ error: 'חשבונות אינם זמינים כרגע — רק משתמשים רשומים יכולים לשחק' });
    }
    try {
      const user = await accounts.userForToken(bearer(req));
      if (!user) return res.status(401).json({ error: 'צריך להתחבר' });
      await handler(req, res, user);
    } catch (err) {
      sendError(res, err);
    }
  };
}

function guarded(handler) {
  return async (req, res) => {
    if (!db.enabled()) {
      return res.status(503).json({ error: 'חשבונות אינם זמינים כרגע — רק משתמשים רשומים יכולים לשחק' });
    }
    try {
      await handler(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };
}

/** הלקוח שואל מראש אם בכלל להציע הרשמה. */
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const signupFp = (req) => antifarm.signupFingerprint(req.ip, req.headers['user-agent']);
app.get('/api/auth/status', (_req, res) => res.json({ accounts: db.enabled(), googleClientId: GOOGLE_CLIENT_ID || null }));

/** מאמת Google ID token מול מפתחות החתימה של Google (JWKS). */
async function verifyGoogleToken(idToken) {
  try {
    return await verifyGoogleIdToken(idToken, { clientId: GOOGLE_CLIENT_ID });
  } catch {
    return null;
  }
}

function starterProfile(displayName) {
  return economy.grantWelcome(progression.emptyProfile(displayName)).profile;
}

async function accountProfile(user) {
  const stored = await accounts.loadLegacyProfile(user.id, progression.emptyProfile(user.displayName), economy.WELCOME_COINS);
  return economy.withEconomy(stored);
}

const REFERRAL_WARNING = 'קוד ההזמנה לא תקין או לא נמצא, ולכן פרס ההזמנה לא נרשם. אפשר להמשיך לשחק כרגיל.';
/**
 * רושם הפניה ומדווח ללקוח במפורש אם נרשמה. קוד לא תקין לא מפיל הרשמה,
 * אבל גם לא נבלע בשקט: referralRecorded:false + אזהרה בעברית לממשק.
 */
async function referralOutcome(userId, rawCode, { eligible = true } = {}) {
  if (rawCode === undefined || rawCode === null || rawCode === '') return {};
  let recorded = false;
  if (eligible) {
    try { recorded = !!(await referrals.record(userId, rawCode))?.recorded; } catch { recorded = false; }
  }
  return recorded
    ? { referralRecorded: true }
    : { referralRecorded: false, referralWarning: REFERRAL_WARNING };
}

app.post('/api/auth/google', googleLimiter, guarded(async (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'כניסה עם גוגל עדיין לא זמינה' });
  const g = typeof req.body?.credential === 'string' ? await verifyGoogleToken(req.body.credential) : null;
  if (!g) return res.status(401).json({ error: 'האימות מול גוגל נכשל, נסו שוב' });
  const { user, created } = await accounts.loginWithGoogle(g, starterProfile, { signupFingerprint: signupFp(req) });
  const referral = await referralOutcome(user.id, req.body?.referralCode, { eligible: created });
  const token = await accounts.createSession(user.id);
  const profile = await accountProfile(user);
  res.json({ token, user, profile, ...referral });
}));

// ההגדרות הציבוריות של מנגנון הגביעים והמטבעות — כרטיסי החדרים, הליגות
// וחבילת הפתיחה. חדרים בלי ערכים מפורסמים מסומנים available:false.
app.get('/api/economy', (_req, res) => {
  res.json({ ...economy.publicConfig(), accounts: db.enabled(), billing: billing.publicConfig() });
});

app.post('/api/auth/register', registerLimiter, guarded(async (req, res) => {
  const user = await accounts.register(req.body || {}, starterProfile, { signupFingerprint: signupFp(req) });
  const referral = await referralOutcome(user.id, req.body?.referralCode);
  const token = await accounts.createSession(user.id);
  const profile = await accountProfile(user);
  res.json({ token, user, profile, ...referral });
}));

app.post('/api/auth/login', authIpLimiter, authLimiter, guarded(async (req, res) => {
  const user = await accounts.login(req.body || {});
  const token = await accounts.createSession(user.id);
  const profile = await accountProfile(user);
  res.json({ token, user, profile });
}));

app.post('/api/auth/logout', guarded(async (req, res) => {
  await accounts.endSession(bearer(req));
  res.json({ ok: true });
}));

app.get('/api/me', withUser(async (_req, res, user) => {
  const profile = await accountProfile(user);
  res.json({ user, profile });
}));

app.get('/api/referral/:code', codeLimiter, guarded(async (req, res) => {
  const out = await referrals.inviterForCode(req.params.code);
  if (!out) return res.status(404).json({ error: 'קוד הזמנה לא נמצא' });
  res.json(out);
}));
app.get('/api/me/referral', withUser(async (req, res, user) => {
  const st = await referrals.status(user.id);
  res.json({ ...st, link: `${publicBase(req)}/?ref=${st.code}` });
}));
app.get('/api/me/features', withUser(async (_req, res, user) => {
  const profile = await accountProfile(user);
  let friendsOnline = [], friendBoard = [];
  try {
    const rows = await db.query(`SELECT DISTINCT u.display_name, (p.data->>'trophyPoints')::int AS trophies,
      EXISTS (SELECT 1 FROM sessions s WHERE s.user_id=u.id AND s.last_seen > now() - interval '5 minutes') AS online
      FROM referrals r JOIN users u ON u.id = CASE WHEN r.inviter_id=$1 THEN r.invitee_id ELSE r.inviter_id END
      LEFT JOIN profiles p ON p.user_id=u.id WHERE r.inviter_id=$1 OR r.invitee_id=$1 ORDER BY trophies DESC NULLS LAST LIMIT 20`, [user.id]);
    friendBoard = rows.rows.map(r => ({ name: r.display_name, trophies: r.trophies | 0, online: !!r.online }));
    friendsOnline = friendBoard.filter(f => f.online).map(f => f.name);
  } catch {}
  const en = economy.energyState(profile);
  res.json({ ...features.status(profile, { categories: content.list(), friendsOnline, energy: en.energy, energyMax: economy.ENERGY_MAX || 6 }), friendBoard });
}));
app.post('/api/me/missions/claim', withUser(async (req, res, user) => {
  const out = await accounts.mutateProfile(user.id, (p) => ({ ...features.claimMission(p, String(req.body?.id || '')), profile: p }));
  if (!out?.ok) return res.status(409).json({ error: 'המשימה עדיין לא הושלמה או כבר נאספה', reason: out?.reason });
  res.json({ reward: out.reward, profile: economy.withEconomy(out.profile) });
}));
app.post('/api/me/tutorial-done', withUser(async (_req, res, user) => {
  await accounts.mutateProfile(user.id, (p) => { p.tutorialDone = true; return { ok: true, profile: p }; });
  res.json({ ok: true });
}));

// מחיקת חשבון לפי בקשת המשתמש עצמו (Play דורש נתיב מחיקה זמין).
// פרס יומי: פעם ביום (שעון ישראל), נאכף בשרת בפעולה אטומית אחת.
app.post('/api/me/daily', withUser(async (_req, res, user) => {
  await accounts.grantWelcomeOnce(user.id, economy.WELCOME_COINS);
  const day = economy.todayKey();
  const out = await accounts.claimDaily(user.id, day, economy.dailyClaim);
  if (!out) return res.status(409).json({ error: 'כבר קיבלת היום, חוזרים מחר', claimed: false, day });
  res.json({ claimed: true, amount: out.coins, gems: out.gems, streak: out.streak, coins: out.profile.coins, day, profile: economy.withEconomy(out.profile) });
}));

// חנות: אנרגיה ומטבעות בקריסטלים, כרטיסים במטבעות. הקנייה אטומית בשרת.
app.post('/api/me/store/buy', withUser(async (req, res, user) => {
  await accounts.grantWelcomeOnce(user.id, economy.WELCOME_COINS);
  const itemId = String(req.body?.itemId || '');
  if (!Object.hasOwn(economy.STORE, itemId)) return res.status(400).json({ error: 'פריט לא מוכר' });
  const out = await accounts.mutateProfile(user.id, (p) => economy.buyItem(p, itemId));
  if (!out) return res.status(404).json({ error: 'אין פרופיל' });
  if (!out.ok) {
    const what = out.reason === 'insufficient-gems' ? 'קריסטלים' : 'מטבעות';
    return res.status(402).json({ error: `אין מספיק ${what}`, reason: out.reason });
  }
  res.json({ bought: itemId, profile: economy.withEconomy(out.profile) });
}));

// קניית מטבעות דרך Google Play Billing. כבוי עד שמוגדרים מפתחות Play בשרת.
app.post('/api/me/purchase', purchaseLimiter, withUser(async (req, res, user) => {
  // תקינות קודם לזמינות: מוצר חסר/לא מוכר/legacy או טוקן חסר הם 400
  // גם כשהרכישות כבויות; רק בקשה תקינה מקבלת 503 כשהחיוב כבוי.
  const productId = typeof req.body?.productId === 'string' ? req.body.productId : '';
  const token = typeof req.body?.purchaseToken === 'string' ? req.body.purchaseToken : '';
  const pack = billing.sellablePack(productId);
  if (!pack || token.length < 10 || token.length > 4096) return res.status(400).json({ error: 'בקשת רכישה לא תקינה' });
  if (!billing.enabled()) return res.status(503).json({ error: 'רכישות לא זמינות כרגע' });
  const owner = await accounts.purchaseOwner(token);
  if (owner && owner !== user.id) return res.status(409).json({ error: 'הרכישה הזו שייכת לחשבון אחר' });
  const priorState = await accounts.purchaseState(token);
  if (priorState?.refunded) return res.status(409).json({ error: 'הרכישה הוחזרה ולא ניתן לזכות אותה', reason: 'refunded' });
  const check = await billing.verify(productId, token, { reportState: true });
  if (!check.ok) return res.status(check.reason === 'play-error' ? 502 : 400).json({ error: 'לא הצלחנו לאמת את הרכישה', reason: check.reason });
  // A consumed Play purchase is only a successful retry if it is in our ledger.
  if (check.consumed && (owner || await accounts.purchaseOwner(token)) !== user.id) {
    return res.status(409).json({ error: 'הרכישה כבר נוצלה', reason: 'already-consumed' });
  }
  await accounts.grantWelcomeOnce(user.id, economy.WELCOME_COINS);
  const credited = await accounts.creditPurchase(user.id, { token, productId, orderId: check.orderId, coins: pack.coins || 0, energy: pack.energy || 0, gems: pack.gems || 0 });
  if (!credited && (await accounts.purchaseOwner(token)) !== user.id) {
    return res.status(409).json({ error: 'לא ניתן לשייך את הרכישה לחשבון הזה' });
  }
  let consumed = check.consumed;
  if (!consumed) {
    try { await billing.consume(productId, token); consumed = true; }
    catch {
      console.error('צריכת רכישה נכשלה; מאשרים כדי שלא תוחזר אחרי 3 ימים');
      if (!check.acknowledged) await billing.acknowledge(productId, token).catch(() => {});
    }
  }
  let firstBonus = 0;
  if (credited) firstBonus = await accounts.grantFirstPurchaseBonus(user.id, token, features.FIRST_PURCHASE_BONUS_COINS);
  const profile = await accounts.getProfile(user.id);
  const en = economy.energyState(profile);
  res.json({ credited: !!credited, consumed, gems: profile?.gems | 0, gemsAdded: credited ? (pack.gems || 0) : 0, coins: profile?.coins | 0, amount: credited ? (pack.coins || 0) : 0, energyAdded: credited ? (pack.energy || 0) : 0, firstPurchaseBonusCoins: firstBonus, energy: en.energy, energyNextInMs: en.nextInMs });
}));

// התראות Play (החזר/chargeback) דרך Pub/Sub push מאומת OIDC.
app.post('/api/play/rtdn', purchaseLimiter, (req, res) => {
  if (!db.enabled()) return res.status(503).json({ error: 'db unavailable' });
  return rtdn.handler(req, res);
});

app.delete('/api/me', withUser(async (req, res, user) => {
  // מחיקה בלתי הפיכה דורשת אישור מפורש בגוף הבקשה, לא רק טוקן מושב
  if (req.body?.confirm !== 'DELETE') return res.status(400).json({ error: 'נדרש אישור מחיקה מפורש' });
  await accounts.deleteUser(user.id);
  res.json({ ok: true });
}));

/**
 * הלקוח מדווח על הסיבוב, אז השרת לא סומך על המספרים: ערכים מנורמלים
 * וחסומים כדי שאי אפשר לנפח ניסיון או לשים זמן שלילי בטבלה.
 */
function sanitizeRound(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const int = (v, max) => Math.min(max, Math.max(0, Math.floor(Number(v)) || 0));
  const correct = int(r.correct, 60);
  const fastest = Number(r.fastestMs);
  return {
    ...r,
    won: r.won === true,
    correct,
    passes: int(r.passes, 60),
    bestStreak: Math.min(correct, int(r.bestStreak, 60)),
    fastestMs: Number.isFinite(fastest) && fastest >= 100 && fastest <= 120000 ? Math.round(fastest) : null,
    clockLeftMs: int(r.clockLeftMs, 120000),
    totalMs: int(r.totalMs, 300000),
    totalAnswers: int(r.totalAnswers, 120),
    categoryId: typeof r.categoryId === 'string' ? r.categoryId.slice(0, 64) : undefined,
  };
}

const DUEL_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
function duelKeyOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  return typeof raw === 'string' && DUEL_KEY_RE.test(raw) ? raw : false;
}

/**
 * רושם סיבוב אחד (היסטוריה + XP) פעם אחת לכל משתמש ו-duelId. גם סליקת
 * השרת בסוף משחק וגם דיווח הלקוח עוברים כאן, אז מי שדיווח ראשון קובע
 * והשני מקבל duplicate עם התגמול המקורי — בלי XP כפול ובלי שורת
 * היסטוריה כפולה. בלי duelId (לקוח ישן) נשמרת ההתנהגות הקודמת.
 */
async function recordRoundOnce(user, rawRound, { opponentName = null, categoryName = null, duelKey = null } = {}) {
  const round = sanitizeRound(rawRound);
  await accountProfile(user);
  const outcome = await accounts.applyDuelOnce(user.id, {
    duelKey,
    opponentName: typeof opponentName === 'string' ? opponentName.slice(0, 24) : null,
    category: typeof categoryName === 'string' ? categoryName.slice(0, 64) : null,
    won: round.won,
    correct: round.correct,
    passes: round.passes,
    bestStreak: round.bestStreak,
    fastestMs: round.fastestMs,
    clockLeftMs: round.clockLeftMs,
  }, (before) => {
    // Older server-side profiles may predate this version flag; keep the
    // stored wallet fields while using the current normalizer.
    const current = { ...before, version: progression.emptyProfile(user.displayName).version };
    const applied = progression.applyRound(current, round);
    const bests = progression.personalBests(current, round);
    const unlocked = applied.unlocked.map((t) => ({ id: t.id, icon: t.icon, name: t.name, desc: t.desc }));
    return {
      ...applied,
      bests,
      unlocked,
      reward: {
        xpGained: applied.xpGained,
        levelUp: applied.levelAfter > applied.levelBefore,
        unlocked,
        bests,
      },
    };
  });
  if (!outcome) return null;
  const reward = outcome.reward || { xpGained: outcome.xpGained, levelUp: false, unlocked: [], bests: [] };
  return {
    duplicate: !!outcome.duplicate,
    profile: economy.withEconomy(outcome.profile),
    xpGained: reward.xpGained ?? outcome.xpGained ?? 0,
    levelUp: !!reward.levelUp,
    unlocked: reward.unlocked || [],
    bests: reward.bests || [],
  };
}

/**
 * מקפל דו־קרב לפרופיל בצד השרת. ההכרעה נעשית כאן ולא בטלפון, כדי שטבלת
 * השיאים לא תיבנה על מספרים שהלקוח שלח על עצמו.
 */
app.post('/api/me/duel', withUser(async (req, res, user) => {
  // תוצאות נרשמות רק בשרת מהמשחק עצמו. דיווח לקוח אינו יוצר XP/היסטוריה;
  // הוא רק מחזיר את התגמול המקורי של סיבוב שכבר נרשם בשרת.
  const duelKey = duelKeyOf(req.body?.duelId ?? req.body?.round?.duelId);
  if (!duelKey) return res.status(400).json({ error: 'מזהה דו־קרב לא תקין' });
  if (!await accounts.findDuel(user.id, duelKey)) {
    return res.status(403).json({ error: 'הסיבוב לא נרשם בשרת' });
  }
  const outcome = await recordRoundOnce(user, req.body?.round, {
    opponentName: req.body?.opponentName, categoryName: req.body?.categoryName, duelKey,
  });
  if (!outcome) return res.status(404).json({ error: 'אין פרופיל' });
  res.json(outcome);
}));

app.get('/api/me/history', withUser(async (req, res, user) => {
  res.json({ duels: await accounts.history(user.id, Number(req.query.limit) || 30) });
}));

app.get('/api/events/:id/board', codeLimiter, guarded(async (req, res) => {
  const w = economy.eventWindow(req.params.id);
  if (!w) return res.status(404).json({ error: 'אירוע לא מוכר' });
  res.json({ cycleId: w.cycleId, active: w.active, players: db.enabled() ? await accounts.eventBoard(w.cycleId) : [] });
}));

app.get('/api/leaderboard', codeLimiter, guarded(async (req, res) => {
  const by = req.query.by === 'xp' ? 'xp' : 'trophies';
  res.json({ by, players: await accounts.leaderboard(Number(req.query.limit) || 25, by) });
}));

app.get('/api/categories', (_req, res) => res.json(content.list()));

const REGISTERED_ONLY = 'רק משתמשים רשומים יכולים לשחק — הירשמו או התחברו';

/** מחזיר משתמש מחובר או שולח שגיאה בעברית ומחזיר null. */
async function requireRegistered(req, res) {
  if (!db.enabled()) { res.status(503).json({ error: REGISTERED_ONLY }); return null; }
  const user = await accounts.userForToken(bearer(req));
  if (!user) { res.status(401).json({ error: REGISTERED_ONLY }); return null; }
  return user;
}

/** בודק חדר מדורג: קיים, פתוח, לא נעול, ויתרה שמכסה כניסה. מחזיר הודעת שגיאה או null. */
async function roomEntryError(user, roomId, { allowEvent = true } = {}) {
  const room = Object.hasOwn(economy.ROOMS, roomId) ? economy.ROOMS[roomId] : null;
  if (!room) return [400, 'חדר לא מוכר'];
  if (room.event && !allowEvent) return [400, 'משחק חבר מתקיים בחדר גביעים, לא באירוע'];
  if (!economy.roomAvailable(roomId)) return [409, room.event ? 'האירוע סגור כרגע' : 'החדר סגור כרגע'];
  await accounts.grantWelcomeOnce(user.id, economy.WELCOME_COINS);
  const profile = economy.withEconomy(
    await accounts.getProfile(user.id) || progression.emptyProfile(user.displayName),
  );
  if (!economy.roomUnlocked(roomId, profile.highestTrophyPoints)) {
    return [403, 'החדר נעול — חסרים גביעים כדי לפתוח אותו'];
  }
  if (profile.energy < economy.RANKED_ENERGY_COST) {
    return [403, `צריך ${economy.RANKED_ENERGY_COST} ברקים ⚡ למשחק — ברק חוזר כל 15 דקות`];
  }
  if ((profile.tickets | 0) < (room.entryTickets || 0)) {
    return [403, 'אין כרטיס אירוע, אפשר לקנות בחנות'];
  }
  if (profile.coins < room.entryCoins) return [403, 'אין מספיק מטבעות לדמי הכניסה'];
  return null;
}

// משחק אקראי (המסך הראשי): שיבוץ מול יריב אקראי בחדר מדורג.
// רק רשומים, ואין יותר משחק חינם בלי חדר.
app.post('/api/quickmatch', roomLimiter, async (req, res) => {
  const roomId = req.body?.roomId || null;
  if (!roomId) return res.status(400).json({ error: 'בחרו חדר למשחק' });
  try {
    const user = await requireRegistered(req, res);
    if (!user) return;
    const err = await roomEntryError(user, roomId);
    if (err) return res.status(err[0]).json({ error: err[1] });
    // במדורג הקטגוריה אקראית לכל סיבוב; בחירה של השחקן לא נשמרת
    return res.json(matchmaker.join({ name: user.displayName, categoryId: null, roomId, userId: user.id }));
  } catch (err) {
    return sendError(res, err);
  }
});

app.get('/api/quickmatch/:ticket', pollLimiter, async (req, res) => {
  try {
    const user = await requireRegistered(req, res); if (!user) return;
    const entry = matchmaker.tickets.get(req.params.ticket);
    if (!entry || entry.userId !== user.id) return res.status(404).json({ error: 'הכרטיס לא נמצא או שפג תוקפו' });
    const out = matchmaker.status(req.params.ticket);
    if (!out) return res.status(404).json({ error: 'הכרטיס לא נמצא או שפג תוקפו' });
    res.json(out);
  } catch (err) { return sendError(res, err); }
});

app.delete('/api/quickmatch/:ticket', roomLimiter, async (req, res) => {
  try {
    const user = await requireRegistered(req, res); if (!user) return;
    const entry = matchmaker.tickets.get(req.params.ticket);
    if (entry && entry.userId === user.id) matchmaker.leave(req.params.ticket);
    res.json({ ok: true });
  } catch (err) { return sendError(res, err); }
});

// משחק אימון מול בוט: מסומן בבירור, לא מדורג, בלי גביעים/מטבעות/ברקים.
// autoBot: הגיע מחיפוש שלא מצא יריב, ולכן מתחיל לבד כשהשחקן מתחבר.
function createBotRoom(userId, { autoBot = false, clockMs } = {}) {
  const room = rooms.create({ mode: 'duel', quick: false, friend: false, bot: true, ranked: null, randomCategories: true,
    ...(clockMs ? { clockMs } : {}) });
  room.hostUserId = userId;
  room.autoBot = autoBot;
  room.game.addPlayer({ name: '🤖 בוט אימון', categoryId: null, bot: true });
  return room;
}
app.post('/api/botmatch', roomLimiter, async (req, res) => {
  try {
    const user = await requireRegistered(req, res);
    if (!user) return;
    const room = createBotRoom(user.id);
    return res.json({ code: room.code, bot: true, ranked: null });
  } catch (err) { return sendError(res, err); }
});

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/**
 * הכתובת שהפלטפורמה המתארחת מפרסמת, כשיש כזו. משמשת גם כשאין בקשה בהישג יד
 * — למשל בהודעת העלייה, שאחרת הייתה מדווחת על כתובת פנימית של הקונטיינר.
 */
function hostedUrl() {
  const url = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  return url ? url.replace(/\/+$/, '') : null;
}

/**
 * הבסיס שממנו נבנים הקישורים שנשלחים ליריב, לפי סדר עדיפות:
 * PUBLIC_URL מפורש ← הכתובת שדרכה הגיעה הבקשה ← כתובת הפלטפורמה ← ה-LAN.
 *
 * כשהמשחק רץ מאחורי מנהרה או על שרת מתארח, הכתובת שהיריב צריך אינה כתובת
 * ה-LAN — והיא כן מופיעה בכותרות הבקשה, ולכן הדבר עובד בלי הגדרה כלשהי.
 */
function publicBase(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');

  // מאחורי מנהרה או שרת מתארח, הכתובת הנכונה היא זו שדרכה הגיעה הבקשה —
  // כך זה עובד בלי להגדיר כלום. localhost הוא היוצא מהכלל: קישור כזה
  // חסר ערך למי שמקבל אותו, ולכן שם נופלים לכתובת ה-LAN.
  const host = req?.headers?.host;
  // כותרת Host נשלטת על ידי הלקוח: בלי רשימת היתר אפשר לייצר קישורי
  // הזמנה לדומיין זר (פישינג). מותרים רק הדומיין המתארח, onrender,
  // localhost וכתובות LAN פרטיות לפיתוח.
  const hostname = String(host || '').split(':')[0].toLowerCase();
  const hostedHost = (() => { try { return new URL(hostedUrl() || '').hostname; } catch { return null; } })();
  const extraHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const allowedHost = hostname === hostedHost
    || extraHosts.includes(hostname)
    || hostname.endsWith('.onrender.com')
    || hostname.endsWith('.trycloudflare.com')
    || /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);
  if (host && !LOCAL_HOST.test(host) && allowedHost) {
    const forwarded = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = forwarded === 'https' || req.secure ? 'https' : 'http';
    return `${proto}://${host}`;
  }

  // אין בקשה להסיק ממנה (הודעת העלייה), אבל הפלטפורמה מפרסמת כתובת
  return hostedUrl() || `${secure ? 'https' : 'http'}://${lanAddress()}:${PORT}`;
}

const joinUrl = (code, req) => `${publicBase(req)}/player.html?code=${code}`;

// משחק חבר: הזמנה עם קוד, אבל לא חינם ועם גביעים — אותם דמי כניסה
// (מטבעות + 2 ברקים) ואותה סליקת גביעים כמו החדר המדורג שנבחר.
// הקטגוריה נשארת בבחירת השחקנים. רק רשומים יכולים לפתוח או להצטרף.
// מצב board הוא המשחק הקבוצתי המוסתר, אבל גם הוא לא עוקף הרשמה:
// כשחשבונות זמינים, אורח שפותח חדר board מקבל 401 כמו בכל משחק.
app.post('/api/rooms', roomLimiter, async (req, res) => {
  const config = req.body?.config || {};
  if (config.mode === 'board') {
    try {
      // בלי מסד נתונים אין חשבונות בכלל (פיתוח מקומי); האכיפה חלה
      // כשהחשבונות זמינים, כמו בהצטרפות ב-WebSocket.
      const user = db.enabled() ? await requireRegistered(req, res) : null;
      if (db.enabled() && !user) return;
      const clamp = (v, lo, hi, dflt) => Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.floor(Number(v)))) : dflt;
      const room = rooms.create({ mode: 'board', ranked: null, quick: false,
        clockMs: clamp(config.clockMs, 1000, 120000, 45000),
        gridSize: clamp(config.gridSize, 4, 9, undefined) });
      room.hostUserId = user?.id || null;
      return res.json({ code: room.code, joinUrl: joinUrl(room.code, req) });
    } catch (err) {
      return sendError(res, err);
    }
  }
  try {
    const user = await requireRegistered(req, res);
    if (!user) return;
    const roomId = req.body?.roomId || config.roomId || null;
    if (!roomId) return res.status(400).json({ error: 'בחרו חדר למשחק החבר' });
    const err = await roomEntryError(user, roomId, { allowEvent: false });
    if (err) return res.status(err[0]).json({ error: err[1] });
    const room = rooms.create({
      mode: 'duel', quick: false, friend: true,
      ranked: { roomId }, randomCategories: false,
    });
    room.hostUserId = user.id;
    attachEconomyHooks(room);
    return res.json({ code: room.code, joinUrl: joinUrl(room.code, req), roomId, friend: true });
  } catch (err) {
    return sendError(res, err);
  }
});

const roomParticipant = (room, userId) => !db.enabled() || (!!userId && (room.hostUserId === userId
  || room.rankedUsers?.has(userId)
  || [...room.game.players.values()].some((p) => p.userId === userId)));
app.get('/api/rooms/:code', codeLimiter, async (req, res) => {
  try {
    let userId = null;
    if (db.enabled()) { const user = await requireRegistered(req, res); if (!user) return; userId = user.id; }
    const room = rooms.get(req.params.code);
    if (!room) return res.status(404).json({ error: 'חדר לא נמצא' });
    res.json({
      code: room.code, phase: room.game.phase, players: room.game.players.size,
      resumable: room.game._seriesActive() && [...room.game.players.values()].some((p) => p.userId && p.userId === userId),
      ranked: room.game.ranked, friend: !!room.game.friend, joinUrl: joinUrl(room.code, req),
    });
  } catch (err) { return sendError(res, err); }
});

app.get('/api/rooms/:code/qr.svg', codeLimiter, async (req, res) => {
  try {
    const user = db.enabled() ? await requireRegistered(req, res) : { id: null }; if (!user) return;
    const room = rooms.get(req.params.code);
    if (!room || !roomParticipant(room, user.id)) return res.status(404).end();
    const svg = await QRCode.toString(joinUrl(room.code, req), { type: 'svg', margin: 1, width: 320 });
    res.type('image/svg+xml').send(svg);
  } catch (err) { return sendError(res, err); }
});

app.get('/api/rooms/:code/report', codeLimiter, async (req, res) => {
  try {
    const user = db.enabled() ? await requireRegistered(req, res) : { id: null }; if (!user) return;
    const room = rooms.get(req.params.code);
    if (!room || !roomParticipant(room, user.id)) return res.status(404).json({ error: 'חדר לא נמצא' });
    res.json(room.game.report());
  } catch (err) { return sendError(res, err); }
});

// בקשה פגומה (למשל JSON שבור) מקבלת תשובת JSON קצרה ולא דף שגיאה עם נתיבי קבצים
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status < 500 ? 'בקשה לא תקינה' : 'שגיאת שרת' });
});

/**
 * הדפדפן נותן גישה למיקרופון רק בהקשר מאובטח, ו-http://192.168.x.x אינו כזה.
 * לכן אם קיימת תעודה מקומית (npm run cert) מרימים HTTPS — אחרת HTTP רגיל,
 * שמספיק לפיתוח ב-localhost ולמשחק עם הקלדה במקום דיבור.
 */
function createServer() {
  const key = path.join(CERT_DIR, 'key.pem');
  const cert = path.join(CERT_DIR, 'cert.pem');
  if (process.env.HTTP_ONLY !== '1' && fs.existsSync(key) && fs.existsSync(cert)) {
    return {
      server: https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, app),
      secure: true,
    };
  }
  return { server: http.createServer(app), secure: false };
}

const { server, secure } = createServer();
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 16 * 1024,
  // דפדפן זר לא יכול לפתוח WebSocket בשם המשתמש: Origin חייב להתאים ל-Host
  verifyClient: ({ origin, req }, done) => {
    if (!origin) return done(true); // לקוחות לא־דפדפניים (בדיקות)
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const host = String(req.headers.host || '').toLowerCase();
      const local = LOCAL_HOST.test(originHost) && LOCAL_HOST.test(host);
      return done(local || originHost === host, 403, 'origin not allowed');
    } catch {
      return done(false, 403, 'origin not allowed');
    }
  },
});

/** פעולות שהלקוח יכול לבקש, ומי מורשה לבקש אותן. */
const ACTIONS = {
  start: (room, ws, msg) => room.game.mode === 'duel'
    ? room.game.requestReady(ws.playerId, 'start', msg.epoch) : room.game.start(),
  challenge: (room, ws, msg) => room.game.challenge(ws.playerId, msg.defenderId),
  pass: (room, ws) => room.game.pass(ws.playerId),
  decide: (room, ws, msg) => room.game.decide(ws.playerId, msg.choice),
  rematch: (room, ws, msg) => room.game.requestReady(ws.playerId, 'rematch', msg.epoch),
  newmatch: (room, ws, msg) => {
    if (room.entryCharged) throw new Error('ממתינים לעדכון יתרות המשחק הקודם');
    return room.game.requestReady(ws.playerId, 'newmatch', msg.epoch, msg.categoryId || null);
  },
  resume: (room, ws, msg) => room.game.requestReady(ws.playerId, 'resume', msg.epoch),
  surrender: (room, ws) => room.game.surrender(ws.playerId),
  leave: (room, ws) => room.game.leave(ws.playerId),
  answer: (room, ws, msg) => room.game.submitText(ws.playerId, String(msg.text || '').slice(0, 300)),
  speech: (room, ws, msg) => room.game.speech(ws.playerId, String(msg.transcript || '').slice(0, 300), !!msg.isFinal, false,
    Array.isArray(msg.alternatives) ? msg.alternatives.slice(0, 4).map((a) => String(a).slice(0, 300)) : []),
};
const PLAYER_ONLY = new Set(['resume', 'challenge', 'pass', 'decide', 'answer', 'speech', 'rematch', 'newmatch', 'surrender', 'leave']);
// start בדו־קרב רק ממתמודד; במצב לוח מסך הלוח (המארח) מתחיל.
const startAllowed = (room, ws) => room.game.mode === 'duel' ? !!ws.playerId : !!ws.isBoardHost;

wss.on('connection', (ws) => {
  if (wss.clients.size > 2000) { ws.close(1013, 'server busy'); return; }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.msgWindowStart = Date.now();
  ws.msgCount = 0;

  ws.on('message', (raw) => {
    // תקרת הודעות לחיבור: תמלול חי הוא כמה הודעות בשנייה, לא מאות
    const nowMs = Date.now();
    if (nowMs - ws.msgWindowStart > 60_000) { ws.msgWindowStart = nowMs; ws.msgCount = 0; }
    if (++ws.msgCount > 900) { ws.close(1008, 'too many messages'); return; }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { t: 'error', message: 'הודעה לא תקינה' });
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return send(ws, { t: 'error', message: 'הודעה לא תקינה' });
    }
    if (msg.t === 'hello') {
      if (ws.room || ws.joinPending) return;
      ws.joinPending = true;
      handleHello(ws, msg).catch((err) => {
        ws.helloFails = (ws.helloFails || 0) + 1;
        send(ws, { t: 'error', message: err.message || 'הצטרפות נכשלה', fatal: true });
        if (ws.helloFails >= 5) ws.close(1008, 'too many failed joins');
      }).finally(() => { ws.joinPending = false; });
      return;
    }

    const room = ws.room;
    if (!room) return send(ws, { t: 'error', message: 'לא מחוברים לחדר' });

    const action = Object.hasOwn(ACTIONS, msg.t) ? ACTIONS[msg.t] : null;
    if (!action) return send(ws, { t: 'error', message: `פעולה לא מוכרת: ${msg.t}` });
    if (PLAYER_ONLY.has(msg.t) && !ws.playerId) {
      return send(ws, { t: 'error', message: 'רק מתמודד יכול לבצע את הפעולה הזו' });
    }
    if (msg.t === 'start' && !startAllowed(room, ws)) {
      return send(ws, { t: 'error', message: 'רק מתמודד יכול להתחיל את המשחק' });
    }

    try {
      action(room, ws, msg);
    } catch (err) {
      send(ws, { t: 'error', message: err.message });
    }
  });

  ws.on('close', () => {
    if (ws.room) ws.room.detach(ws);
  });
});

// -------------------------------------------------- סליקת משחקים מדורגים
//
// הווים האלה מחוברים לכל חדר מדורג שנוצר מהשיבוץ:
//  - seriesStart: גביית דמי הכניסה משני המתמודדים.
//  - matchEnd:    הכרעת המטבעות והגביעים לפי התוצאה.
//  - dispose:     החזר דמי כניסה אם החדר נסגר בלי הכרעה.
//
// עקרון הבטיחות: אם הגבייה או הסליקה לא יכולות להתבצע במלואן (ערך
// חסר בקונפיגורציה, שחקן בלי חשבון, כיסוי חסר) — לא זז אף מטבע ואף
// גביע, והמשחק יורד למצב ידידות בלי תשלום במקום לסלק חצי דרך.

function broadcastEconomy(room) {
  try { room.broadcastState(); } catch (err) { console.error('שידור סליקה נכשל:', err.message); }
}

function downgradeRanked(room, reason) {
  console.warn(`חדר ${room.code} ירד למשחק ידידות: ${reason}`);
  room.game.ranked = null;
  room.game.settlement = { settled: false, reason };
}

function refundProfiles(profiles, receipt) {
  const { coins, energy, tickets } = receipt.cost;
  return {
    state: 'refunded',
    updates: [...profiles].map(([id, raw]) => {
      const p = economy.withEconomy(raw);
      return [id, { ...p, coins: p.coins + coins, energy: p.energy + energy, tickets: p.tickets + tickets }];
    }),
  };
}

async function chargeSeriesEntries(room) {
  const game = room.game;
  if (!game.ranked || room.entryCharged) return;
  const roomId = game.ranked.roomId;
  const players = [...game.players.values()];
  const userIds = players.map(p => p.userId);
  if (userIds.length !== 2 || userIds.some(id => !id)) return downgradeRanked(room, 'ranked-requires-accounts');
  const rules = economy.ROOMS[roomId];
  const cost = { coins: rules.entryCoins, energy: economy.RANKED_ENERGY_COST, tickets: rules.entryTickets || 0 };
  const id = randomUUID();
  try {
    for (const userId of userIds) await accounts.grantWelcomeOnce(userId, economy.WELCOME_COINS);
    const outcome = await accounts.openRankedEntry(id, userIds, cost, profiles => {
      const updates = [];
      for (const [userId, profile] of profiles) {
        const res = economy.chargeEntry(profile, roomId);
        if (!res.ok) return { failed: res.reason };
        updates.push([userId, res.profile]);
      }
      return { updates };
    });
    if (!outcome) return downgradeRanked(room, 'ranked-requires-accounts');
    if (outcome.failed) return downgradeRanked(room, `entry-failed:${outcome.failed}`);
    room.pendingRankedRefund = false;
    room.entryCharged = { id, roomId, userIds };
    broadcastEconomy(room);
  } catch (err) {
    console.error('גביית דמי כניסה נכשלה:', err.message);
    downgradeRanked(room, 'entry-error');
  }
}

/**
 * בסליקת משחק השרת עצמו רושם היסטוריה ו-XP לשני השחקנים על כל סיבובי
 * המשחק, מהנתונים שבידיו — לא מחכים לדיווח הלקוח שעלול לא להגיע
 * (ניתוק, סגירת לשונית). הדיווח של הלקוח על אותו duelId מתמזג בלי
 * כפילות דרך recordRoundOnce.
 */
async function recordSettlementHistory(room) {
  if (!db.enabled()) return;
  const game = room.game;
  const players = [...game.players.values()];
  for (const result of game.history) {
    if (!result.duelId || !result.perPlayer) continue;
    for (const player of players) {
      const mine = result.perPlayer[player.id];
      if (!player.userId || !mine) continue;
      const opponent = players.find((p) => p.id !== player.id);
      try {
        await recordRoundOnce(
          { id: player.userId, displayName: player.name },
          {
            won: result.winnerId === player.id,
            correct: mine.correct,
            passes: mine.passes,
            bestStreak: mine.bestStreak,
            fastestMs: mine.fastestMs,
            clockLeftMs: result.clocks?.[player.id] ?? 0,
            totalMs: mine.totalMs,
            totalAnswers: (result.rounds || []).filter((r) => r.outcome === 'correct').length,
            categoryId: result.categoryId,
          },
          { opponentName: opponent?.name || null, categoryName: result.categoryName, duelKey: result.duelId },
        );
      } catch (err) {
        console.error('רישום היסטוריה בסליקה נכשל:', err.message);
      }
    }
  }
}

async function settleSeriesMatch(room, { winnerId, loserId }, attempt = 0) {
  const game = room.game;
  const entry = room.entryCharged;
  if (room.pendingRankedRefund) return;
  if (!entry) {
    // אין דמי כניסה לסלק (ירד לידידות), אבל ההיסטוריה וה-XP עדיין
    // נרשמים בשרת — דיווח הלקוח יתמזג בלי כפילות.
    await recordSettlementHistory(room);
    return;
  }
  const { id, roomId, userIds } = entry;
  const winner = game.players.get(winnerId);
  const loser = game.players.get(loserId);
  try {
    const outcome = await accounts.closeRankedEntry(id, userIds, (profiles, receipt) => {
      const winnerProfile = profiles.get(winner?.userId);
      const loserProfile = profiles.get(loser?.userId);
      if (!winnerProfile || !loserProfile) return refundProfiles(profiles, receipt);
      const result = economy.settleMatch(roomId, winnerProfile, loserProfile, { winnerId: winner.userId, loserId: loser.userId });
      if (!result.settled) return { ...refundProfiles(profiles, receipt), result };
      return {
        result, state: 'settled',
        updates: [[winner.userId, result.winner.profile], [loser.userId, result.loser.profile]],
      };
    });
    if (room.entryCharged?.id !== id) return;
    room.entryCharged = null;
    const result = outcome?.result;
    // היסטוריה ו-XP מהשרת, לפני שידור הסליקה — גם כשהסליקה הכלכלית
    // עצמה לא בוצעה והדמי הוחזרו, הסיבובים ששוחקו עדיין נספרים.
    await recordSettlementHistory(room);
    if (!result?.settled) {
      game.settlement = { settled: false, missing: result?.missing, roomId };
      return broadcastEconomy(room);
    }
    // משחק גביעים ראשון שהושלם מזכה בהפניה (פעם אחת, אידמפוטנטי)
    for (const uid of userIds) referrals.qualify(uid).catch(err => console.error('זיכוי הפניה נכשל:', err.message));
    for (const [uid, won, delta] of [[winner.userId, true, result.winner.delta?.trophies || 0], [loser.userId, false, result.loser.delta?.trophies || 0]]) {
      accounts.mutateProfile(uid, (p) => ({ ok: true, profile: p, ...features.applyMatch(p, { key: `match:${id}:${uid}`, won, counted: result.antiFarm?.countedForMissions !== false, friend: !!game.friend, categoryId: game.history?.at(-1)?.categoryId || null, categories: content.list(), trophyDelta: delta }) })).catch(() => {});
    }
    game.settlement = {
      settled: true, roomId, rewardFactor: result.antiFarm?.factor ?? 1,
      winner: {
        playerId: winnerId, name: winner.name, delta: result.winner.delta,
        streak: result.winner.streak, leagueBefore: result.winner.leagueBefore,
        leagueAfter: result.winner.leagueAfter,
      },
      loser: { playerId: loserId, name: loser.name, delta: result.loser.delta },
    };
    broadcastEconomy(room);
  } catch (err) {
    console.error('סליקת משחק מדורג נכשלה:', err.message);
    if (attempt < 3) {
      const retry = setTimeout(() => {
        if (room.entryCharged?.id === id) void settleSeriesMatch(room, { winnerId, loserId }, attempt + 1);
      }, 2500 * (attempt + 1));
      retry.unref();
    }
  }
}

async function refundUnfinishedRanked(room) {
  const entry = room.entryCharged;
  if (!entry) return;
  room.pendingRankedRefund = true;
  try {
    await accounts.closeRankedEntry(entry.id, entry.userIds, refundProfiles);
    if (room.entryCharged?.id === entry.id) room.entryCharged = null;
  } catch (err) {
    // Keep the durable receipt open. The recovery job can refund it later.
    console.error('החזר דמי כניסה נכשל:', err.message);
  }
}

/**
 * החזר דמי כניסה תקועים. בעליית השרת ({startup:true}) כל רישום פתוח
 * הוא שריד של תהליך קודם — החדר שלו כבר לא קיים — ולכן מוחזר מיד,
 * בלי לחכות שש שעות. בריצה תקופתית מוחזרים רק ישנים משש שעות, כדי לא
 * לגעת במשחק פעיל. ההחזר אידמפוטנטי: closeRankedEntry נועל את הרישום
 * הפתוח, וריצות מקבילות או חוזרות לא מזכות פעמיים.
 */
async function recoverStaleEntries({ startup = false } = {}) {
  if (!db.enabled()) return { refunded: 0 };
  let refunded = 0;
  // בעלייה מרוקנים את כל התקועים, לא רק את מאה הראשונים
  for (let batch = 0; batch < 100; batch++) {
    const entries = await accounts.staleRankedEntries(startup ? 0 : undefined);
    if (!entries.length) break;
    let progressed = false;
    for (const entry of entries) {
      const users = [entry.user_a, entry.user_b].filter(Boolean);
      try {
        const outcome = await accounts.closeRankedEntry(entry.id, users, refundProfiles);
        if (outcome) { refunded++; progressed = true; }
      } catch (err) {
        // רישום אחד תקול לא חוסם את השאר; הוא יישאר פתוח לריצה הבאה
        console.error('החזר דמי כניסה תקועים נכשל:', err.message);
      }
    }
    if (!startup || !progressed) break;
  }
  return { refunded };
}

function attachEconomyHooks(room) {
  if (!room.game.ranked) return;
  // Order persistence work even if a start, match end, and disconnect
  // happen before the previous database operation has finished.
  let pending = Promise.resolve();
  const enqueue = (fn) => {
    pending = pending.then(fn).catch(err => console.error('פעולת כלכלה נכשלה:', err));
    return pending;
  };
  room.game.hooks.seriesStart = () => { enqueue(() => chargeSeriesEntries(room)); };
  room.game.hooks.matchEnd = (_game, ids) => { enqueue(() => settleSeriesMatch(room, ids)); };
  // שני המתמודדים נעלמו: אין מנצח, דמי הכניסה חוזרים והחדר יורד לידידות
  room.game.hooks.abandon = () => {
    enqueue(() => refundUnfinishedRanked(room));
    room.game.ranked = null;
    room.game.settlement = { settled: false, reason: 'abandoned' };
  };
  room.onDispose = () => enqueue(() => refundUnfinishedRanked(room));
}

async function handleHello(ws, msg) {
  const room = rooms.get(msg.code);
  if (!room) return send(ws, { t: 'error', message: 'קוד חדר לא נמצא', fatal: true });
  const user = db.enabled() && typeof msg.token === 'string'
    ? await accounts.userForToken(msg.token) : null;
  if (ws.readyState !== 1) return;
  const userId = user?.id || null;
  if (db.enabled() && !userId) throw new Error(REGISTERED_ONLY);
  if (room.game.cancelled) throw new Error('המשחק בוטל — היריב ביטל את החיפוש, אפשר לחפש יריב חדש');

  if (msg.role === 'player') {
    const oldPlayer = msg.playerId ? room.game.players.get(msg.playerId) : null;
    if (room.rankedUsers && !room.rankedUsers.has(userId)) {
      throw new Error('רק המשתמשים ששובצו רשאים להצטרף למשחק המדורג');
    }
    if (oldPlayer) {
      if (oldPlayer.userId && oldPlayer.userId !== userId) throw new Error('צריך להתחבר מחדש לחשבון ששיחק בחדר');
      ws.playerId = oldPlayer.id;
      room.game.setConnected(ws.playerId, true);
    } else {
      if (userId && [...room.game.players.values()].some(p => p.userId === userId)) {
        throw new Error('כבר הצטרפת למשחק הזה');
      }
      // השם מהחשבון, לא מהלקוח: בלי התחזות ובלי HTML בשם מתמודד.
      ws.playerId = room.game.addPlayer({ name: user?.displayName || msg.name, categoryId: msg.categoryId, userId });
      if (room.autoBot && room.game.phase === 'lobby') room.game.start();
    }
  } else {
    // צופה/לוח רק במשחק לוח ורק למארח שפתח אותו. בדו־קרב אין צופים.
    if (room.game.mode !== 'board') throw new Error('אין צופים במשחק הזה');
    if (db.enabled() && room.hostUserId !== userId) throw new Error('רק מארח הלוח יכול להתחבר כמסך לוח');
    ws.isBoardHost = true;
  }

  ws.room = room;
  room.attach(ws);
  send(ws, {
    t: 'joined', code: room.code, playerId: ws.playerId || null,
    role: msg.role || 'board', state: room.game.snapshot(ws.playerId),
  });
  room.broadcastState();
}

function send(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

// חיבורים מטלפון נופלים בשקט כשהמסך ננעל — ping מזהה את זה
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref();

async function bootstrap() {
  await loadProgression;
  if (await db.init()) {
    // בעלייה כל רישום פתוח תקוע מהתהליך הקודם ומוחזר מיד; אחר כך
    // ריצה תקופתית מטפלת רק בישנים, בלי לגעת במשחקים פעילים.
    await recoverStaleEntries({ startup: true })
      .catch(err => console.error('שחזור דמי כניסה נכשל:', err.message));
    const recover = () => recoverStaleEntries().catch(err => console.error('שחזור דמי כניסה נכשל:', err.message));
    setInterval(recover, 15 * 60 * 1000).unref();
  }
}

// שירות חינמי ב-Render נרדם אחרי 15 דקות בלי תנועה נכנסת. פינג עצמי קבוע
// בשעות הפעילות משאיר אותו ער כששחקנים צפויים, וחוסך שעות מכסה בלילה.
// מופעל רק עם KEEPALIVE=1; חלון השעות ב-KEEPALIVE_START_HOUR/END_HOUR.
if (process.env.KEEPALIVE === '1') {
  const base = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  const startHour = Number(process.env.KEEPALIVE_START_HOUR || 8);
  const endHour = Number(process.env.KEEPALIVE_END_HOUR || 23);
  const tz = process.env.KEEPALIVE_TZ || 'Asia/Jerusalem';
  if (base) {
    const keepAliveTick = () => {
      const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: tz }).format(new Date()));
      if (hour < startHour || hour >= endHour) return;
      fetch(`${base}/healthz`).catch(() => {});
    };
    setInterval(keepAliveTick, 10 * 60 * 1000).unref();
    console.log(`  keep-alive פעיל: פינג כל 10 דקות, ${startHour}:00-${endHour}:00 (${tz})`);
  }
}

if (require.main === module) {
  bootstrap().then(() => server.listen(PORT, '0.0.0.0', () => {
    const scheme = secure ? 'https' : 'http';
    const host = lanAddress();
    const others = lanAddresses().filter((a) => a.address !== host);

    console.log('');
    console.log(`  🏟️  הזירה עלתה לאוויר (${secure ? 'HTTPS' : 'HTTP'})`);
    console.log('');

    // מתארח (מנהרה או שרת): הכתובת הפנימית ואזהרת המיקרופון חסרות משמעות
    // כאן, ואף מטעות — הפלטפורמה מסיימת TLS, כך שהמיקרופון דווקא עובד
    const hosted = hostedUrl();
    if (hosted) {
      console.log(`  כתובת המשחק:  ${hosted}`);
      console.log('  זו הכתובת שאפשר לשלוח למי שלא נמצא איתכם באותה רשת.');
      console.log('');
      return;
    }

    console.log(`  פתחו בשני הטלפונים:  ${scheme}://${host}:${PORT}`);
    console.log(`  (על המחשב הזה:       ${scheme}://localhost:${PORT})`);
    console.log('');
    console.log('  הטלפונים חייבים להיות על אותה רשת Wi-Fi כמו המחשב הזה.');

    if (secure) {
      console.log('  בכניסה הראשונה כל טלפון יציג אזהרת אבטחה — זו התעודה');
      console.log('  המקומית שלכם. אשרו אותה פעם אחת בכל מכשיר.');
    } else {
      console.log('');
      console.log('  ⚠️  ב-HTTP הדפדפן חוסם את המיקרופון מחוץ ל-localhost,');
      console.log('     אז אפשר יהיה רק להקליד תשובות.');
      console.log('     להאזנה חיה:  npm run cert  ואז  npm start');
    }

    if (others.length) {
      console.log('');
      console.log('  אם הטלפונים לא מצליחים להתחבר, נסו כתובת אחרת:');
      for (const a of others) console.log(`     HOST_IP=${a.address} npm start      (${a.name})`);
    }
    console.log('');
  }));
}

module.exports = { app, server, rooms, matchmaker, content, db, bootstrap, recoverStaleEntries, lanAddress, lanAddresses, publicBase, hostedUrl, secure };
