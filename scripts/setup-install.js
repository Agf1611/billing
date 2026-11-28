#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const { hashPassword } = require('../config/passwords');
const { isStrongAdminPassword } = require('../config/security');

async function main() {
  const root = path.resolve(__dirname, '..');
  const file = path.join(root, 'settings.local.json');
  if (fs.existsSync(file)) throw Error('settings.local.json sudah ada. Setup tidak menimpa konfigurasi. Gunakan Pengaturan Admin untuk perubahan.');
  const unattended = process.argv.includes('--non-interactive');
  if (!unattended && !process.stdin.isTTY) throw Error('Jalankan dari terminal interaktif, atau gunakan --non-interactive dengan variabel BILLING_SETUP_* sesuai panduan.');
  let muted = false;
  const output = new Writable({write(chunk, _encoding, done) { if (!muted) process.stdout.write(chunk); done(); }});
  const rl = unattended ? null : readline.createInterface({ input: process.stdin, output, terminal: true });
  const ask = async (label, fallback, secret = false) => {
    if (unattended) return fallback;
    process.stdout.write(label + (fallback && !secret ? ` [${fallback}]` : '') + ': ');
    muted = secret;
    try { const answer=await rl.question(''); return (secret ? answer : answer.trim()) || fallback; }
    finally { muted = false; if (secret) process.stdout.write('\n'); }
  };
  try {
    const username = await ask('Username admin', process.env.BILLING_SETUP_ADMIN_USERNAME || 'administrator');
    const password = await ask('Password admin (minimal 12 karakter)', process.env.BILLING_SETUP_ADMIN_PASSWORD || '', true);
    if (!/^[A-Za-z0-9_.-]{3,64}$/.test(username)) throw Error('Username harus 3–64 huruf, angka, titik, garis bawah, atau tanda hubung.');
    if (!isStrongAdminPassword(password)) throw Error('Password minimal 12 karakter dan tidak boleh memakai password bawaan.');
    if (!unattended && await ask('Ulangi password', '', true) !== password) throw Error('Konfirmasi password tidak sama.');
    const port = Number(await ask('Port aplikasi', process.env.BILLING_SETUP_PORT || '3001'));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Port harus angka 1024–65535.');
    const base = new URL(await ask('URL portal (gunakan HTTPS jika sudah memiliki domain)', process.env.BILLING_SETUP_URL || `http://localhost:${port}`));
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw Error('URL harus origin HTTP/HTTPS tanpa path, kredensial, query, atau fragmen.');
    const host = await ask('Alamat bind (127.0.0.1 untuk Nginx atau SSH tunnel)', process.env.BILLING_SETUP_HOST || '127.0.0.1');
    if (!['127.0.0.1','0.0.0.0','::1'].includes(host)) throw Error('Bind yang didukung: 127.0.0.1, 0.0.0.0, atau ::1.');
    const settings = {
      admin_username: username, admin_password: hashPassword(password),
      session_secret: crypto.randomBytes(32).toString('hex'), admin_api_key: crypto.randomBytes(32).toString('hex'),
      payment_notif_secret: crypto.randomBytes(32).toString('hex'),
      server_host: host, server_port: port, public_base_url: base.origin, app_url: base.origin,
      cookie_secure: base.protocol === 'https:', trust_proxy: 'loopback',
      whatsapp_enabled: false, telegram_enabled: false, admin_self_update_enabled: false
    };
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    for (const dir of ['database','data','logs','backups','public/uploads']) fs.mkdirSync(path.join(root, dir), { recursive:true, mode:0o700 });
    console.log('Setup selesai. Password tersimpan sebagai hash. Jalankan npm run doctor, lalu npm start.');
    console.log('Alamat admin: ' + base.origin + '/admin/login');
  } finally { rl?.close(); }
}
main().catch(error => { console.error('Setup gagal: ' + error.message); process.exitCode = 1; });
