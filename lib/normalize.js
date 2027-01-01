const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const MULTI_SPACE_RE = /\s+/g;

export const ALLOWED_EVENT_TYPES = new Set(['chat', 'like', 'gift', 'follow', 'share', 'join']);

export function sanitizeText(value, maxLen = 200) {
  if (value === null || value === undefined) return '';
  const cleaned = String(value)
    .normalize('NFKC')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

export function sanitizeUserId(value, maxLen = 80) {
  const s = sanitizeText(value, maxLen);
  if (!s || s === '0' || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') {
    return '';
  }
  return s;
}

export function sanitizeUniqueId(value, maxLen = 64) {
  return sanitizeText(value, maxLen).replace(/^@+/, '');
}

export function sanitizeAvatarUrl(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString().slice(0, 500);
    }
    return null;
  } catch {
    return null;
  }
}

function collectAvatarUrls(value, urls) {
  if (typeof value === 'string') {
    urls.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAvatarUrls(item, urls);
    return;
  }
  if (!value || typeof value !== 'object') return;

  if (typeof value.url === 'string') urls.push(value.url);
  collectAvatarUrls(value.urlList ?? value.url_list ?? value.urls, urls);
}

/** Read avatar URL variants used by TikTok LIVE connectors and Euler Stream events. */
export function extractAvatarUrl(...profiles) {
  const candidates = [];
  const fields = [
    'avatarUrl', 'profilePictureUrl', 'profilePicUrl', 'profile_pic_url',
    'avatarThumb', 'avatar_thumb', 'avatarMedium', 'avatar_medium',
    'avatarLarger', 'avatar_larger', 'avatar',
  ];

  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object') continue;
    for (const field of fields) collectAvatarUrls(profile[field], candidates);
  }

  const safe = candidates.map(sanitizeAvatarUrl).filter(Boolean);
  return safe.find((url) => /\.(jpe?g|png)(?:[?#]|$)/i.test(url))
    ?? safe.find((url) => /\.webp(?:[?#]|$)/i.test(url))
    ?? safe[0]
    ?? null;
}

export function toPositiveInt(value, fallback = 1, max = 1_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.floor(n);
  if (rounded < 1) return fallback;
  return Math.min(rounded, max);
}

export function toNonNegativeInt(value, fallback = 0, max = 100_000_000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.floor(n);
  if (rounded < 0) return fallback;
  return Math.min(rounded, max);
}

export function isQuestionText(text, questionKeywords = []) {
  if (!text) return false;
  if (text.includes('?')) return true;
  const lower = text.toLowerCase();
  const firstToken = lower.split(/\s+/)[0] || '';
  for (const kw of questionKeywords) {
    const kwLower = String(kw).toLowerCase().trim();
    if (!kwLower) continue;
    if (kwLower.includes(' ')) {
      if (lower.includes(kwLower)) return true;
    } else if (firstToken === kwLower) {
      return true;
    }
  }
  return false;
}

export function normalizeTimestamp(at, now = Date.now()) {
  if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
    // Handle seconds vs milliseconds timestamps
    return at < 10_000_000_000 ? Math.floor(at * 1000) : Math.floor(at);
  }
  if (typeof at === 'string' && at.trim()) {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return now;
}

/**
 * Normalize raw event from TikTok LIVE connector or HTTP API.
 * Follows the contract in live-game-builder/references/integrations.md.
 */
export function normalizeEvent(raw, config = {}, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'invalid-payload' };
  }

  const limits = config.limits || {};
  const maxUserId = limits.maxUserIdLength ?? 80;
  const maxName = limits.maxNameLength ?? 64;
  const maxChat = limits.maxChatLength ?? 400;
  const maxGiftName = limits.maxGiftNameLength ?? 80;

  const type = sanitizeText(raw.type, 20).toLowerCase();
  if (!ALLOWED_EVENT_TYPES.has(type)) {
    return { ok: false, reason: 'unsupported-event-type' };
  }

  const user = raw.user && typeof raw.user === 'object' ? raw.user : raw;
  const uniqueId = sanitizeUniqueId(
    user.uniqueId ?? raw.uniqueId ?? user.displayId ?? raw.displayId ?? '',
    maxName,
  );
  const stableId =
    sanitizeUserId(user.userId ?? raw.userId, maxUserId) ||
    sanitizeUserId(raw.id, maxUserId) ||
    sanitizeUserId(uniqueId, maxUserId) ||
    sanitizeUserId(user.displayId ?? raw.displayId, maxUserId);
  const noIdCandidate = sanitizeUserId(user.userId ?? raw.userId ?? user.id ?? raw.id, maxUserId);
  const noId = /^\d+$/.test(noIdCandidate) ? noIdCandidate : null;

  const name =
    sanitizeText(
      user.nickname ?? raw.nickname ?? raw.name ?? raw.sender ?? uniqueId ?? raw.displayId ?? stableId,
      maxName,
    ) || 'Penonton';

  const userId = stableId || `anon:${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'viewer'}`;
  const profile = user.userDetails?.user || user.userDetails || raw.userDetails?.user || raw.userDetails || {};
  const avatarUrl = extractAvatarUrl(user, raw, profile);
  const levelCandidates = [
    user.level, raw.level, user.userLevel, raw.userLevel,
    user.fanClubLevel, raw.fanClubLevel, profile.level, profile.userLevel,
  ];
  const viewerLevel = levelCandidates.map(Number).find((n) => Number.isInteger(n) && n >= 0 && n <= 100_000) ?? null;
  const giftLevelCandidates = [user.giftLevel, raw.giftLevel, user.gifterLevel, raw.gifterLevel, profile.giftLevel, profile.gifterLevel];
  const giftLevel = giftLevelCandidates.map(Number).find((n) => Number.isInteger(n) && n >= 0 && n <= 100_000) ?? null;
  const at = normalizeTimestamp(raw.at ?? raw.createTime ?? raw.timestamp, now);

  const base = {
    type,
    userId,
    noId,
    uniqueId: uniqueId || userId,
    name,
    avatarUrl,
    viewerLevel,
    giftLevel,
    at,
  };

  if (type === 'chat') {
    const text = sanitizeText(raw.content ?? raw.comment ?? raw.text ?? '', maxChat);
    if (!text) return { ok: false, reason: 'empty-chat-text' };
    return {
      ok: true,
      event: {
        ...base,
        text,
        isQuestion: isQuestionText(text, config.questionKeywords || []),
      },
    };
  }

  if (type === 'like') {
    const count = toPositiveInt(raw.likeCount ?? raw.count ?? 1, 1, 100_000);
    return {
      ok: true,
      event: {
        ...base,
        count,
      },
    };
  }

  if (type === 'gift') {
    const giftId = sanitizeText(raw.giftId ?? raw.gift?.id ?? raw.gift_id ?? '', 64) || null;
    const giftName =
      sanitizeText(raw.giftName ?? raw.gift?.name ?? raw.gift ?? raw.gift_name ?? '', maxGiftName) || 'Gift';
    const count = toPositiveInt(raw.repeatCount ?? raw.count ?? 1, 1, 10_000);
    const coinsEach = toNonNegativeInt(raw.diamondCount ?? raw.coinsEach ?? raw.coins ?? raw.gift?.diamondCount ?? 0, 0, 1_000_000);
    const rawTotal = raw.totalCoins ?? raw.total_coins;
    const totalCoins = Number.isFinite(Number(rawTotal)) && Number(rawTotal) >= 0
      ? Math.min(Math.floor(Number(rawTotal)), 100_000_000)
      : coinsEach * count;
    const groupId = sanitizeText(raw.groupId ?? raw.comboId ?? '', 80);
    const comboKey = sanitizeText(
      raw.comboKey ?? (groupId ? `${userId}:${giftId || giftName}:${groupId}` : ''),
      200,
    ) || null;
    const repeatEnd = raw.repeatEnd !== undefined ? Boolean(raw.repeatEnd) : true;
    const giftType = raw.giftType !== undefined ? Number(raw.giftType) : null;

    return {
      ok: true,
      event: {
        ...base,
        giftId,
        giftName,
        count,
        coinsEach,
        totalCoins,
        comboKey,
        repeatEnd,
        giftType,
      },
    };
  }

  // follow, share, join
  return {
    ok: true,
    event: {
      ...base,
      count: toPositiveInt(raw.count ?? 1, 1, 1000),
    },
  };
}

/**
 * Neutralize spreadsheet formula injection when exporting CSV.
 */
export function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(headers, rows) {
  const headerLine = headers.map((h) => csvCell(h.label)).join(',');
  const dataLines = rows.map((row) => headers.map((h) => csvCell(row[h.key])).join(','));
  return [headerLine, ...dataLines].join('\r\n');
}
