'use strict';

import { connect, playerColor, formatClock, toast } from './net.js';
import { createListener, speechSupported } from './speech.js';
import {
  TROPHIES, applyRound, loadProfile, saveProfile, levelProgress, personalBests, emptyProfile,
} from './profile.mjs';
import * as auth from './auth.mjs';
import { createSounds } from './sounds.mjs';
import { createPurchaseRecovery } from './purchase-recovery.mjs';

const $ = (id) => document.getElementById(id);
const sounds = createSounds();
const soundButton = $('sound-toggle');
function updateSoundButton() {
  soundButton.innerHTML = `<span aria-hidden="true">${sounds.enabled ? '🔊' : '🔇'}</span><span class="sound-label">צלילים ${sounds.enabled ? 'פעילים' : 'כבויים'}</span>`;
  soundButton.setAttribute('aria-label', sounds.enabled ? 'השתקת צלילים' : 'הפעלת צלילים');
  soundButton.setAttribute('aria-pressed', String(sounds.enabled));
}
soundButton.addEventListener('click', () => { sounds.setEnabled(!sounds.enabled); updateSoundButton(); if(sounds.enabled) sounds.play('turn'); });
document.addEventListener('pointerdown', () => sounds.unlock(), {passive:true});
document.addEventListener('keydown', () => sounds.unlock());
updateSoundButton();
let soundPhase = null, soundTurn = null, countdownSecond = null, lowSecond = null;
const screens = {
  loading: $('s-loading'), welcome: $('s-welcome'), auth: $('s-auth'), join: $('s-join'),
  wait: $('s-wait'), quickwait: $('s-quickwait'), intro: $('s-intro'), pick: $('s-pick'),
  watch: $('s-watch'), duel: $('s-duel'), decide: $('s-decide'), over: $('s-over'),
};

// שכבות שנפתחות מעל המשחק. הן לא חלק מזרימת המשחק, ולכן כפתור החזרה של
// הטלפון סוגר אותן במקום לצאת מהאפליקציה.
const overlays = {
  trophies: $('s-trophies'), history: $('s-history'), board: $('s-board'), store: $('s-store'),
};

const STORAGE_KEY = 'hazira:session';

let net = null;
let state = null;
let me = null;
let colors = new Map();
let clock = { clocks: {}, activeId: null, at: 0, passLockMs: 0 };
let currentItem = null;
let micOn = false;
let lastActiveId = null;
let profile = loadProfile(window.localStorage);
let account = null;          // {id, username, displayName} כשמחוברים
let accountsAvailable = false;
let authMode = 'register';
let scoredDuelId = null;   // כדי שדו־קרב אחד לא ייספר פעמיים ברינדור חוזר
let lastStreak = 0;
let deadlineAt = 0;

// ------------------------------------------------------------- מיקרופון

const MIC_KEY = 'hazira:mic-wanted';
let micWanted = (() => { try { return localStorage.getItem(MIC_KEY) === '1'; } catch { return false; } })();
function rememberMic() { try { localStorage.setItem(MIC_KEY, micWanted ? '1' : '0'); } catch { /* אחסון חסום */ } }

const listener = createListener({
  onTranscript: (text, isFinal, alternatives = []) => net?.send({ t: 'speech', transcript: text, isFinal, alternatives }),
  onState: (s) => {
    if (s === 'listening') { micOn = true; }
    if (s === 'idle') { micOn = false; }
    if (s === 'denied') {
      micWanted = false;
      rememberMic();
      micOn = false;
      toast('אין הרשאת מיקרופון — אפשר להקליד תשובות במקום');
    }
    if (s === 'unsupported') toast('הדפדפן לא תומך בזיהוי דיבור — הקלידו תשובות');
    if (s.startsWith('error:')) {
      micOn = false;
      micWanted = false;
      rememberMic();
      toast('זיהוי הדיבור לא זמין כרגע — אפשר להקליד תשובות');
    }
    updateMicUi();
  },
});

function setMic(on, { keepWanted = false } = {}) {
  if (on) {
    micWanted = true;
    rememberMic();
    listener.start();
  } else {
    if (!keepWanted) { micWanted = false; rememberMic(); }
    listener.stop();
    micOn = false;
  }
  updateMicUi();
}

function updateMicUi() {
  const btn = $('btn-mic');
  btn.classList.toggle('on', micOn);
  btn.textContent = micOn ? '🎤 מאזין — הפסק' : '🎤 הפעלת מיקרופון';
  $('mic-dot').hidden = !micOn;
  $('mic-status').textContent = !speechSupported ? 'זיהוי דיבור לא נתמך — הקלידו'
    : micOn ? 'מאזינים… פשוט תגידו מה רואים'
    : micWanted ? 'המיקרופון ידלק כשיגיע התור שלך'
    : 'מיקרופון כבוי';
}

$('btn-mic').addEventListener('click', () => setMic(!micOn));
updateMicUi();

// ------------------------------------------------------------ טופס כניסה

const params = new URLSearchParams(location.search);
const urlCode = (params.get('code') || '').trim().toUpperCase();
// המסך הראשי הוא המשחק האקראי. משחק חבר (קוד הזמנה) הוא פעולה משנית,
// ונכנסים אליו רק במפורש: ?friend=1 או קישור הזמנה עם קוד.
const friendMode = params.get('friend') === '1' || !!urlCode;
// קוד הפניה נשמר עד ההרשמה, גם אם עוברים מסכים בדרך
const refParam = (params.get('ref') || '').trim().toUpperCase();
if (/^[A-Z0-9]{6,10}$/.test(refParam)) { try { localStorage.setItem('hazira:ref', refParam); } catch {} }
const referralCode = () => { try { return localStorage.getItem('hazira:ref') || undefined; } catch { return undefined; } };
if (urlCode || refParam) $('welcome-note').textContent = 'קיבלתם הזמנה למשחק. כדי להצטרף ולקבל את פרס ההזמנה צריך להירשם או להתחבר קודם — אין משחק כאורח.';
const REFERRAL_WARNING = 'קוד ההזמנה לא תקין או לא נמצא, ולכן פרס ההזמנה לא יירשם. אפשר להירשם ולהמשיך לשחק כרגיל.';
if (refParam && !/^[A-Z0-9]{6,10}$/.test(refParam)) {
  $('welcome-note').textContent = REFERRAL_WARNING;
  try { localStorage.removeItem('hazira:ref'); } catch {}
} else if (refParam) fetch(`/api/referral/${encodeURIComponent(refParam)}`).then(r=>r.ok?r.json():null).then(out=>{
  if (out?.inviterName) $('welcome-note').textContent = `${out.inviterName} הזמין/ה אותך לדו קרב תמונות! הירשמו, סיימו משחק ראשון על גביעים, ושניכם תקבלו ${out.reward || 500} מטבעות.`;
  else $('welcome-note').textContent = REFERRAL_WARNING;
}).catch(()=>{});
const quickMode = !friendMode;
const stored = readStored();
$('f-code').value = (params.get('code') || stored.code || '').toUpperCase();
$('f-name').value = stored.name || '';
// במשחק אקראי אין קוד — היריב משובץ אוטומטית. במשחק חבר הקוד הוא ההזמנה.
if (quickMode) { $('code-field').hidden = true; $('f-code').required = false; $('join-submit').hidden = true; $('friend-link').hidden = false; }
if (friendMode) {
  $('join-title').hidden = false;
  $('friend-room-label').hidden = false;
  $('friend-note').hidden = false;
  $('friend-create').hidden = false;
  $('join-submit').textContent = 'הצטרפות עם קוד';
}

// ------------------------------------------------ חדרים מדורגים במשחק מהיר
//
// רק רשומים משחקים. כרטיסי החדרים מוצגים במסך האקראי ובמשחק חבר;
// במשחק חבר החדר קובע את דמי הכניסה והגביעים, כמו במדורג.
// חדר נועל כשהוא סגור בשרת, כשהוא עוד לא נפתח לשחקן, או כשאין כיסוי.
let quickRoomId = 'classic';
let friendRoomLocked = false; // הצטרפות עם קוד: החדר נקבע על ידי המזמין
let economyConfig = null;

// ⚡ ברקים: השרת שולח כמה יש ובעוד כמה זמן יחזור הבא; הלקוח רק סופר לאחור.
let energyBase = { key: '', at: 0 };
function energyNow() {
  const max = economyConfig?.energyMax ?? 10;
  const regen = economyConfig?.energyRegenMs ?? 1800000;
  let e = Number.isFinite(profile.energy) ? profile.energy : max;
  const key = `${e}|${profile.energyNextInMs}`;
  if (energyBase.key !== key) energyBase = { key, at: Date.now() };
  let next = Number.isFinite(profile.energyNextInMs) ? profile.energyNextInMs : 0;
  if (e < max && next > 0) {
    let left = next - (Date.now() - energyBase.at);
    while (left <= 0 && e < max) { e += 1; left += regen; }
    next = e >= max ? 0 : left;
  } else next = 0;
  return { energy: e, nextMs: next };
}
function energyLabel() {
  const { energy, nextMs } = energyNow();
  const m = Math.floor(nextMs / 60000), s = Math.floor((nextMs % 60000) / 1000);
  return { energy, timer: nextMs > 0 ? `${m}:${String(s).padStart(2, '0')}` : '' };
}
function renderEnergyChip() {
  const el = $('chip-energy');
  if (!el) return;
  el.hidden = !account;
  if (!account) return;
  const { energy, timer } = energyLabel();
  $('chip-bolts').textContent = String(energy);
  $('chip-bolt-timer').textContent = timer ? `· עוד ${timer}` : '';
}
setInterval(() => { renderEnergyChip(); if (!document.hidden && energyNow().energy !== energyShown) { energyShown = energyNow().energy; renderRankedRooms(); } }, 1000);
let energyShown = -1;

let roomsLoading = false;
async function loadRankedRooms() {
  if (!account || roomsLoading) return;
  roomsLoading = true;
  // Show the rooms area immediately with a loading note, so a slow
  // (sleeping free-tier) server does not look like missing features.
  const field = $('rooms-field');
  if (field && !economyConfig?.rooms) {
    field.hidden = false;
    $('room-cards').innerHTML = '<p class="muted" role="status">טוען חדרים, בונוס יומי וחנות…</p>';
  }
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const res = await fetch('/api/economy');
        if (!res.ok) throw new Error(`economy ${res.status}`);
        economyConfig = await res.json();
        if (economyConfig?.rooms) { renderRankedRooms(); return; }
        throw new Error('economy without rooms');
      } catch {
        if (attempt < 5) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    if (field && !economyConfig?.rooms) {
      $('room-cards').innerHTML = '<p class="muted" role="alert">לא הצלחנו לטעון את החדרים. <button type="button" class="btn ghost" id="rooms-retry">נסו שוב</button></p>';
      $('rooms-retry')?.addEventListener('click', () => loadRankedRooms());
    }
  } finally {
    roomsLoading = false;
  }
}

// ------------------------------------------- קניית מטבעות (Google Play)
// מופיע רק באפליקציית ה-TWA שהותקנה מהחנות, וכשהשרת מוגדר לרכישות.
// המחיר המוצג הוא תמיד זה ש-Google מחזירה, לא מספר שלנו.
let digitalGoods = null;
let digitalGoodsError = '';
let checkoutOpen = false;
async function ensureDigitalGoods() {
  if (digitalGoods) return digitalGoods;
  if (!('getDigitalGoodsService' in window)) throw Object.assign(new Error('unsupported context'), { name: 'NotSupportedError' });
  digitalGoods = await window.getDigitalGoodsService('https://play.google.com/billing');
  if (!digitalGoods) throw Object.assign(new Error('unsupported context'), { name: 'NotSupportedError' });
  digitalGoodsError = '';
  return digitalGoods;
}
function purchaseErrorText(err) {
  const msg = `${err?.name || ''} ${err?.message || ''}`;
  if (/itemUnavailable/i.test(msg)) return 'החבילה לא זמינה לחשבון Google או למדינה של הטלפון הזה. בדקו שחשבון Google ב־Play הוא ישראלי ושאמצעי התשלום תקף.';
  if (/itemAlreadyOwned/i.test(msg)) return 'החבילה כבר בבעלות חשבון Google ועדיין לא נצרכה. סגרו ופתחו את האפליקציה כדי שהרכישה תאומת.';
  if (/clientAppUnavailable|unsupported|NotSupported/i.test(msg)) return 'Google Play Billing לא זמין בחלון הזה. פתחו את המשחק מהאייקון של האפליקציה שהותקנה מ־Google Play (לא מקישור בדפדפן או בוואטסאפ), ודאו ש־Chrome מעודכן ומוגדר כדפדפן ברירת המחדל, ונסו שוב.';
  if (/AbortError|user.*cancel|cancel/i.test(msg)) return 'הרכישה בוטלה לפני שהושלמה. לא חויבתם, אפשר לנסות שוב.';
  if (/Content Security Policy|payment method identifier/i.test(msg)) return 'חלון התשלום של Google Play נחסם בהגדרות האבטחה של האתר. עדכנו את האפליקציה ונסו שוב.';
  if (/NotAllowed|SecurityError/i.test(msg)) return 'הדפדפן חסם את חלון התשלום. פתחו את המשחק מהאייקון של האפליקציה ונסו שוב.';
  if (/Missing receipt/i.test(msg)) return 'Google Play לא החזירה אישור רכישה. לא חויבתם דרך המשחק, אפשר לנסות שוב.';
  if (/network|fetch|timeout/i.test(msg)) return 'אין חיבור יציב לשרת. בדקו את החיבור ונסו שוב.';
  return `הרכישה נכשלה (${err?.name || 'שגיאה'}${err?.message ? `: ${err.message}` : ''}). אפשר לנסות שוב.`;
}
function showPurchaseNote(text) {
  const note = document.querySelector('.store-note');
  if (note) { note.textContent = text; note.setAttribute('role', 'alert'); }
  toast(text);
}
function reenablePackButtons() {
  // A failed/canceled checkout must never leave packs dimmed: only a
  // genuinely pending receipt for that pack keeps its button disabled.
  const ctx = purchaseContext();
  for (const b of document.querySelectorAll('[data-pack]')) {
    b.disabled = !!(ctx && purchases.pending(ctx.id, b.dataset.pack));
  }
}
const purchaseContext = () => {
  const token = auth.getToken();
  return account && token ? { id: account.id, token } : null;
};
const isCurrentPurchaseAccount = (ctx) => account?.id === ctx.id && auth.getToken() === ctx.token;
const purchases = createPurchaseRecovery({
  storage: () => window.localStorage,
  isCurrent: isCurrentPurchaseAccount,
  async post(ctx, receipt) {
    const res = await fetch('/api/me/purchase', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify(receipt),
      signal: AbortSignal.timeout(10000),
    });
    return { ok: res.ok, status: res.status, body: await res.json() };
  },
  onError({ status, reason }) {
    const texts = { pending:'התשלום ב־Google Play עדיין ממתין לאישור, הקריסטלים יתווספו אחרי האישור', canceled:'הרכישה בוטלה ב־Google Play', 'invalid-token':'Google Play לא אישרה את הרכישה הזו', 'already-consumed':'הרכישה כבר נוצלה', refunded:'הרכישה הוחזרה ולא ניתן לקבל עליה זיכוי', 'play-error':'שרת Google Play לא ענה, ננסה שוב אוטומטית' };
    showPurchaseNote(texts[reason] || (status===409 ? 'הרכישה שייכת לחשבון משחק אחר' : `לא ניתן לאמת את הרכישה כרגע (שרת ${status}). אפשר לנסות שוב.`));
  },
  onResult(out) {
    profile = { ...profile, coins: out.coins, gems: out.gems, energy: out.energy, energyNextInMs: out.energyNextInMs };
    if (out.gemsAdded) toast(`נוספו ${out.gemsAdded} קריסטלים`);
    updateChips();
  },
});
let recovery = null;
function recoverPurchases() {
  const ctx = purchaseContext();
  if (!ctx || !('getDigitalGoodsService' in window) || checkoutOpen || recovery || !purchases.pending(ctx.id)) return;
  recovery = purchases.retry(ctx).finally(() => { recovery = null; renderRankedRooms(); });
}
window.addEventListener('online', recoverPurchases);
document.addEventListener('visibilitychange', () => { if (!document.hidden) recoverPurchases(); });
setInterval(() => { if (!document.hidden) recoverPurchases(); }, 30000);
async function renderBuyCoins() {
  const box = $('buy-coins');
  if (!box) return;
  const cfg = economyConfig?.billing;
  const ctx = purchaseContext();
  if (!ctx || !cfg?.enabled || !cfg.packs.length || !('getDigitalGoodsService' in window)) { box.hidden = true; return; }
  try {
    await ensureDigitalGoods();
    const details = await digitalGoods.getDetails(cfg.packs.map((p) => p.id));
    if (!isCurrentPurchaseAccount(ctx)) { box.hidden = true; return; }
    box.innerHTML = details.map((d) => {
      const price = new Intl.NumberFormat('he-IL', { style: 'currency', currency: d.price.currency }).format(d.price.value);
      const pk = cfg.packs.find((p) => p.id === d.itemId) || {};
      const what = `${pk.gems} קריסטלים`;
      return `<button type="button" class="btn ghost block" data-pack="${esc(d.itemId)}" ${checkoutOpen || purchases.pending(ctx.id, d.itemId) ? 'disabled' : ''}>${what} · ${esc(price)}</button>`;
    }).join('');
    box.hidden = !details.length;
  } catch (err) { digitalGoodsError = purchaseErrorText(err); box.hidden = true; }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pack]');
  const ctx = purchaseContext();
  if (!btn || checkoutOpen) return;
  if (!ctx) { toast('צריך להתחבר לחשבון כדי לרכוש'); return; }
  if (purchases.pending(ctx.id, btn.dataset.pack)) { toast('יש רכישה קודמת שעדיין בבדיקה'); return; }
  checkoutOpen = true;
  btn.disabled = true;
  let response;
  try {
    const service = await ensureDigitalGoods();
    const details = await service.getDetails([btn.dataset.pack]);
    if (!details.length) throw new Error('itemUnavailable');
    const request = new PaymentRequest(
      [{ supportedMethods: 'https://play.google.com/billing', data: { sku: btn.dataset.pack } }],
      { total: { label: 'Total', amount: { currency: 'USD', value: '0' } } },
    );
    response = await request.show();
    const purchaseToken = response.details?.purchaseToken;
    if (typeof purchaseToken !== 'string' || !purchaseToken) throw new Error('Missing receipt');
    const receipt = { productId: btn.dataset.pack, purchaseToken };
    purchases.remember(ctx.id, receipt);
    const status = await purchases.submit(ctx, receipt);
    await response.complete(status === 'complete' ? 'success' : status === 'rejected' ? 'fail' : 'unknown').catch(() => {});
    if (status === 'retry' && isCurrentPurchaseAccount(ctx)) showPurchaseNote('הרכישה עדיין בבדיקה. ננסה שוב אוטומטית בחשבון הזה.');
    if (status === 'rejected' && isCurrentPurchaseAccount(ctx)) /* onError already showed the exact reason */;
  } catch (err) {
    if (response) await response.complete('unknown').catch(() => {});
    digitalGoods = null; // force a fresh Digital Goods service on retry
    if (isCurrentPurchaseAccount(ctx)) showPurchaseNote(purchaseErrorText(err));
  } finally {
    checkoutOpen = false;
    btn.disabled = false;
    reenablePackButtons();
    if (openOverlay === 'store') {
      const noteText = document.querySelector('.store-note')?.textContent;
      renderStore();
      if (noteText && !noteText.startsWith('הרכישה מתבצעת')) showPurchaseNote(noteText);
    }
    reenablePackButtons();
    renderRankedRooms();
  }
});

function dailyCountdown() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now);
  const h = +parts.find(p=>p.type==='hour').value, m = +parts.find(p=>p.type==='minute').value;
  const left = 24*60 - (h*60+m);
  return `${Math.floor(left/60)} שע׳ ו־${left%60} דק׳`;
}
function renderDailyClaim() {
  const box = $('daily-claim');
  if (!box || !economyConfig?.dailyCoins) return;
  const claimed = profile.lastDailyClaimDay === economyConfig.today;
  const len = economyConfig.dailyStreakLen || 7;
  const y = new Date(Date.parse(`${economyConfig.today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const alive = claimed || profile.lastDailyClaimDay === y;
  const done = alive ? (profile.dailyStreak | 0) % len || (alive && (profile.dailyStreak | 0) ? len : 0) : 0;
  box.hidden = false;
  const rewards = economyConfig.dailyRewards || Array(len).fill(economyConfig.dailyCoins);
  const nextReward = rewards[Math.min(done, len - 1)];
  $('daily-streak').innerHTML = `<div class="streak-label" style="flex-basis:100%">פרס יומי · רצף ${done}/${len} · יום ${len}: ${rewards[len-1]} מטבעות + 🔷 ${economyConfig.dailyStreakBonusGems} קריסטלים</div>` +
    rewards.map((amt, i) => `<span class="daily-day ${i < done ? 'on' : ''} ${i === done && !claimed ? 'next' : ''}"><small>יום ${i+1}</small><b>${amt}</b></span>`).join('');
  $('daily-streak').style.flexWrap = 'wrap';
  const btn = $('daily-btn');
  btn.disabled = claimed;
  btn.textContent = claimed ? `🎁 נאסף · הפרס הבא בעוד ${dailyCountdown()}` : `🎁 אספו ${nextReward} מטבעות`;
}

$('daily-btn')?.addEventListener('click', async () => {
  const btn = $('daily-btn');
  btn.disabled = true;
  try {
    const res = await fetch('/api/me/daily', { method: 'POST', headers: { authorization: `Bearer ${auth.getToken()}` } });
    const out = await res.json();
    if (res.ok) {
      profile = { ...profile, ...(out.profile || { coins: out.coins, lastDailyClaimDay: out.day }) };
      toast(out.gems ? `קיבלת ${out.amount} מטבעות 🪙 ועוד ${out.gems} קריסטלים 🔷` : `קיבלת ${out.amount} מטבעות 🪙`);
    } else {
      if (res.status === 409 && out.day) profile = { ...profile, lastDailyClaimDay: out.day };
      toast(out.error || 'לא הצלחנו לאסוף עכשיו');
    }
  } catch { toast('אין חיבור, נסו שוב'); }
  renderRankedRooms();
  updateChips();
});

// במשחק מדורג אין בחירת קטגוריה: היא אקראית בכל סיבוב
function syncCategoryField() {
  const sel = $('f-cat');
  const field = sel?.closest('.field');
  if (field) field.hidden = !!quickMode;
}

function renderRankedRooms() {
  if (!economyConfig?.rooms) return;
  if (friendMode) {
    const r = economyConfig.rooms.find(x => x.id === quickRoomId);
    if (r) $('friend-room-label').textContent = `חדר נבחר: ${r.nameHe} · כניסה ${r.entryCoins} מטבעות + 2 ברקים · פרס ${r.winCoins} מטבעות ו־${r.winTrophies} גביעים`;
  }
  $('rooms-field').hidden = false;
  renderDailyClaim();
  syncCategoryField();
  const myHighest = profile.highestTrophyPoints | 0;
  const myCoins = profile.coins | 0;
  const cards = [...economyConfig.rooms, ...(friendMode ? [] : (economyConfig.events || []).map((e) => ({ ...e, isEvent: true })))];
  const cost = economyConfig.rankedEnergyCost || 2;
  let evHeaderDone = false;
  $('room-cards').innerHTML = cards.map((r) => {
    let head = '';
    if (r.isEvent && !evHeaderDone) { evHeaderDone = true; head = '<div class="room-section">אירוע מיוחד</div>'; }
    const tickets = profile.tickets | 0;
    const lockedReason = r.isEvent
      ? (!r.active ? `האירוע נפתח בעוד ${fmtCountdown(r.startsInMs)}`
        : tickets < r.entryTickets ? 'חסר כרטיס, אפשר לקנות בחנות'
        : energyNow().energy < cost ? `חסר ⚡ — הבא בעוד ${energyLabel().timer || '0:00'}` : null)
      : !r.available ? 'נסגר זמנית'
      : myHighest < r.unlockTrophies ? `נפתח ב-${r.unlockTrophies} 🏆`
      : energyNow().energy < cost ? `חסר ⚡ — הבא בעוד ${energyLabel().timer || '0:00'}`
      : myCoins < r.entryCoins ? `חסרים 🪙 ${r.entryCoins - myCoins}`
      : friendRoomLocked && quickRoomId !== r.id ? 'החדר נקבע על ידי המזמין' : null;
    const prize = r.isEvent
      ? `<span>${ICON.star}</span>${r.winPoints}`
      : `<span>${ICON.coin}</span>${r.winCoins}<span>${ICON.trophy}</span>${r.winTrophies}`;
    const entry = r.isEvent
      ? `${ICON.ticket}${r.entryTickets}<span>${ICON.bolt}</span>${cost}`
      : `${ICON.coin}${r.entryCoins}<span>${ICON.bolt}</span>${cost}`;
    const timer = r.isEvent && r.active ? `<span class="count">נסגר בעוד ${fmtCountdown(r.endsInMs)}</span>` : '';
    return `${head}<button type="button" class="room-card ${quickRoomId === r.id ? 'on' : ''} ${lockedReason ? 'locked' : ''}" data-room="${r.id}" data-locked="${lockedReason ? esc(lockedReason) : ''}">
      ${roomArt(r.id)}
      <div class="body"><div class="rc-head"><b>${esc(r.nameHe)}</b>${lockedReason ? '<span>🔒</span>' : timer}</div>
      <div class="pr"><div class="prize"><div><small>פרס</small>${prize}</div></div><div class="entry"><div><small>כניסה</small>${entry}</div></div></div>
      ${lockedReason ? `<span class="lock">${lockedReason}</span>` : ''}</div>
    </button>`;
  }).join('');
}

function fmtCountdown(ms) {
  const m = Math.max(0, Math.floor((ms || 0) / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d} ימים ו-${h} שע׳` : h ? `${h} שע׳ ו-${m % 60} דק׳` : `${m} דק׳`;
}

// אייקונים מקוריים (SVG), כדי שהמראה אחיד בכל מכשיר
const svg = (inner) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
const ICON = {
  coin: svg('<circle cx="12" cy="12" r="10" fill="#ffb81f"/><circle cx="12" cy="12" r="7" fill="#ffe066"/><path d="M12 7l1.6 3.4 3.4.4-2.5 2.3.7 3.5L12 14.8 8.8 16.6l.7-3.5L7 10.8l3.4-.4z" fill="#e0920b"/>'),
  trophy: svg('<path d="M7 3h10v6a5 5 0 01-10 0z" fill="#ffc83d"/><path d="M7 5H3v2a4 4 0 004 4M17 5h4v2a4 4 0 01-4 4" fill="none" stroke="#ffc83d" stroke-width="2"/><rect x="10.5" y="14" width="3" height="4" fill="#e0920b"/><rect x="7" y="18" width="10" height="3" rx="1.5" fill="#ffc83d"/>'),
  bolt: svg('<path d="M13.5 2L5 13.5h5.5L9.5 22 19 9.5h-5.7z" fill="#5ee0ff" stroke="#1b9ed1" stroke-width="1"/>'),
  gem: svg('<path d="M12 22L2.5 9 6 3h12l3.5 6z" fill="#b57bff"/><path d="M2.5 9h19L12 22zM9 3l-1.5 6L12 22 16.5 9 15 3" fill="#e0c6ff" opacity=".55"/>'),
  star: svg('<path d="M12 2l3 6.5 7 .8-5.2 4.8 1.5 7L12 17.5 5.7 21l1.5-7L2 9.3l7-.8z" fill="#ffe066" stroke="#e0920b" stroke-width="1"/>'),
  ticket: svg('<path d="M3 7h18v3a2 2 0 000 4v3H3v-3a2 2 0 000-4z" fill="#ff7ab0"/><path d="M14 7v10" stroke="#fff" stroke-width="1.5" stroke-dasharray="2 2"/>'),
};

// ציורי כותרת לכרטיסי החדרים: צורות גאומטריות מקוריות בשכבות
const ART = {
  friendly: ['#4fd1c5', '#2b78e4', '<circle cx="70" cy="40" r="22" fill="#fff" opacity=".25"/><circle cx="110" cy="40" r="22" fill="#fff" opacity=".4"/><rect x="230" y="14" width="46" height="46" rx="10" fill="#fff" opacity=".3" transform="rotate(10 253 37)"/>'],
  classic: ['#ffb347', '#ff5e62', '<path d="M0 74 60 20l50 54zM90 74l60-44 70 44z" fill="#fff" opacity=".28"/><circle cx="262" cy="26" r="14" fill="#fff" opacity=".6"/>'],
  advanced: ['#a24bff', '#4a1dbd', '<path d="M40 60l14-40 14 40zM110 60l14-30 14 30z" fill="#fff" opacity=".3"/><circle cx="240" cy="34" r="22" fill="none" stroke="#fff" stroke-width="5" opacity=".5"/><circle cx="240" cy="34" r="9" fill="#ffe066"/>'],
  sprint: ['#ff4f9a', '#ffb81f', '<path d="M80 6L40 44h26l-8 28 44-42H78z" fill="#fff" opacity=".6"/><path d="M200 20h60M190 40h80M210 60h50" stroke="#fff" stroke-width="6" stroke-linecap="round" opacity=".4"/>'],
};
function roomArt(id) {
  const [c1, c2, shapes] = ART[id] || ART.classic;
  const gid = `g-${id}`;
  return `<svg class="art" viewBox="0 0 300 74" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="300" height="74" fill="url(#${gid})"/>${shapes}</svg>`;
}

$('room-cards').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-room]');
  if (!btn) return;
  if (btn.dataset.locked) {
    const room = (economyConfig.rooms || []).find(r => r.id === btn.dataset.room);
    const need = room?.unlockTrophies;
    toast(need ? `${btn.dataset.locked} · יש לכם ${profile.highestTrophyPoints|0} מתוך ${need} גביעים` : btn.dataset.locked);
    if (/מטבעות|ברק|כרטיס/.test(btn.dataset.locked)) openStore();
    return;
  }
  quickRoomId = btn.dataset.room || null;
  syncCategoryField();
  renderRankedRooms();
  // במסך האקראי לחיצה על חדר נכנסת ישר לתור. במשחק חבר היא רק בוחרת
  // חדר, ואז פותחים הזמנה או מצטרפים עם קוד.
  if (quickMode && !joinBusy) { joinBusy = true; $('join-form').requestSubmit(); setTimeout(() => { joinBusy = false; }, 1500); }
});
let joinBusy = false;

let allCategories = [];
fetch('/api/categories').then((r) => r.json()).then((cats) => {
  allCategories = cats;
  $('f-cat').innerHTML = '<option value="">שהמערכת תבחר בשבילי</option>' +
    cats.map((c) => `<option value="${c.id}">${c.name}</option>`).join('');
});

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('f-code').value.trim().toUpperCase();
  const name = $('f-name').value.trim();
  if (!name) return;
  if (!account) return showWelcomeError();
  if (quickMode) return startQuickMatch(name, null);
  if (!account) return showWelcomeError();
  if (!code) return showJoinError('הזינו את קוד ההזמנה שקיבלתם מהחבר');
  // מזהה שחקן נשמר רק אם חוזרים לאותה זירה — אחרת מצטרפים מחדש
  const playerId = stored.code === code ? stored.playerId : null;
  join({ code, name, categoryId: $('f-cat').value || null, playerId });
});

function showJoinError(message) {
  const el = $('join-error');
  el.textContent = message;
  el.hidden = false;
  toast(message);
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
function showWelcomeError() {
  show('welcome');
  toast('רק משתמשים רשומים יכולים לשחק — הירשמו או התחברו');
}

$('friend-create')?.addEventListener('click', async () => {
  const name = $('f-name').value.trim();
  if (!account) return showWelcomeError();
  if (!name || !quickRoomId) return;
  const btn = $('friend-create');
  btn.disabled = true;
  $('join-error').hidden = true;
  try {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.getToken()}` },
      body: JSON.stringify({ roomId: quickRoomId }),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || 'לא הצלחתי לפתוח הזמנה');
    $('f-code').value = out.code;
    join({ code: out.code, name, categoryId: $('f-cat').value || null, playerId: null });
  } catch (err) {
    showJoinError(err.message);
  } finally {
    btn.disabled = false;
  }
});

function join({ code, name, categoryId, playerId }) {
  net = connect({
    role: 'player',
    code, name, categoryId, playerId,
    token: auth.getToken(),
    on: {
      joined: (msg) => {
        writeStored({ code, name, playerId: msg.playerId });
        applyState(msg.state);
      },
      state: (msg) => applyState(msg.state),
      clock: (msg) => {
        clock = { clocks: msg.clocks, activeId: msg.activeId, at: performance.now(), passLockMs: msg.passLockMs };
      },
      live: (msg) => { if (msg.activeId === net.playerId) renderLive(msg.live, msg.transcript); },
      answer: (msg) => onAnswer(msg),
      status: (s) => $('conn-dot').classList.toggle('off', s !== 'connected'),
      error: (msg) => {
        if (msg.fatal) {
          show('join');
          showJoinError(msg.message);
          writeStored({});
        } else {
          toast(msg.message);
        }
      },
    },
  });
}

// --------------------------------------------------------- משחק מהיר

let quickTicket = null;
let quickTimer = null;
let quickBotTimer = null; // תשאול מדויק ברגע המעבר לבוט
let quickJoin = null;
let queueStartedAt = 0;
let queueTick = null;
let quickGeneration = 0; // ביטול פוסל תשובות poll שכבר יצאו לדרך
let queueNotice = null;
function renderQueue(out = {}) {
  const secs = Math.max(out.queueSeconds || 0, Math.floor((Date.now() - queueStartedAt) / 1000));
  $('queue-timer').textContent = `${Math.floor(secs/60)}:${String(secs%60).padStart(2,'0')}`;
  if (out.waiting) $('queue-count').textContent = String(out.waiting);
  if (out.opponentCancelled) queueNotice = out.message || 'היריב ביטל את המשחק — מחפשים יריב חדש';
  $('queue-hint').textContent = queueNotice || (secs >= 20
    ? 'עדיין מחפשים. אפשר להמתין או לבטל.'
    : 'אין יריב תוך 10 שניות? עוברים לבוט · בלי גביעים.');
  if (out.sameAccount && out.message) $('queue-hint').textContent = out.message;
}

async function startQuickMatch(name, categoryId) {
  if (!account) return showWelcomeError();
  quickJoin = { name, categoryId };
  const generation = ++quickGeneration;
  $('join-error').hidden = true;
  try {
    const token = auth.getToken();
    const res = await fetch('/api/quickmatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ name, categoryId: null, roomId: quickRoomId }),
    });
    const out = await res.json();
    if (generation !== quickGeneration) return;
    if (!res.ok) throw new Error(out.error || 'לא הצלחתי להצטרף לתור');
    quickTicket = out.ticket || null;
    if (out.status === 'matched') {
      return join({ code: out.code, name, categoryId, playerId: null });
    }
    queueStartedAt = Date.now() - (out.queueSeconds || 0) * 1000;
    show('quickwait');
    renderQueue(out);
    clearInterval(queueTick); queueTick = setInterval(() => renderQueue(), 1000);
    clearInterval(quickTimer); quickTimer = setInterval(pollQuickMatch, 1500);
    clearTimeout(quickBotTimer);
    if (out.botInMs != null) quickBotTimer = setTimeout(pollQuickMatch, out.botInMs + 50);
  } catch (err) {
    showJoinError(err.message);
  }
}

async function pollQuickMatch() {
  if (!quickTicket || !quickJoin) return;
  const ticket = quickTicket;
  const generation = quickGeneration;
  try {
    const token = auth.getToken();
    const res = await fetch(`/api/quickmatch/${ticket}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (generation !== quickGeneration || ticket !== quickTicket) return;
    if (res.status === 404) { toast('החיפוש פג — נסו שוב'); return cancelQuickMatch(false); }
    const out = await res.json();
    if (generation !== quickGeneration || ticket !== quickTicket) return;
    renderQueue(out);
    if (out.status === 'matched') {
      quickGeneration++; // תשאול מקביל שחוזר עכשיו לא יצטרף פעם שנייה
      clearInterval(quickTimer); clearTimeout(quickBotTimer); clearInterval(queueTick); queueTick = null;
      quickTimer = null;
      queueNotice = null;
      if (out.bot) toast('לא נמצא יריב — עוברים לבוט · בלי גביעים');
      const { name, categoryId } = quickJoin;
      join({ code: out.code, name, categoryId, playerId: null });
    }
  } catch { /* תקלה ברשת — הסבב הבא ינסה שוב */ }
}

async function cancelQuickMatch(notify = true) {
  // ביטול גם אחרי שיבוץ: השרת מחזיר את היריב לתור וסוגר את החדר,
  // והדור החדש פוסל תשובת poll מאוחרת שלא תחבר אותנו בכל זאת.
  quickGeneration++;
  clearInterval(quickTimer); clearTimeout(quickBotTimer); clearInterval(queueTick); queueTick = null;
  quickTimer = null;
  queueNotice = null;
  const ticket = quickTicket;
  quickTicket = null;
  if (ticket && notify) {
    try { const token = auth.getToken(); await fetch(`/api/quickmatch/${ticket}`, { method: 'DELETE', headers: token ? { authorization: `Bearer ${token}` } : {} }); } catch { /* לא קריטי */ }
  }
  show('join');
}

async function canResume(code) {
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, { headers: { authorization: `Bearer ${auth.getToken()}` } });
    return res.ok && !!(await res.json()).resumable;
  } catch { return false; }
}

// סגירה או רענון באמצע חיפוש: יוצאים מהתור מיד, כדי שאף אחד לא ישובץ מולנו
window.addEventListener('pagehide', () => {
  if (!quickTicket || !quickTimer) return;
  fetch(`/api/quickmatch/${quickTicket}`, { method: 'DELETE', keepalive: true, headers: { authorization: `Bearer ${auth.getToken()}` } }).catch(() => {});
});

$('quick-cancel').addEventListener('click', () => cancelQuickMatch());
$('bot-play')?.addEventListener('click', async () => {
  if (!account) return showWelcomeError();
  try {
    const token = auth.getToken();
    const res = await fetch('/api/botmatch', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: '{}' });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || 'לא הצלחתי לפתוח משחק בוט');
    join({ code: out.code, name: account.displayName, categoryId: null, playerId: null });
  } catch (err) { showJoinError(err.message); }
});

// ------------------------------------------------------------ חשבון

/**
 * מחליט על מסך הפתיחה: רק רשומים יכולים לשחק, אז בלי חשבון מחובר
 * נשארים במסך הרשמה/כניסה. חיבור חוזר לדו־קרב פתוח רק עם חשבון.
 */
async function bootstrap() {
  accountsAvailable = await auth.accountsAvailable();

  const session = accountsAvailable ? await auth.me() : null;
  if (session) {
    account = session.user;
    profile = session.profile || emptyProfile(session.user.displayName);
    $('f-name').value = account.displayName;
    loadRankedRooms();
    recoverPurchases();
    loadReferral(); loadFeatures();
  }

  // חיבור חוזר אוטומטי לחדר השמור — רק כשאין בכתובת כוונה אחרת.
  // קישור הזמנה לחדר אחר או כניסה למשחק מהיר גוברים על החדר השמור,
  // אחרת מי שנשאר בחדר מת נתקע בו בכל כניסה.
  // יוצא מן הכלל: משחק שעוד רץ. רענון או חזרה אחורה לא אמורים להפוך
  // להפסד טכני, אז חוזרים אליו גם מהבית.
  if (account && quickMode && stored.code && stored.playerId && await canResume(stored.code)) {
    return join({ code: stored.code, name: stored.name || account.displayName, playerId: stored.playerId });
  }
  const explicitTarget = quickMode || (urlCode && urlCode !== stored.code);
  if (account && stored.code && stored.playerId && stored.name && !explicitTarget) {
    return join({ code: stored.code, name: stored.name, playerId: stored.playerId });
  }
  if (account) {
    if (friendMode && urlCode) loadFriendRoom(urlCode);
    return show('join');
  }
  $('welcome-unavailable-note').hidden = accountsAvailable;
  show('welcome');
}

$('go-register').addEventListener('click', () => openAuth('register'));
$('go-login').addEventListener('click', () => openAuth('login'));
$('auth-back').addEventListener('click', () => show('welcome'));

function openAuth(mode) {
  authMode = mode;
  $('auth-title').textContent = mode === 'register' ? 'הרשמה' : 'כניסה';
  $('auth-submit').textContent = mode === 'register' ? 'הרשמה' : 'כניסה';
  $('a-pass').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  const reg = mode === 'register';
  $('email-field').hidden = !reg;
  $('a-email').required = reg;
  $('a-pass-hint').hidden = !reg;
  $('a-user-hint').hidden = !reg;
  $('a-user').maxLength = reg ? 20 : 254;
  $('a-user-label').textContent = reg ? 'שם משתמש' : 'שם משתמש או מייל';
  $('auth-switch-note').textContent = reg ? 'כבר יש חשבון?' : 'עוד אין חשבון?';
  $('auth-switch').textContent = reg ? 'כניסה' : 'הרשמה';
  $('auth-error').hidden = true;
  validateAuth(false);
  show('auth');
  setupGoogle();
}

function afterLogin(out) {
  account = out.user;
  profile = out.profile || emptyProfile(out.user.displayName);
  loadRankedRooms();
  recoverPurchases();
  loadReferral(); loadFeatures();
  $('f-name').value = account.displayName;
  if (friendMode && urlCode) loadFriendRoom(urlCode);
  show('join');
  if (out.referralRecorded === true) {
    try { localStorage.removeItem('hazira:ref'); } catch {}
    toast('ההזמנה נרשמה — סיימו משחק ראשון על גביעים ושניכם תקבלו 500 מטבעות');
  } else if (out.referralRecorded === false) {
    try { localStorage.removeItem('hazira:ref'); } catch {}
    toast(out.referralWarning || REFERRAL_WARNING);
  }
}

// הצטרפות עם קוד: החדר והעלות נקבעו על ידי המזמין, אז נועלים את הבחירה.
async function loadFriendRoom(code) {
  try {
    const token = auth.getToken(); const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    if (!res.ok) return;
    const out = await res.json();
    if (out.ranked?.roomId) {
      quickRoomId = out.ranked.roomId;
      friendRoomLocked = true;
      renderRankedRooms();
    }
  } catch { /* השרת יאכוף בכל מקרה בהצטרפות ובגבייה */ }
}

let googleReady = false;
async function setupGoogle() {
  if (googleReady) return;
  const st = await auth.authStatus();
  if (!st.googleClientId) { $('g-unavailable').hidden = false; return; }
  try {
    await new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = 'https://accounts.google.com/gsi/client';
      sc.onload = resolve; sc.onerror = reject;
      document.head.appendChild(sc);
    });
    window.google.accounts.id.initialize({
      client_id: st.googleClientId,
      callback: async (resp) => {
        try { afterLogin(await auth.googleLogin(resp.credential, referralCode())); }
        catch (err) { $('auth-error').textContent = err.message; $('auth-error').hidden = false; }
      },
    });
    window.google.accounts.id.renderButton($('g-btn'), { theme: 'outline', size: 'large', text: 'continue_with', locale: 'he', width: 280 });
    $('g-box').hidden = false;
    googleReady = true;
  } catch { /* בלי גוגל נשארים עם מייל */ }
}

function fieldError(id, msg) {
  const el = $(id); el.textContent = msg || ''; el.hidden = !msg;
  return !msg;
}
// זהה ל-USERNAME_RE בשרת (accounts.js): גם עברית
const USERNAME_RE = /^[a-zA-Z0-9\u0590-\u05FF_.-]{3,20}$/;
function validateAuth(showErrors = true) {
  const reg = authMode === 'register';
  const email = $('a-email').value.trim(), user = $('a-user').value.trim(), pass = $('a-pass').value;
  let ok = true;
  if (reg) ok = fieldError('a-email-error', showErrors && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? 'כתובת המייל לא תקינה' : '') && ok;
  const userBad = reg ? !USERNAME_RE.test(user) : user.length < 3;
  ok = fieldError('a-user-error', showErrors && user && userBad ? (reg ? 'שם משתמש: 3 עד 20 תווים בעברית או באנגלית, ספרות, נקודה, מקף או קו תחתון' : 'הזינו שם משתמש או מייל') : '') && ok;
  ok = fieldError('a-pass-error', showErrors && pass && pass.length < 8 ? 'הסיסמה חייבת להכיל לפחות 8 תווים' : '') && ok;
  const complete = (!reg || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) && !userBad && pass.length >= 8;
  $('auth-submit').disabled = !complete;
  return complete;
}
for (const id of ['a-email', 'a-user', 'a-pass']) $(id).addEventListener('input', () => validateAuth(true));
$('pass-toggle').addEventListener('click', () => {
  const input = $('a-pass'), showPass = input.type === 'password';
  input.type = showPass ? 'text' : 'password';
  $('pass-toggle').textContent = showPass ? 'הסתרה' : 'הצגה';
  $('pass-toggle').setAttribute('aria-pressed', String(showPass));
  $('pass-toggle').setAttribute('aria-label', showPass ? 'הסתרת סיסמה' : 'הצגת סיסמה');
  input.focus();
});
$('auth-switch').addEventListener('click', () => openAuth(authMode === 'register' ? 'login' : 'register'));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!validateAuth(true)) return;
  const submit = $('auth-submit');
  const username = $('a-user').value.trim();
  const email = $('a-email').value.trim();
  const password = $('a-pass').value;
  submit.disabled = true;

  try {
    const out = authMode === 'register'
      ? await auth.register({ username, password, displayName: username, email, referralCode: referralCode() })
      : await auth.login({ username, password });
    afterLogin(out);
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').hidden = false;
  } finally {
    validateAuth(false);
  }
});

let featuresState = null;
async function loadFeatures() {
  if (!account) return;
  try {
    const res = await fetch('/api/me/features', { headers: { authorization: `Bearer ${auth.getToken()}` } });
    if (!res.ok) return;
    featuresState = await res.json();
    const f = featuresState, box = $('features-box');
    const missions = f.missions.map(m => `<div class="mission"><span>${esc(m.nameHe)} · ${m.progress}/${m.target}</span>${m.claimed ? '<b>נאסף ✓</b>' : m.progress >= m.target ? `<button type="button" class="btn primary" data-mission="${m.id}">אספו ${m.reward} 🪙</button>` : `<span>${m.reward} 🪙</span>`}</div>`).join('');
    const friends = f.friendBoard?.length ? `<div class="hint">חברים: ${f.friendBoard.map(x => `${x.online ? '🟢' : '⚪'} ${esc(x.name)} (${x.trophies}🏆)`).join(' · ')}</div>` : '';
    const claimable = f.missions.some(m => !m.claimed && m.progress >= m.target);
    box.innerHTML = `<details class="home-more" ${claimable ? 'open' : ''}><summary>🏅 ליגה ומשימות${claimable ? ' · יש פרס לאסוף 🎁' : ''}</summary><div class="features-card">
      ${f.notifications.map(n => `<div class="notice">🔔 ${esc(n.text)}</div>`).join('')}
      <div><b>🏅 ליגה שבועית: ${esc(f.weekly.league.nameHe)}</b> · ${f.weekly.points} נק׳${f.weekly.next ? ` · עוד ${f.weekly.toNext} לליגת ${esc(f.weekly.next.nameHe)}` : ''}${f.weekly.promotionZone ? ' · אזור עלייה 🔥' : ''}${f.weekly.demotionRisk ? ' · סכנת ירידה ⚠️' : ''}</div>
      <div>📅 היום: <b>${esc(f.categoryOfDay?.name || '')}</b> · +${f.categoryBonus} 🪙 ${f.categoryBonusClaimed ? '✓' : ''}</div>
      <div class="missions-title">🎯 משימות יומיות</div>${missions}${friends}</div></details>`;
    box.hidden = false;
    box.querySelectorAll('[data-mission]').forEach(b => b.addEventListener('click', async () => {
      const r = await fetch('/api/me/missions/claim', { method: 'POST', headers: { authorization: `Bearer ${auth.getToken()}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: b.dataset.mission }) });
      if (r.ok) { toast('הפרס נוסף ליתרה 🎁'); loadFeatures(); }
    }));
    if (!f.tutorialDone && !localStorage.getItem('hazira:tutorial')) {
      localStorage.setItem('hazira:tutorial', '1');
      toast('אמרו מה רואים בתמונה. הראשון שמגיע ל־2 ניצחונות מנצח!', 6000);
      fetch('/api/me/tutorial-done', { method: 'POST', headers: { authorization: `Bearer ${auth.getToken()}` } }).catch(() => {});
    }
  } catch {}
}
let referralState = null;
async function loadReferral() {
  try {
    const res = await fetch('/api/me/referral', { headers: { authorization: `Bearer ${auth.getToken()}` } });
    if (!res.ok) return;
    referralState = await res.json();
    $('referral-box').hidden = false;
    $('referral-link').value = referralState.link;
    const next = referralState.milestones.find(m => referralState.qualified < m.count);
    $('referral-progress').textContent =
      `הקוד שלכם: ${referralState.code} · חברים שסיימו משחק ראשון: ${referralState.qualified}` +
      (next ? ` · עוד ${next.count - referralState.qualified} לפרס ${next.coins.toLocaleString('he-IL')} מטבעות` : ' · כל המדרגות הושלמו');
  } catch { /* הזמנה היא תוספת, לא חוסמת משחק */ }
}
$('referral-share')?.addEventListener('click', async () => {
  if (!account) return showWelcomeError();
  if (!referralState) return;
  const text = `בואו לשחק איתי דו קרב תמונות! נרשמים מהקישור, מסיימים משחק ראשון על גביעים, ושנינו מקבלים 500 מטבעות: ${referralState.link}`;
  if (navigator.share) { try { await navigator.share({ title: 'דו קרב תמונות', text }); return; } catch {} }
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
});
$('referral-copy')?.addEventListener('click', async () => {
  if (!account) return showWelcomeError();
  if (!referralState) return;
  try { await navigator.clipboard.writeText(referralState.link); $('referral-copy').textContent = 'הקישור הועתק'; }
  catch { $('referral-link').select(); }
});

bootstrap();

// ------------------------------------------------------------------ מצב

let stateAt = 0;
function applyState(next) {
  state = next;
  stateAt = performance.now();
  for (const id of ['wait-note', 'ready-note']) { const e = $(id); if (e) delete e.dataset.base; }
  deadlineAt = performance.now() + (next.deadlineInMs || 0);
  me = next.me;
  if (!me) return;
  next.players.forEach((p, i) => { if (!colors.has(p.id)) colors.set(p.id, playerColor(i)); });

  if (state.duel) {
    clock = {
      clocks: state.duel.clocks,
      activeId: state.duel.activeId,
      at: performance.now(),
      passLockMs: state.duel.passLockMs,
    };
  }

  if (next.phase !== soundPhase) {
    if (next.phase === 'duel') sounds.play('start');
    if (next.phase === 'duel_result') sounds.play(next.lastResult?.winnerId === me.id ? 'win' : 'lose');
    soundPhase = next.phase;
  }
  if(next.phase === 'duel' && next.duel?.activeId !== soundTurn) {
    if(next.duel?.activeId === me.id) sounds.play('turn');
    soundTurn = next.duel?.activeId;
  }
  // הקטגוריה שנבחרה הייתה תפוסה/לא תקפה והשרת שיבץ אחרת: מודיעים
  // במפורש, פעם אחת, במקום החלפה שקטה.
  const reassigned = me.categoryReassigned;
  if (reassigned) {
    const key = `${next.code}:${me.id}:${reassigned.requestedId}->${reassigned.assignedId}`;
    if (categoryNoticeShown !== key) {
      categoryNoticeShown = key;
      toast(reassigned.reason === 'taken'
        ? `הקטגוריה ${reassigned.requestedName || ''} כבר תפוסה, שובצתם לקטגוריה ${reassigned.assignedName}`
        : `הקטגוריה שנבחרה לא זמינה, שובצתם לקטגוריה ${reassigned.assignedName}`);
    }
  }
  // היריב ביטל שיבוץ מהיר בלובי: לא נשארים תלויים בחדר מת — חוזרים
  // אוטומטית לתור החיפוש (השרת כבר החזיר את הכרטיס שלנו לתור).
  if (next.cancelled && next.cancelled.byPlayerId !== me.id) {
    const key = `${next.code}:${next.cancelled.byPlayerId || ''}`;
    if (cancelledHandledFor !== key) {
      cancelledHandledFor = key;
      toast('היריב ביטל את המשחק — מחפשים יריב חדש');
      try { net?.close(); } catch {}
      net = null;
      writeStored({});
      queueNotice = 'היריב ביטל את המשחק — מחפשים יריב חדש';
      if (account && quickJoin) startQuickMatch(quickJoin.name, quickJoin.categoryId);
      else show('join');
    }
    return;
  }
  route();
}
let categoryNoticeShown = null;
let cancelledHandledFor = null;

function route() {
  if (state.mode === 'duel') return routeDuel();

  const inDuel = me.inDuel && state.phase === 'duel';
  if (state.phase === 'finished' || !me.alive) return renderOver();
  if (inDuel) return renderDuel();
  if (state.phase === 'pick' && state.controlId === me.id) return renderPick();
  if (state.phase === 'decision' && state.controlId === me.id) return renderDecide();
  if (state.phase === 'lobby') return renderWait();
  return renderWatch();
}

/** דו־קרב עצמאי: אין לוח ואין בחירת יריב, רק לובי ← זירה ← תוצאה. */
function routeDuel() {
  switch (state.phase) {
    case 'lobby':
    case 'duel_paused': return renderWait();
    case 'duel_intro': return renderIntro();
    case 'duel': return renderDuel();
    case 'duel_result':
    case 'finished': return renderOver();
    default: return renderWatch();
  }
}

function show(name) {
  if (!account && !['welcome','auth','loading'].includes(name)) name = 'welcome';
  for (const [key, el] of Object.entries(screens)) el.hidden = key !== name;
  // בדו־קרב כפתור הצלילים יושב בשורת המיקרופון ולא צף מעל "שלח" ו"דלג"
  const soundHome = name === 'duel' ? document.querySelector('.listen-head') : document.body;
  if (soundButton && soundButton.parentElement !== soundHome) soundHome.append(soundButton);
  // יוצאים ממסך הדו־קרב (סיבוב הסתיים, המתנה): המיקרופון נעצר אבל הבחירה
  // נשמרת, והוא נדלק שוב לבד כשמגיע התור שלי: בלי לבקש הפעלה בכל פעם
  if (name !== 'duel') { setMic(false, { keepWanted: true }); lastActiveId = null; }
  // משתמש רשום משחק בשם החשבון שלו, כך שההיסטוריה והשיאים מתייחסים לאותו אדם
  $('name-field').hidden = !!account;
  $('open-account').hidden = !accountsAvailable;
  renderTopbar(name);
}

// ------------------------------------------------------ ניווט וחזרה אחורה

let openOverlay = null;

/**
 * פתיחת שכבה דוחפת מצב להיסטוריה, כך שכפתור החזרה של הטלפון סוגר אותה
 * במקום לזרוק את השחקן מהמשחק — וזה הריפלקס הטבעי בטלפון.
 */
const NAV_FOR_OVERLAY = { store: 'nav-store', board: 'nav-board', history: 'nav-history', trophies: 'nav-profile' };
function setActiveNav(id) {
  for (const b of document.querySelectorAll('#bottom-nav button')) {
    const on = b.id === id;
    b.classList.toggle('on', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
}
function showOverlay(name) {
  setActiveNav(NAV_FOR_OVERLAY[name] || 'nav-home');
  if (openOverlay === name) return;
  openOverlay = name;
  document.body.classList.add('overlay-open');
  for (const [key, el] of Object.entries(overlays)) el.hidden = key !== name;
  history.pushState({ overlay: name }, '');
}

function closeOverlay({ fromHistory = false } = {}) {
  setActiveNav('nav-home');
  if (!openOverlay) return;
  openOverlay = null;
  document.body.classList.remove('overlay-open');
  for (const el of Object.values(overlays)) el.hidden = true;
  if (!fromHistory) history.back();
}

window.addEventListener('popstate', () => {
  if (openOverlay) closeOverlay({ fromHistory: true });
});

$('open-trophies').addEventListener('click', () => {
  renderTrophies();
  showOverlay('trophies');
});
$('trophies-back').addEventListener('click', () => closeOverlay());

$('nav-history').addEventListener('click', async () => {
  showOverlay('history');
  renderHistory(await fetchHistory());
});
$('history-back').addEventListener('click', () => closeOverlay());

// ------------------------------------------------------------------ חנות
const itemIcon = (k) => ({ energy: ICON.bolt, coins: ICON.coin, tickets: ICON.ticket })[k];
const curIcon = (c) => ({ gems: ICON.gem, coins: ICON.coin })[c];
async function refreshCrystalPrices(packs) {
  try {
    await ensureDigitalGoods();
    const details = await digitalGoods.getDetails(packs.map((p) => p.id));
    for (const d of details) {
      const el = document.querySelector(`[data-pack-price="${d.itemId}"]`);
      if (el) el.textContent = new Intl.NumberFormat('he-IL', { style:'currency', currency:d.price.currency }).format(d.price.value);
    }
  } catch (err) { digitalGoodsError = purchaseErrorText(err); const note=document.querySelector('.store-note'); if(note) note.textContent=digitalGoodsError; }
}
function renderStore() {
  const cfg = economyConfig;
  if (!cfg?.store) { $('store-body').innerHTML = '<p class="muted">החנות לא זמינה כרגע.</p>'; return; }
  const bal = $('store-balances');
  const { energy } = energyNow();
  bal.innerHTML = `<span>${ICON.bolt} ${energy} ברקים</span><span>${ICON.gem} ${profile.gems | 0} קריסטלים</span><span>${ICON.coin} ${profile.coins | 0} מטבעות</span><span>${ICON.ticket} ${profile.tickets | 0} כרטיסים</span>`;
  const sec = (title, kind) => {
    const items = cfg.store.filter((i) => i.kind === kind);
    return `<h3 class="store-sec">${title}</h3><div class="store-grid">${items.map((i) => {
      const [cur, price] = Object.entries(i.cost)[0];
      const poor = (profile[cur] | 0) < price;
      return `<button type="button" class="store-item" data-item="${esc(i.id)}" ${poor ? 'disabled' : ''}>
        <span class="amt"><bdi dir="ltr">+${i.amount}</bdi></span><span class="ico">${itemIcon(kind)}</span>
        <span class="price">${price}${curIcon(cur)}</span></button>`;
    }).join('')}</div>`;
  };
  const packs = [...(economyConfig.billing?.packs?.length ? economyConfig.billing.packs : [
    { id:'gems_100', gems:100, priceIls:3.5 }, { id:'gems_550', gems:550, priceIls:14.9 },
    { id:'gems_1200', gems:1200, priceIls:29.9 }, { id:'gems_2800', gems:2800, priceIls:59.9 }])].sort((a,b)=>a.gems-b.gems);
  const canBuy = !!economyConfig.billing?.enabled;
  const crystals = `${featuresState?.firstPurchaseBonusAvailable ? `<div class="notice">🎁 רכישה ראשונה: +${featuresState.firstPurchaseBonusCoins.toLocaleString('he-IL')} 🪙 בונוס</div>` : ''}<p class="muted hint">🎁 הטבת השקה: עד 10 ברקים, ברק חוזר כל 15 דקות</p><h3 class="store-sec">קריסטלים בתשלום</h3><div class="store-grid crystal-grid">${packs.map((pk) => `
    <button type="button" class="store-item crystal-pack" data-pack="${esc(pk.id)}" ${canBuy ? '' : 'disabled'}>
      
      <span class="amt">${pk.gems}</span><span class="ico">${ICON.gem}</span>
      <span>קריסטלים</span><span class="price" data-pack-price="${esc(pk.id)}">₪${Number(pk.priceIls).toFixed(2)}</span>
    </button>`).join('')}</div>
    <p class="store-note">${canBuy ? 'הרכישה מתבצעת דרך Google Play.' : 'הרכישה אינה זמינה כרגע בשרת. נסו שוב מאוחר יותר.'}</p>`;
  $('store-body').innerHTML = `${crystals}${sec('אנרגיה', 'energy')}${sec('מטבעות', 'coins')}${sec('כרטיסי אירוע', 'tickets')}`;
  if (canBuy && 'getDigitalGoodsService' in window) refreshCrystalPrices(packs);
}

function openStore() {
  if (!account) { toast('החנות זמינה למשתמשים רשומים'); return; }
  renderStore();
  showOverlay('store');
}
document.querySelectorAll('[data-store]').forEach((b) => b.addEventListener('click', openStore));
$('store-back').addEventListener('click', () => closeOverlay());
$('store-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-item]');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await fetch('/api/me/store/buy', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.getToken()}` },
      body: JSON.stringify({ itemId: btn.dataset.item }),
    });
    const out = await res.json();
    if (res.ok) { profile = { ...profile, ...out.profile }; toast('נקנה ✓'); } else toast(out.error || 'הקנייה נכשלה');
  } catch { toast('אין חיבור, נסו שוב'); }
  renderStore(); updateChips(); renderRankedRooms();
});

$('nav-board').addEventListener('click', async () => {
  showOverlay('board');
  renderLeaderboard(await fetchLeaderboard());
});
$('board-back').addEventListener('click', () => closeOverlay());

const openProfile = () => { renderTrophies(); showOverlay('trophies'); };
$('open-account').addEventListener('click', openProfile);
$('nav-profile').addEventListener('click', openProfile);
$('nav-store').addEventListener('click', openStore);
$('nav-home').addEventListener('click', () => { closeOverlay(); window.scrollTo({top:0,behavior:'smooth'}); });

/**
 * היסטוריה של משתמש רשום מגיעה מהשרת. אורח מקבל את מה שנשמר בטלפון —
 * פחות, אבל עדיף על מסך ריק שלא מסביר למה הוא ריק.
 */
async function fetchHistory() {
  if (!account) return { local: true, duels: readLocalHistory() };
  try {
    return { local: false, duels: (await auth.history(40)).duels };
  } catch (err) {
    return { local: false, duels: [], error: err.message };
  }
}

let boardBy = 'trophies';

async function fetchLeaderboard() {
  if (!accountsAvailable) return { players: [], unavailable: true };
  try {
    return { by: boardBy, players: (await auth.leaderboard(25, boardBy)).players };
  } catch (err) {
    return { by: boardBy, players: [], error: err.message };
  }
}

$('board-tabs').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-by]');
  if (!btn || btn.dataset.by === boardBy) return;
  boardBy = btn.dataset.by;
  for (const b of $('board-tabs').querySelectorAll('button')) b.classList.toggle('on', b === btn);
  renderLeaderboard(await fetchLeaderboard());
});

function renderHistory({ duels, local, error }) {
  const list = $('history-list');
  if (error) { list.innerHTML = `<p class="empty-note">${esc(error)}</p>`; return; }
  if (!duels.length) {
    list.innerHTML = `<p class="empty-note">${
      local ? 'עדיין אין דו־קרבות. הירשמו כדי לשמור היסטוריה מלאה בין מכשירים.'
            : 'עדיין אין דו־קרבות.'}</p>`;
    return;
  }

  list.innerHTML = duels.map((d) => {
    const when = new Date(d.playedAt).toLocaleDateString('he-IL', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
    const against = d.opponentName ? ` · מול ${esc(d.opponentName)}` : '';
    return `
      <div class="history-row ${d.won ? 'won' : 'lost'}">
        <span class="mark">${d.won ? '🏆' : '·'}</span>
        <span>
          <b>${esc(d.category || 'דו־קרב')}</b>
          <span>${when}${against} · ${d.correct} תשובות${d.passes ? `, ${d.passes} ויתורים` : ''}</span>
        </span>
        <span class="xp">+${d.xpGained || 0}</span>
      </div>`;
  }).join('');
}

function renderLeaderboard({ players, unavailable, error, by = 'trophies' }) {
  const list = $('board-list');
  if (unavailable) {
    list.innerHTML = '<p class="empty-note">טבלת השיאים דורשת חשבון — היא אינה זמינה כרגע.</p>';
    return;
  }
  if (error) { list.innerHTML = `<p class="empty-note">${esc(error)}</p>`; return; }
  if (!players.length) {
    list.innerHTML = '<p class="empty-note">אף אחד עוד לא נרשם. תהיו הראשונים.</p>';
    return;
  }

  list.innerHTML = players.map((p) => `
    <div class="board-row ${p.rank <= 3 ? 'top' : ''} ${account && p.name === account.displayName ? 'me' : ''}">
      <span class="rank">${p.rank}</span>
      <span>
        <b>${esc(p.name)}</b>
        <span>${by === 'xp'
          ? `${p.wins} ניצחונות · ${p.duels} דו־קרבות`
          : `${p.rankedWins || 0} ניצחונות מדורגים`}</span>
      </span>
      <span class="xp">${by === 'xp' ? p.xp : `🏆 ${p.trophyPoints || 0}`}</span>
    </div>`).join('');
}

// היסטוריה מקומית לאורחים — מה שהשרת שומר לרשומים
const LOCAL_HISTORY_KEY = 'hazira:history';

function readLocalHistory() {
  try {
    return JSON.parse(window.localStorage.getItem(LOCAL_HISTORY_KEY) || '[]');
  } catch {
    return [];
  }
}

function pushLocalHistory(entry) {
  try {
    const rows = [entry, ...readLocalHistory()].slice(0, 40);
    window.localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(rows));
  } catch { /* מצב פרטי */ }
}

function updateChips() {
  if (!account) return;
  $('chip-coins').textContent = String(profile.coins | 0);
  $('chip-points').textContent = String(profile.trophyPoints | 0);
  $('chip-gems').textContent = String(profile.gems | 0);
  renderEnergyChip();
}

/** הסרגל מיותר בתוך דו־קרב — שם כל פיקסל שייך לתמונה ולשעון. */
function renderTopbar(screen) {
  // מוסתר רק בדו־קרב, שם כל פיקסל שייך לתמונה ולשעון, ובמסכי הכניסה
  // שעוד אין בהם למי להציג התקדמות
  const show_ = !['duel', 'welcome', 'auth'].includes(screen);
  $('topbar').hidden = !show_; const bn=$('bottom-nav'); if(bn) bn.hidden = !show_ || !account;
  if (!show_) return;

  const p = levelProgress(profile.xp);
  $('chip-level').textContent = `רמה ${p.level}`; const ln=$('chip-level-num'); if(ln) ln.textContent=p.level;
  $('chip-bar').style.width = `${Math.round(p.ratio * 100)}%`;
  $('chip-trophies').textContent = `🏆 ${Object.keys(profile.trophies).length}`;
  // יתרות המשחק המדורג מוצגות רק למשתמשים מחוברים — אצל אורחים אין סליקה
  $('chip-economy').hidden = !account;
  $('chip-gemsbtn').hidden = !account;
  if (account) $('chip-gems').textContent = String(profile.gems | 0);
  renderEnergyChip();
  if (account) {
    $('chip-coins').textContent = String(profile.coins | 0);
    $('chip-points').textContent = String(profile.trophyPoints | 0);
  }
}

function renderTrophies() {
  const owned = profile.trophies;
  const p = levelProgress(profile.xp);

  $('profile-summary').innerHTML = [
    ['רמה', p.level], ['ניצחונות', profile.wins], ['דו־קרבות', profile.duels],
    ['תשובות', profile.correct], ['רצף שיא', profile.bestStreak],
    ['הכי מהיר', profile.fastestMs === null ? '—' : `${(profile.fastestMs / 1000).toFixed(1)}ש׳`],
  ].map(([label, value]) => `<div><b>${esc(value)}</b><span>${label}</span></div>`).join('');

  $('account-row').innerHTML = account
    ? `<div>מחובר כ־<b>${esc(account.displayName)}</b></div>
       <button class="btn ghost block" id="btn-logout">יציאה מהחשבון</button>
       <button class="btn block danger" id="btn-delete-account">מחיקת החשבון לצמיתות</button>`
    : `<div class="muted">לא מחוברים — צריך להירשם או להתחבר כדי לשחק.</div>${
        accountsAvailable ? '<button class="btn primary block" id="btn-signup">הרשמה לשמירה בענן</button>' : ''}`;

  $('btn-logout')?.addEventListener('click', async () => {
    await auth.logout();
    account = null;
    economyConfig = null;
    $('topbar').hidden = true; const bn=$('bottom-nav'); if(bn) bn.hidden=true;
    $('room-cards').innerHTML = '';
    $('store-body').innerHTML = ''; $('store-balances').innerHTML = '';
    $('account-row').innerHTML = ''; $('profile-summary').innerHTML = ''; $('trophy-grid').innerHTML = '';
    referralState = null;
    $('referral-box').hidden = true;
    profile = loadProfile(window.localStorage);
    closeOverlay();
    show('welcome');
  });
  $('btn-delete-account')?.addEventListener('click', async () => {
    const sure = window.confirm('למחוק את החשבון לצמיתות? ההיסטוריה, הפרופיל וההתקדמות בענן יימחקו ואי אפשר לשחזר.');
    if (!sure) return;
    const twice = window.confirm('בטוח? הפעולה מוחקת גם את כל הדו־קרבות והגביעים שנשמרו בחשבון.');
    if (!twice) return;
    await auth.deleteAccount();
    try { await auth.logout(); } catch { /* החשבון כבר נמחק בשרת */ }
    account = null;
    referralState = null;
    $('referral-box').hidden = true;
    profile = loadProfile(window.localStorage);
    closeOverlay();
    show('welcome');
  });
  $('btn-signup')?.addEventListener('click', () => {
    closeOverlay();
    openAuth('register');
  });

  $('trophy-grid').innerHTML = TROPHIES.map((t) => `
    <div class="trophy-card ${owned[t.id] ? '' : 'locked'}">
      <span class="ico">${t.icon}</span>
      <b>${esc(t.name)}</b>
      <span>${esc(t.desc)}</span>
    </div>`).join('');
}

const playerById = (id) => state.players.find((p) => p.id === id) || null;

// ------------------------------------------------------------------ לובי

const BOT_LABEL = '🤖 בוט · בלי גביעים';
function renderWait() {
  show('wait');
  $('wait-name').textContent = me.name;
  $('wait-cat').textContent = state.randomCategories ? 'קטגוריה אקראית בכל סיבוב'
    : me.categoryReassigned
      ? `${me.category} (שובצתם מחדש: ${me.categoryReassigned.reason === 'taken' ? 'הקטגוריה שבחרתם תפוסה' : 'הקטגוריה שבחרתם לא זמינה'})`
      : me.category;

  const duelMode = state.mode === 'duel';
  const quickRoom = !!state.quick; // משחק חבר מציג הזמנה, אקראי לא
  const ready = state.players.length >= 2 && state.players.every(p => p.connected);
  const mineReady = state.readiness?.playerIds.includes(me.id);
  const paused = state.phase === 'duel_paused';

  // בדו־קרב רגיל מזמינים את היריב מהמסך הזה, ומי שמוכן פותח.
  // במשחק מהיר היריב נבחר אקראית — אין למי לשלוח הזמנה, אז מסתירים את הבלוק.
  $('invite').hidden = !duelMode || ready || paused || quickRoom;
  $('wait-start').hidden = !(duelMode && ready);
  $('wait-start').disabled = !!mineReady;
  $('wait-start').textContent = mineReady ? 'אישרת מוכנות — ממתינים ליריב' : paused ? 'חזרתי — מוכן להמשיך' : 'אני מוכן — מתחילים כששנינו מאשרים';
  if (state.bot && !mineReady) $('wait-start').textContent = paused ? 'חזרתי — ממשיכים' : 'מתחילים';
  if (duelMode && !ready && !paused && !quickRoom) renderInvite();

  $('wait-note').textContent = duelMode
    ? (ready ? `${paused ? 'המשחק נעצר. ' : ''}מול ${opponent()?.name} · ${opponentCategory()} · נדרש אישור משניכם` : quickRoom ? 'היריב האקראי עוד לא התחבר — אפשר להמתין או לצאת ולחפש שוב' : 'היריב לא מחובר — המשחק לא יתחיל')
    : (ready ? `${state.players.length} מתמודדים בזירה — ממתינים לפתיחה` : 'ממתינים למתמודדים נוספים…');

  if (state.bot) $('wait-note').textContent = `${paused ? 'המשחק נעצר. ' : ''}${BOT_LABEL}`;

  renderMiniBoard($('wait-board'));
}

const opponent = () => state.players.find((p) => p.id !== me.id) || null;
const opponentCategory = () => opponent()?.category || '—';

let inviteDrawn = false;
let inviteUrl = null;

function renderInvite() {
  $('invite-code').textContent = state.code || '····';
  if (inviteDrawn || !state.code) return;
  inviteDrawn = true;

  // הקישור מגיע מהשרת ולא מ-location, כי מאחורי מנהרה או שרת מתארח
  // הכתובת שהיריב צריך אינה בהכרח זו שפתוחה אצלי
  fetch(`/api/rooms/${state.code}`, { headers: auth.getToken() ? { authorization: `Bearer ${auth.getToken()}` } : {} })
    .then((r) => r.json())
    .then(({ joinUrl }) => {
      inviteUrl = joinUrl || `${location.origin}/player.html?code=${state.code}`;
      $('invite-link').textContent = inviteUrl;
    })
    .catch(() => {
      inviteUrl = `${location.origin}/player.html?code=${state.code}`;
      $('invite-link').textContent = inviteUrl;
    });

  fetch(`/api/rooms/${state.code}/qr.svg`, { headers: auth.getToken() ? { authorization: `Bearer ${auth.getToken()}` } : {} })
    .then((r) => r.text())
    .then((svg) => { $('invite-qr').innerHTML = svg; })
    .catch(() => { inviteDrawn = false; });
}

/**
 * שיתוף ההזמנה. בטלפון navigator.share פותח את תפריט השיתוף של המערכת
 * (וואטסאפ, הודעות); בדפדפן שולחני נופלים להעתקה ללוח.
 */
$('invite-copy')?.addEventListener('click', async () => {
  const url = inviteUrl || `${location.origin}/player.html?code=${state?.code || ''}`;
  try { await navigator.clipboard.writeText(url); toast('קישור ההזמנה הועתק'); }
  catch { toast(url); }
});
$('invite-share').addEventListener('click', async () => {
  const url = inviteUrl || `${location.origin}/player.html?code=${state?.code || ''}`;
  const text = `בוא/י נשחק דו קרב תמונות — דו־קרב ראש בראש. הקישור שלך: ${url}`;
  const btn = $('invite-share');

  if (navigator.share) {
    try {
      await navigator.share({ title: 'דו קרב תמונות', text });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return; // המשתמש סגר את תפריט השיתוף
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    btn.textContent = 'הקישור הועתק ✓';
    setTimeout(() => { btn.textContent = 'שליחת הזמנה'; }, 2500);
  } catch {
    toast('העתיקו את הקישור שמופיע למטה');
  }
});

$('wait-start').addEventListener('click', (e) => {
  e.currentTarget.disabled = true;
  net.send({ t: state.phase === 'duel_paused' ? 'resume' : 'start', epoch: state.readiness?.epoch });
});

// יציאה מהזירה: ניתוק, מחיקת החדר השמור וחזרה לדף הבית — היציאה היחידה
// מחדר שהיריב עזב, וגם הדרך לצאת מחיפוש אקראי שנתקע.
function goHome() {
  try { net?.close(); } catch { /* כבר סגור */ }
  net = null;
  writeStored({});
  inviteDrawn = false;
  location.href = '/';
}

// משחק מדורג או סידרה באמצע: עזיבה היא הפסד טכני. אחרת זו סתם יציאה.
function seriesInProgress() {
  if (state?.bot) return false; // אימון מול בוט: יציאה בלי הפסד טכני
  return state?.mode === 'duel' && state.players?.length === 2
    && !state.matchWinnerId && (state.series?.round || 0) > 0 && state.phase !== 'lobby';
}

function leaveGame() {
  if (seriesInProgress()) {
    const ranked = state.ranked ? ' דמי הכניסה לא יוחזרו ותאבד גביעים.' : '';
    if (!confirm(`לעזוב את כל המשחק? זה הפסד טכני במשחק כולו והיריב מנצח.${ranked}`)) return;
    net?.send({ t: 'leave' });
    // נותנים להודעה לצאת לפני סגירת החיבור
    setTimeout(goHome, 300);
    return;
  }
  net?.send({ t: 'leave' });
  setTimeout(goHome, 150);
}

$('wait-leave').addEventListener('click', leaveGame);
$('btn-leave-match').addEventListener('click', leaveGame);
$('over-leave').addEventListener('click', leaveGame);

// ספירות לאחור: ניצחון טכני אחרי התנתקות, ומגבלת זמן ללחיצת אישור
function countdownText() {
  if (!state || !stateAt) return '';
  const elapsed = performance.now() - stateAt;
  const oppId = opponent()?.id;
  const dc = oppId != null ? state.disconnectMs?.[oppId] : null;
  if (dc != null) return ` הניצחון הטכני שלך בעוד ${Math.max(0, Math.ceil((dc - elapsed) / 1000))} שניות אם היריב לא יחזור.`;
  const mineDc = me ? state.disconnectMs?.[me.id] : null;
  if (mineDc != null) return ` חזרו תוך ${Math.max(0, Math.ceil((mineDc - elapsed) / 1000))} שניות או שהמשחק יוכרע ליריב.`;
  const rd = state.readiness?.deadlineMs;
  if (rd != null) {
    const left = Math.max(0, Math.ceil((rd - elapsed) / 1000));
    return state.readiness.playerIds.includes(me?.id)
      ? ` ליריב נותרו ${left} שניות ללחוץ, אחרת אתה מנצח טכנית.`
      : ` לחצו תוך ${left} שניות, אחרת המשחק יוכרע ליריב.`;
  }
  return '';
}
setInterval(() => {
  if (!state) return;
  const w = $('wait-note'); const r = $('ready-note');
  for (const el of [w, r]) {
    if (!el || el.closest('[hidden]')) continue;
    const base = el.dataset.base ?? el.textContent;
    el.dataset.base = base;
    el.textContent = base + countdownText();
  }
}, 1000);

function renderIntro() {
  show('intro');
  const duel = state.duel;
  if (!duel) return;
  const iChallenge = duel.challengerId === me.id;
  $('intro-versus').textContent = `${me.name} נגד ${opponent()?.name || 'היריב'}`;
  $('intro-cat').textContent = duel.category;
  const role = iChallenge
    ? 'אתה המאתגר — אתה מתחיל, בקטגוריה שלו'
    : 'אתה המותקף — משחקים בקטגוריה שלך';
  $('intro-role').textContent = duel.decider
    ? `סיבוב מכריע בקטגוריה אקראית! ${role.replace('בקטגוריה שלו', 'בקטגוריה אקראית').replace('בקטגוריה שלך', 'בקטגוריה אקראית')}`
    : role;
  if (state.bot) $('intro-role').textContent = BOT_LABEL;
}

function renderWatch() {
  show('watch');
  const controller = playerById(state.controlId);
  const labels = {
    pick: ['בחירת יריב', `${controller?.name || '—'} בוחר את מי לתקוף`],
    duel_intro: ['מתחיל דו־קרב', state.duel ? `${playerById(state.duel.challengerId)?.name} נגד ${playerById(state.duel.defenderId)?.name}` : '—'],
    duel: ['דו־קרב בעיצומו', state.duel ? `${state.duel.category}` : '—'],
    duel_result: ['הוכרע', state.lastResult ? `${playerById(state.lastResult.winnerId)?.name} ניצח` : '—'],
    decision: ['החלטה', `${controller?.name || '—'} מחליט אם לתקוף שוב`],
  };
  const [label, title] = labels[state.phase] || ['דו־קרב', '—'];
  $('watch-label').textContent = label;
  $('watch-title').textContent = title;
  renderMiniBoard($('watch-board'));

  $('watch-clocks').innerHTML = state.duel ? [state.duel.challengerId, state.duel.defenderId].map((id) => `
    <div><span>${esc(playerById(id)?.name || '')}</span><span class="clock" data-clock="${id}">--.-</span></div>`).join('') : '';
}

// ------------------------------------------------------------ בחירת יריב

function renderPick() {
  show('pick');
  $('pick-list').innerHTML = (state.options || []).map((o) => `
    <button class="opt" data-id="${o.id}" style="--opt-color:${colors.get(o.id)}">
      <b>${esc(o.name)}</b>
      <span class="cat">${esc(o.category)}</span>
      <span class="tiles">${o.tiles} משבצות</span>
    </button>`).join('');

  for (const btn of $('pick-list').children) {
    btn.addEventListener('click', () => {
      net.send({ t: 'challenge', defenderId: btn.dataset.id });
      btn.disabled = true;
    });
  }
}

function renderDecide() {
  show('decide');
  const r = state.lastResult;
  $('decide-note').textContent = r ? `הדחת את ${playerById(r.loserId)?.name} וזכית ב-${r.conquered} משבצות.` : '';
  for (const btn of document.querySelectorAll('[data-choice]')) {
    btn.onclick = () => net.send({ t: 'decide', choice: btn.dataset.choice });
  }
}

// ---------------------------------------------------------------- דו־קרב

function renderDuel() {
  show('duel');
  $('bot-tag').hidden = !state.bot;
  const duel = state.duel;
  const rivalId = duel.challengerId === me.id ? duel.defenderId : duel.challengerId;
  const myTurn = duel.activeId === me.id;

  const winsNow = state.series?.wins || {};
  $('duel-cat').textContent = duel.category + (duel.decider ? ' · מכריע אקראי' : '')
    + (state.series?.round ? ` · סיבוב ${state.series.round} · ${winsNow[me.id] || 0}:${winsNow[rivalId] || 0}` : '');
  if (duel.item?.credit) {
    $('d-credit').replaceChildren();
    const creditLink = document.createElement('a');
    creditLink.textContent = `תמונה: ${duel.item.credit}`;
    if (duel.item.source?.startsWith('https://commons.wikimedia.org/')) {
      creditLink.href = duel.item.source; creditLink.target = '_blank'; creditLink.rel = 'noopener noreferrer';
    }
    $('d-credit').append(creditLink);
    $('d-credit').hidden = false;
  } else {
    $('d-credit').hidden = true;
  }
  $('rival-name').textContent = playerById(rivalId)?.name || 'יריב';
  $('my-side').classList.toggle('active', myTurn);
  $('rival-side').classList.toggle('active', !myTurn);
  $('my-clock').dataset.clock = me.id;
  $('rival-clock').dataset.clock = rivalId;

  // תמונה חדשה — מאפסים את ההאזנה כדי שהתשובה הקודמת לא תיזקף לחדשה
  const src = duel.item?.image || duel.item?.text || null;
  if (src !== currentItem) {
    currentItem = src;
    if (duel.item?.image) {
      const imgEl = $('d-image');
      imgEl.onerror = () => {
        const fb = duel.item?.imageFallback;
        if (fb && imgEl.src !== fb) { imgEl.src = fb; return; }
        toast('התמונה לא נטענה, אפשר לדלג עליה');
      };
      $('d-image').src = duel.item.image;
      $('d-image').hidden = false;
    } else {
      $('d-image').hidden = true;
    }
    $('d-text').textContent = duel.item?.text || '';
    $('d-text').hidden = !duel.item?.text;
    listener.reset();
    renderLive({ verdict: 'none', score: 0 }, '');
  }

  // המיקרופון פועל רק כשהתור שלי — אחרת אנחנו מקליטים סתם
  if (duel.activeId !== lastActiveId) {
    lastActiveId = duel.activeId;
    listener.reset();
    if (myTurn && micWanted) setMic(true);
    else if (!myTurn) setMic(false, { keepWanted: true });
  }

  renderLastTurn(duel.lastTurn);
  renderStreak(duel);
  $('d-veil').hidden = myTurn;
  $('d-veil-text').textContent = `התור של ${playerById(rivalId)?.name || 'היריב'}`;
  $('btn-pass').disabled = !myTurn;
  $('typed-input').disabled = !myTurn;
  $('typed-form').querySelector('button').disabled = !myTurn;
}

$('btn-pass').addEventListener('click', () => net.send({ t: 'pass' }));

// הכנעת סיבוב: מפסידים רק את הסיבוב הנוכחי, המשחק (הטובים משלושה) נמשך
$('btn-surrender').addEventListener('click', () => {
  if (confirm('לוותר על הסיבוב הזה? הנקודה של הסיבוב הולכת ליריב, והמשחק נמשך.')) {
    net.send({ t: 'surrender' });
  }
});

$('typed-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('typed-input').value.trim();
  if (!text) return;
  net.send({ t: 'answer', text });
  $('typed-input').value = '';
});

function renderLive(live, transcript) {
  const el = $('d-transcript');
  el.textContent = transcript?.trim() || '…';
  el.className = `transcript ${live?.verdict === 'correct' ? 'correct' : live?.verdict === 'near' ? 'near' : micOn ? 'listening' : ''}`;
  const bar = $('d-bar');
  bar.style.width = `${Math.round((live?.score || 0) * 100)}%`;
  bar.style.background = live?.verdict === 'correct' ? 'var(--good)'
    : live?.verdict === 'near' ? 'var(--warn)' : 'var(--line)';
}

/**
 * מה קרה בתור הקודם. הניסוח שהתקבל מוצג תמיד — גם כשהוא זהה לתשובה —
 * כדי שברור על מה בדיוק ניתנה הנקודה ומה המנוע שמע.
 */
function renderLastTurn(turn) {
  const box = $('d-last-turn');
  if (!turn) { box.hidden = true; return; }
  box.hidden = false;
  box.className = `last-turn ${turn.outcome}`;

  const who = turn.playerId === me.id ? 'אתה' : (playerById(turn.playerId)?.name || 'היריב');
  const said = turn.transcript || turn.heard;
  const parts = [`<div class="lt-head">${turn.outcome === 'correct' ? '✓' : '✗'} ${esc(turn.answer)}</div>`];

  if (turn.outcome === 'correct') {
    parts.push(`<div class="lt-said">${esc(who)}: “${esc(said || turn.answer)}”</div>`);
    if (turn.matched && turn.matched !== turn.answer) {
      parts.push(`<div class="lt-note">התקבל כ“${esc(turn.matched)}”</div>`);
    }
    parts.push(`<div class="lt-note">${(turn.ms / 1000).toFixed(1)} שניות</div>`);
  } else {
    parts.push(`<div class="lt-said">${turn.playerId === me.id ? 'ויתרת' : `${esc(who)} ויתר`}${said ? ` · נשמע: “${esc(said)}”` : ''}</div>`);
  }
  box.innerHTML = parts.join('');
}

/** הרצף הנוכחי שלי, מוצג רק כששווה להתרגש ממנו. */
function renderStreak(duel) {
  const mine = duel.streak?.[me.id] ?? 0;
  const chip = $('streak-chip');
  chip.hidden = mine < 2;
  if (mine >= 2) {
    chip.textContent = `🔥 רצף שלך ${mine}`;
    if (mine !== lastStreak) {
      // אנימציה מחדש בכל עלייה, אחרת הרצף מרגיש סטטי
      chip.style.animation = 'none';
      void chip.offsetWidth;
      chip.style.animation = '';
    }
  }
  lastStreak = mine;
}

function onAnswer(msg) {
  sounds.play(msg.correct ? 'correct' : 'wrong');
  const flash = $('flash');
  flash.className = `flash ${msg.correct ? 'correct' : 'pass'}`;
  setTimeout(() => { flash.className = 'flash'; }, 620);
  if (msg.playerId === me?.id && msg.correct && navigator.vibrate) {
    navigator.vibrate(msg.streak >= 3 ? [40, 50, 40] : 60);
  }
}

// ------------------------------------------------------------ סיום המשחק

function renderOver() {
  show('over');
  const duelMode = state.mode === 'duel';
  const result = state.lastResult;
  const won = duelMode ? result?.winnerId === me.id : state.winnerId === me.id;

  if (duelMode) {
    const matchWinnerId = state.matchWinnerId || null;
    const matchOver = !!matchWinnerId;
    const matchWon = matchWinnerId === me.id;
    $('over-title').textContent = matchOver
      ? (matchWon ? '🏆 ניצחת במשחק' : 'הפסדת במשחק')
      : (won ? '🏆 לקחת את הסיבוב' : 'הפסדת בסיבוב');
    const surrendered = result?.surrenderedBy
      ? ` · ${result.surrenderedBy === me.id ? 'נכנעת' : `${esc(playerById(result.surrenderedBy)?.name || 'היריב')} נכנע`}`
      : '';
    const mine = result?.loserId === me.id;
    const techText = mine
      ? { left: 'עזבת את המשחק', disconnect: 'התנתקת ולא חזרת בזמן', timeout: 'לא לחצת בזמן' }
      : { left: 'עזב את המשחק', disconnect: 'התנתק ולא חזר בזמן', timeout: 'לא לחץ בזמן' };
    const loserName = mine ? '' : `${playerById(result?.loserId)?.name || 'היריב'} `;
    if (result?.technical) {
      $('over-sub').textContent = `ניצחון טכני · ${loserName}${techText[result.technical] || 'עזב'}`;
    } else
    $('over-sub').innerHTML = result
      ? `${esc(result.categoryName)}${result.decider ? ' (מכריע אקראי)' : ''} · ${result.surrenderedBy ? 'הכרעה בוויתור' : `השעון של ${esc(playerById(result.loserId)?.name || '')} נגמר`}`
        + (result.missedAnswer && !result.surrenderedBy ? `<br><span class="missed">התשובה הייתה: ${esc(result.missedAnswer)}</span>` : '')
      : '';
    renderSeries();
    renderSettlement(matchOver);
    renderReward(result);
    // ריאנץ' רק אחרי שהשרת סגר את הסיבוב, ורק כל עוד המשחק לא הוכרע
    $('btn-rematch').hidden = state.phase !== 'finished' || matchOver;
    $('btn-newmatch').hidden = state.phase !== 'finished' || !matchOver;
    const mineReady = state.readiness?.playerIds.includes(me.id);
    const bothConnected = state.players.every(p => p.connected);
    $('ready-note').textContent = !bothConnected ? 'היריב לא מחובר. ממתינים לחזרתו ולאישור משניכם.'
      : mineReady ? 'אישרת מוכנות. ממתינים לאישור היריב.'
      : state.readiness?.playerIds.length ? 'היריב מוכן. אשרו כדי להתחיל ספירה לאחור.'
      : (matchOver ? 'נדרש אישור משניכם לפני משחק חדש.' : 'נדרש אישור משניכם לפני הסיבוב הבא.');
    renderNextCategory(matchOver && state.phase === 'finished', mineReady);
    $('btn-newmatch').disabled = !!mineReady || !bothConnected;
    $('btn-newmatch').textContent = mineReady ? 'ממתינים לאישור היריב' : 'אני מוכן למשחק חדש מול אותו יריב';
    $('btn-rematch').disabled = !!mineReady || !bothConnected;
    // בסיבוב השני התפקידים מתחלפים; ב-1:1 מחכה סיבוב מכריע בקטגוריה אקראית
    $('btn-rematch').textContent = (state.series?.round || 1) >= 2
      ? 'סיבוב מכריע — קטגוריה אקראית'
      : (result?.challengerId === me.id
        ? 'סיבוב נוסף — הפעם בקטגוריה שלך'
        : `סיבוב נוסף — הפעם בקטגוריה של ${opponent()?.name || 'היריב'}`);
    if (state.bot) {
      $('ready-note').textContent = BOT_LABEL;
      $('btn-newmatch').textContent = 'משחק נוסף מול הבוט';
      $('btn-rematch').textContent = 'לסיבוב הבא';
    }
  } else {
    $('over-series').hidden = true;
    $('btn-rematch').hidden = true;
    $('btn-newmatch').hidden = true;
    $('over-title').textContent = state.phase === 'finished'
      ? (won ? '🏆 אלוף הדו־קרב' : 'נגמר המשחק')
      : 'הודחת מהמשחק';
    $('over-sub').textContent = state.phase === 'finished' && !won
      ? `הזוכה: ${playerById(state.winnerId)?.name || '—'}`
      : `${me.tiles} משבצות · ${state.ranked ? 'קטגוריות אקראיות' : me.category}`;
  }
  renderMiniBoard($('over-board'));

  const s = playerById(me.id)?.stats;
  if (!s) return;
  const rows = [
    [duelMode ? 'סיבובים' : 'דו־קרבות', s.duels],
    ['ניצחונות', s.duelsWon],
    ['תשובות נכונות', s.correct],
    ['ויתורים', s.passes],
    ['כמעט־פגיעות', s.nearMisses],
    ['רצף הכי ארוך', s.bestStreak],
    ['תשובות מתחת ל-5 שניות על השעון', s.clutch],
    ['זמן תגובה ממוצע', s.correct ? `${(s.totalAnswerMs / s.correct / 1000).toFixed(1)} שניות` : '—'],
    ['התשובה הכי מהירה', s.fastestMs === null ? '—' : `${(s.fastestMs / 1000).toFixed(1)} שניות`],
    ...(duelMode ? [] : [['משבצות שכבשת', s.tilesConquered]]),
  ];
  $('over-stats').innerHTML = rows
    .map(([k, v]) => `<div><span>${k}</span><span>${v}</span></div>`).join('');
}

/**
 * תצוגת הסליקה של משחק מדורג: מטבעות, גביעים, רצף ועליית ליגה. הנתונים
 * מגיעים מהשרת אחרי ההכרעה; הפרופיל המקומי מתרענן כדי שהצ׳יפים ישקפו
 * את היתרה החדשה.
 */
function renderSettlement(matchOver) {
  const box = $('settlement');
  const st = state.settlement;
  if (!st || !matchOver) { box.hidden = true; return; }
  box.hidden = false;
  if (!st.settled) {
    box.innerHTML = '<div class="settle-note muted">הסליקה המדורגת לא בוצעה — המשחק נספר כמשחק ידידות.</div>';
    return;
  }
  const won = st.winner.playerId === me.id;
  const mine = won ? st.winner : st.loser;
  const lines = [];
  if (mine.delta.coins) lines.push(`<div class="settle-line" dir="ltr">🪙 ${mine.delta.coins > 0 ? '+' : ''}${mine.delta.coins}</div>`);
  // גם דלתא 0 מוצגת: מפסיד עם יתרה נמוכה מההפסד הנקוב רואה את הירידה
  // בפועל (אחרי רצפת האפס), לא מספר שלא ירד ממנו באמת.
  if (mine.delta.trophies || !mine.delta.eventPoints) lines.push(`<div class="settle-line" dir="ltr">🏆 ${mine.delta.trophies > 0 ? '+' : ''}${mine.delta.trophies || 0}</div>`);
  if (mine.delta.eventPoints) lines.push(`<div class="settle-line" dir="ltr">⭐ +${mine.delta.eventPoints}</div>`);
  if (won && mine.streak >= 2) lines.push(`<div class="settle-line">🔥 רצף ${mine.streak}</div>`);
  if (won && mine.leagueAfter && mine.leagueBefore?.id !== mine.leagueAfter?.id) {
    lines.push(`<div class="settle-line up">🎖️ עלית לליגת ${esc(mine.leagueAfter.nameHe)}</div>`);
  }
  box.innerHTML = lines.join('');
  refreshEconomyProfile();
}

/** מושך את היתרות העדכניות מהשרת אחרי סליקה ומרענן את הצ׳יפים. */
async function refreshEconomyProfile() {
  if (!account) return;
  try {
    const session = await auth.me();
    if (session?.profile) {
      profile = session.profile;
      renderTopbar('over');
      renderRankedRooms();
    }
  } catch { /* הרענון הבא יצליח */ }
}

/** טקסט שיתוף: רצף הניחושים שלי בריבועים, בלי לגלות תשובות, עם קישור ההזמנה האישי. */
function shareText(result) {
  const won = result.winnerId === me.id;
  const squares = (result.rounds || []).filter((r) => r.playerId === me.id).slice(0, 20)
    .map((r) => (r.outcome === 'correct' ? '🟩' : '🟥')).join('');
  const link = referralState?.link || `${location.origin}/`;
  return [
    `${won ? '🏆 ניצחתי' : '⚔️ הפסדתי, אבל בכבוד'} · דו קרב תמונות · ${result.categoryName || ''}`,
    squares, won ? `חושבים שתעשו יותר טוב? ${link}` : `מי נוקם בשבילי? ${link}`,
  ].filter(Boolean).join('\n');
}

/**
 * מקפל את הדו־קרב לפרופיל ומציג את התגמול: ניסיון, רמה, שיאים וגביעים.
 * הקיפול קורה פעם אחת לכל דו־קרב — רינדור חוזר של אותו מסך לא יספור שוב.
 */
function renderReward(result) {
  const shareBtn = $('share-result');
  if (shareBtn && result) {
    shareBtn.hidden = false;
    shareBtn.onclick = async () => {
      const text = shareText(result);
      if (navigator.share) {
        try { await navigator.share({ text }); return; } catch (err) { if (err?.name === 'AbortError') return; }
      }
      open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
    };
  }
  const box = $('reward');
  // אימון מול בוט לא מזכה בניסיון ולא נרשם בשרת — לא מציגים תגמול שלא ניתן
  if (state.bot) { box.hidden = true; if (shareBtn) shareBtn.hidden = true; return; }
  if (!result || !result.perPlayer?.[me.id]) { box.hidden = true; return; }
  box.hidden = false;

  const rewardKey = `${account?.id || 'anon'}:${stored.code || state.code}:${me.id}:${result.duelId}`;
  const cachedReward = readRewardCache()[rewardKey];
  if (cachedReward) {
    scoredDuelId = result.duelId;
    box.dataset.render = JSON.stringify(cachedReward);
  }
  if (scoredDuelId !== result.duelId) {
    scoredDuelId = result.duelId;
    const mine = result.perPlayer[me.id];
    const round = {
      won: result.winnerId === me.id,
      correct: mine.correct,
      passes: mine.passes,
      bestStreak: mine.bestStreak,
      fastestMs: mine.fastestMs,
      clockLeftMs: result.clocks[me.id] ?? 0,
      totalMs: mine.totalMs,
      totalAnswers: (result.rounds || []).filter((r) => r.outcome === 'correct').length,
      categoryId: result.categoryId,
    };

    // מוצג מיד מחישוב מקומי, ומתוקן אם השרת מחזיר משהו אחר — כך המסך לא
    // ממתין לרשת, ומשתמש רשום עדיין מקבל את ההכרעה הסמכותית של השרת
    box.dataset.render = JSON.stringify(scoreLocally(round, result));
    cacheReward(rewardKey, JSON.parse(box.dataset.render));
    if (account) scoreOnServer(round, result, box);
  }

  const shown = JSON.parse(box.dataset.render || '{}');
  const p = levelProgress(profile.xp);

  $('xp-gained').textContent = `+${shown.xpGained ?? 0}`;
  $('reward-level').textContent = shown.levelUp ? `⬆ רמה ${p.level}!` : `רמה ${p.level}`;
  $('reward-next').textContent = `${p.into}/${p.need}`;
  // התחלה מאפס כדי שהפס יתמלא מול העיניים ולא יקפוץ
  $('reward-bar').style.width = '0%';
  requestAnimationFrame(() => {
    $('reward-bar').style.width = `${Math.round(p.ratio * 100)}%`;
  });

  $('reward-bests').innerHTML = (shown.bests || [])
    .map((b) => `<div>🏅 שיא אישי — ${esc(b.label)}: ${esc(b.value)}</div>`).join('');

  $('reward-unlocked').innerHTML = (shown.unlocked || []).map((t, i) => `
    <div class="trophy-pop" style="animation-delay:${i * 140 + 200}ms">
      <span class="ico">${t.icon}</span>
      <span><b>הישג חדש — ${esc(t.name)}</b><span>${esc(t.desc)}</span></span>
    </div>`).join('');

  renderTopbar('over');
}

/** קיפול מקומי — המסלול של אורח, וגם התצוגה המיידית לרשומים. */
function scoreLocally(round, result) {
  const bests = personalBests(profile, round);
  const outcome = applyRound(profile, round);
  profile = saveProfile(window.localStorage, outcome.profile);

  if (!account) {
    pushLocalHistory({
      playedAt: new Date().toISOString(),
      opponentName: opponent()?.name || null,
      category: result.categoryName,
      won: round.won,
      correct: round.correct,
      passes: round.passes,
      xpGained: outcome.xpGained,
    });
  }

  return {
    xpGained: outcome.xpGained,
    levelUp: outcome.levelAfter > outcome.levelBefore,
    unlocked: outcome.unlocked.map((t) => ({ icon: t.icon, name: t.name, desc: t.desc })),
    bests,
  };
}

/**
 * השרת הוא הסמכות למשתמש רשום: הוא שומר את הפרופיל, רושם את הדו־קרב
 * בהיסטוריה, ומזין את טבלת השיאים. כישלון רשת לא נוגע במסך — ההתקדמות
 * המקומית כבר מוצגת, והסנכרון יתפוס בדו־קרב הבא.
 */
async function scoreOnServer(round, result, box, attempt = 0) {
  try {
    const out = await auth.submitDuel({
      duelId: result.duelId,
      round,
      opponentName: opponent()?.name || null,
      categoryName: result.categoryName,
    });
    profile = out.profile;
    if (scoredDuelId !== result.duelId) return; // כבר מוצג סיבוב אחר
    box.dataset.render = JSON.stringify({
      xpGained: out.xpGained,
      levelUp: out.levelUp,
      unlocked: out.unlocked,
      bests: out.bests,
    });
    cacheReward(`${account?.id || 'anon'}:${stored.code || state.code}:${me.id}:${result.duelId}`, JSON.parse(box.dataset.render));
    if (!$('s-over').hidden) renderReward(state.lastResult);
    renderTopbar('over');
  } catch (err) {
    // 403: השרת רושם את כל הסיבובים יחד בסוף המשחק, אז זו לא תקלה.
    // בסיבוב המכריע הסליקה אולי עוד רצה — מנסים שוב לקבל את התגמול הסופי.
    if (err.status === 403) {
      if (state?.matchWinnerId && attempt < 2) setTimeout(() => scoreOnServer(round, result, box, attempt + 1), 1500);
      return;
    }
    toast('ההתקדמות נשמרה בטלפון — הסנכרון לשרת ייעשה בהמשך');
  }
}

/** תוצאת הסדרה — כמה סיבובים לקח כל אחד עד כה. */
function renderSeries() {
  const rival = opponent();
  if (!rival) return;
  const wins = state.series?.wins || {};
  const mine = wins[me.id] || 0;
  const theirs = wins[rival.id] || 0;

  $('over-series').hidden = false;
  $('over-series').innerHTML = `
    <div class="who ${mine >= theirs ? 'lead' : ''}"><span>${esc(me.name)}</span><span>${mine}</span></div>
    <div class="dash">:</div>
    <div class="who ${theirs >= mine ? 'lead' : ''}"><span>${esc(rival.name)}</span><span>${theirs}</span></div>`;
}

$('btn-rematch').addEventListener('click', (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  net.send({ t: 'rematch', epoch: state.readiness?.epoch });
  setTimeout(() => { button.disabled = false; }, 1500);
});

// בחירת קטגוריה שונה למשחק הבא: הרשימה נבנית פעם אחת לכל משחק שהוכרע,
// כדי שהבחירה לא תתאפס בכל עדכון מצב
let nextCatBuiltFor = null;
let nextCatNoticeShown = null;
function renderNextCategory(show, mineReady) {
  const field = $('next-cat-field');
  // משחק חבר מדורג עדיין בוחר קטגוריות — רק שיבוץ אקראי (קטגוריות
  // אקראיות בכל סיבוב) מסתיר את הבורר למשחק הבא.
  field.hidden = !show || !allCategories.length || !!state.randomCategories;
  if (field.hidden) { nextCatBuiltFor = null; return; }
  const sel = $('next-cat');
  const key = `${state.code}:${state.history?.length ?? state.lastResult?.duelId}:${me.id}`;
  const rival = state.players.find((p) => p.id !== me.id);
  const rivalCat = rival?.categoryId;
  const rivalPending = rival ? state.pendingCategory?.[rival.id] : null;
  const mineNow = state.players.find((p) => p.id === me.id)?.categoryId;
  if (nextCatBuiltFor !== key) {
    nextCatBuiltFor = key;
    nextCatNoticeShown = null;
    sel.innerHTML = allCategories
      .map((c) => `<option value="${c.id}" ${c.id === mineNow ? 'selected' : ''}>${esc(c.name)}${c.id === mineNow ? ' (הנוכחית)' : ''}</option>`).join('');
  }
  const taken = new Set([rivalPending || rivalCat].filter(Boolean));
  for (const opt of sel.options) opt.disabled = taken.has(opt.value);
  const note = $('next-cat-note');
  if (rivalPending) {
    const rivalPendingName = allCategories.find((c) => c.id === rivalPending)?.name || rivalPending;
    note.textContent = `היריב בחר למשחק הבא את הקטגוריה ${rivalPendingName}, ולכן היא לא זמינה לבחירה`;
    note.hidden = false;
    // הבחירה שלי נתפסה בינתיים על ידי היריב: מודיעים ומחזירים לנוכחית
    if (!mineReady && sel.value === rivalPending) {
      sel.value = mineNow;
      if (nextCatNoticeShown !== rivalPending) {
        nextCatNoticeShown = rivalPending;
        toast(`הקטגוריה ${rivalPendingName} נתפסה על ידי היריב למשחק הבא, שובצתם חזרה לקטגוריה הנוכחית`);
      }
    }
  } else {
    note.hidden = true;
  }
  sel.disabled = !!mineReady;
}

$('btn-newmatch').addEventListener('click', (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  const chosen = !$('next-cat-field').hidden ? $('next-cat').value : null;
  net.send({ t: 'newmatch', epoch: state.readiness?.epoch, categoryId: chosen });
  setTimeout(() => { button.disabled = false; }, 1500);
});

// ------------------------------------------------------------- לוח ושעון

function renderMiniBoard(el) {
  // בדו־קרב אין לוח — בלי ההסתרה הזו נשאר ריבוע ריק שתופס חצי מסך
  el.hidden = !state.gridSize;
  if (!state.gridSize) { el.innerHTML = ''; return; }
  if (el.childElementCount !== state.tiles.length) {
    el.style.gridTemplateColumns = `repeat(${state.gridSize}, 1fr)`;
    el.innerHTML = state.tiles.map(() => '<div></div>').join('');
  }
  [...el.children].forEach((cell, i) => {
    const owner = state.tiles[i];
    cell.style.background = owner ? colors.get(owner) : 'var(--panel)';
    cell.classList.toggle('mine', owner === me.id);
  });
}

function tickClocks() {
  requestAnimationFrame(tickClocks);
  if (state?.phase === 'duel_intro') {
    const second = Math.max(1, Math.ceil((deadlineAt - performance.now()) / 1000));
    if(second !== countdownSecond) { sounds.play('tick'); countdownSecond = second; }
    $('intro-countdown').textContent = `מתחילים בעוד ${second}`;
  }
  if (!state?.duel || state.phase !== 'duel') return;
  const elapsed = performance.now() - clock.at;

  for (const el of document.querySelectorAll('[data-clock]')) {
    const id = el.dataset.clock;
    const base = clock.clocks[id] ?? 0;
    const ms = id === clock.activeId ? Math.max(0, base - elapsed) : base;
    if(id === me.id && id === clock.activeId && ms <= 5000 && Math.ceil(ms/1000) !== lowSecond) { lowSecond=Math.ceil(ms/1000); sounds.play('tick'); }
    el.textContent = formatClock(ms);
    el.className = `clock ${ms <= 5000 ? 'critical' : ms <= 15000 ? 'low' : ''}`;
  }

  const lock = Math.max(0, clock.passLockMs - elapsed);
  $('d-lock').hidden = lock <= 0;
  if (lock > 0) $('d-lock-sec').textContent = Math.ceil(lock / 1000);
}
requestAnimationFrame(tickClocks);

// ------------------------------------------------------------------ עזר

// ההפעלה נשמרת ב-localStorage ולא ב-sessionStorage: יציאה בטעות (סגירת
// הלשונית, דפדפן שקרס) לא צריכה לזרוק את השחקן מהדו־קרב — בכניסה הבאה
// הוא יתחבר מחדש לאותו חדר עם אותו מזהה, כל עוד החדר חי.
function readStored() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; }
}
function writeStored(value) {
  try {
    if (value && value.code) localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* מצב פרטי */ }
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function readRewardCache() {
  try { return JSON.parse(localStorage.getItem('hazira:scored-rounds') || '{}'); } catch { return {}; }
}
function cacheReward(key, reward) {
  try {
    const cache = readRewardCache(); cache[key] = reward;
    localStorage.setItem('hazira:scored-rounds', JSON.stringify(Object.fromEntries(Object.entries(cache).slice(-100))));
  } catch { /* storage unavailable */ }
}
// End of player module.
