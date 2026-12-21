'use strict';
const { ROOMS } = require('./economy');

const { randomUUID } = require('crypto');

const TICKET_TTL_MS = 10 * 60 * 1000;

/**
 * תור משחק מהיר: מי שמחפש יריב אקראי מקבל כרטיס, וכשיש שניים בתור
 * נפתח להם חדר דו־קרב רגיל שמתחיל לבד כששניהם בפנים.
 *
 * בלי שחקנים מדומים: מי שמחכה לבד בתור פשוט מחכה ליריב אמיתי,
 * והלקוח אומר את זה במפורש.
 */
class Matchmaker {
  constructor(rooms, now = () => Date.now()) {
    this.rooms = rooms;
    this.now = now;
    this.tickets = new Map();
  }

  /**
   * מצטרף לתור. אם מישהו כבר מחכה — משבץ את שניהם לחדר חדש.
   * roomId הוא חדר מדורג מתוך economy.החדרים (null = משחק ידידות בלי
   * תשלום); שני שחקנים משובצים רק אם הם מחכים לאותו חדר.
   */
  join({ name, categoryId = null, roomId = null, userId = null }) {
    this.sweep();
    if (this.tickets.size >= 1000) throw new Error('התור מלא, נסו שוב בעוד רגע');
    for (const waiting of this.tickets.values()) {
      if (waiting.code) continue; // כבר שובץ לחדר, ממתין שהלקוח יתחבר
      if ((waiting.roomId || null) !== (roomId || null)) continue;
      // אותו חשבון בשתי לשוניות לא משובץ מול עצמו (אחרת אפשר לחלוב גביעים
      // מהפסד וניצחון של אותו משתמש). הבקשה השנייה מקבלת את הכרטיס שכבר ממתין.
      if (userId && waiting.userId === userId) {
        const ticket = [...this.tickets].find(([, e]) => e === waiting)[0];
        return { ticket, ...this.queueInfo(ticket), sameAccount: true,
          message: 'החשבון הזה כבר מחכה בתור — כדי לשחק צריך חשבון שני במכשיר אחר' };
      }
      const room = this.rooms.create({
        mode: 'duel',
        autoStart: true,
        quick: true,
        ranked: roomId ? { roomId } : null,
        ...(roomId && ROOMS[roomId]?.clockMs ? { clockMs: ROOMS[roomId].clockMs } : {}),
      });
      const matchedAt = this.now();
      waiting.code = room.code;
      waiting.createdAt = matchedAt;
      waiting.opponentCancelled = false;
      if (room.game?.hooks) {
        room.game.hooks.quickCancel = (_game, player) => this.cancelMatched(room.code, player?.userId);
      }
      if (roomId) room.rankedUsers = new Set([waiting.userId, userId]);
      const ticket = randomUUID();
      this.tickets.set(ticket, { name, categoryId, roomId: roomId || null, userId, code: room.code, createdAt: matchedAt });
      // השרת מחבר לחדר המדורג את ווידג'טי הסליקה (כניסה, הכרעה, החזר)
      this.onRoomCreated?.(room);
      return { ticket, status: 'matched', code: room.code };
    }
    const ticket = randomUUID();
    this.tickets.set(ticket, { name, categoryId, roomId: roomId || null, userId, code: null, createdAt: this.now() });
    return { ticket, ...this.queueInfo(ticket) };
  }

  queueInfo(ticket) {
    const entry = this.tickets.get(ticket);
    if (!entry) return { status: 'waiting', waiting: 0, queueSeconds: 0 };
    if (entry.code) return { status: 'matched', code: entry.code };
    const waiting = [...this.tickets.values()]
      .filter((e) => !e.code && (e.roomId || null) === (entry.roomId || null)).length;
    return { status: 'waiting', waiting,
      ...(entry.opponentCancelled ? { opponentCancelled: true, message: 'היריב ביטל את המשחק — מחפשים יריב חדש' } : {}),
      queueSeconds: Math.max(0, Math.floor((this.now() - entry.createdAt) / 1000)) };
  }

  status(ticket) {
    this.sweep();
    if (!this.tickets.has(ticket)) return null;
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

module.exports = { Matchmaker, TICKET_TTL_MS };
