# Panduan Instalasi & Penggunaan — TikTok Audience Analytics

Aplikasi lokal berbasis **Node.js + SQLite (`node:sqlite`)** untuk:
1. **Merekam & merangkum semua percakapan (chat)** penonton TikTok LIVE (otomatis offline, Ollama LLM lokal, atau API online OpenAI-compatible).
2. **Menghitung jumlah penonton yang berinteraksi** secara unik (terpisah dari penonton pasif / join saja).
3. **Mendokumentasikan siapa yang memberi like** beserta total like dan aktivitas lainnya.
4. **Mendokumentasikan siapa yang memberi gift**, jenis gift, jumlah (qty), dan total koin (dengan deduplikasi gift combo).
5. **Menganalisa persebaran penonton**: segmen overlap (`Super Fan`, `Chat + Like`, `Like Saja`, `Gifter`, dll.), tingkat keaktifan, distribusi waktu, konsentrasi kontribusi (Pareto top 10%), kata kunci & sentimen percakapan, serta retensi penonton baru vs kembali lintas sesi.


---

## 1. Prasyarat

- **Node.js `>= 22.13.0`** (wajib karena memakai modul bawaan `node:sqlite` tanpa kompilasi native).
- Browser modern (Chrome, Edge, Firefox) untuk membuka dashboard lokal.
- *(Opsional)* Paket [`tiktok-live-connector`](https://www.npmjs.com/package/tiktok-live-connector) hanya jika ingin terhubung ke siaran TikTok LIVE sungguhan.
- *(Opsional)* **Ollama** (LLM offline lokal) atau API key **OpenAI-compatible** jika ingin memakai rangkuman berbasis AI generatif.

Cek versi Node.js Anda:
```powershell
node -v
```

---

## 2. Instalasi & Menjalankan

Buka terminal di folder proyek `d:\Project\tiktok\tiktok-audience-analytics`:

```powershell
# Menjalankan tes otomatis (tidak butuh npm install untuk mode lokal)
npm test

# Menjalankan server dashboard lokal
npm start
```

Lalu buka browser di:
```
http://127.0.0.1:3000
```

> Untuk menghentikan server dengan aman (*graceful shutdown*), tekan `Ctrl + C`.

---

## 3. Daftar Environment Variable

Salin `.env.example` bila ingin menyesuaikan konfigurasi lewat environment variable (jangan pernah menyimpan API key di repositori Git).

| Variabel | Default | Keterangan |
|---|---|---|
| `HOST` | `127.0.0.1` | Alamat bind server lokal (disarankan tetap `127.0.0.1`). |
| `PORT` | `3000` | Port HTTP dashboard lokal. |
| `TIMEZONE` | `Asia/Jakarta` | Zona waktu untuk pengelompokan tanggal sesi (`YYYY-MM-DD`) dan label grafik waktu. |
| `DB_PATH` | `LocalData/analytics.db` | Lokasi file database SQLite. Gunakan `:memory:` untuk pengujian. |
| `BACKUP_DIR` | `backups` | Folder hasil pencadangan SQLite. |
| `TIKTOK_USERNAME` | *(kosong)* | Username TikTok default (opsional). |
| `EULER_API_KEY` | *(kosong)* | API key tanda tangan opsional untuk koneksi TikTok LIVE (jangan commit!). |
| `AI_PROVIDER` | `local` | Penyedia rangkuman: `local` (offline otomatis), `ollama`, atau `openai-compatible`. |
| `AI_BASE_URL` | *(kosong)* | URL server AI (mis. `http://127.0.0.1:11434` untuk Ollama atau `https://api.openai.com/v1`). |
| `AI_API_KEY` | *(kosong)* | API key untuk penyedia `openai-compatible`. |
| `AI_MODEL` | *(kosong)* | Nama model (mis. `llama3.2` untuk Ollama atau `gpt-4o-mini`). |
| `AI_TIMEOUT_MS` | `20000` | Batas waktu panggilan AI sebelum fallback otomatis ke rangkuman lokal. |

Contoh menjalankan di PowerShell dengan **Ollama**:
```powershell
$env:AI_PROVIDER="ollama"
$env:AI_MODEL="llama3.2"
npm start
```

Contoh menjalankan di PowerShell dengan **API OpenAI-compatible**:
```powershell
$env:AI_PROVIDER="openai-compatible"
$env:AI_BASE_URL="https://api.openai.com/v1"
$env:AI_MODEL="gpt-4o-mini"
$env:AI_API_KEY="ISI_API_KEY_ANDA"
npm start
```

---

## 4. Cara Beralih Mode

### A. Tampilan dan Review
Dashboard menampilkan sesi TikTok LIVE aktif secara default. Klik **Aktifkan Review** untuk melihat riwayat tersimpan dan retensi. Pilih mode, akun, dan sesi untuk menyaring data. Sesi tanpa interaksi tidak disimpan.

Nama sesi LIVE menggunakan format `[LIVE] @username (dd-mm-yy:hh-mm-ss)`. Waktu berasal dari koneksi pertama akun ke aplikasi, mengikuti zona waktu konfigurasi. Sesi berikutnya untuk akun yang sama memakai waktu pertama tersebut. Statistik penonton diperbarui per sesi dan per user_id. Review menyimpan cache singkat untuk data aktif serta cache lebih lama untuk sesi selesai.

### B. Koneksi TikTok LIVE
1. Pasang paket opsional terlebih dahulu:
   ```powershell
   npm install tiktok-live-connector
   ```
2. Pastikan akun TikTok yang dituju **sedang aktif siaran langsung (LIVE)**.
3. Buka tab **Kontrol LIVE**, isi username TikTok, lalu klik **Hubungkan LIVE**.
4. Sistem otomatis membuat sesi baru bermode **`live`**, memantau status di panel **Diagnostik Event Masuk**, menangani gift combo (`repeatEnd` + deduplikasi TTL), dan melakukan *reconnect* otomatis dengan *exponential backoff* bila koneksi terputus sementara.

> **Catatan:** Koneksi TikTok LIVE sungguhan belum diuji dalam lingkungan pembuatan ini karena tidak ada akun yang sedang siaran langsung. Uji selalu terlebih dahulu di lingkungan Anda sendiri.

### C. Rangkuman Percakapan (Lokal / Ollama / Online API)
- Di tab **Persebaran** atau **Percakapan & Rangkuman**, pilih penyedia (`Lokal`, `Ollama`, atau `API Online`), lalu klik **Buat & Simpan Rangkuman**.
- Semua komentar penonton diperlakukan sebagai **data tidak tepercaya** (dipisahkan ke `role: "user"` dalam format JSON dengan instruksi keamanan di `role: "system"` untuk mencegah *prompt injection*).
- Jika server AI gagal atau belum aktif, aplikasi otomatis kembali ke **rangkuman lokal** (`local-fallback`) agar laporan tetap bisa digunakan.

---

## 5. Penjelasan Tab & Analitik

| Tab | Fungsi Utama |
|---|---|
| **Persebaran** | KPI utama, donat & bar segmen overlap penonton, tingkat keaktifan, konsentrasi kontribusi Top 10% (Pareto), grafik distribusi aktivitas per waktu, top chatter/liker/gifter, dan rangkuman terbaru. |
| **Percakapan & Rangkuman** | Kata kunci teratas, sentimen obrolan sederhana (positif/netral/kritis/pertanyaan), daftar pertanyaan penonton, riwayat rangkuman tersimpan, dan log chat yang bisa dicari/diekspor CSV/JSON. |
| **Dokumentasi Like** | Daftar peringkat siapa saja yang memberi like, total like, jumlah event tap, interaksi lain (chat/gift), segmen, dan waktu aktif terakhir. |
| **Dokumentasi Gift** | Peringkat pemberi gift, distribusi jenis gift (nama, qty, pengirim unik, total koin), dan riwayat transaksi gift detail. |
| **Direktori Penonton** | Tabel lengkap seluruh penonton dengan filter segmen (`Super Fan`, `Gifter`, `Chatter`, `Liker`, `Kembali`, `Pengamat`), pencarian, dan pengurutan. |
| **Avatar** | Hanya tampil saat LIVE terhubung dan mode Review mati. Bola avatar 25 penonton dengan skor tertinggi memantul dan berubah ukuran sesuai skor. Default poin: 100 per koin gift, 30 per share, 10 per komentar, 1 per like; nilainya dapat diubah dari Kontrol LIVE. Sorotan gift minimal 10 koin tampil di tengah selama 5 detik secara default; durasi bisa diatur dari Kontrol LIVE. Data mengikuti pembaruan SSE. Avatar hilang setelah 15 menit tanpa interaksi sebagai perkiraan penonton sudah pergi. Tombol Overlay memenuhi layar PC dan memakai rasio 9:16 di ponsel. |
| **Kontrol LIVE** | Koneksi LIVE, manajemen sesi, backup database SQLite, dan diagnostik event masuk. |

---

Header dashboard menampilkan nama akun dan username host LIVE, serta foto profil jika disediakan konektor. ID akun tetap dipakai secara internal untuk pencatatan.

## 6. Struktur Database SQLite

Disimpan di `LocalData/analytics.db` (mode WAL, `foreign_keys = ON`):
- `sessions` — metadata sesi (`mode`: `live` atau `practice`, tanggal zona waktu, label, username).
- `viewers` — profil penonton unik (selalu menyimpan nama tampilan terbaru).
- `events` — log terpadu semua event (`chat`, `like`, `gift`, `follow`, `share`, `join`) untuk timeline & perhitungan segmen.
- `chats` — arsip seluruh komentar beserta penanda `is_question`.
- `likes` — arsip setiap batch event like dan jumlahnya.
- `gifts` — arsip transaksi gift lengkap dengan `combo_key` unik per sesi (anti-duplikasi combo).
- `summaries` — riwayat rangkuman percakapan yang pernah dibuat.

Foto profil disimpan sebagai WebP 256×256 di `LocalData/avatars/`. Aplikasi mengisi cache dari avatar yang tersimpan di database saat online, serta menyimpan avatar baru saat event diterima. Cache ini tetap tersedia offline dan tidak ikut Git.

---

## 7. Pencadangan (Backup) & Ekspor Data

- **Backup SQLite (1 klik):** Buka tab **Kontrol LIVE** → klik **Backup SQLite**. Aplikasi menjalankan `VACUUM INTO` sehingga menghasilkan file cadangan konsisten di folder `backups/analytics-backup-<waktu>.db` walau server sedang berjalan.
- **Ekspor CSV / JSON:** Gunakan tombol **CSV** / **JSON** di tiap tab (`chats`, `likers`, `gifters`, `gifts`, `viewers`, atau `analytics` JSON). Ekspor CSV sudah dilengkapi perlindungan terhadap *spreadsheet formula injection* (karakter awal `=`, `+`, `-`, `@`).

---

## 8. Mengatasi Kendala Umum

- **Error `Cannot find module 'node:sqlite'`:** Perbarui Node.js ke versi `>= 22.13.0` (`node -v`).
- **Port `3000` sudah dipakai:** Jalankan dengan port lain, contoh `$env:PORT="3010"; npm start`.
- **Pesan `tiktok-live-connector belum terpasang`:** Jalankan `npm install tiktok-live-connector` jika ingin menarik data LIVE asli.
- **Rangkuman AI menampilkan `local-fallback`:** Pastikan Ollama berjalan di `http://127.0.0.1:11434` (atau `AI_BASE_URL`, `AI_MODEL`, dan `AI_API_KEY` sudah benar untuk API online).
- **Data terasa tercampur antara uji coba dan asli:** Gunakan filter **Mode**, **Nama Akun yang Dipilih**, dan **Sesi** di dashboard Review.
## Inisialisasi database di komputer lain

Setelah mengunduh proyek, jalankan `npm install` lalu `npm start`. Database SQLite dibuat otomatis di `LocalData/analytics.db` jika belum ada. Untuk membuatnya lebih awal, jalankan `npm run db:init`. Database yang sudah ada dipertahankan. Server dan mode terminal memakai database yang sama. Setiap komputer menggunakan file lokalnya sendiri.
