import { normalizeEvent } from './normalize.js';

const SEGMENT_META = [
  { key: 'superfan', label: 'Super Fan (Chat + Like + Gift)' },
  { key: 'gifter_chat', label: 'Gifter + Chat' },
  { key: 'gifter_like', label: 'Gifter + Like' },
  { key: 'gifter_only', label: 'Gifter Saja' },
  { key: 'chat_like', label: 'Chat + Like' },
  { key: 'chat_only', label: 'Chat Saja' },
  { key: 'like_only', label: 'Like Saja' },
  { key: 'social_only', label: 'Follow / Share Saja' },
  { key: 'passive', label: 'Pengamat (Join Saja)' },
];

export function extractTopKeywords(chats, stopwords = [], topN = 15) {
  const stopSet = new Set(stopwords.map((w) => String(w).toLowerCase()));
  const counts = new Map();

  for (const chat of chats) {
    const cleaned = String(chat.text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ');
    const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 3 && !stopSet.has(t) && !/^\d+$/.test(t));
    for (const token of tokens) {
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  }

  return [...counts.entries()]
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, topN);
}

export function classifySentiment(text, lexicon = {}) {
  const lower = String(text || '').toLowerCase();
  const posWords = lexicon.positive || [];
  const negWords = lexicon.negative || [];

  let pos = 0;
  let neg = 0;
  for (const w of posWords) {
    if (w && lower.includes(String(w).toLowerCase())) pos += 1;
  }
  for (const w of negWords) {
    if (w && lower.includes(String(w).toLowerCase())) neg += 1;
  }

  if (pos > neg) return 'positive';
  if (neg > pos) return 'negative';
  return 'neutral';
}

export function computeParetoShare(values, topRatio = 0.1) {
  const nonZero = values.filter((v) => v > 0).sort((a, b) => b - a);
  if (nonZero.length === 0) return { topCount: 0, totalContributors: 0, sharePct: 0 };
  const total = nonZero.reduce((sum, v) => sum + v, 0);
  const topCount = Math.max(1, Math.ceil(nonZero.length * topRatio));
  const topSum = nonZero.slice(0, topCount).reduce((sum, v) => sum + v, 0);
  return {
    topCount,
    totalContributors: nonZero.length,
    sharePct: total > 0 ? Math.round((topSum / total) * 1000) / 10 : 0,
  };
}

function chooseBucketMs(spanMs) {
  const minute = 60_000;
  if (spanMs <= 30 * minute) return minute;
  if (spanMs <= 2 * 60 * minute) return 5 * minute;
  if (spanMs <= 6 * 60 * minute) return 15 * minute;
  if (spanMs <= 24 * 60 * minute) return 60 * minute;
  return 6 * 60 * minute;
}

function formatBucketLabel(ts, bucketMs, timezone = 'Asia/Jakarta') {
  try {
    const date = new Date(ts);
    if (bucketMs >= 6 * 60 * 60_000) {
      return new Intl.DateTimeFormat('id-ID', {
        timeZone: timezone,
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(date);
    }
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return new Date(ts).toISOString().slice(11, 16);
  }
}

export function buildTimeline(events, timezone = 'Asia/Jakarta') {
  if (!events.length) return { bucketMs: 60_000, points: [] };

  const minAt = events[0].at;
  const maxAt = events[events.length - 1].at;
  const spanMs = Math.max(0, maxAt - minAt);
  const bucketMs = chooseBucketMs(spanMs);

  const buckets = new Map();
  for (const ev of events) {
    const start = Math.floor(ev.at / bucketMs) * bucketMs;
    let bucket = buckets.get(start);
    if (!bucket) {
      bucket = {
        bucketStart: start,
        label: formatBucketLabel(start, bucketMs, timezone),
        chats: 0,
        likes: 0,
        gifts: 0,
        coins: 0,
        follows: 0,
        shares: 0,
        viewers: new Set(),
      };
      buckets.set(start, bucket);
    }
    if (ev.type !== 'join') {
      bucket.viewers.add(ev.userId);
    }
    if (ev.type === 'chat') bucket.chats += 1;
    else if (ev.type === 'like') bucket.likes += ev.count;
    else if (ev.type === 'gift') {
      bucket.gifts += ev.count;
      bucket.coins += ev.coins;
    } else if (ev.type === 'follow') bucket.follows += 1;
    else if (ev.type === 'share') bucket.shares += 1;
  }

  const points = [...buckets.values()]
    .sort((a, b) => a.bucketStart - b.bucketStart)
    .map((b) => ({
      bucketStart: b.bucketStart,
      label: b.label,
      chats: b.chats,
      likes: b.likes,
      gifts: b.gifts,
      coins: b.coins,
      follows: b.follows,
      shares: b.shares,
      uniqueViewers: b.viewers.size,
    }));

  return { bucketMs, points };
}

export function computeAnalytics(store, config, filter = {}) {
  const { viewers } = store.getViewerStats(filter, { limit: null });
  const giftCatalog = store.getGiftCatalog(filter);
  const timelineEvents = store.listTimelineEvents(filter);

  const engagementCfg = config.engagement || {};
  const lightMax = engagementCfg.lightMaxInteractions ?? 2;
  const activeMax = engagementCfg.activeMaxInteractions ?? 10;
  const activeMinChats = engagementCfg.activeMinChats ?? 2;
  const veryActiveMinChats = engagementCfg.veryActiveMinChats ?? 5;

  const totalViewersSeen = viewers.length;
  let interactingViewers = 0;
  let passiveViewers = 0;
  let chatters = 0;
  let likers = 0;
  let gifters = 0;
  let followers = 0;
  let sharers = 0;
  let newViewers = 0;
  let returningViewers = 0;

  let chatCount = 0;
  let likeEvents = 0;
  let totalLikes = 0;
  let giftCount = 0;
  let totalGiftQty = 0;
  let totalCoins = 0;
  let followCount = 0;
  let shareCount = 0;
  let joinCount = 0;

  const segmentCounts = Object.fromEntries(SEGMENT_META.map((m) => [m.key, 0]));
  const tiers = {
    gifter: 0,
    very_active: 0,
    active: 0,
    light: 0,
    passive: 0,
  };
  const freq = {
    once: 0,
    twice: 0,
    threePlus: 0,
  };

  for (const v of viewers) {
    segmentCounts[v.segment] = (segmentCounts[v.segment] || 0) + 1;

    if (v.totalInteractions > 0) interactingViewers += 1;
    else passiveViewers += 1;

    if (v.chatCount > 0) chatters += 1;
    if (v.likeEvents > 0) likers += 1;
    if (v.giftEvents > 0) gifters += 1;
    if (v.followCount > 0) followers += 1;
    if (v.shareCount > 0) sharers += 1;

    if (v.isReturning) returningViewers += 1;
    else newViewers += 1;

    if (v.totalSessionsAll >= 3) freq.threePlus += 1;
    else if (v.totalSessionsAll === 2) freq.twice += 1;
    else freq.once += 1;

    if (v.giftEvents > 0) tiers.gifter += 1;
    else if (v.totalInteractions > activeMax || v.chatCount >= veryActiveMinChats) tiers.very_active += 1;
    else if (v.totalInteractions > lightMax || v.chatCount >= activeMinChats) tiers.active += 1;
    else if (v.totalInteractions > 0) tiers.light += 1;
    else tiers.passive += 1;

    chatCount += v.chatCount;
    likeEvents += v.likeEvents;
    totalLikes += v.likeTotal;
    giftCount += v.giftEvents;
    totalGiftQty += v.giftQty;
    totalCoins += v.coinTotal;
    followCount += v.followCount;
    shareCount += v.shareCount;
    joinCount += v.joinCount;
  }

  const segments = SEGMENT_META.map((m) => ({
    key: m.key,
    label: m.label,
    count: segmentCounts[m.key] || 0,
    pct: totalViewersSeen > 0 ? Math.round(((segmentCounts[m.key] || 0) / totalViewersSeen) * 1000) / 10 : 0,
  }));

  const engagementTiers = [
    { key: 'gifter', label: 'Pendukung (Gifter)', count: tiers.gifter },
    { key: 'very_active', label: 'Sangat Aktif', count: tiers.very_active },
    { key: 'active', label: 'Aktif', count: tiers.active },
    { key: 'light', label: 'Ringan (1-2 Interaksi)', count: tiers.light },
    { key: 'passive', label: 'Pengamat (Join Saja)', count: tiers.passive },
  ].map((t) => ({
    ...t,
    pct: totalViewersSeen > 0 ? Math.round((t.count / totalViewersSeen) * 1000) / 10 : 0,
  }));

  // Stream the same complete chat log used by the table, without a row limit.
  const questions = [];
  const sentiment = { positive: 0, neutral: 0, negative: 0, question: 0 };
  let totalChatChars = 0;
  let totalChats = 0;
  function* conversationRows() {
    for (const c of store.iterateChats(filter)) {
      totalChats += 1;
      totalChatChars += c.text.length;
      if (c.isQuestion) {
        sentiment.question += 1;
        if (questions.length < 20) questions.push(c);
      }
      sentiment[classifySentiment(c.text, config.sentimentLexicon || {})] += 1;
      yield c;
    }
  }
  const topKeywords = extractTopKeywords(conversationRows(), config.stopwords || [], 15);

  const timeline = buildTimeline(timelineEvents, config.timezone);

  const topChatters = [...viewers].filter((v) => v.chatCount > 0)
    .sort((a, b) => b.chatCount - a.chatCount || b.totalInteractions - a.totalInteractions)
    .slice(0, 10);
  const topLikers = [...viewers].filter((v) => v.likeTotal > 0)
    .sort((a, b) => b.likeTotal - a.likeTotal || b.totalInteractions - a.totalInteractions)
    .slice(0, 10);
  const topGifters = [...viewers].filter((v) => v.coinTotal > 0 || v.giftEvents > 0)
    .sort((a, b) => b.coinTotal - a.coinTotal || b.giftQty - a.giftQty)
    .slice(0, 10);
  const interactionHistogram = [
    { label: '0', min: 0, max: 0 }, { label: '1–5', min: 1, max: 5 },
    { label: '6–10', min: 6, max: 10 }, { label: '11–25', min: 11, max: 25 },
    { label: '26+', min: 26, max: Infinity },
  ].map((bin) => ({
    label: bin.label,
    count: viewers.filter((v) => v.totalInteractions >= bin.min && v.totalInteractions <= bin.max).length,
  }));
  const paretoSeries = Object.fromEntries(['chatCount', 'likeTotal', 'coinTotal'].map((key) => {
    const values = viewers.map((v) => Number(v[key] || 0)).filter((value) => value > 0).sort((a, b) => b - a);
    const total = values.reduce((sum, value) => sum + value, 0);
    let cumulative = 0;
    return [key, values.map((value, index) => {
      cumulative += value;
      return { viewersPct: ((index + 1) / Math.max(1, values.length)) * 100, contributionPct: total ? (cumulative / total) * 100 : 0 };
    })];
  }));
  const topActivityViewers = [...viewers].filter((v) => v.totalInteractions > 0)
    .sort((a, b) => b.totalInteractions - a.totalInteractions).slice(0, 10);
  const pointValues = config.avatarPoints || { giftCoin: 100, share: 30, comment: 10, like: 1 };
  const avatarActiveWindowMs = config.avatarActiveWindowMs ?? 15 * 60 * 1000;
  const avatarNow = Date.now();
  const avatarLeaderboard = viewers.map((viewer) => {
    const points = {
      gift: viewer.coinTotal * pointValues.giftCoin,
      share: viewer.shareCount * pointValues.share,
      chat: viewer.chatCount * pointValues.comment,
      like: viewer.likeTotal * pointValues.like,
    };
    const score = Object.values(points).reduce((sum, value) => sum + value, 0);
    const activity = Object.entries(points).sort((a, b) => b[1] - a[1])[0]?.[0] || 'like';
    return { ...viewer, score, activity };
  }).filter((viewer) => viewer.score > 0 && avatarNow - viewer.lastAt <= avatarActiveWindowMs)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'id'))
    .slice(0, 25);

  return {
    filter: {
      sessionId: filter.sessionId || 'all',
      mode: filter.mode || 'all',
    },
    generatedAt: Date.now(),
    totals: {
      totalViewersSeen,
      interactingViewers,
      passiveViewers,
      interactionRatePct: totalViewersSeen > 0 ? Math.round((interactingViewers / totalViewersSeen) * 1000) / 10 : 0,
      chatters,
      likers,
      gifters,
      followers,
      sharers,
      chatCount,
      likeEvents,
      totalLikes,
      giftCount,
      totalGiftQty,
      totalCoins,
      followCount,
      shareCount,
      joinCount,
    },
    segments,
    engagementTiers,
    interactionHistogram,
    paretoSeries,
    topActivityViewers,
    avatarLeaderboard,
    retention: {
      newViewers,
      returningViewers,
      returningPct: totalViewersSeen > 0 ? Math.round((returningViewers / totalViewersSeen) * 1000) / 10 : 0,
      frequency: freq,
    },
    pareto: {
      likes: computeParetoShare(viewers.map((v) => v.likeTotal), 0.1),
      coins: computeParetoShare(viewers.map((v) => v.coinTotal), 0.1),
      chats: computeParetoShare(viewers.map((v) => v.chatCount), 0.1),
    },
    timeline,
    conversation: {
      totalChats,
      totalQuestions: sentiment.question,
      avgChatLength: totalChats > 0 ? Math.round(totalChatChars / totalChats) : 0,
      topKeywords,
      questions,
      sentiment,
    },
    giftCatalog,
    topChatters,
    topLikers,
    topGifters,
  };
}

export class InteractionEngine {
  constructor(store, config) {
    this.store = store;
    this.config = config;
    this.maxDiagnostic = config.limits?.maxDiagnosticEvents ?? 25;
    this.comboDedupTtlMs = config.limits?.comboDedupTtlMs ?? 120_000;
    this.recentCombos = new Map();
    this.diagnostics = [];
    this.counters = {
      received: 0,
      saved: 0,
      ignored: 0,
      duplicate: 0,
      invalid: 0,
      byType: { chat: 0, like: 0, gift: 0, follow: 0, share: 0, join: 0 },
    };
  }

  #pruneCombos(now) {
    if (this.recentCombos.size < 200) return;
    for (const [key, expiresAt] of this.recentCombos.entries()) {
      if (expiresAt <= now) this.recentCombos.delete(key);
    }
  }

  #pushDiagnostic(entry) {
    this.diagnostics.unshift(entry);
    if (this.diagnostics.length > this.maxDiagnostic) {
      this.diagnostics.length = this.maxDiagnostic;
    }
  }

  getDiagnostics() {
    return {
      counters: {
        ...this.counters,
        byType: { ...this.counters.byType },
      },
      recent: [...this.diagnostics],
    };
  }

  resetDiagnostics() {
    this.diagnostics = [];
    this.counters = {
      received: 0,
      saved: 0,
      ignored: 0,
      duplicate: 0,
      invalid: 0,
      byType: { chat: 0, like: 0, gift: 0, follow: 0, share: 0, join: 0 },
    };
  }

  processEvent(raw, sessionId, now = Date.now()) {
    this.counters.received += 1;
    const normalized = normalizeEvent(raw, this.config, now);
    if (!normalized.ok) {
      this.counters.invalid += 1;
      const entry = {
        at: now,
        status: 'invalid',
        reason: normalized.reason,
        type: raw?.type || 'unknown',
        name: '-',
        detail: '',
      };
      this.#pushDiagnostic(entry);
      return { ok: false, status: 'invalid', reason: normalized.reason, diagnostic: entry };
    }

    const ev = normalized.event;

    // Wait for repeatEnd on streakable TikTok gifts (giftType === 1)
    if (ev.type === 'gift' && ev.giftType === 1 && !ev.repeatEnd) {
      this.counters.ignored += 1;
      const entry = {
        at: now,
        status: 'combo-pending',
        reason: 'waiting-repeat-end',
        type: ev.type,
        name: ev.name,
        uniqueId: ev.uniqueId,
        avatarUrl: ev.avatarUrl,
        detail: `${ev.giftName} x${ev.count}`,
      };
      this.#pushDiagnostic(entry);
      return { ok: true, status: 'combo-pending', event: ev, diagnostic: entry };
    }

    // In-memory TTL combo deduplication
    if (ev.type === 'gift' && ev.comboKey) {
      this.#pruneCombos(now);
      const cacheKey = `${sessionId}:${ev.comboKey}`;
      const existingExpiry = this.recentCombos.get(cacheKey);
      if (existingExpiry && existingExpiry > now) {
        this.counters.duplicate += 1;
        const entry = {
          at: now,
          status: 'duplicate',
          reason: 'combo-ttl-dedup',
          type: ev.type,
          name: ev.name,
          uniqueId: ev.uniqueId,
          avatarUrl: ev.avatarUrl,
          detail: `${ev.giftName} x${ev.count}`,
        };
        this.#pushDiagnostic(entry);
        return { ok: true, status: 'duplicate', event: ev, diagnostic: entry };
      }
      this.recentCombos.set(cacheKey, now + this.comboDedupTtlMs);
    }

    const result = this.store.recordEvent(sessionId, ev);
    if (!result.saved) {
      if (result.reason === 'duplicate-combo') this.counters.duplicate += 1;
      else this.counters.invalid += 1;
      const entry = {
        at: now,
        status: result.reason === 'duplicate-combo' ? 'duplicate' : 'error',
        reason: result.reason,
        type: ev.type,
        name: ev.name,
        uniqueId: ev.uniqueId,
        avatarUrl: ev.avatarUrl,
        detail: ev.type === 'gift' ? `${ev.giftName} x${ev.count}` : (ev.text || ''),
      };
      this.#pushDiagnostic(entry);
      return { ok: false, status: entry.status, reason: result.reason, event: ev, diagnostic: entry };
    }

    this.counters.saved += 1;
    this.counters.byType[ev.type] = (this.counters.byType[ev.type] || 0) + 1;

    let detail = '';
    if (ev.type === 'chat') detail = ev.text.slice(0, 60);
    else if (ev.type === 'like') detail = `+${ev.count} like`;
    else if (ev.type === 'gift') detail = `${ev.giftName} x${ev.count} (${ev.totalCoins} koin)`;
    else detail = ev.type;

    const entry = {
      at: ev.at,
      status: 'saved',
      reason: 'ok',
      type: ev.type,
      name: ev.name,
      uniqueId: ev.uniqueId,
      avatarUrl: ev.avatarUrl,
      detail,
    };
    this.#pushDiagnostic(entry);

    return {
      ok: true,
      status: 'saved',
      event: ev,
      record: result,
      diagnostic: entry,
    };
  }
}
