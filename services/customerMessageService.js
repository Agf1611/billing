const db = require('../config/database');

const CHANNEL_COLUMNS = {
  push: {
    queued: 'push_queued_count',
    sent: 'push_sent_count',
    failed: 'push_failed_count'
  },
  whatsapp: {
    queued: 'whatsapp_queued_count',
    sent: 'whatsapp_sent_count',
    failed: 'whatsapp_failed_count'
  }
};

function normalizeText(value, max = 5000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function safeJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function resolveLogStatus(row = {}) {
  if (row.withdrawn_at) return 'withdrawn';
  const queued = Number(row.push_queued_count || 0) + Number(row.whatsapp_queued_count || 0);
  const sent = Number(row.push_sent_count || 0) + Number(row.whatsapp_sent_count || 0);
  const failed = Number(row.push_failed_count || 0) + Number(row.whatsapp_failed_count || 0);
  const inbox = Number(row.inbox_count || 0);
  if (queued > sent + failed) return 'processing';
  if (failed > 0 && (sent > 0 || inbox > 0)) return 'partial';
  if (failed > 0 && sent === 0 && inbox === 0) return 'failed';
  return 'sent';
}

function refreshLogStatus(messageLogId) {
  const id = Number(messageLogId || 0);
  if (!Number.isFinite(id) || id <= 0) return null;
  const row = db.prepare('SELECT * FROM customer_message_logs WHERE id=?').get(id);
  if (!row) return null;
  const status = resolveLogStatus(row);
  db.prepare(`
    UPDATE customer_message_logs
    SET status=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(status, id);
  return { ...row, status };
}

function createMessageLog(data = {}) {
  const title = normalizeText(data.title, 300);
  if (!title) return null;
  const sourceKey = normalizeText(data.sourceKey || data.source_key, 240) || null;
  if (sourceKey) {
    const existing = db.prepare('SELECT * FROM customer_message_logs WHERE source_key=?').get(sourceKey);
    if (existing) return existing;
  }
  const result = db.prepare(`
    INSERT INTO customer_message_logs (
      source_key, source_type, source_id, kind, title, body, target_label,
      target_count, action_tab, image_url, created_by, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent')
  `).run(
    sourceKey,
    normalizeText(data.sourceType || data.source_type || 'portal', 80) || 'portal',
    normalizeText(data.sourceId || data.source_id, 120),
    normalizeText(data.kind || 'system', 80) || 'system',
    title,
    normalizeText(data.body, 12000),
    normalizeText(data.targetLabel || data.target_label, 300),
    Math.max(1, Number(data.targetCount || data.target_count || 1) || 1),
    normalizeText(data.actionTab || data.action_tab || 'home', 80) || 'home',
    normalizeText(data.imageUrl || data.image_url, 1000),
    normalizeText(data.createdBy || data.created_by || 'Sistem', 120) || 'Sistem'
  );
  return db.prepare('SELECT * FROM customer_message_logs WHERE id=?').get(result.lastInsertRowid);
}

function getMessageLog(messageLogId) {
  const id = Number(messageLogId || 0);
  if (!Number.isFinite(id) || id <= 0) return null;
  return db.prepare('SELECT * FROM customer_message_logs WHERE id=?').get(id) || null;
}

function recordInboxStored(messageLogId, count = 1) {
  const id = Number(messageLogId || 0);
  const amount = Math.max(0, Number(count || 0) || 0);
  if (!Number.isFinite(id) || id <= 0 || amount <= 0) return null;
  db.prepare(`
    UPDATE customer_message_logs
    SET inbox_count=inbox_count+?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(amount, id);
  return refreshLogStatus(id);
}

function recordChannel(messageLogId, channel, state, count = 1) {
  const id = Number(messageLogId || 0);
  const amount = Number(count || 0) || 0;
  const column = CHANNEL_COLUMNS[String(channel || '').toLowerCase()]?.[String(state || '').toLowerCase()];
  if (!Number.isFinite(id) || id <= 0 || !column || amount === 0) return null;
  db.prepare(`
    UPDATE customer_message_logs
    SET ${column}=MAX(0, ${column}+?), updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(amount, id);
  return refreshLogStatus(id);
}

function normalizeInboxRow(row = {}) {
  return {
    ...row,
    payload: safeJson(row.payload_json),
    unread: !row.read_at
  };
}

function buildInboxWhere(customerId, options = {}) {
  const where = ['customer_id=?', 'deleted_at IS NULL', 'withdrawn_at IS NULL', '(expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)'];
  const params = [Number(customerId)];
  if (String(options.filter || '').toLowerCase() === 'unread') where.push('read_at IS NULL');
  const kind = normalizeText(options.kind, 80).toLowerCase();
  if (kind && kind !== 'all') {
    const groups = {
      billing: ['invoice', 'due-reminder', 'payment'],
      service: ['suspension', 'reactivation', 'wifi-offline'],
      ticket: ['ticket'],
      announcement: ['announcement'],
      security: ['password', 'security']
    };
    const kinds = groups[kind] || [kind];
    where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
    params.push(...kinds);
  }
  const cursor = Number(options.cursor || 0);
  if (Number.isFinite(cursor) && cursor > 0) {
    const anchor=db.prepare('SELECT priority FROM customer_portal_notifications WHERE id=? AND customer_id=?').get(cursor,Number(customerId));
    if(anchor){where.push('(priority < ? OR (priority=? AND id < ?))');params.push(anchor.priority,anchor.priority,cursor);}
    else {where.push('id < ?');params.push(cursor);}
  }
  return { where, params };
}

function listCustomerMessages(customerId, options = {}) {
  const id = Number(customerId || 0);
  if (!Number.isFinite(id) || id <= 0) return { items: [], unreadCount: 0, counts: {}, hasMore: false, nextCursor: null };
  const limit = Math.max(1, Math.min(50, Number(options.limit || 20) || 20));
  const { where, params } = buildInboxWhere(id, options);
  const rows = db.prepare(`
    SELECT id, customer_id, message_log_id, kind, tab, title, body, payload_json,
           created_at, read_at, deleted_at, withdrawn_at, priority, expires_at
    FROM customer_portal_notifications
    WHERE ${where.join(' AND ')}
    ORDER BY priority DESC,id DESC
    LIMIT ?
  `).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(normalizeInboxRow);
  const counts = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread,
      SUM(CASE WHEN kind IN ('invoice','due-reminder','payment') THEN 1 ELSE 0 END) AS billing,
      SUM(CASE WHEN kind IN ('suspension','reactivation','wifi-offline') THEN 1 ELSE 0 END) AS service,
      SUM(CASE WHEN kind='ticket' THEN 1 ELSE 0 END) AS ticket,
      SUM(CASE WHEN kind='announcement' THEN 1 ELSE 0 END) AS announcement,
      SUM(CASE WHEN kind IN ('password','security') THEN 1 ELSE 0 END) AS security
    FROM customer_portal_notifications
    WHERE customer_id=? AND deleted_at IS NULL AND withdrawn_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
  `).get(id) || {};
  return {
    items,
    unreadCount: Number(counts.unread || 0),
    counts: Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value || 0)])),
    hasMore,
    nextCursor: hasMore && items.length ? Number(items[items.length - 1].id) : null
  };
}

function getCustomerMessage(customerId, notificationId) {
  const row = db.prepare(`
    SELECT id, customer_id, message_log_id, kind, tab, title, body, payload_json,
           created_at, read_at, deleted_at, withdrawn_at, priority, expires_at
    FROM customer_portal_notifications
    WHERE id=? AND customer_id=? AND deleted_at IS NULL AND withdrawn_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
  `).get(Number(notificationId), Number(customerId));
  return row ? normalizeInboxRow(row) : null;
}

function markMessageRead(customerId, notificationId) {
  return db.prepare(`
    UPDATE customer_portal_notifications
    SET read_at=COALESCE(read_at, CURRENT_TIMESTAMP)
    WHERE id=? AND customer_id=? AND deleted_at IS NULL AND withdrawn_at IS NULL AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
  `).run(Number(notificationId), Number(customerId));
}

function markAllMessagesRead(customerId) {
  return db.prepare(`
    UPDATE customer_portal_notifications
    SET read_at=CURRENT_TIMESTAMP
    WHERE customer_id=? AND read_at IS NULL AND deleted_at IS NULL AND withdrawn_at IS NULL
  `).run(Number(customerId));
}

function deleteCustomerMessage(customerId, notificationId) {
  return db.prepare(`
    UPDATE customer_portal_notifications
    SET deleted_at=CURRENT_TIMESTAMP
    WHERE id=? AND customer_id=? AND deleted_at IS NULL
  `).run(Number(notificationId), Number(customerId));
}

function listAdminMessages(options = {}) {
  const page = Math.max(1, Number(options.page || 1) || 1);
  const limit = Math.max(10, Math.min(100, Number(options.limit || 30) || 30));
  const where = ['1=1'];
  const params = [];
  const search = normalizeText(options.search, 200);
  if (search) {
    where.push('(title LIKE ? OR body LIKE ? OR target_label LIKE ? OR created_by LIKE ?)');
    const term = `%${search}%`;
    params.push(term, term, term, term);
  }
  const kind = normalizeText(options.kind, 80).toLowerCase();
  if (kind && kind !== 'all') {
    where.push('kind=?');
    params.push(kind);
  }
  const status = normalizeText(options.status, 40).toLowerCase();
  if (status && status !== 'all') {
    where.push('status=?');
    params.push(status);
  }
  const channel = normalizeText(options.channel, 40).toLowerCase();
  if (channel === 'push') where.push('push_queued_count > 0');
  if (channel === 'whatsapp') where.push('whatsapp_queued_count > 0');
  if (channel === 'inbox') where.push('inbox_count > 0');
  if (options.dateFrom) {
    where.push('date(created_at) >= date(?)');
    params.push(options.dateFrom);
  }
  if (options.dateTo) {
    where.push('date(created_at) <= date(?)');
    params.push(options.dateTo);
  }
  const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM customer_message_logs WHERE ${where.join(' AND ')}`).get(...params)?.total || 0);
  const items = db.prepare(`
    SELECT * FROM customer_message_logs
    WHERE ${where.join(' AND ')}
    ORDER BY datetime(created_at) DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, (page - 1) * limit);
  const stats = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN status='partial' THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status='withdrawn' THEN 1 ELSE 0 END) AS withdrawn
    FROM customer_message_logs
    WHERE datetime(created_at) >= datetime('now', '-90 days')
  `).get() || {};
  return {
    items,
    stats: Object.fromEntries(Object.entries(stats).map(([key, value]) => [key, Number(value || 0)])),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    limit
  };
}

function withdrawMessage(messageLogId, actorName = 'Admin') {
  const id = Number(messageLogId || 0);
  if (!Number.isFinite(id) || id <= 0) throw new Error('ID pesan tidak valid');
  const tx = db.transaction(() => {
    const changed = db.prepare(`
      UPDATE customer_message_logs
      SET status='withdrawn', withdrawn_at=CURRENT_TIMESTAMP, withdrawn_by=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND withdrawn_at IS NULL
    `).run(normalizeText(actorName, 120) || 'Admin', id);
    if (!changed.changes) throw new Error('Pesan tidak ditemukan atau sudah ditarik');
    const hidden = db.prepare(`
      UPDATE customer_portal_notifications
      SET withdrawn_at=CURRENT_TIMESTAMP
      WHERE message_log_id=? AND withdrawn_at IS NULL
    `).run(id);
    return { messageLogId: id, hiddenCount: Number(hidden.changes || 0) };
  });
  return tx();
}

function pruneMessages(customerDays = 30, adminDays = 90) {
  const customerRetention = Math.max(1, Math.min(365, Number(customerDays || 30) || 30));
  const adminRetention = Math.max(customerRetention, Math.min(730, Number(adminDays || 90) || 90));
  const customerResult = db.prepare(`
    DELETE FROM customer_portal_notifications
    WHERE datetime(created_at) < datetime('now', ?)
      AND (expires_at IS NULL OR expires_at<=CURRENT_TIMESTAMP)
  `).run(`-${customerRetention} days`);
  const adminResult = db.prepare(`
    DELETE FROM customer_message_logs
    WHERE datetime(created_at) < datetime('now', ?)
  `).run(`-${adminRetention} days`);
  return { customer: Number(customerResult.changes || 0), admin: Number(adminResult.changes || 0) };
}

module.exports = {
  createMessageLog,
  getMessageLog,
  recordInboxStored,
  recordChannel,
  refreshLogStatus,
  listCustomerMessages,
  getCustomerMessage,
  markMessageRead,
  markAllMessagesRead,
  deleteCustomerMessage,
  listAdminMessages,
  withdrawMessage,
  pruneMessages
};
