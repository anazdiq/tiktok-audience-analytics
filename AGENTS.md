# Instruksi Proyek

## Pemeriksaan terminal sebelum push ke GitHub

- Sebelum commit atau push, bandingkan perubahan dengan jalur terminal di `scripts/terminal.js` serta modul bersama yang dipakainya, terutama `server.js`, `lib/engine.js`, `lib/store.js`, `lib/normalize.js`, konfigurasi, dan dependensi.
- Pastikan perubahan modul bersama tidak mengubah keluaran, alur, jalur database, atau kompatibilitas CLI tanpa sengaja. Perubahan khusus UI sebaiknya tetap berada di lapisan UI/API.
- Selesaikan konflik kompatibilitas yang ditemukan sebelum push, lalu ringkas hasil pemeriksaannya.
