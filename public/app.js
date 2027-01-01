import { reviewSort, setupReviewSorting } from './review-sort.js';

const SEGMENT_COLORS = {
  superfan: '#fbbf24',
  gifter_chat: '#f59e0b',
  gifter_like: '#fb923c',
  gifter_only: '#fcd34d',
  chat_like: '#22d3ee',
  chat_only: '#a78bfa',
  like_only: '#fb7185',
  social_only: '#34d399',
  passive: '#475569',
};

const SEGMENT_LABELS = {
  superfan: 'Super Fan',
  gifter_chat: 'Gifter + Chat',
  gifter_like: 'Gifter + Like',
  gifter_only: 'Gifter Saja',
  chat_like: 'Chat + Like',
  chat_only: 'Chat Saja',
  like_only: 'Like Saja',
  social_only: 'Follow/Share',
  passive: 'Pengamat',
};

const TIER_COLORS = {
  gifter: '#fbbf24',
  very_active: '#22d3ee',
  active: '#a78bfa',
  light: '#fb7185',
  passive: '#475569',
};

const state = {
  activeTab: 'overview',
  giftPage: 1,
  review: false,
  refreshVersion: 0,
  streamReady: false,
  mode: 'all',
  account: 'all',
  accounts: [],
  sessionOptions: [],
  refreshTimer: null,
  sessionId: 'all',
  activeSessionId: null,
  sessions: [],
  analytics: null,
  live: null,
  diagnostics: null,
  toastTimer: null,
};

function $(id) {
  return document.getElementById(id);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function viewerIdentity(viewer) {
  const avatar = el('span', { className: 'viewer-avatar', textContent: (viewer.name || '?').slice(0, 1).toUpperCase() });
  if (viewer.avatarUrl) {
    const image = el('img', {
      src: viewer.avatarUrl,
      alt: `Foto profil ${viewer.name}`,
      referrerpolicy: 'no-referrer',
      onError: () => image.remove(),
    });
    avatar.appendChild(image);
  }
  return el('div', { className: 'viewer-identity' }, [
    avatar,
    el('div', {}, [
      el('strong', { textContent: viewer.name || 'Penonton' }),
      el('div', { className: 'muted small', textContent: `@${viewer.uniqueId || viewer.userId || '—'}` }),
    ]),
  ]);
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('id-ID');
}

function fmtTime(ts) {
  if (!ts) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 19);
  }
}

function fmtDateTime(ts) {
  if (!ts) return '-';
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ts)).map(({ type, value }) => [type, value]));
    return `${parts.day} ${parts.month}, ${parts.hour}.${parts.minute}.${parts.second}`;
  } catch {
    return new Date(ts).toISOString().slice(0, 19).replace('T', ', ').replaceAll(':', '.');
  }
}

function showToast(message, isError = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = isError ? 'toast error' : 'toast';
  toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

function filterQuery(extra = {}) {
  const params = new URLSearchParams();
  if (!state.review) params.set('view', 'realtime');
  if (state.review && state.account !== 'all') params.set('account', state.account);
  if (state.review && state.mode !== 'all') params.set('mode', state.mode);
  if (state.review && state.sessionId !== 'all') params.set('sessionId', state.sessionId);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  return params.toString();
}

async function apiGet(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.reason || `HTTP ${res.status}`);
  return data;
}

async function apiDelete(path) {
  const res = await fetch(path, { method: 'DELETE', headers: { Accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function updateExportLinks() {
  const q = filterQuery();
  const suffix = q ? `&${q}` : '';
  $('exportChatsCsv').href = `/api/export?type=chats&format=csv${suffix}`;
  $('exportChatsJson').href = `/api/export?type=chats&format=json${suffix}`;
  $('exportLikersCsv').href = `/api/export?type=likers&format=csv${suffix}`;
  $('exportLikersJson').href = `/api/export?type=likers&format=json${suffix}`;
  $('exportGiftersCsv').href = `/api/export?type=gifters&format=csv${suffix}`;
  $('exportGiftLogsCsv').href = `/api/export?type=gifts&format=csv${suffix}`;
  $('exportGiftLogsJson').href = `/api/export?type=gifts&format=json${suffix}`;
  $('exportViewersCsv').href = `/api/export?type=viewers&format=csv${suffix}`;
  $('exportViewersJson').href = `/api/export?type=viewers&format=json${suffix}`;
  $('exportAnalyticsJson').href = `/api/export?type=analytics&format=json${suffix}`;
}

function renderLiveBadge(live) {
  if (!live) return;
  const connected = live.state === 'connected';
  $('hostUsername').textContent = connected ? (live.accountName || 'Nama akun belum tersedia') : 'Akun belum terhubung';
  $('hostHandle').textContent = connected ? `@${live.username}` : 'Username belum tersedia';
  const avatar = $('hostAvatar');
  const url = connected ? live.avatarUrl : null;
  if (url && url.startsWith('https://')) {
    if (avatar.getAttribute('src') !== url) avatar.src = url;
    avatar.hidden = false;
    avatar.onerror = () => { avatar.hidden = true; };
  } else {
    avatar.hidden = true;
    avatar.removeAttribute('src');
  }
  const badge = $('liveBadge');
  const label = $('liveStateLabel');
  const msg = $('liveMessage');

  const map = {
    connected: { text: `LIVE @${live.username}`, cls: 'badge badge-emerald', short: 'Terhubung' },
    connecting: { text: 'Menghubungkan...', cls: 'badge badge-amber', short: 'Menghubungkan' },
    reconnecting: { text: 'Reconnect...', cls: 'badge badge-amber', short: 'Reconnect' },
    error: { text: 'LIVE Error', cls: 'badge badge-danger', short: 'Error' },
    disconnected: { text: 'Offline', cls: 'badge badge-muted', short: 'Terputus' },
  };
  const info = map[live.state] || map.disconnected;
  badge.textContent = info.text;
  badge.className = info.cls;
  label.textContent = info.short;
  label.className = info.cls;
  msg.textContent = live.message || '';
  updateViewNotice(live);
}

function updateViewNotice(live = state.live) {
  const notice = $('viewNotice');
  notice.textContent = state.review
    ? 'Mode review aktif. Pilih mode dan sesi untuk melihat data tersimpan.'
    : live?.state === 'connected'
      ? `Realtime TikTok @${live.username} · hanya sesi koneksi saat ini.`
      : 'Belum ada koneksi TikTok LIVE aktif. Hubungkan akun melalui Kontrol LIVE untuk mulai menerima interaksi.';
}

function setReview(enabled) {
  state.review = enabled;
  document.body.classList.toggle('awaiting-live', !enabled && !state.streamReady);
  state.mode = 'all';
  state.account = 'all';
  state.sessionId = 'all';
  $('filterAccount').value = 'all';
  $('filterMode').value = 'all';
  $('filterSession').value = 'all';
  $('btnReview').textContent = enabled ? 'Tutup Review' : 'Aktifkan Review';
  $('btnReview').setAttribute('aria-pressed', String(enabled));
  for (const node of document.querySelectorAll('[data-review]')) node.hidden = !enabled;
  updateViewNotice();
  if (enabled) {
    renderSessions();
    renderDiagnostics(state.diagnostics);
  }
}

function renderAccounts() {
  const select = $('filterAccount');
  select.replaceChildren(el('option', { value: 'all', textContent: 'Semua Akun' }));
  for (const a of state.accounts) {
    const label = a.accountName ? `${a.accountName} (@${a.username})` : `@${a.username}`;
    select.appendChild(el('option', { value: a.key, textContent: label }));
  }
  if (!state.accounts.some(a => a.key === state.account)) state.account = 'all';
  select.value = state.account;
}

async function loadSessionOptions() {
  const query = new URLSearchParams({ mode: state.mode, account: state.account });
  const data = await apiGet(`/api/sessions?${query}`);
  if (query.toString() !== new URLSearchParams({ mode: state.mode, account: state.account }).toString()) return;
  state.sessionOptions = data.sessions || [];
  renderSessions();
}

function renderSessions() {
  const select = $('filterSession');
  const prev = state.sessionId;
  select.innerHTML = '';
  select.appendChild(el('option', { value: 'all', textContent: 'Semua Sesi' }));
  for (const s of state.sessionOptions) {
    const opt = el('option', {
      value: String(s.id),
      textContent: `${s.label} · #${s.id} (${fmtNum(s.interacting_viewers)} int)`,
    });
    select.appendChild(opt);
  }
  if (prev === 'all' || state.sessionOptions.some((s) => String(s.id) === String(prev))) {
    select.value = prev;
  } else {
    state.sessionId = 'all';
    select.value = 'all';
  }

  const tbody = $('sessionsTableBody');
  tbody.innerHTML = '';
  if (state.sessionOptions.length === 0) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '7', className: 'empty-state', textContent: 'Belum ada sesi dengan interaksi.' })));
    return;
  }

  for (const s of state.sessionOptions) {
    const isActive = s.id === state.activeSessionId;
    const modeBadge = el('span', {
      className: s.mode === 'live' ? 'badge badge-emerald' : 'badge badge-cyan',
      textContent: s.mode === 'live' ? 'LIVE' : 'Input Manual',
    });
    const actions = el('div', { className: 'inline-actions' }, [
      el('button', {
        className: 'btn btn-ghost',
        textContent: isActive ? 'Aktif' : 'Pilih',
        disabled: isActive,
        onclick: async () => {
          try {
            await apiPost('/api/sessions/select', { sessionId: s.id });
            state.activeSessionId = s.id;
            state.sessionId = String(s.id);
            renderSessions();
            await refreshAll();
            showToast(`Sesi aktif: ${s.label}`);
          } catch (err) {
            showToast(err.message, true);
          }
        },
      }),
      el('button', {
        className: 'btn btn-danger',
        textContent: 'Hapus',
        onclick: async () => {
          if (!confirm(`Hapus sesi "${s.label}" beserta semua data chat, like, dan gift-nya?`)) return;
          try {
            await apiDelete(`/api/sessions/${s.id}`);
            if (state.sessionId === String(s.id)) state.sessionId = 'all';
            await refreshStateAndData();
            showToast('Sesi berhasil dihapus.');
          } catch (err) {
            showToast(err.message, true);
          }
        },
      }),
    ]);

    tbody.appendChild(el('tr', {}, [
      el('td', {}, [el('strong', { textContent: s.label }), el('div', { className: 'muted small', textContent: s.day })]),
      el('td', {}, modeBadge),
      el('td', { textContent: fmtNum(s.interacting_viewers) }),
      el('td', { textContent: fmtNum(s.chat_count) }),
      el('td', { textContent: fmtNum(s.like_total) }),
      el('td', { textContent: fmtNum(s.coin_total) }),
      el('td', {}, actions),
    ]));
  }
}

function renderDiagnostics(diag) {
  if (!diag) return;
  const c = diag.counters || {};
  $('diagCounters').textContent = `${fmtNum(c.received)} masuk · ${fmtNum(c.saved)} tersimpan · ${fmtNum(c.duplicate)} gift combo duplikat dicegah`;
  const tbody = $('diagnosticsBody');
  tbody.innerHTML = '';
  const recent = diag.recent || [];
  if (recent.length === 0) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '5', className: 'empty-state', textContent: 'Belum ada event masuk pada server ini.' })));
    return;
  }
  for (const r of recent.slice(0, 15)) {
    const cls = r.status === 'saved' ? 'badge badge-emerald'
      : r.status === 'duplicate' ? 'badge badge-amber'
        : r.status === 'invalid' ? 'badge badge-danger'
          : 'badge badge-muted';
    tbody.appendChild(el('tr', {}, [
      el('td', { textContent: fmtTime(r.at) }),
      el('td', { textContent: r.type }),
      el('td', {}, el('span', { className: cls, textContent: r.status === 'duplicate' ? 'dicegah' : r.status })),
      el('td', {}, viewerIdentity(r)),
      el('td', { className: 'muted', textContent: r.detail || r.reason }),
    ]));
  }
}

function renderDonut(container, segments, total) {
  container.innerHTML = '';
  const size = 160;
  const r = 60;
  const stroke = 20;
  const circ = 2 * Math.PI * r;
  const svg = svgEl('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}` });

  svg.appendChild(svgEl('circle', {
    cx: size / 2,
    cy: size / 2,
    r,
    fill: 'none',
    stroke: '#1e293b',
    'stroke-width': stroke,
  }));

  if (total > 0) {
    let offset = 0;
    for (const seg of segments) {
      if (seg.count <= 0) continue;
      const frac = seg.count / total;
      const len = Math.max(2, frac * circ);
      svg.appendChild(svgEl('circle', {
        cx: size / 2,
        cy: size / 2,
        r,
        fill: 'none',
        stroke: SEGMENT_COLORS[seg.key] || '#22d3ee',
        'stroke-width': stroke,
        'stroke-dasharray': `${len} ${circ - len}`,
        'stroke-dashoffset': String(-offset),
        transform: `rotate(-90 ${size / 2} ${size / 2})`,
      }));
      offset += len;
    }
  }

  const labelNum = svgEl('text', {
    x: size / 2,
    y: size / 2 - 2,
    'text-anchor': 'middle',
    fill: '#eef2f7',
    'font-size': '22',
    'font-weight': '700',
  });
  labelNum.textContent = fmtNum(total);
  svg.appendChild(labelNum);

  const labelSub = svgEl('text', {
    x: size / 2,
    y: size / 2 + 16,
    'text-anchor': 'middle',
    fill: '#93a2b8',
    'font-size': '11',
  });
  labelSub.textContent = 'penonton';
  svg.appendChild(labelSub);

  container.appendChild(svg);
}

function renderBarList(container, items, { emptyText = 'Belum ada data.', colorFn = () => '#22d3ee', maxVal = null } = {}) {
  container.innerHTML = '';
  if (!items || items.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', textContent: emptyText }));
    return;
  }
  const peak = maxVal || Math.max(1, ...items.map((i) => i.value));
  for (const item of items) {
    const pctWidth = Math.min(100, (item.value / peak) * 100);
    container.appendChild(el('div', { className: 'bar-row' }, [
      el('div', { className: 'bar-row-head' }, [
        el('span', { textContent: item.label }),
        el('span', { className: 'muted', textContent: item.meta }),
      ]),
      el('div', { className: 'bar-track' }, [
        el('div', {
          className: 'bar-fill',
          style: `width:${pctWidth}%; background:${colorFn(item)};`,
        }),
      ]),
    ]));
  }
}

function renderTimelineChart(container, points) {
  container.innerHTML = '';
  if (!points || points.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', textContent: 'Belum ada aktivitas untuk grafik waktu.' }));
    return;
  }

  const width = Math.max(620, points.length * 46);
  const height = 220;
  const pad = { top: 18, right: 20, bottom: 38, left: 42 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const maxChat = Math.max(1, ...points.map((p) => p.chats));
  const maxLike = Math.max(1, ...points.map((p) => p.likes));
  const maxCoin = Math.max(1, ...points.map((p) => p.coins));

  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height: String(height) });

  // Grid lines
  for (let i = 0; i <= 4; i += 1) {
    const y = pad.top + (innerH * i) / 4;
    svg.appendChild(svgEl('line', {
      x1: pad.left,
      y1: y,
      x2: width - pad.right,
      y2: y,
      stroke: '#263248',
      'stroke-dasharray': i === 4 ? '' : '3 3',
    }));
  }

  const slotW = innerW / points.length;
  const labelStep = Math.max(1, Math.ceil(points.length / 10));
  const metrics = [['chats', maxChat, '#a78bfa'], ['likes', maxLike, '#fb7185'], ['coins', maxCoin, '#fbbf24']];
  for (const [key, peak, color] of metrics) {
    const coords = points.map((p, idx) => {
      const cx = pad.left + idx * slotW + slotW / 2;
      const cy = pad.top + innerH - (p[key] / peak) * innerH;
      return `${cx},${cy}`;
    }).join(' ');
    svg.appendChild(svgEl('polyline', { points: coords, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  }
  points.forEach((p, idx) => {
    const cx = pad.left + idx * slotW + slotW / 2;
    if (idx % labelStep === 0 || idx === points.length - 1) {
      const txt = svgEl('text', {
        x: cx,
        y: height - 12,
        'text-anchor': 'middle',
        fill: '#93a2b8',
        'font-size': '10',
      });
      txt.textContent = p.label;
      svg.appendChild(txt);
    }
  });

  // Note: axes are normalized independently per metric so trends are visible together
  const note = svgEl('text', { x: pad.left, y: 12, fill: '#93a2b8', 'font-size': '10' });
  note.textContent = `Puncak: Chat ${fmtNum(maxChat)} · Like ${fmtNum(maxLike)} · Koin ${fmtNum(maxCoin)} (skala ternormalisasi)`;
  svg.appendChild(note);

  container.appendChild(svg);
}

function renderActivityBars(container, viewers) {
  container.innerHTML = '';
  if (!viewers?.length) return container.appendChild(el('div', { className: 'empty-state', textContent: 'Belum ada data interaksi.' }));
  const width = Math.max(640, viewers.length * 72), height = 250;
  const pad = { top: 22, right: 16, bottom: 58, left: 38 };
  const plotH = height - pad.top - pad.bottom, slot = (width - pad.left - pad.right) / viewers.length;
  const max = Math.max(1, ...viewers.flatMap((v) => [v.chatCount, v.likeTotal, v.giftQty]));
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height: String(height) });
  viewers.forEach((v, i) => {
    const vals = [[v.chatCount, '#a78bfa'], [v.likeTotal, '#fb7185'], [v.giftQty, '#fbbf24']];
    vals.forEach(([value, color], j) => {
      const barH = (value / max) * plotH;
      const rect = svgEl('rect', { x: pad.left + i * slot + slot * 0.18 + j * slot * 0.2, y: pad.top + plotH - barH, width: slot * 0.18, height: Math.max(value ? 2 : 0, barH), rx: 2, fill: color });
      const title = svgEl('title'); title.textContent = `${v.name}: ${fmtNum(value)}`; rect.appendChild(title); svg.appendChild(rect);
    });
    const label = svgEl('text', { x: pad.left + i * slot + slot / 2, y: height - 28, 'text-anchor': 'middle', fill: '#93a2b8', 'font-size': '10' });
    label.textContent = v.name.slice(0, 10); svg.appendChild(label);
  });
  container.appendChild(svg);
}

function renderHistogram(container, bins) {
  container.innerHTML = '';
  if (!bins?.length) return container.appendChild(el('div', { className: 'empty-state', textContent: 'Belum ada data interaksi.' }));
  const width = 520, height = 250, pad = { top: 20, right: 14, bottom: 42, left: 38 };
  const plotH = height - pad.top - pad.bottom, max = Math.max(1, ...bins.map((b) => b.count));
  const slot = (width - pad.left - pad.right) / bins.length;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height: String(height) });
  bins.forEach((bin, i) => {
    const barH = (bin.count / max) * plotH;
    const rect = svgEl('rect', { x: pad.left + i * slot + slot * 0.15, y: pad.top + plotH - barH, width: slot * 0.7, height: Math.max(bin.count ? 2 : 0, barH), rx: 4, fill: '#22d3ee' });
    const title = svgEl('title'); title.textContent = `${bin.label} interaksi: ${fmtNum(bin.count)} penonton`; rect.appendChild(title); svg.appendChild(rect);
    const label = svgEl('text', { x: pad.left + i * slot + slot / 2, y: height - 14, 'text-anchor': 'middle', fill: '#93a2b8', 'font-size': '11' }); label.textContent = bin.label; svg.appendChild(label);
  });
  container.appendChild(svg);
}

function renderPareto(container, series) {
  container.innerHTML = '';
  const entries = [['chatCount', '#a78bfa'], ['likeTotal', '#fb7185'], ['coinTotal', '#fbbf24']].map(([key, color]) => [series?.[key] || [], color]).filter(([points]) => points.length);
  if (!entries.length) return container.appendChild(el('div', { className: 'empty-state', textContent: 'Belum ada kontribusi untuk kurva Pareto.' }));
  const width = 720, height = 250, pad = { top: 16, right: 16, bottom: 34, left: 42 }, plotW = width - pad.left - pad.right, plotH = height - pad.top - pad.bottom;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', height: String(height) });
  for (let i = 0; i <= 4; i += 1) {
    const y = pad.top + plotH * i / 4;
    svg.appendChild(svgEl('line', { x1: pad.left, y1: y, x2: width - pad.right, y2: y, stroke: '#263248', 'stroke-dasharray': '3 3' }));
    const label = svgEl('text', { x: pad.left - 7, y: y + 3, 'text-anchor': 'end', fill: '#93a2b8', 'font-size': '10' }); label.textContent = `${100 - i * 25}%`; svg.appendChild(label);
  }
  entries.forEach(([points, color]) => {
    const coords = points.map((p) => `${pad.left + plotW * p.viewersPct / 100},${pad.top + plotH * (1 - p.contributionPct / 100)}`).join(' ');
    svg.appendChild(svgEl('polyline', { points: coords, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
  });
  const xLabel = svgEl('text', { x: width / 2, y: height - 7, 'text-anchor': 'middle', fill: '#93a2b8', 'font-size': '10' }); xLabel.textContent = 'Persentase penonton teratas'; svg.appendChild(xLabel);
  container.appendChild(svg);
}

function renderRankList(container, items, valueFn, emptyText) {
  container.innerHTML = '';
  if (!items || items.length === 0) {
    container.appendChild(el('div', { className: 'empty-state', textContent: emptyText }));
    return;
  }
  items.slice(0, 6).forEach((item, idx) => {
    container.appendChild(el('div', { className: 'rank-item' }, [
      el('div', { className: 'rank-left' }, [
        el('span', { className: 'rank-num', textContent: String(idx + 1) }),
        viewerIdentity(item),
      ]),
      el('strong', { textContent: valueFn(item) }),
    ]));
  });
}

function renderAnalytics(a) {
  state.analytics = a;
  const t = a.totals;
  const r = a.retention;

  $('kpiInteracting').textContent = fmtNum(t.interactingViewers);
  $('kpiInteractingSub').textContent = `dari ${fmtNum(t.totalViewersSeen)} terdeteksi (${t.interactionRatePct}%)`;

  $('kpiChats').textContent = fmtNum(t.chatCount);
  $('kpiChatsSub').textContent = `${fmtNum(t.chatters)} chatter · ${fmtNum(a.conversation.totalQuestions)} pertanyaan`;

  $('kpiLikes').textContent = fmtNum(t.totalLikes);
  $('kpiLikesSub').textContent = `${fmtNum(t.likers)} penonton memberi like`;

  $('kpiCoins').textContent = `${fmtNum(t.totalCoins)} koin`;
  $('kpiCoinsSub').textContent = `${fmtNum(t.gifters)} gifter · ${fmtNum(t.totalGiftQty)} gift`;

  $('kpiReturning').textContent = `${r.returningPct}%`;
  $('kpiReturningSub').textContent = `${fmtNum(r.newViewers)} baru · ${fmtNum(r.returningViewers)} kembali`;

  // Segments
  renderDonut($('segmentDonut'), a.segments, t.totalViewersSeen);
  const nonZeroSegs = a.segments.filter((s) => s.count > 0);
  renderBarList(
    $('segmentBars'),
    (nonZeroSegs.length ? nonZeroSegs : a.segments.slice(0, 4)).map((s) => ({
      key: s.key,
      label: s.label,
      value: s.count,
      meta: `${fmtNum(s.count)} org (${s.pct}%)`,
    })),
    {
      emptyText: 'Belum ada data segmen penonton.',
      colorFn: (item) => SEGMENT_COLORS[item.key] || '#22d3ee',
      maxVal: Math.max(1, t.totalViewersSeen),
    },
  );

  // Engagement tiers
  renderBarList(
    $('tierBars'),
    a.engagementTiers.map((tier) => ({
      key: tier.key,
      label: tier.label,
      value: tier.count,
      meta: `${fmtNum(tier.count)} org (${tier.pct}%)`,
    })),
    {
      emptyText: 'Belum ada data keaktifan.',
      colorFn: (item) => TIER_COLORS[item.key] || '#22d3ee',
      maxVal: Math.max(1, t.totalViewersSeen),
    },
  );

  // Pareto concentration
  const paretoBox = $('paretoCards');
  paretoBox.innerHTML = '';
  const paretoItems = [
    { label: 'Top 10% Chatter', data: a.pareto.chats, suffix: 'chat' },
    { label: 'Top 10% Liker', data: a.pareto.likes, suffix: 'like' },
    { label: 'Top 10% Gifter', data: a.pareto.coins, suffix: 'koin' },
  ];
  for (const p of paretoItems) {
    paretoBox.appendChild(el('div', { className: 'mini-stat' }, [
      el('strong', { textContent: `${p.data.sharePct}%` }),
      el('span', { textContent: `${p.label} (${p.data.topCount}/${p.data.totalContributors} org) → ${p.suffix}` }),
    ]));
  }

  // Timeline
  renderTimelineChart($('timelineChart'), a.timeline.points);
  renderActivityBars($('viewerActivityBars'), a.topActivityViewers);
  renderHistogram($('interactionHistogram'), a.interactionHistogram);
  renderPareto($('paretoChart'), a.paretoSeries);

  // Top lists
  renderRankList($('topChattersList'), a.topChatters, (v) => `${fmtNum(v.chatCount)} chat`, 'Belum ada chatter.');
  renderRankList($('topLikersList'), a.topLikers, (v) => `${fmtNum(v.likeTotal)} like`, 'Belum ada liker.');
  renderRankList($('topGiftersList'), a.topGifters, (v) => `${fmtNum(v.coinTotal)} koin`, 'Belum ada gifter.');

  // Keywords & Sentiment
  renderBarList(
    $('keywordBars'),
    a.conversation.topKeywords.map((k) => ({
      label: k.word,
      value: k.count,
      meta: `${fmtNum(k.count)} kemunculan`,
    })),
    { emptyText: 'Belum ada kata kunci dominan.', colorFn: () => '#a78bfa' },
  );

  const sentBox = $('sentimentGrid');
  sentBox.innerHTML = '';
  const sent = a.conversation.sentiment;
  for (const s of [
    { label: 'Positif', val: sent.positive },
    { label: 'Netral', val: sent.neutral },
    { label: 'Kritis', val: sent.negative },
    { label: 'Pertanyaan', val: sent.question },
  ]) {
    sentBox.appendChild(el('div', { className: 'mini-stat' }, [
      el('strong', { textContent: fmtNum(s.val) }),
      el('span', { textContent: s.label }),
    ]));
  }

  // Questions
  $('questionCountBadge').textContent = fmtNum(a.conversation.totalQuestions);
  const qList = $('questionsList');
  qList.innerHTML = '';
  if (a.conversation.questions.length === 0) {
    qList.appendChild(el('div', { className: 'empty-state', textContent: 'Belum ada pertanyaan penonton terdeteksi.' }));
  } else {
    for (const q of a.conversation.questions) {
      qList.appendChild(el('div', { className: 'feed-item' }, [
        el('div', { className: 'feed-item-head' }, [
          el('strong', { textContent: q.name }),
          el('span', { textContent: fmtDateTime(q.at) }),
        ]),
        el('div', { textContent: q.text }),
      ]));
    }
  }
}

async function loadSummaries() {
  const data = await apiGet(`/api/summaries?${filterQuery()}`);
  const summaries = data.summaries || [];

  if (summaries.length > 0) {
    $('latestSummaryText').textContent = summaries[0].summaryText;
    $('latestSummaryMeta').textContent = `${summaries[0].sessionLabel} · Penyedia: ${summaries[0].provider} (${summaries[0].model || '-'}) · ${fmtDateTime(summaries[0].createdAt)}`;
  } else {
    $('latestSummaryText').textContent = 'Belum ada rangkuman tersimpan. Klik "Buat Rangkuman" untuk menganalisa percakapan dan persebaran penonton.';
    $('latestSummaryMeta').textContent = '';
  }

  const wrap = $('summariesHistory');
  wrap.innerHTML = '';
  if (summaries.length === 0) {
    wrap.appendChild(el('div', { className: 'empty-state', textContent: 'Riwayat rangkuman masih kosong.' }));
    return;
  }

  for (const sm of summaries) {
    wrap.appendChild(el('div', { className: 'summary-item' }, [
      el('div', { className: 'summary-item-head' }, [
        el('span', { textContent: `${sm.sessionLabel} · ${sm.provider} (${sm.model || '-'})` }),
        el('span', { textContent: fmtDateTime(sm.createdAt) }),
      ]),
      el('pre', { className: 'summary-box', textContent: sm.summaryText }),
    ]));
  }
}

async function loadChats() {
  const q = filterQuery({
    search: $('chatSearch').value.trim(),
    questionsOnly: $('chatQuestionsOnly').checked ? '1' : '',
    limit: 25,
    ...reviewSort('chatsTableBody'),
  });
  const data = await apiGet(`/api/chats?${q}`);
  const tbody = $('chatsTableBody');
  tbody.innerHTML = '';
  if (!data.chats.length) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '5', className: 'empty-state', textContent: 'Belum ada percakapan tercatat.' })));
    return;
  }
  for (const c of data.chats) {
    tbody.appendChild(el('tr', {}, [
      el('td', { className: 'muted', textContent: fmtDateTime(c.at) }),
      el('td', {}, viewerIdentity(c)),
      el('td', { textContent: c.text }),
      el('td', {}, el('span', {
        className: c.isQuestion ? 'badge badge-violet' : 'badge badge-muted',
        textContent: c.isQuestion ? 'Pertanyaan' : 'Komentar',
      })),
      el('td', { textContent: fmtNum(c.frequency) }),
    ]));
  }
}

async function loadLikers() {
  const q = filterQuery({ search: $('likerSearch').value.trim(), limit: 25, ...reviewSort('likersTableBody') });
  const data = await apiGet(`/api/likers?${q}`);
  const tbody = $('likersTableBody');
  tbody.innerHTML = '';
  if (!data.likers.length) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '8', className: 'empty-state', textContent: 'Belum ada dokumentasi like.' })));
    return;
  }
  data.likers.forEach((v, idx) => {
    tbody.appendChild(el('tr', {}, [
      el('td', { textContent: String(idx + 1) }),
      el('td', {}, viewerIdentity(v)),
      el('td', {}, el('strong', { textContent: fmtNum(v.likeTotal) })),
      el('td', { textContent: fmtNum(v.likeEvents) }),
      el('td', { textContent: fmtNum(v.chatCount) }),
      el('td', { textContent: fmtNum(v.coinTotal) }),
      el('td', {}, el('span', { className: 'badge badge-rose', textContent: SEGMENT_LABELS[v.segment] || v.segment })),
      el('td', { className: 'muted', textContent: fmtDateTime(v.lastAt) }),
    ]));
  });
}

async function loadGifters() {
  const catalog = reviewSort('giftCatalogBody');
  const logs = reviewSort('giftLogsBody');
  const q = filterQuery({ search: $('gifterSearch').value.trim(), limit: 25,
    ...reviewSort('giftersTableBody'), catalogSort: catalog.sort, catalogDirection: catalog.direction,
    logsSort: logs.sort, logsDirection: logs.direction, logsPage: state.giftPage });
  const data = await apiGet(`/api/gifters?${q}`);

  const gBody = $('giftersTableBody');
  gBody.innerHTML = '';
  if (!data.gifters.length) {
    gBody.appendChild(el('tr', {}, el('td', { colspan: '6', className: 'empty-state', textContent: 'Belum ada pemberi gift.' })));
  } else {
    data.gifters.forEach((v, idx) => {
      gBody.appendChild(el('tr', {}, [
        el('td', { textContent: String(idx + 1) }),
        el('td', {}, viewerIdentity(v)),
        el('td', {}, el('strong', { textContent: fmtNum(v.coinTotal) })),
        el('td', { textContent: fmtNum(v.giftQty) }),
        el('td', { textContent: fmtNum(v.giftEvents) }),
        el('td', { className: 'muted', textContent: fmtDateTime(v.lastAt) }),
      ]));
    });
  }

  const cBody = $('giftCatalogBody');
  cBody.innerHTML = '';
  if (!data.catalog.length) {
    cBody.appendChild(el('tr', {}, el('td', { colspan: '6', className: 'empty-state', textContent: 'Belum ada jenis gift.' })));
  } else {
    for (const item of data.catalog) {
      cBody.appendChild(el('tr', {}, [
        el('td', {}, el('strong', { textContent: item.giftName })),
        el('td', { textContent: fmtNum(item.txCount) }),
        el('td', {}, el('strong', { textContent: fmtNum(item.maxCoinsEach) })),
        el('td', { textContent: fmtNum(item.totalQty) }),
        el('td', { textContent: fmtNum(item.uniqueSenders) }),
        el('td', {}, el('strong', { textContent: fmtNum(item.totalCoins) })),
      ]));
    }
  }

  const pagination = data.logPagination;
  state.giftPage = pagination.page;
  $('giftPageInfo').textContent = `Halaman ${fmtNum(pagination.page)} dari ${fmtNum(pagination.pages)} · ${fmtNum(pagination.total)} transaksi`;
  $('giftPagePrev').disabled = pagination.page <= 1;
  $('giftPageNext').disabled = pagination.page >= pagination.pages;
  const lBody = $('giftLogsBody');
  lBody.innerHTML = '';
  if (!data.logs.length) {
    lBody.appendChild(el('tr', {}, el('td', { colspan: '7', className: 'empty-state', textContent: 'Belum ada transaksi gift.' })));
  } else {
    for (const log of data.logs) {
      lBody.appendChild(el('tr', {}, [
        el('td', { className: 'muted', textContent: fmtDateTime(log.at) }),
        el('td', {}, viewerIdentity(log)),
        el('td', { textContent: log.giftName }),
        el('td', { textContent: fmtNum(log.count) }),
        el('td', { textContent: fmtNum(log.coinsEach) }),
        el('td', {}, el('strong', { textContent: fmtNum(log.totalCoins) })),
        el('td', { textContent: fmtNum(log.frequency) }),
      ]));
    }
  }
}

async function loadViewers() {
  const q = filterQuery({
    search: $('viewerSearch').value.trim(),
    segment: $('viewerSegmentFilter').value,
    ...reviewSort('viewersTableBody'),
    limit: 25,
  });
  const data = await apiGet(`/api/viewers?${q}`);
  const tbody = $('viewersTableBody');
  tbody.innerHTML = '';
  if (!data.viewers.length) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: '11', className: 'empty-state', textContent: 'Tidak ada penonton yang cocok dengan filter.' })));
    return;
  }

  for (const v of data.viewers) {
    const segBadge = el('span', {
      className: v.giftEvents > 0 ? 'badge badge-amber' : v.totalInteractions > 0 ? 'badge badge-cyan' : 'badge badge-muted',
      textContent: SEGMENT_LABELS[v.segment] || v.segment,
    });
    const statusBadge = el('span', {
      className: v.isReturning ? 'badge badge-emerald' : 'badge badge-muted',
      textContent: v.isReturning ? 'Kembali' : 'Baru',
    });
    tbody.appendChild(el('tr', {}, [
      el('td', {}, viewerIdentity(v)),
      el('td', { className: 'muted', textContent: v.noId || '—' }),
      el('td', {}, segBadge),
      el('td', {}, statusBadge),
      el('td', { textContent: fmtNum(v.totalSessionsAll) }),
      el('td', {}, el('strong', { textContent: fmtNum(v.totalInteractions) })),
      el('td', { textContent: fmtNum(v.chatCount) }),
      el('td', { textContent: fmtNum(v.likeTotal) }),
      el('td', { textContent: fmtNum(v.giftQty) }),
      el('td', { textContent: fmtNum(v.coinTotal) }),
      el('td', { className: 'muted', textContent: fmtDateTime(v.lastAt) }),
    ]));
  }
}

async function refreshAll() {
  updateExportLinks();
  const version = ++state.refreshVersion;
  const analytics = await apiGet(`/api/analytics?${filterQuery()}`);
  if (version !== state.refreshVersion) return;
  renderAnalytics(analytics);

  await Promise.all([
    state.review ? loadSummaries() : Promise.resolve(),
    state.activeTab === 'chats' ? loadChats() : Promise.resolve(),
    state.activeTab === 'likes' ? loadLikers() : Promise.resolve(),
    state.activeTab === 'gifts' ? loadGifters() : Promise.resolve(),
    state.activeTab === 'viewers' ? loadViewers() : Promise.resolve(),
  ]);
}

async function refreshStateAndData() {
  const st = await apiGet('/api/state');
  state.activeSessionId = st.activeSessionId;
  state.sessions = st.sessions || [];
  state.accounts = st.accounts || [];
  renderAccounts();
  state.live = st.live;
  state.diagnostics = st.diagnostics;

  renderLiveBadge(st.live);
  if (state.review) {
    await loadSessionOptions();
    renderDiagnostics(st.diagnostics);
  }
  await refreshAll();
}

async function triggerSummary(selectId) {
  const provider = $(selectId).value;
  try {
    showToast('Menyusun rangkuman percakapan...');
    const res = await apiPost('/api/summaries/generate', {
      sessionId: state.sessionId,
      mode: state.mode,
      account: state.account,
      provider,
    });
    await loadSummaries();
    if (res.note) showToast(res.note, Boolean(res.fallbackUsed));
    else showToast(`Rangkuman selesai (${res.summary.provider}).`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function setupTabs() {
  for (const btn of document.querySelectorAll('.tab')) {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.tab;
      state.activeTab = target;
      for (const b of document.querySelectorAll('.tab')) {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      }
      for (const panel of document.querySelectorAll('.tab-panel')) {
        panel.classList.toggle('active', panel.id === `tab-${target}`);
      }
      try {
        if (target === 'chats') await loadChats();
        if (target === 'likes') await loadLikers();
        if (target === 'gifts') await loadGifters();
        if (target === 'viewers') await loadViewers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}

function debounce(fn, ms = 220) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function connectSse() {
  const badge = $('sseBadge');
  const es = new EventSource('/api/stream');

  es.addEventListener('ready', async () => {
    state.streamReady = true;
    try {
      await refreshStateAndData();
      document.body.classList.remove('awaiting-live');
    } catch {
      if (!state.review) document.body.classList.add('awaiting-live');
    }
    badge.textContent = 'Real-time';
    badge.className = 'badge badge-emerald';
  });

  es.addEventListener('update', async (evt) => {
    try {
      const data = JSON.parse(evt.data);
      if (data.diagnostics) {
        state.diagnostics = data.diagnostics;
        if (state.review) renderDiagnostics(data.diagnostics);
      }
      if (!state.refreshTimer) state.refreshTimer = setTimeout(() => {
        state.refreshTimer = null;
        refreshAll().catch(() => {});
      }, 1000);
    } catch {
      // ignore transient parse error
    }
  });

  es.addEventListener('sessions', (evt) => {
    try {
      const data = JSON.parse(evt.data);
      state.sessions = data.sessions || [];
      state.accounts = data.accounts || state.accounts;
      renderAccounts();
      state.activeSessionId = data.activeSessionId;
      if (state.review) loadSessionOptions().catch(() => {});
    } catch {
      // ignore
    }
  });

  es.addEventListener('live-status', (evt) => {
    try {
      state.live = JSON.parse(evt.data);
      renderLiveBadge(state.live);
      if (!state.review) awaitRefreshLive();
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    state.streamReady = false;
    if (!state.review) {
      document.body.classList.add('awaiting-live');
      $('viewNotice').textContent = 'Koneksi pembaruan dashboard terputus. Menunggu koneksi kembali.';
    }
    badge.textContent = 'Reconnecting';
    badge.className = 'badge badge-amber';
  };
}

function awaitRefreshLive() {
  refreshAll().catch(() => {});
}

function bindEvents() {
  $('btnReview').addEventListener('click', () => {
    setReview(!state.review);
    refreshStateAndData().catch((err) => showToast(err.message, true));
  });
  $('filterMode').addEventListener('change', async (e) => {
    state.mode = e.target.value;
    state.sessionId = 'all';
    await loadSessionOptions();
    await refreshAll();
  });

  $('filterAccount').addEventListener('change', async (e) => {
    state.account = e.target.value;
    state.sessionId = 'all';
    await loadSessionOptions();
    await refreshAll();
  });

  $('filterSession').addEventListener('change', async (e) => {
    state.sessionId = e.target.value;
    await refreshAll();
  });

  $('btnQuickSummary').addEventListener('click', () => triggerSummary('quickSummaryProvider'));
  $('btnGenerateSummary').addEventListener('click', () => triggerSummary('summaryProvider'));

  $('chatSearch').addEventListener('input', debounce(() => loadChats().catch((e) => showToast(e.message, true))));
  $('chatQuestionsOnly').addEventListener('change', () => loadChats().catch((e) => showToast(e.message, true)));
  $('likerSearch').addEventListener('input', debounce(() => loadLikers().catch((e) => showToast(e.message, true))));
  const reloadGiftPage = () => loadGifters().catch((e) => showToast(e.message, true));
  $('giftPagePrev').addEventListener('click', () => { state.giftPage = Math.max(1, state.giftPage - 1); reloadGiftPage(); });
  $('giftPageNext').addEventListener('click', () => { state.giftPage++; reloadGiftPage(); });
  document.addEventListener('gift-log-sort', () => { state.giftPage = 1; });
  $('gifterSearch').addEventListener('input', debounce(() => { state.giftPage = 1; reloadGiftPage(); }));
  $('viewerSearch').addEventListener('input', debounce(() => loadViewers().catch((e) => showToast(e.message, true))));
  $('viewerSegmentFilter').addEventListener('change', () => loadViewers().catch((e) => showToast(e.message, true)));

  $('liveConnectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('liveUsername').value.trim();
    if (!username) return showToast('Isi username TikTok terlebih dahulu.', true);
    try {
      const res = await apiPost('/api/live/connect', { username });
      await refreshStateAndData();
      showToast(res.live?.message || 'Status koneksi diperbarui.');
    } catch (err) {
      showToast(err.message, true);
      await refreshStateAndData().catch(() => {});
    }
  });

  $('btnLiveDisconnect').addEventListener('click', async () => {
    try {
      const res = await apiPost('/api/live/disconnect', {});
      state.live = res.live;
      renderLiveBadge(res.live);
      if (!state.review) awaitRefreshLive();
      showToast('Koneksi TikTok LIVE diputus.');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btnBackupDb').addEventListener('click', async () => {
    try {
      const res = await apiPost('/api/backup', {});
      showToast(`Backup berhasil: ${res.backup.fileName} (${fmtNum(res.backup.bytes)} byte)`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

async function init() {
  setReview(false);
  setupTabs();
  setupReviewSorting({ chats: loadChats, likes: loadLikers, gifts: loadGifters, viewers: loadViewers },
    err => showToast(err.message, true));
  bindEvents();
  connectSse();
  try {
    await refreshStateAndData();
  } catch (err) {
    showToast(`Gagal memuat data awal: ${err.message}`, true);
  }
}

init();
