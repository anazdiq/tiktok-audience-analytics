import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';
import { normalizeEvent, sanitizeAvatarUrl, csvCell, toCsv } from '../lib/normalize.js';
import { AnalyticsStore } from '../lib/store.js';
import { InteractionEngine, computeAnalytics } from '../lib/engine.js';
import { generateSummary } from '../lib/summarizer.js';
import { TikTokLiveAdapter } from '../adapter/live.js';

const testConfig = loadConfig(undefined, { DB_PATH: ':memory:', AI_PROVIDER: 'local' });

test('normalizeEvent handles fallbacks, ignores userId "0", strips control chars, and validates avatars', () => {
  const res = normalizeEvent({
    type: 'chat',
    userId: '0',
    uniqueId: '@budi_ok',
    nickname: 'Budi\u0000  Santoso',
    comment: 'Harga   berapa kak?\n\u0007',
    profilePictureUrl: 'javascript:alert(1)',
  }, testConfig, 1000);

  assert.equal(res.ok, true);
  assert.equal(res.event.userId, 'budi_ok');
  assert.equal(res.event.name, 'Budi Santoso');
  assert.equal(res.event.text, 'Harga berapa kak?');
  assert.equal(res.event.isQuestion, true);
  assert.equal(res.event.avatarUrl, null);

  assert.equal(sanitizeAvatarUrl('https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg');
  assert.equal(sanitizeAvatarUrl('http://insecure.example.com/a.jpg'), null);

  const emptyChat = normalizeEvent({ type: 'chat', userId: 'u1', nickname: 'A', text: '   ' }, testConfig);
  assert.equal(emptyChat.ok, false);
  assert.equal(emptyChat.reason, 'empty-chat-text');

  const badType = normalizeEvent({ type: 'unknown', userId: 'u1' }, testConfig);
  assert.equal(badType.ok, false);
  assert.equal(badType.reason, 'unsupported-event-type');
});

test('CSV export neutralizes spreadsheet formula injection', () => {
  assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvCell('+cmd'), "'+cmd");
  assert.equal(csvCell('-10'), "'-10");
  assert.equal(csvCell('@evil'), "'@evil");
  const csv = toCsv([{ key: 'txt', label: 'Komentar' }], [{ txt: '=1+1,"halo"' }]);
  assert.equal(csv, 'Komentar\r\n"\'=1+1,""halo"""');
});

test('store & engine track unique viewers, latest names, segments, combos, retention, and mode isolation', () => {
  const store = new AnalyticsStore(':memory:', { timezone: 'Asia/Jakarta' });
  const engine = new InteractionEngine(store, testConfig);

  const s1 = store.createSession({ label: 'Sesi 1', mode: 'practice', startedAt: 1_700_000_000_000 });
  const s2 = store.createSession({ label: 'Sesi 2', mode: 'practice', startedAt: 1_700_086_400_000 });
  const sLive = store.createSession({ label: 'Sesi Live', mode: 'live', startedAt: 1_700_086_500_000 });

  // Sesi 1: u1 chats & likes
  engine.processEvent({ type: 'chat', userId: 'u1', nickname: 'Nama Lama', text: 'Halo keren banget!', at: 1_700_000_001_000 }, s1.id);
  engine.processEvent({ type: 'like', userId: 'u1', nickname: 'Nama Lama', count: 15, at: 1_700_000_005_000 }, s1.id);

  // Sesi 2: u1 returns with new nickname & sends combo gift
  engine.processEvent({ type: 'chat', userId: 'u1', nickname: 'Nama Baru', text: 'Berapa ongkir ke Bandung?', at: 1_700_086_401_000 }, s2.id);
  engine.processEvent({ type: 'like', userId: 'u1', nickname: 'Nama Baru', count: 25, at: 1_700_086_405_000 }, s2.id);

  // Streakable pending gift must be ignored
  const pending = engine.processEvent({
    type: 'gift',
    userId: 'u1',
    nickname: 'Nama Baru',
    giftId: '5655',
    giftName: 'Mawar',
    repeatCount: 2,
    diamondCount: 1,
    giftType: 1,
    repeatEnd: false,
    groupId: 'grp1',
    at: 1_700_086_406_000,
  }, s2.id);
  assert.equal(pending.status, 'combo-pending');

  // Final combo gift saved once, duplicate rejected
  const savedGift = engine.processEvent({
    type: 'gift',
    userId: 'u1',
    nickname: 'Nama Baru',
    giftId: '5655',
    giftName: 'Mawar',
    repeatCount: 5,
    diamondCount: 10,
    giftType: 1,
    repeatEnd: true,
    groupId: 'grp1',
    at: 1_700_086_409_000,
  }, s2.id);
  assert.equal(savedGift.status, 'saved');

  const dupGift = engine.processEvent({
    type: 'gift',
    userId: 'u1',
    nickname: 'Nama Baru',
    giftId: '5655',
    giftName: 'Mawar',
    repeatCount: 5,
    diamondCount: 10,
    giftType: 1,
    repeatEnd: true,
    groupId: 'grp1',
    at: 1_700_086_410_000,
  }, s2.id);
  assert.equal(dupGift.status, 'duplicate');

  // u2 only likes, u3 only joins (passive)
  engine.processEvent({ type: 'like', userId: 'u2', nickname: 'Siti', count: 40, at: 1_700_086_420_000 }, s2.id);
  engine.processEvent({ type: 'join', userId: 'u3', nickname: 'Pengamat', at: 1_700_086_425_000 }, s2.id);

  // Separate live session shouldn't leak into practice analytics
  engine.processEvent({ type: 'chat', userId: 'u9', nickname: 'Live Viewer', text: 'Ini sesi live asli', at: 1_700_086_505_000 }, sLive.id);

  const a = computeAnalytics(store, testConfig, { sessionId: String(s2.id), mode: 'practice' });
  assert.equal(a.totals.totalViewersSeen, 3);
  assert.equal(a.totals.interactingViewers, 2);
  assert.equal(a.totals.passiveViewers, 1);
  assert.equal(a.totals.chatters, 1);
  assert.equal(a.totals.likers, 2);
  assert.equal(a.totals.totalLikes, 65);
  assert.equal(a.totals.gifters, 1);
  assert.equal(a.totals.totalCoins, 50);
  assert.equal(a.retention.returningViewers, 1);
  assert.equal(a.retention.newViewers, 2);
  assert.equal(a.topGifters[0].name, 'Nama Baru'); // latest display name preserved

  const segMap = Object.fromEntries(a.segments.map((s) => [s.key, s.count]));
  assert.equal(segMap.superfan, 1);
  assert.equal(segMap.like_only, 1);
  assert.equal(segMap.passive, 1);

  const { likers } = store.listLikers({ sessionId: String(s2.id) });
  assert.equal(likers.length, 2);
  assert.equal(likers[0].name, 'Siti'); // 40 > 25

  const { gifters } = store.listGifters({ sessionId: String(s2.id) });
  assert.equal(gifters.length, 1);
  assert.equal(gifters[0].coinTotal, 50);

  // Live filter only sees u9
  const aLive = computeAnalytics(store, testConfig, { mode: 'live' });
  assert.equal(aLive.totals.interactingViewers, 1);
  assert.equal(aLive.totals.chatCount, 1);

  store.close();
});

test('SQLite backup creates valid backup file on disk', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-analytics-test-'));
  try {
    const dbPath = path.join(tmpDir, 'main.db');
    const backupDir = path.join(tmpDir, 'backups');
    const store = new AnalyticsStore(dbPath);
    const s = store.createSession({ label: 'Backup Test', mode: 'practice' });
    store.recordEvent(s.id, {
      type: 'chat',
      userId: 'u1',
      uniqueId: 'u1',
      name: 'Tester',
      avatarUrl: null,
      text: 'Halo backup!',
      isQuestion: false,
      at: Date.now(),
    });
    const backup = store.backupTo(backupDir);
    assert.ok(fs.existsSync(backup.fullPath));
    assert.ok(backup.bytes > 0);
    store.close();

    const restored = new AnalyticsStore(backup.fullPath);
    const chats = restored.listChats({});
    assert.equal(chats.length, 1);
    assert.equal(chats[0].text, 'Halo backup!');
    restored.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('summarizer produces local summary and gracefully falls back when AI provider fails', async () => {
  const store = new AnalyticsStore(':memory:');
  const engine = new InteractionEngine(store, testConfig);
  const s = store.createSession({ label: 'Summary Test', mode: 'practice' });
  engine.processEvent({ type: 'chat', userId: 'u1', nickname: 'Ani', text: 'Bagus banget kak, harganya berapa?' }, s.id);
  engine.processEvent({ type: 'like', userId: 'u2', nickname: 'Budi', count: 20 }, s.id);

  const analytics = computeAnalytics(store, testConfig, { sessionId: String(s.id) });
  const chats = store.listChats({ sessionId: String(s.id) });

  const localRes = await generateSummary(analytics, chats, testConfig, { providerOverride: 'local' });
  assert.equal(localRes.provider, 'local');
  assert.equal(localRes.fallbackUsed, false);
  assert.match(localRes.summaryText, /Skala Penonton/);
  assert.match(localRes.summaryText, /Ani/);

  const badAiConfig = {
    ...testConfig,
    ai: {
      ...testConfig.ai,
      provider: 'openai-compatible',
      baseUrl: '',
      timeoutMs: 2000,
    },
  };
  const fallbackRes = await generateSummary(analytics, chats, badAiConfig, { providerOverride: 'openai-compatible' });
  assert.equal(fallbackRes.provider, 'local-fallback');
  assert.equal(fallbackRes.fallbackUsed, true);
  assert.match(fallbackRes.note, /Gagal menghubungi/);

  store.close();
});

test('TikTokLiveAdapter handles missing connector cleanly without crashing', async () => {
  const statuses = [];
  const adapter = new TikTokLiveAdapter(testConfig, {
    connectorLoader: async () => { throw new Error('MODULE_NOT_FOUND'); },
    onStatus: (s) => statuses.push(s),
  });

  const result = await adapter.connect('@akun_test');
  assert.equal(result.ok, false);
  assert.equal(adapter.getStatus().state, 'error');
  assert.match(adapter.getStatus().message, /tiktok-live-connector/);
  assert.ok(statuses.length >= 2);
});
