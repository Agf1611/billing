#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname,'..');
let failed = false;
function check(name, run) { try { run(); console.log('OK ' + name); } catch(error) { failed = true; console.error('GAGAL ' + name + ': ' + error.message); } }
check('Node.js', () => { if (Number(process.versions.node.split('.')[0]) < 22) throw Error('Gunakan Node.js 24 LTS (minimum 22).'); });
check('Konfigurasi awal', () => {
  const settings={...JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8')),...JSON.parse(fs.readFileSync(path.join(root,'settings.local.json'),'utf8'))};
  require('../config/security').assertCriticalSecuritySettings(settings);
  if(!require('../config/security').isStrongAdminApiKey(settings.admin_api_key))throw Error('API key admin belum aman.');
  if(!Number.isInteger(settings.server_port)||settings.server_port<1024||settings.server_port>65535)throw Error('Port tidak valid.');
  const url=new URL(settings.public_base_url);
  if(!['http:','https:'].includes(url.protocol))throw Error('URL portal tidak valid.');
});
check('SQLite native', () => { const D=require('better-sqlite3'); const db=new D(':memory:'); try { db.prepare('select 1').get(); } finally { db.close(); } });
check('Pengolah gambar native', () => { require('sharp'); });
check('Direktori runtime dapat ditulis', () => {
  for(const name of ['database','data','logs','backups','public/uploads']) {
    const dir=path.join(root,name);fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.accessSync(dir,fs.constants.W_OK);
  }
});
if (!failed) console.log('Pemeriksaan dasar lulus. Koneksi MikroTik, WhatsApp, dan pembayaran perlu diverifikasi setelah konfigurasinya diisi.');
process.exitCode = failed ? 1 : 0;
