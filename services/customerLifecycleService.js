'use strict';

const db = require('../config/database');

function ensureSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_lifecycle (
      customer_id INTEGER PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      suspended_since TEXT, verified INTEGER NOT NULL DEFAULT 0,
      defer_until TEXT, note TEXT NOT NULL DEFAULT '',
      inactive_at TEXT, inactive_reason TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT '', updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS customer_lifecycle_events (
      id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL,
      action TEXT NOT NULL, actor TEXT NOT NULL, details TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TRIGGER IF NOT EXISTS customer_lifecycle_status_update
    AFTER UPDATE OF status ON customers WHEN COALESCE(OLD.status,'') != COALESCE(NEW.status,'')
    BEGIN
      INSERT INTO customer_lifecycle(customer_id,suspended_since,verified)
        VALUES(NEW.id,CASE WHEN NEW.status='suspended' THEN CURRENT_TIMESTAMP END,1)
      ON CONFLICT(customer_id) DO UPDATE SET
        suspended_since=CASE WHEN NEW.status='suspended' THEN CURRENT_TIMESTAMP WHEN NEW.status='inactive' THEN customer_lifecycle.suspended_since ELSE NULL END,
        verified=1, defer_until=NULL,
        inactive_at=CASE WHEN NEW.status='inactive' THEN CURRENT_TIMESTAMP ELSE NULL END,
        inactive_reason=CASE WHEN NEW.status='inactive' THEN 'manual' ELSE '' END,
        updated_at=CURRENT_TIMESTAMP;
      INSERT INTO customer_lifecycle_events(customer_id,action,actor,details)
        VALUES(NEW.id,'status_changed','Sistem',COALESCE(OLD.status,'') || ' → ' || COALESCE(NEW.status,''));
    END;
    CREATE TRIGGER IF NOT EXISTS customer_lifecycle_status_insert AFTER INSERT ON customers
    BEGIN
      INSERT OR IGNORE INTO customer_lifecycle(customer_id,suspended_since,verified)
      VALUES(NEW.id,CASE WHEN NEW.status='suspended' THEN CURRENT_TIMESTAMP END,1);
    END;
    INSERT OR IGNORE INTO customer_lifecycle(customer_id,verified)
      SELECT id,0 FROM customers WHERE status='suspended';
  `);
}

function list(now = new Date()) {
  return db.prepare(`
    SELECT c.id,c.name,c.pppoe_username,c.status,l.*,
      CAST(julianday(?) - julianday(l.suspended_since) AS INTEGER) AS suspended_days,
      datetime(?) > datetime(l.suspended_since,'+3 months') AS inactive_due,
      datetime(?) >= datetime(l.suspended_since,'+3 months','-7 days') AS inactive_soon
    FROM customers c JOIN customer_lifecycle l ON l.customer_id=c.id
    WHERE c.status='suspended' OR (c.status='inactive' AND l.inactive_reason='long_suspension')
    ORDER BY CASE WHEN c.status='suspended' THEN 0 ELSE 1 END,
      l.suspended_since IS NOT NULL, l.suspended_since, c.name
  `).all(now.toISOString(),now.toISOString(),now.toISOString()).map((row) => ({ ...row,
    deferred: Boolean(row.defer_until && new Date(row.defer_until) > now),
    stage: row.status === 'inactive' ? 'Nonaktif karena isolir lama'
      : !row.verified || !row.suspended_since ? 'Verifikasi tanggal isolir'
      : row.inactive_due ? 'Siap nonaktif' : row.inactive_soon ? 'Mendekati nonaktif'
      : row.suspended_days >= 30 ? 'Perlu tindak lanjut' : 'Isolir'
  }));
}

function saveReview(id, input, actor = 'Admin', now = new Date()) {
  const customer = db.prepare('SELECT status FROM customers WHERE id=?').get(id);
  if (!customer || customer.status !== 'suspended') throw new Error('Pelanggan harus berstatus isolir.');
  const note = String(input.note || '').trim().slice(0,500);
  if (!note) throw new Error('Alasan atau hasil tindak lanjut wajib diisi.');
  const date = String(input.suspended_since || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Tanggal awal isolir wajib diisi.');
  const start = new Date(`${date}T00:00:00+07:00`);
  if (!Number.isFinite(start.getTime()) || start.toLocaleDateString('en-CA', {timeZone:'Asia/Jakarta'}) !== date || start > now) throw new Error('Tanggal isolir tidak valid.');
  let deferUntil = null;
  if (input.defer_until) {
    const raw = String(input.defer_until);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('Tanggal penundaan tidak valid.');
    const end = new Date(`${raw}T23:59:59+07:00`);
    if (!Number.isFinite(end.getTime()) || end.toLocaleDateString('en-CA', {timeZone:'Asia/Jakarta'}) !== raw || end <= now) throw new Error('Tanggal penundaan tidak valid atau sudah lewat.');
    deferUntil = end.toISOString();
  }
  db.transaction(() => {
    db.prepare(`INSERT INTO customer_lifecycle(customer_id,suspended_since,verified,defer_until,note,updated_by)
      VALUES(?,?,1,?,?,?) ON CONFLICT(customer_id) DO UPDATE SET
      suspended_since=excluded.suspended_since,verified=1,defer_until=excluded.defer_until,
      note=excluded.note,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
      .run(id,start.toISOString(),deferUntil,note,actor);
    db.prepare('INSERT INTO customer_lifecycle_events(customer_id,action,actor,details) VALUES(?,?,?,?)')
      .run(id,'review',actor,JSON.stringify({ since:start.toISOString(),deferUntil,note }));
  })();
}

function processDue(now = new Date()) {
  const customerSvc = require('./customerService');
  const billingSvc = require('./billingService');
  const ops = require('./serviceOrchestratorService');
  let deactivated = 0;
  for (const row of db.prepare(`SELECT e.dedupe_key FROM operational_exceptions e
    JOIN customers c ON c.id=e.customer_id
    WHERE e.source_type='customer_lifecycle' AND e.status IN ('open','acknowledged')
      AND c.status NOT IN ('suspended','inactive')`).all()) {
    ops.resolveExceptionByKey(row.dedupe_key, 'Sistem', 'Pelanggan tidak lagi berstatus isolir.');
  }
  for (const row of list(now)) {
    if (row.status !== 'suspended' || !row.verified || !row.suspended_since) continue;
    const key = `long-suspension:${row.id}`;
    if (row.suspended_days < 30 || row.deferred || customerSvc.getIsolationHoldState(db.prepare('SELECT * FROM customers WHERE id=?').get(row.id),now).active || billingSvc.getPaymentCoverage(row.id,now).covered) {
      ops.resolveExceptionByKey(key, 'Sistem', 'Belum melewati 30 hari, masih ditunda, atau pembayaran sudah mencukupi.');
      continue;
    }
    if (row.inactive_due) {
      db.transaction(() => {
        const result = db.prepare(`UPDATE customers SET status='inactive' WHERE id=? AND status='suspended'
          AND EXISTS(SELECT 1 FROM customer_lifecycle WHERE customer_id=customers.id AND verified=1
          AND datetime(?) > datetime(suspended_since,'+3 months')
          AND (defer_until IS NULL OR datetime(defer_until)<=datetime(?)))`).run(row.id,now.toISOString(),now.toISOString());
        if (!result.changes) return;
        db.prepare("UPDATE customer_lifecycle SET inactive_at=?,inactive_reason='long_suspension',updated_by='Sistem' WHERE customer_id=?")
          .run(now.toISOString(),row.id);
        db.prepare('INSERT INTO customer_lifecycle_events(customer_id,action,actor,details) VALUES(?,?,?,?)')
          .run(row.id,'auto_inactive','Sistem',JSON.stringify({ since:row.suspended_since,days:row.suspended_days }));
        deactivated++;
      })();
    }
    ops.observeException({dedupeKey:key,sourceType:'customer_lifecycle',sourceId:row.id,customerId:row.id,
      title:row.inactive_due ? 'Pelanggan nonaktif: isolir lebih dari 3 bulan' : 'Tindak lanjut pelanggan isolir lama',
      message:`${row.name}: isolir ${row.suspended_days} hari. ${row.inactive_due ? 'Tinjau kelanjutan layanan dan perangkat pinjaman.' : 'Hubungi pelanggan dan catat keputusan sebelum batas 3 bulan.'}`,
      actionUrl:'/admin/customer-lifecycle'});
  }
  return {deactivated};
}

module.exports = { ensureSchema, list, saveReview, processDue };
