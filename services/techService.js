const db = require('../config/database');
const { hashPassword, validateNewPassword, verifyPassword } = require('../config/passwords');
const OPERATIONAL_PASSWORD_MIN_LENGTH = 8;
const TECHNICIAN_TASK_STATUSES = Object.freeze(['assigned', 'en_route', 'in_progress', 'waiting_customer', 'done', 'cancelled']);
const TECHNICIAN_TASK_TYPES = Object.freeze(['install', 'repair', 'survey', 'maintenance', 'collection', 'relocation', 'other']);
const TECHNICIAN_TASK_PRIORITIES = Object.freeze(['low', 'medium', 'high', 'urgent']);
const TECHNICIAN_TASK_TRANSITIONS = Object.freeze({
  assigned: new Set(['assigned', 'en_route', 'in_progress', 'cancelled']),
  en_route: new Set(['assigned', 'en_route', 'in_progress', 'cancelled']),
  in_progress: new Set(['assigned', 'in_progress', 'waiting_customer', 'done', 'cancelled']),
  waiting_customer: new Set(['assigned', 'in_progress', 'waiting_customer', 'done', 'cancelled']),
  done: new Set(['done']),
  cancelled: new Set(['cancelled'])
});

function normalizeAllowedValue(value, allowed, fallback, label) {
  const normalized = String(value == null ? fallback : value).trim().toLowerCase() || fallback;
  if (!allowed.includes(normalized)) throw new Error(`${label} tidak valid.`);
  return normalized;
}

function normalizeTaskDate(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized) || Number.isNaN(new Date(`${normalized}T00:00:00Z`).getTime())) {
    throw new Error(`${label} tidak valid.`);
  }
  return normalized;
}

function normalizeTaskDateTime(value, label) {
  const normalized = String(value || '').trim().replace('T', ' ');
  if (!normalized) return null;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(normalized) || Number.isNaN(new Date(normalized.replace(' ', 'T')).getTime())) {
    throw new Error(`${label} tidak valid.`);
  }
  return normalized.length === 16 ? `${normalized}:00` : normalized;
}

function assertTaskTransition(previousStatus, nextStatus, actorLabel = 'Admin') {
  const allowed = TECHNICIAN_TASK_TRANSITIONS[previousStatus];
  if (!allowed || !allowed.has(nextStatus)) {
    throw new Error(`${actorLabel} tidak dapat mengubah status tugas dari ${previousStatus} menjadi ${nextStatus}.`);
  }
}

function recordTechnicianTaskEvent(taskId, data = {}) {
  const id = Number(taskId || 0);
  if (!id) return null;
  let metadata = '{}';
  try { metadata = JSON.stringify(data.metadata || {}); } catch (_) {}
  return db.prepare(`
    INSERT INTO technician_task_events
      (task_id, event_type, previous_status, status, actor_type, actor_id, actor_name, message, metadata_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(data.eventType || 'updated').trim() || 'updated',
    String(data.previousStatus || '').trim(),
    String(data.status || '').trim(),
    String(data.actorType || 'system').trim() || 'system',
    Number(data.actorId || 0) || null,
    String(data.actorName || '').trim(),
    String(data.message || '').trim(),
    metadata
  );
}

function getTechnicianTaskEvents(taskId) {
  return db.prepare('SELECT * FROM technician_task_events WHERE task_id = ? ORDER BY id DESC')
    .all(Number(taskId || 0));
}

function addTechnicianTaskNote(taskId, message, actor = {}) {
  const task = db.prepare('SELECT id,status,technician_id FROM technician_tasks WHERE id=?').get(Number(taskId));
  if (!task || ['done','cancelled'].includes(task.status)) throw new Error('Tugas tidak aktif.');
  if (!['admin','technician'].includes(actor.type) || (actor.type === 'technician' && Number(task.technician_id) !== Number(actor.id))) throw new Error('Akses tugas ditolak.');
  const note=String(message || '').trim();
  if (!note || note.length>2000) throw new Error('Catatan wajib diisi, maksimal 2000 karakter.');
  const result=recordTechnicianTaskEvent(task.id,{eventType:'note_added',previousStatus:task.status,status:task.status,actorType:actor.type,actorId:actor.id,actorName:actor.name,message:note});
  return {eventId:Number(result.lastInsertRowid),taskId:task.id};
}

function getTechnicianTaskMaterials(taskId) {
  return db.prepare(`
    SELECT material.*, item.name AS item_name, item.unit, stock.serial_number,
      stock.location, stock.condition
    FROM technician_task_materials material
    JOIN inventory_stock stock ON stock.id = material.inventory_stock_id
    JOIN inventory_items item ON item.id = stock.item_id
    WHERE material.task_id = ?
    ORDER BY material.id
  `).all(Number(taskId || 0));
}

function listAvailableInventoryStock() {
  return db.prepare(`
    SELECT stock.id, stock.quantity, stock.serial_number, stock.condition, stock.location,
      item.id AS item_id, item.name AS item_name, item.unit
    FROM inventory_stock stock
    JOIN inventory_items item ON item.id = stock.item_id
    WHERE stock.status = 'available' AND stock.quantity > 0 AND COALESCE(stock.condition, 'new') != 'broken'
    ORDER BY item.name COLLATE NOCASE, stock.serial_number, stock.id
  `).all();
}

function assignTechnicianTaskMaterial(taskId, data = {}, actorName = 'Admin') {
  const task = getTechnicianTaskById(taskId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan.');
  if (!['assigned', 'en_route', 'in_progress'].includes(String(task.status))) throw new Error('Material hanya dapat ditambahkan ke tugas aktif.');
  const stockId = Number(data.inventory_stock_id || 0);
  const quantity = Number(data.quantity || 0);
  if (!stockId || !Number.isSafeInteger(quantity) || quantity < 1) throw new Error('Stok dan jumlah material wajib diisi.');
  const inventoryService = require('./inventoryService');
  return db.transaction(() => {
    const moved = inventoryService.moveStock(stockId, {
      action: 'assign',
      quantity,
      customer_id: task.customer_id || null,
      location: `Tugas #${task.id}`,
      note: String(data.note || '').trim() || `Disiapkan untuk tugas #${task.id}`
    }, actorName);
    const result = db.prepare(`INSERT INTO technician_task_materials
      (task_id, inventory_stock_id, quantity, note, created_by_name)
      VALUES (?, ?, ?, ?, ?)`)
      .run(task.id, moved.stockId, quantity, String(data.note || '').trim(), String(actorName || 'Admin'));
    recordTechnicianTaskEvent(task.id, { eventType: 'material_reserved', previousStatus: task.status, status: task.status, actorType: 'admin', actorName, message: `${quantity} material disiapkan untuk tugas.` });
    return result;
  })();
}

function resolveTechnicianTaskMaterial(taskId, materialId, techId, action, actorName = 'Teknisi') {
  const task = getTechnicianTaskById(taskId, techId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan.');
  if (!['use', 'return'].includes(String(action))) throw new Error('Tindakan material tidak valid.');
  const material = db.prepare('SELECT * FROM technician_task_materials WHERE id = ? AND task_id = ?').get(Number(materialId || 0), task.id);
  if (!material) throw new Error('Material tugas tidak ditemukan.');
  if (material.status !== 'reserved') return material;
  return db.transaction(() => {
    const nextStatus = action === 'use' ? 'used' : 'returned';
    if (action === 'return') {
      require('./inventoryService').moveStock(material.inventory_stock_id, {
        action: 'return', quantity: Number(material.quantity), location: 'Gudang Utama',
        note: `Dikembalikan dari tugas #${task.id}`
      }, actorName);
    }
    db.prepare(`UPDATE technician_task_materials
      SET status = ?, confirmed_by_name = ?, confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`).run(nextStatus, String(actorName || 'Teknisi'), material.id);
    recordTechnicianTaskEvent(task.id, { eventType: action === 'use' ? 'material_used' : 'material_returned', previousStatus: task.status, status: task.status, actorType: 'technician', actorId: techId, actorName, message: action === 'use' ? 'Material dikonfirmasi terpakai.' : 'Material dikembalikan ke gudang.' });
    return db.prepare('SELECT * FROM technician_task_materials WHERE id = ?').get(material.id);
  })();
}

function authenticate(username, password) {
  const tech = db.prepare('SELECT * FROM technicians WHERE username = ? AND is_active = 1').get(String(username || '').trim());
  if (!tech) return null;

  const storedHash = String(tech.password_hash || '').trim();
  const legacyPassword = String(tech.password || '');
  const storedCredential = storedHash || legacyPassword;
  if (!verifyPassword(password, storedCredential)) return null;

  if (!storedHash && legacyPassword) {
    const upgradedHash = hashPassword(password);
    db.prepare("UPDATE technicians SET password_hash = ?, password = '' WHERE id = ?").run(upgradedHash, tech.id);
    tech.password_hash = upgradedHash;
    tech.password = '';
  }

  delete tech.password;
  delete tech.password_hash;
  return tech;
}

function getTechById(id) {
  return db.prepare('SELECT id, username, name, phone, area, avatar_url FROM technicians WHERE id = ?').get(id);
}

function getJakartaDateKeys(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date).reduce((result, part) => {
    if (part.type !== 'literal') result[part.type] = part.value;
    return result;
  }, {});
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    month: `${parts.year}-${parts.month}`
  };
}

function getOperationalTaskStats(techId) {
  const current = getJakartaDateKeys();
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN status = 'assigned' THEN 1 ELSE 0 END) AS assigned,
      SUM(CASE WHEN status = 'en_route' THEN 1 ELSE 0 END) AS en_route,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status = 'waiting_customer' THEN 1 ELSE 0 END) AS waiting_customer,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE
        WHEN status IN ('assigned', 'en_route', 'in_progress', 'waiting_customer')
          AND (scheduled_date = ? OR due_date = ?)
        THEN 1 ELSE 0 END
      ) AS scheduled_today,
      SUM(CASE
        WHEN status = 'done'
          AND substr(COALESCE(completed_at, updated_at, created_at), 1, 7) = ?
        THEN 1 ELSE 0 END
      ) AS done_this_month,
      SUM(CASE
        WHEN status = 'done'
          AND date(COALESCE(completed_at, updated_at, created_at)) = ?
        THEN 1 ELSE 0 END
      ) AS done_today
    FROM technician_tasks
    WHERE technician_id = ? AND ticket_id IS NULL
  `).get(current.date, current.date, current.month, current.date, Number(techId || 0));

  const assigned = Number(row?.assigned || 0);
  const enRoute = Number(row?.en_route || 0);
  const inProgress = Number(row?.in_progress || 0);
  const waitingCustomer = Number(row?.waiting_customer || 0);
  const scheduledToday = Number(row?.scheduled_today || 0);
  return {
    assigned,
    enRoute,
    inProgress,
    waitingCustomer,
    active: assigned + enRoute + inProgress + waitingCustomer,
    done: Number(row?.done || 0),
    dueToday: scheduledToday,
    scheduledToday,
    doneThisMonth: Number(row?.done_this_month || 0),
    doneToday: Number(row?.done_today || 0)
  };
}

function getTechStats(techId) {
  const total = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND archived_at IS NULL").get(techId).count;
  const inProgress = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND archived_at IS NULL AND status = 'in_progress'").get(techId).count;
  const enRoute = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND archived_at IS NULL AND status = 'en_route'").get(techId).count;
  const waitingCustomer = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND archived_at IS NULL AND status = 'waiting_customer'").get(techId).count;
  const resolved = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND archived_at IS NULL AND status = 'resolved'").get(techId).count;
  
  // Antrean umum teknisi tidak memuat kategori administrasi/tagihan.
  const open = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE status = 'open' AND archived_at IS NULL AND COALESCE(category, 'other') <> 'billing_account'").get().count;
  const taskStats = getOperationalTaskStats(techId);

  return {
    total,
    open,
    inProgress,
    enRoute,
    waitingCustomer,
    resolved,
    ticketActive: Number(enRoute || 0) + Number(inProgress || 0) + Number(waitingCustomer || 0),
    taskAssigned: Number(taskStats.assigned || 0),
    taskInProgress: Number(taskStats.inProgress || 0),
    taskActive: Number(taskStats.active || 0),
    taskDone: Number(taskStats.done || 0),
    taskDueToday: Number(taskStats.dueToday || 0),
    taskScheduledToday: Number(taskStats.scheduledToday || 0),
    taskDoneThisMonth: Number(taskStats.doneThisMonth || 0),
    taskDoneToday: Number(taskStats.doneToday || 0)
  };
}

function getAssignedTickets(techId) {
  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
      c.lat AS customer_lat, c.lng AS customer_lng,
      tt.id AS technician_task_id, tt.status AS technician_task_status
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    LEFT JOIN technician_tasks tt ON tt.ticket_id = t.id
    WHERE t.technician_id = ? AND t.archived_at IS NULL
      AND t.status IN ('assigned','en_route','in_progress','waiting_customer')
    ORDER BY CASE t.status WHEN 'in_progress' THEN 0 WHEN 'en_route' THEN 1 WHEN 'assigned' THEN 2 ELSE 3 END,
      COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC
  `).all(techId);
}

function getOpenTickets() {
  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
      c.lat AS customer_lat, c.lng AS customer_lng
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    WHERE t.status = 'open'
      AND t.archived_at IS NULL
      AND COALESCE(t.category, 'other') <> 'billing_account'
    ORDER BY t.created_at DESC
  `).all();
}

function getResolvedTickets(techId) {
  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
      c.lat AS customer_lat, c.lng AS customer_lng,
      COALESCE(t.closed_at, t.updated_at, t.created_at) AS resolved_at
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    WHERE t.technician_id = ? AND t.status = 'resolved' AND t.archived_at IS NULL
    ORDER BY datetime(COALESCE(t.closed_at, t.updated_at, t.created_at)) DESC, t.id DESC
    LIMIT 50
  `).all(techId);
}

function getRecentCompletedTasks(techId, limit = 50) {
  const safeLimit = Math.max(1, Math.min(Number(limit || 50), 100));
  return db.prepare(`
    SELECT tt.*,
           COALESCE(NULLIF(tt.customer_name, ''), c.name, 'Pelanggan umum') AS display_customer_name,
           COALESCE(tt.completed_at, tt.updated_at, tt.created_at) AS resolved_at,
           (
             SELECT COUNT(1)
             FROM technician_task_evidence evidence
             WHERE evidence.task_id = tt.id
           ) AS evidence_count
    FROM technician_tasks tt
    LEFT JOIN customers c ON c.id = tt.customer_id
    WHERE tt.technician_id = ? AND tt.status = 'done'
    ORDER BY datetime(COALESCE(tt.completed_at, tt.updated_at, tt.created_at)) DESC, tt.id DESC
    LIMIT ?
  `).all(Number(techId || 0), safeLimit);
}

function getTechnicianWorkHistory(techId, limit = 50) {
  const safeLimit = Math.max(1, Math.min(Number(limit || 50), 100));
  const completedTasks = getRecentCompletedTasks(techId, safeLimit);
  const linkedTicketIds = new Set(completedTasks
    .map((task) => Number(task.ticket_id || 0))
    .filter((ticketId) => ticketId > 0));
  const taskItems = completedTasks.map((task) => ({
    kind: 'task',
    id: task.id,
    title: task.title,
    customer_name: task.display_customer_name,
    work_type: task.task_type,
    completion_note: task.completion_note || '',
    evidence_count: Number(task.evidence_count || 0),
    completed_at: task.resolved_at,
    detail_url: '/tech/tasks?status=done'
  }));
  const ticketItems = getResolvedTickets(techId)
    .filter((ticket) => !linkedTicketIds.has(Number(ticket.id || 0)))
    .map((ticket) => ({
      kind: 'ticket',
      id: ticket.id,
      title: ticket.subject,
      customer_name: ticket.customer_name || 'Pelanggan',
      work_type: ticket.category || 'ticket',
      completion_note: ticket.resolution_note || '',
      evidence_count: 0,
      completed_at: ticket.resolved_at,
      detail_url: `/tech/tickets/${ticket.id}`
    }));

  return [...taskItems, ...ticketItems]
    .sort((left, right) => {
      const byDate = String(right.completed_at || '').localeCompare(String(left.completed_at || ''));
      if (byDate !== 0) return byDate;
      return Number(right.id || 0) - Number(left.id || 0);
    })
    .slice(0, safeLimit);
}

function takeTicket(ticketId, techId) {
  const ticketSvc = require('./ticketService');
  const tech = getTechById(techId);
  return ticketSvc.assignTicket(ticketId, techId, tech?.name || 'Teknisi');
}

function updateTicketStatus(ticketId, techId, status) {
  const ticketSvc = require('./ticketService');
  return ticketSvc.updateTicketStatus(ticketId, status, techId);
}

function listAdminTechnicianTasks(filters = {}) {
  const where = [];
  const params = [];
  if(filters.taskId!=null){
    if(!/^[1-9]\d*$/.test(String(filters.taskId))||!Number.isSafeInteger(Number(filters.taskId)))throw Error('ID tugas tidak valid.');
    where.push('tt.id=?');params.push(Number(filters.taskId));
  }
  const allowedStatuses = new Set(TECHNICIAN_TASK_STATUSES);
  const requestedStatuses = Array.isArray(filters.statuses)
    ? filters.statuses.map((value) => String(value || '').trim()).filter((value) => allowedStatuses.has(value))
    : [];
  if (requestedStatuses.length) {
    where.push(`tt.status IN (${requestedStatuses.map(() => '?').join(', ')})`);
    params.push(...requestedStatuses);
  } else if (filters.status && filters.status !== 'all') {
    where.push('tt.status = ?');
    params.push(String(filters.status));
  }
  if (filters.taskType && filters.taskType !== 'all') {
    where.push('tt.task_type = ?');
    params.push(String(filters.taskType));
  }
  if (filters.technicianId && Number(filters.technicianId) > 0) {
    where.push('tt.technician_id = ?');
    params.push(Number(filters.technicianId));
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.max(0, Math.min(200, parseInt(filters.limit, 10) || 0));
  const offset = Math.max(0, Math.min(500000, parseInt(filters.offset, 10) || 0));
  const limitClause = limit > 0 ? 'LIMIT ? OFFSET ?' : '';
  const queryParams = limit > 0 ? [...params, limit, offset] : params;
  const tasks = db.prepare(`
    SELECT tt.*,
           tech.name AS technician_name,
           tech.phone AS technician_phone,
           c.name AS linked_customer_name,
           c.phone AS linked_customer_phone,
           c.lat AS customer_lat,
           c.lng AS customer_lng,
           (SELECT COUNT(1) FROM technician_task_evidence evidence WHERE evidence.task_id = tt.id) AS evidence_count,
           (SELECT item.id FROM technician_compensation_items item WHERE item.task_id = tt.id) AS compensation_id,
           (SELECT item.status FROM technician_compensation_items item WHERE item.task_id = tt.id) AS compensation_status,
           (SELECT COUNT(1) FROM technician_tasks overlap
             WHERE overlap.id <> tt.id
               AND overlap.technician_id = tt.technician_id
               AND overlap.status IN ('assigned','en_route','in_progress','waiting_customer')
               AND tt.status IN ('assigned','en_route','in_progress','waiting_customer')
               AND overlap.scheduled_start_at IS NOT NULL AND overlap.scheduled_end_at IS NOT NULL
               AND tt.scheduled_start_at IS NOT NULL AND tt.scheduled_end_at IS NOT NULL
               AND datetime(overlap.scheduled_start_at) < datetime(tt.scheduled_end_at)
               AND datetime(overlap.scheduled_end_at) > datetime(tt.scheduled_start_at)
           ) AS schedule_conflict_count
    FROM technician_tasks tt
    LEFT JOIN technicians tech ON tech.id = tt.technician_id
    LEFT JOIN customers c ON c.id = tt.customer_id
    ${clause}
    ORDER BY
      CASE tt.status
        WHEN 'in_progress' THEN 0
        WHEN 'en_route' THEN 1
        WHEN 'assigned' THEN 2
        WHEN 'waiting_customer' THEN 3
        WHEN 'done' THEN 4
        ELSE 5
      END,
      CASE
        WHEN tt.status IN ('assigned', 'en_route', 'in_progress', 'waiting_customer')
        THEN datetime(COALESCE(tt.scheduled_date, tt.due_date, tt.updated_at, tt.created_at))
      END ASC,
      CASE
        WHEN tt.status = 'done'
        THEN datetime(COALESCE(tt.completed_at, tt.updated_at, tt.created_at))
      END DESC,
      datetime(COALESCE(tt.updated_at, tt.created_at)) DESC,
      tt.id DESC
    ${limitClause}
  `).all(...queryParams);
  return tasks.map((task) => ({ ...task, events: getTechnicianTaskEvents(task.id), materials: getTechnicianTaskMaterials(task.id) }));
}

function getAdminTechnicianTaskStats() {
  const current = getJakartaDateKeys();
  const row = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'assigned' THEN 1 ELSE 0 END) AS assigned,
      SUM(CASE WHEN status = 'en_route' THEN 1 ELSE 0 END) AS en_route,
      SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status = 'waiting_customer' THEN 1 ELSE 0 END) AS waiting_customer,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
      SUM(CASE WHEN status = 'done' AND (
        COALESCE(TRIM(completion_note), '') = ''
        OR (task_type IN ('install','repair','maintenance','relocation')
          AND NOT EXISTS (SELECT 1 FROM technician_task_evidence evidence WHERE evidence.task_id = technician_tasks.id))
        OR NOT EXISTS (SELECT 1 FROM technician_compensation_items item WHERE item.task_id = technician_tasks.id)
      ) THEN 1 ELSE 0 END) AS needs_review,
      SUM(CASE
        WHEN status = 'done'
          AND substr(COALESCE(completed_at, updated_at, created_at), 1, 7) = ?
        THEN 1 ELSE 0 END
      ) AS done_this_month
    FROM technician_tasks
  `).get(current.month);
  const assigned = Number(row?.assigned || 0);
  const enRoute = Number(row?.en_route || 0);
  const inProgress = Number(row?.in_progress || 0);
  const waitingCustomer = Number(row?.waiting_customer || 0);
  return {
    total: Number(row?.total || 0),
    active: assigned + enRoute + inProgress + waitingCustomer,
    assigned,
    enRoute,
    inProgress,
    waitingCustomer,
    needsReview: Number(row?.needs_review || 0),
    done: Number(row?.done || 0),
    doneThisMonth: Number(row?.done_this_month || 0),
    cancelled: Number(row?.cancelled || 0)
  };
}

function createTechnicianTask(data = {}) {
  const title = String(data.title || '').trim();
  const technicianId = Number(data.technician_id || 0);
  if (!title) throw new Error('Judul tugas wajib diisi');
  if (!technicianId) throw new Error('Teknisi wajib dipilih');
  if (!db.prepare('SELECT 1 FROM technicians WHERE id = ? AND is_active = 1').get(technicianId)) {
    throw new Error('Teknisi aktif tidak ditemukan');
  }

  const customerId = Number(data.customer_id || 0) || null;
  const customerName = String(data.customer_name || '').trim();
  const customerPhone = String(data.customer_phone || '').trim();
  const customerAddress = String(data.customer_address || '').trim();
  const taskType = normalizeAllowedValue(data.task_type, TECHNICIAN_TASK_TYPES, 'repair', 'Jenis tugas');
  const priority = normalizeAllowedValue(data.priority, TECHNICIAN_TASK_PRIORITIES, 'medium', 'Prioritas');
  const status = normalizeAllowedValue(data.status, TECHNICIAN_TASK_STATUSES, 'assigned', 'Status tugas');
  if (status !== 'assigned') throw new Error('Tugas baru harus berstatus ditugaskan.');
  const scheduledDate = normalizeTaskDate(data.scheduled_date, 'Tanggal jadwal');
  const dueDate = normalizeTaskDate(data.due_date, 'Tanggal deadline');
  if (scheduledDate && dueDate && dueDate < scheduledDate) throw new Error('Deadline tidak boleh sebelum tanggal jadwal.');
  const scheduledStartAt = normalizeTaskDateTime(data.scheduled_start_at, 'Jam mulai kunjungan');
  const scheduledEndAt = normalizeTaskDateTime(data.scheduled_end_at, 'Jam selesai kunjungan');
  if ((scheduledStartAt && !scheduledEndAt) || (!scheduledStartAt && scheduledEndAt)) throw new Error('Jam mulai dan selesai kunjungan harus diisi bersamaan.');
  if (scheduledStartAt && scheduledEndAt && scheduledEndAt <= scheduledStartAt) throw new Error('Jam selesai kunjungan harus setelah jam mulai.');

  return db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO technician_tasks (
        title, task_type, description, customer_id, customer_name, customer_phone, customer_address,
        location_note, technician_id, priority, status, scheduled_date, due_date, scheduled_start_at, scheduled_end_at,
        create_pppoe_secret, pppoe_username, pppoe_password, normal_pppoe_profile,
        created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title,
      taskType,
      String(data.description || '').trim(),
      customerId,
      customerName,
      customerPhone,
      customerAddress,
      String(data.location_note || '').trim(),
      technicianId,
      priority,
      status,
      scheduledDate,
      dueDate,
      scheduledStartAt,
      scheduledEndAt,
      Number(data.create_pppoe_secret || 0) || 0,
      String(data.pppoe_username || '').trim(),
      String(data.pppoe_password || '').trim(),
      String(data.normal_pppoe_profile || '').trim(),
      String(data.created_by_name || '').trim()
    );
    recordTechnicianTaskEvent(result.lastInsertRowid, {
      eventType: 'created', status, actorType: 'admin', actorName: data.created_by_name,
      message: 'Tugas dibuat dan ditugaskan kepada teknisi.'
    });
    return result;
  })();
}

function updateTechnicianTask(taskId, data = {}) {
  const id = Number(taskId || 0);
  if (!id) throw new Error('ID tugas tidak valid');
  const prev = db.prepare('SELECT * FROM technician_tasks WHERE id = ?').get(id);
  if (!prev) throw new Error('Tugas teknisi tidak ditemukan');

  const nextStatus = normalizeAllowedValue(data.status, TECHNICIAN_TASK_STATUSES, prev.status || 'assigned', 'Status tugas');
  const nextTaskType = normalizeAllowedValue(data.task_type, TECHNICIAN_TASK_TYPES, prev.task_type || 'repair', 'Jenis tugas');
  const nextPriority = normalizeAllowedValue(data.priority, TECHNICIAN_TASK_PRIORITIES, prev.priority || 'medium', 'Prioritas');
  const nextTechId = Number(data.technician_id || prev.technician_id || 0) || null;
  if (!nextTechId || !db.prepare('SELECT 1 FROM technicians WHERE id = ? AND is_active = 1').get(nextTechId)) {
    throw new Error('Teknisi aktif tidak ditemukan');
  }
  assertTaskTransition(String(prev.status || 'assigned'), nextStatus, 'Admin');
  const completionNote = String(data.completion_note != null ? data.completion_note : prev.completion_note || '').trim();
  const now = new Date().toISOString();
  const startedAt = ['in_progress', 'waiting_customer', 'done'].includes(nextStatus)
    ? (prev.started_at || now)
    : prev.started_at;
  const completedAt = nextStatus === 'done' ? (prev.completed_at || now) : prev.completed_at;
  const scheduledDate = normalizeTaskDate(data.scheduled_date != null ? data.scheduled_date : prev.scheduled_date, 'Tanggal jadwal');
  const dueDate = normalizeTaskDate(data.due_date != null ? data.due_date : prev.due_date, 'Tanggal deadline');
  if (scheduledDate && dueDate && dueDate < scheduledDate) throw new Error('Deadline tidak boleh sebelum tanggal jadwal.');
  const scheduledStartAt = normalizeTaskDateTime(data.scheduled_start_at != null ? data.scheduled_start_at : prev.scheduled_start_at, 'Jam mulai kunjungan');
  const scheduledEndAt = normalizeTaskDateTime(data.scheduled_end_at != null ? data.scheduled_end_at : prev.scheduled_end_at, 'Jam selesai kunjungan');
  if ((scheduledStartAt && !scheduledEndAt) || (!scheduledStartAt && scheduledEndAt)) throw new Error('Jam mulai dan selesai kunjungan harus diisi bersamaan.');
  if (scheduledStartAt && scheduledEndAt && scheduledEndAt <= scheduledStartAt) throw new Error('Jam selesai kunjungan harus setelah jam mulai.');
  if (nextStatus === 'done' && prev.status !== 'done') {
    require('./technicianPayrollService').assertTaskSubmissionReady(id, nextTechId, completionNote);
  }

  return db.transaction(() => {
    const result = db.prepare(`
    UPDATE technician_tasks
    SET title = ?,
        task_type = ?,
        description = ?,
        customer_id = ?,
        customer_name = ?,
        customer_phone = ?,
        customer_address = ?,
        location_note = ?,
        technician_id = ?,
        priority = ?,
        status = ?,
        scheduled_date = ?,
        due_date = ?,
        scheduled_start_at = ?,
        scheduled_end_at = ?,
        create_pppoe_secret = ?,
        pppoe_username = ?,
        pppoe_password = ?,
        normal_pppoe_profile = ?,
        completion_note = ?,
        started_at = ?,
        completed_at = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
    `).run(
    String(data.title || prev.title || '').trim(),
    nextTaskType,
    String(data.description != null ? data.description : prev.description || '').trim(),
    Number(data.customer_id || prev.customer_id || 0) || null,
    String(data.customer_name != null ? data.customer_name : prev.customer_name || '').trim(),
    String(data.customer_phone != null ? data.customer_phone : prev.customer_phone || '').trim(),
    String(data.customer_address != null ? data.customer_address : prev.customer_address || '').trim(),
    String(data.location_note != null ? data.location_note : prev.location_note || '').trim(),
    nextTechId,
    nextPriority,
    nextStatus,
    scheduledDate,
    dueDate,
    scheduledStartAt,
    scheduledEndAt,
    Number(data.create_pppoe_secret || prev.create_pppoe_secret || 0) || 0,
    String(data.pppoe_username != null ? data.pppoe_username : prev.pppoe_username || '').trim(),
    String(data.pppoe_password != null ? data.pppoe_password : prev.pppoe_password || '').trim(),
    String(data.normal_pppoe_profile != null ? data.normal_pppoe_profile : prev.normal_pppoe_profile || '').trim(),
    completionNote,
    startedAt,
    completedAt,
      id
    );
    if (prev.ticket_id) {
      const ticketSvc = require('./ticketService');
      let linkedTicket = ticketSvc.getTicketById(prev.ticket_id);
      if (nextTechId && Number(linkedTicket?.technician_id || 0) !== Number(nextTechId)) {
        linkedTicket = ticketSvc.assignTicket(prev.ticket_id, nextTechId, String(data.updated_by_name || 'Admin'));
      }
      const mappedStatus = nextStatus === 'done' ? 'resolved' : nextStatus;
      if (linkedTicket && ticketSvc.TICKET_STATUSES.includes(mappedStatus) && linkedTicket.status !== mappedStatus) {
        ticketSvc.updateTicketStatus(linkedTicket.id, mappedStatus, null, {
          resolutionNote: completionNote,
          actorType: 'admin',
          actorName: String(data.updated_by_name || 'Admin'),
          message: completionNote
        });
      }
    }
    recordTechnicianTaskEvent(id, {
      eventType: prev.status === nextStatus ? 'updated' : 'status_changed',
      previousStatus: prev.status,
      status: nextStatus,
      actorType: 'admin',
      actorName: data.updated_by_name,
      message: prev.status === nextStatus ? 'Detail tugas diperbarui.' : `Status diubah dari ${prev.status} menjadi ${nextStatus}.`,
      metadata: { previousTechnicianId: prev.technician_id, technicianId: nextTechId }
    });
    return result;
  })();
}

function getTechnicianTasks(techId, filters = {}) {
  const where = ['tt.technician_id = ?'];
  const params = [Number(techId || 0)];
  if (filters.status === 'active') {
    where.push("tt.status IN ('assigned','en_route','in_progress','waiting_customer')");
  } else if (filters.status && filters.status !== 'all') {
    where.push('tt.status = ?');
    params.push(String(filters.status));
  }
  return db.prepare(`
    SELECT tt.*,
           c.name AS linked_customer_name,
           c.phone AS linked_customer_phone,
           c.lat AS customer_lat,
           c.lng AS customer_lng,
           (SELECT COUNT(1) FROM technician_tasks overlap
             WHERE overlap.id <> tt.id
               AND overlap.technician_id = tt.technician_id
               AND overlap.status IN ('assigned','en_route','in_progress','waiting_customer')
               AND tt.status IN ('assigned','en_route','in_progress','waiting_customer')
               AND overlap.scheduled_start_at IS NOT NULL AND overlap.scheduled_end_at IS NOT NULL
               AND tt.scheduled_start_at IS NOT NULL AND tt.scheduled_end_at IS NOT NULL
               AND datetime(overlap.scheduled_start_at) < datetime(tt.scheduled_end_at)
               AND datetime(overlap.scheduled_end_at) > datetime(tt.scheduled_start_at)
           ) AS schedule_conflict_count,
           (
             SELECT COUNT(1)
             FROM technician_task_evidence evidence
             WHERE evidence.task_id = tt.id
           ) AS evidence_count
    FROM technician_tasks tt
    LEFT JOIN customers c ON c.id = tt.customer_id
    WHERE ${where.join(' AND ')}
    ORDER BY
      CASE tt.status
        WHEN 'in_progress' THEN 0
        WHEN 'en_route' THEN 1
        WHEN 'assigned' THEN 2
        WHEN 'waiting_customer' THEN 3
        WHEN 'done' THEN 4
        ELSE 5
      END,
      COALESCE(tt.due_date, tt.scheduled_date, date(tt.created_at)) ASC,
      tt.created_at DESC
  `).all(...params).map((task) => ({ ...task, materials: getTechnicianTaskMaterials(task.id) }));
}

function getTechnicianTaskById(taskId, techId = null) {
  const id = Number(taskId || 0);
  if (!id) return null;
  if (techId != null) {
    return db.prepare('SELECT * FROM technician_tasks WHERE id = ? AND technician_id = ?').get(id, Number(techId || 0));
  }
  return db.prepare('SELECT * FROM technician_tasks WHERE id = ?').get(id);
}

function acknowledgeTechnicianTask(taskId, techId) {
  const task = getTechnicianTaskById(taskId, techId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan');
  if (!['assigned', 'en_route', 'in_progress'].includes(String(task.status))) {
    throw new Error('Tugas selesai, menunggu pelanggan, atau dibatalkan tidak dapat diterima ulang.');
  }
  if (task.acknowledged_at) return task;
  const result = db.prepare(`UPDATE technician_tasks
    SET acknowledged_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND technician_id = ? AND acknowledged_at IS NULL`)
    .run(Number(taskId), Number(techId));
  if (result.changes) {
    const tech = getTechById(techId);
    recordTechnicianTaskEvent(task.id, {
      eventType: 'acknowledged', previousStatus: task.status, status: task.status,
      actorType: 'technician', actorId: techId, actorName: tech?.name || 'Teknisi',
      message: 'Teknisi menerima tugas.'
    });
  }
  return getTechnicianTaskById(taskId, techId);
}

function startTechnicianTask(taskId, techId) {
  const task = getTechnicianTaskById(taskId, techId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan');
  if (!new Set(['assigned', 'en_route', 'in_progress', 'waiting_customer']).has(String(task.status))) {
    throw new Error('Tugas selesai atau dibatalkan tidak dapat dimulai kembali.');
  }
  if (!task.acknowledged_at && task.status !== 'waiting_customer') acknowledgeTechnicianTask(taskId, techId);
  if (task.ticket_id) {
    const ticketSvc = require('./ticketService');
    const tech = getTechById(techId);
    return ticketSvc.startTicketWork(task.ticket_id, techId, tech?.name || 'Teknisi');
  }
  const result = db.prepare(`
    UPDATE technician_tasks
    SET status = 'in_progress',
        started_at = COALESCE(started_at, CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND technician_id = ?
  `).run(Number(taskId), Number(techId));
  if (task.status !== 'in_progress') {
    const tech = getTechById(techId);
    recordTechnicianTaskEvent(task.id, { eventType: 'started', previousStatus: task.status, status: 'in_progress', actorType: 'technician', actorId: techId, actorName: tech?.name || 'Teknisi', message: 'Teknisi mulai mengerjakan tugas.' });
  }
  return result;
}

function departTechnicianTask(taskId, techId) {
  const task = getTechnicianTaskById(taskId, techId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan');
  if (!new Set(['assigned', 'en_route']).has(String(task.status))) {
    throw new Error('Hanya tugas yang baru ditugaskan yang dapat ditandai berangkat.');
  }
  if (!task.acknowledged_at) acknowledgeTechnicianTask(taskId, techId);
  if (task.ticket_id) {
    const ticketSvc = require('./ticketService');
    const tech = getTechById(techId);
    return ticketSvc.departTicket(task.ticket_id, techId, tech?.name || 'Teknisi');
  }
  const result = db.prepare(`
    UPDATE technician_tasks
    SET status = 'en_route', updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND technician_id = ?
  `).run(Number(taskId), Number(techId));
  if (task.status !== 'en_route') {
    const tech = getTechById(techId);
    recordTechnicianTaskEvent(task.id, { eventType: 'departed', previousStatus: task.status, status: 'en_route', actorType: 'technician', actorId: techId, actorName: tech?.name || 'Teknisi', message: 'Teknisi menuju lokasi.' });
  }
  return result;
}

function completeTechnicianTask(taskId, techId, completionNote = '') {
  const task = getTechnicianTaskById(taskId, techId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan');
  if (String(task.status) === 'done') return task;
  if (String(task.status) !== 'in_progress') {
    throw new Error('Tugas harus berstatus dikerjakan sebelum dapat diselesaikan.');
  }
  require('./technicianPayrollService').assertTaskSubmissionReady(task.id, techId, completionNote);
  if (task.ticket_id) {
    const ticketSvc = require('./ticketService');
    return ticketSvc.completeTicketWork(task.ticket_id, techId, completionNote);
  }
  const result = db.prepare(`
    UPDATE technician_tasks
    SET status = 'done',
        completion_note = ?,
        started_at = COALESCE(started_at, CURRENT_TIMESTAMP),
        completed_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND technician_id = ?
  `).run(String(completionNote || '').trim(), Number(taskId), Number(techId));
  const tech = getTechById(techId);
  recordTechnicianTaskEvent(task.id, { eventType: 'completed', previousStatus: task.status, status: 'done', actorType: 'technician', actorId: techId, actorName: tech?.name || 'Teknisi', message: String(completionNote || '').trim() });
  return result;
}

// Admin helper
function getAllTechnicians() {
  return db.prepare('SELECT id, username, name, phone, area, is_active FROM technicians').all();
}

function createTechnician(data) {
  const stmt = db.prepare('INSERT INTO technicians (username, password, password_hash, name, phone, area) VALUES (?, ?, ?, ?, ?, ?)');
  const passwordHash = hashPassword(validateNewPassword(data.password, 'Password teknisi', OPERATIONAL_PASSWORD_MIN_LENGTH));
  return stmt.run(data.username, '', passwordHash, data.name, data.phone || '', data.area || '');
}

function updateTechnicianProfile(techId, data) {
  const id = Number(techId || 0);
  const name = String(data?.name || '').trim();
  const phone = String(data?.phone || '').trim();
  const password = String(data?.password || '');
  const avatarUrl = data?.avatar_url === undefined ? null : String(data.avatar_url || '').trim();

  if (!Number.isInteger(id) || id < 1) throw new Error('Akun teknisi tidak valid.');
  if (name.length < 2 || name.length > 100) throw new Error('Nama lengkap harus terdiri dari 2-100 karakter.');
  if (phone.length > 30) throw new Error('Nomor HP maksimal 30 karakter.');
  if (password.length > 128) throw new Error('Password teknisi maksimal 128 karakter.');
  if (avatarUrl !== null && !/^\/uploads\/tech-avatars\/[a-z0-9_-]+\.webp$/i.test(avatarUrl)) {
    throw new Error('Lokasi avatar tidak valid.');
  }

  const passwordHash = password
    ? hashPassword(validateNewPassword(password, 'Password teknisi', OPERATIONAL_PASSWORD_MIN_LENGTH))
    : null;
  const result = db.prepare(`
    UPDATE technicians
    SET name = ?,
        phone = ?,
        avatar_url = COALESCE(?, avatar_url),
        password_hash = COALESCE(?, password_hash),
        password = CASE WHEN ? IS NULL THEN password ELSE '' END
    WHERE id = ?
  `).run(name, phone, avatarUrl, passwordHash, passwordHash, id);

  if (result.changes < 1) throw new Error('Akun teknisi tidak ditemukan.');
  return getTechById(id);
}

module.exports = {
  addTechnicianTaskNote,
  updateTechnicianProfile,
  authenticate,
  getTechById,
  getTechStats,
  getOperationalTaskStats,
  getAssignedTickets,
  getOpenTickets,
  getResolvedTickets,
  getRecentCompletedTasks,
  getTechnicianWorkHistory,
  takeTicket,
  updateTicketStatus,
  listAdminTechnicianTasks,
  getAdminTechnicianTaskStats,
  createTechnicianTask,
  updateTechnicianTask,
  getTechnicianTasks,
  getTechnicianTaskById,
  getTechnicianTaskEvents,
  getTechnicianTaskMaterials,
  listAvailableInventoryStock,
  assignTechnicianTaskMaterial,
  resolveTechnicianTaskMaterial,
  acknowledgeTechnicianTask,
  startTechnicianTask,
  departTechnicianTask,
  completeTechnicianTask,
  getAllTechnicians,
  createTechnician
};
