# Verifikasi snapshot publik Billing SICKAS

Diselesaikan untuk persiapan distribusi pada 29 November 2026. Hasil di bawah berasal dari pengujian lokal/container. Status workflow setelah publikasi tersedia pada tab Actions repositori GitHub.

## Lingkungan yang benar-benar diuji

Container Linux x86_64 berbasis Debian Bookworm pada host Ubuntu 24.04, tanpa database, kredensial atau sesi WhatsApp produksi. Tidak ada port container yang dibuka ke publik. Instalasi dependensi dilakukan dari package-lock.json menggunakan npm ci --omit=dev.

| Runtime | npm | Instalasi produksi | QA | Regresi billing | Fresh install |
|---|---|---|---|---|---|
| Node.js 24.22.3 | 11.19.1 | Lulus | Lulus | Lulus | Lulus |
| Node.js 22.23.5 | 10.9.9 | Lulus | Lulus | Lulus | Lulus |

## Perilaku yang dibuktikan

- Start melalui npm ditolak jika setup belum dilakukan.
- Username, password, port, URL dan alamat bind yang tidak valid ditolak sebelum file konfigurasi dibuat.
- Password admin tersimpan sebagai hash scrypt; secret internal acak; berkas privat berizin 0600 pada Linux.
- Setup ulang menolak menimpa konfigurasi. Doctor lulus sesudah setup.
- Migrasi dapat membuat database dari kosong. PRAGMA integrity_check menghasilkan ok. Tidak ada pelanggan, router atau invoice bawaan.
- Tujuh halaman HTTP 200: admin, pelanggan, teknisi, agen, kolektor, sales dan halaman unduh.
- Login admin dengan password pilihan pemasang berhasil. Password bawaan admin/admin123 ditolak. POST dengan CSRF salah menghasilkan HTTP 403.
- Health check dan restart lulus; migrasi tidak membuat tabel ganda saat restart.
- Telegram teks dan multipart/media diuji terhadap server HTTP localhost dengan token fiktif. Tidak ada pesan dikirim ke Telegram/WhatsApp sungguhan. API Telegram lama tetap dipakai; transport request diarahkan ke fork Cypress yang dipelihara melalui npm overrides.
- Skrip update diuji dengan repo Git lokal dan PM2/npm/HTTP simulasi: fast-forward, backup 0600, runtime tetap utuh, penolakan source kotor, serta penolakan remote yang melacak konfigurasi privat. Ini belum merupakan uji update pada PM2 produksi.
- 15 blok perintah Bash pada panduan dan update.sh lolos bash -n. Perintah perubahan URL privat juga diperiksa menghasilkan JSON valid.

## Keamanan distribusi

- Export menggunakan daftar folder/berkas source yang diizinkan; riwayat .git lama, database, sesi, upload, backup, file deploy, APK dan signing key tidak disalin.
- Snapshot dibandingkan dengan nilai kredensial dari settings.local.json dan .env lokal tanpa mencetak nilainya. Audit Git memblokir pola data runtime dan beberapa format token/private key.
- npm audit --omit=dev pada lockfile akhir: 0 info, 0 low, 0 moderate, 0 high, 0 critical pada kedua runtime saat pengujian. Advisori registry dapat berubah; ulangi audit sebelum rilis berikutnya.
- Dependensi dev nodemon tidak dibutuhkan oleh paket distribusi dan tidak disertakan.

## Catatan yang masih berlaku

Static scan bawaan melaporkan 81 peringatan pola lama seperti innerHTML dan URL localhost. Gate branding dan seluruh tes wajib lulus; laporan pola tersebut bukan pemeriksaan XSS lengkap dan tidak disembunyikan. SDK Telegram lama juga mengeluarkan peringatan deprecation terkait content-type pada fixture lampiran; pengiriman fixture berhasil.

Pengujian ini membuktikan pemasangan dasar pada lingkungan di atas, bukan jaminan 100% pada semua server. Belum diuji langsung: apt/PM2/systemd/reboot/sertifikat pada VPS pemasang, ARM/Armbian, Windows sebagai server produksi, MikroTik/OLT/ACS milik pemasang, pengiriman WhatsApp/Telegram nyata, payment gateway nyata, serta restore data pelanggan nyata. Langkah integrasi, backup dan verifikasi manual tersedia di panduan.

## Menjalankan ulang

Gunakan checkout uji yang terpisah dari produksi:

```bash
npm ci --omit=dev --no-audit --no-fund
npm run audit:publish
npm audit --omit=dev
npm run qa
npm run test:billing
npm run test:install
npm run test:update
```

Audit publish memerlukan berkas sudah tercatat/staged di Git. test:install memakai konfigurasi/database sementara dan test:update memakai repo Git serta alat PM2/npm/HTTP simulasi.

## Pemeriksaan tambahan sebelum push ke main

Snapshot terbaru yang menyertakan migrasi network_incident_tasks dan perubahan peta/operasi jaringan diuji ulang pada Node.js 24: npm ci produksi, audit 0 kerentanan, QA, regresi billing, fresh install, updater, network operations, network planning dan network incidents seluruhnya lulus. Workflow GitHub mengulangi pemeriksaan ini pada Node.js 22 dan 24.
