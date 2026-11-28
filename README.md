# Billing SICKAS

Aplikasi billing ISP/RTRWNET berbasis Node.js dan SQLite. Mengelola pelanggan, paket, invoice, pembayaran, voucher, teknisi, agen, kolektor, sales, laporan, serta integrasi MikroTik dan GenieACS.

## Mulai di sini

1. Ikuti [panduan instalasi lengkap](docs/INSTALL_FROM_GITHUB.md), termasuk Node.js, pemasangan, akun admin, Nginx/HTTPS, PM2, dan pemeriksaan hasil.
2. Baca [konfigurasi integrasi](docs/INTEGRATIONS.md) sebelum menyambungkan router, WhatsApp, ACS atau payment gateway.
3. Gunakan [backup, update, dan pemulihan](docs/OPERATIONS.md) untuk pemeliharaan.
4. Lihat [bukti pengujian rilis](docs/VERIFICATION.md) dan [persiapan publikasi](docs/GITHUB_PUBLICATION.md).

## Kebutuhan

- Target utama: Ubuntu 24.04 LTS x86_64, Node.js 24 LTS, Git, Python 3 dan build tools. Node.js 22 juga didaftarkan dalam CI; lihat hasil pengujian aktual pada VERIFICATION.md.
- Rekomendasi operasional awal: 2 vCPU, RAM 2 GB, disk SSD 10 GB kosong. Kebutuhan meningkat sesuai jumlah pelanggan, media, dan integrasi.
- Bukan aplikasi PHP: folder XAMPP tidak diperlukan untuk pemasangan Linux.
- MikroTik/GenieACS/WhatsApp/pembayaran adalah integrasi opsional, membutuhkan konfigurasi dan pengujian milik pemasang.

## Alur instalasi

Setelah menyiapkan sistem dan mendapatkan source rilis yang benar:

```bash
npm ci --omit=dev --no-audit --no-fund
cp .env.example .env
npm run setup
npm run doctor
npm start
```

Setup meminta username, password minimal 12 karakter, URL dan port. Tidak ada password admin bersama untuk pemasangan baru. Password disimpan sebagai hash scrypt; secret internal dibuat acak. Jika konfigurasi sudah ada, setup berhenti tanpa menimpanya.

Akses awal melalui SSH tunnel pada http://localhost:3001/admin/login; langkah lengkap ada di panduan. Bind awal hanya 127.0.0.1. Untuk publik gunakan Nginx dan HTTPS.

## Konfigurasi dan data privat

- settings.json: template publik.
- settings.local.json: konfigurasi lokal privat, izin 0600 pada Linux.
- .env: lingkungan proses; .env.example adalah contoh aman.
- database/, data/, auth_info_baileys/, logs/, backups/, public/uploads/: data runtime, tidak ikut Git.
- config/customer-download-releases.json: katalog APK milik pemasang; default kosong. APK dan kunci penandatanganan tidak dibagikan. Portal web tetap dapat digunakan.

Rilis publik berisi source, bukan database produksi, kredensial, sesi WhatsApp, APK terikat server asli, atau riwayat Git dari mesin operasional.

## Pemeriksaan

```bash
npm run audit:publish  # memeriksa berkas yang ditambahkan ke Git
npm run qa
npm run test:billing
npm run test:install   # database sementara dan konfigurasi sementara
```

Jalankan QA pada checkout pengembangan/CI yang bersih, bukan database produksi. Health check tersedia di /health. Semua modul pembayaran dan jaringan perlu diuji di jaringan pemasang; keberhasilan boot tidak membuktikan integrasi eksternal telah siap.

Lisensi source: [ISC](LICENSE). Identitas/logo dapat diubah melalui pengaturan operator.
