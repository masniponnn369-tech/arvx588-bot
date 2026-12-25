# ARVX 588 Bot (Revisi Bersih & Auto-Update Library)

Bot WhatsApp grup berbasis `@whiskeysockets/baileys` yang sudah dibersihkan dari bug logika, celah keamanan, serta seluruh fitur berita WA. Fitur berita diganti dengan **auto-update otomatis seluruh library** melalui `updater.js` dari npm registry dan repositori GitHub resmi pembuatnya.

## Persiapan & Instalasi

1. Salin `.env.example` menjadi `.env` lalu isi nilainya:
   - `BOT_NUMBER` (nomor bot tanpa `+`)
   - `OWNER_NUMBER` (nomor owner tanpa `+`)
   - `PREFIX` (default `.`)
   - `USE_PAIRING_CODE` (`true` atau `false`)
   - `CHANNEL_JID` (opsional)
2. Atur konfigurasi grup, threshold, dan jadwal auto-update di `config.yml`.
3. Pasang dependensi terbaru:
   ```bash
   npm install
   ```
4. Verifikasi sintaksis & konfigurasi:
   ```bash
   npm run check
   ```
5. Jalankan bot:
   ```bash
   npm start
   ```

## Auto-Update Library

- Otomatis berjalan di latar belakang sesuai `auto_update` di `config.yml` (`enabled`, `check_interval_minutes`, `auto_install`, `auto_restart`, `check_git_repo`, `repo_url`, `branch`, `notify_owner`).
- Perintah manual via WhatsApp:
  - `.lib` — melihat seluruh library yang dipakai beserta versi terpasang dan situs resminya.
  - `.cekupdate` (Owner) — mengecek pembaruan seluruh library saat ini.
  - `.update` (Owner) — memasang pembaruan seluruh library dan memverifikasi sintaksis.
- Perintah manual via terminal:
  ```bash
  npm run update
  ```
