import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalyticsStore } from '../lib/store.js';
import { InteractionEngine, computeAnalytics } from '../lib/engine.js';

test('keyword recap covers every chat and counts repeated words', () => {
  const store = new AnalyticsStore(':memory:');
  try {
    const session = store.createSession({ label: 'Live', mode: 'live' });
    const engine = new InteractionEngine(store, {});
    engine.processEvent({ type: 'chat', userId: '123', nickname: 'A', text: 'promo promo', at: 1000 }, session.id, 1000);
    store.db.exec('BEGIN');
    for (let i = 0; i < 5000; i++) {
      store.stmts.insertChat.run(session.id, '123', 'A', 'harga', 0, 2000 + i);
      store.stmts.insertEvent.run(session.id, '123', 'chat', 'A', 'harga', 1, null, 2000 + i);
    }
    store.db.exec('COMMIT');
    const filter = { sessionId: String(session.id) };
    const analytics = computeAnalytics(store, {}, filter);
    assert.equal(analytics.conversation.totalChats, 5001);
    assert.equal(analytics.conversation.topKeywords.find(k => k.word === 'promo').count, 2);
    assert.equal(analytics.conversation.topKeywords.find(k => k.word === 'harga').count, 5000);
    assert.equal(store.countChats(filter), 5001);
    assert.equal(store.listChats(filter, { limit: 300, offset: 5000 }).length, 1);
    assert.equal(store.countChats(filter, { search: 'promo' }), 1);
  } finally { store.close(); }
});
