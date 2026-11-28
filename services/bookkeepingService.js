const db = require('../config/database');
const paymentPolicy = require('./paymentChannelPolicy');
const financialAccountSvc = require('./financialAccountService');
const { normalizeHolderFromPaidByName, normalizeHolderFromContext } = require('./cashLedgerService');

const DEFAULT_EXPENSE_CATEGORIES = [
  'Listrik',
  'Bandwidth',
  'Gaji',
  'Biaya Pemasangan Pelanggan',
  'Pembelian Peralatan & Material',
  'Aktivasi ISP / OTC',
  'Perbaikan Alat',
  'Tukang Tagih',
  'PDAM',
  'Pulsa',
  'Marketing',
  'Teknisi',
  'Transport',
  'Maintenance',
  'Operasional',
  'Lainnya'
];

const DEFAULT_INCOME_CATEGORIES = [
  'Pembayaran Tagihan',
  'Tripay / QRIS',
  'Pendapatan Mitra',
  'Pemasangan Baru',
  'Penjualan Perangkat',
  'Deposit',
  'Pendapatan Lainnya'
];

const INVOICE_CHANNEL_SQL = paymentPolicy.invoiceChannelSql('i');
const BANK_TRANSFER_PAYMENT_SQL = `(${INVOICE_CHANNEL_SQL} = 'bank_transfer')`;
const ONLINE_PAYMENT_SQL = `(${INVOICE_CHANNEL_SQL} = 'payment_gateway')`;
const PARTNER_PAYMENT_SQL = `(${INVOICE_CHANNEL_SQL} = 'partner')`;
const CASH_PAYMENT_SQL = `(${INVOICE_CHANNEL_SQL} = 'cash')`;

function postedStatusSql(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(${prefix}status, 'posted') = 'posted'`;
}

function buildPeriodWhere(dateExpr, month = '', year = '', params = []) {
  const monthNum = parseInt(month, 10);
  const yearNum = parseInt(year, 10);
  let where = 'WHERE 1=1';
  if (Number.isFinite(yearNum) && yearNum > 2000) {
    where += ` AND CAST(strftime('%Y', ${dateExpr}) AS INTEGER) = ?`;
    params.push(yearNum);
  }
  if (Number.isFinite(monthNum) && monthNum >= 1 && monthNum <= 12) {
    where += ` AND CAST(strftime('%m', ${dateExpr}) AS INTEGER) = ?`;
    params.push(monthNum);
  }
  return where;
}

function normalizeDateInput(dateInput) {
  const raw = String(dateInput || '').trim();
  if (!raw) return new Date().toISOString().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return new Date().toISOString().slice(0, 10);
  return raw;
}

function normalizeType(type) {
  return String(type || '').trim().toLowerCase() === 'income' ? 'income' : 'expense';
}

function getCategories() {
  return {
    income: DEFAULT_INCOME_CATEGORIES.slice(),
    expense: DEFAULT_EXPENSE_CATEGORIES.slice()
  };
}

function resolveEntryCategory(type, category, customCategory = '') {
  const normalizedType = normalizeType(type);
  const fallback = normalizedType === 'income' ? 'Pendapatan Lainnya' : 'Lainnya';
  const custom = String(customCategory || '').trim();
  if (custom) return custom;
  const selected = String(category || '').trim();
  return selected || fallback;
}

function normalizePaymentMethod(value) {
  const raw = String(value || '').trim().toLowerCase();
  const allowed = new Set(['cash', 'transfer', 'qris', 'bank', 'ewallet', 'other']);
  return allowed.has(raw) ? raw : 'cash';
}

function getPaymentMethods() {
  return [
    { value: 'cash', label: 'Cash' },
    { value: 'transfer', label: 'Transfer' },
    { value: 'qris', label: 'QRIS' },
    { value: 'bank', label: 'Bank' },
    { value: 'ewallet', label: 'E-Wallet' },
    { value: 'other', label: 'Lainnya' }
  ];
}

function resolveManualEntryHolder({ financialAccountId = null, paymentMethod = 'cash', createdByRole = '', createdByName = '' } = {}) {
  const account = financialAccountSvc.getAccountById(financialAccountId, { activeOnly: true });
  if (account) return { role: 'account', entityId: Number(account.id), label: account.name, known: true };
  return { role: 'unassigned', entityId: null, label: 'Belum ditentukan', known: false };
}

function resolveManualPayment(data, recordedBy = '') {
  const account = financialAccountSvc.getAccountById(data.financial_account_id, { activeOnly: true });
  const accountChannel = account ? financialAccountSvc.channelForAccount(account) : '';
  const requestedChannel = String(accountChannel || data.payment_channel || data.payment_method || 'cash').trim().toLowerCase();
  const channel = financialAccountSvc.normalizeChannel(requestedChannel);
  // Formulir lama masih mengirim pilihan provider meskipun bidangnya disembunyikan.
  // Kanal yang dipilih petugas harus mengalahkan provider lama tersebut.
  const provider = channel === 'payment_gateway'
    ? financialAccountSvc.normalizeProvider(data.payment_provider, recordedBy)
    : '';
  if (channel === 'payment_gateway' && !['doku', 'tripay'].includes(provider)) throw new Error('Pilih provider DOKU atau Tripay untuk Saldo Payment.');
  return {
    paymentChannel: channel,
    paymentProvider: provider,
    paymentMethod: channel === 'cash' ? 'cash'
      : channel === 'bank_transfer' ? 'transfer'
        : channel === 'payment_gateway' ? 'qris' : normalizePaymentMethod(data.payment_method)
  };
}

function createEntry(data) {
  const type = normalizeType(data.type);
  const amount = parseInt(data.amount, 10) || 0;
  if (amount <= 0) throw new Error('Nominal pembukuan wajib lebih dari 0.');
  const entryDate = normalizeDateInput(data.entry_date);
  const category = resolveEntryCategory(type, data.category, data.custom_category);
  const description = String(data.description || '').trim();
  const customerId = Number.isFinite(Number(data.customer_id)) && Number(data.customer_id) > 0 ? Number(data.customer_id) : null;
  const invoiceId = Number.isFinite(Number(data.invoice_id)) && Number(data.invoice_id) > 0 ? Number(data.invoice_id) : null;
  const sourceType = String(data.source_type || 'manual').trim() || 'manual';
  const sourceId = Number.isFinite(Number(data.source_id)) && Number(data.source_id) > 0 ? Number(data.source_id) : null;
  const createdByRole = String(data.created_by_role || '').trim();
  const createdByName = String(data.created_by_name || '').trim();
  const { paymentMethod, paymentProvider, paymentChannel } = resolveManualPayment(data, createdByName);
  const financialAccountId = financialAccountSvc.resolveAccountId(data.financial_account_id);
  const holder = sourceType.toLowerCase() === 'manual'
    ? resolveManualEntryHolder({ financialAccountId, paymentMethod, createdByRole, createdByName })
    : normalizeHolderFromContext({
      ...data,
      source_type: sourceType,
      created_by_role: createdByRole,
      created_by_name: createdByName
    });

  return db.prepare(`
    INSERT INTO bookkeeping_entries (
      type, category, amount, entry_date, description,
      customer_id, invoice_id, source_type, source_id,
      created_by_role, created_by_name,
      holder_role, holder_entity_id, holder_label, payment_method,
      financial_account_id, payment_channel, payment_provider
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    type, category, amount, entryDate, description,
    customerId, invoiceId, sourceType, sourceId,
    createdByRole, createdByName,
    holder.role, holder.entityId, holder.label, paymentMethod,
    financialAccountId, paymentChannel, paymentProvider
  );
}

function getEntryById(id) {
  return db.prepare(`
    SELECT b.*, c.name AS customer_name, i.period_month, i.period_year,
      fa.name AS financial_account_name,
      (
        SELECT COUNT(1)
        FROM accounting_attachments aa
        WHERE aa.bookkeeping_entry_id = b.id
          AND aa.archived_at IS NULL
      ) AS attachment_count
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    LEFT JOIN invoices i ON i.id = b.invoice_id
    LEFT JOIN financial_accounts fa ON fa.id = b.financial_account_id
    WHERE b.id = ?
  `).get(id);
}

function assertEntryNotSettled(id) {
  const linked = db.prepare(`
    SELECT 1 FROM cash_settlement_request_items item
    JOIN cash_settlement_requests request ON request.id=item.request_id
    WHERE item.bookkeeping_entry_id=? AND request.status IN ('pending','approved')
    UNION ALL
    SELECT 1 FROM cash_settlement_reconciliation_items WHERE bookkeeping_entry_id=?
    LIMIT 1
  `).get(Number(id), Number(id));
  if (linked) throw new Error('Transaksi terkait setoran. Batalkan pengajuan atau balikkan setoran terlebih dahulu melalui rincian kas petugas; riwayat rekonsiliasi perlu diperiksa sebelum koreksi.');
}

function updateEntry(id, data) {
  const entry = getEntryById(id);
  if (!entry) throw new Error('Data pembukuan tidak ditemukan');
  if (String(entry.source_type || '') === 'invoice') throw new Error('Pembukuan otomatis dari invoice tidak bisa diedit manual');
  if (String(entry.status || 'posted') === 'void') throw new Error('Pembukuan yang sudah dibatalkan tidak bisa diedit.');
  assertEntryNotSettled(id);

  const type = normalizeType(data.type);
  const amount = parseInt(data.amount, 10) || 0;
  if (amount <= 0) throw new Error('Nominal pembukuan wajib lebih dari 0.');
  const entryDate = normalizeDateInput(data.entry_date);
  const category = resolveEntryCategory(type, data.category, data.custom_category);
  const description = String(data.description || '').trim();
  const { paymentMethod, paymentProvider, paymentChannel } = resolveManualPayment(data, entry.created_by_name);
  const financialAccountId = financialAccountSvc.resolveAccountId(data.financial_account_id);
  const isManualEntry = !String(entry.source_type || '').trim() || String(entry.source_type || '').trim().toLowerCase() === 'manual';
  const sameFundSource = Number(financialAccountId || 0) === Number(entry.financial_account_id || 0)
    && paymentChannel === String(entry.payment_channel || financialAccountSvc.normalizeChannel(entry.payment_method));
  const holder = isManualEntry && !sameFundSource
    ? resolveManualEntryHolder({
      financialAccountId,
      paymentMethod,
      createdByRole: entry.created_by_role,
      createdByName: entry.created_by_name
    })
    : {
      role: entry.holder_role,
      entityId: entry.holder_entity_id,
      label: entry.holder_label
    };

  return db.prepare(`
    UPDATE bookkeeping_entries
    SET type = ?,
        category = ?,
        amount = ?,
        entry_date = ?,
        description = ?,
        payment_method = ?,
        holder_role = ?,
        holder_entity_id = ?,
        holder_label = ?,
        financial_account_id = ?,
        payment_channel = ?,
        payment_provider = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND COALESCE(source_type, '') != 'invoice'
      AND ${postedStatusSql()}
  `).run(
    type,
    category,
    amount,
    entryDate,
    description,
    paymentMethod,
    holder.role,
    holder.entityId,
    holder.label,
    financialAccountId,
    paymentChannel,
    paymentProvider,
    id
  );
}

function voidEntry(id, actor = {}, reason = '') {
  const entry = getEntryById(id);
  if (!entry) throw new Error('Data pembukuan tidak ditemukan');
  if (String(entry.source_type || '') === 'invoice') throw new Error('Pembukuan otomatis dari invoice tidak bisa dibatalkan manual.');
  if (String(entry.status || 'posted') === 'void') return { changes: 0, alreadyVoid: true };
  assertEntryNotSettled(id);
  const voidReason = String(reason || '').trim();
  if (!voidReason) throw new Error('Alasan pembatalan wajib diisi.');
  const actorRole = String(actor.role || actor.type || '').trim().toLowerCase() || 'admin';
  const actorName = String(actor.name || '').trim() || 'Admin';
  return db.prepare(`
    UPDATE bookkeeping_entries
    SET status = 'void',
        voided_at = CURRENT_TIMESTAMP,
        voided_by_role = ?,
        voided_by_name = ?,
        void_reason = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND COALESCE(source_type, '') != 'invoice'
      AND ${postedStatusSql()}
  `).run(actorRole, actorName, voidReason, id);
}

function deleteEntry(id) {
  return voidEntry(id, { role: 'admin', name: 'Admin' }, 'Dibatalkan');
}

function buildEntryFilterWhere({ type = '', month = '', year = '', search = '', category = '' } = {}) {
  const normalizedType = String(type || '').trim().toLowerCase();
  let where = 'WHERE 1=1';
  const params = [];
  if (normalizedType === 'income' || normalizedType === 'expense') {
    where += ' AND b.type = ?';
    params.push(normalizedType);
  }
  if (category) {
    where += ' AND b.category = ?';
    params.push(String(category).trim());
  }
  const monthNum = parseInt(month, 10);
  const yearNum = parseInt(year, 10);
  if (Number.isFinite(yearNum) && yearNum > 2000) {
    where += " AND CAST(strftime('%Y', b.entry_date) AS INTEGER) = ?";
    params.push(yearNum);
  }
  if (Number.isFinite(monthNum) && monthNum >= 1 && monthNum <= 12) {
    where += " AND CAST(strftime('%m', b.entry_date) AS INTEGER) = ?";
    params.push(monthNum);
  }
  if (search) {
    const like = `%${String(search).trim()}%`;
    where += ' AND (b.description LIKE ? OR b.category LIKE ? OR c.name LIKE ? OR b.created_by_name LIKE ? OR b.holder_label LIKE ?)';
    params.push(like, like, like, like, like);
  }
  return { where, params };
}

function countEntries(filters = {}) {
  const { where, params } = buildEntryFilterWhere(filters);
  const row = db.prepare(`
    SELECT COUNT(1) AS count
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    ${where}
  `).get(...params);
  return Number(row?.count || 0);
}

function listEntries({ type = '', month = '', year = '', search = '', category = '', limit = 200, offset = 0 } = {}) {
  const maxLimit = Math.max(1, Math.min(parseInt(limit, 10) || 200, 500));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const { where, params } = buildEntryFilterWhere({ type, month, year, search, category });
  let q = `
    SELECT b.*, c.name as customer_name, i.period_month, i.period_year,
      fa.name AS financial_account_name,
      (
        SELECT COUNT(1)
        FROM accounting_attachments aa
        WHERE aa.bookkeeping_entry_id = b.id
          AND aa.archived_at IS NULL
      ) AS attachment_count
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    LEFT JOIN invoices i ON i.id = b.invoice_id
    LEFT JOIN financial_accounts fa ON fa.id = b.financial_account_id
    ${where}
  `;
  q += ` ORDER BY b.entry_date DESC, b.id DESC LIMIT ${maxLimit} OFFSET ${safeOffset}`;
  return db.prepare(q).all(...params);
}

function getSummary({ month = '', year = '' } = {}) {
  const params = [];
  const where = buildPeriodWhere('entry_date', month, year, params);
  return db.prepare(`
    SELECT
      SUM(CASE WHEN type='income' THEN amount ELSE 0 END) as total_income,
      SUM(CASE WHEN type='expense' THEN amount ELSE 0 END) as total_expense,
      COUNT(CASE WHEN type='income' THEN 1 END) as income_count,
      COUNT(CASE WHEN type='expense' THEN 1 END) as expense_count
    FROM bookkeeping_entries
    ${where}
      AND ${postedStatusSql()}
  `).get(...params) || { total_income: 0, total_expense: 0, income_count: 0, expense_count: 0 };
}

function resolveExpenseBucketName(entry = {}) {
  const haystack = `${entry.category || ''} ${entry.description || ''}`.toLowerCase();
  if (/(gaji|karyawan|salary|insentif)/.test(haystack)) return 'salary';
  if (/\b(otc|aktivasi isp|registrasi.*isp)\b/.test(haystack)) return 'isp_activation';
  if (/(pembelian|beli|peralatan|material)/.test(haystack) && !/(perbaikan|repair)/.test(haystack)) return 'equipment';
  if (/(pasang|pemasangan|install)/.test(haystack)) return 'installation';
  if (/(perbaikan|alat|maintenance|sparepart|repair|teknisi)/.test(haystack)) return 'repair_tools';
  if (/(bandwidth|internet upstream|ppoe upstream)/.test(haystack)) return 'bandwidth';
  if (/(tagih|kolektor|collector)/.test(haystack)) return 'collection';
  if (/\b(listrik|pdam|pulsa|token|air)\b/.test(haystack)) return 'utilities';
  if (/(marketing|promosi|iklan|ads)/.test(haystack)) return 'marketing';
  return 'other';
}

function normalizePaymentActor(name = '') {
  const raw = String(name || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return { role: 'system', label: 'Sistem' };
  if (lower.startsWith('kasir')) return { role: 'cashier', label: raw };
  if (lower.startsWith('kolektor')) return { role: 'collector', label: raw };
  if (lower.startsWith('teknisi')) return { role: 'technician', label: raw };
  if (lower.startsWith('sales')) return { role: 'sales', label: raw };
  if (lower.startsWith('agent')) return { role: 'agent', label: raw };
  if (lower.startsWith('admin')) return { role: 'admin', label: raw };
  return { role: 'other', label: raw };
}

function invoiceChannel(row = {}) {
  const account = financialAccountSvc.getAccountById(row.financial_account_id);
  return paymentPolicy.classifyInvoice({ ...row, financial_account_code: row.financial_account_code || account?.code });
}
function isInvoiceOnlinePayment(row = {}) { return invoiceChannel(row) === 'payment_gateway'; }
function isInvoiceBankTransferPayment(row = {}) { return invoiceChannel(row) === 'bank_transfer'; }
function resolveInvoiceBookkeepingPaymentMethod(row = {}) {
  const channel = invoiceChannel(row);
  return channel === 'bank_transfer' ? 'transfer' : channel === 'payment_gateway' ? 'qris' : 'cash';
}
function isInvoicePartnerPayment(row = {}) { return invoiceChannel(row) === 'partner'; }
function resolveInvoicePaymentChannelLabel(row = {}) {
  const channel = invoiceChannel(row);
  if (channel === 'partner') return 'Mitra / Agent';
  if (channel === 'bank_transfer') return 'Transfer Bank / QRIS Statis';
  if (channel === 'payment_gateway') return 'Payment Gateway' + (row.payment_provider ? ' · ' + String(row.payment_provider).toUpperCase() : '');
  return 'Tunai';
}

function getDashboardDetails({ month = '', year = '' } = {}) {
  const summary = getSummary({ month, year });

  const invoiceParams = [];
  const invoiceWhere = buildPeriodWhere("datetime(i.paid_at, '+7 hours')", month, year, invoiceParams);
  const invoiceChannelSummary = db.prepare(`
    SELECT
      SUM(CASE
        WHEN ${CASH_PAYMENT_SQL}
        THEN i.amount ELSE 0 END) AS cash_amount,
      COUNT(CASE
        WHEN ${CASH_PAYMENT_SQL}
        THEN 1 END) AS cash_count,
      SUM(CASE
        WHEN ${ONLINE_PAYMENT_SQL}
        THEN i.amount ELSE 0 END) AS online_amount,
      COUNT(CASE
        WHEN ${ONLINE_PAYMENT_SQL}
        THEN 1 END) AS online_count,
      SUM(CASE
        WHEN ${BANK_TRANSFER_PAYMENT_SQL}
        THEN i.amount ELSE 0 END) AS transfer_amount,
      COUNT(CASE
        WHEN ${BANK_TRANSFER_PAYMENT_SQL}
        THEN 1 END) AS transfer_count,
      SUM(CASE
        WHEN ${PARTNER_PAYMENT_SQL}
        THEN i.amount ELSE 0 END) AS partner_amount,
      COUNT(CASE
        WHEN ${PARTNER_PAYMENT_SQL}
        THEN 1 END) AS partner_count
    FROM invoices i
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      ${invoiceWhere.slice('WHERE 1=1'.length)}
  `).get(...invoiceParams) || {};

  const otherIncomeParams = [];
  const otherIncomeWhere = buildPeriodWhere('entry_date', month, year, otherIncomeParams);
  const otherIncomeSummary = db.prepare(`
    SELECT
      SUM(amount) AS total_amount,
      COUNT(*) AS total_count
    FROM bookkeeping_entries
    ${otherIncomeWhere}
      AND type = 'income'
      AND COALESCE(source_type, '') != 'invoice'
      AND ${postedStatusSql()}
  `).get(...otherIncomeParams) || {};

  const incomeBreakdown = {
    total: Number(summary.total_income || 0),
    cash: {
      amount: Number(invoiceChannelSummary.cash_amount || 0),
      count: Number(invoiceChannelSummary.cash_count || 0)
    },
    online: {
      amount: Number(invoiceChannelSummary.online_amount || 0),
      count: Number(invoiceChannelSummary.online_count || 0)
    },
    transfer: {
      amount: Number(invoiceChannelSummary.transfer_amount || 0),
      count: Number(invoiceChannelSummary.transfer_count || 0)
    },
    other: {
      amount: Number(otherIncomeSummary.total_amount || 0),
      count: Number(otherIncomeSummary.total_count || 0)
    },
    partner: {
      amount: Number(invoiceChannelSummary.partner_amount || 0),
      count: Number(invoiceChannelSummary.partner_count || 0)
    }
  };

  const expenseParams = [];
  const expenseWhere = buildPeriodWhere('entry_date', month, year, expenseParams);
  const expenseRows = db.prepare(`
    SELECT category, description, amount
    FROM bookkeeping_entries
    ${expenseWhere}
      AND type = 'expense'
      AND ${postedStatusSql()}
  `).all(...expenseParams);

  const expenseBreakdown = {
    total: Number(summary.total_expense || 0),
    salary: { amount: 0, count: 0, label: 'Gaji Karyawan' },
    installation: { amount: 0, count: 0, label: 'Biaya Pemasangan Pelanggan' },
    equipment: { amount: 0, count: 0, label: 'Pembelian Peralatan & Material' },
    isp_activation: { amount: 0, count: 0, label: 'Aktivasi ISP / OTC' },
    repair_tools: { amount: 0, count: 0, label: 'Perbaikan / Alat' },
    bandwidth: { amount: 0, count: 0, label: 'Bayar Bandwidth' },
    collection: { amount: 0, count: 0, label: 'Tukang Tagih' },
    utilities: { amount: 0, count: 0, label: 'Listrik / PDAM / Pulsa' },
    marketing: { amount: 0, count: 0, label: 'Marketing' },
    other: { amount: 0, count: 0, label: 'Lainnya' }
  };

  for (const row of expenseRows) {
    const bucket = resolveExpenseBucketName(row);
    expenseBreakdown[bucket].amount += Number(row.amount || 0);
    expenseBreakdown[bucket].count += 1;
  }

  const actorRows = db.prepare(`
    SELECT
      COALESCE(i.paid_by_name, '') AS paid_by_name,
      SUM(i.amount) AS total_amount,
      COUNT(*) AS total_count,
      SUM(CASE WHEN ${ONLINE_PAYMENT_SQL} THEN i.amount ELSE 0 END) AS online_amount,
      SUM(CASE WHEN ${CASH_PAYMENT_SQL} THEN i.amount ELSE 0 END) AS cash_amount,
      MAX(i.paid_at) AS last_paid_at
    FROM invoices i
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      ${invoiceWhere.slice('WHERE 1=1'.length)}
    GROUP BY COALESCE(i.paid_by_name, '')
    ORDER BY total_amount DESC, total_count DESC, paid_by_name ASC
  `).all(...invoiceParams).map((row) => {
    const actor = normalizePaymentActor(row.paid_by_name);
    return {
      role: actor.role,
      label: actor.label,
      amount: Number(row.total_amount || 0),
      count: Number(row.total_count || 0),
      cashAmount: Number(row.cash_amount || 0),
      onlineAmount: Number(row.online_amount || 0),
      lastPaidAt: row.last_paid_at || ''
    };
  });

  const recentPayments = db.prepare(`
    SELECT
      i.id,
      i.customer_id,
      i.amount,
      i.period_month,
      i.period_year,
      i.paid_at,
      i.paid_by_name,
      i.payment_gateway,
      i.payment_channel, i.payment_provider, i.financial_account_id,
      i.notes,
      c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      ${invoiceWhere.slice('WHERE 1=1'.length)}
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT 16
  `).all(...invoiceParams).map((row) => {
    const actor = normalizePaymentActor(row.paid_by_name);
    return {
      id: Number(row.id || 0),
      customerName: row.customer_name || 'Pelanggan',
      amount: Number(row.amount || 0),
      periodMonth: Number(row.period_month || 0),
      periodYear: Number(row.period_year || 0),
      paidAt: row.paid_at || '',
      actorLabel: actor.label,
      actorRole: actor.role,
      gateway: resolveInvoicePaymentChannelLabel(row)
    };
  });

  const approvalParams = [];
  const approvalWhere = buildPeriodWhere('decided_at', month, year, approvalParams);
  const approvalRows = db.prepare(`
    SELECT
      cpr.id,
      cpr.amount,
      cpr.decided_by_name,
      cpr.decided_at,
      col.name AS collector_name,
      c.name AS customer_name
    FROM collector_payment_requests cpr
    LEFT JOIN collectors col ON col.id = cpr.collector_id
    LEFT JOIN customers c ON c.id = cpr.customer_id
    ${approvalWhere}
      AND LOWER(COALESCE(cpr.status, '')) = 'approved'
    ORDER BY datetime(cpr.decided_at) DESC, cpr.id DESC
    LIMIT 12
  `).all(...approvalParams).map((row) => ({
    id: Number(row.id || 0),
    amount: Number(row.amount || 0),
    approvedBy: String(row.decided_by_name || '').trim() || 'Admin',
    collectorName: row.collector_name || '-',
    customerName: row.customer_name || 'Pelanggan',
    decidedAt: row.decided_at || ''
  }));

  const netAmount = Number(summary.total_income || 0) - Number(summary.total_expense || 0);
  const expenseVsIncomePercent = Number(summary.total_income || 0) > 0
    ? Math.min(999, Math.round((Number(summary.total_expense || 0) / Number(summary.total_income || 0)) * 100))
    : 0;
  const profitMarginPercent = Number(summary.total_income || 0) > 0
    ? Math.round((netAmount / Number(summary.total_income || 0)) * 100)
    : 0;

  return {
    income: incomeBreakdown,
    expense: expenseBreakdown,
    paymentReview: db.prepare(`
      SELECT i.id, c.name AS customer_name, i.amount, i.payment_channel,
             i.payment_provider, fa.name AS account_name,
             (SELECT b.id FROM bookkeeping_entries b WHERE b.invoice_id=i.id AND COALESCE(b.status,'posted')='posted' LIMIT 1) AS entry_id
      FROM invoices i
      JOIN financial_accounts fa ON fa.id=i.financial_account_id
      LEFT JOIN customers c ON c.id=i.customer_id
      WHERE i.status='paid' AND (
        (i.payment_channel='cash' AND fa.code!='CASH_OFFICE') OR
        (i.payment_channel='bank_transfer' AND fa.code NOT GLOB 'BANK_*') OR
        (i.payment_channel='payment_gateway' AND fa.code!='PAYMENT_BALANCE' AND fa.code NOT GLOB 'GATEWAY_*')
      ) ORDER BY i.paid_at DESC LIMIT 20
    `).all(),
    comparison: {
      incomeAmount: Number(summary.total_income || 0),
      expenseAmount: Number(summary.total_expense || 0),
      netAmount,
      expenseVsIncomePercent,
      profitMarginPercent
    },
    actors: actorRows,
    recentPayments,
    approvals: approvalRows
  };
}

const INCOME_DETAIL_META = {
  cash: {
    title: 'Pembayaran Tunai',
    subtitle: 'Pembayaran tagihan yang diterima manual oleh admin, kasir, kolektor, atau teknisi.',
    icon: 'bi-cash-stack'
  },
  online: {
    title: 'Payment Gateway',
    subtitle: 'Pembayaran melalui DOKU, Tripay, dan payment gateway. QRIS statis/kode unik masuk Saldo Bank.',
    icon: 'bi-qr-code-scan'
  },
  transfer: {
    title: 'Transfer Bank / QRIS Statis',
    subtitle: 'Pembayaran transfer manual serta QRIS statis/kode unik yang sudah dikonfirmasi masuk ke Saldo Bank.',
    icon: 'bi-bank2'
  },
  other: {
    title: 'Pemasukan Lain',
    subtitle: 'Pemasukan manual dan topup saldo agent yang bukan invoice pelanggan.',
    icon: 'bi-piggy-bank'
  },
  partner: {
    title: 'Mitra Bayar Bulan Ini',
    subtitle: 'Pembayaran yang diproses oleh agent atau mitra.',
    icon: 'bi-people-fill'
  }
};

const EXPENSE_DETAIL_META = {
  salary: { title: 'Gaji Karyawan', subtitle: 'Pengeluaran gaji, insentif, dan biaya karyawan.', icon: 'bi-person-vcard' },
  installation: { title: 'Biaya Pemasangan Pelanggan', subtitle: 'Jasa dan operasional pemasangan pelanggan, terpisah dari pembelian stok peralatan.', icon: 'bi-hammer' },
  equipment: { title: 'Pembelian Peralatan & Material', subtitle: 'Arus kas pembelian modem, kabel dan material. Catat stok atau asetnya sesuai pemakaian; pembelian bukan otomatis beban laba rugi.', icon: 'bi-box-seam' },
  isp_activation: { title: 'Aktivasi ISP / OTC', subtitle: 'Biaya registrasi dan aktivasi ISP satu kali, terpisah dari bandwidth bulanan.', icon: 'bi-plug' },
  repair_tools: { title: 'Perbaikan Alat', subtitle: 'Pengeluaran maintenance, alat, dan sparepart.', icon: 'bi-tools' },
  bandwidth: { title: 'Bayar Bandwidth', subtitle: 'Biaya upstream, bandwidth, dan internet utama.', icon: 'bi-router' },
  collection: { title: 'Bayar Kang Tagih', subtitle: 'Biaya kolektor, tukang tagih, dan operasional penagihan.', icon: 'bi-person-check' },
  utilities: { title: 'Listrik / PDAM / Pulsa', subtitle: 'Biaya utilitas seperti listrik, air, pulsa, dan token.', icon: 'bi-lightning-charge' },
  marketing: { title: 'Bayar Marketing', subtitle: 'Pengeluaran promosi, iklan, dan marketing.', icon: 'bi-megaphone' },
  other: { title: 'Lain Lain', subtitle: 'Pengeluaran lain yang belum masuk kategori khusus.', icon: 'bi-grid' }
};

function normalizeDetailRow(row = {}, fallback = {}) {
  return {
    id: Number(row.id || 0),
    date: row.date || row.entry_date || row.paid_at || row.created_at || '',
    title: row.title || row.customer_name || row.description || fallback.title || '-',
    subtitle: row.subtitle || fallback.subtitle || '',
    amount: Number(row.amount || 0),
    type: row.type || fallback.type || '',
    source: row.source || row.source_type || fallback.source || '',
    holderLabel: row.holder_label || row.paid_by_name || row.created_by_name || fallback.holderLabel || ''
  };
}

function mapInvoiceDetailRows(rows = []) {
  return rows.map((row) => {
    const actor = normalizePaymentActor(row.paid_by_name);
    return normalizeDetailRow({
      id: row.id,
      date: row.paid_at,
      title: row.customer_name || `Invoice #${row.id}`,
      subtitle: [
        `Tagihan ${row.period_month || '-'}/${row.period_year || '-'}`,
        `oleh ${actor.label}`,
        resolveInvoicePaymentChannelLabel(row)
      ].filter(Boolean).join(' - '),
      amount: row.amount,
      type: 'income',
      source: 'invoice',
      holder_label: actor.label
    });
  });
}

function getInvoiceDetailRows({ month = '', year = '', channelSql = '', limit = 80 } = {}) {
  const params = [];
  const periodWhere = buildPeriodWhere("datetime(i.paid_at, '+7 hours')", month, year, params);
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 80, 200));
  const channelClause = channelSql ? `AND ${channelSql}` : '';
  return mapInvoiceDetailRows(db.prepare(`
    SELECT
      i.id,
      i.customer_id,
      i.amount,
      i.period_month,
      i.period_year,
      i.paid_at,
      i.paid_by_name,
      i.payment_gateway,
      i.payment_channel, i.payment_provider, i.financial_account_id,
      i.notes,
      c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      ${periodWhere.slice('WHERE 1=1'.length)}
      ${channelClause}
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT ${safeLimit}
  `).all(...params));
}

function getManualEntryDetailRows({ type = '', month = '', year = '', sourceNot = '', limit = 80 } = {}) {
  const params = [];
  const periodWhere = buildPeriodWhere('b.entry_date', month, year, params);
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 80, 200));
  const sourceClause = sourceNot ? `AND COALESCE(b.source_type, '') != ?` : '';
  const queryParams = params.concat(type);
  if (sourceNot) queryParams.push(sourceNot);
  const rows = db.prepare(`
    SELECT b.*, c.name AS customer_name
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    ${periodWhere}
      AND b.type = ?
      AND ${postedStatusSql('b')}
      ${sourceClause}
    ORDER BY date(b.entry_date) DESC, b.id DESC
    LIMIT ${safeLimit}
  `).all(...queryParams);

  return rows.map((row) => normalizeDetailRow({
    ...row,
    date: row.entry_date,
    title: row.description || row.category || '-',
    subtitle: [
      row.category || '',
      row.customer_name ? `Pelanggan ${row.customer_name}` : '',
      row.created_by_name ? `oleh ${row.created_by_name}` : '',
      row.holder_label ? `kas ${row.holder_label}` : ''
    ].filter(Boolean).join(' - ')
  }, { type }));
}

function getExpenseDetailRows({ bucket = '', month = '', year = '', limit = 80 } = {}) {
  const params = [];
  const periodWhere = buildPeriodWhere('b.entry_date', month, year, params);
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 80, 200));
  const rows = db.prepare(`
    SELECT b.*, c.name AS customer_name
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    ${periodWhere}
      AND b.type = 'expense'
      AND ${postedStatusSql('b')}
    ORDER BY date(b.entry_date) DESC, b.id DESC
  `).all(...params);

  return rows
    .filter((row) => resolveExpenseBucketName(row) === bucket)
    .slice(0, safeLimit)
    .map((row) => normalizeDetailRow({
      ...row,
      date: row.entry_date,
      title: row.description || row.category || '-',
      subtitle: [
        row.category || '',
        row.created_by_name ? `oleh ${row.created_by_name}` : '',
        row.holder_label ? `kas ${row.holder_label}` : ''
      ].filter(Boolean).join(' - ')
    }, { type: 'expense' }));
}

function getAdminCashDetailRows({ month = '', year = '', limit = 80 } = {}) {
  const entryParams = [];
  const entryWhere = buildPeriodWhere('b.entry_date', month, year, entryParams);
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 80, 200));
  const entryRows = db.prepare(`
    SELECT b.*, c.name AS customer_name
    FROM bookkeeping_entries b
    LEFT JOIN customers c ON c.id = b.customer_id
    ${entryWhere}
      AND ${postedStatusSql('b')}
      AND (LOWER(COALESCE(b.holder_role, '')) = 'admin' OR LOWER(COALESCE(b.created_by_role, '')) = 'admin')
    ORDER BY date(b.entry_date) DESC, b.id DESC
    LIMIT ${safeLimit}
  `).all(...entryParams).map((row) => normalizeDetailRow({
    ...row,
    date: row.entry_date,
    title: row.description || row.category || '-',
    subtitle: [
      row.type === 'expense' ? 'Pengeluaran admin' : 'Pemasukan admin',
      row.category || '',
      row.customer_name ? `Pelanggan ${row.customer_name}` : ''
    ].filter(Boolean).join(' - ')
  }, { type: row.type || '' }));

  const settlementParams = [];
  const settlementWhere = buildPeriodWhere('s.settlement_date', month, year, settlementParams);
  const settlementRows = db.prepare(`
    SELECT s.*
    FROM cash_settlements s
    ${settlementWhere}
      AND LOWER(COALESCE(s.to_role, '')) = 'admin'
    ORDER BY date(s.settlement_date) DESC, s.id DESC
    LIMIT ${safeLimit}
  `).all(...settlementParams).map((row) => normalizeDetailRow({
    id: row.id,
    date: row.settlement_date,
    title: `Setor dari ${row.from_label || 'Petugas'}`,
    subtitle: [
      row.notes || 'Setoran kas ke admin',
      row.created_by_name ? `dicatat ${row.created_by_name}` : ''
    ].filter(Boolean).join(' - '),
    amount: row.amount,
    type: 'income',
    source: 'settlement',
    holder_label: row.to_label || 'Admin'
  }));

  return entryRows.concat(settlementRows)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, safeLimit);
}

function getAdminPaymentDetailRows({ month = '', year = '', limit = 80 } = {}) {
  const params = [];
  const periodWhere = buildPeriodWhere("datetime(i.paid_at, '+7 hours')", month, year, params);
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 80, 200));
  return mapInvoiceDetailRows(db.prepare(`
    SELECT
      i.id,
      i.customer_id,
      i.amount,
      i.period_month,
      i.period_year,
      i.paid_at,
      i.paid_by_name,
      i.payment_gateway,
      i.payment_channel, i.payment_provider, i.financial_account_id,
      i.notes,
      c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      ${periodWhere.slice('WHERE 1=1'.length)}
      AND LOWER(COALESCE(i.paid_by_name, '')) LIKE 'admin%'
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT ${safeLimit}
  `).all(...params));
}

function listDashboardCategoryDetails({ section = '', bucket = '', month = '', year = '', limit = 80 } = {}) {
  const normalizedSection = String(section || '').trim().toLowerCase();
  const normalizedBucket = String(bucket || '').trim().toLowerCase();
  let meta = null;
  let rows = [];

  if (normalizedSection === 'income') {
    meta = INCOME_DETAIL_META[normalizedBucket] || null;
    if (normalizedBucket === 'cash') rows = getInvoiceDetailRows({ month, year, channelSql: CASH_PAYMENT_SQL, limit });
    if (normalizedBucket === 'online') rows = getInvoiceDetailRows({ month, year, channelSql: ONLINE_PAYMENT_SQL, limit });
    if (normalizedBucket === 'transfer') rows = getInvoiceDetailRows({ month, year, channelSql: BANK_TRANSFER_PAYMENT_SQL, limit });
    if (normalizedBucket === 'partner') rows = getInvoiceDetailRows({ month, year, channelSql: PARTNER_PAYMENT_SQL, limit });
    if (normalizedBucket === 'other') rows = getManualEntryDetailRows({ type: 'income', month, year, sourceNot: 'invoice', limit });
  } else if (normalizedSection === 'expense') {
    meta = EXPENSE_DETAIL_META[normalizedBucket] || null;
    if (meta) rows = getExpenseDetailRows({ bucket: normalizedBucket, month, year, limit });
  } else if (normalizedSection === 'admin') {
    if (normalizedBucket === 'cash') {
      meta = {
        title: 'Uang di Admin',
        subtitle: 'Pemasukan, pengeluaran, dan setoran yang berada di kas admin.',
        icon: 'bi-person-circle'
      };
      rows = getAdminCashDetailRows({ month, year, limit });
    } else if (normalizedBucket === 'payments') {
      meta = {
        title: 'Pembayaran By Admin',
        subtitle: 'Pembayaran pelanggan yang dilunaskan oleh admin pada periode ini.',
        icon: 'bi-person-check'
      };
      rows = getAdminPaymentDetailRows({ month, year, limit });
    }
  }

  if (!meta) return null;
  const amount = rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  return {
    section: normalizedSection,
    bucket: normalizedBucket,
    title: meta.title,
    subtitle: meta.subtitle,
    icon: meta.icon,
    amount,
    count: rows.length,
    rows
  };
}

function invoiceHolderFromActor(paidByName = '', actor = null) {
  const role = String(actor?.type || actor?.role || '').trim().toLowerCase();
  const trackedRoles = new Set(['admin', 'cashier', 'collector', 'technician', 'sales']);
  const holderFromName = normalizeHolderFromPaidByName(paidByName);
  if (!trackedRoles.has(role)) return holderFromName;
  if (holderFromName.role !== 'other' && holderFromName.role !== role) return holderFromName;
  const entityId = Number(actor?.id || actor?.entityId || 0);
  if (role !== 'admin' && (!Number.isFinite(entityId) || entityId <= 0)) {
    return holderFromName;
  }
  if (role !== 'admin') {
    const roleTables = {
      cashier: 'cashiers',
      collector: 'collectors',
      technician: 'technicians',
      sales: 'sales_people'
    };
    const table = roleTables[role];
    const exists = table ? db.prepare(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`).get(entityId) : null;
    if (!exists) return holderFromName;
  }
  return normalizeHolderFromContext({
    holder_role: role,
    holder_entity_id: role === 'admin' ? 0 : entityId,
    holder_label: String(paidByName || actor?.name || '').trim()
  });
}

function upsertInvoiceIncomeEntry(invoiceId, paidByName = '', paidAt = null, actor = null, payment = {}) {
  const invoice = db.prepare(`
    SELECT i.id, i.amount, i.customer_id, i.period_month, i.period_year, i.paid_at, i.paid_by_name,
           i.financial_account_id, i.payment_channel, i.payment_provider,
           date(i.paid_at, '+7 hours') AS paid_local_date,
           c.name as customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE i.id = ?
  `).get(invoiceId);
  if (!invoice) return null;

  const entryDate = normalizeDateInput(
    invoice.paid_local_date
    || String(paidAt || invoice.paid_at || new Date().toISOString()).slice(0, 10)
  );
  const effectivePaidBy = String(paidByName || invoice.paid_by_name || '').trim();
  const financialAccountId = financialAccountSvc.resolveAccountId(payment.financial_account_id || invoice.financial_account_id);
  const account = financialAccountSvc.getAccountById(financialAccountId, { activeOnly: true });
  const declaredPaymentChannel = String(payment.payment_channel || invoice.payment_channel || '').trim().toLowerCase();
  const paymentProvider = financialAccountSvc.normalizeProvider(
    !declaredPaymentChannel || declaredPaymentChannel === 'payment_gateway' ? (payment.payment_provider || invoice.payment_provider) : '',
    !declaredPaymentChannel || declaredPaymentChannel === 'payment_gateway' ? effectivePaidBy : ''
  );
  const paymentChannel = financialAccountSvc.normalizeChannel(
    declaredPaymentChannel || resolveInvoiceBookkeepingPaymentMethod({ paid_by_name: effectivePaidBy }),
    paymentProvider
  );
  // Posisi dana dan pemegang uang adalah dua hal berbeda. Pembayaran tunai
  // tetap menjadi pegangan petugas sampai disetor, walaupun tujuan akuntansinya
  // adalah Kas Tunai. Transfer/gateway langsung berada pada akun perusahaan.
  const actorHolder = invoiceHolderFromActor(effectivePaidBy, actor);
  let holder = paymentChannel === 'cash'
    ? actorHolder
    : account
      ? { role: 'account', entityId: Number(account.id), label: account.name, known: true }
      : actorHolder;
  const paymentMethod = paymentChannel === 'bank_transfer' ? 'transfer' : paymentChannel === 'payment_gateway' ? 'qris' : 'cash';
  const description = [
    `Pembayaran tagihan ${invoice.customer_name || 'Pelanggan'}`,
    `periode ${invoice.period_month}/${invoice.period_year}`,
    paidByName || invoice.paid_by_name ? `oleh ${paidByName || invoice.paid_by_name}` : ''
  ].filter(Boolean).join(' • ');

  const existing = db.prepare(`
    SELECT id, holder_role, holder_entity_id, holder_label,
           financial_account_id, payment_channel, payment_provider
    FROM bookkeeping_entries
    WHERE source_type='invoice' AND source_id = ?
    LIMIT 1
  `).get(invoiceId);
  // Riwayat pengajuan setoran adalah bukti terkuat bahwa uang pernah dipegang
  // petugas. Pertahankan kepemilikan ini walaupun migrasi lama keliru memberi
  // kanal bank/akun perusahaan pada transaksi tersebut.
  const settlementOwner = existing ? db.prepare(`
    SELECT role, entity_id, label FROM (
      SELECT r.from_role AS role, r.from_entity_id AS entity_id, r.from_label AS label,
             CASE r.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END AS priority,
             r.id AS owner_id
      FROM cash_settlement_request_items ri
      JOIN cash_settlement_requests r ON r.id=ri.request_id
      WHERE ri.bookkeeping_entry_id=?
        AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
        AND r.status IN ('pending','approved')
      UNION ALL
      SELECT r.from_role AS role, r.from_entity_id AS entity_id, r.from_label AS label,
             -1 AS priority, r.id AS owner_id
      FROM cash_settlement_reconciliation_items ri
      JOIN cash_settlement_reconciliations r ON r.id=ri.reconciliation_id
      WHERE ri.bookkeeping_entry_id=?
        AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
    ) ORDER BY priority, owner_id DESC LIMIT 1
  `).get(existing.id, existing.id) : null;
  if (settlementOwner) {
    holder = normalizeHolderFromContext({
      holder_role: settlementOwner.role,
      holder_entity_id: settlementOwner.entity_id,
      holder_label: settlementOwner.label
    });
  }
  if (!holder.known && existing && Number(existing.holder_entity_id || 0) > 0) {
    holder = normalizeHolderFromContext({
      holder_role: existing.holder_role,
      holder_entity_id: existing.holder_entity_id,
      holder_label: existing.holder_label
    });
  }
  if (existing) {
    db.prepare(`
      UPDATE bookkeeping_entries
      SET type='income',
          category='Pembayaran Tagihan',
          amount=?,
          entry_date=?,
          description=?,
          customer_id=?,
          invoice_id=?,
          created_by_name=?,
          holder_role=?,
          holder_entity_id=?,
          holder_label=?,
          payment_method=?,
          financial_account_id=?,
          payment_channel=?,
          payment_provider=?,
          status='posted',
          voided_at=NULL,
          voided_by_role='',
          voided_by_name='',
          void_reason='',
          updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(
      Number(invoice.amount || 0),
      entryDate,
      description,
      Number(invoice.customer_id || 0) || null,
      Number(invoice.id || 0) || null,
      String(paidByName || invoice.paid_by_name || '').trim(),
      holder.role,
      holder.entityId,
      holder.label,
      paymentMethod,
      financialAccountId,
      paymentChannel,
      paymentProvider,
      existing.id
    );
    return existing.id;
  }

  const result = db.prepare(`
    INSERT INTO bookkeeping_entries (
      type, category, amount, entry_date, description,
      customer_id, invoice_id, source_type, source_id, created_by_role, created_by_name,
      holder_role, holder_entity_id, holder_label, payment_method,
      financial_account_id, payment_channel, payment_provider
    ) VALUES ('income', 'Pembayaran Tagihan', ?, ?, ?, ?, ?, 'invoice', ?, 'system', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(invoice.amount || 0),
    entryDate,
    description,
    Number(invoice.customer_id || 0) || null,
    Number(invoice.id || 0) || null,
    Number(invoice.id || 0) || null,
    String(paidByName || invoice.paid_by_name || '').trim(),
    holder.role,
    holder.entityId,
    holder.label,
    paymentMethod,
    financialAccountId,
    paymentChannel,
    paymentProvider
  );
  return result.lastInsertRowid;
}

function removeInvoiceIncomeEntry(invoiceId) {
  return db.prepare(`DELETE FROM bookkeeping_entries WHERE source_type='invoice' AND source_id = ?`).run(invoiceId);
}

function upsertAgentTopupIncomeEntry(txId) {
  const id = Number(txId || 0);
  if (!id) return null;

  const tx = db.prepare(`
    SELECT t.*, a.name AS agent_name, a.username AS agent_username
    FROM agent_transactions t
    JOIN agents a ON a.id = t.agent_id
    WHERE t.id = ? AND t.type = 'topup'
  `).get(id);
  if (!tx) return null;

  const amount = Math.max(0, Number(tx.amount_buy || 0) || 0);
  if (amount <= 0) return null;

  const entryDate = normalizeDateInput(String(tx.created_at || new Date().toISOString()).slice(0, 10));
  const agentLabel = `${tx.agent_name || 'Agent'}${tx.agent_username ? ` (@${tx.agent_username})` : ''}`;
  const topupActor = String(tx.note || '').split(':')[0].trim();
  const topupHolder = /^Kasir\b/i.test(topupActor)
    ? normalizeHolderFromPaidByName(topupActor)
    : { role: 'admin', entityId: 0, label: 'Admin' };
  const creatorRole = topupHolder.role === 'cashier' ? 'cashier' : 'agent';
  const creatorName = topupHolder.role === 'cashier' ? topupHolder.label : agentLabel;
  const description = [
    `Topup saldo agent ${agentLabel}`,
    tx.agent_topup_order_id ? `order #${tx.agent_topup_order_id}` : '',
    tx.note ? String(tx.note).trim() : ''
  ].filter(Boolean).join(' - ');

  const existing = db.prepare(`SELECT id FROM bookkeeping_entries WHERE source_type='agent_topup' AND source_id = ? LIMIT 1`).get(id);
  if (existing) {
    db.prepare(`
      UPDATE bookkeeping_entries
      SET type='income',
          category='Pendapatan Lainnya',
          amount=?,
          entry_date=?,
          description=?,
          created_by_role=?,
          created_by_name=?,
          holder_role=?,
          holder_entity_id=?,
          holder_label=?,
          payment_method='qris',
          status='posted',
          voided_at=NULL,
          voided_by_role='',
          voided_by_name='',
          void_reason='',
          updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(amount, entryDate, description, creatorRole, creatorName, topupHolder.role, topupHolder.entityId, topupHolder.label, existing.id);
    return existing.id;
  }

  const result = db.prepare(`
    INSERT INTO bookkeeping_entries (
      type, category, amount, entry_date, description,
      source_type, source_id, created_by_role, created_by_name,
      holder_role, holder_entity_id, holder_label, payment_method
    ) VALUES ('income', 'Pendapatan Lainnya', ?, ?, ?, 'agent_topup', ?, ?, ?, ?, ?, ?, 'qris')
  `).run(amount, entryDate, description, id, creatorRole, creatorName, topupHolder.role, topupHolder.entityId, topupHolder.label);
  return result.lastInsertRowid;
}

function upsertAgentVoucherIncomeEntry(txId) {
  return upsertAgentTopupIncomeEntry(txId);
}

function syncPaidInvoiceIncomeEntries() {
  const staleDelete = db.prepare(`
    DELETE FROM bookkeeping_entries
    WHERE source_type = 'invoice'
      AND source_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM invoices i
        WHERE i.id = bookkeeping_entries.source_id
          AND LOWER(COALESCE(i.status, '')) = 'paid'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM cash_settlement_reconciliation_items cri
        WHERE cri.bookkeeping_entry_id = bookkeeping_entries.id
      )
  `);
  const paidRows = db.prepare(`
    SELECT id, paid_by_name, paid_at
    FROM invoices
    WHERE LOWER(COALESCE(status, '')) = 'paid'
    ORDER BY id ASC
  `).all();
  const actorByInvoiceId = new Map();
  try {
    const auditRows = db.prepare(`
      SELECT entity_id, actor_type, actor_id, actor_name
      FROM audit_trail
      WHERE action = 'MARK_INVOICE_PAID'
        AND entity_type = 'invoice'
        AND LOWER(COALESCE(actor_type, '')) IN ('admin', 'cashier', 'collector', 'technician', 'sales')
      ORDER BY id ASC
    `).all();
    for (const auditRow of auditRows) {
      const invoiceId = Number(auditRow.entity_id || 0);
      if (!invoiceId) continue;
      actorByInvoiceId.set(invoiceId, {
        type: String(auditRow.actor_type || '').trim().toLowerCase(),
        id: Number(auditRow.actor_id || 0) || null,
        name: String(auditRow.actor_name || '').trim()
      });
    }
  } catch (_) {}

  const result = {
    synced: 0,
    deleted: 0,
    totalPaid: paidRows.length
  };

  const run = db.transaction(() => {
    const deleted = staleDelete.run();
    result.deleted = Number(deleted?.changes || 0);

    for (const row of paidRows) {
      upsertInvoiceIncomeEntry(
        row.id,
        row.paid_by_name || '',
        row.paid_at || null,
        actorByInvoiceId.get(Number(row.id || 0)) || null
      );
      result.synced += 1;
    }
  });

  run();
  return result;
}

function syncAgentVoucherIncomeEntries() {
  db.prepare("DELETE FROM bookkeeping_entries WHERE source_type = 'agent_voucher'").run();
  const rows = db.prepare(`
    SELECT id
    FROM agent_transactions
    WHERE type = 'topup'
    ORDER BY id ASC
  `).all();
  let synced = 0;
  for (const row of rows) {
    if (upsertAgentTopupIncomeEntry(row.id)) synced += 1;
  }
  return { synced, total: rows.length };
}

module.exports = {
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_INCOME_CATEGORIES,
  getCategories,
  getPaymentMethods,
  createEntry,
  getEntryById,
  updateEntry,
  deleteEntry,
  listEntries,
  countEntries,
  getSummary,
  getDashboardDetails,
  listDashboardCategoryDetails,
  upsertInvoiceIncomeEntry,
  removeInvoiceIncomeEntry,
  upsertAgentTopupIncomeEntry,
  upsertAgentVoucherIncomeEntry,
  syncPaidInvoiceIncomeEntries,
  syncAgentVoucherIncomeEntries,
  resolveEntryCategory,
  resolveManualEntryHolder,
  voidEntry
};
