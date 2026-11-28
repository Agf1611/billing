const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const { logger } = require('../config/logger');

function supportsAutomaticProvision(connectionType) {
  return ['dhcp', 'static', 'hotspot_binding'].includes(String(connectionType || '').trim().toLowerCase());
}

function enqueue(customerId, action = 'provision', { immediate = true } = {}) {
  const customer = db.prepare('SELECT id, customer_type, connection_type FROM customers WHERE id=?').get(Number(customerId));
  if (!customer || customer.customer_type === 'survey' || !supportsAutomaticProvision(customer.connection_type)) return null;
  db.prepare(`
    INSERT INTO network_sync_jobs (customer_id, action, status, attempts, run_at, last_error, updated_at)
    VALUES (?, ?, 'pending', 0, ${immediate ? 'CURRENT_TIMESTAMP' : "datetime('now', '+5 minutes')"}, '', CURRENT_TIMESTAMP)
    ON CONFLICT(customer_id, action) DO UPDATE SET
      status='pending', attempts=0, run_at=excluded.run_at, locked_at=NULL, last_error='', updated_at=CURRENT_TIMESTAMP, completed_at=NULL
  `).run(customer.id, action);
  db.prepare("UPDATE customers SET network_sync_status='pending', network_sync_message='Menunggu sinkronisasi router' WHERE id=?").run(customer.id);
  return true;
}

function buildQueueLimit(customer) {
  const up = Math.max(1, Number(customer.speed_up || 5) || 5);
  const down = Math.max(1, Number(customer.speed_down || 5) || 5);
  return `${up}M/${down}M`;
}

async function provisionCustomer(customerId, { markSynced = true } = {}) {
  const customer = db.prepare(`
    SELECT c.*, p.speed_down, p.speed_up
    FROM customers c LEFT JOIN packages p ON p.id=c.package_id
    WHERE c.id=?
  `).get(Number(customerId));
  if (!customer) throw new Error('Pelanggan tidak ditemukan.');
  if (customer.customer_type === 'survey') return { skipped: true, reason: 'survey' };
  customer.queue_limit = buildQueueLimit(customer);
  const type = String(customer.connection_type || '').toLowerCase();
  if (type === 'dhcp') await mikrotikService.ensureDhcpLeaseCustomer(customer);
  else if (type === 'static') {
    if (!customer.router_id || !customer.static_ip) throw new Error('Router dan IP statis wajib diisi.');
    await mikrotikService.manageStaticIp({
      ip: customer.static_ip,
      name: customer.customer_code || customer.name || customer.id,
      limit: customer.queue_limit,
      isolate: customer.status !== 'active'
    }, customer.router_id);
  } else if (type === 'hotspot_binding') await mikrotikService.ensureHotspotBindingCustomer(customer);
  else return { skipped: true, reason: 'managed-by-existing-flow' };
  if (markSynced) db.prepare(`
    UPDATE customers SET network_sync_status='synced', network_sync_message='', network_synced_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(customer.id);
  return { synced: true };
}

async function processDue(limit = 10) {
  db.prepare(`
    UPDATE network_sync_jobs SET status='retry', locked_at=NULL, run_at=CURRENT_TIMESTAMP,
      last_error='Sinkronisasi dilanjutkan setelah worker terhenti.', updated_at=CURRENT_TIMESTAMP
    WHERE status='processing' AND (locked_at IS NULL OR datetime(locked_at) <= datetime('now', '-15 minutes'))
  `).run();
  const rows = db.prepare(`
    SELECT * FROM network_sync_jobs
    WHERE status IN ('pending', 'retry') AND datetime(run_at) <= datetime('now')
    ORDER BY run_at ASC, id ASC LIMIT ?
  `).all(Math.max(1, Math.min(50, Number(limit) || 10)));
  let completed = 0;
  let failed = 0;
  for (const job of rows) {
    const lockToken = new Date().toISOString();
    const locked = db.prepare(`
      UPDATE network_sync_jobs SET status='processing', locked_at=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status IN ('pending','retry') AND datetime(run_at) <= datetime('now')
    `).run(lockToken, job.id);
    if (!locked.changes) continue;
    try {
      const result = await provisionCustomer(job.customer_id, { markSynced: false });
      const completedJob = db.prepare(`
        UPDATE network_sync_jobs SET status='completed', locked_at=NULL, completed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='processing' AND locked_at=?
      `).run(job.id, lockToken);
      if (!completedJob.changes) continue;
      db.prepare(`UPDATE customers SET network_sync_status=?, network_sync_message='',
        network_synced_at=CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE network_synced_at END WHERE id=?`)
        .run(result.synced ? 'synced' : 'not_applicable', result.synced ? 1 : 0, job.customer_id);
      completed += 1;
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const exhausted = attempts >= Number(job.max_attempts || 8);
      const delayMinutes = Math.min(360, Math.max(2, 2 ** Math.min(attempts, 8)));
      const message = String(error?.message || error || 'Sinkronisasi gagal').slice(0, 500);
      const failedJob = db.prepare(`
        UPDATE network_sync_jobs
        SET status=?, attempts=?, run_at=datetime('now', ?), locked_at=NULL, last_error=?, updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='processing' AND locked_at=?
      `).run(exhausted ? 'failed' : 'retry', attempts, `+${delayMinutes} minutes`, message, job.id, lockToken);
      if (!failedJob.changes) continue;
      db.prepare("UPDATE customers SET network_sync_status=?, network_sync_message=? WHERE id=?")
        .run(exhausted ? 'failed' : 'pending', message, job.customer_id);
      failed += 1;
      logger.warn(`[NetworkSync] Pelanggan ${job.customer_id} gagal: ${message}`);
    }
  }
  return { scanned: rows.length, completed, failed };
}

module.exports = { supportsAutomaticProvision, enqueue, provisionCustomer, processDue };
