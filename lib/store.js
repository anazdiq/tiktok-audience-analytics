import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatDayInTimezone } from './config.js';
import { sanitizeText } from './normalize.js';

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
    this.#prepareStatements();
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT NOT NULL,
        username TEXT,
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

  #prepareStatements() {
    this.stmts = {
      insertSession: this.db.prepare(`
        INSERT INTO sessions (label, username, mode, day, started_at, notes)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      getSession: this.db.prepare(`SELECT * FROM sessions WHERE id = ?`),
      endSession: this.db.prepare(`UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL`),
      deleteSession: this.db.prepare(`DELETE FROM sessions WHERE id = ?`),
      upsertViewer: this.db.prepare(`
        INSERT INTO viewers (user_id, unique_id, latest_name, avatar_url, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          unique_id = CASE WHEN excluded.unique_id IS NOT NULL AND excluded.unique_id != '' THEN excluded.unique_id ELSE viewers.unique_id END,
          latest_name = excluded.latest_name,
          avatar_url = COALESCE(excluded.avatar_url, viewers.avatar_url),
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

    if (filter.day && /^\d{4}-\d{2}-\d{2}$/.test(filter.day)) {
      clauses.push(`${alias}.day = ?`);
      params.push(filter.day);
    }

    return {
      where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  createSession({ label, username = '', mode = 'practice', notes = '', startedAt = Date.now() } = {}) {
    const safeMode = mode === 'live' ? 'live' : 'practice';
    const day = formatDayInTimezone(startedAt, this.timezone);
    const safeLabel = sanitizeText(label, 120) || (safeMode === 'live' ? `Live ${day}` : `Input Manual ${day}`);
    const safeUsername = sanitizeText(username, 64).replace(/^@+/, '') || null;
    const safeNotes = sanitizeText(notes, this.maxNotesLength) || null;

    const result = this.stmts.insertSession.run(safeLabel, safeUsername, safeMode, day, startedAt, safeNotes);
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

  listSessions({ mode = 'all', limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (mode === 'live' || mode === 'practice') {
      clauses.push('s.mode = ?');
      params.push(mode);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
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

  getViewerStats(filter = {}, { search = '', segment = 'all', sort = 'interactions', limit = 500 } = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');

    const rows = this.db.prepare(`
      SELECT
        e.user_id,
        v.unique_id,
        v.latest_name AS name,
        v.avatar_url,
        MIN(e.at) AS first_at,
        MAX(e.at) AS last_at,
        COUNT(DISTINCT e.session_id) AS session_count,
        SUM(CASE WHEN e.event_type = 'chat' THEN 1 ELSE 0 END) AS chat_count,
        SUM(CASE WHEN e.event_type = 'like' THEN 1 ELSE 0 END) AS like_events,
        SUM(CASE WHEN e.event_type = 'like' THEN e.count ELSE 0 END) AS like_total,
        SUM(CASE WHEN e.event_type = 'gift' THEN 1 ELSE 0 END) AS gift_events,
        SUM(CASE WHEN e.event_type = 'gift' THEN e.count ELSE 0 END) AS gift_qty,
        SUM(CASE WHEN e.event_type = 'follow' THEN 1 ELSE 0 END) AS follow_count,
        SUM(CASE WHEN e.event_type = 'share' THEN 1 ELSE 0 END) AS share_count,
        SUM(CASE WHEN e.event_type = 'join' THEN 1 ELSE 0 END) AS join_count,
        COALESCE((
          SELECT SUM(g.total_coins)
          FROM gifts g
          JOIN sessions sg ON sg.id = g.session_id
          WHERE g.user_id = e.user_id
          ${where ? where.replace(/^WHERE /, 'AND ').replaceAll('s.', 'sg.') : ''}
        ), 0) AS coin_total
      FROM events e
      JOIN sessions s ON s.id = e.session_id
      JOIN viewers v ON v.user_id = e.user_id
      ${where}
      GROUP BY e.user_id
    `).all(...params, ...params);

    // Check historical session count across matching mode (for returning viewer calculation)
    const modeClause = (filter.mode === 'live' || filter.mode === 'practice') ? 'WHERE sx.mode = ?' : '';
    const modeParams = (filter.mode === 'live' || filter.mode === 'practice') ? [filter.mode] : [];
    const historyRows = this.db.prepare(`
      SELECT e.user_id, COUNT(DISTINCT e.session_id) AS total_sessions_all
      FROM events e
      JOIN sessions sx ON sx.id = e.session_id
      ${modeClause}
      GROUP BY e.user_id
    `).all(...modeParams);
    const historyMap = new Map(historyRows.map((r) => [r.user_id, Number(r.total_sessions_all)]));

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
        uniqueId: r.unique_id || r.user_id,
        name: r.name,
        avatarUrl: r.avatar_url || null,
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

    viewers.sort((a, b) => {
      if (sort === 'coins') return b.coinTotal - a.coinTotal || b.totalInteractions - a.totalInteractions;
      if (sort === 'likes') return b.likeTotal - a.likeTotal || b.totalInteractions - a.totalInteractions;
      if (sort === 'chats') return b.chatCount - a.chatCount || b.totalInteractions - a.totalInteractions;
      if (sort === 'recent') return b.lastAt - a.lastAt;
      if (sort === 'sessions') return b.totalSessionsAll - a.totalSessionsAll || b.totalInteractions - a.totalInteractions;
      return b.totalInteractions - a.totalInteractions || b.coinTotal - a.coinTotal || b.likeTotal - a.likeTotal;
    });

    const totalMatched = viewers.length;
    const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 5000));
    return {
      total: totalMatched,
      viewers: viewers.slice(0, safeLimit),
    };
  }

  listChats(filter = {}, { search = '', questionsOnly = false, limit = 300 } = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    const extra = [];
    if (questionsOnly) extra.push('c.is_question = 1');
    const safeSearch = sanitizeText(search, 100);
    if (safeSearch) {
      extra.push('(LOWER(c.text) LIKE ? OR LOWER(v.latest_name) LIKE ? OR LOWER(COALESCE(v.unique_id, \'\')) LIKE ?)');
      const pat = `%${safeSearch.toLowerCase()}%`;
      params.push(pat, pat, pat);
    }

    const fullWhere = where
      ? (extra.length ? `${where} AND ${extra.join(' AND ')}` : where)
      : (extra.length ? `WHERE ${extra.join(' AND ')}` : '');

    const safeLimit = Math.max(1, Math.min(Number(limit) || 300, 5000));
    params.push(safeLimit);

    return this.db.prepare(`
      SELECT
        c.id,
        c.session_id AS sessionId,
        c.user_id AS userId,
        v.unique_id AS uniqueId,
        v.latest_name AS name,
        c.name_snapshot AS nameSnapshot,
        c.text,
        c.is_question AS isQuestion,
        c.at
      FROM chats c
      JOIN sessions s ON s.id = c.session_id
      JOIN viewers v ON v.user_id = c.user_id
      ${fullWhere}
      ORDER BY c.at DESC, c.id DESC
      LIMIT ?
    `).all(...params).map((r) => ({ ...r, isQuestion: Boolean(r.isQuestion) }));
  }

  listLikers(filter = {}, { search = '', limit = 500 } = {}) {
    const result = this.getViewerStats(filter, { search, segment: 'liker', sort: 'likes', limit });
    return {
      total: result.total,
      likers: result.viewers,
    };
  }

  listGifters(filter = {}, { search = '', limit = 500 } = {}) {
    const result = this.getViewerStats(filter, { search, segment: 'gifter', sort: 'coins', limit });
    return {
      total: result.total,
      gifters: result.viewers,
    };
  }

  listGiftLogs(filter = {}, { search = '', limit = 500 } = {}) {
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
    params.push(safeLimit);

    return this.db.prepare(`
      SELECT
        g.id,
        g.session_id AS sessionId,
        g.user_id AS userId,
        v.unique_id AS uniqueId,
        v.latest_name AS name,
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
    `).all(...params).map((r) => ({ ...r }));
  }

  getGiftCatalog(filter = {}) {
    const { where, params } = this.#buildSessionFilter(filter, 's');
    return this.db.prepare(`
      SELECT
        g.gift_name AS giftName,
        COUNT(*) AS txCount,
        SUM(g.count) AS totalQty,
        COUNT(DISTINCT g.user_id) AS uniqueSenders,
        SUM(g.total_coins) AS totalCoins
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
      clauses.push('s.mode = ?');
      params.push(filter.mode);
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
