const crypto = require('crypto');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { normalizePhoneDigits } = require('./phoneService');
const notificationQueue = require('./notificationQueueService');
const { buildAdminPushExternalId, isPushAvailable } = require('./pushNotificationService');
const { resolveAppBaseUrl } = require('./publicLinkService');
const { logger } = require('../config/logger');
const networkIntegration = require('./networkIntegrationService');

function tableExists(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function countStatus(table, statuses = []) {
  if (!tableExists(table)) return 0;
  const safeStatuses = (Array.isArray(statuses) ? statuses : [statuses]).map((value) => String(value || '').toLowerCase());
  if (!safeStatuses.length) return 0;
  try {
    return Number(db.prepare(`
      SELECT COUNT(*) AS total FROM ${table}
      WHERE lower(trim(status)) IN (${safeStatuses.map(() => '?').join(',')})
    `).get(...safeStatuses)?.total || 0);
  } catch (_) {
    return 0;
  }
}

function countActiveTickets() {
  if (!tableExists('tickets')) return 0;
  try {
    return Number(db.prepare(`
      SELECT COUNT(*) AS total
      FROM tickets
      WHERE archived_at IS NULL
        AND lower(trim(status)) IN ('open','pending','assigned','en_route','in_progress','process','waiting_customer')
    `).get()?.total || 0);
  } catch (_) {
    return 0;
  }
}

function getSnapshot() {
  const queueStats = notificationQueue.getQueueStats();
  const paymentEvents = tableExists('payment_webhook_events')
    ? db.prepare(`
        SELECT
          SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN status='processing' AND datetime(updated_at) <= datetime('now', '-10 minutes') THEN 1 ELSE 0 END) AS stale,
          SUM(CASE WHEN status='completed' AND datetime(updated_at) >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS completed_24h
        FROM payment_webhook_events
      `).get()
    : {};
  const unmatchedPaymentNotifs = tableExists('webhook_payment_notifs')
    ? Number(db.prepare(`
        SELECT COUNT(*) AS total
        FROM webhook_payment_notifs
        WHERE datetime(created_at) >= datetime('now', '-1 day')
          AND parsed_ok=1
          AND matched_invoice_id IS NULL
          AND matched_agent_topup_id IS NULL
      `).get()?.total || 0)
    : 0;
  const openTickets = countActiveTickets();
  const approvals =
    countStatus('technician_customer_requests', ['pending']) +
    countStatus('customer_profile_change_requests', ['pending']) +
    countStatus('customer_package_change_requests', ['pending']) +
    countStatus('collector_payment_requests', ['pending']);
  const openOutages = countStatus('mass_outage_incidents', ['open']);
  const openIspOutages = countStatus('isp_outage_incidents', ['open']);
  const failedNetworkSyncs = networkIntegration.getRecentFailures(8);
  const networkFailed = failedNetworkSyncs.length;
  const queueFailed = Number(queueStats.failed || 0);
  const webhookFailed = Number(paymentEvents?.failed || 0) + Number(paymentEvents?.stale || 0);
  const severity = (openOutages > 0 || openIspOutages > 0 || webhookFailed > 0 || queueFailed > 0 || networkFailed > 0)
    ? 'critical'
    : ((Number(queueStats.pending || 0) > 25 || unmatchedPaymentNotifs > 0 || openTickets > 0 || approvals > 0) ? 'warning' : 'healthy');

  const failedJobs = tableExists('notification_jobs')
    ? db.prepare(`
        SELECT id, channel, job_type, recipient, attempts, max_attempts, last_error, updated_at
        FROM notification_jobs
        WHERE status='failed'
        ORDER BY datetime(updated_at) DESC, id DESC
        LIMIT 8
      `).all()
    : [];
  const failedWebhooks = tableExists('payment_webhook_events')
    ? db.prepare(`
        SELECT id, provider, event_key, attempts, last_error, updated_at
        FROM payment_webhook_events
        WHERE status='failed' OR (status='processing' AND datetime(updated_at) <= datetime('now', '-10 minutes'))
        ORDER BY datetime(updated_at) DESC, id DESC
        LIMIT 8
      `).all()
    : [];

  return {
    severity,
    queue: {
      pending: Number(queueStats.pending || 0),
      processing: Number(queueStats.processing || 0),
      sent: Number(queueStats.sent || 0),
      failed: queueFailed
    },
    payments: {
      failed: webhookFailed,
      completed24h: Number(paymentEvents?.completed_24h || 0),
      unmatched24h: unmatchedPaymentNotifs
    },
    operations: { openTickets, approvals, openOutages, openIspOutages, networkFailed },
    failedJobs,
    failedWebhooks,
    failedNetworkSyncs,
    generatedAt: new Date().toISOString()
  };
}

function splitPhones(value) {
  return (Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/))
    .map(normalizePhoneDigits)
    .filter(Boolean);
}

function runOperationalAlert() {
  const snapshot = getSnapshot();
  if (snapshot.severity !== 'critical') return { alerted: false, snapshot };
  const settings = getSettingsWithCache();
  const signature = crypto.createHash('sha1').update(JSON.stringify({
    q: snapshot.queue.failed,
    w: snapshot.payments.failed,
    o: snapshot.operations.openOutages,
    i: snapshot.operations.openIspOutages,
    n: snapshot.operations.networkFailed
  })).digest('hex').slice(0, 12);
  const hourKey = new Date().toISOString().slice(0, 13);
  const title = 'NOC perlu perhatian';
  const body = `Antrean gagal ${snapshot.queue.failed}, webhook bermasalah ${snapshot.payments.failed}, sinkron jaringan gagal ${snapshot.operations.networkFailed}, gangguan pelanggan ${snapshot.operations.openOutages}, gangguan ISP ${snapshot.operations.openIspOutages}.`;
  const targetUrl = '/admin/monitoring#noc';

  try {
    const existing = db.prepare(`
      SELECT id FROM admin_notifications
      WHERE kind='noc_alert' AND payload_json LIKE ? AND datetime(created_at) >= datetime('now', '-1 hour')
      LIMIT 1
    `).get(`%${signature}%`);
    if (!existing) {
      db.prepare(`
        INSERT INTO admin_notifications (audience, kind, title, body, target_url, payload_json, delivery_status)
        VALUES ('admin', 'noc_alert', ?, ?, ?, ?, 'queued')
      `).run(title, body, targetUrl, JSON.stringify({ signature, snapshot }));
    }
  } catch (error) {
    logger.warn(`[NOC] Gagal menyimpan alert admin: ${error.message || error}`);
  }

  const username = String(settings.admin_username || 'admin').trim() || 'admin';
  if (isPushAvailable(settings)) {
    notificationQueue.enqueuePushExternalIds([buildAdminPushExternalId({ username })], {
      title,
      message: body,
      targetUrl,
      audience: 'admin',
      data: { kind: 'noc_alert', signature }
    }, { dedupeKey: `noc-push:${hourKey}:${signature}`, priority: 10 });
  }

  const nocPhones = splitPhones(settings.whatsapp_noc_numbers);
  const fallbackPhones = nocPhones.length ? nocPhones : splitPhones(settings.whatsapp_admin_numbers);
  const message = `*NOC PERLU PERHATIAN*\n\n${body}\n\nBuka: ${String(resolveAppBaseUrl() || '').replace(/\/+$/, '')}${targetUrl}`;
  fallbackPhones.forEach((phone) => {
    notificationQueue.enqueueWhatsappText(phone, message, {
      dedupeKey: `noc-whatsapp:${hourKey}:${signature}:${phone}`,
      priority: 10
    });
  });
  return { alerted: true, snapshot };
}

module.exports = { getSnapshot, runOperationalAlert };
