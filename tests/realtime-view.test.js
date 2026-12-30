import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createApp } from '../server.js';
import { loadConfig } from '../lib/config.js';

test('realtime view only includes the current connected TikTok session', async () => {
  let connection;
  class FakeConnection extends EventEmitter {
    constructor() { super(); connection = this; }
    async connect() { return { roomId: 'room', roomInfo: { data: { owner: { unique_id: 'test', id_str: '9876543210123456789' } } } }; }
    disconnect() {}
  }
  const app = createApp({
    config: loadConfig(undefined, { HOST: '127.0.0.1', PORT: '0', DB_PATH: ':memory:', AI_PROVIDER: 'local' }),
    connectorLoader: async () => ({ TikTokLiveConnection: FakeConnection }),
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(res.ok);
    return res.json();
  };
  const totals = async (query) => (await (await fetch(base + '/api/analytics?' + query)).json()).totals;
  try {
    app.store.createSession({ label: 'Test input', mode: 'practice' });
    const practice = app.store.listSessions({ mode: 'practice' })[0];
    app.engine.processEvent({ type: 'chat', userId: 'p1', nickname: 'P', text: 'Test' }, practice.id);
    assert.equal((await totals('view=realtime')).chatCount, 0);
    assert.ok((await totals('mode=practice')).totalViewersSeen > 0);
    const connected = await post('/api/live/connect', { username: 'test' });
    assert.equal(connected.live.userId, '9876543210123456789');
    assert.equal(app.store.listSessions({ mode: 'live' }).length, 0);
    connection.emit('member', { userId: '456', uniqueId: 'visitor', nickname: 'Visitor' });
    assert.equal(app.store.listSessions({ mode: 'live' }).length, 0);
    connection.emit('chat', { userId: '123', uniqueId: 'tester', nickname: 'Tester', comment: 'Halo' });
    assert.equal((await totals('view=realtime')).chatCount, 1);
    await post('/api/live/disconnect', {});
    assert.equal((await totals('view=realtime')).totalViewersSeen, 0);
    assert.equal((await totals('mode=live')).chatCount, 1);
  } finally {
    await app.close();
  }
});
