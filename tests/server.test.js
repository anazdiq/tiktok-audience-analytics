import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';
import { loadConfig } from '../lib/config.js';

async function startTestServer() {
  const config = loadConfig(undefined, {
    HOST: '127.0.0.1',
    PORT: '0',
    DB_PATH: ':memory:',
    AI_PROVIDER: 'local',
  });
  const app = createApp({
    config,
    connectorLoader: async () => { throw new Error('NOT_INSTALLED'); },
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { app, baseUrl };
}

test('HTTP server enforces security guards and serves full analytics flow', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    // 1. Static dashboard page
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /TikTok Audience Analytics/);

    // 2. Reject foreign Origin on mutating endpoint
    const badOrigin = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ label: 'Bad' }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Reject wrong Content-Type
    const badCt = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(badCt.status, 415);

    // 4. Reject non-object JSON
    const badJson = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['not', 'object']),
    });
    assert.equal(badJson.status, 400);

    // 5. Reject oversized payload
    const huge = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(70_000) }),
    });
    assert.equal(huge.status, 413);

    // 6. Create session & inject events
    const session = app.store.createSession({ label: 'Uji API', mode: 'practice' });

    const chatRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        event: { type: 'chat', userId: 'u1', nickname: 'Dina', text: '=1+1 berapa harga?' },
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal((await chatRes.json()).status, 'saved');

    const likeRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        event: { type: 'like', userId: 'u2', nickname: 'Raka', count: 30 },
      }),
    });
    assert.equal(likeRes.status, 200);

    const giftPayload = {
      sessionId: session.id,
      event: {
        type: 'gift',
        userId: 'u1',
        nickname: 'Dina',
        giftId: '5655',
        giftName: 'Mawar',
        count: 3,
        coinsEach: 5,
        groupId: 'combo-99',
        repeatEnd: true,
      },
    };
    const g1 = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(giftPayload),
    });
    assert.equal((await g1.json()).status, 'saved');

    const g2 = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(giftPayload),
    });
    assert.equal((await g2.json()).status, 'duplicate');

    // 7. Analytics & documentation endpoints
    const analytics = await (await fetch(`${baseUrl}/api/analytics?sessionId=${session.id}`)).json();
    assert.equal(analytics.totals.interactingViewers, 2);
    assert.equal(analytics.totals.chatCount, 1);
    assert.equal(analytics.totals.totalLikes, 30);
    assert.equal(analytics.totals.totalCoins, 15);

    const likers = await (await fetch(`${baseUrl}/api/likers?sessionId=${session.id}`)).json();
    assert.equal(likers.likers[0].name, 'Raka');

    const gifters = await (await fetch(`${baseUrl}/api/gifters?sessionId=${session.id}`)).json();
    assert.equal(gifters.gifters[0].name, 'Dina');
    assert.equal(gifters.catalog[0].giftName, 'Mawar');

    // 8. Export CSV neutralizes formula injection
    const csvRes = await fetch(`${baseUrl}/api/export?type=chats&format=csv&sessionId=${session.id}`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /'=1\+1 berapa harga\?/);

    // 9. Summary generation
    const sumRes = await fetch(`${baseUrl}/api/summaries/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: String(session.id), provider: 'local' }),
    });
    assert.equal(sumRes.status, 200);
    const sumData = await sumRes.json();
    assert.equal(sumData.summary.provider, 'local');
    assert.match(sumData.summary.summaryText, /Skala Penonton/);

    // 11. Graceful error when tiktok-live-connector isn't installed
    const liveRes = await fetch(`${baseUrl}/api/live/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'contoh_akun' }),
    });
    assert.equal(liveRes.status, 400);
    const liveData = await liveRes.json();
    assert.equal(liveData.ok, false);
    assert.match(liveData.error, /tiktok-live-connector/);

    // 12. SSE handshake
    const ctrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/stream`, { signal: ctrl.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /event: ready/);
    ctrl.abort();
  } finally {
    await app.close();
  }
});
