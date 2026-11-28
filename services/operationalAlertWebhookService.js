const crypto = require('crypto');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const notificationQueue = require('./notificationQueueService');
const { buildAdminPushExternalId, isPushAvailable } = require('./pushNotificationService');
const { normalizePhoneDigits } = require('./phoneService');
const { resolveAppBaseUrl } = require('./publicLinkService');

const TARGET_URL = '/admin/monitoring#noc';

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function parseMaybeJson(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function constantTimeMatch(expected, provided) {
  const left = Buffer.from(cleanText(expected, 512), 'utf8');
  const right = Buffer.from(cleanText(provided, 512), 'utf8');
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

function getConfiguredSecret(env = process.env) {
  return cleanText(env.SICKAS_OPS_WEBHOOK_SECRET || env.OPS_ALERT_WEBHOOK_SECRET, 512);
}

function verifyWebhookSecret(provided, env = process.env) {
  return constantTimeMatch(getConfiguredSecret(env), provided);
}

function normalizeStatus(value, message = '') {
  if (value === 0 || value === '0') return 'down';
  if (value === 1 || value === '1') return 'up';
  if (value === 2 || value === '2') return 'pending';
  if (value === 3 || value === '3') return 'maintenance';
  const status = cleanText(value, 40).toLowerCase();
  if (['down', 'offline', 'failed', 'failure', 'error'].includes(status)) return 'down';
  if (['up', 'online', 'ok', 'healthy', 'recovered', 'recovery'].includes(status)) return 'up';
  if (['pending', 'maintenance'].includes(status)) return status;
  const normalizedMessage = cleanText(message, 500).toLowerCase();
  if (/\b(test|testing)\b/.test(normalizedMessage)) return 'test';
  if (/\b(down|offline|failed|failure|error)\b/.test(normalizedMessage)) return 'down';
  if (/\b(up|online|recovered|recovery|healthy)\b/.test(normalizedMessage)) return 'up';
  return 'unknown';
}

function normalizeUptimePayload(input) {
  const root = parseMaybeJson(input);
  const heartbeat = parseMaybeJson(root.heartbeat || root.heartbeatJSON);
  const monitor = parseMaybeJson(root.monitor || root.monitorJSON);
  const message = cleanText(root.msg || heartbeat.msg || root.message, 1000);
  const status = normalizeStatus(heartbeat.status ?? root.status, message);
  const monitorName = cleanText(monitor.name || root.monitorName || root.service, 160) || 'Layanan SICKAS';
  const monitorId = cleanText(monitor.id || heartbeat.monitorID || root.monitorId, 80);
  const occurredAt = cleanText(heartbeat.localDateTime || heartbeat.time || root.time || root.timestamp, 80) || new Date().toISOString();
  const pingMs = Number(heartbeat.ping);
  return {
    source: cleanText(root.source, 80) || 'uptime-kuma',
    kind: cleanText(root.kind, 80),
    monitorId,
    monitorName,
    status,
    message,
    occurredAt,
    pingMs: Number.isFinite(pingMs) ? pingMs : null,
    important: heartbeat.important !== false,
    rawStatus: heartbeat.status ?? root.status ?? null
  };
}

function splitPhones(value) {
  return [...new Set((Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/))
    .map(normalizePhoneDigits)
    .filter(Boolean))];
}

function buildAlert(event) {
  const recovered = event.status === 'up';
  const test = event.status === 'test';
  if (event.kind === 'daily_summary') {
    return {
      title: recovered ? 'Ringkasan operasional: semua normal' : 'Ringkasan operasional: perlu perhatian',
      body: cleanText(event.message, 1000) || (recovered
        ? 'Semua pemeriksaan operasional terjadwal berhasil.'
        : 'Ada pemeriksaan operasional yang gagal.'),
      recovered,
      test: false
    };
  }
  const title = test
    ? 'Uji notifikasi operasional berhasil'
    : (recovered ? `${event.monitorName} pulih` : `${event.monitorName} terganggu`);
  const statusText = test ? 'Jalur notifikasi Uptime Kuma → SICKAS sudah terhubung.'
    : (recovered ? 'Layanan kembali normal dan tetap dipantau.' : 'Layanan gagal setelah melewati ambang pemeriksaan.');
  const detail = event.message && !test ? ` Detail: ${event.message}` : '';
  return { title, body: `${statusText}${detail}`.slice(0, 1000), recovered, test };
}

function buildEventKey(event) {
  return crypto.createHash('sha256').update(JSON.stringify({
    source: event.source,
    monitor: event.monitorId || event.monitorName,
    status: event.status,
    occurredAt: event.occurredAt,
    message: event.message
  })).digest('hex').slice(0, 32);
}

function findExistingEvent(eventKey) {
  try {
    return db.prepare(`
      SELECT id FROM admin_notifications
      WHERE kind='service_health' AND payload_json LIKE ?
      ORDER BY id DESC LIMIT 1
    `).get(`%${eventKey}%`);
  } catch (_) {
    return null;
  }
}

function dispatchUptimeAlert(input) {
  const event = normalizeUptimePayload(input);
  if (!['down', 'up', 'test'].includes(event.status)) {
    return { accepted: true, ignored: true, reason: `status-${event.status}`, event };
  }

  const eventKey = buildEventKey(event);
  const existing = findExistingEvent(eventKey);
  if (existing) return { accepted: true, duplicate: true, eventKey, event };

  const alert = buildAlert(event);
  const settings = getSettingsWithCache();
  const payload = { eventKey, event, recovered: alert.recovered, test: alert.test };
  const inserted = db.prepare(`
    INSERT INTO admin_notifications (audience, kind, title, body, target_url, payload_json, delivery_status)
    VALUES ('admin', 'service_health', ?, ?, ?, ?, 'queued')
  `).run(alert.title, alert.body, TARGET_URL, JSON.stringify(payload));

  const adminUsername = cleanText(settings.admin_username, 100) || 'admin';
  const pushExternalId = buildAdminPushExternalId({ username: adminUsername });
  let pushQueued = false;
  if (pushExternalId && isPushAvailable(settings)) {
    pushQueued = Boolean(notificationQueue.enqueuePushExternalIds([pushExternalId], {
      settings,
      title: alert.title,
      message: alert.body,
      targetUrl: TARGET_URL,
      audience: 'admin',
      data: { kind: 'service_health', eventKey, monitorName: event.monitorName, status: event.status }
    }, { dedupeKey: `ops-push:${eventKey}`, priority: 10 }));
  }

  const configuredNocPhones = splitPhones(settings.whatsapp_noc_numbers);
  const phones = configuredNocPhones.length ? configuredNocPhones : splitPhones(settings.whatsapp_admin_numbers);
  const link = `${String(resolveAppBaseUrl() || '').replace(/\/+$/, '')}${TARGET_URL}`;
  const whatsappText = `*${alert.title.toUpperCase()}*\n\n${alert.body}\nWaktu: ${event.occurredAt}\n\nBuka: ${link}`;
  let whatsappQueued = 0;
  phones.forEach((phone) => {
    const queued = notificationQueue.enqueueWhatsappText(phone, whatsappText, {
      dedupeKey: `ops-whatsapp:${eventKey}:${phone}`,
      priority: 10
    });
    if (queued) whatsappQueued += 1;
  });

  return {
    accepted: true,
    duplicate: false,
    eventKey,
    notificationId: Number(inserted.lastInsertRowid),
    pushQueued,
    whatsappQueued,
    event
  };
}

module.exports = {
  getConfiguredSecret,
  verifyWebhookSecret,
  normalizeStatus,
  normalizeUptimePayload,
  buildAlert,
  buildEventKey,
  dispatchUptimeAlert
};
