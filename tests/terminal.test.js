import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { plainText } from '../scripts/terminal.js';
import { createApp } from '../server.js';
import { loadConfig } from '../lib/config.js';
import { computeAnalytics } from '../lib/engine.js';

test('terminal text removes control characters', () => {
  assert.equal(plainText('Halo\u001b[2J\nDunia'), 'Halo [2J Dunia');
});

test('terminal can use live sessions without starting an HTTP listener', async () => {
  let connection;
  const gifts = [];
  class FakeConnection extends EventEmitter {
    constructor() { super(); connection = this; }
    async connect() { return { roomId: 'room', roomInfo: { data: { owner: { unique_id: 'host' } } } }; }
    disconnect() {}
  }
  const app = createApp({
    config: loadConfig(undefined, { DB_PATH: ':memory:', AI_PROVIDER: 'local' }),
    connectorLoader: async () => ({ TikTokLiveConnection: FakeConnection }),
    onLiveGift: (gift, sessionId) => gifts.push({ gift, sessionId }),
  });
  try {
    assert.equal(app.server.listening, false);
    assert.equal((await app.connectLive('host')).ok, true);
    connection.emit('chat', { userId: '123', uniqueId: 'viewer', nickname: 'Viewer', comment: 'Halo' });
    const filter = app.getLiveFilter();
    assert.equal(app.store.listChats(filter, { limit: 10 })[0].text, 'Halo');
    assert.equal(computeAnalytics(app.store, loadConfig(), filter).totals.chatCount, 1);
    const gift = { userId: '123', uniqueId: 'viewer', nickname: 'Viewer',
      giftName: 'Rose', count: 2, diamondCount: 1, groupId: 'combo', repeatEnd: true, giftType: 1 };
    connection.emit('gift', { ...gift, repeatEnd: false });
    assert.equal(gifts.length, 0);
    connection.emit('gift', gift);
    connection.emit('gift', gift);
    assert.equal(gifts.length, 1);
    assert.equal(gifts[0].gift.giftName, 'Rose');
    assert.equal(gifts[0].sessionId, Number(filter.sessionId));
    const pulse = app.store.getSessionPulse(Number(filter.sessionId));
    assert.equal(pulse.chats, 1);
    assert.equal(pulse.gifts, 2);
    assert.equal(pulse.coins, 2);

    app.disconnectLive();
    assert.equal(app.getLiveFilter().sessionId, 'none');
    assert.equal(app.store.listSessions({ mode: 'live' }).length, 1);
  } finally {
    await app.close();
  }
});
