#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
if [ "$EUID" -eq 0 ]; then echo 'Jalankan sebagai pengguna pemilik aplikasi dan PM2, tanpa sudo.' >&2; exit 1; fi
command -v pm2 >/dev/null
git rev-parse --is-inside-work-tree >/dev/null
if [ -n "$(git status --porcelain)" ]; then echo 'Source Git berubah. Simpan perubahan dahulu; update tidak akan menimpanya.' >&2; exit 1; fi
branch="$(git branch --show-current)"
if [ -z "$branch" ]; then echo 'Checkout branch rilis dahulu; HEAD sedang detached.' >&2; exit 1; fi
git fetch origin "$branch"
if git ls-tree -r --name-only "origin/$branch" | grep -vFx '.env.example' | grep -E '^(settings\.local\.json($|\.)|\.env($|\.)|database/|data/|logs/|backups/|auth_info_baileys[^/]*/|public/uploads/)' >/dev/null; then
  echo 'Update ditolak: branch tujuan melacak konfigurasi privat atau data runtime.' >&2
  exit 1
fi
git merge-base --is-ancestor HEAD "origin/$branch" || { echo 'Branch bercabang. Perlu pemeriksaan manual.' >&2; exit 1; }
if [ "$(git rev-parse HEAD)" = "$(git rev-parse "origin/$branch")" ]; then echo 'Source sudah terbaru.'; exit 0; fi
pm2 describe billing-rtrw >/dev/null
umask 077
backup="backups/update-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup"
git rev-parse HEAD > "$backup/previous-commit.txt"
pm2 stop billing-rtrw
trap 'echo "Update gagal. Aplikasi dihentikan untuk mencegah operasi pada versi yang belum terverifikasi. Cadangan: $backup" >&2; pm2 stop billing-rtrw >/dev/null 2>&1 || true' ERR
files=(settings.local.json database)
for item in .env data auth_info_baileys public/uploads; do [ ! -e "$item" ] || files+=("$item"); done
tar -czf "$backup/runtime.tar.gz" -- "${files[@]}"
git merge --ff-only "origin/$branch"
npm ci --omit=dev --no-audit --no-fund
npm run doctor
pm2 restart billing-rtrw --update-env
port="$(node -p "require('./settings.local.json').server_port || 3001")"
healthy=0
for attempt in {1..30}; do
  if curl --max-time 2 -fsS "http://127.0.0.1:$port/health" >/dev/null; then healthy=1; break; fi
  sleep 1
done
[ "$healthy" -eq 1 ]
trap - ERR
pm2 save
echo "Update dan health check berhasil. Cadangan privat: $backup"
