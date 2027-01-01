import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatDayInTimezone } from './config.js';
import { sanitizeText } from './normalize.js';

export function sortReviewRows(rows, key, direction = 'desc', allowed = []) {
  if (!allowed.includes(key)) key = allowed[0];
  const sign = direction === 'asc' ? 1 : -1;
  return rows.sort((a, b) => {
    const x = a[key], y = b[key];
    const cmp = typeof x === 'number' && typeof y === 'number'
      ? x - y : String(x ?? '').localeCompare(String(y ?? ''), 'id', { numeric: true });
    return sign * cmp || Number(b.lastAt || b.at || 0) - Number(a.lastAt || a.at || 0)
      || String(a.userId || a.id || '').localeCompare(String(b.userId || b.id || ''));
  });
}

export class AnalyticsStore {
  constructor(dbPath, { timezone = 'Asia/Jakarta', maxNotesLength = 500 } = {}) {
    this.dbPath = dbPath;
    this.timezone = timezone;
    this.maxNotesLength = maxNotesLength;
    this.closed = false;

    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000;');

    this.#initSchema();
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'user_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN user_id TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'account_name')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN account_name TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(viewers)').all().some(c => c.name === 'viewer_level')) {
      this.db.exec('ALTER TABLE viewers ADD COLUMN viewer_level INTEGER');
    }
    if (!this.db.prepare('PRAGMA table_info(viewers)').all().some(c => c.name === 'gift_level')) {
      this.db.exec('ALTER TABLE viewers ADD COLUMN gift_level INTEGER');
    }
    if (!this.db.prepare('PRAGMA table_info(viewers)').all().some(c => c.name === 'no_id')) {
      this.db.exec('ALTER TABLE viewers ADD COLUMN no_id TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(viewers)').all().some(c => c.name === 'avatar_local_url')) {
      this.db.exec('ALTER TABLE viewers ADD COLUMN avatar_local_url TEXT');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS live_accounts (
        account_key TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        account_name TEXT,
        first_connected_at INTEGER NOT NULL
      );
    `);
    this.#initViewerRollups();
    this.#prepareStatements();
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT NOT NULL,
        username TEXT,
        user_id TEXT,
        account_name TEXT,
        mode TEXT NOT NULL CHECK(mode IN ('live', 'practice')),
        day TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS viewers (
        user_id TEXT PRIMARY KEY,
        unique_id TEXT,
        latest_name TEXT NOT NULL,
        avatar_url TEXT,
        avatar_local_url TEXT,
        viewer_level INTEGER,
        gift_level INTEGER,
        no_id TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES viewers(user_id),
        event_type TEXT NOT NULL,
        name_snapshot TEXT NOT NULL,
        text TEXT,
        count INTEGER NOT NULL DEFAULT 1,
        meta_json TEXT,
        at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES viewers(user_id),
        name_snapshot TEXT NOT NULL,
        text TEXT NOT NULL,
        is_question INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS likes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES viewers(user_id),
        name_snapshot TEXT NOT NULL,
        count INTEGER NOT NULL,
        at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES viewers(user_id),
        name_snapshot TEXT NOT NULL,
        gift_id TEXT,
        gift_name TEXT NOT NULL,
        count INTEGER NOT NULL,
        coins_each INTEGER NOT NULL,
        total_coins INTEGER NOT NULL,
        combo_key TEXT,
        at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        summary_text TEXT NOT NULL,
        stats_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_session_at ON events(session_id, at);
      CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id);
      CREATE INDEX IF NOT EXISTS idx_events_type ON events(session_id, event_type);
      CREATE INDEX IF NOT EXISTS idx_chats_session_at ON chats(session_id, at);
      CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id);
      CREATE INDEX IF NOT EXISTS idx_likes_session_user ON likes(session_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_gifts_session_user ON gifts(session_id, user_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_gifts_combo ON gifts(session_id, combo_key) WHERE combo_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_summaries_session ON summaries(session_id, created_at);
    `);
  }

  #initViewerRollups() {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_viewer_stats'").get();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_viewer_stats (
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES viewers(user_id),
        first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
        chat_count INTEGER NOT NULL DEFAULT 0,
        like_events INTEGER NOT NULL DEFAULT 0, like_total INTEGER NOT NULL DEFAULT 0,
        gift_events INTEGER NOT NULL DEFAULT 0, gift_qty INTEGER NOT NULL DEFAULT 0,
        coin_total INTEGER NOT NULL DEFAULT 0,
        follow_count INTEGER NOT NULL DEFAULT 0, share_count INTEGER NOT NULL DEFAULT 0,
        join_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_viewer_user ON session_viewer_stats(user_id);
    `);
    if (!exists) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        INSERT INTO session_viewer_stats
          (session_id,user_id,first_at,last_at,chat_count,like_events,like_total,
           gift_events,gift_qty,coin_total,follow_count,share_count,join_count)
        SELECT e.session_id,e.user_id,MIN(e.at),MAX(e.at),
          SUM(e.event_type='chat'), SUM(e.event_type='like'),
          SUM(CASE WHEN e.event_type='like' THEN e.count ELSE 0 END),
          SUM(e.event_type='gift'),
          SUM(CASE WHEN e.event_type='gift' THEN e.count ELSE 0 END),
          COALESCE((SELECT SUM(g.total_coins) FROM gifts g
            WHERE g.session_id=e.session_id AND g.user_id=e.user_id),0),
          SUM(e.event_type='follow'),SUM(e.event_type='share'),SUM(e.event_type='join')
        FROM events e GROUP BY e.session_id,e.user_id;
        COMMIT;
      `);
    }
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS update_session_viewer_stats AFTER INSERT ON events
      BEGIN
        INSERT INTO session_viewer_stats
          (session_id,user_id,first_at,last_at,chat_count,like_events,like_total,
           gift_events,gift_qty,coin_total,follow_count,share_count,join_count)
        VALUES (NEW.session_id,NEW.user_id,NEW.at,NEW.at,
          NEW.event_type='chat',NEW.event_type='like',
          CASE WHEN NEW.event_type='like' THEN NEW.count ELSE 0 END,
          NEW.event_type='gift',CASE WHEN NEW.event_type='gift' THEN NEW.count ELSE 0 END,
          CASE WHEN NEW.event_type='gift' THEN COALESCE(CAST(json_extract(NEW.meta_json,'$.totalCoins') AS INTEGER),0) ELSE 0 END,
          NEW.event_type='follow',NEW.event_type='share',NEW.event_type='join')
        ON CONFLICT(session_id,user_id) DO UPDATE SET
          first_at=MIN(first_at,excluded.first_at),last_at=MAX(last_at,excluded.last_at),
          chat_count=chat_count+excluded.chat_count,
          like_events=like_events+excluded.like_events,like_total=like_total+excluded.like_total,
          gift_events=gift_events+excluded.gift_events,gift_qty=gift_qty+excluded.gift_qty,
          coin_total=coin_total+excluded.coin_total,
          follow_count=follow_count+excluded.follow_count,share_count=share_count+excluded.share_count,
          join_count=join_count+excluded.join_count;
      END;
    `);
  }

  #prepareStatements() {
    this.stmts = {
      insertSession: this.db.prepare(`
        INSERT INTO sessions (label, username, mode, day, started_at, notes, user_id, account_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getSession: this.db.prepare(`SELECT * FROM sessions WHERE id = ?`),
      endSession: this.db.prepare(`UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL`),
      deleteSession: this.db.prepare(`DELETE FROM sessions WHERE id = ?`),
      upsertViewer: this.db.prepare(`
        INSERT INTO viewers (user_id, unique_id, latest_name, avatar_url, viewer_level, gift_level, no_id, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          unique_id = CASE WHEN excluded.unique_id IS NOT NULL AND excluded.unique_id != '' THEN excluded.unique_id ELSE viewers.unique_id END,
          latest_name = excluded.latest_name,
          avatar_url = COALESCE(excluded.avatar_url, viewers.avatar_url),
          avatar_local_url = CASE
            WHEN excluded.avatar_url IS NOT NULL AND excluded.avatar_url != viewers.avatar_url THEN NULL
            ELSE viewers.avatar_local_url
          END,
          viewer_level = COALESCE(excluded.viewer_level, viewers.viewer_level),
          gift_level = COALESCE(excluded.gift_level, viewers.gift_level),
          no_id = COALESCE(excluded.no_id, viewers.no_id),
          first_seen_at = MIN(viewers.first_seen_at, excluded.first_seen_at),
          last_seen_at = MAX(viewers.last_seen_at, excluded.last_seen_at)
      `),
      insertEvent: this.db.prepare(`
        INSERT INTO events (session_id, user_id, event_type, name_snapshot, text, count, meta_json, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertChat: this.db.prepare(`
        INSERT INTO chats (session_id, user_id, name_snapshot, text, is_question, at)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      insertLike: this.db.prepare(`
        INSERT INTO likes (session_id, user_id, name_snapshot, count, at)
        VALUES (?, ?, ?, ?, ?)
      `),
      insertGift: this.db.prepare(`
        INSERT INTO gifts (session_id, user_id, name_snapshot, gift_id, gift_name, count, coins_each, total_coins, combo_key, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      checkCombo: this.db.prepare(`
        SELECT 1 AS found FROM gifts WHERE session_id = ? AND combo_key = ? LIMIT 1
      `),
      insertSummary: this.db.prepare(`
        INSERT INTO summaries (session_id, scope, provider, model, summary_text, stats_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
    };
  }

  getAvatarPoints(defaults = { giftCoin: 100, share: 30, comment: 10, like: 1 }) {
    const row = this.db.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'avatar_points'").get();
    let stored = {};
    try { stored = row ? JSON.parse(row.value_json) : {}; } catch { stored = {}; }
    return Object.fromEntries(Object.keys(defaults).map((key) => {
      const value = Number(stored[key] ?? defaults[key]);
      return [key, Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : defaults[key]];
    }));
  }

  setAvatarPoints(points) {
    const keys = ['giftCoin', 'share', 'comment', 'like'];
    const values = {};
    for (const key of keys) {
      const value = Number(points?.[key]);
      if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
        throw new Error(`Nilai poin ${key} harus bilangan bulat 0–1.000.000.`);
      }
      values[key] = value;
    }
    this.db.prepare(`
      INSERT INTO app_settings (setting_key, value_json, updated_at)
      VALUES ('avatar_points', ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(values), Date.now());
    return values;
  }

  getAvatarGiftSpotlightSeconds(fallback = 5) {
    const row = this.db.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'avatar_gift_spotlight_seconds'").get();
    const seconds = Number(row?.value_json);
    return Number.isInteger(seconds) && seconds >= 1 && seconds <= 300 ? seconds : fallback;
  }

  setAvatarGiftSpotlightSeconds(value) {
    const seconds = Number(value);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
      throw new Error('Durasi sorotan gift harus bilangan bulat 1–300 detik.');
    }
    this.db.prepare(`
      INSERT INTO app_settings (setting_key, value_json, updated_at)
      VALUES ('avatar_gift_spotlight_seconds', ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(String(seconds), Date.now());
    return seconds;
  }

  getHiddenAvatarUsernames() {
    const row = this.db.prepare("SELECT value_json FROM app_settings WHERE setting_key = 'hidden_avatar_usernames'").get();
    try {
      const values = JSON.parse(row?.value_json || '[]');
      return Array.isArray(values) ? [...new Set(values.map((value) => sanitizeText(value, 64).replace(/^@+/, '').toLowerCase()).filter(Boolean))].slice(0, 500) : [];
    } catch {
      return [];
    }
  }

  setHiddenAvatarUsernames(usernames) {
    if (!Array.isArray(usernames)) throw new Error('Daftar username harus berupa array.');
    const values = [...new Set(usernames.map((value) => sanitizeText(value, 64).replace(/^@+/, '').toLowerCase()).filter(Boolean))].slice(0, 500);
    this.db.prepare(`
      INSERT INTO app_settings (setting_key, value_json, updated_at)
      VALUES ('hidden_avatar_usernames', ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(values), Date.now());
    return values;
  }

  #buildSessionFilter(filter = {}, alias = 's') {
    const clauses = [];
    const params = [];
    if (filter.sessionId === 'none') clauses.push('1 = 0');

    if (filter.sessionId !== undefined && filter.sessionId !== null && filter.sessionId !== '' && filter.sessionId !== 'all') {
      const id = Number.parseInt(filter.sessionId, 10);
      if (Number.isInteger(id) && id > 0) {
        clauses.push(`${alias}.id = ?`);
        params.push(id);
      }
    }

    if (filter.mode === 'live' || filter.mode === 'practice') {
      clauses.push(`${alias}.mode = ?`);
      params.push(filter.mode);
    }

    if (filter.account && filter.account !== 'all') {
      clauses.push(`(CASE WHEN ${alias}.user_id IS NOT NULL THEN 'id:' || ${alias}.user_id
        ELSE 'name:' || lower(COALESCE(${alias}.username, '')) END) = ?`);
      params.push(filter.account);
    }

    if (filter.day && /^\d{4}-\d{2}-\d{2}$/.test(filter.day)) {
      clauses.push(`${alias}.day = ?`);
      params.push(filter.day);
    }

    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  createSession({ label, username = '', userId = null, accountName = null, mode = 'practice', notes = '', startedAt = Date.now() } = {}) {
    const safeMode = mode === 'live' ? 'live' : 'practice';
    const day = formatDayInTimezone(startedAt, this.timezone);
    const safeLabel = sanitizeText(label, 120) || (safeMode === 'live' ? `Live ${day}` : `Input Manual ${day}`);
    const safeUsername = sanitizeText(username, 64).replace(/^@+/, '') || null;
    const safeNotes = sanitizeText(notes, this.maxNotesLength) || null;

    const result = this.stmts.insertSession.run(safeLabel, safeUsername, safeMode, day, startedAt, safeNotes, userId ? String(userId) : null, sanitizeText(accountName, 100) || null);
    return this.getSession(Number(result.lastInsertRowid));
  }

  getSession(id) {
    const row = this.stmts.getSession.get(id);
    return row ? { ...row } : null;
  }

  endSession(id, endedAt = Date.now()) {
    this.stmts.endSession.run(endedAt, id);
    return this.getSession(id);
  }

  deleteEmptySessions() {
    return Number(this.db.prepare(`
      DELETE FROM sessions
      WHERE NOT EXISTS (
        SELECT 1 FROM events e WHERE e.session_id = sessions.id AND e.event_type != 'join'
      )
    `).run().changes);
  }

  deleteSessionIfEmpty(id) {
    return Number(this.db.prepare(`
      DELETE FROM sessions WHERE id = ? AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.session_id = sessions.id AND e.event_type != 'join'
      )
    `).run(id).changes);
  }

  deleteSession(id) {
    const info = this.stmts.deleteSession.run(id);
    return info.changes > 0;
  }

  registerLiveAccount({ username, userId = null, accountName = null }, at = Date.now()) {
    const nameKey = 'name:' + String(username).toLowerCase();
    const known = this.db.prepare(
      'SELECT account_key FROM live_accounts WHERE lower(username) = lower(?) ORDER BY first_connected_at LIMIT 1'
    ).get(username);
    const key = userId ? 'id:' + userId : (known?.account_key || nameKey);
    const old = userId ? this.db.prepare('SELECT first_connected_at FROM live_accounts WHERE account_key = ?').get(nameKey) : null;
    const firstAt = Math.min(at, Number(old?.first_connected_at ?? at));
    this.db.prepare(`
      INSERT INTO live_accounts(account_key, username, account_name, first_connected_at) VALUES (?,?,?,?)
      ON CONFLICT(account_key) DO UPDATE SET username=excluded.username,
        account_name=COALESCE(excluded.account_name,live_accounts.account_name),
        first_connected_at=MIN(live_accounts.first_connected_at,excluded.first_connected_at)
    `).run(key, username, accountName, firstAt);
    if (userId && old) this.db.prepare('DELETE FROM live_accounts WHERE account_key = ?').run(nameKey);
    return Number(this.db.prepare('SELECT first_connected_at FROM live_accounts WHERE account_key = ?').get(key).first_connected_at);
  }

  listAccounts() {
    return this.db.prepare(`
      SELECT account_key AS key, username, account_name AS accountName FROM (
        SELECT CASE WHEN user_id IS NOT NULL THEN 'id:' || user_id
          ELSE 'name:' || lower(COALESCE(username, '')) END AS account_key,
          username, account_name, ROW_NUMBER() OVER (
            PARTITION BY CASE WHEN user_id IS NOT NULL THEN 'id:' || user_id
              ELSE 'name:' || lower(COALESCE(username, '')) END
            ORDER BY started_at DESC, id DESC
          ) AS rn
        FROM sessions WHERE mode = 'live' AND username IS NOT NULL
      ) WHERE rn = 1 ORDER BY username COLLATE NOCASE
    `).all().map(r => ({ ...r }));
  }

  listSessions({ mode = 'all', account = 'all', limit = 100 } = {}) {
    const { where, params } = this.#buildSessionFilter({ mode, account });
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
    params.push(safeLimit);

    const rows = this.db.prepare(`
      SELECT
        s.*,
        (SELECT COUNT(*) FROM chats c WHERE c.session_id = s.id) AS chat_count,
        (SELECT COALESCE(SUM(l.count), 0) FROM likes l WHERE l.session_id = s.id) AS like_total,
        (SELECT COUNT(*) FROM gifts g WHERE g.session_id = s.id) AS gift_count,
        (SELECT COALESCE(SUM(g.total_coins), 0) FROM gifts g WHERE g.session_id = s.id) AS coin_total,
        (SELECT COUNT(DISTINCT e.user_id) FROM events e WHERE e.session_id = s.id AND e.event_type != 'join') AS interacting_viewers
      FROM sessions s
      ${where}
      ORDER BY s.started_at DESC, s.id DESC
      LIMIT ?
    `).all(...params);

    return rows.map((r) => ({ ...r }));
  }

  recordEvent(sessionId, event) {
    const session = this.getSession(sessionId);
    if (!session) {
      return { saved: false, reason: 'session-not-found' };
    }

    if (event.type === 'gift' && event.comboKey) {
      const existing = this.stmts.checkCombo.get(sessionId, event.comboKey);
      if (existing) {
        return { saved: false, reason: 'duplicate-combo' };
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.stmts.upsertViewer.run(
        event.userId,
        event.uniqueId || null,
        event.name,
        event.avatarUrl || null,
        event.viewerLevel,
        event.giftLevel,
        event.noId,
        event.at,
        event.at,
      );

      let metaJson = null;
      let eventText = null;
      let eventCount = event.count || 1;
      let detailId = null;

      if (event.type === 'chat') {
        eventText = event.text;
        metaJson = JSON.stringify({ isQuestion: Boolean(event.isQuestion) });
        const info = this.stmts.insertChat.run(
          sessionId,
          event.userId,
          event.name,
          event.text,
          event.isQuestion ? 1 : 0,
          event.at,
        );
        detailId = Number(info.lastInsertRowid);
      } else if (event.type === 'like') {
        eventCount = event.count;
        const info = this.stmts.insertLike.run(
          sessionId,
          event.userId,
          event.name,
          event.count,
          event.at,
        );
        detailId = Number(info.lastInsertRowid);
      } else if (event.type === 'gift') {
        eventText = event.giftName;
        eventCount = event.count;
        metaJson = JSON.stringify({
          giftId: event.giftId,
          giftName: event.giftName,
          coinsEach: event.coinsEach,
          totalCoins: event.totalCoins,
          comboKey: event.comboKey,
        });
        const info = this.stmts.insertGift.run(
          sessionId,
          event.userId,
          event.name,
          event.giftId,
          event.giftName,
          event.count,
          event.coinsEach,
          event.totalCoins,
          event.comboKey,
          event.at,
        );
        detailId = Number(info.lastInsertRowid);
      }

      const evInfo = this.stmts.insertEvent.run(
        sessionId,
        event.userId,
        event.type,
        event.name,
        eventText,
        eventCount,
        metaJson,
        event.at,
      );

      this.db.exec('COMMIT;');
      return {
        saved: true,
        eventId: Number(evInfo.lastInsertRowid),
        detailId,
        sessionId,
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      if (String(err?.message || '').includes('UNIQUE constraint failed') && event.type === 'gift') {
        return { saved: false, reason: 'duplicate-combo' };
      }
      throw err;
    }
  }

  listRemoteAvatars(limit = 10_000) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10_000, 50_000));
    return this.db.prepare(`
      SELECT user_id AS userId, avatar_url AS avatarUrl
      FROM viewers
      WHERE avatar_url LIKE 'https://%' AND avatar_url NOT LIKE '/api/avatars/%'
      ORDER BY last_seen_at DESC LIMIT ?
    `).all(safeLimit);
  }

  setCachedAvatar(userId, sourceUrl, localUrl) {
    this.db.prepare('UPDATE viewers SET avatar_local_url = ? WHERE user_id = ? AND avatar_url = ?')
      .run(localUrl, String(userId), sourceUrl);
  }

  getViewerStats(filter = {}, { search = '', segment = 'all', sort = 'interactions', direction = 'desc', limit = 500 } = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');

    const rows = this.db.prepare(`
      SELECT r.user_id, v.unique_id, v.latest_name AS name,
        COALESCE(v.avatar_local_url, v.avatar_url) AS avatar_url, v.viewer_level, v.gift_level, v.no_id,
        MIN(r.first_at) AS first_at, MAX(r.last_at) AS last_at,
        COUNT(*) AS session_count,
        SUM(r.chat_count) AS chat_count, SUM(r.like_events) AS like_events,
        SUM(r.like_total) AS like_total, SUM(r.gift_events) AS gift_events,
        SUM(r.gift_qty) AS gift_qty, SUM(r.coin_total) AS coin_total,
        SUM(r.follow_count) AS follow_count, SUM(r.share_count) AS share_count,
        SUM(r.join_count) AS join_count
      FROM session_viewer_stats r JOIN sessions s ON s.id=r.session_id
      JOIN viewers v ON v.user_id=r.user_id
      ${where} GROUP BY r.user_id
    `).all(...params);

    const historyFilter = this.#buildSessionFilter({ mode: filter.mode, account: filter.account }, 'sx');
    const historyRows = filter.realtime ? [] : this.db.prepare(`
      SELECT r.user_id, COUNT(*) AS total_sessions_all
      FROM session_viewer_stats r JOIN sessions sx ON sx.id=r.session_id
      ${historyFilter.where} GROUP BY r.user_id
    `).all(...historyFilter.params);
    const historyMap = new Map(historyRows.map(r => [r.user_id, Number(r.total_sessions_all)]));

    const searchLower = sanitizeText(search, 80).toLowerCase();

    let viewers = rows.map((r) => {
      const chatCount = Number(r.chat_count || 0);
      const likeEvents = Number(r.like_events || 0);
      const likeTotal = Number(r.like_total || 0);
      const giftEvents = Number(r.gift_events || 0);
      const giftQty = Number(r.gift_qty || 0);
      const coinTotal = Number(r.coin_total || 0);
      const followCount = Number(r.follow_count || 0);
      const shareCount = Number(r.share_count || 0);
      const joinCount = Number(r.join_count || 0);
      const totalInteractions = chatCount + likeEvents + giftEvents + followCount + shareCount;
      const totalSessionsAll = filter.realtime ? Number(r.session_count || 1) : (historyMap.get(r.user_id) || Number(r.session_count || 1));

      const hasChat = chatCount > 0;
      const hasLike = likeEvents > 0;
      const hasGift = giftEvents > 0;

      let viewerSegment = 'passive';
      if (hasChat && hasLike && hasGift) viewerSegment = 'superfan';
      else if (hasGift && hasChat) viewerSegment = 'gifter_chat';
      else if (hasGift && hasLike) viewerSegment = 'gifter_like';
      else if (hasGift) viewerSegment = 'gifter_only';
      else if (hasChat && hasLike) viewerSegment = 'chat_like';
      else if (hasChat) viewerSegment = 'chat_only';
      else if (hasLike) viewerSegment = 'like_only';
      else if (followCount > 0 || shareCount > 0) viewerSegment = 'social_only';

      return {
        userId: r.user_id,
        noId: r.no_id || null,
        uniqueId: r.unique_id || r.user_id,
        name: r.name,
        avatarUrl: r.avatar_url || null,
        viewerLevel: r.viewer_level === null ? null : Number(r.viewer_level),
        giftLevel: r.gift_level === null ? null : Number(r.gift_level),
        firstAt: Number(r.first_at),
        lastAt: Number(r.last_at),
        sessionCount: Number(r.session_count || 1),
        totalSessionsAll,
        isReturning: totalSessionsAll >= 2,
        chatCount,
        likeEvents,
        likeTotal,
        giftEvents,
        giftQty,
        coinTotal,
        followCount,
        shareCount,
        joinCount,
        totalInteractions,
        segment: viewerSegment,
      };
    });

    if (searchLower) {
      viewers = viewers.filter((v) =>
        v.name.toLowerCase().includes(searchLower) ||
        v.uniqueId.toLowerCase().includes(searchLower) ||
        v.userId.toLowerCase().includes(searchLower),
      );
    }

    if (segment && segment !== 'all') {
      viewers = viewers.filter((v) => {
        if (segment === 'interacting') return v.totalInteractions > 0;
        if (segment === 'gifter') return v.giftEvents > 0;
        if (segment === 'chatter') return v.chatCount > 0;
        if (segment === 'liker') return v.likeEvents > 0;
        if (segment === 'returning') return v.isReturning;
        return v.segment === segment;
      });
    }

    const aliases = { interactions: 'totalInteractions', coins: 'coinTotal', likes: 'likeTotal',
      chats: 'chatCount', sessions: 'totalSessionsAll', recent: 'lastAt' };
    sortReviewRows(viewers, aliases[sort] || sort, direction, [
      'totalInteractions', 'name', 'uniqueId', 'noId', 'segment', 'isReturning', 'totalSessionsAll',
      'chatCount', 'likeTotal', 'likeEvents', 'giftQty', 'giftEvents', 'coinTotal', 'lastAt'
    ]);

    const totalMatched = viewers.length;
    const safeLimit = limit === null ? totalMatched : Math.max(1, Math.min(Number(limit) || 500, 5000));
    return {
      total: totalMatched,
      viewers: viewers.slice(0, safeLimit),
    };
  }

  #chatFilter(filter, { search = '', questionsOnly = false } = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    const extra = [];
    if (questionsOnly) extra.push('c.is_question = 1');
    const safeSearch = sanitizeText(search, 100);
    if (safeSearch) {
      extra.push("(LOWER(c.text) LIKE ? OR LOWER(v.latest_name) LIKE ? OR LOWER(COALESCE(v.unique_id, '')) LIKE ?)");
      const pat = `%${safeSearch.toLowerCase()}%`;
      params.push(pat, pat, pat);
    }
    const fullWhere = where
      ? (extra.length ? `${where} AND ${extra.join(' AND ')}` : where)
      : (extra.length ? `WHERE ${extra.join(' AND ')}` : '');
    return { where: fullWhere, params };
  }

  #chatRows(where) {
    return `SELECT c.id, c.session_id AS sessionId, c.user_id AS userId,
      v.unique_id AS uniqueId, v.latest_name AS name,
      COALESCE(v.avatar_local_url, v.avatar_url) AS avatarUrl, c.name_snapshot AS nameSnapshot,
      c.text, c.is_question AS isQuestion, c.at
      FROM chats c JOIN sessions s ON s.id = c.session_id
      JOIN viewers v ON v.user_id = c.user_id
      ${where} ORDER BY c.at DESC, c.id DESC`;
  }

  *iterateChats(filter = {}) {
    const { where, params } = this.#chatFilter(filter);
    for (const row of this.db.prepare(this.#chatRows(where)).iterate(...params)) {
      yield { ...row, isQuestion: Boolean(row.isQuestion) };
    }
  }

  listChats(filter = {}, { search = '', questionsOnly = false, limit = 300, offset = 0, sort = '', direction = 'desc' } = {}) {
    const { where, params } = this.#chatFilter(filter, { search, questionsOnly });
    const safeLimit = Math.max(1, Math.min(Number(limit) || 300, 5000));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const columns = { frequency: 'frequency', at: 'c.at', name: 'v.latest_name',
      uniqueId: 'v.unique_id', text: 'c.text', isQuestion: 'c.is_question' };
    let sql = this.#chatRows(where);
    if (columns[sort]) {
      sql = sql.replace('SELECT c.id,', 'SELECT COUNT(*) OVER (PARTITION BY c.user_id) AS frequency, c.id,');
      sql = sql.replace('ORDER BY c.at DESC, c.id DESC',
        `ORDER BY ${columns[sort]} ${direction === 'asc' ? 'ASC' : 'DESC'}, c.at DESC, c.id DESC`);
    }
    return this.db.prepare(sql + ' LIMIT ? OFFSET ?').all(...params, safeLimit, safeOffset)
      .map(row => ({ ...row, isQuestion: Boolean(row.isQuestion) }));
  }

  countChats(filter = {}, options = {}) {
    const { where, params } = this.#chatFilter(filter, options);
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM chats c
      JOIN sessions s ON s.id = c.session_id JOIN viewers v ON v.user_id = c.user_id
      ${where}`).get(...params).n);
  }

  listLikers(filter = {}, { search = '', limit = 500, sort = 'likeEvents', direction = 'desc' } = {}) {
    const result = this.getViewerStats(filter, { search, segment: 'liker', sort, direction, limit });
    return {
      total: result.total,
      likers: result.viewers,
    };
  }

  listGifters(filter = {}, { search = '', limit = 500, sort = 'giftEvents', direction = 'desc' } = {}) {
    const result = this.getViewerStats(filter, { search, segment: 'gifter', sort, direction, limit });
    return {
      total: result.total,
      gifters: result.viewers,
    };
  }

  getSessionPulse(sessionId) {
    if (!Number.isSafeInteger(Number(sessionId)) || Number(sessionId) < 1) return null;
    return this.db.prepare(`
      SELECT COUNT(*) AS viewers,
        COALESCE(SUM(chat_count), 0) AS chats,
        COALESCE(SUM(like_total), 0) AS likes,
        COALESCE(SUM(gift_qty), 0) AS gifts,
        COALESCE(SUM(coin_total), 0) AS coins
      FROM session_viewer_stats WHERE session_id = ?
    `).get(Number(sessionId));
  }

  listGiftLogs(filter = {}, { search = '', limit = 500, sort = '', direction = 'desc', page = null } = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    const safeSearch = sanitizeText(search, 100);
    const extra = [];
    if (safeSearch) {
      extra.push('(LOWER(g.gift_name) LIKE ? OR LOWER(v.latest_name) LIKE ? OR LOWER(COALESCE(v.unique_id, \'\')) LIKE ?)');
      const pat = `%${safeSearch.toLowerCase()}%`;
      params.push(pat, pat, pat);
    }
    const fullWhere = where
      ? (extra.length ? `${where} AND ${extra.join(' AND ')}` : where)
      : (extra.length ? `WHERE ${extra.join(' AND ')}` : '');

    const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 5000));
    let pagination = null;
    if (page !== null) {
      const total = Number(this.db.prepare(`SELECT COUNT(*) AS total FROM gifts g
        JOIN sessions s ON s.id = g.session_id JOIN viewers v ON v.user_id = g.user_id
        ${fullWhere}`).get(...params).total);
      const pages = Math.max(1, Math.ceil(total / safeLimit));
      const current = Math.min(pages, Math.max(1, Math.trunc(Number(page)) || 1));
      pagination = { total, page: current, pages, limit: safeLimit };
    }
    params.push(safeLimit);
    if (pagination) params.push((pagination.page - 1) * safeLimit);

    let sql = `
      SELECT
        g.id,
        g.session_id AS sessionId,
        g.user_id AS userId,
        v.unique_id AS uniqueId,
        v.latest_name AS name,
        COALESCE(v.avatar_local_url, v.avatar_url) AS avatarUrl,
        g.gift_id AS giftId,
        g.gift_name AS giftName,
        g.count,
        g.coins_each AS coinsEach,
        g.total_coins AS totalCoins,
        g.at
      FROM gifts g
      JOIN sessions s ON s.id = g.session_id
      JOIN viewers v ON v.user_id = g.user_id
      ${fullWhere}
      ORDER BY g.at DESC, g.id DESC
      LIMIT ?
      ${pagination ? 'OFFSET ?' : ''}
    `;
    const columns = { frequency: 'frequency', at: 'g.at', name: 'v.latest_name',
      uniqueId: 'v.unique_id', giftName: 'g.gift_name', count: 'g.count',
      coinsEach: 'g.coins_each', totalCoins: 'g.total_coins' };
    if (columns[sort]) {
      sql = sql.replace('SELECT\n', 'SELECT\n        COUNT(*) OVER (PARTITION BY g.user_id) AS frequency,\n');
      sql = sql.replace('ORDER BY g.at DESC, g.id DESC', `ORDER BY ${columns[sort]} ${direction === 'asc' ? 'ASC' : 'DESC'}, g.at DESC, g.id DESC`);
    }
    const rows = this.db.prepare(sql).all(...params).map(r => ({ ...r }));
    return pagination ? { rows, ...pagination } : rows;
  }

  getRecentAvatarGifts(filter = {}, since = Date.now() - 5_000) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    const recentWhere = where ? `${where} AND` : 'WHERE';
    return this.db.prepare(`
      SELECT g.id AS giftId, g.user_id AS userId, v.unique_id AS uniqueId,
        v.latest_name AS name, COALESCE(v.avatar_local_url, v.avatar_url) AS avatarUrl,
        v.avatar_url AS avatarRemoteUrl,
        g.gift_name AS giftName, g.total_coins AS totalCoins, g.at
      FROM gifts g
      JOIN sessions s ON s.id = g.session_id
      JOIN viewers v ON v.user_id = g.user_id
      ${recentWhere} g.total_coins >= 10 AND g.at >= ?
      ORDER BY g.at DESC, g.id DESC
      LIMIT 50
    `).all(...params, since).map((row) => ({
      ...row,
      totalCoins: Number(row.totalCoins || 0),
      at: Number(row.at),
    }));
  }

  getGiftCatalog(filter = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    return this.db.prepare(`
      SELECT
        g.gift_name AS giftName,
        COUNT(*) AS txCount,
        SUM(g.count) AS totalQty,
        COUNT(DISTINCT g.user_id) AS uniqueSenders,
        SUM(g.total_coins) AS totalCoins,
        MAX(g.coins_each) AS maxCoinsEach
      FROM gifts g
      JOIN sessions s ON s.id = g.session_id
      ${where}
      GROUP BY g.gift_name
      ORDER BY totalCoins DESC, totalQty DESC
    `).all(...params).map((r) => ({
      giftName: r.giftName,
      txCount: Number(r.txCount),
      totalQty: Number(r.totalQty),
      uniqueSenders: Number(r.uniqueSenders),
      totalCoins: Number(r.totalCoins),
      maxCoinsEach: Number(r.maxCoinsEach || 0),
    }));
  }

  listTimelineEvents(filter = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    return this.db.prepare(`
      SELECT
        e.user_id AS userId,
        e.event_type AS type,
        e.count,
        e.meta_json AS metaJson,
        e.at
      FROM events e
      JOIN sessions s ON s.id = e.session_id
      ${where}
      ORDER BY e.at ASC, e.id ASC
    `).all(...params).map((r) => {
      let coins = 0;
      if (r.type === 'gift' && r.metaJson) {
        try {
          coins = Number(JSON.parse(r.metaJson).totalCoins || 0);
        } catch {
          coins = 0;
        }
      }
      return {
        userId: r.userId,
        type: r.type,
        count: Number(r.count || 1),
        coins,
        at: Number(r.at),
      };
    });
  }

  saveSummary({ sessionId = null, scope = 'session', provider = 'local', model = null, summaryText, stats = null, createdAt = Date.now() }) {
    const info = this.stmts.insertSummary.run(
      sessionId || null,
      sanitizeText(scope, 40) || 'session',
      sanitizeText(provider, 40) || 'local',
      model ? sanitizeText(model, 80) : null,
      String(summaryText || '').trim(),
      stats ? JSON.stringify(stats) : null,
      createdAt,
    );
    return this.db.prepare('SELECT * FROM summaries WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  listSummaries(filter = {}, limit = 20) {
    const clauses = [];
    const params = [];
    if (filter.sessionId === 'none') clauses.push('1 = 0');
    if (filter.mode === 'live' || filter.mode === 'practice') {
      if (filter.account && filter.account !== 'all' && filter.mode === 'live') {
        clauses.push("(s.mode = ? OR sm.scope = ?)");
        params.push(filter.mode, `account:${filter.account}`);
      } else {
        clauses.push('(s.mode = ? OR sm.scope = ?)');
        params.push(filter.mode, `mode:${filter.mode}`);
      }
    }
    if (filter.account && filter.account !== 'all') {
      clauses.push("((CASE WHEN s.user_id IS NOT NULL THEN 'id:' || s.user_id ELSE 'name:' || lower(COALESCE(s.username, '')) END) = ? OR sm.scope = ?)");
      params.push(filter.account, `account:${filter.account}`);
    }
    if (filter.sessionId !== undefined && filter.sessionId !== null && filter.sessionId !== '' && filter.sessionId !== 'all') {
      const id = Number.parseInt(filter.sessionId, 10);
      if (Number.isInteger(id) && id > 0) {
        clauses.push('sm.session_id = ?');
        params.push(id);
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.max(1, Math.min(Number(limit) || 20, 100)));

    return this.db.prepare(`
      SELECT
        sm.id,
        sm.session_id AS sessionId,
        s.label AS sessionLabel,
        sm.scope,
        sm.provider,
        sm.model,
        sm.summary_text AS summaryText,
        sm.stats_json AS statsJson,
        sm.created_at AS createdAt
      FROM summaries sm
      LEFT JOIN sessions s ON s.id = sm.session_id
      ${where}
      ORDER BY sm.created_at DESC, sm.id DESC
      LIMIT ?
    `).all(...params).map((r) => {
      let stats = null;
      if (r.statsJson) {
        try {
          stats = JSON.parse(r.statsJson);
        } catch {
          stats = null;
        }
      }
      return {
        id: r.id,
        sessionId: r.sessionId,
        sessionLabel: r.sessionLabel || 'Semua Sesi',
        scope: r.scope,
        provider: r.provider,
        model: r.model,
        summaryText: r.summaryText,
        stats,
        createdAt: r.createdAt,
      };
    });
  }

  backupTo(targetDir) {
    if (this.dbPath === ':memory:') {
      throw new Error('Tidak dapat mencadangkan database in-memory.');
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `analytics-backup-${stamp}.db`;
    const fullPath = path.join(targetDir, fileName);
    const escaped = fullPath.replaceAll("'", "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
    const stat = fs.statSync(fullPath);
    return { fileName, fullPath, bytes: stat.size, createdAt: Date.now() };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
