const path = require('path');

const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const bookkeepingService = require('./bookkeepingService');
const notificationQueue = require('./notificationQueueService');
const { buildTechnicianPushExternalId, isPushConfigured } = require('./pushNotificationService');
const { DEFAULT_MAX_BYTES, persistCompressedImageUpload } = require('./imageUploadService');

const TASK_TYPES = Object.freeze({
  install: 'Pemasangan Baru',
  repair: 'Perbaikan',
  survey: 'Survei',
  maintenance: 'Maintenance',
  collection: 'Penagihan Lapangan',
  relocation: 'Relokasi',
  other: 'Lainnya'
});
// Pekerjaan teknis lapangan wajib memiliki sedikitnya satu foto sebelum dapat ditutup.
// Survei, penagihan, dan tugas umum tetap dapat diselesaikan dengan catatan saja.
const EVIDENCE_REQUIRED_TYPES = new Set(['install', 'repair', 'maintenance', 'relocation']);
const PAYMENT_METHODS = new Set(['cash', 'transfer', 'qris', 'bank', 'ewallet', 'other']);
const MAX_EVIDENCE_FILES = 5;
const EVIDENCE_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'technician-task-evidence');
const EVIDENCE_PUBLIC_PREFIX = '/uploads/technician-task-evidence';

function normalizeActor(actor = {}) {
  return {
    role: String(actor.role || actor.type || '').trim().toLowerCase() || 'system',
    id: Number(actor.id || 0) || null,
    name: String(actor.name || '').trim() || 'Sistem',
    ip: String(actor.ip || actor.ip_address || '').trim(),
    userAgent: String(actor.userAgent || actor.user_agent || '').trim()
  };
}

function requireActorRole(actor, allowedRoles, actionLabel) {
  const safeActor = normalizeActor(actor);
  if (!allowedRoles.includes(safeActor.role)) throw new Error(`${actionLabel} tidak diizinkan untuk peran ini.`);
  return safeActor;
}

function audit(action, entityType, entityId, actor, details = {}) {
  const safeActor = normalizeActor(actor);
  db.prepare(`
    INSERT INTO audit_trail
      (action, entity_type, entity_id, actor_type, actor_id, actor_name, details, ip_address, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    action,
    entityType,
    String(entityId || ''),
    safeActor.role,
    safeActor.id ? String(safeActor.id) : null,
    safeActor.name,
    JSON.stringify(details || {}),
    safeActor.ip || null,
    safeActor.userAgent || null
  );
}

function queueTechnicianPayrollNotification(technicianId, eventKey, dedupeToken, title, message) {
  try {
    if (!isPushConfigured(getSettingsWithCache())) return;
    const externalId = buildTechnicianPushExternalId({ id: technicianId });
    if (!externalId) return;
    notificationQueue.enqueuePushExternalIds([externalId], {
      title,
      message,
      targetUrl: '/tech/payroll',
      data: { kind: 'technician_payroll', event: eventKey, targetUrl: '/tech/payroll' }
    }, {
      dedupeKey: `technician-payroll:${eventKey}:${dedupeToken}`.slice(0, 240),
      priority: 8
    });
  } catch (_) {
    // ponytail: notifikasi bersifat best-effort; tambahkan retry khusus jika kelak menjadi kanal wajib.
  }
}

function toRupiahInteger(value, label = 'Nominal') {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error(`${label} harus berupa Rupiah bulat dan tidak negatif.`);
  return amount;
}

function currentJakartaDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function normalizeDateOnly(value, label = 'Tanggal') {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error(`${label} tidak valid.`);
  const parsed = new Date(`${text}T12:00:00+07:00`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) throw new Error(`${label} tidak valid.`);
  return text;
}

function addDays(dateOnly, days) {
  const parsed = new Date(`${normalizeDateOnly(dateOnly)}T12:00:00+07:00`);
  parsed.setUTCDate(parsed.getUTCDate() + Number(days || 0));
  return parsed.toISOString().slice(0, 10);
}

function getWeekBounds(value = currentJakartaDate()) {
  const dateOnly = normalizeDateOnly(value);
  const parsed = new Date(`${dateOnly}T12:00:00+07:00`);
  const day = parsed.getUTCDay();
  const start = addDays(dateOnly, day === 0 ? -6 : 1 - day);
  return { start, end: addDays(start, 6) };
}

function normalizeMonth(value, label = 'Periode') {
  const text = String(value || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw new Error(`${label} tidak valid.`);
  return text;
}

function currentJakartaMonth() {
  return currentJakartaDate().slice(0, 7);
}

function shiftMonth(value, offset) {
  const month = normalizeMonth(value);
  const parsed = new Date(`${month}-01T12:00:00+07:00`);
  parsed.setUTCMonth(parsed.getUTCMonth() + Number(offset || 0));
  return parsed.toISOString().slice(0, 7);
}

function getMonthBounds(value) {
  const month = normalizeMonth(value || currentJakartaMonth());
  const start = `${month}-01`;
  const nextStart = `${shiftMonth(month, 1)}-01`;
  return { month, start, end: addDays(nextStart, -1) };
}

function getPayrollConfig() {
  const fallbackMonth = shiftMonth(currentJakartaMonth(), 1);
  const row = db.prepare('SELECT * FROM technician_payroll_config WHERE id = 1').get();
  return { monthlyStartMonth: normalizeMonth(row?.monthly_start_month || fallbackMonth) };
}

function getBaseSalaryForMonth(technicianId, periodMonth) {
  const month = normalizeMonth(periodMonth);
  const row = db.prepare(`
    SELECT * FROM technician_base_salary_rates
    WHERE technician_id = ? AND effective_month <= ?
    ORDER BY effective_month DESC, id DESC LIMIT 1
  `).get(Number(technicianId || 0), month);
  return row ? { ...row, amount: Number(row.amount || 0) } : null;
}

function setBaseSalary(technicianId, amountValue, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Pengaturan gaji pokok');
  const technician = db.prepare('SELECT id, name FROM technicians WHERE id = ?').get(Number(technicianId || 0));
  if (!technician) throw new Error('Teknisi tidak ditemukan.');
  const amount = toRupiahInteger(Number(amountValue), 'Gaji pokok');
  const effectiveMonth = shiftMonth(currentJakartaMonth(), 1);
  db.prepare(`
    INSERT INTO technician_base_salary_rates
      (technician_id, amount, effective_month, created_by_role, created_by_id, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(technician_id, effective_month) DO UPDATE SET
      amount = excluded.amount,
      created_by_role = excluded.created_by_role,
      created_by_id = excluded.created_by_id,
      created_by_name = excluded.created_by_name,
      created_at = CURRENT_TIMESTAMP
  `).run(technician.id, amount, effectiveMonth, safeActor.role, safeActor.id, safeActor.name);
  audit('UPDATE_TECHNICIAN_BASE_SALARY', 'technician', technician.id, safeActor, { amount, effective_month: effectiveMonth });
  return { technicianId: technician.id, technicianName: technician.name, amount, effectiveMonth };
}

function listBaseSalaryProfiles(periodMonth = shiftMonth(currentJakartaMonth(), 1)) {
  const month = normalizeMonth(periodMonth);
  const rows = db.prepare(`
    SELECT t.id AS technician_id, t.name AS technician_name, t.area, t.is_active,
      COALESCE((SELECT r.amount FROM technician_base_salary_rates r
        WHERE r.technician_id = t.id AND r.effective_month <= ?
        ORDER BY r.effective_month DESC, r.id DESC LIMIT 1), 0) AS amount,
      COALESCE((SELECT r.effective_month FROM technician_base_salary_rates r
        WHERE r.technician_id = t.id AND r.effective_month <= ?
        ORDER BY r.effective_month DESC, r.id DESC LIMIT 1), '') AS effective_month,
      COALESCE((SELECT r.created_by_name FROM technician_base_salary_rates r
        WHERE r.technician_id = t.id AND r.effective_month <= ?
        ORDER BY r.effective_month DESC, r.id DESC LIMIT 1), '') AS updated_by_name
    FROM technicians t
    ORDER BY t.is_active DESC, t.name COLLATE NOCASE
  `).all(month, month, month);
  const historyStmt = db.prepare(`
    SELECT amount, effective_month, created_by_name, created_at
    FROM technician_base_salary_rates
    WHERE technician_id = ?
    ORDER BY effective_month DESC, id DESC
    LIMIT 12
  `);
  return rows.map((row) => ({
    ...row,
    amount: Number(row.amount || 0),
    history: historyStmt.all(row.technician_id).map((entry) => ({ ...entry, amount: Number(entry.amount || 0) }))
  }));
}

function getRates() {
  return db.prepare(`
    SELECT task_type, amount, is_active, updated_by_role, updated_by_name, updated_at
    FROM technician_pay_rates
    ORDER BY CASE task_type
      WHEN 'install' THEN 1 WHEN 'repair' THEN 2 WHEN 'survey' THEN 3
      WHEN 'maintenance' THEN 4 WHEN 'collection' THEN 5 WHEN 'relocation' THEN 6 ELSE 7 END
  `).all().map((row) => ({ ...row, label: TASK_TYPES[row.task_type] || row.task_type }));
}

function updateRates(values = {}, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Pengaturan tarif');
  const update = db.prepare(`
    UPDATE technician_pay_rates
    SET amount = ?, is_active = 1, updated_by_role = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
    WHERE task_type = ?
  `);
  db.transaction(() => {
    for (const taskType of Object.keys(TASK_TYPES)) {
      update.run(toRupiahInteger(values[taskType] || 0, `Tarif ${TASK_TYPES[taskType]}`), safeActor.role, safeActor.name, taskType);
    }
  })();
  audit('UPDATE_TECHNICIAN_PAY_RATES', 'technician_pay_rate', 'all', safeActor, { rates: getRates().map(({ task_type, amount }) => ({ task_type, amount })) });
  return getRates();
}

function getTask(taskId, technicianId = null) {
  const params = [Number(taskId || 0)];
  let where = 'tt.id = ?';
  if (technicianId != null) {
    where += ' AND tt.technician_id = ?';
    params.push(Number(technicianId || 0));
  }
  return db.prepare(`
    SELECT tt.*, t.status AS ticket_status
    FROM technician_tasks tt
    LEFT JOIN tickets t ON t.id = tt.ticket_id
    WHERE ${where}
  `).get(...params);
}

function listTaskEvidence(taskId) {
  return db.prepare('SELECT * FROM technician_task_evidence WHERE task_id = ? ORDER BY id ASC').all(Number(taskId || 0));
}

function isSupportedEvidenceImage(file) {
  const mime = String(file?.mimetype || '').trim().toLowerCase();
  const extension = path.extname(String(file?.originalname || '')).toLowerCase();
  return /^image\/(jpe?g|png|webp)$/i.test(mime)
    || ((!mime || mime === 'application/octet-stream') && ['.jpg', '.jpeg', '.png', '.webp'].includes(extension));
}

function assertTaskSubmissionReady(taskId, technicianId, completionNote) {
  const task = getTask(taskId, technicianId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan.');
  if (!String(completionNote || task.completion_note || '').trim()) throw new Error('Catatan hasil pekerjaan wajib diisi.');
  const evidenceCount = Number(db.prepare('SELECT COUNT(1) AS count FROM technician_task_evidence WHERE task_id = ?').get(task.id).count || 0);
  if (EVIDENCE_REQUIRED_TYPES.has(String(task.task_type || '').trim()) && evidenceCount < 1) {
    throw new Error('Minimal satu foto bukti wajib diunggah untuk pekerjaan teknis ini.');
  }
  const unresolvedMaterials = Number(db.prepare(`SELECT COUNT(1) AS count
    FROM technician_task_materials WHERE task_id = ? AND status = 'reserved'`).get(task.id).count || 0);
  if (unresolvedMaterials > 0) throw new Error('Konfirmasikan semua material sebagai terpakai atau dikembalikan sebelum menyelesaikan pekerjaan.');
  return { task, evidenceCount };
}

async function saveTaskEvidence(taskId, technicianId, files = [], actor = {}) {
  const task = getTask(taskId, technicianId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan.');
  const incoming = (Array.isArray(files) ? files : [files]).filter((file) => file && Number(file.size || 0) > 0);
  if (!incoming.length) return listTaskEvidence(task.id);
  const existingCount = Number(db.prepare('SELECT COUNT(1) AS count FROM technician_task_evidence WHERE task_id = ?').get(task.id).count || 0);
  if (existingCount + incoming.length > MAX_EVIDENCE_FILES) throw new Error(`Maksimal ${MAX_EVIDENCE_FILES} foto bukti untuk satu pekerjaan.`);
  const insert = db.prepare(`
    INSERT INTO technician_task_evidence
      (task_id, original_name, stored_name, public_url, mime_type, size_bytes, uploaded_by_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const file of incoming) {
    if (!isSupportedEvidenceImage(file)) throw new Error('Bukti pekerjaan harus berupa JPG, PNG, atau WebP.');
    const saved = await persistCompressedImageUpload(file, 'technician-task-evidence', {
      maxBytes: DEFAULT_MAX_BYTES,
      maxDimension: 1600,
      uploadDir: EVIDENCE_UPLOAD_DIR,
      publicUrlPrefix: EVIDENCE_PUBLIC_PREFIX
    });
    insert.run(task.id, String(file.originalname || '').slice(0, 260), path.basename(saved.filePath), saved.publicUrl, saved.mimeType, saved.size, Number(technicianId));
  }
  audit('UPLOAD_TECHNICIAN_TASK_EVIDENCE', 'technician_task', task.id, actor, { count: incoming.length });
  return listTaskEvidence(task.id);
}

function submitTaskForPayroll(taskId, technicianId, actor = {}) {
  const task = getTask(taskId, technicianId);
  if (!task) throw new Error('Tugas teknisi tidak ditemukan.');
  if (!['done', 'waiting_customer'].includes(String(task.status || ''))) throw new Error('Pekerjaan harus diselesaikan terlebih dahulu.');
  const { evidenceCount } = assertTaskSubmissionReady(task.id, technicianId, task.completion_note);
  const existing = db.prepare('SELECT * FROM technician_compensation_items WHERE task_id = ?').get(task.id);
  if (existing?.payroll_id) {
    const payroll = db.prepare('SELECT status FROM technician_payrolls WHERE id = ?').get(existing.payroll_id);
    audit(
      payroll && ['finalized', 'paid'].includes(payroll.status) ? 'COMPLETE_TECHNICIAN_REWORK' : 'RESUBMIT_INCLUDED_TECHNICIAN_COMPENSATION',
      'technician_task',
      task.id,
      actor,
      { payroll_id: existing.payroll_id, payroll_status: payroll?.status || 'unknown', evidence_count: evidenceCount }
    );
    return { ...existing, is_rework_submission: payroll && ['finalized', 'paid'].includes(payroll.status) ? 1 : 0 };
  }
  const activeRate = db.prepare('SELECT amount FROM technician_pay_rates WHERE task_type = ? AND is_active = 1').get(String(task.task_type || 'other'));
  const submissionRate = toRupiahInteger(activeRate?.amount || 0, 'Tarif pekerjaan');
  const nextStatus = String(task.status) === 'done' ? 'pending' : 'waiting_resolution';
  db.prepare(`
    INSERT INTO technician_compensation_items
      (task_id, technician_id, task_type_snapshot, status, rate_snapshot, submitted_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(task_id) DO UPDATE SET
      technician_id = excluded.technician_id,
      task_type_snapshot = excluded.task_type_snapshot,
      status = excluded.status,
      rate_snapshot = CASE
        WHEN technician_compensation_items.task_type_snapshot != excluded.task_type_snapshot THEN excluded.rate_snapshot
        WHEN technician_compensation_items.rate_snapshot > 0 THEN technician_compensation_items.rate_snapshot
        ELSE excluded.rate_snapshot
      END,
      override_amount = NULL,
      approved_amount = 0,
      override_reason = '',
      rejection_reason = '',
      submitted_at = CURRENT_TIMESTAMP,
      reviewed_at = NULL,
      reviewed_by_role = '',
      reviewed_by_id = NULL,
      reviewed_by_name = '',
      updated_at = CURRENT_TIMESTAMP
  `).run(task.id, task.technician_id, String(task.task_type || 'other'), nextStatus, submissionRate);
  audit('SUBMIT_TECHNICIAN_COMPENSATION', 'technician_task', task.id, actor, { status: nextStatus, evidence_count: evidenceCount, rate_snapshot: submissionRate });
  return db.prepare('SELECT * FROM technician_compensation_items WHERE task_id = ?').get(task.id);
}

function syncCompensationStates() {
  db.transaction(() => {
    db.prepare(`
      UPDATE technician_compensation_items
      SET status = 'pending', updated_at = CURRENT_TIMESTAMP
      WHERE status = 'waiting_resolution'
        AND payroll_id IS NULL
        AND EXISTS (SELECT 1 FROM technician_tasks tt WHERE tt.id = task_id AND tt.status = 'done')
    `).run();
    const draftRows = db.prepare(`
      SELECT ci.id, ci.payroll_id
      FROM technician_compensation_items ci
      JOIN technician_tasks tt ON tt.id = ci.task_id
      JOIN technician_payrolls p ON p.id = ci.payroll_id AND p.status = 'draft'
      WHERE tt.status != 'done'
    `).all();
    for (const row of draftRows) {
      db.prepare(`UPDATE technician_compensation_items SET payroll_id = NULL, status = 'waiting_resolution', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(row.id);
      recomputePayroll(row.payroll_id);
    }
    db.prepare(`
      UPDATE technician_compensation_items
      SET status = 'waiting_resolution', override_amount = NULL,
          approved_amount = 0, override_reason = '', updated_at = CURRENT_TIMESTAMP
      WHERE status IN ('pending', 'approved')
        AND payroll_id IS NULL
        AND EXISTS (SELECT 1 FROM technician_tasks tt WHERE tt.id = task_id AND tt.status != 'done')
    `).run();
  })();
}

function listReviewItems(status = 'pending') {
  syncCompensationStates();
  const params = [];
  const where = status && status !== 'all' ? 'WHERE ci.status = ?' : '';
  if (where) params.push(status);
  return db.prepare(`
    SELECT ci.*, tt.title, tt.task_type, tt.completion_note, tt.completed_at, tt.ticket_id,
           tech.name AS technician_name, tech.area AS technician_area,
           COALESCE(r.amount, 0) AS current_rate,
           (SELECT COUNT(1) FROM technician_task_evidence e WHERE e.task_id = tt.id) AS evidence_count
    FROM technician_compensation_items ci
    JOIN technician_tasks tt ON tt.id = ci.task_id
    JOIN technicians tech ON tech.id = ci.technician_id
    LEFT JOIN technician_pay_rates r ON r.task_type = ci.task_type_snapshot
    ${where}
    ORDER BY CASE ci.status WHEN 'pending' THEN 0 WHEN 'waiting_resolution' THEN 1 WHEN 'rejected' THEN 2 ELSE 3 END,
             ci.submitted_at DESC
  `).all(...params).map((row) => ({ ...row, evidence: listTaskEvidence(row.task_id) }));
}

function approveCompensation(itemId, data = {}, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Persetujuan upah');
  const item = db.prepare('SELECT * FROM technician_compensation_items WHERE id = ?').get(Number(itemId || 0));
  if (!item || item.status !== 'pending' || item.payroll_id) throw new Error('Pengajuan upah tidak tersedia untuk disetujui.');
  const rate = db.prepare('SELECT * FROM technician_pay_rates WHERE task_type = ? AND is_active = 1').get(item.task_type_snapshot);
  const currentRateAmount = toRupiahInteger(rate?.amount || 0, 'Tarif pekerjaan');
  const rateAmount = Number(item.rate_snapshot || 0) > 0 ? toRupiahInteger(item.rate_snapshot, 'Snapshot tarif pekerjaan') : currentRateAmount;
  const hasOverride = String(data.override_amount ?? '').trim() !== '';
  const overrideAmount = hasOverride ? toRupiahInteger(Number(data.override_amount), 'Override upah') : null;
  const approvedAmount = overrideAmount == null ? rateAmount : overrideAmount;
  const overrideReason = String(data.override_reason || '').trim();
  if (approvedAmount <= 0) throw new Error('Tarif pekerjaan belum dikonfigurasi atau masih Rp0.');
  if (overrideAmount != null && overrideAmount !== rateAmount && !overrideReason) throw new Error('Alasan override nominal wajib diisi.');
  db.prepare(`
    UPDATE technician_compensation_items
    SET status = 'approved', rate_snapshot = ?, override_amount = ?, approved_amount = ?,
        override_reason = ?, rejection_reason = '', reviewed_at = CURRENT_TIMESTAMP,
        reviewed_by_role = ?, reviewed_by_id = ?, reviewed_by_name = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(rateAmount, overrideAmount, approvedAmount, overrideReason, safeActor.role, safeActor.id, safeActor.name, item.id);
  audit('APPROVE_TECHNICIAN_COMPENSATION', 'technician_compensation', item.id, safeActor, { amount: approvedAmount, rate: rateAmount, override: overrideAmount });
  const approved = db.prepare('SELECT * FROM technician_compensation_items WHERE id = ?').get(item.id);
  queueTechnicianPayrollNotification(item.technician_id, 'approved', `${item.id}:${item.submitted_at}`, 'Upah pekerjaan disetujui', `${TASK_TYPES[item.task_type_snapshot] || 'Pekerjaan'} disetujui sebesar Rp${approvedAmount.toLocaleString('id-ID')}.`);
  return approved;
}

function rejectCompensation(itemId, reason, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Penolakan upah');
  const rejectionReason = String(reason || '').trim();
  if (!rejectionReason) throw new Error('Alasan penolakan wajib diisi.');
  const item = db.prepare('SELECT * FROM technician_compensation_items WHERE id = ?').get(Number(itemId || 0));
  if (!item || item.status !== 'pending' || item.payroll_id) throw new Error('Pengajuan upah tidak tersedia untuk ditolak.');
  db.prepare(`
    UPDATE technician_compensation_items
    SET status = 'rejected', rejection_reason = ?, override_amount = NULL,
        approved_amount = 0, reviewed_at = CURRENT_TIMESTAMP, reviewed_by_role = ?,
        reviewed_by_id = ?, reviewed_by_name = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(rejectionReason, safeActor.role, safeActor.id, safeActor.name, item.id);
  audit('REJECT_TECHNICIAN_COMPENSATION', 'technician_compensation', item.id, safeActor, { reason: rejectionReason });
  const rejected = db.prepare('SELECT * FROM technician_compensation_items WHERE id = ?').get(item.id);
  queueTechnicianPayrollNotification(item.technician_id, 'rejected', `${item.id}:${item.submitted_at}`, 'Pengajuan upah perlu diperbaiki', rejectionReason);
  return rejected;
}

function disputeCompensation(itemId, technicianId, reason, actor = {}) {
  const safeActor = requireActorRole(actor, ['technician'], 'Pengajuan keberatan');
  if (Number(safeActor.id || 0) !== Number(technicianId || 0)) throw new Error('Pengajuan keberatan tidak diizinkan untuk teknisi ini.');
  const disputeReason = String(reason || '').trim();
  if (!disputeReason) throw new Error('Alasan keberatan wajib diisi.');
  const item = db.prepare(`
    SELECT ci.*, p.status AS payroll_status
    FROM technician_compensation_items ci
    LEFT JOIN technician_payrolls p ON p.id = ci.payroll_id
    WHERE ci.id = ? AND ci.technician_id = ?
  `).get(Number(itemId || 0), Number(technicianId || 0));
  if (!item || !['rejected', 'approved', 'included'].includes(item.status)) throw new Error('Pengajuan ini tidak dapat diajukan keberatan.');
  if (item.payroll_id && item.payroll_status !== 'draft') throw new Error('Slip sudah final. Hubungi admin untuk koreksi pada periode berikutnya.');
  db.transaction(() => {
    db.prepare(`
      UPDATE technician_compensation_items
      SET status = 'pending', payroll_id = NULL, approved_amount = 0, override_amount = NULL,
          override_reason = '', dispute_note = ?, disputed_at = CURRENT_TIMESTAMP,
          reviewed_at = NULL, reviewed_by_role = '', reviewed_by_id = NULL,
          reviewed_by_name = '', updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(disputeReason, item.id);
    if (item.payroll_id) recomputePayroll(item.payroll_id);
  })();
  audit('DISPUTE_TECHNICIAN_COMPENSATION', 'technician_compensation', item.id, safeActor, { reason: disputeReason, previous_status: item.status });
  return db.prepare('SELECT * FROM technician_compensation_items WHERE id = ?').get(item.id);
}

function recomputePayroll(payrollId) {
  const payroll = db.prepare('SELECT * FROM technician_payrolls WHERE id = ?').get(Number(payrollId || 0));
  if (!payroll) throw new Error('Slip gaji tidak ditemukan.');
  const workTotal = Number(db.prepare('SELECT COALESCE(SUM(approved_amount), 0) AS total FROM technician_compensation_items WHERE payroll_id = ?').get(payroll.id).total || 0);
  const sums = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN adjustment_type = 'bonus' THEN amount ELSE 0 END), 0) AS bonus,
      COALESCE(SUM(CASE WHEN adjustment_type = 'deduction' THEN amount ELSE 0 END), 0) AS deduction
    FROM technician_payroll_adjustments WHERE payroll_id = ?
  `).get(payroll.id);
  const bonusTotal = Number(sums.bonus || 0);
  const deductionTotal = Number(sums.deduction || 0);
  const baseSalary = Number(payroll.base_salary_snapshot || 0);
  if (deductionTotal > baseSalary + workTotal + bonusTotal) throw new Error('Potongan tidak boleh membuat upah bersih negatif.');
  const netTotal = baseSalary + workTotal + bonusTotal - deductionTotal;
  db.prepare(`
    UPDATE technician_payrolls
    SET work_total = ?, bonus_total = ?, deduction_total = ?, net_total = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(workTotal, bonusTotal, deductionTotal, netTotal, payroll.id);
  return db.prepare('SELECT * FROM technician_payrolls WHERE id = ?').get(payroll.id);
}

function rebuildReopenAdjustments(payrollId, technicianId) {
  db.prepare('DELETE FROM technician_payroll_adjustments WHERE payroll_id = ? AND correction_for_compensation_id IS NOT NULL').run(Number(payrollId));
  const rows = db.prepare(`
    SELECT ci.id, ci.approved_amount, tt.title, tt.status AS task_status, p.period_start, p.period_end,
           COALESCE(SUM(CASE WHEN a.adjustment_type = 'deduction' THEN a.amount ELSE 0 END), 0) AS deducted,
           COALESCE(SUM(CASE WHEN a.adjustment_type = 'bonus' THEN a.amount ELSE 0 END), 0) AS restored
    FROM technician_compensation_items ci
    JOIN technician_tasks tt ON tt.id = ci.task_id
    JOIN technician_payrolls p ON p.id = ci.payroll_id
    LEFT JOIN technician_payroll_adjustments a ON a.correction_for_compensation_id = ci.id
      AND EXISTS (SELECT 1 FROM technician_payrolls ap WHERE ap.id = a.payroll_id AND ap.status IN ('finalized', 'paid'))
    WHERE ci.technician_id = ?
      AND p.status IN ('finalized', 'paid')
      AND ci.approved_amount > 0
    GROUP BY ci.id, ci.approved_amount, tt.title, tt.status, p.period_start, p.period_end
  `).all(Number(technicianId));
  const insert = db.prepare(`
    INSERT INTO technician_payroll_adjustments
      (payroll_id, adjustment_type, amount, reason, correction_for_compensation_id, created_by_role, created_by_name)
    VALUES (?, ?, ?, ?, ?, 'system', 'Sistem')
  `);
  for (const row of rows) {
    const appliedCorrection = Math.max(0, Number(row.deducted || 0) - Number(row.restored || 0));
    if (row.task_status === 'done' && appliedCorrection > 0) {
      insert.run(payrollId, 'bonus', appliedCorrection, `Pemulihan koreksi setelah pekerjaan ulang selesai: ${row.title}`, row.id);
    }
  }
  const payroll = recomputePayroll(payrollId);
  let availableAmount = Number(payroll.work_total || 0) + Number(payroll.bonus_total || 0) - Number(payroll.deduction_total || 0);
  for (const row of rows) {
    if (row.task_status === 'done') continue;
    if (availableAmount <= 0) break;
    const appliedCorrection = Math.max(0, Number(row.deducted || 0) - Number(row.restored || 0));
    const remaining = Math.max(0, Number(row.approved_amount || 0) - appliedCorrection);
    const correctionAmount = Math.min(remaining, availableAmount);
    if (correctionAmount <= 0) continue;
    insert.run(payrollId, 'deduction', correctionAmount, `Koreksi pekerjaan dibuka kembali: ${row.title} (${row.period_start} s.d. ${row.period_end})`, row.id);
    availableAmount -= correctionAmount;
  }
}

function generatePayroll(technicianId, periodValue, actor = {}) {
  syncCompensationStates();
  const safeActor = requireActorRole(actor, ['admin'], 'Pembuatan slip');
  const technician = db.prepare('SELECT * FROM technicians WHERE id = ?').get(Number(technicianId || 0));
  if (!technician) throw new Error('Teknisi tidak ditemukan.');
  const bounds = getWeekBounds(periodValue || currentJakartaDate());
  const currentBounds = getWeekBounds(currentJakartaDate());
  if (bounds.start > currentBounds.start) throw new Error('Slip untuk periode masa depan belum dapat dibuat.');
  const payroll = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM technician_payrolls WHERE technician_id = ? AND period_start = ? AND period_end = ?').get(technician.id, bounds.start, bounds.end);
    if (existing && existing.status !== 'draft') return existing;
    const otherDraft = db.prepare("SELECT * FROM technician_payrolls WHERE technician_id = ? AND status = 'draft' AND period_start != ? LIMIT 1").get(technician.id, bounds.start);
    if (otherDraft) throw new Error(`Selesaikan draft periode ${otherDraft.period_start} s.d. ${otherDraft.period_end} terlebih dahulu.`);
    const latest = db.prepare('SELECT period_start FROM technician_payrolls WHERE technician_id = ? ORDER BY period_start DESC LIMIT 1').get(technician.id);
    if (latest && bounds.start < latest.period_start) throw new Error('Periode slip tidak boleh lebih lama dari slip terakhir teknisi.');
    db.prepare(`
      INSERT OR IGNORE INTO technician_payrolls (technician_id, period_start, period_end)
      VALUES (?, ?, ?)
    `).run(technician.id, bounds.start, bounds.end);
    const row = db.prepare('SELECT * FROM technician_payrolls WHERE technician_id = ? AND period_start = ? AND period_end = ?').get(technician.id, bounds.start, bounds.end);
    if (row.status !== 'draft') return row;
    db.prepare(`
      UPDATE technician_compensation_items
      SET payroll_id = ?, status = 'included', updated_at = CURRENT_TIMESTAMP
      WHERE technician_id = ? AND status = 'approved' AND payroll_id IS NULL
        AND EXISTS (
          SELECT 1 FROM technician_tasks tt
          WHERE tt.id = technician_compensation_items.task_id
            AND tt.status = 'done'
            AND date(COALESCE(tt.completed_at, tt.updated_at, tt.created_at)) <= date(?)
        )
    `).run(row.id, technician.id, bounds.end);
    rebuildReopenAdjustments(row.id, technician.id);
    return recomputePayroll(row.id);
  })();
  audit('GENERATE_TECHNICIAN_PAYROLL', 'technician_payroll', payroll.id, safeActor, { technician_id: technician.id, period_start: bounds.start, period_end: bounds.end });
  return getPayrollById(payroll.id);
}

function getMonthlyPayrollCandidates(periodMonth = shiftMonth(currentJakartaMonth(), -1)) {
  const bounds = getMonthBounds(periodMonth);
  const config = getPayrollConfig();
  const closed = bounds.end < currentJakartaDate();
  return db.prepare(`
    SELECT t.id AS technician_id, t.name AS technician_name, t.area,
      COALESCE((SELECT r.amount FROM technician_base_salary_rates r
        WHERE r.technician_id = t.id AND r.effective_month <= ?
        ORDER BY r.effective_month DESC, r.id DESC LIMIT 1), 0) AS base_salary,
      COALESCE((SELECT SUM(ci.approved_amount)
        FROM technician_compensation_items ci
        JOIN technician_tasks tt ON tt.id = ci.task_id
        WHERE ci.technician_id = t.id AND ci.status = 'approved' AND ci.payroll_id IS NULL
          AND tt.status = 'done'
          AND date(COALESCE(tt.completed_at, tt.updated_at, tt.created_at)) <= date(?)), 0) AS incentive_total,
      (SELECT p.id FROM technician_payrolls p
        WHERE p.technician_id = t.id AND p.period_start = ? AND p.period_end = ? LIMIT 1) AS payroll_id,
      (SELECT p.status FROM technician_payrolls p
        WHERE p.technician_id = t.id AND p.period_start = ? AND p.period_end = ? LIMIT 1) AS payroll_status
    FROM technicians t
    WHERE t.is_active = 1
    ORDER BY t.name COLLATE NOCASE
  `).all(bounds.month, bounds.end, bounds.start, bounds.end, bounds.start, bounds.end).map((row) => ({
    ...row,
    base_salary: Number(row.base_salary || 0),
    incentive_total: Number(row.incentive_total || 0),
    periodMonth: bounds.month,
    periodStart: bounds.start,
    periodEnd: bounds.end,
    isClosed: closed,
    isAfterMonthlyStart: bounds.month >= config.monthlyStartMonth,
    eligible: closed && bounds.month >= config.monthlyStartMonth && Number(row.base_salary || 0) > 0 && !row.payroll_id
  }));
}

function generateMonthlyPayroll(technicianId, periodMonth, actor = {}) {
  syncCompensationStates();
  const safeActor = requireActorRole(actor, ['admin'], 'Pembuatan slip bulanan');
  const technician = db.prepare('SELECT * FROM technicians WHERE id = ? AND is_active = 1').get(Number(technicianId || 0));
  if (!technician) throw new Error('Teknisi aktif tidak ditemukan.');
  const bounds = getMonthBounds(periodMonth);
  const config = getPayrollConfig();
  if (bounds.month < config.monthlyStartMonth) throw new Error(`Payroll bulanan mulai periode ${config.monthlyStartMonth}.`);
  if (bounds.end >= currentJakartaDate()) throw new Error('Draft bulanan hanya dapat dibuat setelah periode berakhir.');
  const salary = getBaseSalaryForMonth(technician.id, bounds.month);
  if (!salary || Number(salary.amount || 0) <= 0) throw new Error(`Gaji pokok ${technician.name} belum dikonfigurasi untuk periode ini.`);

  const payroll = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM technician_payrolls WHERE technician_id = ? AND period_start = ? AND period_end = ?').get(technician.id, bounds.start, bounds.end);
    if (existing) return existing.status === 'draft' ? recomputePayroll(existing.id) : existing;
    const otherDraft = db.prepare("SELECT * FROM technician_payrolls WHERE technician_id = ? AND status = 'draft' LIMIT 1").get(technician.id);
    if (otherDraft) throw new Error(`Selesaikan draft periode ${otherDraft.period_start} s.d. ${otherDraft.period_end} terlebih dahulu.`);
    const result = db.prepare(`
      INSERT INTO technician_payrolls
        (technician_id, period_start, period_end, period_type, base_salary_snapshot)
      VALUES (?, ?, ?, 'monthly', ?)
    `).run(technician.id, bounds.start, bounds.end, Number(salary.amount));
    const payrollId = Number(result.lastInsertRowid);
    db.prepare(`
      UPDATE technician_compensation_items
      SET payroll_id = ?, status = 'included', updated_at = CURRENT_TIMESTAMP
      WHERE technician_id = ? AND status = 'approved' AND payroll_id IS NULL
        AND EXISTS (
          SELECT 1 FROM technician_tasks tt
          WHERE tt.id = technician_compensation_items.task_id
            AND tt.status = 'done'
            AND date(COALESCE(tt.completed_at, tt.updated_at, tt.created_at)) <= date(?)
        )
    `).run(payrollId, technician.id, bounds.end);
    rebuildReopenAdjustments(payrollId, technician.id);
    return recomputePayroll(payrollId);
  })();
  audit('GENERATE_MONTHLY_TECHNICIAN_PAYROLL', 'technician_payroll', payroll.id, safeActor, {
    technician_id: technician.id,
    period_month: bounds.month,
    base_salary_snapshot: Number(payroll.base_salary_snapshot || 0)
  });
  return getPayrollById(payroll.id);
}

function generateMonthlyPayrolls(periodMonth, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Pembuatan draft massal');
  const candidates = getMonthlyPayrollCandidates(periodMonth);
  const result = { generated: [], skipped: [], errors: [] };
  for (const candidate of candidates) {
    if (!candidate.eligible) {
      result.skipped.push(candidate);
      continue;
    }
    try {
      result.generated.push(generateMonthlyPayroll(candidate.technician_id, candidate.periodMonth, safeActor));
    } catch (error) {
      result.errors.push({ technicianId: candidate.technician_id, technicianName: candidate.technician_name, message: error.message || String(error) });
    }
  }
  audit('BULK_GENERATE_MONTHLY_TECHNICIAN_PAYROLL', 'technician_payroll', periodMonth, safeActor, {
    generated: result.generated.length,
    skipped: result.skipped.length,
    errors: result.errors.length
  });
  return result;
}

function getAdminPayrollDashboard(periodMonth = shiftMonth(currentJakartaMonth(), -1)) {
  const candidates = getMonthlyPayrollCandidates(periodMonth);
  const pending = Number(db.prepare("SELECT COUNT(1) AS count FROM technician_compensation_items WHERE status IN ('pending','waiting_resolution') AND payroll_id IS NULL").get().count || 0);
  const finalized = db.prepare("SELECT COUNT(1) AS count, COALESCE(SUM(net_total),0) AS total FROM technician_payrolls WHERE status='finalized'").get();
  const paid = db.prepare("SELECT COUNT(1) AS count, COALESCE(SUM(net_total),0) AS total FROM technician_payrolls WHERE status='paid' AND substr(paid_at,1,7)=?").get(currentJakartaMonth());
  return {
    periodMonth: normalizeMonth(periodMonth),
    pendingCount: pending,
    candidateCount: candidates.filter((row) => row.eligible).length,
    missingSalaryCount: candidates.filter((row) => row.isAfterMonthlyStart && Number(row.base_salary || 0) <= 0).length,
    finalizedCount: Number(finalized.count || 0),
    finalizedTotal: Number(finalized.total || 0),
    paidCount: Number(paid.count || 0),
    paidTotal: Number(paid.total || 0),
    candidates
  };
}

function addAdjustment(payrollId, data = {}, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Penyesuaian slip');
  const payroll = db.prepare('SELECT * FROM technician_payrolls WHERE id = ?').get(Number(payrollId || 0));
  if (!payroll || payroll.status !== 'draft') throw new Error('Penyesuaian hanya dapat ditambahkan pada slip draft.');
  const adjustmentType = String(data.adjustment_type || '').trim();
  if (!['bonus', 'deduction'].includes(adjustmentType)) throw new Error('Jenis penyesuaian tidak valid.');
  const amount = toRupiahInteger(Number(data.amount), 'Nominal penyesuaian');
  const reason = String(data.reason || '').trim();
  if (amount <= 0) throw new Error('Nominal penyesuaian harus lebih dari Rp0.');
  if (!reason) throw new Error('Alasan penyesuaian wajib diisi.');
  const adjustmentId = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO technician_payroll_adjustments
        (payroll_id, adjustment_type, amount, reason, created_by_role, created_by_id, created_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(payroll.id, adjustmentType, amount, reason, safeActor.role, safeActor.id, safeActor.name);
    recomputePayroll(payroll.id);
    return Number(result.lastInsertRowid);
  })();
  audit('ADD_TECHNICIAN_PAYROLL_ADJUSTMENT', 'technician_payroll', payroll.id, safeActor, { adjustment_id: adjustmentId, type: adjustmentType, amount, reason });
  return getPayrollById(payroll.id);
}

function deleteAdjustment(payrollId, adjustmentId, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Penghapusan penyesuaian');
  const payroll = db.prepare('SELECT * FROM technician_payrolls WHERE id = ?').get(Number(payrollId || 0));
  if (!payroll || payroll.status !== 'draft') throw new Error('Penyesuaian hanya dapat dihapus dari slip draft.');
  const adjustment = db.prepare('SELECT * FROM technician_payroll_adjustments WHERE id = ? AND payroll_id = ?').get(Number(adjustmentId || 0), payroll.id);
  if (!adjustment) throw new Error('Penyesuaian tidak ditemukan.');
  if (adjustment.correction_for_compensation_id) throw new Error('Koreksi otomatis tidak dapat dihapus.');
  db.prepare('DELETE FROM technician_payroll_adjustments WHERE id = ?').run(adjustment.id);
  recomputePayroll(payroll.id);
  audit('DELETE_TECHNICIAN_PAYROLL_ADJUSTMENT', 'technician_payroll', payroll.id, safeActor, { adjustment_id: adjustment.id });
  return getPayrollById(payroll.id);
}

function finalizePayroll(payrollId, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin'], 'Finalisasi slip');
  const payroll = recomputePayroll(payrollId);
  if (payroll.status !== 'draft') throw new Error('Hanya slip draft yang dapat difinalkan.');
  if (String(payroll.period_type || 'weekly') === 'monthly' && String(payroll.period_end || '') >= currentJakartaDate()) {
    throw new Error('Slip bulanan hanya dapat difinalkan setelah periode berakhir.');
  }
  if (payroll.net_total <= 0) throw new Error('Slip tanpa nilai upah tidak dapat difinalkan.');
  db.prepare(`
    UPDATE technician_payrolls
    SET status = 'finalized', finalized_at = CURRENT_TIMESTAMP,
        finalized_by_id = ?, finalized_by_name = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'draft'
  `).run(safeActor.id, safeActor.name, payroll.id);
  audit('FINALIZE_TECHNICIAN_PAYROLL', 'technician_payroll', payroll.id, safeActor, { net_total: payroll.net_total });
  const finalized = getPayrollById(payroll.id);
  queueTechnicianPayrollNotification(payroll.technician_id, 'finalized', payroll.id, 'Slip upah sudah final', `Upah bersih periode ${payroll.period_start} s.d. ${payroll.period_end}: Rp${Number(payroll.net_total).toLocaleString('id-ID')}.`);
  return finalized;
}

function markPayrollPaid(payrollId, data = {}, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin', 'cashier'], 'Pembayaran slip');
  const paymentMethod = String(data.payment_method || '').trim().toLowerCase();
  if (!PAYMENT_METHODS.has(paymentMethod)) throw new Error('Metode pembayaran tidak valid.');
  const paidDate = normalizeDateOnly(data.paid_at || currentJakartaDate(), 'Tanggal pembayaran');
  const paidPayroll = db.transaction(() => {
    const payroll = db.prepare(`
      SELECT p.*, t.name AS technician_name
      FROM technician_payrolls p JOIN technicians t ON t.id = p.technician_id
      WHERE p.id = ?
    `).get(Number(payrollId || 0));
    if (!payroll || payroll.status !== 'finalized') throw new Error('Slip harus berstatus final sebelum dibayar.');
    if (payroll.bookkeeping_entry_id) throw new Error('Slip ini sudah memiliki jurnal pembayaran.');
    const entry = bookkeepingService.createEntry({
      type: 'expense',
      category: 'Gaji Teknisi',
      amount: payroll.net_total,
      entry_date: paidDate,
      description: `Upah teknisi ${payroll.technician_name} periode ${payroll.period_start} s.d. ${payroll.period_end}`,
      source_type: 'technician_payroll',
      source_id: payroll.id,
      created_by_role: safeActor.role,
      created_by_name: safeActor.name,
      holder_role: safeActor.role,
      holder_entity_id: safeActor.id,
      holder_label: safeActor.name,
      payment_method: paymentMethod
    });
    const entryId = Number(entry.lastInsertRowid);
    db.prepare(`
      UPDATE technician_payrolls
      SET status = 'paid', paid_at = ?, paid_by_role = ?, paid_by_id = ?, paid_by_name = ?,
          payment_method = ?, payment_reference = ?, payment_note = ?, bookkeeping_entry_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      `${paidDate} 12:00:00`, safeActor.role, safeActor.id, safeActor.name, paymentMethod,
      String(data.payment_reference || '').trim(), String(data.payment_note || '').trim(), entryId, payroll.id
    );
    db.prepare(`UPDATE technician_compensation_items SET status = 'paid', updated_at = CURRENT_TIMESTAMP WHERE payroll_id = ?`).run(payroll.id);
    audit('PAY_TECHNICIAN_PAYROLL', 'technician_payroll', payroll.id, safeActor, { net_total: payroll.net_total, payment_method: paymentMethod, bookkeeping_entry_id: entryId });
    return getPayrollById(payroll.id);
  })();
  queueTechnicianPayrollNotification(paidPayroll.technician_id, 'paid', paidPayroll.bookkeeping_entry_id || paidPayroll.id, 'Upah sudah dibayar', `Pembayaran Rp${Number(paidPayroll.net_total).toLocaleString('id-ID')} telah dicatat melalui ${paidPayroll.payment_method}.`);
  return paidPayroll;
}

function voidPayrollPayment(payrollId, reason, actor = {}) {
  const safeActor = requireActorRole(actor, ['admin', 'system'], 'Pembatalan pembayaran');
  const voidReason = String(reason || '').trim();
  if (!voidReason) throw new Error('Alasan pembatalan pembayaran wajib diisi.');
  return db.transaction(() => {
    const payroll = db.prepare('SELECT * FROM technician_payrolls WHERE id = ?').get(Number(payrollId || 0));
    if (!payroll || payroll.status !== 'paid' || !payroll.bookkeeping_entry_id) throw new Error('Pembayaran slip tidak tersedia untuk dibatalkan.');
    bookkeepingService.voidEntry(payroll.bookkeeping_entry_id, { role: safeActor.role, name: safeActor.name }, voidReason);
    db.prepare(`
      UPDATE technician_payrolls
      SET status = 'finalized', paid_at = NULL, paid_by_role = '', paid_by_id = NULL, paid_by_name = '',
          payment_method = '', payment_reference = '', payment_note = '', bookkeeping_entry_id = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(payroll.id);
    db.prepare(`UPDATE technician_compensation_items SET status = 'included', updated_at = CURRENT_TIMESTAMP WHERE payroll_id = ?`).run(payroll.id);
    audit('VOID_TECHNICIAN_PAYROLL_PAYMENT', 'technician_payroll', payroll.id, safeActor, { reason: voidReason });
    return getPayrollById(payroll.id);
  })();
}

function getPayrollById(payrollId, technicianId = null) {
  const params = [Number(payrollId || 0)];
  let techWhere = '';
  if (technicianId != null) {
    techWhere = 'AND p.technician_id = ?';
    params.push(Number(technicianId || 0));
  }
  const payroll = db.prepare(`
    SELECT p.*, t.name AS technician_name, t.area AS technician_area
    FROM technician_payrolls p
    JOIN technicians t ON t.id = p.technician_id
    WHERE p.id = ? ${techWhere}
  `).get(...params);
  if (!payroll) return null;
  payroll.items = db.prepare(`
    SELECT ci.*, tt.title, tt.task_type, tt.completed_at, tt.ticket_id,
           CASE WHEN date(COALESCE(tt.completed_at, tt.updated_at, tt.created_at)) < date(?) THEN 1 ELSE 0 END AS is_carryover
    FROM technician_compensation_items ci
    JOIN technician_tasks tt ON tt.id = ci.task_id
    WHERE ci.payroll_id = ? ORDER BY COALESCE(tt.completed_at, tt.updated_at, tt.created_at), ci.id
  `).all(payroll.period_start, payroll.id);
  payroll.adjustments = db.prepare('SELECT * FROM technician_payroll_adjustments WHERE payroll_id = ? ORDER BY id').all(payroll.id);
  return payroll;
}

function listPayrolls(filters = {}) {
  const where = [];
  const params = [];
  if (Array.isArray(filters.statuses) && filters.statuses.length) {
    const statuses = filters.statuses.map((value) => String(value || '').trim()).filter(Boolean);
    if (statuses.length) {
      where.push(`p.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  } else if (filters.status && filters.status !== 'all') {
    where.push('p.status = ?');
    params.push(filters.status);
  }
  if (Number(filters.technicianId || 0)) {
    where.push('p.technician_id = ?');
    params.push(Number(filters.technicianId));
  }
  if (filters.periodType && filters.periodType !== 'all') {
    where.push("COALESCE(p.period_type, 'weekly') = ?");
    params.push(String(filters.periodType));
  }
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(filters.periodMonth || ''))) {
    where.push('substr(p.period_start, 1, 7) = ?');
    params.push(String(filters.periodMonth));
  }
  if (String(filters.area || '').trim()) {
    where.push("LOWER(COALESCE(t.area, '')) = LOWER(?)");
    params.push(String(filters.area).trim());
  }
  if (String(filters.search || '').trim()) {
    where.push('(LOWER(t.name) LIKE ? OR CAST(p.id AS TEXT) LIKE ?)');
    const search = `%${String(filters.search).trim().toLowerCase()}%`;
    params.push(search, search);
  }
  return db.prepare(`
    SELECT p.*, t.name AS technician_name, t.area AS technician_area,
           (SELECT COUNT(1) FROM technician_compensation_items ci WHERE ci.payroll_id = p.id) AS item_count
    FROM technician_payrolls p JOIN technicians t ON t.id = p.technician_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY p.period_start DESC, t.name ASC
  `).all(...params);
}

function getTechnicianPayrollPortal(technicianId) {
  syncCompensationStates();
  const techId = Number(technicianId || 0);
  const bounds = getWeekBounds();
  const config = getPayrollConfig();
  const estimateMonth = currentJakartaMonth() < config.monthlyStartMonth ? config.monthlyStartMonth : currentJakartaMonth();
  const summary = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'approved' THEN approved_amount ELSE 0 END), 0) AS approved_estimate,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN status = 'waiting_resolution' THEN 1 ELSE 0 END) AS waiting_count,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count
    FROM technician_compensation_items
    WHERE technician_id = ? AND payroll_id IS NULL
  `).get(techId);
  const items = db.prepare(`
    SELECT ci.*, tt.title, tt.task_type, tt.completed_at, tt.status AS task_status,
           p.status AS payroll_status,
           (SELECT COUNT(1) FROM technician_task_evidence e WHERE e.task_id = tt.id) AS evidence_count
    FROM technician_compensation_items ci JOIN technician_tasks tt ON tt.id = ci.task_id
    LEFT JOIN technician_payrolls p ON p.id = ci.payroll_id
    WHERE ci.technician_id = ? ORDER BY ci.submitted_at DESC LIMIT 100
  `).all(techId);
  const salary = getBaseSalaryForMonth(techId, estimateMonth);
  const monthlyDraft = db.prepare(`
    SELECT * FROM technician_payrolls
    WHERE technician_id = ? AND COALESCE(period_type, 'weekly') = 'monthly'
      AND substr(period_start, 1, 7) = ? AND status = 'draft'
    LIMIT 1
  `).get(techId, estimateMonth);
  const baseSalary = Number(monthlyDraft?.base_salary_snapshot || salary?.amount || 0);
  const draftBonus = Number(monthlyDraft?.bonus_total || 0);
  const draftDeduction = Number(monthlyDraft?.deduction_total || 0);
  const draftIncentive = Number(monthlyDraft?.work_total || 0);
  const approvedEstimate = Number(summary.approved_estimate || 0);
  return {
    bounds,
    monthlyStartMonth: config.monthlyStartMonth,
    estimateMonth,
    summary: {
      baseSalary,
      approvedEstimate,
      draftIncentive,
      bonusEstimate: draftBonus,
      deductionEstimate: draftDeduction,
      estimatedNet: monthlyDraft ? Number(monthlyDraft.net_total || 0) : Math.max(0, baseSalary + approvedEstimate),
      pendingCount: Number(summary.pending_count || 0),
      waitingCount: Number(summary.waiting_count || 0),
      rejectedCount: Number(summary.rejected_count || 0)
    },
    items,
    payrolls: listPayrolls({ technicianId: techId, periodType: 'monthly' }).map((row) => getPayrollById(row.id, techId)),
    weeklyArchive: listPayrolls({ technicianId: techId, periodType: 'weekly' }).map((row) => getPayrollById(row.id, techId))
  };
}

module.exports = {
  TASK_TYPES,
  EVIDENCE_REQUIRED_TYPES,
  MAX_EVIDENCE_FILES,
  currentJakartaDate,
  currentJakartaMonth,
  shiftMonth,
  getWeekBounds,
  getMonthBounds,
  getPayrollConfig,
  getBaseSalaryForMonth,
  setBaseSalary,
  listBaseSalaryProfiles,
  getRates,
  updateRates,
  listTaskEvidence,
  assertTaskSubmissionReady,
  saveTaskEvidence,
  submitTaskForPayroll,
  syncCompensationStates,
  listReviewItems,
  approveCompensation,
  rejectCompensation,
  disputeCompensation,
  generatePayroll,
  getMonthlyPayrollCandidates,
  generateMonthlyPayroll,
  generateMonthlyPayrolls,
  getAdminPayrollDashboard,
  addAdjustment,
  deleteAdjustment,
  finalizePayroll,
  markPayrollPaid,
  voidPayrollPayment,
  getPayrollById,
  listPayrolls,
  getTechnicianPayrollPortal
};
