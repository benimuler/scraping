'use strict';

/**
 * נקודת הכניסה לבניית התוכן. המקורות עצמם יושבים תחת tools/content/.
 * רץ אוטומטית ב-install וב-start; `npm run content` בונה מחדש בכוח.
 */

const { build } = require('./content/build');

if (require.main === module) {
  (async () => {
    build({ force: process.argv.includes('--force') });
    if (!process.argv.includes('--mirror') && !process.env.IMG_BASE?.trim()) return;
    // תמונות מרוחקות עוברות לאחסון מקומי (או ל-CDN אם IMG_BASE מוגדר)
    const { localizeImages } = require('./content/localize-images');
    const stats = await localizeImages();
    if (stats.remote) console.log(`תמונות אותחסנו: ${stats.localized}/${stats.remote} (כשלונות: ${stats.failed})`);
  })().catch((err) => { console.error('בניית התוכן נכשלה:', err); process.exit(1); });
}
module.exports = { build };
