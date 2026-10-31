# Roamwise

Panduan interaktif role Roamer dan hero Tank Mobile Legends, lengkap dengan ruang diskusi komunitas yang disimpan oleh backend Node.js.

## Menjalankan situs

1. Pasang Node.js versi 18 atau lebih baru.
2. Buka terminal di folder proyek ini.
3. Jalankan `node server.js` (atau `npm start` jika npm tersedia).
4. Buka [http://localhost:3000](http://localhost:3000).

Untuk memakai port lain, atur variabel lingkungan `PORT` sebelum menjalankan `npm start`.

Diskusi tersimpan di `data/discussions.json` dan tetap ada setelah server dimulai ulang. Folder `data` tidak ikut tersimpan di Git. Server bawaan ini ditujukan untuk satu proses Node.js; jika situs dipasang ke hosting, gunakan layanan Node.js dengan penyimpanan file yang persisten.
