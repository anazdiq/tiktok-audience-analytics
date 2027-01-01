import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createApp } from '../server.js';
import { loadConfig } from '../lib/config.js';
import { computeAnalytics } from '../lib/engine.js';
import { buildLocalSummary } from '../lib/summarizer.js';

// Keep remote chat text from controlling the terminal.
export function plainText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

function printRows(rows, render) {
  if (!rows.length) return console.log('Belum ada data.');
  for (const row of rows) console.log(render(row));
}

export async function runTerminal() {
  const config = loadConfig();
  const giftQueue = [];
  let omittedGifts = 0;
  const app = createApp({
    config,
    avatarCacheEnabled: false,
    onLiveGift: (gift) => {
      if (giftQueue.length < 200) giftQueue.push(gift);
      else omittedGifts += 1;
    },
  });
  const rl = createInterface({ input: stdin, output: stdout });
  const abort = new AbortController();
  rl.on('SIGINT', () => abort.abort());
  rl.on('close', () => abort.abort());
  let selectedSession = null;
  let currentPrompt = '';
  const ask = (prompt) => {
    currentPrompt = prompt;
    return rl.question(prompt, { signal: abort.signal });
  };
  const filter = () => {
    if (selectedSession !== null) return { sessionId: String(selectedSession) };
    const live = app.getLiveFilter();
    if (live.sessionId !== 'none') return live;
    const latest = app.store.listSessions({ limit: 1 })[0];
    return { sessionId: latest ? String(latest.id) : 'none' };
  };
  const chatLine = (c) => `@${plainText(c.uniqueId || c.name)}: ${plainText(c.text)}`;
  const number = (n) => Number(n || 0).toLocaleString('id-ID');
  function restorePrompt() {
    if (stdout.isTTY && !abort.signal.aborted) {
      rl.setPrompt(currentPrompt);
      rl.prompt(true);
    }
  }

  // Gift notifications come from saved events and do not require database polling.
  const giftTimer = setInterval(() => {
    if (!giftQueue.length && !omittedGifts) return;
    console.log('\nGIFT LIVE');
    for (const gift of giftQueue.splice(0)) {
      console.log(`@${plainText(gift.uniqueId || gift.name)} | ${plainText(gift.name)} | ${plainText(gift.giftName)} x${number(gift.count)} | ${number(gift.totalCoins)} koin`);
    }
    if (omittedGifts) {
      console.log(`${number(omittedGifts)} gift tambahan tersimpan di riwayat.`);
      omittedGifts = 0;
    }
    restorePrompt();
  }, 250);

  const statsTimer = setInterval(() => {
    const live = app.getLiveFilter();
    if (live.sessionId === 'none') return;
    try {
      const t = app.store.getSessionPulse(Number(live.sessionId));
      if (!t) return;
      console.log(`\n[20 detik] Penonton ${number(t.viewers)} | Chat ${number(t.chats)} | Like ${number(t.likes)} | Gift ${number(t.gifts)} | Koin ${number(t.coins)}`);
      restorePrompt();
    } catch (err) {
      console.log(plainText(err.message));
    }
  }, 20000);

  async function monitor() {
    if (app.liveAdapter.getStatus().state !== 'connected') {
      console.log('Hubungkan LIVE terlebih dahulu.');
      return;
    }
    let lastId = null;
    function showNew() {
      const liveFilter = app.getLiveFilter();
      const state = app.liveAdapter.getStatus().state;
      if (state !== 'connected') {
        console.log(`Status LIVE: ${state}`);
        return;
      }
      const rows = app.store.listChats(liveFilter, { limit: 10 }).reverse();
      const fresh = lastId === null ? rows : rows.filter(c => c.id > lastId);
      for (const c of fresh) console.log(chatLine(c));
      if (rows.length) lastId = rows.at(-1).id;
    }
    console.log('Chat terbaru (maksimal 10 per pembaruan). Tekan Enter untuk kembali.');
    showNew();
    const timer = setInterval(() => {
      try { showNew(); } catch (err) { console.log(plainText(err.message)); }
    }, 5000);
    try { await ask(''); } finally { clearInterval(timer); }
  }
  console.log('TikTok Audience Analytics - Mode Terminal');
  console.log(`Database: ${config.dbPath}`);
  console.log('Gift tampil otomatis saat LIVE terhubung. Statistik diperbarui setiap 20 detik.');
  try {
    while (!abort.signal.aborted) {
      const status = app.liveAdapter.getStatus();
      console.log(`\nLIVE: ${status.state} ${status.username ? '@' + plainText(status.username) : ''}`);
      console.log(`Sesi baca: ${selectedSession ?? 'otomatis'}`);
      console.log('1. Hubungkan LIVE\n2. Pantau chat LIVE\n3. Statistik sesi\n4. Like teratas\n5. Gift teratas\n6. Rangkuman lokal\n7. Riwayat / pilih sesi\n8. Putuskan LIVE\n0. Keluar');
      const choice = (await ask('Pilihan: ')).trim();
      try {
        if (choice === '0') break;
        if (choice === '1') {
          const username = (await ask('Username TikTok: ')).trim();
          const result = await app.connectLive(username);
          console.log(plainText(result.ok ? result.live.message : result.error));
          if (result.ok) selectedSession = null;
          else if (result.live?.state === 'reconnecting') console.log('Aplikasi akan mencoba lagi. Pilih 8 untuk membatalkan.');
        } else if (choice === '2') {
          await monitor();
        } else if (choice === '3') {
          const t = computeAnalytics(app.store, config, filter()).totals;
          console.log(`Penonton terdeteksi: ${number(t.totalViewersSeen)}\nBerinteraksi: ${number(t.interactingViewers)}\nChat: ${number(t.chatCount)}\nLike: ${number(t.totalLikes)}\nGift: ${number(t.totalGiftQty)}\nKoin: ${number(t.totalCoins)}`);
        } else if (choice === '4') {
          printRows(app.store.listLikers(filter(), { limit: 20, sort: 'likeTotal' }).likers,
            r => `@${plainText(r.uniqueId || r.name)} — ${number(r.likeTotal)} like`);
        } else if (choice === '5') {
          printRows(app.store.listGifters(filter(), { limit: 20, sort: 'coinTotal' }).gifters,
            r => `@${plainText(r.uniqueId || r.name)} — ${number(r.giftQty)} gift, ${number(r.coinTotal)} koin`);
        } else if (choice === '6') {
          const f = filter();
          const analytics = computeAnalytics(app.store, config, f);
          const chats = app.store.listChats(f, { limit: config.limits?.maxSummaryComments ?? 150 });
          console.log(buildLocalSummary(analytics, chats, config).split('\n').map(plainText).join('\n'));
        } else if (choice === '7') {
          printRows(app.store.listSessions({ limit: 20 }),
            s => `#${s.id} ${plainText(s.label)} (${plainText(s.mode)})`);
          const input = (await ask('ID sesi, atau a untuk otomatis: ')).trim();
          if (input === 'a') selectedSession = null;
          else if (/^\d+$/.test(input) && app.store.getSession(Number(input))) selectedSession = Number(input);
          else console.log('ID sesi tidak ditemukan.');
        } else if (choice === '8') {
          app.disconnectLive();
          console.log('LIVE diputus.');
        } else console.log('Pilihan tidak dikenal.');
      } catch (err) {
        if (abort.signal.aborted) break;
        console.log('Kesalahan:', plainText(err.message));
      }
    }
  } catch (err) {
    if (!abort.signal.aborted) throw err;
  } finally {
    clearInterval(giftTimer);
    clearInterval(statsTimer);
    rl.close();
    app.disconnectLive();
    await app.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runTerminal().catch(err => {
    console.error(plainText(err.message));
    process.exitCode = 1;
  });
}
