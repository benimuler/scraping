'use strict';

/**
 * google-auth.js — אימות Google ID token מול מפתחות החתימה הציבוריים
 * של Google (JWKS), בלי לשלוח את הטוקן ל-tokeninfo ובלי תלות חיצונית.
 * נבדקים: חתימת RS256, kid, aud = ה-Client ID שלנו, iss, exp/iat,
 * email_verified ו-sub. המפתחות נשמרים במטמון לפי Cache-Control.
 */

const crypto = require('crypto');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
let cache = { keys: null, expiresAt: 0 };
let fetchImpl = (...args) => fetch(...args);

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

async function googleKeys(force = false) {
  if (!force && cache.keys && cache.expiresAt > Date.now()) return cache.keys;
  const res = await fetchImpl(CERTS_URL, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`google-certs-${res.status}`);
  const body = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers?.get?.('cache-control') || '')?.[1] || 3600);
  cache = { keys: body.keys || [], expiresAt: Date.now() + Math.min(maxAge, 86400) * 1000 };
  return cache.keys;
}

/**
 * @returns {Promise<{sub,email,name}|null>} null לכל טוקן לא תקין.
 */
async function verifyGoogleIdToken(idToken, { clientId, now = Date.now() } = {}) {
  if (!clientId || typeof idToken !== 'string' || idToken.length > 8192) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  let header; let claims;
  try {
    header = b64json(parts[0]);
    claims = b64json(parts[1]);
  } catch { return null; }
  if (header.alg !== 'RS256' || !header.kid) return null;
  if (claims.aud !== clientId || !ISSUERS.has(claims.iss)) return null;
  if (!claims.sub || !claims.email || String(claims.email_verified) !== 'true') return null;
  const nowSec = Math.floor(now / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp < nowSec) return null;
  if (Number.isFinite(claims.iat) && claims.iat > nowSec + 300) return null;

  let keys = await googleKeys();
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { // רוטציית מפתחות: רענון אחד בכוח
    keys = await googleKeys(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key,
      Buffer.from(parts[2], 'base64url'));
  } catch { return null; }
  if (!ok) return null;
  return { sub: String(claims.sub), email: claims.email, name: claims.given_name || claims.name };
}

module.exports = {
  verifyGoogleIdToken,
  _test: {
    setFetch(f) { fetchImpl = f; cache = { keys: null, expiresAt: 0 }; },
    reset() { fetchImpl = (...a) => fetch(...a); cache = { keys: null, expiresAt: 0 }; },
  },
};
