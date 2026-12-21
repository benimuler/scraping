'use strict';
/**
 * rtdn.js — Real-time Developer Notifications של Google Play דרך
 * Pub/Sub push. מטפל בהחזר/chargeback (voidedPurchaseNotification)
 * ובביטול רכישה חד־פעמית: מבטל את זיכוי הקריסטלים/מטבעות/בונוס.
 *
 * אימות: Pub/Sub חותם כל push ב־OIDC JWT (Authorization: Bearer).
 * מאמתים חתימה מול JWKS של Google, iss, aud = כתובת ה־endpoint,
 * ומייל חשבון השירות של ה־subscription. בלי הגדרה — 503 (סגור).
 * הגדרה: ראו RELEASE-CHECKLIST.md, סעיף RTDN.
 *   PLAY_RTDN_AUDIENCE               https://<host>/api/play/rtdn
 *   PLAY_RTDN_SERVICE_ACCOUNT_EMAIL  חשבון השירות של ה־push subscription
 *   PLAY_PACKAGE_NAME                com.picduel.app (קיים כבר)
 */
const accounts = require('./accounts');
const { verifyGoogleJwt } = require('./google-auth');

let verifier = null; // לבדיקות
const config = () => ({
  audience: (process.env.PLAY_RTDN_AUDIENCE || '').trim(),
  email: (process.env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL || '').trim(),
  packageName: (process.env.PLAY_PACKAGE_NAME || '').trim(),
});
const configured = () => { const c = config(); return !!(c.audience && c.email && c.packageName); };

/** מפענח מעטפת Pub/Sub push. מחזיר {messageId, notification} או null. */
function parseEnvelope(body) {
  const msg = body?.message;
  if (!msg || typeof msg.data !== 'string' || msg.data.length > 16384) return null;
  let notification;
  try { notification = JSON.parse(Buffer.from(msg.data, 'base64').toString('utf8')); }
  catch { return null; }
  if (!notification || typeof notification !== 'object') return null;
  return { messageId: typeof msg.messageId === 'string' ? msg.messageId.slice(0, 128) : null, notification };
}

/**
 * מטפל בהתראה מאומתת אחת. מחזיר {status, result}:
 * 200 גם להתעלמות/כפילות (כדי ש־Pub/Sub לא ינסה שוב לנצח).
 */
async function handleNotification({ messageId, notification }) {
  const c = config();
  if (notification.packageName !== c.packageName) {
    return { status: 200, result: 'ignored-package' };
  }
  if (notification.testNotification) {
    const out = await accounts.recordPlayNotification(messageId, 'test', 'test-ok');
    return { status: 200, result: out.result };
  }
  const voided = notification.voidedPurchaseNotification;
  if (voided?.purchaseToken) {
    // refundType: 1 = החזר מלא, 2 = חלקי לפי כמות. המוצרים שלנו כמות 1,
    // ולכן כל voided מבטל את מלוא הזיכוי.
    const out = await accounts.refundPurchase(String(voided.purchaseToken), {
      orderId: voided.orderId || null,
      reason: `voided-${voided.refundType ?? 'unknown'}`,
      messageId,
    });
    return { status: 200, result: out.result };
  }
  const oneTime = notification.oneTimeProductNotification;
  if (oneTime?.purchaseToken) {
    // notificationType: 1 = נרכש (הזיכוי נעשה בזרימת הלקוח המאומתת),
    // 2 = בוטל (למשל תשלום ממתין שבוטל) — מבטלים זיכוי אם היה.
    if (oneTime.notificationType === 2) {
      const out = await accounts.refundPurchase(String(oneTime.purchaseToken), {
        reason: 'one-time-canceled', messageId,
      });
      return { status: 200, result: out.result };
    }
    const out = await accounts.recordPlayNotification(
      messageId, `one-time-${oneTime.notificationType}`, 'ignored');
    return { status: 200, result: out.result };
  }
  const out = await accounts.recordPlayNotification(messageId, 'unknown', 'ignored');
  return { status: 200, result: out.result };
}

/** Express handler: POST /api/play/rtdn */
async function handler(req, res) {
  if (!configured()) return res.status(503).json({ error: 'RTDN not configured' });
  const c = config();
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const claims = verifier
    ? await verifier(token, c)
    : await verifyGoogleJwt(token, { audience: c.audience, email: c.email });
  if (!claims) return res.status(401).json({ error: 'unauthorized' });
  const parsed = parseEnvelope(req.body);
  if (!parsed) return res.status(400).json({ error: 'bad envelope' });
  try {
    const out = await handleNotification(parsed);
    return res.status(out.status).json({ ok: true, result: out.result });
  } catch (err) {
    // שגיאת מסד: 500 כדי ש־Pub/Sub ינסה שוב; העיבוד אידמפוטנטי.
    console.error('RTDN נכשל:', err.message);
    return res.status(500).json({ error: 'retry' });
  }
}

module.exports = {
  handler, parseEnvelope, handleNotification, configured,
  _test: { setVerifier(f) { verifier = f; }, reset() { verifier = null; } },
};
