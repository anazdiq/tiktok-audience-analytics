import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsStore } from '../lib/store.js';
import { InteractionEngine, computeAnalytics } from '../lib/engine.js';

test('analytics includes viewers beyond display limit and sorts before taking 25', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    const session = store.createSession({ label: 'Live', mode: 'live' });
    store.db.exec('BEGIN');
    for (let i = 1; i <= 5001; i++) {
      const id = String(i);
      store.stmts.upsertViewer.run(id, 'user' + id, 'User ' + id, null, 1000, 1000);
      store.stmts.insertEvent.run(session.id, id, 'chat', 'User ' + id, 'halo', 1, null, 1000);
      store.stmts.insertChat.run(session.id, id, 'User ' + id, 'halo', 0, 1000);
    }
    for (let i = 0; i < 3; i++) {
      store.stmts.insertEvent.run(session.id, '5001', 'chat', 'User 5001', 'promo', 1, null, 2000 + i);
      store.stmts.insertChat.run(session.id, '5001', 'User 5001', 'promo', 0, 2000 + i);
    }
    store.db.exec('COMMIT');
    const filter = { sessionId: String(session.id) };
    const analytics = computeAnalytics(store, {}, filter);
    assert.equal(analytics.totals.totalViewersSeen, 5001);
    assert.equal(analytics.totals.interactingViewers, 5001);
    const directory = store.getViewerStats(filter, { limit: 25, sort: 'totalInteractions' });
    assert.equal(directory.viewers.length, 25);
    assert.equal(directory.viewers[0].userId, '5001');
    const chats = store.listChats(filter, { limit: 25, sort: 'frequency' });
    assert.equal(chats.length, 25);
    assert.equal(chats[0].frequency, 4);
    assert.equal(chats[0].userId, '5001');
    assert.equal(store.getViewerStats(filter, { limit: 25, sort: 'chatCount', direction: 'asc' }).viewers[0].chatCount, 1);
  } finally { store.close(); }
});

test('gift log frequency and catalog sorting work before limiting', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    const s = store.createSession({ label: 'Live', mode: 'live' });
    const engine = new InteractionEngine(store, {});
    for (const [userId, giftName] of [['1','Rose'], ['2','Lion'], ['1','Rose']]) {
      engine.processEvent({ type: 'gift', userId, nickname: 'User ' + userId, giftName, count: 1 }, s.id);
    }
    const logs = store.listGiftLogs({ sessionId: String(s.id) }, { limit: 1, sort: 'frequency' });
    assert.equal(logs[0].userId, '1');
    assert.equal(logs[0].frequency, 2);
    assert.equal(store.listGifters({}, { limit: 1 }).gifters[0].userId, '1');
  } finally { store.close(); }
});

test('gift transaction pages sort by total coins before applying offset', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    const session = store.createSession({ label: 'Live', mode: 'live' });
    const engine = new InteractionEngine(store, {});
    for (const coinsEach of [10, 20000, 100, 5000, 20]) {
      engine.processEvent({ type: 'gift', userId: '1', nickname: 'User', giftName: 'Gift',
        count: 1, coinsEach, totalCoins: coinsEach }, session.id);
    }
    const options = { limit: 2, sort: 'totalCoins', direction: 'desc' };
    const first = store.listGiftLogs({}, { ...options, page: 1 });
    const second = store.listGiftLogs({}, { ...options, page: 2 });
    const last = store.listGiftLogs({}, { ...options, page: 99 });
    assert.equal(first.total, 5);
    assert.equal(first.pages, 3);
    assert.deepEqual(first.rows.map(r => r.totalCoins), [20000, 5000]);
    assert.deepEqual(second.rows.map(r => r.totalCoins), [100, 20]);
    assert.equal(last.page, 3);
    assert.deepEqual(last.rows.map(r => r.totalCoins), [10]);
  } finally { store.close(); }
});
