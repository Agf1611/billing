# Backup, update dan pemulihan

Jalankan perintah sebagai pengguna Linux yang sama dengan pemilik aplikasi/PM2. Path contoh /opt/billing-rtrw. Sesuaikan jika instalasi memakai direktori atau nama proses lain.

## Pemeriksaan harian

```bash
cd /opt/billing-rtrw
pm2 status
curl --fail http://127.0.0.1:3001/health
pm2 logs billing-rtrw --lines 50 --nostream
df -h /opt/billing-rtrw
```

/health membuktikan proses HTTP berjalan, bukan seluruh integrasi sudah siap. Pantau juga kegagalan job, pembayaran, koneksi router dan usia backup.

## Backup konsisten

Gunakan jendela pemeliharaan singkat. Hentikan aplikasi agar database SQLite dan berkas WAL tidak berubah saat disalin. Cadangan berisi kredensial serta data pelanggan: simpan privat dan enkripsi jika dipindahkan ke layanan lain.

```bash
cd /opt/billing-rtrw
umask 077
backup="$HOME/billing-backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup"
pm2 stop billing-rtrw
git rev-parse HEAD > "$backup/source-commit.txt"
files=(settings.local.json database)
for item in .env data auth_info_baileys public/uploads; do
  if [ -e "$item" ]; then files+=("$item"); fi
done
tar -czf "$backup/runtime.tar.gz" -- "${files[@]}"
sha256sum "$backup/runtime.tar.gz" > "$backup/runtime.tar.gz.sha256"
pm2 restart billing-rtrw --update-env
curl --fail http://127.0.0.1:3001/health
```

Jalankan berurutan dan hentikan jika salah satu langkah gagal. Jika backup gagal, periksa ruang/izin dan buat ulang cadangan sebelum pembaruan. Simpan satu salinan di lokasi lain dan lakukan latihan restore. Auto backup di menu aplikasi membantu, tetapi arsip lengkap konfigurasi/media tetap dibutuhkan untuk pemindahan server.

## Update GitHub

Baca catatan rilis dan uji versi baru pada salinan terpisah. Jalankan update hanya ketika pelanggan/staf mengetahui jendela pemeliharaan. Source tracked harus bersih; konfigurasi dan data runtime tetap di luar Git.

```bash
cd /opt/billing-rtrw
bash update.sh
```

Updater ini hanya menerima fast-forward pada branch saat ini, menolak perubahan lokal, menghentikan PM2, mencadangkan runtime, memperbarui source/dependensi, menjalankan doctor dan memeriksa /health. Jika gagal, aplikasi dihentikan dan path cadangan ditampilkan. Tidak ada penimpaan otomatis database lama ke atas data baru.

Nama PM2 yang digunakan updater adalah billing-rtrw, sesuai panduan instalasi. Jalankan tanpa sudo agar HOME, kepemilikan berkas, dan daftar proses PM2 sesuai akun pemasang. Jika Anda memakai konfigurasi multi-instance, lakukan prosedur pemeliharaan sendiri; updater standar ini untuk satu instance.

## Pemulihan

1. Hentikan billing-rtrw. Jangan menyalakan aplikasi lama dan baru terhadap database yang sama.
2. Simpan kondisi yang gagal sebagai salinan privat sebelum restore.
3. Periksa checksum backup dengan sha256sum -c PATH_BACKUP/runtime.tar.gz.sha256.
4. Dapatkan source pada commit yang dicatat dalam source-commit.txt/previous-commit.txt. Paling aman siapkan direktori baru milik pengguna aplikasi, bukan menimpa direktori yang masih aktif.
5. Jalankan npm ci --omit=dev pada source versi tersebut.
6. Ekstrak runtime.tar.gz ke root source baru; pastikan settings.local.json dan .env berizin 600 serta seluruh runtime dapat ditulis pengguna aplikasi. Jangan jalankan npm run setup pada konfigurasi hasil restore.
7. Jalankan npm run doctor lalu npm start melalui port lokal yang belum dipakai. Periksa login, jumlah pelanggan/invoice, lampiran dan /health. SQLite dapat diperiksa dengan PRAGMA integrity_check melalui better-sqlite3.
8. Sesuaikan direktori PM2 ke source pemulihan, jalankan satu proses saja, lalu uji domain HTTPS.

Memulihkan database berarti kembali ke waktu backup. Transaksi setelah waktu tersebut harus direkonsiliasi, termasuk callback gateway, pembayaran manual, antrean pesan dan perubahan akun router. Jangan memulihkan data tanpa menilai transaksi yang terjadi setelah backup.

## Sesudah reboot server

Pastikan pm2 startup sudah dipasang untuk pengguna aplikasi dan pm2 save sudah dilakukan. Uji reboot pada jendela pemeliharaan Anda. Verifikasi PM2, Nginx, /health dan koneksi integrasi setelah server menyala. Pengujian container tidak membuktikan systemd/reboot VPS sudah dikonfigurasi.
