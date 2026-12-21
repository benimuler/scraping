'use strict';

/**
 * billing.js — מטבעות בתשלום דרך Google Play Billing (אפליקציית ה-TWA).
 *
 * כבוי כברירת מחדל. הוא נדלק רק כשמוגדרים בשרת שני ערכים סודיים/מזהים:
 *   PLAY_PACKAGE_NAME            מזהה האפליקציה בחנות (com.picduel.app)
 *   PLAY_SERVICE_ACCOUNT_JSON    מפתח חשבון שירות עם הרשאת androidpublisher
 * בלעדיהם: אין חבילות בתצוגה, ונקודת הקצה מחזירה 503 ולא מזכה כלום.
 *
 * הזרימה: הלקוח (Digital Goods API + Payment Request) מקבל purchaseToken,
 * השרת מאמת מול Google Play Developer API, מזכה את המטבעות פעם אחת
 * (טוקן ייחודי בטבלה), ואז צורך (consume) את הרכישה כדי שאפשר לקנות שוב.
 */

const crypto = require('crypto');

// חבילות. המחיר הקובע לתצוגה ולחיוב הוא המחיר ש-Google Play מחזיר
// מהמוצר ב-Play Console, לא הערך כאן. proposedIls הוא תיעוד בלבד ותואם
// את טיוטות המוצרים ב-Play נכון ל-20.12.2026. חבילות legacy נשמרות
// לקריאת רישומי רכישה ישנים בלבד: הן לא מוצגות ולא ניתנות לרכישה.
const PACKS = {
  coins_500: { coins: 500, proposedIls: 9.9 },
  coins_1500: { coins: 1500, proposedIls: 24.9 },
  coins_4000: { coins: 4000, proposedIls: 59.9 },
  // ברקים (עיצוב שלנו): מעל התקרה של 6 מותר, ההחזרה האוטומטית פועלת מתחת לה
  bolts_6: { energy: 6, proposedIls: 6.9 },
  bolts_20: { energy: 20, proposedIls: 17.9 },
};

// חבילות קריסטלים מתכלות, כבויות עד שמוגדר Play. אין פרסומות או מוצר להסרתן.
Object.assign(PACKS, {
  gems_100: { gems: 100, proposedIls: 3.5 },
  gems_550: { gems: 550, proposedIls: 14.9 },
  gems_1200: { gems: 1200, proposedIls: 29.9 },
  gems_2800: { gems: 2800, proposedIls: 59.9 },
});
for (const id of ['coins_500', 'coins_1500', 'coins_4000', 'bolts_6', 'bolts_20']) PACKS[id].legacy = true;

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
let tokenCache = null;
let fetchImpl = (...args) => fetch(...args);

const packageName = () => process.env.PLAY_PACKAGE_NAME || '';
function serviceAccount() {
  try { return JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON || ''); } catch { return null; }
}
let forcedEnabled = null; // לבדיקות
const enabled = () => (forcedEnabled !== null ? forcedEnabled : !!(packageName() && serviceAccount()?.private_key));

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

async function accessToken() {
  if (tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;
  const sa = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key).toString('base64url');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`play-auth-${res.status}`);
  const out = await res.json();
  tokenCache = { token: out.access_token, exp: Date.now() + out.expires_in * 1000 };
  return tokenCache.token;
}

async function play(path, method = 'GET') {
  const res = await fetchImpl(`${API}/${encodeURIComponent(packageName())}${path}`, {
    method, headers: { authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw Object.assign(new Error(`play-${res.status}`), { status: res.status });
  return method === 'GET' ? res.json() : null;
}

/** מאמת רכישה מול Google. מחזיר {ok, orderId, consumed} או {ok:false, reason}. */
async function verify(productId, purchaseToken, { reportState = false } = {}) {
  if (!PACKS[productId]) return { ok: false, reason: 'unknown-product' };
  let p;
  try { p = await play(`/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`); }
  catch (err) { console.error('Play purchase verify failed', { productId, status: err.status || 0 }); return { ok: false, reason: err.status === 404 || err.status === 400 ? 'invalid-token' : 'play-error', status: err.status || 0 }; }
  if (p.purchaseState !== 0) {
    const reason = reportState && p.purchaseState === 1 ? 'canceled'
      : reportState && p.purchaseState === 2 ? 'pending' : 'not-purchased';
    return { ok: false, reason };
  }
  if ((p.quantity ?? 1) !== 1) return { ok: false, reason: 'invalid-quantity' };
  return { ok: true, orderId: p.orderId || null, consumed: p.consumptionState === 1, acknowledged: p.acknowledgementState === 1 };
}

/** מאשר רכישה חד־פעמית (בלי לצרוך), אחרת Google מחזירה אותה אחרי 3 ימים. */
async function acknowledge(productId, purchaseToken) {
  await play(`/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, 'POST');
}

/** צורך את הרכישה (גם מאשר אותה), כדי שאפשר לקנות את החבילה שוב. */
async function consume(productId, purchaseToken) {
  await play(`/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`, 'POST');
}

/** חבילה שניתן לרכוש כעת: רק ארבע חבילות הקריסטלים, בלי legacy. */
function sellablePack(productId) {
  const pack = Object.hasOwn(PACKS, productId) ? PACKS[productId] : null;
  return pack && !pack.legacy ? pack : null;
}

function publicConfig() {
  return { enabled: enabled(), packs: Object.entries(PACKS).filter(([, p]) => !p.legacy).map(([id, p]) => ({ id, gems: p.gems || 0, priceIls: p.proposedIls })) };
}

module.exports = {
  PACKS, enabled, verify, consume, acknowledge, publicConfig, sellablePack,
  _test: { setFetch(f) { fetchImpl = f; }, force(v) { forcedEnabled = v; }, reset() { fetchImpl = (...a) => fetch(...a); forcedEnabled = null; tokenCache = null; } },
};
