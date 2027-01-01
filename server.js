import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, ROOT_DIR, formatSessionLabel } from './lib/config.js';
import { AnalyticsStore, sortReviewRows } from './lib/store.js';
import { InteractionEngine, computeAnalytics } from './lib/engine.js';
import { generateSummary } from './lib/summarizer.js';
import { AvatarCache } from './lib/avatar-cache.js';
import { TikTokLiveAdapter } from './adapter/live.js';
import { toCsv } from './lib/normalize.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function isLocalOrigin(origin) {
  if (!origin) return true; // allow CLI / curl / non-browser local scripts
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType, filename = null) {
  const body = Buffer.from(text, 'utf8');
  const headers = {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (filename) {
    headers['Content-Disposition'] = `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`;
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

async function readJsonBody(req, maxBytes = 65536) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    const err = new Error('Header Content-Type harus application/json.');
    err.statusCode = 415;
    throw err;
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const err = new Error(`Payload melebihi batas maksimum (${maxBytes} byte).`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error('Format JSON tidak valid.');
    err.statusCode = 400;
    throw err;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Body JSON harus berupa objek.');
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function parseFilter(searchParams) {
  const sessionId = searchParams.get('sessionId') || 'all';
  const mode = searchParams.get('mode') || 'all';
  const day = searchParams.get('day') || '';
  return {
    sessionId,
    mode: mode === 'live' || mode === 'practice' ? mode : 'all',
    day,
    account: searchParams.get('account') || 'all',
  };
}

export function createApp({ config = loadConfig(), connectorLoader, onLiveGift, avatarCacheEnabled = true } = {}) {
  const store = new AnalyticsStore(config.dbPath, {
    timezone: config.timezone,
    maxNotesLength: config.limits?.maxNotesLength ?? 500,
  });
  store.deleteEmptySessions();
  config.avatarPoints = store.getAvatarPoints(config.avatarPoints);
  config.avatarGiftSpotlightSeconds = store.getAvatarGiftSpotlightSeconds(config.avatarGiftSpotlightSeconds ?? 5);
  config.hiddenAvatarUsernames = store.getHiddenAvatarUsernames();
  const engine = new InteractionEngine(store, config);
  const avatarCache = avatarCacheEnabled ? new AvatarCache(store, config.avatarCache || {}) : null;

  const publicDir = path.join(ROOT_DIR, 'public');
  const staticCache = new Map();
  const sseClients = new Set();

  let activeSessionId = null;
  let lastLiveSessionId = null;
  let connectorSessionId = null;
  let pendingJoins = [];
  let connectedAt = null;
  let accountFirstConnectedAt = null;
  let pendingLiveEvents = [];
  const analyticsCache = new Map();

  function cachedAnalytics(filter) {
    const key = JSON.stringify(filter);
    const entry = analyticsCache.get(key);
    if (entry && entry.expires > Date.now()) return entry.value;
    const value = computeAnalytics(store, config, filter);
    const session = filter.sessionId && filter.sessionId !== 'all' && filter.sessionId !== 'none'
      ? store.getSession(Number(filter.sessionId)) : null;
    const ttl = session?.ended_at || (!connectorSessionId && liveAdapter.getStatus().state !== 'connected') ? 300000 : 1500;
    analyticsCache.delete(key);
    if (analyticsCache.size >= 32) analyticsCache.delete(analyticsCache.keys().next().value);
    analyticsCache.set(key, { value, expires: Date.now() + ttl });
    return value;
  }

  // Select the latest stored session for review.
  const existingSessions = store.listSessions({ limit: 1 });
  if (existingSessions.length > 0) {
    activeSessionId = existingSessions[0].id;
  }

  function broadcast(eventName, payload) {
    if (sseClients.size === 0) return;
    if (eventName === 'sessions') payload = { ...payload, accounts: store.listAccounts() };
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  let notifyTimer = null;
  function scheduleAnalyticsPing(lastDiagnostic = null) {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      broadcast('update', {
        at: Date.now(),
        activeSessionId,
        diagnostics: engine.getDiagnostics(),
        lastEvent: lastDiagnostic,
      });
    }, 750);
    notifyTimer.unref?.();
  }

  if (avatarCache && config.dbPath !== ':memory:') {
    void avatarCache.cacheExisting().then(() => {
      analyticsCache.clear();
      scheduleAnalyticsPing();
    }).catch((err) => console.warn('Gagal menyiapkan cache avatar:', err.message));
  }

  function handleIncomingEvent(raw, { sessionId = null, mode = 'practice', username = '' } = {}) {
    const targetSession = sessionId
      ? store.getSession(Number(sessionId))
      : null;
    if (!targetSession) {
      return { ok: false, status: 'error', reason: 'session-not-found' };
    }
    if (targetSession.id !== connectorSessionId) analyticsCache.clear();
    const result = engine.processEvent(raw, targetSession.id);
    if (avatarCache && result.event?.avatarUrl) {
      void avatarCache.cache(result.event.userId, result.event.avatarUrl).then((localUrl) => {
        if (!localUrl) return;
        analyticsCache.clear();
        if (result.diagnostic) result.diagnostic.avatarUrl = localUrl;
        scheduleAnalyticsPing(result.diagnostic);
      });
    }
    scheduleAnalyticsPing(result.diagnostic);
    return { ...result, sessionId: targetSession.id };
  }

  function processLiveEvent(rawEvent) {
      // Keep joins in memory until the first real interaction.
      if (!connectorSessionId && rawEvent.type === 'join') {
        pendingJoins.push(rawEvent);
        if (pendingJoins.length > 1000) pendingJoins.shift();
        return;
      }
      let created = false;
      if (!connectorSessionId) {
        const username = liveAdapter.getStatus().username;
        const status = liveAdapter.getStatus();
        const session = store.createSession({
          label: formatSessionLabel(username, accountFirstConnectedAt || connectedAt, config.timezone), username,
          userId: status.userId, accountName: status.accountName, mode: 'live', startedAt: connectedAt,
        });
        connectorSessionId = session.id;
        activeSessionId = session.id;
        created = true;
      }
      const result = handleIncomingEvent(rawEvent, { sessionId: connectorSessionId, mode: 'live' });
      if (created) {
        if (result.status !== 'saved') {
          store.deleteSessionIfEmpty(connectorSessionId);
          connectorSessionId = null;
          return;
        }
        for (const join of pendingJoins) handleIncomingEvent(join, { sessionId: connectorSessionId, mode: 'live' });
        pendingJoins = [];
        broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
      }
      if (result.status === 'saved' && result.event?.type === 'gift') {
        onLiveGift?.(result.event, result.sessionId);
      }
  }

  const liveAdapter = new TikTokLiveAdapter(config, {
    connectorLoader,
    onEvent: (rawEvent) => {
      if (!connectedAt) {
        pendingLiveEvents.push(rawEvent);
        if (pendingLiveEvents.length > 1000) pendingLiveEvents.shift();
        return;
      }
      processLiveEvent(rawEvent);
    },
    onStatus: (status) => {
      if (status.state === 'connected') {
        if (!connectedAt) connectedAt = Date.now();
        accountFirstConnectedAt = store.registerLiveAccount(status, connectedAt);
        const queued = pendingLiveEvents;
        pendingLiveEvents = [];
        for (const event of queued) processLiveEvent(event);
      }
      if (status.state === 'connected' && status.userId && status.username) {
        store.db.prepare(`UPDATE sessions SET user_id = ?
          WHERE mode = 'live' AND lower(username) = lower(?) AND user_id IS NULL`)
          .run(status.userId, status.username);
      }
      if (status.state === 'disconnected') {
        if (connectorSessionId) {
          store.endSession(connectorSessionId);
          store.deleteSessionIfEmpty(connectorSessionId);
          connectorSessionId = null;
        }
        pendingJoins = [];
        pendingLiveEvents = [];
        connectedAt = null;
        accountFirstConnectedAt = null;
        analyticsCache.clear();
      }
      broadcast('live-status', status);
    },
  });

  // The live view is scoped to the current connector session only.
  function resolveReadFilter(params) {
    if (params.get('view') === 'realtime') {
      const connected = liveAdapter.getStatus().state === 'connected';
      return { mode: 'live', sessionId: connected && connectorSessionId ? String(connectorSessionId) : 'none', realtime: true };
    }
    return parseFilter(params);
  }

  const heartbeatMs = config.sse?.heartbeatMs ?? 15000;
  const heartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  function serveStatic(res, reqPath) {
    const normalized = reqPath === '/' ? '/index.html' : reqPath;
    const safeRel = path.normalize(normalized).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(publicDir, safeRel);

    if (!fullPath.startsWith(publicDir + path.sep) && fullPath !== publicDir) {
      sendJson(res, 403, { error: 'Akses ditolak.' });
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    if (!fs.existsSync(fullPath)) {
      sendJson(res, 404, { error: 'Halaman atau aset tidak ditemukan.' });
      return;
    }
    const fileStat = fs.statSync(fullPath);
    if (!fileStat.isFile()) {
      sendJson(res, 404, { error: 'Halaman atau aset tidak ditemukan.' });
      return;
    }

    let cached = staticCache.get(fullPath);
    if (!cached || cached.mtimeMs !== fileStat.mtimeMs || cached.size !== fileStat.size) {
      const data = fs.readFileSync(fullPath);
      cached = { data, contentType, mtimeMs: fileStat.mtimeMs, size: fileStat.size };
      staticCache.set(fullPath, cached);
    }

    res.writeHead(200, {
      'Content-Type': cached.contentType,
      'Content-Length': cached.data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(cached.data);
  }

  function handleExport(res, searchParams) {
    const type = (searchParams.get('type') || 'viewers').toLowerCase();
    const format = (searchParams.get('format') || 'csv').toLowerCase();
    const filter = resolveReadFilter(searchParams);
    const stamp = new Date().toISOString().slice(0, 10);

    if (type === 'analytics') {
      const analytics = computeAnalytics(store, config, filter);
      return sendText(
        res,
        200,
        JSON.stringify(analytics, null, 2),
        'application/json; charset=utf-8',
        `tiktok-analytics-${stamp}.json`,
      );
    }

    if (type === 'chats') {
      const rows = store.listChats(filter, { limit: 5000 });
      if (format === 'json') {
        return sendText(res, 200, JSON.stringify(rows, null, 2), 'application/json; charset=utf-8', `tiktok-chats-${stamp}.json`);
      }
      const csv = toCsv([
        { key: 'id', label: 'ID' },
        { key: 'sessionId', label: 'Sesi' },
        { key: 'name', label: 'Nama Penonton' },
        { key: 'uniqueId', label: 'Username' },
        { key: 'text', label: 'Komentar' },
        { key: 'isQuestion', label: 'Pertanyaan' },
        { key: 'atIso', label: 'Waktu' },
      ], rows.map((r) => ({ ...r, isQuestion: r.isQuestion ? 'Ya' : 'Tidak', atIso: new Date(r.at).toISOString() })));
      return sendText(res, 200, csv, 'text/csv; charset=utf-8', `tiktok-chats-${stamp}.csv`);
    }

    if (type === 'likers') {
      const { likers } = store.listLikers(filter, { limit: 5000 });
      if (format === 'json') {
        return sendText(res, 200, JSON.stringify(likers, null, 2), 'application/json; charset=utf-8', `tiktok-likers-${stamp}.json`);
      }
      const csv = toCsv([
        { key: 'name', label: 'Nama Penonton' },
        { key: 'uniqueId', label: 'Username' },
        { key: 'likeTotal', label: 'Total Like' },
        { key: 'likeEvents', label: 'Jumlah Event Like' },
        { key: 'chatCount', label: 'Jumlah Chat' },
        { key: 'coinTotal', label: 'Total Koin Gift' },
        { key: 'segment', label: 'Segmen' },
        { key: 'lastIso', label: 'Terakhir Aktif' },
      ], likers.map((r) => ({ ...r, lastIso: new Date(r.lastAt).toISOString() })));
      return sendText(res, 200, csv, 'text/csv; charset=utf-8', `tiktok-likers-${stamp}.csv`);
    }

    if (type === 'gifters') {
      const { gifters } = store.listGifters(filter, { limit: 5000 });
      if (format === 'json') {
        return sendText(res, 200, JSON.stringify(gifters, null, 2), 'application/json; charset=utf-8', `tiktok-gifters-${stamp}.json`);
      }
      const csv = toCsv([
        { key: 'name', label: 'Nama Penonton' },
        { key: 'uniqueId', label: 'Username' },
        { key: 'coinTotal', label: 'Total Koin' },
        { key: 'giftQty', label: 'Total Qty Gift' },
        { key: 'giftEvents', label: 'Jumlah Transaksi' },
        { key: 'chatCount', label: 'Jumlah Chat' },
        { key: 'likeTotal', label: 'Total Like' },
        { key: 'lastIso', label: 'Terakhir Gift' },
      ], gifters.map((r) => ({ ...r, lastIso: new Date(r.lastAt).toISOString() })));
      return sendText(res, 200, csv, 'text/csv; charset=utf-8', `tiktok-gifters-${stamp}.csv`);
    }

    if (type === 'gifts') {
      const logs = store.listGiftLogs(filter, { limit: 5000 });
      if (format === 'json') {
        return sendText(res, 200, JSON.stringify(logs, null, 2), 'application/json; charset=utf-8', `tiktok-gift-logs-${stamp}.json`);
      }
      const csv = toCsv([
        { key: 'id', label: 'ID' },
        { key: 'sessionId', label: 'Sesi' },
        { key: 'name', label: 'Pengirim' },
        { key: 'uniqueId', label: 'Username' },
        { key: 'giftName', label: 'Nama Gift' },
        { key: 'count', label: 'Jumlah' },
        { key: 'coinsEach', label: 'Koin Satuan' },
        { key: 'totalCoins', label: 'Total Koin' },
        { key: 'atIso', label: 'Waktu' },
      ], logs.map((r) => ({ ...r, atIso: new Date(r.at).toISOString() })));
      return sendText(res, 200, csv, 'text/csv; charset=utf-8', `tiktok-gift-logs-${stamp}.csv`);
    }

    // Default: viewers
    const { viewers } = store.getViewerStats(filter, { limit: 5000 });
    if (format === 'json') {
      return sendText(res, 200, JSON.stringify(viewers, null, 2), 'application/json; charset=utf-8', `tiktok-viewers-${stamp}.json`);
    }
    const csv = toCsv([
      { key: 'name', label: 'Nama Penonton' },
      { key: 'uniqueId', label: 'Username' },
      { key: 'segment', label: 'Segmen' },
      { key: 'isReturning', label: 'Penonton Kembali' },
      { key: 'totalSessionsAll', label: 'Total Sesi' },
      { key: 'totalInteractions', label: 'Total Interaksi' },
      { key: 'chatCount', label: 'Chat' },
      { key: 'likeTotal', label: 'Total Like' },
      { key: 'giftQty', label: 'Qty Gift' },
      { key: 'coinTotal', label: 'Total Koin' },
      { key: 'followCount', label: 'Follow' },
      { key: 'shareCount', label: 'Share' },
      { key: 'joinCount', label: 'Join' },
      { key: 'lastIso', label: 'Terakhir Aktif' },
    ], viewers.map((r) => ({ ...r, isReturning: r.isReturning ? 'Ya' : 'Tidak', lastIso: new Date(r.lastAt).toISOString() })));
    return sendText(res, 200, csv, 'text/csv; charset=utf-8', `tiktok-viewers-${stamp}.csv`);
  }

  async function connectLive(rawUsername) {
    const body = { username: rawUsername };
    const username = String(body.username || config.tiktok?.username || '').trim().replace(/^@+/, '');
    if (!username) {
      return { ok: false, error: 'Username TikTok wajib diisi.' };
    }
    if (connectorSessionId) {
      store.endSession(connectorSessionId);
      store.deleteSessionIfEmpty(connectorSessionId);
    }
    connectorSessionId = null;
    pendingJoins = [];

    connectedAt = null;
    accountFirstConnectedAt = null;
    pendingLiveEvents = [];
    analyticsCache.clear();
    const result = await liveAdapter.connect(username);
    return { ...result, live: liveAdapter.getStatus(), activeSessionId };
  }

  function disconnectLive() {
    liveAdapter.disconnect();
    pendingJoins = [];
    if (connectorSessionId) {
      store.endSession(connectorSessionId);
      store.deleteSessionIfEmpty(connectorSessionId);
      connectorSessionId = null;
    }
    broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
    return { ok: true, live: liveAdapter.getStatus() };
  }

  function getLiveFilter() {
    return resolveReadFilter(new URLSearchParams('view=realtime'));
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/avatars/')) {
        if (!avatarCache) return sendJson(res, 404, { error: 'Cache avatar tidak aktif.' });
        return avatarCache.serve(res, pathname, method);
      }

      // Protect mutating endpoints with Origin validation
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        const origin = req.headers.origin;
        if (!isLocalOrigin(origin)) {
          return sendJson(res, 403, { error: 'Origin tidak diizinkan untuk server lokal.' });
        }
      }

      // SSE Real-time stream
      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ now: Date.now(), activeSessionId })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        res.on('error', () => sseClients.delete(res));
        return;
      }

      // Read API endpoints
      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, {
          appName: config.appName,
          timezone: config.timezone,
          activeSessionId,
          activeSession: activeSessionId ? store.getSession(activeSessionId) : null,
          sessions: store.listSessions({ limit: 500 }),
          accounts: store.listAccounts(),
          live: liveAdapter.getStatus(),
          diagnostics: engine.getDiagnostics(),
          ai: {
            provider: config.ai?.provider || 'local',
            model: config.ai?.model || '',
            hasBaseUrl: Boolean(config.ai?.baseUrl),
            hasApiKey: Boolean(config.ai?.apiKey),
          },
          dbMode: config.dbPath === ':memory:' ? 'memory' : 'file',
          now: Date.now(),
        });
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        const mode = url.searchParams.get('mode') || 'all';
        return sendJson(res, 200, {
          activeSessionId,
          sessions: store.listSessions({ mode, account: url.searchParams.get('account') || 'all', limit: 500 }),
        });
      }

      if (method === 'GET' && pathname === '/api/analytics') {
        const filter = resolveReadFilter(url.searchParams);
        return sendJson(res, 200, cachedAnalytics(filter));
      }

      if (method === 'GET' && pathname === '/api/avatar-leaderboard') {
        const filter = resolveReadFilter(url.searchParams);
        const analytics = cachedAnalytics(filter);
        return sendJson(res, 200, {
          viewers: analytics.avatarLeaderboard,
          recentGifts: store.getRecentAvatarGifts(filter, Date.now() - 5_000),
          points: config.avatarPoints,
          giftSpotlightSeconds: config.avatarGiftSpotlightSeconds,
          hiddenAvatarUsernames: config.hiddenAvatarUsernames,
        });
      }

      if (method === 'GET' && pathname === '/api/avatar-points') {
        return sendJson(res, 200, { points: config.avatarPoints, giftSpotlightSeconds: config.avatarGiftSpotlightSeconds });
      }

      if (method === 'GET' && pathname === '/api/avatar-hidden-users') {
        return sendJson(res, 200, { usernames: config.hiddenAvatarUsernames });
      }

      if (method === 'GET' && pathname === '/api/chats') {
        const filter = resolveReadFilter(url.searchParams);
        const search = url.searchParams.get('search') || '';
        const questionsOnly = url.searchParams.get('questionsOnly') === '1' || url.searchParams.get('questionsOnly') === 'true';
        const limit = Number.parseInt(url.searchParams.get('limit') || '300', 10);
        const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
        const sort = url.searchParams.get('sort') || '';
        const direction = url.searchParams.get('direction') || 'desc';
        const options = { search, questionsOnly, limit, offset, sort, direction };
        const chats = store.listChats(filter, options);
        return sendJson(res, 200, { chats, total: store.countChats(filter, options) });
      }

      if (method === 'GET' && pathname === '/api/likers') {
        const filter = resolveReadFilter(url.searchParams);
        const search = url.searchParams.get('search') || '';
        const limit = Number.parseInt(url.searchParams.get('limit') || '500', 10);
        return sendJson(res, 200, store.listLikers(filter, { search, limit,
          sort: url.searchParams.get('sort') || 'likeEvents', direction: url.searchParams.get('direction') || 'desc' }));
      }

      if (method === 'GET' && pathname === '/api/gifters') {
        const filter = resolveReadFilter(url.searchParams);
        const search = url.searchParams.get('search') || '';
        const limit = Number.parseInt(url.searchParams.get('limit') || '500', 10);
        const { total, gifters } = store.listGifters(filter, { search, limit,
          sort: url.searchParams.get('sort') || 'giftEvents', direction: url.searchParams.get('direction') || 'desc' });
        const catalog = sortReviewRows(store.getGiftCatalog(filter), url.searchParams.get('catalogSort') || 'maxCoinsEach',
          url.searchParams.get('catalogDirection') || 'desc', ['maxCoinsEach', 'txCount', 'giftName', 'totalQty', 'uniqueSenders', 'totalCoins']);
        const logPage = store.listGiftLogs(filter, { search, limit,
          page: url.searchParams.get('logsPage') || 1,
          sort: url.searchParams.get('logsSort') || 'totalCoins', direction: url.searchParams.get('logsDirection') || 'desc' });
        return sendJson(res, 200, { total, gifters, catalog, logs: logPage.rows, logPagination: {
          total: logPage.total, page: logPage.page, pages: logPage.pages, limit: logPage.limit
        } });
      }

      if (method === 'GET' && pathname === '/api/viewers') {
        const filter = resolveReadFilter(url.searchParams);
        const search = url.searchParams.get('search') || '';
        const segment = url.searchParams.get('segment') || 'all';
        const sort = url.searchParams.get('sort') || 'interactions';
        const limit = Number.parseInt(url.searchParams.get('limit') || '500', 10);
        return sendJson(res, 200, store.getViewerStats(filter, { search, segment, sort, limit, direction: url.searchParams.get('direction') || 'desc' }));
      }

      if (method === 'GET' && pathname === '/api/summaries') {
        const filter = resolveReadFilter(url.searchParams);
        return sendJson(res, 200, { summaries: store.listSummaries(filter, 30) });
      }

      if (method === 'GET' && pathname === '/api/export') {
        return handleExport(res, url.searchParams);
      }

      // Mutating API endpoints
      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        if (!body.event || body.event.type === 'join') {
          return sendJson(res, 400, { error: 'Sesi memerlukan interaksi awal.' });
        }
        const session = store.createSession({ label: body.label, username: body.username, mode: 'practice', notes: body.notes });
        const result = handleIncomingEvent(body.event, { sessionId: session.id, mode: 'practice' });
        if (result.status !== 'saved') {
          store.deleteSessionIfEmpty(session.id);
          return sendJson(res, 400, { error: result.reason || 'Interaksi tidak tersimpan.' });
        }
        activeSessionId = session.id;
        broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
        return sendJson(res, 201, { session, activeSessionId });
      }

      if (method === 'POST' && pathname === '/api/avatar-points') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        try {
          const seconds = Number(body.giftSpotlightSeconds ?? config.avatarGiftSpotlightSeconds);
          if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
            throw new Error('Durasi sorotan gift harus bilangan bulat 1–300 detik.');
          }
          config.avatarPoints = store.setAvatarPoints(body);
          config.avatarGiftSpotlightSeconds = store.setAvatarGiftSpotlightSeconds(seconds);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        analyticsCache.clear();
        scheduleAnalyticsPing();
        return sendJson(res, 200, {
          ok: true,
          points: config.avatarPoints,
          giftSpotlightSeconds: config.avatarGiftSpotlightSeconds,
        });
      }

      if (method === 'POST' && pathname === '/api/avatar-hidden-users') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        try {
          config.hiddenAvatarUsernames = store.setHiddenAvatarUsernames(body.usernames);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        scheduleAnalyticsPing();
        return sendJson(res, 200, { ok: true, usernames: config.hiddenAvatarUsernames });
      }

      if (method === 'POST' && pathname === '/api/sessions/select') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const id = Number.parseInt(body.sessionId, 10);
        const session = Number.isInteger(id) ? store.getSession(id) : null;
        if (!session) return sendJson(res, 404, { error: 'Sesi tidak ditemukan.' });
        activeSessionId = session.id;
        if (session.mode === 'live') lastLiveSessionId = session.id;
        broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
        return sendJson(res, 200, { session, activeSessionId });
      }

      if (method === 'POST' && pathname === '/api/sessions/end') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const targetId = body.sessionId ? Number.parseInt(body.sessionId, 10) : activeSessionId;
        if (!targetId) return sendJson(res, 400, { error: 'Tidak ada sesi aktif.' });
        const session = store.endSession(targetId);
        if (!session) return sendJson(res, 404, { error: 'Sesi tidak ditemukan.' });
        broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
        return sendJson(res, 200, { session });
      }

      if (method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
        const id = Number.parseInt(pathname.slice('/api/sessions/'.length), 10);
        if (!Number.isInteger(id) || id < 1) return sendJson(res, 400, { error: 'ID sesi tidak valid.' });
        const deleted = store.deleteSession(id);
        analyticsCache.clear();
        if (!deleted) return sendJson(res, 404, { error: 'Sesi tidak ditemukan.' });
        if (activeSessionId === id) {
          const next = store.listSessions({ limit: 1 });
          activeSessionId = next[0]?.id ?? null;
        }
        if (lastLiveSessionId === id) lastLiveSessionId = null;
        if (connectorSessionId === id) {
          connectorSessionId = null;
          pendingJoins = [];
        }
        broadcast('sessions', { sessions: store.listSessions({ limit: 100 }), activeSessionId });
        scheduleAnalyticsPing();
        return sendJson(res, 200, { ok: true, activeSessionId });
      }

      if (method === 'POST' && pathname === '/api/events') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const explicitSessionId = body.sessionId ? Number.parseInt(body.sessionId, 10) : null;
        const mode = 'practice';
        // Manual input belongs to practice unless an explicit session was selected.
        const current = activeSessionId ? store.getSession(activeSessionId) : null;
        const target = explicitSessionId || (current?.mode === mode && current.id !== connectorSessionId ? current.id : store.createSession({
          label: mode === 'practice' ? 'Sesi Input Manual' : 'Sesi Manual LIVE', mode,
        }).id);
        const result = handleIncomingEvent(body.event || body, { sessionId: target, mode });
        store.deleteSessionIfEmpty(target);
        const statusCode = result.status === 'invalid' ? 400 : result.status === 'error' ? 404 : 200;
        return sendJson(res, statusCode, result);
      }

      if (method === 'POST' && pathname === '/api/live/connect') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const result = await connectLive(body.username);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === 'POST' && pathname === '/api/live/disconnect') {
        await readJsonBody(req, config.maxBodyBytes);
        return sendJson(res, 200, disconnectLive());
      }

      if (method === 'POST' && pathname === '/api/summaries/generate') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const filter = {
          sessionId: body.sessionId || 'all',
          mode: body.mode === 'live' || body.mode === 'practice' ? body.mode : 'all',
          account: body.account || 'all',
        };
        const analytics = cachedAnalytics(filter);
        const chats = store.listChats(filter, { limit: config.limits?.maxSummaryComments ?? 150 });
        const result = await generateSummary(analytics, chats, config, {
          providerOverride: body.provider || undefined,
        });

        const numericSessionId = filter.sessionId !== 'all' ? Number.parseInt(filter.sessionId, 10) : null;
        const saved = store.saveSummary({
          sessionId: Number.isInteger(numericSessionId) ? numericSessionId : null,
          scope: Number.isInteger(numericSessionId) ? `session:${numericSessionId}` : (filter.account !== 'all' ? `account:${filter.account}` : `mode:${filter.mode}`),
          provider: result.provider,
          model: result.model,
          summaryText: result.summaryText,
          stats: {
            interactingViewers: analytics.totals.interactingViewers,
            totalViewersSeen: analytics.totals.totalViewersSeen,
            totalChats: analytics.totals.chatCount,
            totalLikes: analytics.totals.totalLikes,
            totalCoins: analytics.totals.totalCoins,
          },
        });

        return sendJson(res, 200, {
          summary: {
            id: saved.id,
            sessionId: saved.session_id,
            provider: saved.provider,
            model: saved.model,
            summaryText: saved.summary_text,
            createdAt: saved.created_at,
          },
          fallbackUsed: result.fallbackUsed,
          note: result.note,
        });
      }

      if (method === 'POST' && pathname === '/api/backup') {
        await readJsonBody(req, config.maxBodyBytes);
        const backup = store.backupTo(config.backupDir);
        return sendJson(res, 200, { ok: true, backup });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Endpoint API tidak ditemukan.' });
      }

      if (method === 'GET' || method === 'HEAD') {
        return serveStatic(res, pathname);
      }

      return sendJson(res, 405, { error: 'Metode HTTP tidak didukung.' });
    } catch (err) {
      const status = err?.statusCode || 500;
      return sendJson(res, status, { error: err?.message || 'Terjadi kesalahan internal server.' });
    }
  });

  async function close() {
    liveAdapter.disconnect({ quiet: true });
    clearInterval(heartbeatTimer);
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      const timeout = setTimeout(() => resolve(), 3000);
      timeout.unref?.();
      server.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });

    store.close();
  }

  return { server, store, engine, liveAdapter, connectLive, disconnectLive, getLiveFilter, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const config = loadConfig();
  const app = createApp({ config });

  app.server.listen(config.port, config.host, () => {
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : config.port;
    console.log(`[${config.appName}] Dashboard berjalan di http://${config.host}:${port}`);
    console.log(`Database SQLite: ${config.dbPath}`);
    console.log(`Penyedia rangkuman: ${config.ai.provider} (tekan Ctrl+C untuk berhenti)`);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nMenerima ${signal}, menutup server dan database dengan aman...`);
    await app.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
