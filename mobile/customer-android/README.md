# SICKAS Pelanggan Android

Proyek native Android untuk portal pelanggan SICKAS/MSS. Aplikasi memakai API yang tersedia di server billing dan menyimpan sesi perangkat secara aman sehingga pelanggan tidak perlu meminta OTP lagi setiap membuka aplikasi.

## Fitur V1

- Login nomor pelanggan + OTP WhatsApp.
- Dashboard memakai WebView hybrid sehingga tampilan dan seluruh fitur selalu sama dengan portal pelanggan web.
- Login dan push tetap native; sesi WebView dibuat memakai tautan sekali pakai berumur singkat.
- Tagihan, inbox, tiket, profil, traffic, paket, pembayaran, upload gambar, dan fitur portal lain mengikuti source web yang sama.
- Bukti/invoice serta pembayaran dibuka pada halaman billing yang sudah ada, supaya tautan pembayaran tetap aman dan sesuai invoice.
- Push notification OneSignal memakai identitas `customer-{id}` yang sama dengan portal pelanggan.

## Server yang wajib dideploy

Deploy perubahan backend bersama proyek ini. Saat aplikasi Node dijalankan, migration `20260827_003_customer_mobile_app` membuat tabel OTP dan token mobile secara otomatis.

API yang digunakan aplikasi berada di bawah `/customer/app/`:

- `POST /customer/app/auth/request-otp`
- `POST /customer/app/auth/verify-otp`
- `GET /customer/app/dashboard`
- `GET /customer/app/invoices`
- `GET /customer/app/notifications`
- `GET/POST /customer/app/tickets`

Alamat default API ada di `app/src/main/res/values/strings.xml` (`https://pay.sickas.web.id/`). Ubah hanya bila domain billing berubah.

## OneSignal Android

`ONESIGNAL_APP_ID` sudah memakai App ID OneSignal yang digunakan portal. Supaya push benar-benar masuk ke APK Android, tambahkan platform Android di OneSignal dan konfigurasi Firebase Cloud Messaging (FCM) untuk aplikasi ID `id.web.sickas.pelanggan`. Jangan menyimpan REST API key OneSignal di aplikasi Android.

## Build APK debug

Gunakan JDK 17 dan Android SDK, lalu jalankan dari folder ini:

```powershell
./gradlew :app:assembleDebug
```

APK hasil build berada di:

```text
app/build/outputs/apk/debug/app-debug.apk
```

APK debug hanya untuk pengujian internal. Sebelum dibagikan ke seluruh pelanggan, buat keystore rilis dan build varian `release` dengan tanda tangan milik perusahaan.
