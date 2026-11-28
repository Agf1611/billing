#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const {
  getCriticalSecurityIssues,
  isStrongAdminApiKey
} = require('../config/security');

const root = path.resolve(__dirname, '..');
const productionMode = process.argv.includes('--production');
const errors = [];
const warnings = [];
const ok = [];

checkNodeVersion();
checkPackageLock();

const publicSettings = readJson('settings.json', true);
const privateSettings = readJson('settings.local.json', productionMode);
const settings = { ...publicSettings, ...privateSettings };

if (productionMode) {
  checkGitWorktree();
  checkSecuritySettings(settings);
  checkPublicUrl(settings);
  checkPaymentGateways(settings);
  checkRuntimeDirectories();
  checkDatabase(settings);
  checkDiskSpace();
}

printResults();
process.exit(errors.length ? 1 : 0);

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) errors.push(`Node.js ${process.versions.node} tidak didukung; gunakan Node.js 20 atau lebih baru.`);
  else ok.push(`Node.js ${process.versions.node}`);
}

function checkPackageLock() {
  const packageJson = readJson('package.json', true);
  const lockJson = readJson('package-lock.json', true);
  if (packageJson.name && lockJson.name && packageJson.name !== lockJson.name) {
    errors.push('package.json dan package-lock.json tidak sinkron.');
    return;
  }
  ok.push('package-lock.json tersedia');
}

function checkGitWorktree() {
  const result = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: root,
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    warnings.push('Status Git tidak dapat diperiksa.');
  } else if (String(result.stdout || '').trim()) {
    errors.push('Source production memiliki perubahan pada file tracked. Deploy hanya dari commit yang bersih.');
  } else {
    ok.push('Git worktree production bersih');
  }
}

function checkSecuritySettings(settings) {
  for (const issue of getCriticalSecurityIssues(settings)) errors.push(issue);
  if (!isStrongAdminApiKey(settings.admin_api_key)) {
    errors.push('admin_api_key masih default atau lebih pendek dari 24 karakter.');
  }
  if (String(settings.admin_username || '').trim().toLowerCase() === 'admin') {
    warnings.push('Username admin masih menggunakan nama umum "admin".');
  }
  if (settings.auto_backup_enabled !== true) {
    warnings.push('auto_backup_enabled belum aktif. Pastikan backup eksternal berjalan sebelum deploy.');
  }
}

function checkPublicUrl(settings) {
  const publicUrl = String(settings.public_base_url || settings.app_url || '').trim();
  if (!publicUrl) {
    warnings.push('public_base_url/app_url belum diatur; link pelanggan dapat memakai host request.');
    return;
  }
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== 'https:') errors.push('public_base_url/app_url production wajib menggunakan HTTPS.');
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      errors.push('public_base_url/app_url production tidak boleh menunjuk ke localhost.');
    }
    if (parsed.protocol === 'https:' && settings.cookie_secure !== true) {
      errors.push('cookie_secure wajib true ketika URL publik menggunakan HTTPS.');
    }
  } catch {
    errors.push('public_base_url/app_url bukan URL yang valid.');
  }
}

function checkPaymentGateways(settings) {
  const requirements = [
    ['tripay_enabled', ['tripay_api_key', 'tripay_private_key', 'tripay_merchant_code']],
    ['midtrans_enabled', ['midtrans_server_key']],
    ['xendit_enabled', ['xendit_api_key', 'xendit_callback_token']],
    ['duitku_enabled', ['duitku_merchant_code', 'duitku_api_key']]
  ];

  for (const [enabledKey, keys] of requirements) {
    if (settings[enabledKey] !== true) continue;
    for (const key of keys) {
      const value = String(settings[key] || '').trim();
      if (!value || /^CHANGE_ME(?:_|$)/i.test(value)) {
        errors.push(`${enabledKey} aktif tetapi ${key} belum valid.`);
      }
    }
  }
}

function checkRuntimeDirectories() {
  for (const relativePath of ['database', 'logs', 'backups', path.join('public', 'uploads')]) {
    const fullPath = path.join(root, relativePath);
    try {
      fs.mkdirSync(fullPath, { recursive: true });
      fs.accessSync(fullPath, fs.constants.R_OK | fs.constants.W_OK);
      ok.push(`${relativePath} dapat ditulis`);
    } catch (error) {
      errors.push(`${relativePath} tidak dapat ditulis: ${error.message}`);
    }
  }
}

function checkDatabase(settings) {
  const configuredPath = String(process.env.BILLING_DB_PATH || settings.database_path || '').trim();
  const dbPath = configuredPath
    ? path.resolve(root, configuredPath)
    : path.join(root, 'database', 'billing.db');
  if (!fs.existsSync(dbPath)) {
    errors.push(`Database production tidak ditemukan: ${dbPath}`);
    return;
  }

  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const quickCheck = String(db.pragma('quick_check', { simple: true }) || '').toLowerCase();
    if (quickCheck !== 'ok') errors.push(`SQLite quick_check gagal: ${quickCheck}`);
    else ok.push('SQLite quick_check: ok');

    const foreignKeyErrors = db.pragma('foreign_key_check');
    if (foreignKeyErrors.length) errors.push(`SQLite menemukan ${foreignKeyErrors.length} pelanggaran foreign key.`);
    else ok.push('SQLite foreign_key_check: ok');

    const migrationTable = db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'
    `).get();
    if (!migrationTable) {
      warnings.push('schema_migrations belum tersedia; startup berikutnya akan menjalankan migrasi awal.');
    } else {
      const applied = new Set(db.prepare('SELECT id FROM schema_migrations').all().map((row) => row.id));
      const expected = require('../config/migrations').map((migration) => migration.id);
      const pending = expected.filter((id) => !applied.has(id));
      if (pending.length) warnings.push(`${pending.length} migrasi belum diterapkan dan akan dijalankan saat startup.`);
      else ok.push('Seluruh migrasi tercatat sudah diterapkan');
    }
  } catch (error) {
    errors.push(`Database tidak lolos pemeriksaan: ${error.message}`);
  } finally {
    if (db) db.close();
  }
}

function checkDiskSpace() {
  if (typeof fs.statfsSync !== 'function') return;
  try {
    const stats = fs.statfsSync(root);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const freeGiB = freeBytes / (1024 ** 3);
    if (freeGiB < 0.5) errors.push(`Ruang disk tersisa hanya ${freeGiB.toFixed(2)} GiB.`);
    else if (freeGiB < 2) warnings.push(`Ruang disk tersisa ${freeGiB.toFixed(2)} GiB; backup dan WAL dapat memenuhi disk.`);
    else ok.push(`Ruang disk tersedia ${freeGiB.toFixed(2)} GiB`);
  } catch (error) {
    warnings.push(`Ruang disk tidak dapat diperiksa: ${error.message}`);
  }
}

function readJson(relativePath, required) {
  const fullPath = path.join(root, relativePath);
  if (!fs.existsSync(fullPath)) {
    if (required) errors.push(`${relativePath} tidak ditemukan.`);
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('root JSON harus object');
    return parsed;
  } catch (error) {
    errors.push(`${relativePath} tidak valid: ${error.message}`);
    return {};
  }
}

function printResults() {
  console.log(`Predeploy check (${productionMode ? 'production' : 'source'}):`);
  for (const item of ok) console.log(`  OK   ${item}`);
  for (const item of warnings) console.warn(`  WARN ${item}`);
  for (const item of errors) console.error(`  FAIL ${item}`);
  console.log(`Hasil: ${errors.length} gagal, ${warnings.length} peringatan.`);
}
