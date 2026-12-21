'use strict';

/**
 * rate-limit.js — הגבלת קצב בזיכרון (חלון קבוע) לנקודות רגישות:
 * כניסה/הרשמה (ניחוש סיסמאות ויצירת חשבונות המונית), רכישות,
 * פתיחת חדרים ובדיקת קודי הזמנה. תהליך יחיד ב-Render, אז אין צורך
 * במאגר חיצוני; המפה מנוקה תקופתית כדי לא לגדול לנצח.
 */

const crypto = require('crypto');

function createLimiter({ limit, windowMs, keyOf }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs);
  sweep.unref?.();

  return (req, res, next) => {
    const now = Date.now();
    const key = keyOf(req);
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > limit) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'יותר מדי ניסיונות, נסו שוב בעוד כמה דקות' });
    }
    return next();
  };
}

const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'unknown';
/** מפתח לפי IP + מזהה מגובב, כדי שניחוש סיסמה לחשבון אחד לא יחסום אחרים באותו NAT. */
const ipAndId = (field) => (req) => {
  const id = String(req.body?.[field] ?? req.body?.username ?? req.body?.email ?? '').trim().toLowerCase();
  const digest = crypto.createHash('sha256').update(id).digest('hex').slice(0, 16);
  return `${ipOf(req)}|${digest}`;
};

module.exports = { createLimiter, ipOf, ipAndId };
