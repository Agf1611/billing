const db = require('../config/database');
const { logger } = require('../config/logger');
const mikrotikService = require('./mikrotikService');
const notificationQueue = require('./notificationQueueService');
const { getSettingsWithCache } = require('../config/settingsManager');
const { isPushAvailable, buildAdminPushExternalId } = require('./pushNotificationService');

const FAILURE_THRESHOLD = 3;
const RECOVERY_THRESHOLD = 2;
const DEFAULT_INTERVAL_MS = 60 * 1000;
let timer = null;
let running = false;

function nowSql(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function safeJson(value, fallback = []) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function normalizeTargets(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  return Array.from(new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))).slice(0, 5);
}

function listUplinks({ enabledOnly = false } = {}) {
  const rows = db.prepare(`
    SELECT u.*, r.name AS router_name,
      f.name AS failover_uplink_name
    FROM isp_uplinks u
    LEFT JOIN routers r ON r.id=u.router_id
    LEFT JOIN isp_uplinks f ON f.id=u.failover_uplink_id
    ${enabledOnly ? 'WHERE u.is_enabled=1' : ''}
    ORDER BY CASE u.role WHEN 'primary' THEN 0 ELSE 1 END, u.id
  `).all();
  return rows.map((row) => ({ ...row, probe_targets: normalizeTargets(safeJson(row.probe_targets_json)) }));
}

function saveUplink(input = {}) {
  const id = Number(input.id || 0) || null;
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Nama jalur ISP wajib diisi.');
  const targets = normalizeTargets(input.probe_targets || input.probe_targets_json);
  if (targets.length < 2) throw new Error('Isi minimal dua target uji yang berbeda.');
  const values = {
    name,
    provider: String(input.provider || '').trim(),
    router_id: Number(input.router_id || 0) || null,
    role: input.role === 'backup' ? 'backup' : 'primary',
    interface_name: String(input.interface_name || '').trim(),
    routing_table: String(input.routing_table || '').trim(),
    probe_targets_json: JSON.stringify(targets),
    is_enabled: input.is_enabled === false || input.is_enabled === 0 || input.is_enabled === '0' ? 0 : 1,
    notify_admin: input.notify_admin === false || input.notify_admin === 0 || input.notify_admin === '0' ? 0 : 1,
    notify_customers: input.notify_customers === true || input.notify_customers === 1 || input.notify_customers === '1' ? 1 : 0,
    failover_enabled: input.failover_enabled === true || input.failover_enabled === 1 || input.failover_enabled === '1' ? 1 : 0,
    failover_uplink_id: Number(input.failover_uplink_id || 0) || null
  };
  if (id) {
    db.prepare(`UPDATE isp_uplinks SET name=@name, provider=@provider, router_id=@router_id, role=@role,
      interface_name=@interface_name, routing_table=@routing_table, probe_targets_json=@probe_targets_json,
      is_enabled=@is_enabled, notify_admin=@notify_admin, notify_customers=@notify_customers,
      failover_enabled=@failover_enabled, failover_uplink_id=@failover_uplink_id, updated_at=CURRENT_TIMESTAMP WHERE id=@id`)
      .run({ ...values, id });
    return id;
  }
  return Number(db.prepare(`INSERT INTO isp_uplinks (name,provider,router_id,role,interface_name,routing_table,
    probe_targets_json,is_enabled,notify_admin,notify_customers,failover_enabled,failover_uplink_id)
    VALUES (@name,@provider,@router_id,@role,@interface_name,@routing_table,@probe_targets_json,@is_enabled,
      @notify_admin,@notify_customers,@failover_enabled,@failover_uplink_id)`).run(values).lastInsertRowid);
}

function parseLatency(value) {
  const match = String(value || '').match(/([0-9.]+)\s*ms/i);
  return match ? Number(match[1]) : null;
}

async function probeFromRouter(uplink) {
  const targets = normalizeTargets(uplink.probe_targets);
  if (!uplink.router_id) return { ok: false, successes: 0, total: targets.length, failedTargets: targets, error: 'Router belum dipilih' };
  let conn = null;
  const results = [];
  try {
    conn = await mikrotikService.getConnection(uplink.router_id);
    for (const target of targets) {
      const params = { address: target, count: '2', interval: '300ms' };
      if (uplink.interface_name) params.interface = uplink.interface_name;
      if (uplink.routing_table) params['routing-table'] = uplink.routing_table;
      try {
        const rows = await Promise.race([
          conn.client.menu('/').exec('ping', params),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
        ]);
        const list = Array.isArray(rows) ? rows : [];
        const reply = list.find((row) => row && !String(row.status || '').toLowerCase().includes('timeout') && (row.time || row['avg-rtt'] || row.received));
        results.push({ target, ok: Boolean(reply), latencyMs: parseLatency(reply?.time || reply?.['avg-rtt']) });
      } catch (error) {
        results.push({ target, ok: false, error: error.message || String(error) });
      }
    }
  } finally {
    try { if (conn?.api) await conn.api.close(); } catch (_) {}
  }
  const successes = results.filter((item) => item.ok).length;
  const latencies = results.map((item) => item.latencyMs).filter(Number.isFinite);
  return {
    ok: successes >= Math.ceil(targets.length / 2),
    successes,
    total: targets.length,
    failedTargets: results.filter((item) => !item.ok).map((item) => item.target),
    latencyMs: latencies.length ? latencies.reduce((sum, value) => sum + value, 0) / latencies.length : null,
    error: results.filter((item) => !item.ok).map((item) => `${item.target}: ${item.error || 'tidak menjawab'}`).join('; ')
  };
}

function affectedCustomerIds(routerId) {
  if (!routerId) return [];
  return db.prepare("SELECT id FROM customers WHERE router_id=? AND status='active'").all(routerId).map((row) => Number(row.id));
}

function insertAdminNotification(title, body, incidentId) {
  db.prepare(`INSERT INTO admin_notifications (audience,kind,title,body,target_url,payload_json,delivery_status)
    VALUES ('admin','isp_outage',?,?, '/admin/monitoring#isp-monitoring',?,'queued')`)
    .run(title, body, JSON.stringify({ incidentId }));
  const settings = getSettingsWithCache();
  if (isPushAvailable(settings)) {
    const username = String(settings.admin_username || 'admin').trim() || 'admin';
    notificationQueue.enqueuePushExternalIds([buildAdminPushExternalId({ username })], {
      title,
      message: body,
      targetUrl: '/admin/monitoring#isp-monitoring',
      data: { kind: 'isp_outage', incidentId }
    }, { dedupeKey: `isp-admin:${incidentId}:${title}`, priority: 10 });
  }
}

function notifyCustomers(ids, title, body, incidentId) {
  if (!ids.length) return;
  const customerService = require('./customerService');
  ids.forEach((id) => customerService.addPortalNotification(id, {
    kind: 'network',
    tab: 'home',
    title,
    body,
    payload: { incidentId }
  }, { push: true, dedupeWindowMs: 5 * 60 * 1000 }));
}

function applyProbeResult(uplink, result, checkedAt = new Date()) {
  const checked = nowSql(checkedAt);
  const current = db.prepare('SELECT * FROM isp_uplinks WHERE id=?').get(uplink.id);
  if (!current) return null;
  const failures = result.ok ? 0 : Number(current.consecutive_failures || 0) + 1;
  const successes = result.ok ? Number(current.consecutive_successes || 0) + 1 : 0;
  const firstFailureAt = result.ok ? null : (current.first_failure_at || checked);
  let status = String(current.current_status || 'unknown');
  let incident = db.prepare("SELECT * FROM isp_outage_incidents WHERE uplink_id=? AND status='open'").get(current.id);

  if (!result.ok && failures >= FAILURE_THRESHOLD && status !== 'down') {
    status = 'down';
    const customerIds = affectedCustomerIds(current.router_id);
    const created = db.prepare(`INSERT OR IGNORE INTO isp_outage_incidents
      (uplink_id,status,started_at,confirmed_at,failed_targets_json,last_error,failover_status,failover_uplink_id,affected_customer_count)
      VALUES (?,'open',?,?,?, ?,?,?,?)`).run(
        current.id, firstFailureAt, checked, JSON.stringify(result.failedTargets || []), result.error || '',
        current.failover_enabled ? 'awaiting_router' : 'not_configured', current.failover_uplink_id || null, customerIds.length
      );
    incident = db.prepare("SELECT * FROM isp_outage_incidents WHERE uplink_id=? AND status='open'").get(current.id);
    if (created.changes && current.notify_admin) insertAdminNotification(`Jalur ${current.name} terputus`, `Gangguan dikonfirmasi setelah ${FAILURE_THRESHOLD} pemeriksaan gagal.`, incident.id);
    if (created.changes && current.notify_customers) notifyCustomers(customerIds, 'Gangguan layanan internet', 'Mohon maaf, layanan internet sedang mengalami gangguan. Tim kami sedang melakukan penanganan. Terima kasih atas kesabarannya.', incident.id);
  }

  if (result.ok && status === 'down' && successes >= RECOVERY_THRESHOLD) {
    status = 'up';
    if (incident) {
      const startedMs = new Date(String(incident.started_at).replace(' ', 'T') + 'Z').getTime();
      const duration = Math.max(0, Math.round((checkedAt.getTime() - startedMs) / 1000));
      db.prepare("UPDATE isp_outage_incidents SET status='recovered', recovered_at=?, duration_seconds=?, recovery_notified_at=? WHERE id=?")
        .run(checked, duration, checked, incident.id);
      if (current.notify_admin) insertAdminNotification(`Jalur ${current.name} pulih`, `Koneksi kembali stabil. Durasi gangguan ${Math.max(1, Math.round(duration / 60))} menit.`, incident.id);
      if (current.notify_customers) notifyCustomers(affectedCustomerIds(current.router_id), 'Layanan internet kembali normal', 'Layanan internet telah kembali normal. Jika masih terkendala, silakan hubungi admin.', incident.id);
    }
  } else if (result.ok && status === 'unknown' && successes >= RECOVERY_THRESHOLD) {
    status = 'up';
  }

  db.prepare(`UPDATE isp_uplinks SET current_status=?, consecutive_failures=?, consecutive_successes=?, first_failure_at=?,
    last_checked_at=?, last_up_at=CASE WHEN ? THEN ? ELSE last_up_at END,
    last_down_at=CASE WHEN ?='down' THEN ? ELSE last_down_at END, last_latency_ms=?, last_error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(status, failures, successes, firstFailureAt, checked, result.ok ? 1 : 0, checked, status, checked,
      Number.isFinite(result.latencyMs) ? result.latencyMs : null, result.error || '', current.id);
  return { status, failures, successes, incidentId: incident?.id || null };
}

function applyProbeError(uplink, error, checkedAt = new Date()) {
  const message = error?.message || String(error || 'Router pemantau tidak dapat dihubungi');
  db.prepare(`UPDATE isp_uplinks SET last_checked_at=?, last_error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(nowSql(checkedAt), `Pemantauan tidak tersedia: ${message}`, uplink.id);
  return { status: uplink.current_status || 'unknown', monitoringUnavailable: true, error: message };
}

async function runCycle() {
  if (running) return { skipped: true };
  running = true;
  try {
    const output = [];
    for (const uplink of listUplinks({ enabledOnly: true })) {
      try {
        const result = await probeFromRouter(uplink);
        output.push({ uplinkId: uplink.id, ...applyProbeResult(uplink, result) });
      } catch (error) {
        // Koneksi API router yang gagal bukan bukti ISP putus. Jangan membuka
        // insiden pelanggan hanya karena kanal pemantau sedang tidak tersedia.
        output.push({ uplinkId: uplink.id, ...applyProbeError(uplink, error) });
      }
    }
    return { ok: true, output };
  } finally {
    running = false;
  }
}

function getDashboard(days = 30) {
  const windowDays = Math.max(1, Math.min(365, Number(days) || 30));
  const uplinks = listUplinks();
  const incidents = db.prepare(`SELECT i.*, u.name AS uplink_name, f.name AS failover_uplink_name
    FROM isp_outage_incidents i JOIN isp_uplinks u ON u.id=i.uplink_id
    LEFT JOIN isp_uplinks f ON f.id=i.failover_uplink_id
    WHERE datetime(i.started_at) >= datetime('now', ?) OR i.status='open'
    ORDER BY CASE i.status WHEN 'open' THEN 0 ELSE 1 END, datetime(i.started_at) DESC LIMIT 100`).all(`-${windowDays} days`);
  const windowSeconds = windowDays * 86400;
  const stats = uplinks.map((uplink) => {
    const rows = incidents.filter((row) => Number(row.uplink_id) === Number(uplink.id));
    const downtime = rows.reduce((sum, row) => sum + (row.status === 'open'
      ? Math.max(0, Math.round((Date.now() - new Date(String(row.started_at).replace(' ', 'T') + 'Z').getTime()) / 1000))
      : Number(row.duration_seconds || 0)), 0);
    const recovered = rows.filter((row) => row.status === 'recovered');
    return { ...uplink, incident_count: rows.length, downtime_seconds: downtime,
      availability_percent: Math.max(0, (100 * (windowSeconds - Math.min(windowSeconds, downtime)) / windowSeconds)),
      mttr_seconds: recovered.length ? Math.round(recovered.reduce((sum, row) => sum + Number(row.duration_seconds || 0), 0) / recovered.length) : 0 };
  });
  return { days: windowDays, uplinks: stats, incidents, generatedAt: new Date().toISOString() };
}

function startService({ startDelayMs = 15000, intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  if (timer) return false;
  const start = setTimeout(() => {
    runCycle().catch((error) => logger.warn(`[ISP Monitor] Siklus awal gagal: ${error.message || error}`));
    timer = setInterval(() => runCycle().catch((error) => logger.warn(`[ISP Monitor] Siklus gagal: ${error.message || error}`)), Math.max(30000, intervalMs));
    if (typeof timer.unref === 'function') timer.unref();
  }, Math.max(0, startDelayMs));
  if (typeof start.unref === 'function') start.unref();
  return true;
}

module.exports = { listUplinks, saveUplink, probeFromRouter, applyProbeResult, applyProbeError, runCycle, getDashboard, startService };
