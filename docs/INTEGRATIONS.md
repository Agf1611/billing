# Konfigurasi integrasi setelah instalasi

Instalasi dasar harus lolos doctor, /health, dan login admin sebelum integrasi diaktifkan. Rilis tidak berisi router, akun pelanggan, rekening, token, sesi WhatsApp atau APK milik pemasangan asli.

## Identitas operator dan pelanggan

Isi nama operator, kontak, alamat, logo, area, paket dan harga di admin. Buat satu pelanggan uji milik Anda. Gunakan data fiktif untuk latihan. Periksa periode penagihan, tanggal jatuh tempo dan kebijakan isolir sebelum memasukkan pelanggan sebenarnya. Jangan mengimpor database operator lain.

## MikroTik

1. Siapkan jalur dari server billing ke IP pengelolaan router, idealnya jaringan privat atau VPN yang Anda kelola. Jangan membuka API router bebas ke internet.
2. Buat akun layanan khusus dengan hak minimum yang diperlukan. IP, port API, username dan password dimasukkan melalui menu Router/Pengaturan MikroTik.
3. Cocokkan mode RouterOS 6/7 dengan perangkat. Pastikan firewall router mengizinkan server billing dan rute balik tersedia.
4. Tambahkan router lalu uji koneksi baca. Buat profil PPPoE/hotspot pada router sesuai paket yang akan dijual.
5. Uji satu akun PPPoE dan satu voucher. Pastikan akun dibuat di router yang dipilih, kecepatan/profil benar, pemakaian terbaca, dan aktivasi setelah pembayaran sesuai.
6. Aktifkan isolir otomatis sesudah memeriksa tanggal dan mencobanya pada akun uji.

Secara bawaan tidak ada router atau RADIUS. Jika memakai RADIUS, server RADIUS dan bridge merupakan komponen terpisah yang harus dipasang/dikonfigurasi. Untuk voucher langsung MikroTik, pilih mode native/direct pada pengaturan voucher dan router tujuan; jangan memilih mode RADIUS tanpa infrastrukturnya.

Fitur pengelolaan WireGuard dari aplikasi membutuhkan helper/sudoers khusus. Rilis dasar tidak memberikan sudo ke aplikasi dan tidak memasang helper. Gunakan koneksi router manual terlebih dahulu; pemasangan helper merupakan pekerjaan terpisah yang perlu diperiksa administrator sistem.

## GenieACS dan OLT

GenieACS tidak dipasang oleh npm ci. Isi URL NBI ACS serta kredensial yang benar. Pastikan hanya server billing yang mendapat akses API dan TLS/akses privat berfungsi. Modem harus sudah terdaftar di ACS. Cocokkan username PPPoE/serial modem dengan akun pelanggan sebelum mencoba perubahan SSID, password atau reboot.

Untuk OLT, isi host, vendor, metode akses dan kredensial/SNMP community sesuai perangkat. Periksa satu PON/ONU yang diketahui online dan offline. Mapping vendor dan firmware dapat berbeda, sehingga status/rx optik perlu dibandingkan dengan OLT asli. Integrasi ACS/OLT tidak dianggap siap hanya karena /health aplikasi lulus.

## WhatsApp

Default nonaktif. Pilih provider lokal atau gateway yang didukung, isi konfigurasi melalui admin, lalu aktifkan. Provider lokal memerlukan pemindaian QR oleh pemilik nomor. Sesi lokal disimpan pada auth_info_baileys/ dan tidak boleh ikut Git. Untuk gateway, simpan URL/token di konfigurasi privat.

Uji satu pesan ke nomor milik pemasang sebelum mengaktifkan pengingat/siaran. Jangan mengirim OTP atau pesan ke pelanggan sungguhan dalam tes instalasi. Kebijakan dan kompatibilitas WhatsApp dapat berubah di luar aplikasi. Bila kirim gagal, periksa status sesi, provider, format nomor dan log yang sudah disamarkan.

## Pembayaran

Default integrasi payment gateway nonaktif. Isi rekening manual milik operator sendiri jika digunakan. Untuk gateway yang dipilih:

1. Isi merchant ID, API key/private key, mode sandbox dan secret callback di pengaturan privat.
2. Daftarkan URL callback domain HTTPS Anda sesuai petunjuk gateway/menu aplikasi. Domain harus dapat diakses gateway.
3. Buat invoice uji dan transaksi sandbox. Periksa nominal, biaya, status pending/paid/expired, tanda tangan callback dan pencegahan callback ganda.
4. Pastikan hanya invoice uji yang berubah. Setelah uji sandbox lulus, isi kredensial produksi dan ulangi transaksi kecil yang Anda setujui.

Jangan menganggap QRIS statis bisa terverifikasi otomatis tanpa sumber notifikasi pembayaran yang sesuai. Sediakan verifikasi admin/manual jika layanan notifikasinya belum dikonfigurasi.

## Aplikasi Android dan push

Default katalog APK kosong agar pengguna instalasi baru tidak diarahkan ke server operator lain. Portal web dapat dipakai dari Android/iPhone. Bila mendistribusikan APK, build release bertanda tangan dengan server milik Anda, periksa checksum/sertifikat dan status debuggable, lalu isi config/customer-download-releases.json. Simpan signing key di luar Git. Konfigurasi OneSignal/push juga harus milik operator sendiri.

## Pemeriksaan sebelum operasional

Buktikan satu alur lengkap: pelanggan uji -> invoice -> pembayaran uji -> status lunas -> akun router aktif -> pesan uji. Periksa tanggal, timezone, satu worker penagihan per database, backup dan pemulihannya. Setelah itu baru masukkan data/aktifkan otomasi bertahap.
