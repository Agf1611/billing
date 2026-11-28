# Persiapan unggah ke GitHub

Paket ini adalah salinan source bersih. Riwayat Git operasional, data pelanggan, database, token, sesi WhatsApp, APK dan signing key tidak disalin.

## Pemeriksaan snapshot

```bash
git status --short
git ls-files
npm run audit:publish
```

Audit memeriksa berkas yang masuk Git; ini bukan jaminan seluruh kemungkinan rahasia dikenali. Periksa perubahan sebelum push, terutama file konfigurasi, URL integrasi, contoh data dan gambar. Jangan pernah git add dari direktori server operasional yang belum dibersihkan.

## Tujuan repositori

Remote workspace asal adalah https://github.com/Agf1611/billing.git. Paket persiapan tidak otomatis melakukan push atau mengganti branch default.

- Untuk repositori baru yang kosong, gunakan source bersih dan riwayat commit baru. Tambahkan remote repositori milik Anda lalu push branch yang dipilih.
- Untuk memperbarui repositori lama, periksa dulu isi dan riwayatnya. Menambahkan .gitignore atau menghapus file dari commit terbaru tidak menghapus rahasia dari commit lama. Rahasia yang pernah terpublikasi perlu dicabut/diganti.
- Gabungkan perubahan melalui branch/review yang sesuai dengan riwayat repo tujuan. Snapshot dengan riwayat baru tidak dapat langsung dijadikan pull request ke riwayat yang tidak berhubungan.
- Jangan force-push atau mengganti riwayat repositori lama tanpa keputusan pemilik.

Pastikan GitHub App/akun Git yang digunakan memiliki akses tulis ke repo tujuan. Jangan menyimpan token pada URL remote atau file source. Gunakan GitHub CLI/credential manager atau SSH key milik Anda.

## Setelah unggah

1. Jalankan workflow Instalasi dan QA pada GitHub Actions. CI menarget Node.js 22 dan 24. Hasil pengujian lokal ada pada VERIFICATION.md; hasil GitHub baru dapat diklaim setelah workflow berjalan.
2. Periksa artefak/arsip rilis beserta SHA256 yang disediakan.
3. Tambahkan tag/release setelah workflow lulus dan petunjuk instalasi sesuai ref yang dibagikan.
4. Coba clone dari GitHub pada server uji yang bersih; pemasang tidak boleh membutuhkan file dari direktori privat pengembang.
5. Baru bagikan tautan kepada pemasang lain. Integrasi jaringan/pembayaran tetap memerlukan kredensial serta pengujian milik masing-masing operator.
