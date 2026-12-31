import { sanitizeAvatarUrl } from '../lib/normalize.js';

/**
 * Optional TikTok LIVE adaptor.
 * Uses the TikTok LIVE connector to receive stream events.
 *
 * Implements:
 * - Generation ticket pattern to prevent stale callback races
 * - Exponential backoff + jitter reconnect
 * - Listener cleanup on disconnect
 * - Normalized event contract
 */
export class TikTokLiveAdapter {
  constructor(config, { onEvent, onStatus, connectorLoader } = {}) {
    this.config = config;
    this.onEvent = onEvent || (() => {});
    this.onStatus = onStatus || (() => {});
    this.connectorLoader = connectorLoader || (async () => import('tiktok-live-connector'));

    this.generation = 0;
    this.connection = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.shouldReconnect = false;
    this.status = {
      state: 'disconnected', // disconnected | connecting | connected | reconnecting | error
      username: '',
      roomId: null,
      userId: null,
      accountName: null,
      avatarUrl: null,
      message: 'Belum terhubung ke TikTok LIVE.',
      lastError: null,
      updatedAt: Date.now(),
    };
  }

  getStatus() {
    return { ...this.status };
  }

  #setStatus(patch) {
    this.status = {
      ...this.status,
      ...patch,
      updatedAt: Date.now(),
    };
    this.onStatus(this.getStatus());
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  #cleanupConnection(conn) {
    if (!conn) return;
    try {
      conn.removeAllListeners?.();
    } catch {
      // ignore
    }
    try {
      conn.disconnect?.();
    } catch {
      // ignore
    }
  }

  #scheduleReconnect(ticket, username) {
    if (!this.shouldReconnect || ticket !== this.generation) return;
    const base = this.config.reconnect?.baseDelayMs ?? 5000;
    const max = this.config.reconnect?.maxDelayMs ?? 60000;
    const jitterRatio = this.config.reconnect?.jitterRatio ?? 0.2;

    const expDelay = Math.min(max, base * (2 ** this.reconnectAttempt));
    const jitter = expDelay * jitterRatio * (Math.random() * 2 - 1);
    const delayMs = Math.max(1000, Math.round(expDelay + jitter));
    this.reconnectAttempt += 1;

    this.#setStatus({
      state: 'reconnecting',
      message: `Mencoba hubungkan ulang ke @${username} dalam ${Math.round(delayMs / 1000)} detik...`,
    });

    this.#clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      if (ticket !== this.generation || !this.shouldReconnect) return;
      this.#connectAttempt(ticket, username);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async connect(rawUsername) {
    const username = String(rawUsername || this.config.tiktok?.username || '').trim().replace(/^@+/, '');
    if (!username) {
      this.#setStatus({
        state: 'error',
        username: '',
        roomId: null,
        message: 'Username TikTok wajib diisi (contoh: @namaakun atau namaakun).',
        lastError: 'missing-username',
      });
      return { ok: false, error: 'Username TikTok wajib diisi.' };
    }

    this.disconnect({ quiet: true });
    const ticket = ++this.generation;
    this.shouldReconnect = true;
    this.reconnectAttempt = 0;

    return this.#connectAttempt(ticket, username);
  }

  async #connectAttempt(ticket, username) {
    this.#setStatus({
      state: 'connecting',
      username,
      userId: null,
      accountName: null,
      avatarUrl: null,
      roomId: null,
      message: `Menghubungkan ke TikTok LIVE @${username}...`,
      lastError: null,
    });

    let mod;
    try {
      mod = await this.connectorLoader();
    } catch {
      if (ticket !== this.generation) return { ok: false, error: 'cancelled' };
      this.shouldReconnect = false;
      const msg = 'Paket opsional "tiktok-live-connector" belum terpasang. Jalankan "npm install tiktok-live-connector" untuk koneksi LIVE sungguhan,.';
      this.#setStatus({
        state: 'error',
        message: msg,
        lastError: 'connector-not-installed',
      });
      return { ok: false, error: msg };
    }

    if (ticket !== this.generation) return { ok: false, error: 'cancelled' };

    const ConnectorCtor = mod.TikTokLiveConnection || mod.WebcastPushConnection || mod.default?.WebcastPushConnection;
    if (!ConnectorCtor) {
      this.shouldReconnect = false;
      const msg = 'Ekspor kelas koneksi tidak ditemukan pada paket tiktok-live-connector.';
      this.#setStatus({ state: 'error', message: msg, lastError: 'invalid-connector' });
      return { ok: false, error: msg };
    }

    const options = { enableExtendedGiftInfo: true, fetchRoomInfoOnConnect: true };
    const eulerKey = this.config.tiktok?.eulerApiKey;
    if (eulerKey) {
      options.signApiKey = eulerKey;
    }

    const conn = new ConnectorCtor(username, options);
    this.connection = conn;

    conn.on?.('chat', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'chat', at: Date.now() });
    });

    conn.on?.('like', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'like', at: Date.now() });
    });

    conn.on?.('gift', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'gift', at: Date.now() });
    });

    conn.on?.('follow', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'follow', at: Date.now() });
    });

    conn.on?.('share', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'share', at: Date.now() });
    });

    conn.on?.('member', (data) => {
      if (ticket !== this.generation) return;
      this.onEvent({ ...data, type: 'join', at: Date.now() });
    });

    conn.on?.('streamEnd', () => {
      if (ticket !== this.generation) return;
      this.shouldReconnect = false;
      this.#setStatus({
        state: 'disconnected',
        userId: null,
        accountName: null,
        avatarUrl: null,
        roomId: null,
        message: `Siaran @${username} telah berakhir.`,
      });
    });

    conn.on?.('disconnected', () => {
      if (ticket !== this.generation) return;
      if (this.shouldReconnect) {
        this.#scheduleReconnect(ticket, username);
      } else {
        this.#setStatus({
          state: 'disconnected',
          roomId: null,
          message: `Terputus dari @${username}.`,
        });
      }
    });

    conn.on?.('error', (err) => {
      if (ticket !== this.generation) return;
      // Avoid overwriting "connected" state on non-fatal transient warnings
      if (this.status.state !== 'connected') {
        this.#setStatus({
          lastError: err?.message || String(err),
        });
      }
    });

    try {
      const state = await conn.connect();
      if (ticket !== this.generation) {
        this.#cleanupConnection(conn);
        return { ok: false, error: 'cancelled' };
      }
      this.reconnectAttempt = 0;
      const roomInfo = state?.roomInfo || conn.roomInfo || {};
      const owner = roomInfo.data?.owner || roomInfo.owner || {};
      const rawUserId = owner.id_str || owner.userId || owner.user_id || owner.id || roomInfo.data?.owner_user_id;
      const userId = typeof rawUserId === 'string' || Number.isSafeInteger(rawUserId) ? String(rawUserId) : null;
      const hostUsername = owner.unique_id || owner.uniqueId || username;
      this.#setStatus({
        state: 'connected',
        username: String(hostUsername).replace(/^@+/, ''),
        userId,
        accountName: owner.nickname || null,
        avatarUrl: sanitizeAvatarUrl(
          owner.avatar_thumb?.url_list?.[0] || owner.avatarThumb?.urlList?.[0]
          || owner.avatarThumb?.url_list?.[0] || owner.avatarLarger?.urlList?.[0]
          || owner.avatarUrl || null
        ),
        roomId: state?.roomId || null,
        message: `Terhubung ke TikTok LIVE @${username}.`,
        lastError: null,
      });
      return { ok: true, status: this.getStatus() };
    } catch (err) {
      if (ticket !== this.generation) {
        this.#cleanupConnection(conn);
        return { ok: false, error: 'cancelled' };
      }
      this.#cleanupConnection(conn);
      if (this.connection === conn) this.connection = null;
      const errMsg = err?.message || 'Gagal terhubung ke siaran TikTok LIVE.';
      this.#setStatus({
        state: 'error',
        lastError: errMsg,
        message: `Gagal terhubung ke @${username}: ${errMsg}`,
      });
      this.#scheduleReconnect(ticket, username);
      return { ok: false, error: errMsg };
    }
  }

  disconnect({ quiet = false } = {}) {
    this.generation += 1;
    this.shouldReconnect = false;
    this.#clearReconnectTimer();
    const conn = this.connection;
    this.connection = null;
    this.#cleanupConnection(conn);
    if (!quiet) {
      this.#setStatus({
        state: 'disconnected',
        userId: null,
        accountName: null,
        avatarUrl: null,
        roomId: null,
        message: 'Koneksi TikTok LIVE diputus.',
      });
    }
  }
}
