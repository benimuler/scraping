'use strict';

/**
 * מעביר תמונות מרוחקות (וויקימדיה) לאחסון משלנו במקום hotlinking בזמן משחק.
 *
 * לכל פריט עם image שמתחיל ב-http:
 *   image         -> כתובת מקומית /img/<sha1>.<ext> (או IMG_BASE/<sha1>.<ext>)
 *   imageFallback -> הכתובת המקורית, ליתר בטיחות אם העותק שלנו לא נטען
 *
 * שם הקובץ נגזר מהכתובת המקורית (sha1), כך שהבנייה דטרמיניסטית וחוזרת על
 * עצמה בלי להוריד שוב מה שכבר קיים. תמונה שנכשלה נשארת על הכתובת המקורית.
 *
 * IMG_BASE (אופציונלי): בסיס CDN חיצוני (למשל jsdelivr) עם אותם שמות קבצים.
 * כשהוא מוגדר לא מורידים בכלל — רק מחליפים כתובות.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const PACKS = path.join(ROOT, 'content', 'packs');
const IMG_DIR = path.join(ROOT, 'public', 'img');

const UA = 'PicduelContentBot/1.0 (game asset mirror; contact hazirapicduel@mailfence.com)';
const CONCURRENCY = 6;
const RETRIES = 2;

function fileNameFor(url) {
  const base = url.split('/').pop() || '';
  let ext = (base.includes('.') ? base.split('.').pop() : 'jpg').toLowerCase();
  if (!/^(jpg|jpeg|png|gif|webp|svg)$/.test(ext)) ext = 'jpg';
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 16) + '.' + ext;
}

async function fetchToFile(url, dest) {
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('empty body');
      fs.writeFileSync(dest, buf);
      return true;
    } catch (err) {
      if (attempt === RETRIES) return false;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  return false;
}

async function downloadAll(jobs) {
  let done = 0;
  const failed = [];
  async function worker() {
    while (jobs.length) {
      const { url, dest } = jobs.shift();
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { done++; continue; }
      const ok = await fetchToFile(url, dest);
      if (ok) done++;
      else failed.push(url);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { done, failed };
}

/**
 * מקיימת את התמונות המרוחקות בכל החבילות. מחזירה סטטיסטיקה.
 * בטוחה להרצה חוזרת: פריטים שכבר הומרו (image מתחיל ב-'/') מדולגים.
 */
async function localizeImages({ log = console.log } = {}) {
  const files = fs.existsSync(PACKS) ? fs.readdirSync(PACKS).filter((f) => f.endsWith('.json')) : [];
  if (!files.length) return { packs: 0, remote: 0, localized: 0, failed: 0 };

  const base = (process.env.IMG_BASE || '').replace(/\/$/, '');
  const packs = files.map((f) => ({ file: path.join(PACKS, f), data: JSON.parse(fs.readFileSync(path.join(PACKS, f), 'utf8')) }));

  // אוספים כל כתובת מרוחקת ייחודית
  const remote = new Map(); // url -> file name
  for (const { data } of packs) {
    for (const item of data.items || []) {
      if (item && typeof item.image === 'string' && /^https?:\/\//.test(item.image)) {
        if (!remote.has(item.image)) remote.set(item.image, fileNameFor(item.image));
      }
    }
  }
  if (!remote.size) return { packs: files.length, remote: 0, localized: 0, failed: 0 };

  let available = new Set();
  let failed = new Set();
  if (base) {
    // CDN חיצוני — לא מורידים, מניחים שהקבצים הועלו באותם שמות
    for (const name of remote.values()) available.add(name);
  } else {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    const jobs = [...remote.entries()].map(([url, name]) => ({ url, dest: path.join(IMG_DIR, name) }));
    const missing = jobs.filter((j) => !(fs.existsSync(j.dest) && fs.statSync(j.dest).size > 0));
    if (missing.length) log(`מוריד ${missing.length} תמונות לאחסון מקומי...`);
    const res = await downloadAll(jobs);
    available = new Set();
    for (const name of remote.values()) {
      const dest = path.join(IMG_DIR, name);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) available.add(name);
    }
    failed = new Set(res.failed);
  }

  // מחליפים כתובות בחבילות — רק לפריטים שהעותק שלהם קיים
  let localized = 0;
  for (const { file, data } of packs) {
    let changed = false;
    for (const item of data.items || []) {
      if (!item || typeof item.image !== 'string' || !/^https?:\/\//.test(item.image)) continue;
      const name = remote.get(item.image);
      if (!name || !available.has(name)) continue;
      item.imageFallback = item.image;
      item.image = base ? `${base}/${name}` : `/img/${name}`;
      localized++;
      changed = true;
    }
    if (changed) fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  }

  if (failed.size) log(`אזהרה: ${failed.size} תמונות לא הורדו ונשארו על וויקימדיה`);
  return { packs: files.length, remote: remote.size, localized, failed: failed.size };
}

module.exports = { localizeImages, fileNameFor };
