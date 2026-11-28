const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');

const TICKET_STATUSES = ['open', 'assigned', 'en_route', 'in_progress', 'waiting_customer', 'resolved', 'cancelled'];
const ACTIVE_TICKET_STATUSES = ['open', 'assigned', 'en_route', 'in_progress', 'waiting_customer'];
const PRIORITY_ORDER = { urgent: 0, high: 1, normal: 2, low: 3 };
const CATEGORY_RULES = Object.freeze({
  connection_down: { label: 'Internet Putus', priority: 'urgent', responseMinutes: 15, resolutionMinutes: 240, taskType: 'repair' },
  slow_unstable: { label: 'Internet Lambat / Tidak Stabil', priority: 'high', responseMinutes: 30, resolutionMinutes: 480, taskType: 'repair' },
  wifi_router: { label: 'WiFi, Router, atau Perangkat', priority: 'normal', responseMinutes: 60, resolutionMinutes: 1440, taskType: 'maintenance' },
  billing_account: { label: 'Tagihan atau Akun', priority: 'normal', responseMinutes: 120, resolutionMinutes: 1440, taskType: 'other', adminOnly: true },
  installation_relocation: { label: 'Instalasi atau Relokasi', priority: 'normal', responseMinutes: 240, resolutionMinutes: 4320, taskType: 'relocation' },
  other: { label: 'Lainnya', priority: 'normal', responseMinutes: 120, resolutionMinutes: 1440, taskType: 'other' }
});

function normalizeText(value, max = 4000) {
  return String(value || '').trim().slice(0, max);
}

function normalizeTicketStatus(status) {
  const raw = normalizeText(status, 32).toLowerCase();
  if (raw === 'closed' || raw === 'done') return 'resolved';
  if (raw === 'progress' || raw === 'pending') return 'in_progress';
  return TICKET_STATUSES.includes(raw) ? raw : 'open';
}

function normalizeCategory(category) {
  const raw = normalizeText(category, 48).toLowerCase();
  return CATEGORY_RULES[raw] ? raw : 'other';
}

function normalizePriority(priority, fallback = 'normal') {
  const raw = normalizeText(priority, 24).toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, raw) ? raw : fallback;
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + (Number(minutes || 0) * 60 * 1000)).toISOString();
}

function getCustomerWaitSettings() {
  return {
    reminderMinutes: Math.max(1, Math.min(1440, Number(getSetting('ticket_customer_followup_minutes', 5)) || 5)),
    closeMinutes: Math.max(1, Math.min(1440, Number(getSetting('ticket_customer_auto_close_minutes', 10)) || 10))
  };
}

function getCategoryRule(category) {
  const key = normalizeCategory(category);
  const defaults = CATEGORY_RULES[key];
  const responseMinutes = Math.max(1, Number(getSetting(`ticket_sla_${key}_response_minutes`, defaults.responseMinutes)) || defaults.responseMinutes);
  const resolutionMinutes = Math.max(responseMinutes, Number(getSetting(`ticket_sla_${key}_resolution_minutes`, defaults.resolutionMinutes)) || defaults.resolutionMinutes);
  return { key, ...defaults, responseMinutes, resolutionMinutes };
}

function statusLabel(status) {
  return ({
    open: 'Baru',
    assigned: 'Ditugaskan',
    en_route: 'Menuju Lokasi',
    in_progress: 'Dikerjakan',
    waiting_customer: 'Menunggu Pelanggan',
    resolved: 'Selesai',
    cancelled: 'Dibatalkan'
  })[normalizeTicketStatus(status)] || 'Baru';
}

function priorityLabel(priority) {
  return ({ urgent: 'Mendesak', high: 'Tinggi', normal: 'Normal', low: 'Rendah' })[normalizePriority(priority)] || 'Normal';
}

function decorateTicket(row, now = new Date()) {
  if (!row) return null;
  const status = normalizeTicketStatus(row.status);
  const category = normalizeCategory(row.category);
  const responseDue = row.response_due_at ? new Date(row.response_due_at) : null;
  const resolutionDue = row.resolution_due_at ? new Date(row.resolution_due_at) : null;
  const waitDueRaw = row.auto_close_due_at || row.followup_due_at || '';
  const waitDue = waitDueRaw ? new Date(waitDueRaw) : null;
  return {
    ...row,
    status,
    status_label: statusLabel(status),
    category,
    category_label: CATEGORY_RULES[category].label,
    priority: normalizePriority(row.priority, CATEGORY_RULES[category].priority),
    priority_label: priorityLabel(row.priority),
    is_active: ACTIVE_TICKET_STATUSES.includes(status),
    response_overdue: ACTIVE_TICKET_STATUSES.includes(status) && !row.first_response_at && responseDue instanceof Date && !Number.isNaN(responseDue.getTime()) && responseDue < now,
    resolution_overdue: ACTIVE_TICKET_STATUSES.includes(status) && resolutionDue instanceof Date && !Number.isNaN(resolutionDue.getTime()) && resolutionDue < now,
    customer_wait_stage: status !== 'waiting_customer' ? '' : row.followup_sent_at ? 'closing' : row.followup_due_at ? 'reminder' : 'legacy',
    customer_wait_due_at: status === 'waiting_customer' ? (row.auto_close_due_at || row.followup_due_at || null) : null,
    customer_wait_seconds: waitDue instanceof Date && !Number.isNaN(waitDue.getTime())
      ? Math.max(0, Math.ceil((waitDue.getTime() - now.getTime()) / 1000))
      : null
  };
}

function baseTicketSelect() {
  return `
    SELECT t.*,
      c.name AS customer_name,
      c.customer_code,
      c.phone AS customer_phone,
      c.address AS customer_address,
      c.lat AS customer_lat,
      c.lng AS customer_lng,
      c.router_id AS customer_router_id,
      c.pppoe_username,
      tech.name AS technician_name,
      tech.phone AS technician_phone,
      task.id AS technician_task_id,
      task.status AS technician_task_status,
      task.task_type AS technician_task_type,
      task.started_at AS technician_task_started_at,
      task.completed_at AS technician_task_completed_at,
      task.completion_note AS technician_task_completion_note,
      (
        SELECT COUNT(1)
        FROM technician_task_evidence evidence
        WHERE evidence.task_id = task.id
      ) AS technician_task_evidence_count,
      (
        SELECT tm.message FROM ticket_messages tm
        WHERE tm.ticket_id = t.id ORDER BY tm.id DESC LIMIT 1
      ) AS last_message,
      (
        SELECT COUNT(1) FROM ticket_messages tm WHERE tm.ticket_id = t.id
      ) AS message_count,
      (
        SELECT MAX(tm.id) FROM ticket_messages tm WHERE tm.ticket_id = t.id
      ) AS last_message_id
    FROM tickets t
    JOIN customers c ON c.id = t.customer_id
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    LEFT JOIN technician_tasks task ON task.ticket_id = t.id
  `;
}

function getAllTickets(filters = null) {
  const options = typeof filters === 'string' ? { status: filters } : (filters || {});
  const where = [];
  const params = [];
  if (!options.includeArchived) where.push('t.archived_at IS NULL');
  if (options.status && options.status !== 'all') {
    if (options.status === 'active') {
      where.push(`t.status IN ('open','assigned','en_route','in_progress','waiting_customer')`);
    } else if (options.status === 'late') {
      where.push(`t.status IN ('open','assigned','en_route','in_progress','waiting_customer') AND ((t.first_response_at IS NULL AND datetime(t.response_due_at) < CURRENT_TIMESTAMP) OR datetime(t.resolution_due_at) < CURRENT_TIMESTAMP)`);
    } else {
      where.push('t.status = ?');
      params.push(normalizeTicketStatus(options.status));
    }
  }
  if (options.category && options.category !== 'all') {
    where.push('t.category = ?');
    params.push(normalizeCategory(options.category));
  }
  if (options.priority && options.priority !== 'all') {
    where.push('t.priority = ?');
    params.push(normalizePriority(options.priority));
  }
  if (Number(options.technicianId || 0) > 0) {
    where.push('t.technician_id = ?');
    params.push(Number(options.technicianId));
  }
  const search = normalizeText(options.search, 120);
  if (search) {
    where.push(`(CAST(t.id AS TEXT) LIKE ? OR c.name LIKE ? OR c.customer_code LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR t.subject LIKE ?)`);
    const term = `%${search}%`;
    params.push(term, term, term, term, term, term);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`${baseTicketSelect()} ${clause}
    ORDER BY
      CASE t.status WHEN 'open' THEN 0 WHEN 'assigned' THEN 1 WHEN 'en_route' THEN 2 WHEN 'in_progress' THEN 3 WHEN 'waiting_customer' THEN 4 ELSE 5 END,
      CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
      COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC
  `).all(...params);
  return rows.map((row) => decorateTicket(row));
}

function getRecentActiveTickets(limit = 5) {
  const safeLimit = Math.max(1, Math.min(50, parseInt(limit, 10) || 5));
  return db.prepare(`${baseTicketSelect()}
    WHERE t.archived_at IS NULL
      AND t.status IN ('open','assigned','en_route','in_progress','waiting_customer')
    ORDER BY
      CASE t.status WHEN 'open' THEN 0 WHEN 'assigned' THEN 1 WHEN 'en_route' THEN 2 WHEN 'in_progress' THEN 3 WHEN 'waiting_customer' THEN 4 ELSE 5 END,
      CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
      COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC
    LIMIT ?
  `).all(safeLimit).map((row) => decorateTicket(row));
}

function getTicketsByCustomerId(customerId, options = {}) {
  const archivedClause = options.includeArchived ? '' : 'AND t.archived_at IS NULL';
  return db.prepare(`${baseTicketSelect()}
    WHERE t.customer_id = ? ${archivedClause}
    ORDER BY CASE WHEN t.status IN ('open','assigned','en_route','in_progress','waiting_customer') THEN 0 ELSE 1 END,
      COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC
  `).all(customerId).map((row) => decorateTicket(row));
}

function getTicketById(id) {
  return decorateTicket(db.prepare(`${baseTicketSelect()} WHERE t.id = ?`).get(id));
}

function getTicketMessages(ticketId, options = {}) {
  const afterId = Math.max(0, Number(options.afterId || 0) || 0);
  return db.prepare(`SELECT * FROM ticket_messages WHERE ticket_id = ? AND id > ? ORDER BY id ASC`).all(ticketId, afterId);
}

function safeJson(value, fallback = {}) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function recordTicketEvent(ticketId, data = {}) {
  const cleanTicketId = Number(ticketId || 0);
  if (!cleanTicketId) return null;
  const idempotencyKey = normalizeText(data.idempotencyKey, 180) || null;
  const result = db.prepare(`
    INSERT OR IGNORE INTO ticket_events
      (ticket_id, task_id, event_type, status, actor_type, actor_id, actor_name, message, metadata_json, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
  `).run(
    cleanTicketId,
    Number(data.taskId || 0) || null,
    normalizeText(data.eventType, 48) || 'updated',
    normalizeText(data.status, 32),
    normalizeText(data.actorType, 24) || 'system',
    Number(data.actorId || 0) || null,
    normalizeText(data.actorName, 160),
    normalizeText(data.message, 1000),
    JSON.stringify(data.metadata && typeof data.metadata === 'object' ? data.metadata : {}),
    idempotencyKey,
    data.createdAt || null
  );
  if (result.changes) return db.prepare('SELECT * FROM ticket_events WHERE id = ?').get(result.lastInsertRowid);
  return idempotencyKey
    ? db.prepare('SELECT * FROM ticket_events WHERE idempotency_key = ?').get(idempotencyKey)
    : null;
}

function eventLabel(eventType, status = '') {
  return ({
    created: 'Keluhan diterima',
    assigned: 'Teknisi ditugaskan',
    reassigned: 'Teknisi diganti',
    departed: 'Teknisi menuju lokasi',
    started: 'Perbaikan dimulai',
    progress: 'Ada perkembangan pekerjaan',
    waiting_customer: 'Menunggu balasan pelanggan',
    customer_followup: 'Pengingat pelanggan dikirim',
    customer_resumed: 'Pelanggan membalas',
    auto_closed: 'Ditutup otomatis',
    completed: 'Perbaikan selesai',
    reopened: 'Tiket dibuka kembali',
    cancelled: 'Tiket dibatalkan'
  })[eventType] || statusLabel(status);
}

function getTicketTimeline(ticketId) {
  const ticket = getTicketById(ticketId);
  if (!ticket) return [];
  const rows = db.prepare('SELECT * FROM ticket_events WHERE ticket_id = ? ORDER BY datetime(created_at) ASC, id ASC').all(ticket.id);
  const events = rows.map((row) => ({
    id: Number(row.id || 0),
    type: row.event_type,
    status: row.status || '',
    label: eventLabel(row.event_type, row.status),
    actorType: row.actor_type || 'system',
    actorName: row.actor_name || '',
    message: row.message || '',
    metadata: safeJson(row.metadata_json, {}),
    createdAt: row.created_at || null
  }));
  const hasType = (type) => events.some((event) => event.type === type);
  const inferred = [];
  if (!hasType('created') && ticket.created_at) inferred.push({ id: 0, type: 'created', status: 'open', label: eventLabel('created'), actorType: 'customer', actorName: ticket.customer_name || 'Pelanggan', message: ticket.subject || '', metadata: {}, createdAt: ticket.created_at });
  if (!hasType('assigned') && ticket.assigned_at) inferred.push({ id: 0, type: 'assigned', status: 'assigned', label: eventLabel('assigned'), actorType: 'system', actorName: ticket.technician_name || '', message: ticket.technician_name ? `${ticket.technician_name} ditugaskan.` : '', metadata: {}, createdAt: ticket.assigned_at });
  if (!hasType('started') && ticket.technician_task_started_at) inferred.push({ id: 0, type: 'started', status: 'in_progress', label: eventLabel('started'), actorType: 'technician', actorName: ticket.technician_name || '', message: '', metadata: {}, createdAt: ticket.technician_task_started_at });
  const completedAt = ticket.technician_task_completed_at || ticket.closed_at;
  if (!hasType('completed') && ticket.status === 'resolved' && completedAt) inferred.push({ id: 0, type: 'completed', status: 'resolved', label: eventLabel('completed'), actorType: 'technician', actorName: ticket.technician_name || '', message: ticket.technician_task_completion_note || ticket.resolution_note || '', metadata: {}, createdAt: completedAt });
  return [...events, ...inferred].sort((left, right) => {
    const byDate = String(left.createdAt || '').localeCompare(String(right.createdAt || ''));
    return byDate || Number(left.id || 0) - Number(right.id || 0);
  });
}

function startTicketTracking(ticketId, technicianId) {
  const activeOther = db.prepare(`
    SELECT ticket_id FROM ticket_tracking_sessions
    WHERE technician_id = ? AND ended_at IS NULL AND ticket_id <> ? LIMIT 1
  `).get(Number(technicianId), Number(ticketId));
  if (activeOther) throw new Error(`Selesaikan tracking tiket #${activeOther.ticket_id} terlebih dahulu.`);
  db.prepare(`
    INSERT INTO ticket_tracking_sessions (ticket_id, technician_id)
    SELECT ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM ticket_tracking_sessions WHERE ticket_id = ? AND technician_id = ? AND ended_at IS NULL
    )
  `).run(Number(ticketId), Number(technicianId), Number(ticketId), Number(technicianId));
}

function stopTicketTracking(ticketId, reason = 'completed') {
  db.prepare(`
    UPDATE ticket_tracking_sessions
    SET ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP), ended_reason = ?, updated_at = CURRENT_TIMESTAMP
    WHERE ticket_id = ? AND ended_at IS NULL
  `).run(normalizeText(reason, 48), Number(ticketId));
}

function normalizePhoneForLink(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  return digits;
}

function getTicketTrackingState(ticketId, customerId = null) {
  const ticket = getTicketById(ticketId);
  if (!ticket || (customerId && Number(ticket.customer_id) !== Number(customerId))) return null;
  const active = ACTIVE_TICKET_STATUSES.includes(ticket.status);
  const phone = active ? normalizePhoneForLink(ticket.technician_phone) : '';
  const session = db.prepare(`
    SELECT session.*, location.lat, location.lng, location.accuracy,
      location.updated_at AS location_updated_at,
      CASE WHEN location.sharing_enabled = 1
        AND location.lat IS NOT NULL AND location.lng IS NOT NULL
        AND datetime(location.updated_at) >= datetime('now', '-3 minutes')
      THEN 1 ELSE 0 END AS location_is_live
    FROM ticket_tracking_sessions session
    LEFT JOIN employee_live_locations location
      ON location.role = 'technician' AND location.employee_id = session.technician_id
    WHERE session.ticket_id = ? AND session.ended_at IS NULL
    ORDER BY session.id DESC LIMIT 1
  `).get(ticket.id);
  const showLocation = active && ['en_route', 'in_progress'].includes(ticket.status) && Number(session?.location_is_live || 0) === 1;
  return {
    ticket: {
      id: ticket.id,
      status: ticket.status,
      statusLabel: ticket.status_label,
      subject: ticket.subject || '',
      updatedAt: ticket.updated_at || null,
      resolutionNote: ticket.technician_task_completion_note || ticket.resolution_note || ''
    },
    technician: ticket.technician_id ? {
      id: Number(ticket.technician_id),
      name: ticket.technician_name || 'Teknisi',
      phone,
      callUrl: phone ? `tel:+${phone}` : '',
      whatsappUrl: phone ? `https://wa.me/${phone}` : ''
    } : null,
    timeline: getTicketTimeline(ticket.id),
    location: showLocation ? {
      lat: Number(session.lat),
      lng: Number(session.lng),
      accuracy: Math.max(0, Number(session.accuracy || 0) || 0),
      updatedAt: session.location_updated_at,
      live: true
    } : null,
    tracking: {
      active: Boolean(active && session),
      state: showLocation ? 'live' : session ? 'stale' : 'inactive',
      startedAt: session?.started_at || null,
      refreshAfter: 15
    }
  };
}

function getCustomerTechnicalHistory(customerId) {
  const tickets = getTicketsByCustomerId(customerId, { includeArchived: true }).map((ticket) => ({
    kind: 'ticket',
    id: Number(ticket.id || 0),
    ticketId: Number(ticket.id || 0),
    taskId: Number(ticket.technician_task_id || 0) || null,
    technicianId: Number(ticket.technician_id || 0) || 0,
    subject: ticket.subject || 'Laporan gangguan',
    message: ticket.technician_task_completion_note || ticket.resolution_note || ticket.message || '',
    status: ticket.status,
    statusLabel: ticket.status_label,
    technicianName: ticket.technician_name || '',
    startedAt: ticket.technician_task_started_at || null,
    completedAt: ticket.technician_task_completed_at || ticket.closed_at || null,
    createdAt: ticket.created_at || '',
    updatedAt: ticket.technician_task_completed_at || ticket.closed_at || ticket.updated_at || '',
    evidence: ticket.technician_task_id
      ? db.prepare('SELECT public_url, original_name FROM technician_task_evidence WHERE task_id = ? ORDER BY id').all(ticket.technician_task_id)
      : [],
    timeline: getTicketTimeline(ticket.id),
    legacy: !ticket.technician_task_id
  }));
  const standalone = db.prepare(`
    SELECT task.*, tech.name AS technician_name
    FROM technician_tasks task
    LEFT JOIN technicians tech ON tech.id = task.technician_id
    WHERE task.customer_id = ? AND task.ticket_id IS NULL
  `).all(Number(customerId)).map((task) => ({
    kind: 'task',
    id: Number(task.id || 0),
    ticketId: null,
    taskId: Number(task.id || 0),
    technicianId: Number(task.technician_id || 0) || 0,
    subject: task.title || 'Pekerjaan teknisi',
    message: task.completion_note || task.description || '',
    status: task.status === 'done' ? 'resolved' : task.status,
    statusLabel: task.status === 'done' ? 'Selesai' : statusLabel(task.status),
    technicianName: task.technician_name || '',
    startedAt: task.started_at || null,
    completedAt: task.completed_at || null,
    createdAt: task.created_at || '',
    updatedAt: task.completed_at || task.updated_at || task.created_at || '',
    evidence: db.prepare('SELECT public_url, original_name FROM technician_task_evidence WHERE task_id = ? ORDER BY id').all(task.id),
    timeline: [],
    legacy: false
  }));
  return [...tickets, ...standalone].sort((left, right) => {
    const byDate = String(right.completedAt || right.updatedAt || right.createdAt || '').localeCompare(String(left.completedAt || left.updatedAt || left.createdAt || ''));
    if (byDate) return byDate;
    return Number(right.id || 0) - Number(left.id || 0);
  });
}

function getTicketMessageById(id) {
  return db.prepare('SELECT * FROM ticket_messages WHERE id = ?').get(id);
}

function addTicketMessage(ticketId, data = {}) {
  const ticket = getTicketById(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  const requestedSender = normalizeText(data.sender_type, 24).toLowerCase();
  const senderType = ['admin', 'technician', 'customer', 'system'].includes(requestedSender) ? requestedSender : 'customer';
  if (['resolved', 'cancelled'].includes(ticket.status) && senderType !== 'system' && data.allow_resolved_reply !== true) {
    throw new Error('Tiket sudah selesai. Buka kembali tiket sebelum membalas.');
  }
  const message = normalizeText(data.message, 5000);
  const imageUrl = normalizeText(data.image_url, 500);
  const imageOriginalName = normalizeText(data.image_original_name, 260);
  const telegramChatId = normalizeText(data.telegram_chat_id, 80);
  const telegramMessageId = normalizeText(data.telegram_message_id, 80);
  if (!message && !imageUrl) throw new Error('Pesan atau gambar wajib diisi.');
  const isStaff = senderType === 'admin' || senderType === 'technician';
  const waitForCustomer = isStaff && (data.wait_for_customer === true || data.wait_for_customer === 1 || String(data.wait_for_customer || '') === '1');
  const waitSettings = getCustomerWaitSettings();
  const waitStartedAt = new Date().toISOString();
  const followupDueAt = waitForCustomer ? addMinutes(new Date(waitStartedAt), waitSettings.reminderMinutes) : null;

  const tx = db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO ticket_messages
        (ticket_id, sender_type, sender_name, message, image_url, image_original_name, telegram_chat_id, telegram_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ticketId, senderType, normalizeText(data.sender_name, 160), message, imageUrl, imageOriginalName, telegramChatId, telegramMessageId);

    if (isStaff) {
      db.prepare(`
        UPDATE tickets SET
          status = CASE WHEN ? = 1 THEN 'waiting_customer' WHEN status IN ('open','assigned') THEN 'in_progress' ELSE status END,
          waiting_customer_at = CASE WHEN ? = 1 THEN ? ELSE waiting_customer_at END,
          followup_due_at = CASE WHEN ? = 1 THEN ? ELSE followup_due_at END,
          followup_sent_at = CASE WHEN ? = 1 THEN NULL ELSE followup_sent_at END,
          auto_close_due_at = CASE WHEN ? = 1 THEN NULL ELSE auto_close_due_at END,
          auto_closed_at = CASE WHEN ? = 1 THEN NULL ELSE auto_closed_at END,
          first_response_at = COALESCE(first_response_at, CURRENT_TIMESTAMP),
          last_message_at = CURRENT_TIMESTAMP,
          last_admin_reply_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(waitForCustomer ? 1 : 0, waitForCustomer ? 1 : 0, waitStartedAt,
        waitForCustomer ? 1 : 0, followupDueAt, waitForCustomer ? 1 : 0,
        waitForCustomer ? 1 : 0, waitForCustomer ? 1 : 0, ticketId);
      db.prepare(`
        UPDATE technician_tasks SET status = CASE WHEN ? = 1 THEN 'waiting_customer' ELSE 'in_progress' END,
          started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
        WHERE ticket_id = ? AND status = 'assigned'
      `).run(waitForCustomer ? 1 : 0, ticketId);
      if (waitForCustomer) {
        db.prepare(`UPDATE technician_tasks SET status='waiting_customer', updated_at=CURRENT_TIMESTAMP WHERE ticket_id=? AND status='in_progress'`).run(ticketId);
        recordTicketEvent(ticketId, {
          taskId: ticket.technician_task_id,
          eventType: 'waiting_customer', status: 'waiting_customer', actorType: senderType,
          actorId: Number(data.sender_id || 0) || null, actorName: normalizeText(data.sender_name, 160),
          message: `Menunggu balasan pelanggan. Pengingat dikirim dalam ${waitSettings.reminderMinutes} menit.`,
          metadata: { reminderMinutes: waitSettings.reminderMinutes, closeMinutes: waitSettings.closeMinutes },
          idempotencyKey: `ticket:${ticketId}:wait:${waitStartedAt}`
        });
      }
    } else if (senderType === 'customer') {
      db.prepare(`
        UPDATE tickets SET
          status = CASE WHEN status = 'waiting_customer' THEN 'in_progress' ELSE status END,
          waiting_customer_at = CASE WHEN status = 'waiting_customer' THEN NULL ELSE waiting_customer_at END,
          followup_due_at = NULL,
          followup_sent_at = NULL,
          auto_close_due_at = NULL,
          auto_closed_at = NULL,
          last_message_at = CURRENT_TIMESTAMP,
          last_customer_reply_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(ticketId);
      if (ticket.status === 'waiting_customer') {
        db.prepare(`UPDATE technician_tasks SET status='in_progress', updated_at=CURRENT_TIMESTAMP WHERE ticket_id=? AND status='waiting_customer'`).run(ticketId);
        recordTicketEvent(ticketId, {
          taskId: ticket.technician_task_id,
          eventType: 'customer_resumed', status: 'in_progress', actorType: 'customer',
          actorId: ticket.customer_id, actorName: ticket.customer_name || normalizeText(data.sender_name, 160),
          message: 'Pelanggan membalas sebelum tiket ditutup otomatis.'
        });
      }
    } else {
      db.prepare('UPDATE tickets SET last_message_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(ticketId);
    }
    return inserted.lastInsertRowid;
  });
  return getTicketMessageById(tx());
}

function createTicket(customerId, subject, message, options = {}) {
  const creatorType = options.actor_type === 'admin' ? 'admin' : 'customer';
  const cleanSubject = normalizeText(subject, 180);
  const cleanMessage = normalizeText(message, 5000);
  const imageUrl = normalizeText(options.image_url, 500);
  if (!cleanSubject) throw new Error('Judul keluhan wajib diisi.');
  if (!cleanMessage && !imageUrl) throw new Error('Detail keluhan atau gambar wajib diisi.');
  const rule = getCategoryRule(options.category);
  const priority = normalizePriority(options.priority, rule.priority);
  const now = new Date();
  const responseDueAt = addMinutes(now, rule.responseMinutes);
  const resolutionDueAt = addMinutes(now, rule.resolutionMinutes);

  const tx = db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO tickets
        (customer_id, subject, message, category, priority, response_due_at, resolution_due_at, last_message_at, last_customer_reply_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CASE WHEN ?='customer' THEN CURRENT_TIMESTAMP ELSE NULL END)
    `).run(customerId, cleanSubject, cleanMessage || 'Mengirim gambar.', rule.key, priority, responseDueAt, resolutionDueAt, creatorType);
    const ticketId = inserted.lastInsertRowid;
    const firstMessage = db.prepare(`
      INSERT INTO ticket_messages (ticket_id, sender_type, sender_name, message, image_url, image_original_name)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(ticketId, creatorType, normalizeText(options.sender_name, 160), cleanMessage, imageUrl, normalizeText(options.image_original_name, 260));
    recordTicketEvent(ticketId, {
      eventType: 'created', status: 'open', actorType: creatorType, actorId: creatorType === 'admin' ? options.actor_id : customerId,
      actorName: normalizeText(options.sender_name, 160), message: cleanSubject,
      idempotencyKey: `ticket:${ticketId}:created`
    });
    return { ticketId, firstMessageId: firstMessage.lastInsertRowid, lastInsertRowid: ticketId };
  });
  return tx();
}

function assignTicket(id, technicianId, actorName = 'Admin') {
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (['resolved', 'cancelled'].includes(ticket.status)) throw new Error('Tiket yang sudah selesai tidak dapat ditugaskan.');
  const tech = db.prepare('SELECT id, name FROM technicians WHERE id = ? AND is_active = 1').get(Number(technicianId));
  if (!tech) throw new Error('Teknisi aktif tidak ditemukan.');
  const rule = getCategoryRule(ticket.category);
  const taskPriority = ticket.priority === 'urgent' ? 'urgent' : ticket.priority === 'high' ? 'high' : ticket.priority === 'low' ? 'low' : 'medium';
  if (Number(ticket.technician_id || 0) === Number(tech.id) && ticket.status === 'assigned' && ticket.technician_task_id) {
    return ticket;
  }

  db.transaction(() => {
    if (ticket.technician_id && Number(ticket.technician_id) !== Number(tech.id)) stopTicketTracking(ticket.id, 'reassigned');
    db.prepare(`UPDATE tickets SET technician_id = ?, status = 'assigned', assigned_at = CURRENT_TIMESTAMP,
      waiting_customer_at=NULL,followup_due_at=NULL,followup_sent_at=NULL,auto_close_due_at=NULL,auto_closed_at=NULL,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(tech.id, ticket.id);
    const existingTask = db.prepare('SELECT id FROM technician_tasks WHERE ticket_id = ?').get(ticket.id);
    if (existingTask) {
      db.prepare(`UPDATE technician_tasks SET technician_id = ?, priority = ?, status = 'assigned', started_at = NULL,
        completed_at = NULL, completion_note = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(tech.id, taskPriority, existingTask.id);
    } else {
      db.prepare(`
        INSERT INTO technician_tasks
          (ticket_id, title, task_type, description, customer_id, customer_name, customer_phone, customer_address,
           technician_id, priority, status, due_date, created_by_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', date(?), ?)
      `).run(ticket.id, `Tiket #${ticket.id} - ${ticket.subject}`, rule.taskType, ticket.message || '', ticket.customer_id,
        ticket.customer_name || '', ticket.customer_phone || '', ticket.customer_address || '', tech.id, taskPriority,
        ticket.resolution_due_at || new Date().toISOString(), normalizeText(actorName, 160));
    }
    addTicketMessage(ticket.id, {
      sender_type: 'system',
      sender_name: 'Sistem',
      message: `Tiket ditugaskan kepada ${tech.name || 'teknisi'}.`
    });
    recordTicketEvent(ticket.id, {
      taskId: existingTask?.id,
      eventType: ticket.technician_id && Number(ticket.technician_id) !== Number(tech.id) ? 'reassigned' : 'assigned',
      status: 'assigned', actorType: 'admin', actorName,
      message: `${tech.name || 'Teknisi'} ditugaskan menangani tiket.`
    });
  })();
  return getTicketById(ticket.id);
}

function updateTicketMetadata(id, data = {}) {
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  const rule = getCategoryRule(data.category || ticket.category);
  const priority = normalizePriority(data.priority, ticket.priority || rule.priority);
  const origin = new Date(ticket.created_at || Date.now());
  const safeOrigin = Number.isNaN(origin.getTime()) ? new Date() : origin;
  db.prepare(`
    UPDATE tickets SET category = ?, priority = ?, response_due_at = ?, resolution_due_at = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(rule.key, priority, addMinutes(safeOrigin, rule.responseMinutes), addMinutes(safeOrigin, rule.resolutionMinutes), ticket.id);
  return getTicketById(ticket.id);
}

function updateTicketStatus(id, status, technicianId = null, options = {}) {
  const nextStatus = normalizeTicketStatus(status);
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (technicianId && Number(ticket.technician_id || 0) !== Number(technicianId)) throw new Error('Tiket ini tidak ditugaskan kepada Anda.');
  if (technicianId) {
    const allowedTechnicianTransitions = {
      assigned: ['en_route', 'in_progress'],
      en_route: ['en_route', 'in_progress'],
      in_progress: ['in_progress', 'waiting_customer'],
      waiting_customer: ['waiting_customer', 'in_progress'],
      resolved: ['resolved']
    };
    if (!(allowedTechnicianTransitions[ticket.status] || []).includes(nextStatus)) {
      throw new Error('Perubahan status tiket tidak valid untuk teknisi.');
    }
  }
  const note = normalizeText(options.resolutionNote, 2000);
  const now = new Date().toISOString();
  const closedAt = nextStatus === 'resolved' ? (ticket.closed_at || now) : null;
  const waitingAt = nextStatus === 'waiting_customer' ? now : null;
  if (ticket.status === nextStatus && nextStatus !== 'resolved') return ticket;
  const actorType = normalizeText(options.actorType, 24) || (technicianId ? 'technician' : 'admin');
  const actorId = Number(options.actorId || technicianId || 0) || null;
  const actorName = normalizeText(options.actorName, 160);
  const eventType = options.eventType || (nextStatus === 'assigned' ? 'assigned'
    : nextStatus === 'en_route' ? 'departed'
      : nextStatus === 'in_progress' ? 'started'
        : nextStatus === 'resolved' ? 'completed'
          : nextStatus === 'cancelled' ? 'cancelled' : 'updated');

  db.transaction(() => {
    db.prepare(`
      UPDATE tickets SET status = ?, closed_at = ?, waiting_customer_at = ?,
        followup_due_at = NULL, followup_sent_at = NULL, auto_close_due_at = NULL, auto_closed_at = NULL,
        resolution_note = CASE WHEN ? <> '' THEN ? ELSE resolution_note END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextStatus, closedAt, waitingAt, note, note, ticket.id);
    const task = db.prepare('SELECT id FROM technician_tasks WHERE ticket_id = ?').get(ticket.id);
    if (task) {
      const taskStatus = nextStatus === 'resolved' ? 'done'
        : nextStatus === 'cancelled' ? 'cancelled'
          : nextStatus === 'waiting_customer' ? 'waiting_customer'
            : nextStatus === 'in_progress' ? 'in_progress'
              : nextStatus === 'en_route' ? 'en_route' : 'assigned';
      db.prepare(`
        UPDATE technician_tasks SET status = ?,
          started_at = CASE WHEN ? IN ('in_progress','waiting_customer','done') THEN COALESCE(started_at, ?) ELSE started_at END,
          completed_at = CASE WHEN ? = 'done' THEN COALESCE(completed_at, ?) WHEN ? IN ('assigned','en_route','in_progress') THEN NULL ELSE completed_at END,
          completion_note = CASE WHEN ? <> '' THEN ? ELSE completion_note END,
          updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(taskStatus, taskStatus, now, taskStatus, closedAt || now, taskStatus, note, note, task.id);
      db.prepare(`
        UPDATE technician_compensation_items
        SET status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE task_id = ? AND payroll_id IS NULL
          AND status IN ('pending','waiting_resolution')
      `).run(taskStatus === 'done' ? 'pending' : 'waiting_resolution', task.id);
    }
    if (nextStatus === 'en_route') startTicketTracking(ticket.id, Number(ticket.technician_id || technicianId));
    if (['resolved', 'cancelled'].includes(nextStatus)) stopTicketTracking(ticket.id, nextStatus);
    recordTicketEvent(ticket.id, {
      taskId: task?.id,
      eventType,
      status: nextStatus,
      actorType,
      actorId,
      actorName,
      message: note || normalizeText(options.message, 1000),
      idempotencyKey: normalizeText(options.idempotencyKey, 180) || null,
      createdAt: options.createdAt || null
    });
  })();
  return getTicketById(ticket.id);
}

function completeTicketWork(id, technicianId, note = '') {
  if (!normalizeText(note, 2000)) throw new Error('Catatan hasil pekerjaan wajib diisi.');
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (ticket.status === 'waiting_customer') return ticket;
  const waitSettings = getCustomerWaitSettings();
  const waitStartedAt = new Date().toISOString();
  updateTicketStatus(id, 'waiting_customer', technicianId, {
    resolutionNote: note,
    actorType: 'technician',
    actorId: technicianId,
    actorName: ticket.technician_name || 'Teknisi',
    eventType: 'work_submitted',
    message: `${note} Menunggu konfirmasi pelanggan.`,
    idempotencyKey: `ticket:${ticket.id}:work-submitted:${ticket.technician_task_id || 0}:${ticket.technician_task_started_at || ticket.updated_at || 'initial'}`
  });
  db.prepare(`UPDATE tickets SET waiting_customer_at = COALESCE(waiting_customer_at, ?),
    followup_due_at = COALESCE(followup_due_at, ?), followup_sent_at = NULL,
    auto_close_due_at = NULL, auto_closed_at = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'waiting_customer'`)
    .run(waitStartedAt, addMinutes(new Date(waitStartedAt), waitSettings.reminderMinutes), ticket.id);
  stopTicketTracking(ticket.id, 'waiting_customer');
  return getTicketById(ticket.id);
}

function departTicket(id, technicianId, actorName = '') {
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  return updateTicketStatus(id, 'en_route', technicianId, {
    actorType: 'technician', actorId: technicianId,
    actorName: actorName || ticket.technician_name || 'Teknisi',
    eventType: 'departed', message: 'Teknisi sedang menuju lokasi pelanggan.'
  });
}

function startTicketWork(id, technicianId, actorName = '') {
  const ticket = getTicketById(id);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  return updateTicketStatus(id, 'in_progress', technicianId, {
    actorType: 'technician', actorId: technicianId,
    actorName: actorName || ticket.technician_name || 'Teknisi',
    eventType: 'started', message: 'Teknisi mulai melakukan perbaikan.'
  });
}

function confirmResolution(id, customerId, data = {}) {
  const ticket = getTicketById(id);
  if (!ticket || Number(ticket.customer_id) !== Number(customerId)) throw new Error('Tiket tidak ditemukan.');
  if (ticket.status !== 'waiting_customer') throw new Error('Tiket belum menunggu konfirmasi pelanggan.');
  const fixed = data.fixed === true || String(data.fixed) === 'true' || String(data.result) === 'fixed';
  if (!fixed) {
    db.transaction(() => {
      db.prepare(`UPDATE tickets SET status = 'assigned', waiting_customer_at = NULL, followup_due_at=NULL,
        followup_sent_at=NULL, auto_close_due_at=NULL, auto_closed_at=NULL, reopened_at = CURRENT_TIMESTAMP,
        closed_at = NULL, resolution_note = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(ticket.id);
      db.prepare(`UPDATE technician_tasks SET status = 'assigned', started_at = NULL, completed_at = NULL,
        completion_note = '', updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?`).run(ticket.id);
      db.prepare(`UPDATE technician_compensation_items SET status = 'waiting_resolution', updated_at = CURRENT_TIMESTAMP
        WHERE task_id = ? AND payroll_id IS NULL AND status = 'pending'`).run(ticket.technician_task_id);
      stopTicketTracking(ticket.id, 'customer_not_fixed');
      recordTicketEvent(ticket.id, { taskId: ticket.technician_task_id, eventType: 'reopened', status: 'assigned', actorType: 'customer', actorId: customerId, actorName: ticket.customer_name || 'Pelanggan', message: 'Pelanggan menyatakan kendala masih terjadi.' });
      addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: 'Pelanggan menyatakan kendala masih terjadi. Tiket dibuka kembali.' });
    })();
    return getTicketById(ticket.id);
  }
  const rating = Math.max(1, Math.min(5, Number(data.rating || 0) || 0)) || null;
  const feedback = normalizeText(data.feedback, 1000);
  db.transaction(() => {
    db.prepare(`UPDATE tickets SET status = 'resolved', closed_at = CURRENT_TIMESTAMP, followup_due_at=NULL,
      followup_sent_at=NULL, auto_close_due_at=NULL, customer_rating = ?, customer_feedback = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(rating, feedback, ticket.id);
    db.prepare(`UPDATE technician_tasks SET status = 'done', completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?`).run(ticket.id);
    db.prepare(`UPDATE technician_compensation_items SET status = 'pending', updated_at = CURRENT_TIMESTAMP
      WHERE task_id = ? AND payroll_id IS NULL AND status = 'waiting_resolution'`).run(ticket.technician_task_id);
    stopTicketTracking(ticket.id, 'confirmed');
    recordTicketEvent(ticket.id, { taskId: ticket.technician_task_id, eventType: 'completed', status: 'resolved', actorType: 'customer', actorId: customerId, actorName: ticket.customer_name || 'Pelanggan', message: feedback || 'Pelanggan mengonfirmasi kendala selesai.' });
    addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: 'Pelanggan mengonfirmasi bahwa kendala sudah selesai.' });
  })();
  return getTicketById(ticket.id);
}

function reopenTicket(id, customerId) {
  const ticket = getTicketById(id);
  if (!ticket || Number(ticket.customer_id) !== Number(customerId)) throw new Error('Tiket tidak ditemukan.');
  if (ticket.status !== 'resolved') throw new Error('Hanya tiket selesai yang dapat dibuka kembali.');
  const closedAt = new Date(ticket.closed_at || ticket.updated_at || 0);
  if (Number.isNaN(closedAt.getTime()) || Date.now() - closedAt.getTime() > 7 * 24 * 60 * 60 * 1000) {
    throw new Error('Masa buka kembali sudah lewat. Silakan buat tiket baru.');
  }
  db.transaction(() => {
    db.prepare(`UPDATE tickets SET status = 'assigned', reopened_at = CURRENT_TIMESTAMP, closed_at = NULL,
      waiting_customer_at = NULL, followup_due_at=NULL, followup_sent_at=NULL, auto_close_due_at=NULL,
      auto_closed_at=NULL, resolution_note = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(ticket.id);
    db.prepare(`UPDATE technician_tasks SET status = 'assigned', started_at = NULL, completed_at = NULL,
      completion_note = '', updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?`).run(ticket.id);
    db.prepare(`UPDATE technician_compensation_items SET status = 'waiting_resolution', updated_at = CURRENT_TIMESTAMP
      WHERE task_id = ? AND payroll_id IS NULL AND status = 'pending'`).run(ticket.technician_task_id);
    stopTicketTracking(ticket.id, 'reopened');
    recordTicketEvent(ticket.id, {
      taskId: ticket.technician_task_id,
      eventType: 'reopened', status: 'assigned', actorType: 'customer', actorId: customerId,
      actorName: ticket.customer_name || 'Pelanggan', message: 'Pelanggan membuka kembali tiket.'
    });
    addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: 'Tiket dibuka kembali oleh pelanggan.' });
  })();
  return getTicketById(ticket.id);
}

function markTicketRead(ticketId, actorType, actorId, lastMessageId = null) {
  const ticket = getTicketById(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  const resolvedLastId = Number(lastMessageId || ticket.last_message_id || 0) || 0;
  db.prepare(`
    INSERT INTO ticket_read_states (ticket_id, actor_type, actor_id, last_read_message_id, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(ticket_id, actor_type, actor_id)
    DO UPDATE SET last_read_message_id = MAX(ticket_read_states.last_read_message_id, excluded.last_read_message_id), updated_at = CURRENT_TIMESTAMP
  `).run(ticket.id, normalizeText(actorType, 24), Number(actorId || 0) || 0, resolvedLastId);
  return resolvedLastId;
}

function getUnreadTicketCount(actorType, actorId) {
  const cleanActorType = normalizeText(actorType, 24);
  const cleanActorId = Number(actorId || 0) || 0;
  const ownershipClause = cleanActorType === 'customer'
    ? 'AND t.customer_id = ?'
    : cleanActorType === 'technician'
      ? 'AND t.technician_id = ?'
      : '';
  const visibilityClause = cleanActorType === 'customer'
    ? "AND (t.status IN ('open','assigned','en_route','in_progress','waiting_customer') OR (t.status = 'resolved' AND datetime(t.updated_at) >= datetime('now', '-7 days')))"
    : "AND t.status IN ('open','assigned','en_route','in_progress','waiting_customer')";
  const ownershipParams = ownershipClause ? [cleanActorId] : [];
  return db.prepare(`
    SELECT COUNT(1) AS count FROM tickets t
    WHERE t.archived_at IS NULL
      ${ownershipClause}
      ${visibilityClause}
      AND EXISTS (SELECT 1 FROM ticket_messages tm WHERE tm.ticket_id = t.id)
      AND COALESCE((SELECT trs.last_read_message_id FROM ticket_read_states trs WHERE trs.ticket_id = t.id AND trs.actor_type = ? AND trs.actor_id = ?), 0)
        < COALESCE((SELECT MAX(tm.id) FROM ticket_messages tm WHERE tm.ticket_id = t.id), 0)
  `).get(...ownershipParams, cleanActorType, cleanActorId).count;
}

function getCustomerWidgetTickets(customerId, options = {}) {
  const cleanCustomerId = Number(customerId || 0);
  if (!cleanCustomerId) return [];
  const limit = Math.max(1, Math.min(30, Number(options.limit || 12) || 12));
  const rows = db.prepare(`
    SELECT t.*,
      tech.name AS technician_name,
      COALESCE((
        SELECT COUNT(1) FROM ticket_messages tm
        WHERE tm.ticket_id=t.id AND tm.sender_type IN ('admin','technician','system')
          AND tm.id > COALESCE((
            SELECT trs.last_read_message_id FROM ticket_read_states trs
            WHERE trs.ticket_id=t.id AND trs.actor_type='customer' AND trs.actor_id=?
          ),0)
      ),0) AS unread_count,
      (SELECT tm.message FROM ticket_messages tm WHERE tm.ticket_id=t.id ORDER BY tm.id DESC LIMIT 1) AS last_message,
      (SELECT tm.sender_type FROM ticket_messages tm WHERE tm.ticket_id=t.id ORDER BY tm.id DESC LIMIT 1) AS last_sender_type,
      (SELECT tm.created_at FROM ticket_messages tm WHERE tm.ticket_id=t.id ORDER BY tm.id DESC LIMIT 1) AS last_message_created_at
    FROM tickets t
    LEFT JOIN technicians tech ON tech.id=t.technician_id
    WHERE t.customer_id=? AND t.archived_at IS NULL
      AND (t.status IN ('open','assigned','en_route','in_progress','waiting_customer')
        OR (t.status='resolved' AND datetime(t.updated_at) >= datetime('now','-7 days')))
    ORDER BY CASE WHEN COALESCE((
        SELECT COUNT(1) FROM ticket_messages tm
        WHERE tm.ticket_id=t.id AND tm.sender_type IN ('admin','technician','system')
          AND tm.id > COALESCE((
            SELECT trs.last_read_message_id FROM ticket_read_states trs
            WHERE trs.ticket_id=t.id AND trs.actor_type='customer' AND trs.actor_id=?
          ),0)
      ),0) > 0 THEN 0 ELSE 1 END,
      CASE WHEN t.status IN ('open','assigned','en_route','in_progress','waiting_customer') THEN 0 ELSE 1 END,
      COALESCE(t.last_message_at,t.updated_at,t.created_at) DESC
    LIMIT ?
  `).all(cleanCustomerId, cleanCustomerId, cleanCustomerId, limit);
  return rows.map((row) => {
    const ticket = decorateTicket(row);
    return {
      id: Number(ticket.id),
      subject: ticket.subject || `Tiket #${ticket.id}`,
      status: ticket.status,
      statusLabel: ticket.status_label,
      categoryLabel: ticket.category_label,
      technicianName: ticket.technician_name || '',
      unreadCount: Number(row.unread_count || 0),
      lastMessage: row.last_message || ticket.message || '',
      lastSenderType: row.last_sender_type || '',
      lastMessageAt: row.last_message_created_at || ticket.last_message_at || ticket.updated_at || ticket.created_at,
      waitingStage: ticket.customer_wait_stage,
      waitingDueAt: ticket.customer_wait_due_at,
      canReply: ACTIVE_TICKET_STATUSES.includes(ticket.status),
      canReopen: ticket.status === 'resolved' && Boolean(ticket.closed_at)
        && (Date.now() - new Date(ticket.closed_at).getTime()) <= (7 * 24 * 60 * 60 * 1000)
    };
  });
}

function getCustomerWidgetState(customerId) {
  const tickets = getCustomerWidgetTickets(customerId);
  const priority = tickets.find((ticket) => ticket.unreadCount > 0)
    || tickets.find((ticket) => ticket.canReply)
    || null;
  return {
    tickets,
    unreadCount: tickets.reduce((sum, ticket) => sum + Number(ticket.unreadCount || 0), 0),
    activeCount: tickets.filter((ticket) => ticket.canReply).length,
    priorityTicketId: priority?.id || null
  };
}

function archiveTicket(id, actorName = 'Admin') {
  return db.prepare(`UPDATE tickets SET archived_at = CURRENT_TIMESTAMP, archived_by_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(normalizeText(actorName, 160), id);
}

function autoCloseWaitingTickets(hours = 48) {
  const closeHours = Math.max(1, Number(hours || 48));
  const cutoff = new Date(Date.now() - closeHours * 60 * 60 * 1000).toISOString();
  const rows = db.prepare(`SELECT id FROM tickets WHERE archived_at IS NULL AND status = 'waiting_customer'
    AND waiting_customer_at IS NOT NULL AND followup_due_at IS NULL AND followup_sent_at IS NULL
    AND auto_close_due_at IS NULL AND datetime(waiting_customer_at) <= datetime(?)`).all(cutoff);
  rows.forEach((row) => {
    updateTicketStatus(row.id, 'resolved', null, { resolutionNote: `Ditutup otomatis setelah ${closeHours} jam tanpa tanggapan pelanggan.` });
    addTicketMessage(row.id, { sender_type: 'system', sender_name: 'Sistem', message: `Tiket ditutup otomatis setelah ${closeHours} jam tanpa tanggapan pelanggan.` });
  });
  return rows.map((row) => Number(row.id));
}

function processCustomerWaitAutomation(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (Number.isNaN(now.getTime())) throw new Error('Waktu pemrosesan tiket tidak valid.');
  const nowIso = now.toISOString();
  const waitSettings = getCustomerWaitSettings();
  const remindedIds = [];
  const closedIds = [];

  const reminderRows = db.prepare(`
    SELECT id,customer_id,waiting_customer_at,
      (SELECT task.id FROM technician_tasks task WHERE task.ticket_id=tickets.id LIMIT 1) AS technician_task_id
    FROM tickets
    WHERE archived_at IS NULL AND status='waiting_customer'
      AND followup_due_at IS NOT NULL AND followup_sent_at IS NULL
      AND datetime(followup_due_at) <= datetime(?)
    ORDER BY datetime(followup_due_at),id
    LIMIT 200
  `).all(nowIso);

  reminderRows.forEach((candidate) => {
    const applied = db.transaction(() => {
      const closeDueAt = addMinutes(now, waitSettings.closeMinutes);
      const result = db.prepare(`
        UPDATE tickets SET followup_sent_at=?,auto_close_due_at=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND archived_at IS NULL AND status='waiting_customer'
          AND followup_due_at IS NOT NULL AND followup_sent_at IS NULL
          AND datetime(followup_due_at) <= datetime(?)
      `).run(nowIso, closeDueAt, candidate.id, nowIso);
      if (!result.changes) return false;
      addTicketMessage(candidate.id, {
        sender_type: 'system', sender_name: 'Sistem',
        message: `Halo, apakah masih ada yang bisa kami bantu? Balas pesan ini dalam ${waitSettings.closeMinutes} menit agar tiket tetap aktif.`
      });
      recordTicketEvent(candidate.id, {
        taskId: candidate.technician_task_id,
        eventType: 'customer_followup', status: 'waiting_customer', actorType: 'system', actorName: 'Sistem',
        message: `Pengingat otomatis dikirim. Tiket akan ditutup dalam ${waitSettings.closeMinutes} menit jika tidak ada balasan.`,
        metadata: { closeDueAt, closeMinutes: waitSettings.closeMinutes },
        idempotencyKey: `ticket:${candidate.id}:followup:${candidate.waiting_customer_at || candidate.id}`
      });
      return true;
    })();
    if (applied) remindedIds.push(Number(candidate.id));
  });

  const closeRows = db.prepare(`
    SELECT id,customer_id,waiting_customer_at,
      (SELECT task.id FROM technician_tasks task WHERE task.ticket_id=tickets.id LIMIT 1) AS technician_task_id
    FROM tickets
    WHERE archived_at IS NULL AND status='waiting_customer'
      AND followup_sent_at IS NOT NULL AND auto_close_due_at IS NOT NULL
      AND datetime(auto_close_due_at) <= datetime(?)
    ORDER BY datetime(auto_close_due_at),id
    LIMIT 200
  `).all(nowIso);

  closeRows.forEach((candidate) => {
    const applied = db.transaction(() => {
      const note = 'Ditutup otomatis karena tidak ada tanggapan pelanggan setelah pengingat.';
      const result = db.prepare(`
        UPDATE tickets SET status='resolved',closed_at=?,auto_closed_at=?,resolution_note=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND archived_at IS NULL AND status='waiting_customer'
          AND followup_sent_at IS NOT NULL AND auto_close_due_at IS NOT NULL
          AND datetime(auto_close_due_at) <= datetime(?)
      `).run(nowIso, nowIso, note, candidate.id, nowIso);
      if (!result.changes) return false;
      db.prepare(`UPDATE technician_tasks SET status='done',completed_at=COALESCE(completed_at,?),
        completion_note=CASE WHEN completion_note='' THEN ? ELSE completion_note END,updated_at=CURRENT_TIMESTAMP
        WHERE ticket_id=? AND status='waiting_customer'`).run(nowIso, note, candidate.id);
      db.prepare(`UPDATE technician_compensation_items SET status='pending',updated_at=CURRENT_TIMESTAMP
        WHERE task_id=? AND payroll_id IS NULL AND status='waiting_resolution'`).run(candidate.technician_task_id);
      stopTicketTracking(candidate.id, 'auto_closed');
      addTicketMessage(candidate.id, {
        sender_type: 'system', sender_name: 'Sistem',
        message: 'Tiket ditutup otomatis karena belum ada tanggapan. Jika kendala masih terjadi, Anda dapat membuka kembali tiket ini.'
      });
      recordTicketEvent(candidate.id, {
        taskId: candidate.technician_task_id,
        eventType: 'auto_closed', status: 'resolved', actorType: 'system', actorName: 'Sistem',
        message: note,
        metadata: { autoClosedAt: nowIso },
        idempotencyKey: `ticket:${candidate.id}:auto-close:${candidate.waiting_customer_at || candidate.id}`
      });
      return true;
    })();
    if (applied) closedIds.push(Number(candidate.id));
  });

  return { remindedIds, closedIds };
}

function getSlaBreaches() {
  return getAllTickets({ status: 'late' }).filter((ticket) =>
    (ticket.response_overdue && !ticket.response_breach_notified_at)
    || (ticket.resolution_overdue && !ticket.resolution_breach_notified_at));
}

function markSlaBreachNotified(id, kind) {
  const column = kind === 'response' ? 'response_breach_notified_at' : 'resolution_breach_notified_at';
  return db.prepare(`UPDATE tickets SET ${column} = CURRENT_TIMESTAMP WHERE id = ?`).run(id);
}

function deleteTicket(id) {
  return archiveTicket(id, 'Admin');
}

function getTicketStats() {
  const rows = db.prepare(`SELECT status, COUNT(1) AS count FROM tickets WHERE archived_at IS NULL GROUP BY status`).all();
  const counts = Object.fromEntries(rows.map((row) => [normalizeTicketStatus(row.status), Number(row.count || 0)]));
  const late = db.prepare(`SELECT COUNT(1) AS count FROM tickets WHERE archived_at IS NULL AND status IN ('open','assigned','en_route','in_progress','waiting_customer') AND ((first_response_at IS NULL AND datetime(response_due_at) < CURRENT_TIMESTAMP) OR datetime(resolution_due_at) < CURRENT_TIMESTAMP)`).get().count;
  return {
    open: counts.open || 0,
    assigned: counts.assigned || 0,
    enRoute: counts.en_route || 0,
    inProgress: counts.in_progress || 0,
    waitingCustomer: counts.waiting_customer || 0,
    resolved: counts.resolved || 0,
    cancelled: counts.cancelled || 0,
    late: Number(late || 0),
    total: Object.values(counts).reduce((sum, count) => sum + count, 0)
  };
}

function setMessageTelegramId(messageId, telegramMessageId, telegramChatId = '') {
  const cleanTelegramId = normalizeText(telegramMessageId, 80);
  const cleanTelegramChatId = normalizeText(telegramChatId, 80);
  if (!messageId || !cleanTelegramId) return null;
  db.prepare('UPDATE ticket_messages SET telegram_message_id = ?, telegram_chat_id = ? WHERE id = ?').run(cleanTelegramId, cleanTelegramChatId, messageId);
  const row = getTicketMessageById(messageId);
  if (row?.ticket_id && cleanTelegramChatId) setTelegramMessageLink(row.ticket_id, cleanTelegramChatId, cleanTelegramId, 'ticket_message');
  return row;
}

function setTelegramMessageLink(ticketId, telegramChatId, telegramMessageId, purpose = 'ticket') {
  const cleanTicketId = Number(ticketId);
  const cleanChatId = normalizeText(telegramChatId, 80);
  const cleanMessageId = normalizeText(telegramMessageId, 80);
  if (!cleanTicketId || !cleanChatId || !cleanMessageId) return null;
  db.prepare(`INSERT INTO ticket_telegram_links (ticket_id, telegram_chat_id, telegram_message_id, purpose)
    VALUES (?, ?, ?, ?) ON CONFLICT(telegram_chat_id, telegram_message_id)
    DO UPDATE SET ticket_id = excluded.ticket_id, purpose = excluded.purpose`)
    .run(cleanTicketId, cleanChatId, cleanMessageId, normalizeText(purpose, 40));
  return { ticket_id: cleanTicketId, telegram_chat_id: cleanChatId, telegram_message_id: cleanMessageId };
}

function getTicketByTelegramMessageId(telegramMessageId, telegramChatId = '') {
  const cleanMessageId = normalizeText(telegramMessageId, 80);
  const cleanChatId = normalizeText(telegramChatId, 80);
  if (!cleanMessageId) return null;
  const row = cleanChatId
    ? db.prepare(`SELECT ticket_id FROM ticket_telegram_links WHERE telegram_message_id = ? AND telegram_chat_id = ? ORDER BY id DESC LIMIT 1`).get(cleanMessageId, cleanChatId)
    : db.prepare(`SELECT ticket_id FROM ticket_messages WHERE telegram_message_id = ? ORDER BY id DESC LIMIT 1`).get(cleanMessageId);
  return row ? getTicketById(row.ticket_id) : null;
}

function serializeMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    sender_type: row.sender_type,
    sender_name: row.sender_name || '',
    message: row.message || '',
    image_url: row.image_url || '',
    image_original_name: row.image_original_name || '',
    created_at: row.created_at
  };
}

module.exports = {
  TICKET_STATUSES,
  ACTIVE_TICKET_STATUSES,
  CATEGORY_RULES,
  normalizeTicketStatus,
  normalizeCategory,
  getCategoryRule,
  statusLabel,
  priorityLabel,
  getAllTickets,
  getRecentActiveTickets,
  getTicketsByCustomerId,
  getTicketById,
  getTicketMessages,
  addTicketMessage,
  getTicketMessageById,
  setMessageTelegramId,
  setTelegramMessageLink,
  getTicketByTelegramMessageId,
  createTicket,
  assignTicket,
  updateTicketMetadata,
  updateTicketStatus,
  departTicket,
  startTicketWork,
  completeTicketWork,
  confirmResolution,
  reopenTicket,
  markTicketRead,
  getUnreadTicketCount,
  getCustomerWidgetTickets,
  getCustomerWidgetState,
  recordTicketEvent,
  getTicketTimeline,
  getTicketTrackingState,
  getCustomerTechnicalHistory,
  archiveTicket,
  autoCloseWaitingTickets,
  processCustomerWaitAutomation,
  getCustomerWaitSettings,
  getSlaBreaches,
  markSlaBreachNotified,
  deleteTicket,
  getTicketStats,
  serializeMessage
};
