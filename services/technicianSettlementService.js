const crypto = require('crypto');
const db = require('../config/database');
const bookkeepingSvc = require('./bookkeepingService');
const cashLedgerSvc = require('./cashLedgerService');
const auditTrail = require('./auditTrailService');

const ACTIVE_REQUEST_STATUSES = ['pending', 'approved'];
const REQUEST_METHODS = ['cash', 'transfer'];
const SUPPORTED_ROLES = {
  technician: { table: 'technicians', label: 'Teknisi' },
  cashier: { table: 'cashiers', label: 'Kasir' },
  collector: { table: 'collectors', label: 'Kolektor' },
  sales: { table: 'sales_people', label: 'Sales / Kang Tagih', usernameColumn: 'phone', requiredWhere: 'can_collect=1' }
};

function normalizeRole(role) {
  const value = String(role || '').trim().toLowerCase();
  if (!SUPPORTED_ROLES[value]) throw new Error('Jenis petugas setoran tidak valid.');
  return value;
}

function roleLabel(role) {
  return SUPPORTED_ROLES[normalizeRole(role)].label;
}

function roleAuditSuffix(role) {
  const normalizedRole = normalizeRole(role);
  if (normalizedRole === 'technician') return 'TEKNISI';
  if (normalizedRole === 'collector') return 'KOLEKTOR';
  if (normalizedRole === 'sales') return 'SALES';
  return 'KASIR';
}

function syncCashSources() {
  bookkeepingSvc.syncPaidInvoiceIncomeEntries();
  if (typeof bookkeepingSvc.syncAgentVoucherIncomeEntries === 'function') bookkeepingSvc.syncAgentVoucherIncomeEntries();
  cashLedgerSvc.backfillBookkeepingHolders();
}

function requestCode(role) {
  const normalizedRole = normalizeRole(role);
  const prefix = normalizedRole === 'cashier' ? 'SKR' : normalizedRole === 'collector' ? 'SKL' : normalizedRole === 'sales' ? 'SST' : 'STR';
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function getTrackingConfig() {
  const fallback = new Date().toISOString().slice(0, 10);
  const row = db.prepare('SELECT tracking_start_date, updated_at FROM cash_settlement_tracking_config WHERE id = 1').get();
  return {
    trackingStartDate: String(row?.tracking_start_date || fallback).slice(0, 10),
    updatedAt: row?.updated_at || ''
  };
}

function setTrackingStartDate(value) {
  const date = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Tanggal mulai pelacakan tidak valid.');
  db.prepare(`
    INSERT INTO cash_settlement_tracking_config (id, tracking_start_date, updated_at)
    VALUES (1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET tracking_start_date = excluded.tracking_start_date, updated_at = CURRENT_TIMESTAMP
  `).run(date);
  return getTrackingConfig();
}

function getStaff(role, entityId) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  if (!id) throw new Error(`${roleLabel(normalizedRole)} tidak valid.`);
  const roleMeta = SUPPORTED_ROLES[normalizedRole];
  const usernameColumn = roleMeta.usernameColumn || 'username';
  const requiredWhere = roleMeta.requiredWhere ? ` AND ${roleMeta.requiredWhere}` : '';
  const row = db.prepare(`SELECT id, name, ${usernameColumn} AS username, phone, is_active FROM ${roleMeta.table} WHERE id = ?${requiredWhere} LIMIT 1`).get(id);
  if (!row) throw new Error(`Data ${roleLabel(normalizedRole).toLowerCase()} tidak ditemukan.`);
  return row;
}

function getStaffBalance(role, entityId) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  const row = cashLedgerSvc.getCashBalances().find((item) => item.role === normalizedRole && Number(item.entityId || 0) === id);
  return Math.max(0, Number(row?.currentBalance || 0));
}

function paymentRows(role, entityId) {
  const normalizedRole = normalizeRole(role);
  return db.prepare(`
    SELECT b.id AS bookkeeping_entry_id, b.amount, b.entry_date, b.invoice_id,
           b.customer_id, b.created_at, b.source_type, b.description, b.payment_method,
           i.period_month, i.period_year, i.paid_at, i.paid_by_name, i.status AS invoice_status,
           COALESCE(c.name, CASE WHEN b.source_type = 'invoice' THEN 'Pelanggan' ELSE b.description END, 'Transaksi') AS customer_name
    FROM bookkeeping_entries b
    LEFT JOIN invoices i ON i.id = COALESCE(b.invoice_id, CASE WHEN b.source_type = 'invoice' THEN b.source_id END)
    LEFT JOIN customers c ON c.id = b.customer_id
    WHERE b.type = 'income'
      AND COALESCE(b.status, 'posted') = 'posted'
      AND LOWER(COALESCE(b.holder_role, '')) = ?
      AND COALESCE(b.holder_entity_id, 0) = ?
      AND (LOWER(COALESCE(b.source_type, '')) <> 'invoice' OR LOWER(COALESCE(i.status, '')) = 'paid')
    ORDER BY datetime(COALESCE(i.paid_at, b.created_at)) ASC, b.id ASC
  `).all(normalizedRole, Number(entityId || 0));
}

function paymentDate(row) {
  return String(row?.paid_at || row?.entry_date || row?.created_at || '').slice(0, 10);
}

function reconciliationContext(role, entityId) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  const batches = db.prepare(`
    SELECT * FROM cash_settlement_reconciliations
    WHERE from_role = ? AND from_entity_id = ?
    ORDER BY datetime(created_at) DESC, id DESC
  `).all(normalizedRole, id);
  const rows = db.prepare(`
    SELECT ri.*, r.reconciliation_code, r.reconciled_through, r.is_complete, r.created_at AS reconciled_at
    FROM cash_settlement_reconciliation_items ri
    JOIN cash_settlement_reconciliations r ON r.id = ri.reconciliation_id
    WHERE r.from_role = ? AND r.from_entity_id = ?
    ORDER BY r.id DESC, ri.id DESC
  `).all(normalizedRole, id);
  const byEntry = new Map();
  for (const row of rows) {
    const entryId = Number(row.bookkeeping_entry_id || 0);
    if (entryId && !byEntry.has(entryId)) byEntry.set(entryId, row);
  }
  return {
    batches,
    byEntry,
    totalAmount: batches.reduce((sum, row) => sum + Number(row.total_amount || 0), 0),
    isComplete: batches.some((row) => Number(row.is_complete || 0) === 1),
    reconciledThrough: batches.reduce((latest, row) => String(row.reconciled_through || '') > latest ? String(row.reconciled_through) : latest, '')
  };
}

function allocationMap(role, entityId, statuses) {
  if (!Array.isArray(statuses) || !statuses.length) return new Map();
  const normalizedRole = normalizeRole(role);
  const placeholders = statuses.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT ri.bookkeeping_entry_id, SUM(ri.amount) AS amount
    FROM cash_settlement_request_items ri
    JOIN cash_settlement_requests r ON r.id = ri.request_id
    WHERE r.from_role = ? AND r.from_entity_id = ?
      AND r.status IN (${placeholders}) AND ri.bookkeeping_entry_id IS NOT NULL
    GROUP BY ri.bookkeeping_entry_id
  `).all(normalizedRole, Number(entityId || 0), ...statuses);
  return new Map(rows.map((row) => [Number(row.bookkeeping_entry_id), Number(row.amount || 0)]));
}

function pendingTotal(role, entityId, excludeRequestId = null) {
  const normalizedRole = normalizeRole(role);
  const params = [normalizedRole, Number(entityId || 0)];
  let exclusion = '';
  if (Number(excludeRequestId || 0) > 0) {
    exclusion = ' AND id <> ?';
    params.push(Number(excludeRequestId));
  }
  const row = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total FROM cash_settlement_requests
    WHERE from_role = ? AND from_entity_id = ? AND status = 'pending' ${exclusion}
  `).get(...params);
  return Math.max(0, Number(row?.total || 0));
}

function rawLegacySettlementTotal(role, entityId) {
  const normalizedRole = normalizeRole(role);
  const row = db.prepare(`
    SELECT COALESCE(SUM(s.amount), 0) AS total
    FROM cash_settlements s
    WHERE LOWER(COALESCE(s.from_role, '')) = ? AND COALESCE(s.from_entity_id, 0) = ?
      AND NOT EXISTS (
        SELECT 1 FROM cash_settlement_requests r
        WHERE r.settlement_id = s.id
      )
  `).get(normalizedRole, Number(entityId || 0));
  return Math.max(0, Number(row?.total || 0));
}

function legacySettlementTotal(role, entityId, reconciliation = null) {
  const context = reconciliation || reconciliationContext(role, entityId);
  return Math.max(0, rawLegacySettlementTotal(role, entityId) - Number(context.totalAmount || 0));
}

function buildStaffCashState(role, entityId, options = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  getStaff(normalizedRole, id);
  if (options.sync !== false) syncCashSources();

  const heldAmount = getStaffBalance(normalizedRole, id);
  const reservedAmount = pendingTotal(normalizedRole, id, options.excludeRequestId);
  const availableAmount = Math.max(0, heldAmount - reservedAmount);
  const approved = allocationMap(normalizedRole, id, ['approved']);
  const pending = allocationMap(normalizedRole, id, ['pending']);
  const reconciliation = reconciliationContext(normalizedRole, id);
  let legacyRemaining = legacySettlementTotal(normalizedRole, id, reconciliation);
  // An old amount-only handover cannot cover payments received after that handover.
  const legacyCutoff = String(db.prepare(`SELECT MAX(date(s.settlement_date)) AS cutoff
    FROM cash_settlements s WHERE s.from_role = ? AND s.from_entity_id = ?
    AND NOT EXISTS (SELECT 1 FROM cash_settlement_requests r WHERE r.settlement_id = s.id)
  `).get(normalizedRole, id)?.cutoff || '');
  const requestCutoff = normalizedRole === 'cashier' ? String(db.prepare(`SELECT MAX(date(s.settlement_date)) AS cutoff
    FROM cash_settlement_requests r JOIN cash_settlements s ON s.id = r.settlement_id
    WHERE r.from_role = ? AND r.from_entity_id = ? AND r.status = 'approved' AND r.unallocated_amount > 0
  `).get(normalizedRole, id)?.cutoff || '') : '';
  // An amount-only cashier handover does not prove which older customers were included.
  // Keep that balance separate until an admin supplies the actual receipt details.
  const unmappedCutoff = normalizedRole === 'cashier' ? [legacyRemaining > 0 ? legacyCutoff : '', requestCutoff].sort().pop() || '' : '';
  const trackingStartDate = getTrackingConfig().trackingStartDate;
  const eligibleRows = paymentRows(normalizedRole, id).filter((row) => (
    (reconciliation.isComplete || paymentDate(row) >= trackingStartDate)
    && (!unmappedCutoff || paymentDate(row).slice(0, 10) > unmappedCutoff)
  ));

  const prepared = eligibleRows.map((row) => {
    const entryId = Number(row.bookkeeping_entry_id || 0);
    const amount = Math.max(0, Number(row.amount || 0));
    const approvedAmount = Math.min(amount, Math.max(0, Number(approved.get(entryId) || 0)));
    let remaining = Math.max(0, amount - approvedAmount);
    const historicalAmount = Math.min(remaining, Math.max(0, Number(reconciliation.byEntry.get(entryId)?.amount || 0)));
    remaining -= historicalAmount;
    const legacyAmount = paymentDate(row).slice(0, 10) <= legacyCutoff ? Math.min(remaining, legacyRemaining) : 0;
    remaining -= legacyAmount;
    legacyRemaining -= legacyAmount;
    const pendingAmount = Math.min(remaining, Math.max(0, Number(pending.get(entryId) || 0)));
    remaining -= pendingAmount;
    return {
      ...row,
      bookkeeping_entry_id: entryId,
      amount,
      available_amount: remaining,
      reserved_amount: pendingAmount,
      allocated_amount: approvedAmount + historicalAmount + legacyAmount,
      reconciled_amount: historicalAmount
    };
  });

  const rawCandidateTotal = prepared.reduce((sum, row) => sum + Number(row.available_amount || 0), 0);
  let balanceReduction = Math.max(0, rawCandidateTotal - availableAmount);
  for (const row of prepared) {
    if (balanceReduction <= 0 || row.available_amount <= 0) continue;
    const applied = Math.min(row.available_amount, balanceReduction);
    row.available_amount -= applied;
    row.allocated_amount += applied;
    balanceReduction -= applied;
  }

  const collections = prepared
    .filter((row) => Number(row.available_amount || 0) > 0 && !(unmappedCutoff && rawCandidateTotal > availableAmount))
    .sort((a, b) => String(b.paid_at || b.created_at || '').localeCompare(String(a.paid_at || a.created_at || '')) || Number(b.bookkeeping_entry_id) - Number(a.bookkeeping_entry_id));
  const selectableAmount = collections.reduce((sum, row) => sum + Number(row.available_amount || 0), 0);
  const openingAmount = Math.max(0, availableAmount - selectableAmount);
  return { role: normalizedRole, entityId: id, heldAmount, reservedAmount, availableAmount, selectableAmount, openingAmount, collections, unmappedCutoff };
}

function requestDetailsMap(role, entityId) {
  const rows = db.prepare(`
    SELECT ri.bookkeeping_entry_id, ri.amount AS allocated_amount,
           r.id AS request_id, r.request_code, r.status AS request_status,
           r.method AS settlement_method, r.requested_at, r.decided_at, r.settlement_id,
           s.to_role AS settlement_to_role, s.to_label AS settlement_to_label,
           s.settlement_date
    FROM cash_settlement_request_items ri
    JOIN cash_settlement_requests r ON r.id = ri.request_id
    LEFT JOIN cash_settlements s ON s.id = r.settlement_id
    WHERE r.from_role = ? AND r.from_entity_id = ? AND r.status IN ('pending', 'approved')
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC
  `).all(normalizeRole(role), Number(entityId || 0));
  const byEntry = new Map();
  for (const row of rows) {
    const entryId = Number(row.bookkeeping_entry_id || 0);
    if (entryId && !byEntry.has(entryId)) byEntry.set(entryId, row);
  }
  return byEntry;
}

function resolvePaymentStatus(row, context) {
  const entryId = Number(row.bookkeeping_entry_id || 0);
  const request = context.requests.get(entryId);
  if (request?.request_status === 'pending') return { status: 'pending', request };
  if (context.selectableEntryIds.has(entryId)) return { status: 'unsettled', request };
  if (request?.request_status === 'approved') {
    return { status: String(request.settlement_to_role || '').toLowerCase() === 'bank' ? 'bank' : 'admin', request };
  }
  const historical = context.reconciliation.byEntry.get(entryId);
  if (historical) return { status: 'reconciled', historical };
  if (context.selectableEntryIds.has(entryId)) return { status: 'unsettled' };
  return { status: 'legacy_unmapped' };
}

function statusMatches(actual, requested) {
  if (!requested || requested === 'all') return true;
  if (requested === 'settled') return ['admin', 'bank', 'reconciled'].includes(actual);
  if (requested === 'legacy') return ['reconciled', 'legacy_unmapped'].includes(actual);
  return actual === requested;
}

function getStaffPaymentHistory(role, entityId, options = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  getStaff(normalizedRole, id);
  if (options.sync !== false) syncCashSources();
  const search = String(options.search || '').trim();
  const statusFilter = String(options.status || 'all').trim().toLowerCase();
  const month = Math.max(0, Math.min(12, Number(options.month || 0)));
  const year = Math.max(0, Number(options.year || 0));
  const pageSize = Math.max(1, Math.min(Number(options.limit || 25), 100));
  const page = Math.max(1, Number(options.page || 1));
  const state = buildStaffCashState(normalizedRole, id, { sync: false });
  const context = {
    selectableEntryIds: new Set(state.collections.map((row) => Number(row.bookkeeping_entry_id || 0))),
    requests: requestDetailsMap(normalizedRole, id),
    reconciliation: reconciliationContext(normalizedRole, id)
  };
  const availableByEntry = new Map(state.collections.map(row => [row.bookkeeping_entry_id, Number(row.available_amount || 0)]));
  const approvedByEntry = allocationMap(normalizedRole, id, ['approved']);
  const pendingByEntry = allocationMap(normalizedRole, id, ['pending']);
  const needle = search.toLocaleLowerCase('id-ID');
  const periodRows = paymentRows(normalizedRole, id).map((row) => {
    const resolved = resolvePaymentStatus(row, context);
    const historical = resolved.historical || null;
    const request = resolved.request || null;
    return {
      ...row,
      bookkeeping_entry_id: Number(row.bookkeeping_entry_id || 0),
      invoice_id: Number(row.invoice_id || 0) || null,
      customer_id: Number(row.customer_id || 0) || null,
      amount: Number(row.amount || 0),
      available_amount: Number(availableByEntry.get(Number(row.bookkeeping_entry_id)) || 0),
      pending_amount: Number(pendingByEntry.get(Number(row.bookkeeping_entry_id)) || 0),
      settled_amount: Math.min(Number(row.amount || 0), Number(approvedByEntry.get(Number(row.bookkeeping_entry_id)) || 0) + Number(context.reconciliation.byEntry.get(Number(row.bookkeeping_entry_id))?.amount || 0)),
      settlement_status: resolved.status,
      request_id: Number(request?.request_id || 0) || null,
      request_code: request?.request_code || '',
      settlement_method: request?.settlement_method || '',
      settlement_date: request?.settlement_date || '',
      settlement_to_label: request?.settlement_to_label || '',
      reconciliation_code: historical?.reconciliation_code || '',
      reconciled_at: historical?.reconciled_at || ''
    };
  }).filter((row) => {
    const date = paymentDate(row);
    if (year && Number(date.slice(0, 4)) !== year) return false;
    if (month && Number(date.slice(5, 7)) !== month) return false;
    if (!needle) return true;
    return [row.customer_name, row.invoice_id, row.description, row.paid_by_name]
      .some((value) => String(value || '').toLocaleLowerCase('id-ID').includes(needle));
  }).sort((a, b) => String(paymentDate(b)).localeCompare(String(paymentDate(a))) || Number(b.bookkeeping_entry_id) - Number(a.bookkeeping_entry_id));

  const emptyStat = () => ({ count: 0, amount: 0 });
  const summary = { received: emptyStat(), unsettled: emptyStat(), pending: emptyStat(), settled: emptyStat(), unmapped: emptyStat() };
  for (const row of periodRows) {
    summary.received.count += 1;
    summary.received.amount += row.amount;
    const key = row.settlement_status === 'unsettled' ? 'unsettled'
      : row.settlement_status === 'pending' ? 'pending'
        : ['admin', 'bank', 'reconciled'].includes(row.settlement_status) ? 'settled' : 'unmapped';
    if (row.available_amount > 0 || row.pending_amount > 0 || row.settled_amount > 0) {
      for (const [bucket, amount] of [['unsettled', row.available_amount], ['pending', row.pending_amount], ['settled', row.settled_amount]]) {
        if (amount > 0) { summary[bucket].count += 1; summary[bucket].amount += amount; }
      }
    } else {
      summary[key].count += 1;
      summary[key].amount += row.amount;
    }
  }
  const filtered = periodRows.filter((row) => {
    // One receipt may be partly deposited and partly still held. Include it in
    // every applicable amount filter instead of hiding the remaining custody.
    if (statusFilter === 'unsettled') return row.available_amount > 0;
    if (statusFilter === 'pending') return row.pending_amount > 0;
    if (statusFilter === 'settled') return row.settled_amount > 0;
    return statusMatches(row.settlement_status, statusFilter);
  });
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    payments: filtered.slice(start, start + pageSize),
    summary,
    pagination: { page: safePage, pageSize, totalItems: filtered.length, totalPages },
    filters: { month, year, status: statusFilter, search }
  };
}

function listStaffPayments(role, entityId, options = {}) {
  return getStaffPaymentHistory(role, entityId, {
    ...options,
    page: options.page || 1,
    limit: options.limit || 300
  }).payments;
}

function getStaffOverview(role, entityId, options = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  const staff = getStaff(normalizedRole, id);
  const state = buildStaffCashState(normalizedRole, id, options);
  const requests = listRequests({ role: normalizedRole, entityId: id, limit: 500 });
  const approved = requests.filter((row) => row.status === 'approved');
  return {
    staff: { ...staff, role: normalizedRole, roleLabel: roleLabel(normalizedRole) },
    state,
    pendingCount: requests.filter((row) => row.status === 'pending').length,
    pendingAmount: requests.filter((row) => row.status === 'pending').reduce((sum, row) => sum + Number(row.amount || 0), 0),
    settledAmount: approved.reduce((sum, row) => sum + Number(row.amount || 0), 0),
    lastSettlementAt: approved[0]?.decidedAt || '',
    requests
  };
}

function buildTechnicianCashState(technicianId, options = {}) {
  return buildStaffCashState('technician', technicianId, options);
}

function serializeRequest(row) {
  if (!row) return null;
  const fromRole = String(row.from_role || 'technician').toLowerCase();
  return {
    id: Number(row.id || 0), requestCode: row.request_code || '', fromRole,
    fromEntityId: Number(row.from_entity_id || 0), fromLabel: row.from_label || roleLabel(fromRole),
    technicianId: fromRole === 'technician' ? Number(row.from_entity_id || 0) : null,
    technicianLabel: row.from_label || roleLabel(fromRole), method: row.method || 'cash',
    amount: Number(row.amount || 0), allocatedAmount: Number(row.allocated_amount || 0),
    unallocatedAmount: Number(row.unallocated_amount || 0), proofUrl: row.proof_url || '',
    proofOriginalName: row.proof_original_name || '', notes: row.notes || '', status: row.status || 'pending',
    settlementId: Number(row.settlement_id || 0) || null, requestedAt: row.requested_at || '',
    decidedAt: row.decided_at || '', decidedByName: row.decided_by_name || '',
    decisionNotes: row.decision_notes || '', items: [],
    reversalSettlementId: Number(row.reversal_settlement_id || 0) || null,
    reversedAt: row.reversed_at || '', reversedByName: row.reversed_by_name || '',
    reversalReason: row.reversal_reason || ''
  };
}

function listRequests({ role = '', entityId = null, technicianId = null, cashierId = null, status = '', limit = 100 } = {}) {
  const params = [];
  const where = [];
  const requestedRole = String(role || '').trim().toLowerCase()
    || (Number(cashierId || 0) > 0 ? 'cashier' : Number(technicianId || 0) > 0 ? 'technician' : '');
  if (requestedRole) {
    where.push('r.from_role = ?');
    params.push(normalizeRole(requestedRole));
  } else {
    where.push("r.from_role IN ('technician', 'cashier', 'collector')");
  }
  const requestedEntityId = Number(entityId || cashierId || technicianId || 0);
  if (requestedEntityId > 0) {
    where.push('r.from_entity_id = ?');
    params.push(requestedEntityId);
  }
  if (String(status || '').trim()) {
    where.push('r.status = ?');
    params.push(String(status).trim().toLowerCase());
  }
  const maxLimit = Math.max(1, Math.min(Number(limit || 100), 500));
  const rows = db.prepare(`
    SELECT r.* FROM cash_settlement_requests r
    WHERE ${where.join(' AND ')}
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, datetime(r.requested_at) DESC, r.id DESC
    LIMIT ${maxLimit}
  `).all(...params).map(serializeRequest);
  if (!rows.length) return rows;

  const requestIds = rows.map((row) => row.id);
  const placeholders = requestIds.map(() => '?').join(',');
  const items = db.prepare(`SELECT * FROM cash_settlement_request_items WHERE request_id IN (${placeholders}) ORDER BY request_id DESC, id ASC`).all(...requestIds);
  const byRequest = new Map(rows.map((row) => [row.id, row]));
  for (const item of items) {
    const request = byRequest.get(Number(item.request_id || 0));
    if (!request) continue;
    request.items.push({
      id: Number(item.id || 0), bookkeepingEntryId: Number(item.bookkeeping_entry_id || 0) || null,
      invoiceId: Number(item.invoice_id || 0) || null, customerId: Number(item.customer_id || 0) || null,
      customerName: item.customer_name_snapshot || 'Transaksi', periodMonth: Number(item.period_month || 0) || null,
      periodYear: Number(item.period_year || 0) || null, amount: Number(item.amount || 0)
    });
  }
  return rows;
}

function countPendingRequests() {
  const row = db.prepare(`
    SELECT COUNT(*) AS total
    FROM cash_settlement_requests
    WHERE from_role IN ('technician', 'cashier', 'collector') AND status = 'pending'
  `).get();
  return Number(row?.total || 0);
}

function listDepositHistory(role, entityId, options = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  getStaff(normalizedRole, id);
  const month = Math.max(0, Math.min(12, Number(options.month || 0)));
  const year = Math.max(0, Number(options.year || 0));
  const status = String(options.status || 'all').trim().toLowerCase();
  const pageSize = Math.max(1, Math.min(Number(options.limit || 25), 100));
  const page = Math.max(1, Number(options.page || 1));
  const requests = db.prepare(`
    SELECT r.*
    FROM cash_settlement_requests r
    WHERE r.from_role = ? AND r.from_entity_id = ?
    ORDER BY datetime(r.requested_at) DESC, r.id DESC
  `).all(normalizedRole, id).map(serializeRequest);
  if (requests.length) {
    const requestIds = requests.map((row) => row.id);
    const placeholders = requestIds.map(() => '?').join(',');
    const items = db.prepare(`
      SELECT * FROM cash_settlement_request_items
      WHERE request_id IN (${placeholders})
      ORDER BY request_id DESC, id ASC
    `).all(...requestIds);
    const byRequest = new Map(requests.map((row) => [row.id, row]));
    for (const item of items) {
      const request = byRequest.get(Number(item.request_id || 0));
      if (!request) continue;
      request.items.push({
        id: Number(item.id || 0), bookkeepingEntryId: Number(item.bookkeeping_entry_id || 0) || null,
        invoiceId: Number(item.invoice_id || 0) || null, customerId: Number(item.customer_id || 0) || null,
        customerName: item.customer_name_snapshot || 'Transaksi', periodMonth: Number(item.period_month || 0) || null,
        periodYear: Number(item.period_year || 0) || null, amount: Number(item.amount || 0)
      });
    }
  }
  const settlementIds = requests.map((row) => row.settlementId).filter(Boolean);
  const settlementMap = new Map();
  if (settlementIds.length) {
    const placeholders = settlementIds.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM cash_settlements WHERE id IN (${placeholders})`).all(...settlementIds)) {
      settlementMap.set(Number(row.id), row);
    }
  }
  const requestEvents = requests.map((request) => {
    const settlement = settlementMap.get(Number(request.settlementId || 0));
    return {
      kind: 'request',
      id: request.id,
      code: request.requestCode,
      status: request.status,
      method: request.method,
      amount: request.amount,
      eventDate: settlement?.settlement_date || request.decidedAt || request.requestedAt,
      requestedAt: request.requestedAt,
      decidedAt: request.decidedAt,
      decidedByName: request.decidedByName,
      decisionNotes: request.decisionNotes,
      proofUrl: request.proofUrl,
      notes: request.notes,
      items: request.items,
      unallocatedAmount: request.unallocatedAmount,
      reversalReason: request.reversalReason
    };
  });
  const legacyEvents = db.prepare(`
    SELECT s.*
    FROM cash_settlements s
    WHERE LOWER(COALESCE(s.from_role, '')) = ? AND COALESCE(s.from_entity_id, 0) = ?
      AND COALESCE(s.reporting_scope, 'operational') = 'operational'
      AND NOT EXISTS (
        SELECT 1 FROM cash_settlement_requests r
        WHERE r.settlement_id = s.id OR r.reversal_settlement_id = s.id
      )
    ORDER BY date(s.settlement_date) DESC, s.id DESC
  `).all(normalizedRole, id).map((row) => ({
    kind: 'legacy', id: Number(row.id), code: `SET-${row.id}`, status: 'legacy',
    method: String(row.to_role || '').toLowerCase() === 'bank' ? 'transfer' : 'cash',
    amount: Number(row.amount || 0), eventDate: row.settlement_date || row.created_at,
    requestedAt: row.created_at || '', decidedAt: row.created_at || '',
    decidedByName: row.created_by_name || '', decisionNotes: row.notes || '',
    proofUrl: '', notes: row.notes || '', items: [], unallocatedAmount: Number(row.amount || 0), reversalReason: ''
  }));
  const periodEvents = [...requestEvents, ...legacyEvents].filter((row) => {
    const date = String(row.eventDate || '').slice(0, 10);
    if (year && Number(date.slice(0, 4)) !== year) return false;
    if (month && Number(date.slice(5, 7)) !== month) return false;
    return true;
  });
  const summary = {
    settledAmount: periodEvents.filter((row) => ['approved', 'legacy'].includes(row.status)).reduce((sum, row) => sum + Number(row.amount || 0), 0),
    settledCount: periodEvents.filter((row) => ['approved', 'legacy'].includes(row.status)).length,
    pendingAmount: periodEvents.filter((row) => row.status === 'pending').reduce((sum, row) => sum + Number(row.amount || 0), 0),
    pendingCount: periodEvents.filter((row) => row.status === 'pending').length
  };
  const filteredEvents = periodEvents.filter((row) => {
    if (status === 'all') return true;
    if (status === 'settled') return ['approved', 'legacy'].includes(row.status);
    return row.status === status;
  }).sort((a, b) => String(b.eventDate || '').localeCompare(String(a.eventDate || '')) || Number(b.id) - Number(a.id));
  const totalPages = Math.max(1, Math.ceil(filteredEvents.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    deposits: filteredEvents.slice(start, start + pageSize), summary,
    pagination: { page: safePage, pageSize, totalItems: filteredEvents.length, totalPages },
    filters: { month, year, status }
  };
}

function createHistoricalReconciliation(role, entityId, data = {}, actor = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  const staff = getStaff(normalizedRole, id);
  const entryIds = [...new Set((Array.isArray(data.entryIds) ? data.entryIds : [data.entryIds])
    .map((value) => Number(value || 0)).filter((value) => value > 0))];
  if (!entryIds.length) throw new Error('Pilih rincian pembayaran yang sudah termasuk setoran lama.');
  syncCashSources();
  const run = db.transaction(() => {
    const placeholders = entryIds.map(() => '?').join(',');
    const rows = paymentRows(normalizedRole, id).filter((row) => entryIds.includes(Number(row.bookkeeping_entry_id || 0)));
    if (rows.length !== entryIds.length) throw new Error('Sebagian pembayaran tidak ditemukan atau bukan milik petugas ini.');
    const duplicate = db.prepare(`
      SELECT ri.bookkeeping_entry_id
      FROM cash_settlement_reconciliation_items ri
      WHERE ri.bookkeeping_entry_id IN (${placeholders}) LIMIT 1
    `).get(...entryIds);
    if (duplicate) throw new Error('Sebagian pembayaran sudah masuk rekonsiliasi historis.');
    const activeRequest = db.prepare(`
      SELECT ri.bookkeeping_entry_id, r.request_code
      FROM cash_settlement_request_items ri
      JOIN cash_settlement_requests r ON r.id = ri.request_id
      WHERE ri.bookkeeping_entry_id IN (${placeholders}) AND r.status IN ('pending', 'approved')
      LIMIT 1
    `).get(...entryIds);
    if (activeRequest) throw new Error(`Pembayaran sudah terkait pengajuan ${activeRequest.request_code}.`);
    const totalAmount = rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    const expectedTotal = Number(data.expectedTotal || 0);
    if (expectedTotal > 0 && totalAmount !== expectedTotal) throw new Error(`Total rincian Rp ${totalAmount.toLocaleString('id-ID')} tidak sesuai total rekonsiliasi.`);
    const availableLegacy = legacySettlementTotal(normalizedRole, id);
    if (totalAmount > availableLegacy) throw new Error('Total rekonsiliasi melebihi setoran lama yang belum memiliki rincian.');
    const through = String(data.reconciledThrough || rows.reduce((latest, row) => {
      const value = String(row.paid_at || row.entry_date || row.created_at || '');
      return value > latest ? value : latest;
    }, '')).slice(0, 19) || null;
    const label = String(staff.name || staff.username || roleLabel(normalizedRole)).trim();
    let code = `REK-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    while (db.prepare('SELECT 1 FROM cash_settlement_reconciliations WHERE reconciliation_code = ?').get(code)) {
      code = `REK-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    }
    const inserted = db.prepare(`
      INSERT INTO cash_settlement_reconciliations (
        reconciliation_code, from_role, from_entity_id, from_label, total_amount,
        reconciled_through, is_complete, notes, created_by_role, created_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      code, normalizedRole, id, `${roleLabel(normalizedRole)} ${label}`, totalAmount, through,
      data.isComplete === true || String(data.isComplete || '') === '1' ? 1 : 0,
      String(data.notes || '').trim().slice(0, 1000), String(actor.role || 'admin'), String(actor.name || 'Admin')
    );
    const reconciliationId = Number(inserted.lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO cash_settlement_reconciliation_items (
        reconciliation_id, bookkeeping_entry_id, invoice_id, customer_id,
        customer_name_snapshot, period_month, period_year, amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      insertItem.run(
        reconciliationId, Number(row.bookkeeping_entry_id), Number(row.invoice_id || 0) || null,
        Number(row.customer_id || 0) || null, String(row.customer_name || row.description || 'Transaksi').slice(0, 200),
        Number(row.period_month || 0) || null, Number(row.period_year || 0) || null, Number(row.amount || 0)
      );
    }
    return { reconciliationId, code, totalAmount, itemCount: rows.length, through };
  });
  const result = run();
  auditTrail.logAuditTrail({
    action: `REKONSILIASI_SETORAN_${roleAuditSuffix(normalizedRole)}`,
    entity_type: 'cash_settlement_reconciliation', entity_id: String(result.reconciliationId),
    actor_type: String(actor.role || 'admin'), actor_id: String(actor.id || ''), actor_name: actor.name || 'Admin',
    details: { reconciliation_code: result.code, from_role: normalizedRole, from_entity_id: id, amount: result.totalAmount, item_count: result.itemCount },
    ip_address: actor.ip || null, user_agent: actor.userAgent || null
  });
  return result;
}

function getSettlementMapping(role, entityId, settlementId) {
  const normalizedRole = normalizeRole(role);
  getStaff(normalizedRole, entityId);
  const settlement = db.prepare(`SELECT * FROM cash_settlements WHERE id = ? AND from_role = ?
    AND from_entity_id = ? AND COALESCE(reporting_scope, 'operational') = 'operational'`).get(Number(settlementId), normalizedRole, Number(entityId));
  if (!settlement) throw new Error('Setoran petugas tidak ditemukan.');
  const request = db.prepare('SELECT * FROM cash_settlement_requests WHERE settlement_id = ? OR reversal_settlement_id = ?').get(settlement.id, settlement.id);
  if (request && (request.status !== 'approved' || Number(request.settlement_id) !== Number(settlement.id))) throw new Error('Setoran sudah dibalik atau tidak dapat dilengkapi.');
  const unallocatedAmount = request ? Number(request.unallocated_amount || 0) : Number(settlement.amount);
  const allocated = allocationMap(normalizedRole, entityId, ACTIVE_REQUEST_STATUSES);
  const historical = reconciliationContext(normalizedRole, entityId);
  const ownItems = new Set(request ? db.prepare('SELECT bookkeeping_entry_id FROM cash_settlement_request_items WHERE request_id = ?').all(request.id).map(r => Number(r.bookkeeping_entry_id)) : []);
  const candidates = paymentRows(normalizedRole, entityId).map(row => ({ ...row,
    available_amount: Math.max(0, Number(row.amount) - Number(allocated.get(Number(row.bookkeeping_entry_id)) || 0) - Number(historical.byEntry.get(Number(row.bookkeeping_entry_id))?.amount || 0))
  })).filter(row => row.available_amount > 0 && !ownItems.has(Number(row.bookkeeping_entry_id)) && paymentDate(row).slice(0, 10) <= String(settlement.settlement_date).slice(0, 10));
  return { settlement, request, unallocatedAmount, candidates };
}

// Attach receipt details to an existing handover without moving money.
function completeSettlementMapping(role, entityId, settlementId, data = {}, actor = {}) {
  if (String(actor.role) !== 'admin') throw new Error('Hanya admin yang dapat mencocokkan setoran lama.');
  const notes = String(data.notes || '').trim().slice(0, 1000);
  if (!notes) throw new Error('Isi dasar pencocokan, misalnya bukti atau konfirmasi kasir.');
  const entryIds = [...new Set((Array.isArray(data.entryIds) ? data.entryIds : [data.entryIds]).map(Number))];
  if (!entryIds.length || entryIds.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Pilih pembayaran pelanggan yang termasuk setoran ini.');
  return db.transaction(() => {
    const mapping = getSettlementMapping(role, entityId, settlementId);
    const selected = mapping.candidates.filter(row => entryIds.includes(Number(row.bookkeeping_entry_id)));
    if (selected.length !== entryIds.length) throw new Error('Pembayaran berubah, sudah dipakai, atau bukan milik kasir ini. Muat ulang daftar.');
    const total = selected.reduce((sum, row) => sum + row.available_amount, 0);
    if (total !== Number(data.expectedTotal)) throw new Error('Nominal rincian berubah. Muat ulang dan pilih kembali.');
    if (total > mapping.unallocatedAmount) throw new Error('Total pilihan melebihi nominal setoran yang belum dirinci.');
    if (!mapping.request && Number(mapping.settlement.amount) > legacySettlementTotal(role, entityId)) throw new Error('Setoran lama sudah terkait rekonsiliasi historis. Periksa dengan admin terlebih dahulu.');
    let requestId = mapping.request?.id;
    if (!requestId) {
      const s = mapping.settlement;
      requestId = Number(db.prepare(`INSERT INTO cash_settlement_requests
        (request_code, from_role, from_entity_id, from_label, method, amount, allocated_amount, unallocated_amount,
         status, settlement_id, requested_at, decided_at, decided_by_role, decided_by_id, decided_by_name, decision_notes)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'approved', ?, ?, ?, 'admin', ?, ?, ?)`)
        .run(`RINCI-SET-${s.id}`, s.from_role, s.from_entity_id, s.from_label, s.to_role === 'bank' ? 'transfer' : 'cash',
          s.amount, s.amount, s.id, s.created_at, s.created_at, Number(actor.id || 0) || null, actor.name || 'Admin', 'Melengkapi rincian setoran lama; tanpa perpindahan uang.').lastInsertRowid);
    }
    const insert = db.prepare(`INSERT INTO cash_settlement_request_items
      (request_id, bookkeeping_entry_id, invoice_id, customer_id, customer_name_snapshot, period_month, period_year, amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of selected) insert.run(requestId, row.bookkeeping_entry_id, row.invoice_id || null, row.customer_id || null,
      String(row.customer_name || row.description || 'Transaksi').slice(0, 200), row.period_month || null, row.period_year || null, row.available_amount);
    db.prepare(`UPDATE cash_settlement_requests SET allocated_amount = allocated_amount + ?, unallocated_amount = unallocated_amount - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(total, total, requestId);
    auditTrail.logAuditTrail({ action: 'LENGKAPI_RINCIAN_SETORAN', entity_type: 'cash_settlement_request', entity_id: String(requestId),
      actor_type: 'admin', actor_id: String(actor.id || ''), actor_name: actor.name || 'Admin',
      details: { settlement_id: Number(settlementId), amount: total, entry_ids: entryIds, notes, money_moved: false },
      ip_address: actor.ip || null, user_agent: actor.userAgent || null });
    return { requestId, amount: total, remaining: mapping.unallocatedAmount - total };
  })();
}

function notifyAsync(kind, row) {
  setImmediate(() => {
    try {
      const notifications = require('./settlementNotificationService');
      const task = kind === 'requested' ? notifications.notifySettlementRequested(row) : notifications.notifySettlementDecision(row);
      Promise.resolve(task).catch(() => {});
    } catch (_error) {}
  });
}

function createStaffRequest(role, entityId, data = {}, options = {}) {
  const normalizedRole = normalizeRole(role);
  const id = Number(entityId || 0);
  const method = String(data.method || '').trim().toLowerCase();
  const staff = getStaff(normalizedRole, id);
  if (!REQUEST_METHODS.includes(method)) throw new Error('Metode setoran tidak valid.');
  const requestedIds = [...new Set((Array.isArray(data.entryIds) ? data.entryIds : [data.entryIds])
    .map((value) => Number(value || 0)).filter((value) => value > 0))];
  const depositAll = data.depositAll === true || String(data.depositAll || '') === '1';
  const includeOpening = depositAll || data.includeOpening === true || String(data.includeOpening || '') === '1';
  syncCashSources();

  const run = db.transaction(() => {
    const state = buildStaffCashState(normalizedRole, id, { sync: false });
    let selected = depositAll ? state.collections : state.collections.filter((row) => requestedIds.includes(Number(row.bookkeeping_entry_id)));
    let openingAmount = includeOpening ? Number(state.openingAmount || 0) : 0;
    if (options.amountLimit != null) {
      const limit = Number(options.amountLimit);
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Nominal setoran harus berupa rupiah bulat lebih dari 0.');
      if (limit > state.availableAmount) throw new Error('Nominal setoran melebihi saldo yang tersedia.');
      let remaining = limit;
      // Oldest receipts first; preserve the exact payment allocation even when
      // an admin receives only part of one receipt in a cash handover.
      selected = [...selected].sort((a, b) => String(a.entry_date).localeCompare(String(b.entry_date)) || a.bookkeeping_entry_id - b.bookkeeping_entry_id)
        .map((row) => { const amount = Math.min(remaining, Number(row.available_amount || 0)); remaining -= amount; return { ...row, available_amount: amount }; })
        .filter((row) => row.available_amount > 0);
      openingAmount = Math.min(remaining, openingAmount);
      if (remaining > openingAmount) throw new Error('Rincian saldo setoran belum cocok. Muat ulang halaman.');
    }
    const selectedAmount = selected.reduce((sum, row) => sum + Number(row.available_amount || 0), 0);
    const amount = selectedAmount + openingAmount;
    if (amount <= 0) throw new Error('Pilih pembayaran yang akan disetor.');
    if (!depositAll && selected.length !== requestedIds.length) throw new Error('Pilih pembayaran yang masih tersedia. Sebagian pilihan sudah berubah.');
    if (data.expectedTotal != null && Number(data.expectedTotal) !== amount) throw new Error('Nominal pilihan berubah. Muat ulang halaman dan pilih kembali.');
    if (amount > state.availableAmount) throw new Error('Nominal setoran melebihi saldo yang tersedia. Muat ulang halaman.');

    const label = String(staff.name || staff.username || roleLabel(normalizedRole)).trim();
    let code = requestCode(normalizedRole);
    while (db.prepare('SELECT 1 FROM cash_settlement_requests WHERE request_code = ?').get(code)) code = requestCode(normalizedRole);
    const inserted = db.prepare(`
      INSERT INTO cash_settlement_requests (
        request_code, from_role, from_entity_id, from_label, method,
        amount, allocated_amount, unallocated_amount, proof_url, proof_original_name, notes, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      code, normalizedRole, id, `${roleLabel(normalizedRole)} ${label}`, method,
      amount, selectedAmount, openingAmount, String(data.proofUrl || '').trim(),
      String(data.proofOriginalName || '').trim().slice(0, 260), String(data.notes || '').trim().slice(0, 1000)
    );
    const requestId = Number(inserted.lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO cash_settlement_request_items (
        request_id, bookkeeping_entry_id, invoice_id, customer_id,
        customer_name_snapshot, period_month, period_year, amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of selected) {
      insertItem.run(
        requestId, row.bookkeeping_entry_id, Number(row.invoice_id || 0) || null,
        Number(row.customer_id || 0) || null, String(row.customer_name || row.description || 'Transaksi').slice(0, 200),
        Number(row.period_month || 0) || null, Number(row.period_year || 0) || null, Number(row.available_amount || 0)
      );
    }
    return db.prepare('SELECT * FROM cash_settlement_requests WHERE id = ?').get(requestId);
  });

  const row = run();
  auditTrail.logAuditTrail({
    action: `AJUKAN_SETORAN_${roleAuditSuffix(normalizedRole)}`, entity_type: 'cash_settlement_request',
    entity_id: String(row.id), actor_type: normalizedRole, actor_id: String(id), actor_name: row.from_label,
    details: { request_code: row.request_code, method: row.method, amount: row.amount },
    ip_address: data.ip || null, user_agent: data.userAgent || null
  });
  if (data.suppressNotification !== true) notifyAsync('requested', row);
  return serializeRequest(row);
}

function createDirectSettlement(role, entityId, data = {}, actor = {}) {
  return db.transaction(() => {
    const request = createStaffRequest(role, entityId, { ...data, suppressNotification: true });
    return approveRequest(request.id, actor);
  })();
}

function createDirectSettlementByAmount(role, entityId, data = {}, actor = {}) {
  return db.transaction(() => {
    const date = String(data.settlement_date || '').trim();
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
      throw new Error('Tanggal setoran tidak valid.');
    }
    const request = createStaffRequest(role, entityId, {
      method: data.method || (data.to_role === 'bank' ? 'transfer' : 'cash'),
      depositAll: true, notes: data.notes, suppressNotification: true
    }, { amountLimit: data.amount });
    return approveRequest(request.id, { ...actor, settlementDate: date });
  })();
}

function createRequest(technicianId, data = {}) {
  return createStaffRequest('technician', technicianId, data);
}

function cancelStaffRequest(requestId, role, entityId, actor = {}) {
  const id = Number(requestId || 0);
  const normalizedRole = normalizeRole(role);
  const staffId = Number(entityId || 0);
  const row = db.prepare(`SELECT * FROM cash_settlement_requests WHERE id = ? AND from_role = ? AND from_entity_id = ?`).get(id, normalizedRole, staffId);
  if (!row) throw new Error('Pengajuan setoran tidak ditemukan.');
  if (row.status !== 'pending') throw new Error('Hanya pengajuan yang menunggu konfirmasi yang dapat dibatalkan.');
  const updated = db.prepare(`
    UPDATE cash_settlement_requests
    SET status = 'cancelled', decided_at = CURRENT_TIMESTAMP,
        decided_by_role = ?, decided_by_id = ?, decided_by_name = ?,
        decision_notes = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).run(normalizedRole, staffId, String(actor.name || row.from_label || roleLabel(normalizedRole)), `Dibatalkan oleh ${roleLabel(normalizedRole).toLowerCase()}`, id);
  if (updated.changes !== 1) throw new Error('Pengajuan ini sudah diproses.');
  auditTrail.logAuditTrail({
    action: `BATALKAN_SETORAN_${roleAuditSuffix(normalizedRole)}`, entity_type: 'cash_settlement_request',
    entity_id: String(id), actor_type: normalizedRole, actor_id: String(staffId), actor_name: actor.name || row.from_label,
    details: { request_code: row.request_code, amount: row.amount }, ip_address: actor.ip || null, user_agent: actor.userAgent || null
  });
}

function cancelRequest(requestId, technicianId, actor = {}) {
  return cancelStaffRequest(requestId, 'technician', technicianId, actor);
}

function validatePendingRequest(row) {
  const normalizedRole = normalizeRole(row.from_role);
  const items = db.prepare(`
    SELECT ri.*, b.amount AS current_amount, b.status AS entry_status,
           b.source_type, b.holder_role, b.holder_entity_id, i.status AS invoice_status
    FROM cash_settlement_request_items ri
    LEFT JOIN bookkeeping_entries b ON b.id = ri.bookkeeping_entry_id
    LEFT JOIN invoices i ON i.id = ri.invoice_id
    WHERE ri.request_id = ?
  `).all(Number(row.id));
  for (const item of items) {
    const isInvoice = String(item.source_type || '').toLowerCase() === 'invoice' || Number(item.invoice_id || 0) > 0;
    const valid = item.bookkeeping_entry_id
      && String(item.entry_status || 'posted') === 'posted'
      && String(item.holder_role || '').toLowerCase() === normalizedRole
      && Number(item.holder_entity_id || 0) === Number(row.from_entity_id || 0)
      && (!isInvoice || String(item.invoice_status || '').toLowerCase() === 'paid')
      && Number(item.current_amount || 0) >= Number(item.amount || 0);
    if (!valid) throw new Error('Salah satu pembayaran sudah berubah atau dibatalkan. Tolak pengajuan dan minta petugas mengajukan ulang.');
  }
  const itemTotal = items.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  if (itemTotal !== Number(row.allocated_amount || 0)) throw new Error('Rincian nominal pengajuan tidak sesuai.');
  if (itemTotal + Number(row.unallocated_amount || 0) !== Number(row.amount || 0)) throw new Error('Total pengajuan tidak sesuai.');
  return items;
}

function approveRequest(requestId, actor = {}) {
  const id = Number(requestId || 0);
  syncCashSources();
  const run = db.transaction(() => {
    const row = db.prepare('SELECT * FROM cash_settlement_requests WHERE id = ?').get(id);
    if (!row) throw new Error('Pengajuan setoran tidak ditemukan.');
    if (row.status !== 'pending') throw new Error('Pengajuan ini sudah diproses.');
    const normalizedRole = normalizeRole(row.from_role);
    validatePendingRequest(row);
    const available = getStaffBalance(normalizedRole, row.from_entity_id);
    if (Number(row.amount || 0) > available) throw new Error('Saldo petugas sudah berubah dan tidak mencukupi untuk pengajuan ini.');
    const destinationRole = row.method === 'transfer' ? 'bank' : 'admin';
    const settlement = cashLedgerSvc.createSettlement({
      settlement_date: actor.settlementDate || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()), from_role: normalizedRole,
      from_entity_id: row.from_entity_id, to_role: destinationRole, amount: row.amount,
      notes: [row.request_code, row.notes].filter(Boolean).join(' - '),
      created_by_role: String(actor.role || 'admin'), created_by_name: String(actor.name || 'Admin')
    });
    const updated = db.prepare(`
      UPDATE cash_settlement_requests
      SET status = 'approved', settlement_id = ?, decided_at = CURRENT_TIMESTAMP,
          decided_by_role = ?, decided_by_id = ?, decided_by_name = ?,
          decision_notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).run(
      Number(settlement.lastInsertRowid), String(actor.role || 'admin'), Number(actor.id || 0) || null,
      String(actor.name || 'Admin'), String(actor.notes || '').trim().slice(0, 1000), id
    );
    if (updated.changes !== 1) throw new Error('Pengajuan sudah diproses oleh pengguna lain.');
    return {
      row: { ...row, status: 'approved', settlement_id: Number(settlement.lastInsertRowid), decision_notes: String(actor.notes || '').trim() },
      settlementId: Number(settlement.lastInsertRowid)
    };
  });
  const result = run();
  auditTrail.logAuditTrail({
    action: `SETUJUI_SETORAN_${roleAuditSuffix(result.row.from_role)}`,
    entity_type: 'cash_settlement_request', entity_id: String(id), actor_type: String(actor.role || 'admin'),
    actor_id: String(actor.id || ''), actor_name: actor.name || 'Admin',
    details: { request_code: result.row.request_code, amount: result.row.amount, method: result.row.method, settlement_id: result.settlementId },
    ip_address: actor.ip || null, user_agent: actor.userAgent || null
  });
  notifyAsync('decision', result.row);
  return result;
}

function rejectRequest(requestId, actor = {}) {
  const id = Number(requestId || 0);
  const notes = String(actor.notes || '').trim().slice(0, 1000);
  if (!notes) throw new Error('Alasan penolakan wajib diisi.');
  const row = db.prepare('SELECT * FROM cash_settlement_requests WHERE id = ?').get(id);
  if (!row) throw new Error('Pengajuan setoran tidak ditemukan.');
  normalizeRole(row.from_role);
  const updated = db.prepare(`
    UPDATE cash_settlement_requests
    SET status = 'rejected', decided_at = CURRENT_TIMESTAMP,
        decided_by_role = ?, decided_by_id = ?, decided_by_name = ?,
        decision_notes = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).run(String(actor.role || 'admin'), Number(actor.id || 0) || null, String(actor.name || 'Admin'), notes, id);
  if (updated.changes !== 1) throw new Error('Pengajuan ini sudah diproses.');
  auditTrail.logAuditTrail({
    action: `TOLAK_SETORAN_${roleAuditSuffix(row.from_role)}`,
    entity_type: 'cash_settlement_request', entity_id: String(id), actor_type: String(actor.role || 'admin'),
    actor_id: String(actor.id || ''), actor_name: actor.name || 'Admin',
    details: { request_code: row.request_code, amount: row.amount, reason: notes },
    ip_address: actor.ip || null, user_agent: actor.userAgent || null
  });
  notifyAsync('decision', { ...row, status: 'rejected', decision_notes: notes });
}

function reverseRequest(requestId, actor = {}) {
  const id = Number(requestId || 0);
  const reason = String(actor.notes || actor.reason || '').trim().slice(0, 1000);
  if (!reason) throw new Error('Alasan pembalikan setoran wajib diisi.');
  const run = db.transaction(() => {
    const row = db.prepare('SELECT * FROM cash_settlement_requests WHERE id = ?').get(id);
    if (!row) throw new Error('Setoran tidak ditemukan.');
    if (row.status !== 'approved' || !Number(row.settlement_id || 0)) throw new Error('Hanya setoran yang sudah disetujui yang dapat dibalik.');
    const original = db.prepare('SELECT * FROM cash_settlements WHERE id = ?').get(Number(row.settlement_id));
    if (!original) throw new Error('Jurnal setoran asal tidak ditemukan.');
    const inserted = db.prepare(`
      INSERT INTO cash_settlements (
        settlement_date, from_role, from_entity_id, from_label,
        to_role, to_entity_id, to_label, amount, notes, created_by_role, created_by_name
      ) VALUES (date('now', 'localtime'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      original.to_role, original.to_entity_id, original.to_label,
      original.from_role, original.from_entity_id, original.from_label,
      Number(original.amount || 0), `Pembalikan ${row.request_code}: ${reason}`,
      String(actor.role || 'admin'), String(actor.name || 'Admin')
    );
    const updated = db.prepare(`
      UPDATE cash_settlement_requests
      SET status = 'reversed', reversal_settlement_id = ?, reversed_at = CURRENT_TIMESTAMP,
          reversed_by_role = ?, reversed_by_id = ?, reversed_by_name = ?, reversal_reason = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'approved'
    `).run(
      Number(inserted.lastInsertRowid), String(actor.role || 'admin'), Number(actor.id || 0) || null,
      String(actor.name || 'Admin'), reason, id
    );
    if (updated.changes !== 1) throw new Error('Setoran sudah berubah. Muat ulang halaman.');
    return { row, reversalSettlementId: Number(inserted.lastInsertRowid) };
  });
  const result = run();
  auditTrail.logAuditTrail({
    action: `BALIKKAN_SETORAN_${String(result.row.from_role || '').toUpperCase()}`,
    entity_type: 'cash_settlement_request', entity_id: String(id), actor_type: String(actor.role || 'admin'),
    actor_id: String(actor.id || ''), actor_name: actor.name || 'Admin',
    details: { request_code: result.row.request_code, amount: result.row.amount, reason, reversal_settlement_id: result.reversalSettlementId },
    ip_address: actor.ip || null, user_agent: actor.userAgent || null
  });
  return result;
}

module.exports = {
  ACTIVE_REQUEST_STATUSES,
  REQUEST_METHODS,
  SUPPORTED_ROLES,
  getTrackingConfig,
  setTrackingStartDate,
  buildStaffCashState,
  buildTechnicianCashState,
  getStaffPaymentHistory,
  listStaffPayments,
  listDepositHistory,
  createHistoricalReconciliation,
  getSettlementMapping,
  completeSettlementMapping,
  getStaffOverview,
  listRequests,
  countPendingRequests,
  createStaffRequest,
  createDirectSettlement,
  createDirectSettlementByAmount,
  createRequest,
  cancelStaffRequest,
  cancelRequest,
  approveRequest,
  rejectRequest,
  reverseRequest
};
