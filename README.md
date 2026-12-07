# Safe Core Occupational Health

Web monitoring Occupational Health untuk PT TBP dan PT GPS: kotak P3K (penggunaan, inspeksi, permintaan isi ulang), risiko kelelahan (Fatigue), dan Wellness Program. Berjalan di Cloudflare Workers tanpa database eksternal.

- Halaman karyawan: `https://coreoh.safecoreoh.workers.dev/`
- Halaman admin: `https://coreoh.safecoreoh.workers.dev/dashboard` (login)

## Isi repositori

| File | Fungsi |
|---|---|
| `index.html` | Halaman karyawan (Wellness Program, P3K, Risiko Kelelahan) |
| `dashboard.html` | Dashboard admin (P3K, Fatigue, Wellness) |
| `worker.js` | Worker Cloudflare: keamanan, sinkron data, kelas Durable Object `SyncStore` |
| `wrangler.jsonc` | Konfigurasi deploy (assets, Durable Object, KV lama, pembatas laju) |
| `.assetsignore` | Daftar file yang tidak diunggah sebagai aset publik |

> Nama file harus persis `.assetsignore` (dengan titik di depan, tanpa `.txt`). Di Windows aktifkan "Hidden items" agar terlihat.

## Cara kerja

1. Data disimpan di browser (localStorage) dan disinkronkan ke cloud lewat `/api/sync-all` setiap 30 detik, saat tab dibuka kembali, dan saat online kembali.
2. Di cloud, semua data masuk ke satu Durable Object (SQLite) yang memproses permintaan satu per satu, sehingga dua orang yang menyimpan bersamaan tidak saling menimpa.
3. Data dikirim sebagai selisih (tambah/ubah/hapus), jadi data yang dihapus benar-benar terhapus di semua perangkat.
4. Hanya kunci `p3k_*`, `sc_boxes`, dan `sc_employee_url` yang disinkronkan. Draft, akun login, dan pengaturan tampilan tidak.
5. Data lama di KV (`DB_MONITORING`) disalin otomatis sekali ke Durable Object. KV tidak dihapus dan berfungsi sebagai cadangan.

## Keamanan

- `/dashboard*` dikunci Basic Auth (`ADMIN_USER` dan `ADMIN_PASS`).
- `/api/sync-all` hanya menerima permintaan yang membawa:
  - header `X-SC-Key` yang cocok dengan secret `EMPLOYEE_KEY` (Kode Akses karyawan), atau
  - login admin dari situs sendiri.
- Percobaan kode salah dibatasi 20 per menit per IP. Baca dibatasi 600 per menit dan tulis 150 per menit per IP (ubah di `wrangler.jsonc`).
- File internal (`worker.js`, `wrangler.jsonc`, dan sejenisnya) dijawab 404.
- Kode Akses adalah kode bersama, bukan akun per orang. Jika bocor, ganti nilai `EMPLOYEE_KEY`; semua perangkat otomatis diminta memasukkan kode baru.

## Secret yang wajib diset

Cloudflare: Workers → `coreoh` → Settings → Variables and Secrets (tipe Secret), atau lewat terminal:

```
npx wrangler secret put ADMIN_USER
npx wrangler secret put ADMIN_PASS
npx wrangler secret put EMPLOYEE_KEY
```

Gunakan `EMPLOYEE_KEY` yang panjang dan acak (minimal 16 karakter). Jangan menulis nilai secret di repo ini. Jika `EMPLOYEE_KEY` belum diset, akses karyawan ke API tertutup. Jika `ADMIN_USER` atau `ADMIN_PASS` belum diset, dashboard selalu menjawab 401.

## Deploy

1. Commit dan push ke GitHub. Cloudflare membangun dan men-deploy otomatis.
2. Migrasi Durable Object (`SyncStore`) berjalan otomatis lewat `wrangler.jsonc`.
3. Setelah deploy, tes:
   - `/dashboard` meminta login.
   - `/worker.js` menjawab 404.
   - `/api/sync-all` dibuka langsung di tab baru menjawab 403.
   - Di `index.html`, browser menanyakan Kode Akses, lalu data muncul di dashboard.

Jika deploy gagal karena `ratelimits`, perbarui wrangler atau hapus blok `ratelimits` (kode tetap berjalan tanpa pembatas laju).

## Cadangan otomatis

- Setiap hari pukul **03.00 WIB** (Cron Trigger `0 20 * * *` UTC), worker menyalin seluruh data ke KV `DB_MONITORING` dengan awalan `bak:`. Cadangan disimpan **14 hari**, lalu terhapus otomatis (ubah `HARI_SIMPAN` di `worker.js`).
- Kelola di `https://coreoh.safecoreoh.workers.dev/dashboard/cadangan` (login admin):
  - **Buat cadangan sekarang** (manual).
  - **Unduh**: simpan salinan cadangan sebagai file JSON di perangkatmu.
  - **Pulihkan**: kembalikan data ke tanggal tertentu. Sebelum menimpa, sistem membuat cadangan pengaman (`...-praHHMM`) sehingga pemulihan bisa dibatalkan.
- Cadangan memulihkan kunci data yang ada di cadangan itu; kunci lain yang ada sekarang dibiarkan.
- Cadangan tidak berisi foto Wellness (lihat bagian Foto Wellness).
- Cadangan ada di akun Cloudflare yang sama. Untuk perlindungan terhadap penghapusan akun atau worker, unduh cadangan secara berkala dan simpan di tempat lain.
- Cron Trigger dan KV tersedia di paket gratis. Jika data banyak berisi foto, pantau pemakaian KV (batas gratis 1 GB) dan perkecil `HARI_SIMPAN` bila perlu.

## Foto Wellness (unduh dan hapus)

Foto Strava dan selfie disimpan di dalam data peserta, sehingga paling cepat membesarkan penyimpanan. Kelola di `https://coreoh.safecoreoh.workers.dev/dashboard/foto` (login admin):

- **Unduh ZIP per bulan:** berisi semua foto bulan itu dan `daftar.csv` (perusahaan, NIK, nama, tanggal, jarak, durasi, nama file foto). Foto diambil bertahap sehingga aman di HP.
- **Hapus foto lama:** menghapus **hanya foto** yang lebih lama dari N hari (minimal 7). Data peserta, jarak, dan durasi tetap ada, dan record ditandai `fotoDihapus`. Tidak bisa dibatalkan, jadi unduh dulu.
- **Hapus otomatis:** centang dan simpan; setiap hari 03.00 WIB foto yang lebih lama dari N hari dihapus. Bawaannya nonaktif sampai diaktifkan admin. Saran: 60 hari.
- **Cadangan tidak menyertakan foto**, supaya cadangan kecil. Saat memulihkan cadangan, foto yang masih ada di data sekarang tidak ikut terhapus.

## Aturan Wellness Program

- **Pendaftaran:** tanggal 1–5 setiap bulan, tutup otomatis setelah tanggal 5. Tanggal 6 pertandingan berjalan. Admin tidak terkena batas ini.
- **Laporan aktivitas:** jarak dan durasi, disertai screenshot Strava dan foto selfie.
- **Penilaian:** total kilometer dalam satu bulan; jika sama, durasi total yang lebih singkat menang. Perusahaan tidak berpengaruh.
- **Pemenang per bulan:**
  - Pria 40 tahun ke atas: 1 orang
  - Pria di bawah 40 tahun: 1 orang
  - Wanita (semua umur): 1 orang
  - Peringkat Teratas: 2 orang dari semua jenis kelamin dan umur
- **Satu orang hanya menang di satu kategori.** Juara tiga kategori diambil lebih dulu, lalu Peringkat Teratas diisi peserta lain dengan kilometer tertinggi.
- Pemenang muncul di dashboard dan di halaman utama setiap akhir bulan. Selama bulan berjalan yang tampil adalah pemimpin sementara.

## Pemecahan masalah

| Gejala | Kemungkinan penyebab |
|---|---|
| Dashboard selalu "Akses Ditolak" | `ADMIN_USER` / `ADMIN_PASS` belum diset |
| Data tidak tersimpan ke cloud, konsol menampilkan 403 | `EMPLOYEE_KEY` belum diset, atau kode di browser salah |
| Konsol menampilkan 429 | Terkena pembatas laju; klien mencoba lagi otomatis setelah 15 detik |
| `/worker.js` atau `/wrangler.jsonc` bisa dibuka | `.assetsignore` belum terpasang dengan nama yang benar |
| Data lama tidak muncul setelah deploy | Migrasi KV gagal; periksa binding `DB_MONITORING` di `wrangler.jsonc` |
| Daftar cadangan kosong | Cron belum berjalan (tunggu 03.00 WIB) atau tekan "Buat cadangan sekarang" |

## Catatan

- Durable Object SQLite tersedia di paket gratis Cloudflare, dengan batas pemakaian harian.
- Satu nilai data dibatasi 24 MB. Nilai besar dipecah otomatis di penyimpanan.
- Proteksi API memakai kode bersama dan pembatas laju. Untuk jejak per orang, pertimbangkan Cloudflare Access (login email).
