import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsStore } from '../lib/store.js';
import { InteractionEngine, computeAnalytics } from '../lib/engine.js';
import { formatSessionLabel } from '../lib/config.js';

test('account filters isolate sessions and rollups update per event', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    const a = store.createSession({ mode: 'live', username: 'alpha', userId: '10', accountName: 'Alpha' });
    const b = store.createSession({ mode: 'live', username: 'beta', userId: '20' });
    const engine = new InteractionEngine(store, {});
    engine.processEvent({ type: 'chat', userId: '1', text: 'hello' }, a.id);
    engine.processEvent({ type: 'gift', userId: '1', giftName: 'Rose', coinsEach: 5, count: 2 }, a.id);
    engine.processEvent({ type: 'like', userId: '2', count: 4 }, b.id);
    const stats = computeAnalytics(store, {}, { account: 'id:10' });
    assert.equal(stats.totals.totalViewersSeen, 1);
    assert.equal(stats.totals.totalCoins, 10);
    assert.equal(stats.totals.totalLikes, 0);
    assert.equal(store.listSessions({ account: 'id:20' }).length, 1);
    assert.equal(store.listAccounts().length, 2);
    assert.equal(store.listChats({ account: 'id:20' }).length, 0);
    store.deleteSession(a.id);
    assert.equal(computeAnalytics(store, {}, { account: 'id:10' }).totals.totalViewersSeen, 0);
  } finally { store.close(); }
});

test('session label uses connection timestamp in configured timezone', () => {
  assert.equal(formatSessionLabel('@alpha', Date.UTC(2026, 11, 30, 2, 3, 4), 'Asia/Jakarta'),
    '[LIVE] @alpha (30-12-26:09-03-04)');
});

test('first account connection time survives reconnect and missing ID', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    assert.equal(store.registerLiveAccount({ username: 'alpha' }, 1000), 1000);
    assert.equal(store.registerLiveAccount({ username: 'alpha', userId: '10' }, 2000), 1000);
    assert.equal(store.registerLiveAccount({ username: 'alpha' }, 3000), 1000);
  } finally { store.close(); }
});
