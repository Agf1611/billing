const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const migrations = require('./migrations');

function checksumMigration(migration) {
  return crypto.createHash('sha256')
    .update(`${migration.id}\n${migration.description || ''}\n${migration.sql || ''}`)
    .digest('hex');
}

function ensureMigrationTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      description TEXT DEFAULT '',
      checksum TEXT NOT NULL,
      execution_ms INTEGER NOT NULL DEFAULT 0,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function createPreMigrationBackup(db, dbPath) {
  if (process.env.BILLING_SKIP_MIGRATION_BACKUP === '1') return null;
  if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) return null;
  const backupDir = path.join(path.dirname(dbPath), 'migration-backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `pre-migration-${stamp}.db`);
  const escaped = backupPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);

  const backups = fs.readdirSync(backupDir)
    .filter((name) => /^pre-migration-.*\.db$/i.test(name))
    .map((name) => ({ name, full: path.join(backupDir, name), mtime: fs.statSync(path.join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  backups.slice(10).forEach((entry) => {
    try { fs.unlinkSync(entry.full); } catch (_) {}
  });
  return backupPath;
}

function runMigrations(db, { dbPath = '' } = {}) {
  ensureMigrationTable(db);
  const appliedRows = db.prepare('SELECT id, checksum FROM schema_migrations').all();
  const applied = new Map(appliedRows.map((row) => [row.id, row.checksum]));

  for (const migration of migrations) {
    const expected = checksumMigration(migration);
    const acceptedChecksums = new Set([expected, ...(migration.acceptedChecksums || [])]);
    if (applied.has(migration.id) && !acceptedChecksums.has(applied.get(migration.id))) {
      throw new Error(`Checksum migration berubah setelah diterapkan: ${migration.id}`);
    }
  }

  const pending = migrations.filter((migration) => !applied.has(migration.id));
  if (!pending.length) return { applied: [], backupPath: null };
  const backupPath = createPreMigrationBackup(db, dbPath);
  const appliedNow = [];

  for (const migration of pending) {
    const startedAt = Date.now();
    const checksum = checksumMigration(migration);
    const apply = db.transaction(() => {
      db.exec(String(migration.sql || ''));
      db.prepare(`
        INSERT INTO schema_migrations (id, description, checksum, execution_ms)
        VALUES (?, ?, ?, ?)
      `).run(migration.id, migration.description || '', checksum, Date.now() - startedAt);
    });
    apply();
    appliedNow.push(migration.id);
  }

  const integrity = db.pragma('integrity_check', { simple: true });
  if (String(integrity || '').toLowerCase() !== 'ok') {
    throw new Error(`Integrity check gagal setelah migration: ${integrity}`);
  }
  return { applied: appliedNow, backupPath };
}

function getMigrationStatus(db) {
  ensureMigrationTable(db);
  const rows = db.prepare('SELECT * FROM schema_migrations ORDER BY applied_at ASC, id ASC').all();
  const applied = new Map(rows.map((row) => [row.id, row]));
  return migrations.map((migration) => ({
    id: migration.id,
    description: migration.description || '',
    checksum: checksumMigration(migration),
    applied: applied.has(migration.id),
    appliedAt: applied.get(migration.id)?.applied_at || null
  }));
}

module.exports = { runMigrations, getMigrationStatus, checksumMigration };
