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

## Mode terminal untuk Bodhi Linux dan PC

Setelah `npm ci`, jalankan:

```bash
npm run terminal
```

Gift yang berhasil disimpan tampil otomatis sebagai daftar saat LIVE terhubung, dengan pembaruan sekitar 250 ms. Setiap baris memuat username, nama tampilan, nama gift, jumlah, dan koin. Contohnya `@andi | Andi | Rose x5 | 5 koin`. Statistik ringkas tampil setiap 20 detik. Jika terjadi lonjakan lebih dari 200 gift dalam satu interval, sisanya tetap tersimpan di database dan dapat diperiksa melalui dashboard.

Pilih menu dengan angka lalu tekan Enter. Hubungkan akun saat sedang LIVE, pantau chat, lihat statistik, daftar like/gift, rangkuman lokal, atau pilih riwayat sesi. Pada menu pantau chat, tekan Enter untuk kembali. Maksimal 10 chat baru ditampilkan setiap 5 detik. Semua interaksi yang diterima tetap diproses oleh mesin penyimpanan. Pilih 0 atau tekan Ctrl+C untuk keluar.

Dashboard PC tetap tersedia melalui `npm start`. Mode terminal tidak membuka browser atau port HTTP. Pada komputer yang sama, kedua mode memakai database default yang sama sehingga riwayat dapat dibaca bergantian. Jalankan satu mode saja pada satu waktu. Setiap komputer memiliki salinan repositori dan database lokalnya sendiri. Database tidak ikut Git. Jangan menyinkronkan file database aktif antarperangkat.

Untuk lokasi database lain, atur `DB_PATH` sebelum menjalankan aplikasi. Di Linux contohnya:

```bash
DB_PATH=LocalData/netbook.db npm run terminal
```

Node.js minimal 22.13.0 tetap diperlukan untuk SQLite bawaan. Rangkuman terminal memakai metode lokal dan tidak memerlukan Ollama. Pada netbook RAM 2 GB, tutup aplikasi lain saat merekam. Penggunaan RAM bergantung pada banyaknya data dan belum diukur di netbook Anda.

## Database terpisah di setiap komputer

Saat pertama dijalankan, aplikasi membuat `LocalData/analytics.db` beserta tabelnya secara otomatis. Perintah `npm run db:init` dapat dijalankan lebih awal dan tetap dapat digunakan jika database sudah ada. Server dan mode terminal memakai database yang sama. Setiap komputer menyimpan database miliknya sendiri. Folder `LocalData/` dan backup dikecualikan dari Git.

Foto profil yang tersedia di event LIVE diunduh saat online, diperkecil menjadi WebP 256×256, lalu disimpan di `LocalData/avatars/`. Foto yang sudah tersimpan tetap tampil saat aplikasi digunakan offline. Avatar lama yang URL-nya sudah tidak tersedia tidak dapat diambil ulang tanpa koneksi.

Untuk lokasi lain, atur variabel lingkungan `DB_PATH` sebelum menjalankan aplikasi. Gunakan lokasi lokal yang tidak disinkronkan jika data harus tetap berada di komputer tersebut.

## Dokumentasi Lengkap

Lihat [GUIDE.md](GUIDE.md) untuk prasyarat, daftar environment variable, cara menghubungkan TikTok LIVE dan menggunakan AI rangkuman (Ollama & OpenAI-compatible), struktur database SQLite, backup, ekspor CSV/JSON, dan pemecahan masalah.
