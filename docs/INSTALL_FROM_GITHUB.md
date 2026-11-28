# Instalasi Billing SICKAS dari awal

Panduan berlaku untuk snapshot rilis yang menyediakan perintah setup, doctor, dan test:install. Jika perintah tersebut tidak ditemukan, source yang diambil belum merupakan rilis ini. Gunakan URL/branch/tag yang dicantumkan pemilik rilis.

## 1. Siapkan server

Target panduan: Ubuntu 24.04 LTS x86_64. Gunakan akun Linux biasa dengan akses sudo, bukan proses aplikasi sebagai root. Pastikan DNS/internet server berfungsi dan waktu sistem benar.

```bash
sudo apt update
sudo apt install -y ca-certificates curl gnupg git build-essential python3 pkg-config
sudo timedatectl set-timezone Asia/Jakarta
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --batch --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main' | sudo tee /etc/apt/sources.list.d/nodesource.list
sudo apt update
sudo apt install -y nodejs
node --version
npm --version
git --version
```

Node harus v24.x. Repository NodeSource berasal dari penyedia NodeSource; jangan mengganti URL ke sumber yang tidak dikenal.

## 2. Ambil source rilis

Contoh berikut menggunakan repositori asal. Pastikan pemilik sudah mengunggah snapshot ini sebelum menggunakan perintah clone. Repositori privat membutuhkan akses GitHub Anda sendiri.

```bash
sudo install -d -o "$USER" -g "$(id -gn)" /opt/billing-rtrw
git clone https://github.com/Agf1611/billing.git /opt/billing-rtrw
cd /opt/billing-rtrw
# Jika pemilik menyediakan branch/tag rilis, checkout ref tersebut di sini.
npm ci --omit=dev --no-audit --no-fund
```

Gunakan npm ci agar versi dependensi mengikuti package-lock.json. Jangan menyalin node_modules dari Windows atau arsitektur lain. Paket native SQLite dan sharp dipasang untuk mesin tujuan. Jangan menjalankan npm dengan sudo di direktori aplikasi.

## 3. Konfigurasi awal

```bash
cp .env.example .env
chmod 600 .env
npm run setup
npm run doctor
```

Jawab pertanyaan setup:

- Username admin: pilih sendiri, minimal 3 karakter.
- Password: minimal 12 karakter; input tidak ditampilkan. Simpan di pengelola password.
- Port: 3001 jika belum dipakai.
- URL awal: http://localhost:3001 jika pengujian memakai SSH tunnel.
- Bind: 127.0.0.1 untuk server di belakang Nginx.

Jangan menyalin settings.local.json, .env, atau database operator lain. Setup tidak menimpa settings.local.json yang sudah ada. Jika perlu perubahan berikutnya, gunakan Pengaturan Admin. Mode otomatis untuk CI dijelaskan di bagian akhir.

.env.example mengaktifkan worker penagihan untuk satu instalasi mandiri. Hal ini diperlukan karena source juga mendukung pemasangan khusus dengan dua instance. Jangan menjalankan dua proses aplikasi terhadap database yang sama.

## 4. Tes pertama

```bash
npm start
```

Dari terminal SSH kedua:

```bash
curl --fail http://127.0.0.1:3001/health
```

Hasil harus JSON dengan status ok. Dari laptop, buka terminal dan buat tunnel (ganti USER dan IP_SERVER):

```bash
ssh -L 3001:127.0.0.1:3001 USER@IP_SERVER
```

Buka http://localhost:3001/admin/login di browser laptop. Login menggunakan akun yang baru dibuat. Dashboard harus terbuka dan daftar pelanggan awal harus kosong. Setelah selesai, hentikan proses tes dengan Ctrl+C pada terminal npm start.

Jika URL setup memakai HTTPS tetapi pengujian masih HTTP, cookie login tidak dikirim. Selesaikan HTTPS dulu atau gunakan URL HTTP lokal selama tes awal; jangan menonaktifkan perlindungan cookie untuk domain HTTPS.

## 5. Jalankan dengan PM2

```bash
sudo npm install -g pm2@6
cd /opt/billing-rtrw
pm2 start npm --name billing-rtrw -- start
pm2 save
pm2 startup
```

Jalankan persis perintah tambahan yang ditampilkan pm2 startup, lalu pm2 save lagi. PM2 dijalankan sebagai pengguna yang sama dengan pemilik aplikasi. Jangan membuat instance kedua melalui pm2 start app-customer.js.

```bash
pm2 status
pm2 logs billing-rtrw --lines 50
curl --fail http://127.0.0.1:3001/health
```

## 6. Domain dan HTTPS

Siapkan A record domain milik Anda ke IP server. Jika AAAA digunakan, pastikan IPv6 server berfungsi. Port 80/443 harus dapat diakses. Ganti seluruh billing.example.com di contoh dengan domain Anda.

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo nano /etc/nginx/sites-available/billing-rtrw
```

Isi konfigurasi:

```nginx
server {
    listen 80;
    server_name billing.example.com;
    client_max_body_size 10m;
    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 90s;
    }
}
```

Aktifkan dan uji:

```bash
sudo ln -s /etc/nginx/sites-available/billing-rtrw /etc/nginx/sites-enabled/billing-rtrw
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d billing.example.com
sudo certbot renew --dry-run
```

Setelah HTTPS berfungsi, sesuaikan URL dan cookie pada konfigurasi privat (tetap di direktori aplikasi):

```bash
PUBLIC_URL=https://billing.example.com node -e 'const fs=require("fs");const p="settings.local.json";const s=JSON.parse(fs.readFileSync(p));const u=new URL(process.env.PUBLIC_URL);if(u.protocol!=="https:"||u.username||u.password||u.pathname!=="/"||u.search||u.hash)throw Error("URL tidak valid");s.public_base_url=u.origin;s.app_url=u.origin;s.cookie_secure=true;s.trust_proxy="loopback";fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n",{mode:0o600});'
pm2 restart billing-rtrw --update-env
curl --fail https://billing.example.com/health
```

Sekarang login melalui domain HTTPS. Bind aplikasi tetap 127.0.0.1; Nginx yang menerima akses publik. Jika menggunakan firewall, izinkan SSH dan Nginx sesuai jaringan Anda; tidak perlu membuka port database atau 3001 ke internet.

## 7. Pengisian operasional

Isi identitas operator, kontak dan zona layanan. Tambahkan satu paket dan satu akun pelanggan uji milik Anda. Lanjutkan integrasi satu per satu menurut INTEGRATIONS.md. Jangan langsung mengaktifkan reminder/isolir dan pengiriman massal sebelum data serta jadwal diperiksa.

Portal: /admin/login, /customer/login, /tech/login, /agent/login, /collector/login, /sales/login. Akun staf dibuat dari admin; instalasi tidak berisi akun staf atau pelanggan bawaan.

## Masalah umum

| Gejala | Pemeriksaan / perbaikan |
|---|---|
| npm ci gagal karena lock berbeda | Ambil package.json dan package-lock.json dari commit rilis yang sama. Jangan menghapus lock agar instalasi tampak berhasil. |
| better-sqlite3/sharp gagal | Cek Node/arsitektur; pasang build-essential python3 pkg-config; npm ci ulang pada mesin tujuan. |
| Permission denied | Pastikan direktori dimiliki akun pemasang. Gunakan chown khusus /opt/billing-rtrw; jangan chmod 777. |
| Gagal mengunduh package | Cek DNS, waktu, koneksi npmjs.org, github.com dan cdn.sheetjs.com. Jangan mematikan pemeriksaan TLS. |
| Setup menolak konfigurasi lama | Ini perlindungan data. Gunakan pengaturan yang sudah ada; jangan menghapus file privat agar bisa menjalankan setup ulang. |
| Login kembali ke halaman awal | Cek public_base_url, HTTPS, cookie_secure, trust_proxy, dan akses dengan host yang sama. |
| Port dipakai | ss -ltnp; hentikan proses tes sebelumnya atau pilih port kosong. Source memiliki fallback port +1000; cek log dan perbaiki konflik sebelum produksi. |
| 502 Nginx | Cek pm2 logs, /health lokal dan kecocokan proxy_pass dengan port konfigurasi. |
| QR WhatsApp belum muncul | WhatsApp default nonaktif; isi konfigurasi/provider dan aktifkan terlebih dahulu. |
| Penagihan tidak berjalan | Cek .env BILLING_BACKGROUND_WORKER=1 dan restart PM2; pastikan hanya satu instance per database. |

## Setup otomatis untuk CI

Gunakan variabel lingkungan BILLING_SETUP_ADMIN_USERNAME, BILLING_SETUP_ADMIN_PASSWORD, BILLING_SETUP_PORT, BILLING_SETUP_HOST, BILLING_SETUP_URL lalu jalankan npm run setup -- --non-interactive. Simpan password sebagai secret CI, jangan sebagai argumen command line atau file source. Setup menolak username, password, port atau URL yang tidak valid.

Pengujian instalasi baru: npm run test:install. Pengujian memakai direktori sementara, password acak dan database sementara, lalu memeriksa startup, login, CSRF, tujuh halaman dan restart.
