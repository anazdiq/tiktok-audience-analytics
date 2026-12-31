# TikTok Audience Analytics

Aplikasi lokal (**Node.js + SQLite bawaan `node:sqlite`**) untuk merangkum percakapan TikTok LIVE, menghitung penonton yang berinteraksi secara unik, mendokumentasikan siapa yang memberi like dan gift, serta menganalisa persebaran penonton secara real-time.

## Mulai Cepat

```powershell
# 1. Instal dependensi
npm install

# 2. Siapkan database lokal (opsional, npm start juga membuatnya otomatis)
npm run db:init

# 3. Jalankan tes otomatis
npm test

# 4. Jalankan dashboard lokal
npm start
```

Buka dashboard di `http://127.0.0.1:3000`.

## Database terpisah di setiap komputer

Saat pertama dijalankan, aplikasi membuat `data/analytics.db` beserta tabelnya secara otomatis. Perintah `npm run db:init` dapat dijalankan lebih awal dan tetap dapat digunakan jika database sudah ada. Setiap komputer menyimpan database miliknya sendiri. File database dan backup dikecualikan dari Git.

Untuk lokasi lain, atur variabel lingkungan `DB_PATH` sebelum menjalankan aplikasi. Gunakan lokasi lokal yang tidak disinkronkan jika data harus tetap berada di komputer tersebut.

## Dokumentasi Lengkap

Lihat [GUIDE.md](GUIDE.md) untuk prasyarat, daftar environment variable, cara menghubungkan TikTok LIVE dan menggunakan AI rangkuman (Ollama & OpenAI-compatible), struktur database SQLite, backup, ekspor CSV/JSON, dan pemecahan masalah.
