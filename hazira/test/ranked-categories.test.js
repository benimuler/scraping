'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../server/game');
const { ContentLibrary } = require('../server/content');
const content = new ContentLibrary();

function setup(ranked) {
  const g = new Game({ content, config: {}, hooks: {} });
  if (ranked) g.ranked = { roomId: 'classic' };
  const ids = ['a', 'b'].map((name) => g.addPlayer({ name }));
  return { g, ids };
}
function begin(g, ids) {
  clearInterval(g._timer); // לא מפעילים ספירה
  g._countdown = () => {};
  g._beginDuel(ids[0], ids[1]);
  return g.duel.categoryId;
}

test('מדורג: קטגוריה אקראית מכל הקטגוריות, לא של אף שחקן, ולא חוזרת ברצף', () => {
  const { g, ids } = setup(true);
  const seen = new Set(); let prev = null; let notOwned = 0;
  const owned = new Set([...g.players.values()].map((p) => p.categoryId));
  for (let i = 0; i < 60; i++) {
    const c = begin(g, ids);
    assert.notEqual(c, prev);
    prev = c; seen.add(c);
    if (!owned.has(c)) notOwned++;
  }
  assert.ok(seen.size >= 20, `ראינו ${seen.size} קטגוריות`);
  assert.ok(notOwned > 0);
  g.dispose();
});

test('ידידות: הקטגוריה נשארת של המותקף', () => {
  const { g, ids } = setup(false);
  assert.equal(begin(g, ids), g.players.get(ids[1]).categoryId);
  g.dispose();
});

test('מדורג: בחירת קטגוריה למשחק הבא מתעלמת, ולא נחשפת כאפשרות', () => {
  const { g, ids } = setup(true);
  assert.equal(g.snapshot(ids[0]).randomCategories, true);
  g.phase = 'finished'; g.matchWinnerId = ids[0];
  const other = [...content.categories.keys()].find((c) => c !== g.players.get(ids[0]).categoryId);
  const before = g.players.get(ids[0]).categoryId;
  g.requestReady(ids[0], 'newmatch', g.readinessEpoch, other);
  assert.deepEqual(g.pendingCategory, {});
  assert.equal(g.players.get(ids[0]).categoryId, before);
  g.dispose();
});

test('ידידות: בחירה למשחק הבא עדיין עובדת', () => {
  const { g, ids } = setup(false);
  g.phase = 'finished'; g.matchWinnerId = ids[0];
  const rival = g.players.get(ids[1]).categoryId;
  const other = [...content.categories.keys()].find((c) => c !== rival);
  g.requestReady(ids[0], 'newmatch', g.readinessEpoch, other);
  assert.equal(g.pendingCategory[ids[0]], other);
  g.dispose();
});
