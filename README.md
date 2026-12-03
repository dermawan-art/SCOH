# Sistem Monitoring Web

Aplikasi web berbasis *cloud* untuk memantau data, status, dan aktivitas secara *real-time* melalui antarmuka dashboard yang didukung oleh Cloudflare Workers.

## Fitur Utama
- **Antarmuka Monitoring (`index.html`):** Halaman utama untuk menampilkan status dan informasi pemantauan kepada pengguna.
- **Dashboard Kontrol (`dashboard.html`):** Panel visual untuk memantau grafik, riwayat data, dan mengelola pengaturan sistem monitoring.
- **Pemrosesan Data *Real-Time* (`worker.js`):** Skrip *backend* pada Cloudflare Workers untuk menangani permintaan API dan pembaruan data pemantauan.

## Struktur

| Berkas | Fungsi / Keterangan |
| :--- | :--- |
| `index.html` | Halaman utama antarmuka monitoring |
| `dashboard.html` | Halaman panel kontrol dan visualisasi data (*dashboard*) |
| `worker.js` | Skrip *backend* dan API pemrosesan data Cloudflare Workers |
| `wrangler.jsonc` | File konfigurasi *deployment* Cloudflare Wrangler |
| `README.md` | Dokumentasi dan informasi lengkap repositori |

## Teknologi yang Digunakan
- **Frontend:** HTML, CSS, JavaScript
- **Backend & Infrastruktur:** Cloudflare Workers & Wrangler

## Cara Menjalankan & Deploy
1. Pastikan **Node.js** dan **Wrangler CLI** sudah terpasang di perangkat Anda.
2. Jalankan perintah `npx wrangler dev` di terminal untuk menguji sistem monitoring secara lokal.
3. Jalankan perintah `npx wrangler deploy` untuk mengunggah (*deploy*) aplikasi ke Cloudflare agar dapat diakses secara online.

## Cara Update Sistem Monitoring
- **Via GitHub (Otomatis):** Edit atau unggah pembaruan kode langsung ke repositori GitHub ini, lalu lakukan *Commit changes*. Jika repositori sudah terhubung ke Cloudflare, sistem akan otomatis melakukan *build* dan memperbarui tampilan web.
- **Via Terminal (Manual):** Setelah mengubah kode di perangkat lokal, jalankan perintah `npx wrangler deploy` untuk langsung menerapkan pembaruan ke server Cloudflare.

## Riwayat Pembaruan (Otomatis)
<!-- START_COMMITS -->
- **2026-12-03** — Refactor character loading logic on DOMContentLoaded
- **2026-12-03** — Update riwayat perubahan otomatis
- **2026-12-03** — Improve element selection for button and illustration
- **2026-12-03** — Update riwayat perubahan otomatis
- **2026-12-03** — Enhance wellness program with SVG character animations
<!-- END_COMMITS -->

