const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const notificationQueue = require('./notificationQueueService');
const {
  isPushConfigured,
  buildAdminPushExternalId,
  buildTechnicianPushExternalId
} = require('./pushNotificationService');

function money(value) {
  return `Rp ${Number(value || 0).toLocaleString('id-ID')}`;
}

function normalizeRow(input) {
  const id = Number(input?.id || 0);
  if (!id) return null;
  return db.prepare('SELECT * FROM cash_settlement_requests WHERE id = ?').get(id) || input;
}

function insertNotification({ audience = 'admin', kind, title, body, targetUrl, payload = {}, status = 'queued' }) {
  db.prepare(`
    INSERT INTO admin_notifications (audience, kind, title, body, target_url, payload_json, delivery_status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(audience, kind, title, body, targetUrl, JSON.stringify(payload), status);
}

function adminExternalIds(settings) {
  const configured = String(settings.admin_username || 'admin').trim() || 'admin';
  return [...new Set([configured, 'admin'].map((username) => buildAdminPushExternalId({ username })).filter(Boolean))];
}

function enqueuePush(externalIds, options, dedupeKey) {
  const settings = getSettingsWithCache();
  if (!isPushConfigured(settings) || !externalIds.length) return null;
  return notificationQueue.enqueuePushExternalIds(externalIds, { settings, ...options }, { dedupeKey, priority: 10 });
}

async function notifySettlementRequested(input) {
  const row = normalizeRow(input);
  if (!row) return { success: false, reason: 'request-not-found' };
  const settings = getSettingsWithCache();
  const normalizedRole = String(row.from_role || '').toLowerCase();
  const roleName = normalizedRole === 'cashier' ? 'Kasir' : normalizedRole === 'collector' ? 'Kolektor' : 'Teknisi';
  const title = `Setoran ${roleName.toLowerCase()} menunggu`;
  const body = `${row.from_label || roleName} mengajukan ${money(row.amount)} via ${row.method === 'transfer' ? 'transfer' : 'cash'}.`;
  const targetUrl = '/admin/bookkeeping?view=settlements';
  const payload = {
    kind: 'cash_settlement_requested',
    requestId: Number(row.id),
    requestCode: row.request_code || '',
    fromRole: row.from_role || '',
    fromEntityId: Number(row.from_entity_id || 0),
    amount: Number(row.amount || 0)
  };

  insertNotification({ audience: 'admin', kind: payload.kind, title, body, targetUrl, payload });
  try {
    const job = enqueuePush(adminExternalIds(settings), { title, message: body, targetUrl, data: payload }, `settlement-request:${row.id}`);
    return { success: true, queued: Boolean(job?.id) };
  } catch (error) {
    logger.warn(`[SettlementNotification] Gagal antre push pengajuan #${row.id}: ${error.message || String(error)}`);
    return { success: true, queued: false };
  }
}

async function notifySettlementDecision(input) {
  const row = normalizeRow(input);
  if (!row) return { success: false, reason: 'request-not-found' };
  const approved = String(row.status || '').toLowerCase() === 'approved';
  const role = String(row.from_role || '').toLowerCase();
  const title = approved ? 'Setoran dikonfirmasi' : 'Setoran perlu diajukan ulang';
  const body = approved
    ? `${row.request_code || 'Setoran'} sebesar ${money(row.amount)} sudah dikonfirmasi admin.`
    : `${row.request_code || 'Setoran'} ditolak. ${String(row.decision_notes || '').trim() || 'Buka riwayat untuk melihat keterangan.'}`;
  const targetUrl = role === 'cashier' ? '/admin/cashiers/reports' : role === 'collector' ? '/collector/settlements' : '/tech/payments';
  const payload = {
    kind: approved ? 'cash_settlement_approved' : 'cash_settlement_rejected',
    requestId: Number(row.id),
    requestCode: row.request_code || '',
    fromRole: role,
    fromEntityId: Number(row.from_entity_id || 0),
    amount: Number(row.amount || 0)
  };

  let externalIds = [];
  if (role === 'technician') {
    const technician = db.prepare('SELECT id FROM technicians WHERE id = ?').get(Number(row.from_entity_id || 0));
    const externalId = buildTechnicianPushExternalId(technician);
    if (externalId) externalIds.push(externalId);
  } else if (role === 'cashier') {
    const cashier = db.prepare('SELECT id, username FROM cashiers WHERE id = ?').get(Number(row.from_entity_id || 0));
    if (cashier?.username) externalIds.push(buildAdminPushExternalId({ username: cashier.username }));
    insertNotification({
      audience: `cashier:${Number(row.from_entity_id || 0)}`,
      kind: payload.kind,
      title,
      body,
      targetUrl,
      payload
    });
  } else if (role === 'collector') {
    insertNotification({
      audience: `collector:${Number(row.from_entity_id || 0)}`,
      kind: payload.kind,
      title,
      body,
      targetUrl,
      payload
    });
  }

  try {
    const job = enqueuePush(externalIds.filter(Boolean), { title, message: body, targetUrl, data: payload }, `settlement-decision:${row.id}:${row.status}`);
    return { success: true, queued: Boolean(job?.id) };
  } catch (error) {
    logger.warn(`[SettlementNotification] Gagal antre push keputusan #${row.id}: ${error.message || String(error)}`);
    return { success: true, queued: false };
  }
}

module.exports = {
  notifySettlementRequested,
  notifySettlementDecision
};
