'use strict';
const { ROOMS } = require('./economy');

const { randomUUID } = require('crypto');

const TICKET_TTL_MS = 10 * 60 * 1000;
const BOT_FALLBACK_MS = 10_000;

/**
 * תור משחק מהיר: מי שמחפש יריב אקראי מקבל כרטיס, וכשיש שניים בתור
 * נפתח להם חדר דו־קרב רגיל שמתחיל כששניהם מאשרים.
 *
 * יריב אנושי תמיד קודם. מי שחיכה BOT_FALLBACK_MS בלי יריב עובר לחדר אימון
 * מול בוט מסומן, בלי דירוג ובלי משאבים (createBotRoom, מחובר בשרת).
 * מרגע שלכרטיס יש קוד חדר הוא יוצא מהתור, ולכן אין חיפוש כפול.
 */
class Matchmaker {
  constructor(rooms, now = () => Date.now(), { staleMs = Infinity } = {}) {
    this.rooms = rooms;
    this.now = now;
    this.tickets = new Map();
    // כרטיס שהלקוח הפסיק לתשאל (האפליקציה נסגרה) לא משובץ מול שחקן חי
    this.staleMs = staleMs;
    this.createBotRoom = null; // (entry) => room
  }

  isStale(entry) { return this.now() - entry.lastSeenAt > this.staleMs; }

  /**
   * מצטרף לתור. אם מישהו כבר מחכה — משבץ את שניהם לחדר חדש.
   * roomId הוא חדר מדורג מתוך economy.החדרים (null = משחק ידידות בלי
   * תשלום); שני שחקנים משובצים רק אם הם מחכים לאותו חדר.
   */
  join({ name, categoryId = null, roomId = null, userId = null }) {
    this.sweep();
    if (this.tickets.size >= 1000) throw new Error('התור מלא, נסו שוב בעוד רגע');
    // אותו חשבון בשתי לשוניות לא משובץ מול עצמו (אחרת אפשר לחלוב גביעים
    // מהפסד וניצחון של אותו משתמש). הבקשה השנייה מקבלת את הכרטיס שכבר ממתין.
    const own = userId && [...this.tickets].find(([, e]) =>
      !e.code && e.userId === userId && (e.roomId || null) === (roomId || null));
    if (own) {
      const [ticket, entry] = own;
      const returning = this.isStale(entry);
      if (returning) entry.createdAt = this.now(); // חיפוש חדש, לא המשך של נטוש
      entry.lastSeenAt = this.now();
      this.pair(ticket);
      const info = this.queueInfo(ticket);
      return { ticket, ...info,
        ...(info.status === 'waiting' && !returning && !entry.opponentCancelled ? { sameAccount: true,
          message: 'החשבון הזה כבר מחכה בתור — כדי לשחק צריך חשבון שני במכשיר אחר' } : {}) };
    }
    const ticket = randomUUID();
    const now = this.now();
    this.tickets.set(ticket, { name, categoryId, roomId: roomId || null, userId, code: null, createdAt: now, lastSeenAt: now });
    try { this.pair(ticket); } catch (err) { this.tickets.delete(ticket); throw err; }
    return { ticket, ...this.queueInfo(ticket) };
  }

  /** משבץ כרטיס ממתין מול אדם אחר שמחכה לאותו חדר. מחזיר true אם שובץ. */
  pair(ticket) {
    const mine = this.tickets.get(ticket);
    if (!mine || mine.code) return false;
    const { roomId } = mine;
    for (const waiting of this.tickets.values()) {
      if (waiting === mine || waiting.code || this.isStale(waiting)) continue;
      if ((waiting.roomId || null) !== (roomId || null)) continue;
      if (mine.userId && waiting.userId === mine.userId) continue;
      const room = this.rooms.create({
        mode: 'duel',
        autoStart: true,
        quick: true,
        ranked: roomId ? { roomId } : null,
        ...(roomId && ROOMS[roomId]?.clockMs ? { clockMs: ROOMS[roomId].clockMs } : {}),
      });
      const matchedAt = this.now();
      for (const entry of [waiting, mine]) {
        entry.code = room.code;
        entry.createdAt = matchedAt;
        entry.opponentCancelled = false;
      }
      if (room.game?.hooks) {
        room.game.hooks.quickCancel = (_game, player) => this.cancelMatched(room.code, player?.userId);
      }
      if (roomId) room.rankedUsers = new Set([waiting.userId, mine.userId]);
      // השרת מחבר לחדר המדורג את ווידג'טי הסליקה (כניסה, הכרעה, החזר)
      this.onRoomCreated?.(room);
      return true;
    }
    return false;
  }

  /** עבר הזמן בלי יריב אנושי: חדר אימון מול בוט. כישלון משאיר בתור. */
  fallbackToBot(entry) {
    if (!this.createBotRoom || entry.code) return;
    if (this.now() - entry.createdAt < BOT_FALLBACK_MS) return;
    try {
      const room = this.createBotRoom(entry);
      entry.code = room.code;
      entry.bot = true;
      entry.createdAt = this.now();
      entry.opponentCancelled = false;
    } catch (err) { console.error('פתיחת משחק בוט נכשלה:', err.message); }
  }

  queueInfo(ticket) {
    const entry = this.tickets.get(ticket);
    if (!entry) return { status: 'waiting', waiting: 0, queueSeconds: 0 };
    if (entry.code) return { status: 'matched', code: entry.code, ...(entry.bot ? { bot: true } : {}) };
    const waiting = [...this.tickets.values()]
      .filter((e) => !e.code && !this.isStale(e) && (e.roomId || null) === (entry.roomId || null)).length;
    return { status: 'waiting', waiting,
      ...(this.createBotRoom ? { botInMs: Math.max(0, BOT_FALLBACK_MS - (this.now() - entry.createdAt)) } : {}),
      ...(entry.opponentCancelled ? { opponentCancelled: true, message: 'היריב ביטל את המשחק — מחפשים יריב חדש' } : {}),
      queueSeconds: Math.max(0, Math.floor((this.now() - entry.createdAt) / 1000)) };
  }

  status(ticket) {
    this.sweep();
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    entry.lastSeenAt = this.now();
    if (!entry.code && !this.pair(ticket)) this.fallbackToBot(entry);
    return this.queueInfo(ticket);
  }

  /**
   * ביטול של זוג שכבר שובץ אבל המשחק עוד לא התחיל: המבטל יוצא, היריב
   * חוזר לתור (עם הודעה), והחדר נסגר. משחק שכבר התחיל לא מתבטל כאן —
   * שם עזיבה היא הפסד טכני רגיל.
   */
  cancelMatched(code, cancellerUserId = null, cancellerTicket = null) {
    const room = typeof this.rooms.get === 'function' ? this.rooms.get(code) : null;
    const game = room?.game;
    if (game && (game.phase !== 'lobby' || (game.series?.round || 0) > 0)) return false;
    for (const [ticket, entry] of [...this.tickets]) {
      if (entry.code !== code) continue;
      if (ticket === cancellerTicket || (cancellerUserId && entry.userId === cancellerUserId)) {
        this.tickets.delete(ticket);
      } else {
        entry.code = null;
        entry.createdAt = this.now();
        entry.lastSeenAt = this.now();
        entry.opponentCancelled = true;
      }
    }
    if (room) {
      if (game && !game.cancelled) {
        const by = cancellerUserId
          ? [...game.players.values()].find((p) => p.userId === cancellerUserId)
          : null;
        game.cancelled = { reason: 'opponent-cancelled', byPlayerId: by?.id || null };
      }
      try { room.broadcastState?.(); } catch { /* הלקוח יגלה מהתור */ }
      this.rooms.rooms?.delete?.(code);
      if (game) game.dispose?.();
      // נותנים ללקוח המחובר רגע לקבל את הודעת הביטול ולחזור לתור בעצמו
      for (const ws of room.sockets || []) {
        const t = setTimeout(() => { try { ws.close(); } catch { /* סגור */ } }, 5000);
        t.unref?.();
      }
    }
    return true;
  }

  leave(ticket) {
    const entry = this.tickets.get(ticket);
    if (entry?.code) this.cancelMatched(entry.code, entry.userId, ticket);
    this.tickets.delete(ticket);
  }

  /** מנקה כרטיסים ישנים — טלפון שנסגר באמצע ההמתנה לא יתפוס מקום לנצח. */
  sweep() {
    const cutoff = this.now() - TICKET_TTL_MS;
    for (const [ticket, entry] of this.tickets) {
      if (entry.createdAt < cutoff) this.tickets.delete(ticket);
    }
  }
}

module.exports = { Matchmaker, TICKET_TTL_MS, BOT_FALLBACK_MS };
