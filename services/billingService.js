/**
 * Service: Logika Billing & Tagihan
 */
const db = require('../config/database');
const registrationSafety = require('./customerRegistrationSafetyService');
const { logger } = require('../config/logger');
const auditTrail = require('./auditTrailService');
const bookkeepingSvc = require('./bookkeepingService');
const financialAccountSvc = require('./financialAccountService');
const { getSettingsWithCache } = require('../config/settingsManager');
const { hasStaticQrisEnabled } = require('./qrisService');
const { stringifyBrandingSnapshot } = require('./brandingService');
const paymentAmountSvc = require('./paymentAmountService');
const salesIncentiveSvc = require('./salesIncentiveService');

function enqueuePaymentServiceWorkflow(invoiceId, options = {}) {
  try {
    return require('./serviceOrchestratorService').enqueuePaymentActivation(invoiceId, options);
  } catch (error) {
    // Pembayaran sudah commit. Gangguan modul lanjutan tidak boleh membuat kanal
    // pembayaran menganggap transaksi gagal dan mengirim callback berulang.
    logger.error(`[Billing] Workflow pascapembayaran invoice ${invoiceId} gagal dibuat: ${error.message}`);
    try {
      require('./serviceOrchestratorService').openException({
        dedupeKey: `payment-workflow-enqueue:${invoiceId}`,
        sourceType: 'billing',
        sourceId: String(invoiceId),
        severity: 'critical',
        title: 'Pembayaran lunas belum masuk antrean layanan',
        message: `Invoice #${invoiceId} sudah tercatat lunas, tetapi workflow pascapembayaran gagal dibuat: ${error.message}`,
        actionUrl: '/admin/service-operations'
      });
    } catch (_) {}
    return null;
  }
}

function currentBrandingSnapshot() {
  return stringifyBrandingSnapshot(getSettingsWithCache());
}

function daysInMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate();
}

function parseInstallYMD(installDate) {
  if (!installDate || typeof installDate !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(installDate.trim());
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  if (!y || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

function isCustomerInstalledInPeriod(customer, periodMonth, periodYear) {
  const installed = parseInstallYMD(String((customer?.registration_key ? customer.billing_started_at : customer?.install_date) || ''));
  if (!installed) return false;
  return installed.y === Number(periodYear) && installed.m === Number(periodMonth);
}

function normalizeBillingAnchorDay(day, fallback = 10) {
  const n = parseInt(day, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(31, n));
}

function getEffectiveBillingDay(day, month1to12, year) {
  const month = Math.max(1, Math.min(12, parseInt(month1to12, 10) || 1));
  const y = Math.max(2000, parseInt(year, 10) || new Date().getFullYear());
  const normalized = normalizeBillingAnchorDay(day, 10);
  return Math.min(normalized, daysInMonth(y, month));
}

function addCalendarDays(date, days) {
  const base = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + Number(days || 0));
}

function resolveInvoiceDueDay(customer, periodMonth, periodYear) {
  return getEffectiveBillingDay(customer?.isolate_day, periodMonth, periodYear);
}

function getInvoiceDueDate(invoice, fallbackDay = 10) {
  if (!invoice) return null;
  const explicitDueDate = String(invoice.due_date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(explicitDueDate)) {
    const parsed = new Date(`${explicitDueDate}T23:59:59.999`);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const periodMonth = Number(invoice.period_month || 0);
  const periodYear = Number(invoice.period_year || 0);
  if (!periodMonth || !periodYear) return null;
  const snapshotDay = invoice.due_day_snapshot != null
    ? normalizeBillingAnchorDay(invoice.due_day_snapshot, fallbackDay)
    : normalizeBillingAnchorDay(fallbackDay, 10);
  const dueDay = getEffectiveBillingDay(snapshotDay, periodMonth, periodYear);
  return new Date(periodYear, periodMonth - 1, dueDay, 23, 59, 59, 999);
}

function isInvoiceLateForCustomer(invoice, customer, paymentDate = new Date()) {
  if (!invoice || !customer) return false;
  const dueAt = getInvoiceDueDate(invoice, customer.isolate_day);
  if (!dueAt) return false;
  return paymentDate.getTime() > dueAt.getTime();
}

function isRecoveryBillingStatus(status) {
  return ['suspended', 'inactive', 'isolir', 'isolated', 'nonaktif', 'nonactive'].includes(String(status || '').trim().toLowerCase());
}

function invoicePeriodKey(year, month) {
  return (Number(year || 0) * 100) + Number(month || 0);
}

function getJakartaBillingPeriod(date = new Date()) {
  const source = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(source);
  const year = Number(parts.find((part) => part.type === 'year')?.value || source.getFullYear());
  const month = Number(parts.find((part) => part.type === 'month')?.value || (source.getMonth() + 1));
  const day = Number(parts.find((part) => part.type === 'day')?.value || source.getDate());
  return { year, month, day, key: invoicePeriodKey(year, month) };
}

function getPrepaidCoverage(customerId, asOfDate = new Date()) {
  const cid = Number(customerId || 0);
  if (!Number.isFinite(cid) || cid <= 0) {
    return { covered: false, customerId: 0, coverageInvoice: null };
  }
  const customer = db.prepare("SELECT billing_type, customer_type FROM customers WHERE id=?").get(cid);
  if (!customer || String(customer.customer_type || 'existing') === 'survey' || !['prepaid','package'].includes(String(customer.billing_type || 'prepaid'))) {
    return { covered: false, customerId: cid, coverageInvoice: null, notPrepaid: true };
  }
  if (customer.billing_type === 'package') {
    const c=db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
    const s=require('./prepaidPackageService').state(c,asOfDate);
    return {covered:s.active,customerId:cid,packageState:s,notPrepaid:true};
  }
  const period = getJakartaBillingPeriod(asOfDate);
  const coverageInvoice = db.prepare(`
    SELECT id, customer_id, period_month, period_year, status, paid_at
    FROM invoices
    WHERE customer_id = ?
      AND lower(trim(status)) = 'paid'
      AND ((period_year * 100) + period_month) >= ?
    ORDER BY period_year DESC, period_month DESC, id DESC
    LIMIT 1
  `).get(cid, period.key) || null;
  return {
    covered: Boolean(coverageInvoice),
    customerId: cid,
    currentMonth: period.month,
    currentYear: period.year,
    coverageInvoice
  };
}

function getPaymentCoverage(customerId, asOfDate = new Date()) {
  const customer = db.prepare('SELECT id, billing_type, customer_type, status, isolate_day FROM customers WHERE id=?').get(Number(customerId) || 0);
  if (!customer || customer.billing_type !== 'postpaid') return getPrepaidCoverage(customerId, asOfDate);
  if (customer.customer_type === 'survey' || customer.status === 'inactive') {
    return { covered: false, customerId: customer.id, notPrepaid: true };
  }
  const invoices = db.prepare("SELECT * FROM invoices WHERE customer_id=? AND lower(trim(status))='unpaid'").all(customer.id);
  const hasOverdue = invoices.some(invoice => isInvoiceLateForCustomer(invoice, customer, asOfDate));
  const hasPayment = Boolean(db.prepare("SELECT id FROM invoices WHERE customer_id=? AND lower(trim(status))='paid' LIMIT 1").get(customer.id));
  return { covered: hasPayment && !hasOverdue, customerId: customer.id, notPrepaid: true };
}

function countInvoicesForCustomer(customerId) {
  const r = db.prepare('SELECT COUNT(*) as c FROM invoices WHERE customer_id=?').get(customerId);
  return r ? Number(r.c) || 0 : 0;
}

function assignUniqueQrisForInvoice(invoiceId, { force = false, excludeCode = 0 } = {}) {
  const invId = Number(invoiceId || 0);
  if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');

  const current = db.prepare(`
    SELECT id, customer_id, status, amount, qris_unique_code, qris_amount_unique, qris_assigned_at
    FROM invoices
    WHERE id = ?
  `).get(invId);
  if (!current) throw new Error('Tagihan tidak ditemukan');
  if (String(current.status || '').toLowerCase() !== 'unpaid') {
    throw new Error('Hanya tagihan belum bayar yang bisa dibuat kode pembayaran otomatis.');
  }

  const baseAmount = Number(current.amount || 0);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) throw new Error('Nominal tagihan tidak valid');

  const ownerKey = paymentAmountSvc.invoiceOwnerKey(current.customer_id, [invId]);
  const currentExactAmount = Number(current.qris_amount_unique || 0);
  const currentUniqueCode = Number(current.qris_unique_code || 0);
  if (!force && currentExactAmount > 0 && currentUniqueCode > 0 && paymentAmountSvc.isAmountAvailable(currentExactAmount, {
    ownerKey,
    excludeInvoiceId: invId
  })) {
    return getInvoiceById(invId);
  }

  const previousCode = Math.max(0, Number(excludeCode || 0) || 0);
  const update = db.prepare(`
    UPDATE invoices
    SET qris_unique_code = ?, qris_amount_unique = ?, qris_assigned_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  const unique = paymentAmountSvc.allocateUniqueAmount(baseAmount, getSettingsWithCache(), {
    ownerKey,
    excludeInvoiceId: invId,
    excludeCode: previousCode || currentUniqueCode
  });
  update.run(unique.uniqueCode, unique.exactAmount, invId);
  return getInvoiceById(invId);
}

function backfillUniqueQrisForUnpaidInvoices(invoiceIds = []) {
  if (!hasStaticQrisEnabled(getSettingsWithCache())) {
    return {
      assigned: 0,
      failed: [],
      scanned: 0
    };
  }
  const normalizedIds = Array.isArray(invoiceIds)
    ? [...new Set(invoiceIds.map((id) => Number(id || 0)).filter((id) => Number.isFinite(id) && id > 0))]
    : [];
  const targets = normalizedIds.length
    ? normalizedIds
    : db.prepare(`
        SELECT id
        FROM invoices
        WHERE status = 'unpaid'
          AND (qris_amount_unique IS NULL OR qris_amount_unique <= 0 OR qris_unique_code IS NULL OR qris_unique_code <= 0)
        ORDER BY period_year DESC, period_month DESC, id DESC
      `).all().map((row) => Number(row.id || 0)).filter((id) => id > 0);

  let assigned = 0;
  const failed = [];
  for (const id of targets) {
    try {
      assignUniqueQrisForInvoice(id);
      assigned += 1;
    } catch (error) {
      failed.push({ id, error: String(error?.message || error || '') });
    }
  }

  return {
    assigned,
    failed,
    scanned: targets.length
  };
}

/**
 * Hitung nominal tagihan + catatan otomatis (promo siklus & prorata bulan pertama).
 * Promo: pakai promo_price untuk N invoice pertama per pelanggan (promo_cycles), lalu harga normal.
 * Prorata: jika paket mengaktifkan prorate_first_invoice, belum pernah ada invoice,
 *          tanggal pasang (install_date) di bulan/tahun tagihan yang sama → proporsi sisa hari bulan.
 */
function computeInvoiceAmountAndMeta(customer, pkg, periodMonth, periodYear) {
  const price = Number(pkg.price) || 0;
  const promoRaw = pkg.promo_price;
  const promoPrice = promoRaw != null && promoRaw !== '' ? Number(promoRaw) : null;
  const promoCycles = Math.max(0, parseInt(pkg.promo_cycles, 10) || 0);
  const promoUsed = Math.max(0, parseInt(customer.promo_cycles_used, 10) || 0);
  const prorateEnabled = !!pkg.prorate_first_invoice;

  const usePromo = promoPrice != null && Number.isFinite(promoPrice) && promoCycles > 0 && promoUsed < promoCycles;
  let amount = usePromo ? promoPrice : price;

  const priorCount = countInvoicesForCustomer(customer.id);
  const isFirstEverInvoice = priorCount === 0;
  let prorated = false;
  let billableDays = null;
  let dim = null;

  if (prorateEnabled && isFirstEverInvoice && customer.install_date) {
    const inst = parseInstallYMD(String((customer.registration_key ? customer.billing_started_at : customer.install_date) || customer.install_date));
    if (inst && inst.y === periodYear && inst.m === periodMonth) {
      dim = daysInMonth(periodYear, periodMonth);
      billableDays = Math.min(dim, Math.max(1, dim - inst.d + 1));
      amount = Math.round(amount * (billableDays / dim));
      prorated = billableDays < dim;
    }
  }

  const metaParts = [];
  if (usePromo) {
    metaParts.push(`Promo siklus ${promoUsed + 1}/${promoCycles} @ Rp ${Number(promoPrice).toLocaleString('id-ID')}`);
  }
  if (prorated && billableDays != null && dim != null) {
    metaParts.push(`Prorata ${billableDays}/${dim} hari`);
  }
  const discountAmount = resolveCustomerDiscount(customer, amount);
  if (discountAmount > 0) {
    amount = Math.max(0, amount - discountAmount);
    metaParts.push(`Diskon pelanggan Rp ${discountAmount.toLocaleString('id-ID')}`);
  }
  const notesAuto = metaParts.length ? `AUTO: ${metaParts.join(' | ')}` : '';

  return {
    amount: Math.max(0, Math.round(amount)),
    bumpPromo: usePromo,
    notesAuto
  };
}

function resolveCustomerDiscount(customer = {}, baseAmount = 0) {
  const enabled = Number(customer.discount_enabled || 0) === 1;
  if (!enabled) return 0;
  const amount = Math.max(0, Math.round(Number(customer.discount_amount || 0) || 0));
  const cap = Math.max(0, Math.round(Number(baseAmount || 0) || 0));
  return Math.min(amount, cap);
}

function generateMonthlyInvoices(month, year) {
  const customers = db.prepare("SELECT * FROM customers WHERE status = 'active' AND package_id IS NOT NULL AND COALESCE(customer_type,'existing') != 'survey' AND COALESCE(billing_type,'prepaid') = 'prepaid'").all();
  const existing  = db.prepare('SELECT customer_id FROM invoices WHERE period_month=? AND period_year=?').all(month, year);
  const existingIds = new Set(existing.map(e => e.customer_id));
  const brandingSnapshot = currentBrandingSnapshot();
  const insert = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  let created = 0;
  const createdInvoiceIds = [];
  const run = db.transaction(() => {
    for (const c of customers) {
      if (!registrationSafety.canInvoice(c, month, year)) continue;
      if (existingIds.has(c.id)) continue;
      if (isCustomerInstalledInPeriod(c, month, year)) continue;
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(c.package_id);
      if (!pkg) continue;
      const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(c, pkg, month, year);
      const result = insert.run(c.id, month, year, amount, notesAuto, resolveInvoiceDueDay(c, month, year), brandingSnapshot);
      if (bump) bumpPromo.run(c.id);
      createdInvoiceIds.push(result.lastInsertRowid);
      created++;
    }
  });
  run();
  if (createdInvoiceIds.length) {
    backfillUniqueQrisForUnpaidInvoices(createdInvoiceIds);
    createdInvoiceIds.forEach((invoiceId) => pushPortalInvoiceNotification(invoiceId));
  }
  return {
    count: created,
    createdInvoiceIds
  };
}

// Complete every eligible active prepaid account at month start, and prepare
// the next 7 calendar days so reminders for day 1-3 work across month/year boundaries.
function ensureBillingCycleInvoices(fromDate = new Date()) {
  const period = getJakartaBillingPeriod(fromDate);
  const current = generateMonthlyInvoices(period.month, period.year);
  const createdInvoiceIds = [...current.createdInvoiceIds];
  const calendar = new Date(period.year, period.month - 1, period.day, 12);
  for (let lead = 1; lead <= 7; lead++) {
    const result = generateInvoicesDueInDays(lead, calendar);
    createdInvoiceIds.push(...result.createdInvoiceIds);
  }
  return { count: createdInvoiceIds.length, createdInvoiceIds, periodMonth: period.month, periodYear: period.year };
}

function generateInvoicesDueInDays(leadDays = 7, fromDate = new Date()) {
  const safeLeadDays = Math.max(0, parseInt(leadDays, 10) || 0);
  const baseDate = fromDate instanceof Date && !Number.isNaN(fromDate.getTime()) ? fromDate : new Date();
  const dueDate = addCalendarDays(baseDate, safeLeadDays);
  const periodMonth = dueDate.getMonth() + 1;
  const periodYear = dueDate.getFullYear();
  const targetDueDay = dueDate.getDate();

  const customers = db.prepare("SELECT * FROM customers WHERE status = 'active' AND package_id IS NOT NULL AND COALESCE(customer_type,'existing') != 'survey' AND COALESCE(billing_type,'prepaid') = 'prepaid'").all();
  const existing = db.prepare('SELECT customer_id FROM invoices WHERE period_month=? AND period_year=?').all(periodMonth, periodYear);
  const existingIds = new Set(existing.map(e => e.customer_id));
  const brandingSnapshot = currentBrandingSnapshot();
  const insert = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  let created = 0;
  let eligible = 0;
  const createdInvoiceIds = [];

  const run = db.transaction(() => {
    for (const c of customers) {
      if (!registrationSafety.canInvoice(c, periodMonth, periodYear)) continue;
      if (existingIds.has(c.id)) continue;
      if (isCustomerInstalledInPeriod(c, periodMonth, periodYear)) continue;
      const customerDueDay = resolveInvoiceDueDay(c, periodMonth, periodYear);
      if (customerDueDay !== targetDueDay) continue;

      eligible++;
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(c.package_id);
      if (!pkg) continue;
      const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(c, pkg, periodMonth, periodYear);
      const result = insert.run(c.id, periodMonth, periodYear, amount, notesAuto, customerDueDay, brandingSnapshot);
      if (bump) bumpPromo.run(c.id);
      createdInvoiceIds.push(result.lastInsertRowid);
      created++;
    }
  });
  run();

  if (createdInvoiceIds.length) {
    backfillUniqueQrisForUnpaidInvoices(createdInvoiceIds);
    createdInvoiceIds.forEach((invoiceId) => pushPortalInvoiceNotification(invoiceId));
  }

  return {
    count: created,
    eligible,
    createdInvoiceIds,
    leadDays: safeLeadDays,
    periodMonth,
    periodYear,
    dueDay: targetDueDay
  };
}

function generateMissingDueInvoices(fromDate = new Date()) {
  const baseDate = fromDate instanceof Date && !Number.isNaN(fromDate.getTime()) ? fromDate : new Date();
  const jakartaPeriod = getJakartaBillingPeriod(baseDate);
  const periodMonth = jakartaPeriod.month;
  const periodYear = jakartaPeriod.year;
  const dueThroughDay = jakartaPeriod.day;

  const customers = db.prepare("SELECT * FROM customers WHERE status = 'active' AND package_id IS NOT NULL AND COALESCE(customer_type,'existing') != 'survey' AND COALESCE(billing_type,'prepaid') = 'prepaid'").all();
  const existing = db.prepare('SELECT customer_id FROM invoices WHERE period_month=? AND period_year=?').all(periodMonth, periodYear);
  const existingIds = new Set(existing.map((row) => Number(row.customer_id)));
  const brandingSnapshot = currentBrandingSnapshot();
  const insert = db.prepare(`INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  let eligible = 0;
  let created = 0;
  const createdInvoiceIds = [];
  const createdCustomerIds = [];

  const run = db.transaction(() => {
    for (const customer of customers) {
      if (!registrationSafety.canInvoice(customer, periodMonth, periodYear)) continue;
      if (existingIds.has(Number(customer.id))) continue;
      if (isCustomerInstalledInPeriod(customer, periodMonth, periodYear)) continue;
      const customerDueDay = resolveInvoiceDueDay(customer, periodMonth, periodYear);
      if (customerDueDay > dueThroughDay) continue;

      eligible++;
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
      if (!pkg) continue;
      const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(
        customer,
        pkg,
        periodMonth,
        periodYear
      );
      const result = insert.run(
        customer.id,
        periodMonth,
        periodYear,
        amount,
        notesAuto,
        customerDueDay,
        brandingSnapshot
      );
      if (bump) bumpPromo.run(customer.id);
      existingIds.add(Number(customer.id));
      createdInvoiceIds.push(result.lastInsertRowid);
      createdCustomerIds.push(Number(customer.id));
      created++;
    }
  });
  run();

  if (createdInvoiceIds.length) {
    backfillUniqueQrisForUnpaidInvoices(createdInvoiceIds);
    createdInvoiceIds.forEach((invoiceId) => pushPortalInvoiceNotification(invoiceId));
  }

  return {
    count: created,
    eligible,
    createdInvoiceIds,
    createdCustomerIds,
    periodMonth,
    periodYear,
    dueThroughDay
  };
}

function generatePostpaidInvoices(fromDate = new Date()) {
  const current = getJakartaBillingPeriod(fromDate);
  let periodMonth = current.month - 1;
  let periodYear = current.year;
  if (periodMonth < 1) {
    periodMonth = 12;
    periodYear -= 1;
  }
  const periodEnd = `${periodYear}-${String(periodMonth).padStart(2, '0')}-${String(daysInMonth(periodYear, periodMonth)).padStart(2, '0')}`;
  const customers = db.prepare(`
    SELECT * FROM customers
    WHERE status IN ('active', 'suspended')
      AND package_id IS NOT NULL
      AND COALESCE(customer_type, 'existing') != 'survey'
      AND COALESCE(billing_type, 'prepaid') = 'postpaid'
      AND date(COALESCE(billing_started_at, install_date, '2000-01-01')) <= date(?)
  `).all(periodEnd);
  const existing = db.prepare('SELECT customer_id FROM invoices WHERE period_month=? AND period_year=?').all(periodMonth, periodYear);
  const existingIds = new Set(existing.map((row) => Number(row.customer_id)));
  const insert = db.prepare(`
    INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, billing_type_snapshot, due_date, branding_snapshot_json)
    VALUES (?, ?, ?, ?, ?, ?, 'postpaid', ?, ?)
  `);
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used=COALESCE(promo_cycles_used,0)+1 WHERE id=?');
  const createdInvoiceIds = [];
  const brandingSnapshot = currentBrandingSnapshot();

  db.transaction(() => {
    for (const customer of customers) {
      if (!registrationSafety.canInvoice(customer, periodMonth, periodYear)) continue;
      if (existingIds.has(Number(customer.id))) continue;
      if (String(customer.customer_type || '') === 'new' && isCustomerInstalledInPeriod(customer, periodMonth, periodYear)) continue;
      const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
      if (!pkg) continue;
      const calculated = computeInvoiceAmountAndMeta(customer, pkg, periodMonth, periodYear);
      const dueMonthDate = new Date(periodYear, periodMonth, 1);
      const dueMonth = dueMonthDate.getMonth() + 1;
      const dueYear = dueMonthDate.getFullYear();
      const dueDay = getEffectiveBillingDay(customer.isolate_day, dueMonth, dueYear);
      const dueDate = `${dueYear}-${String(dueMonth).padStart(2, '0')}-${String(dueDay).padStart(2, '0')}`;
      const notes = [calculated.notesAuto, 'AUTO: Tagihan pascabayar setelah periode pemakaian'].filter(Boolean).join(' | ');
      const result = insert.run(customer.id, periodMonth, periodYear, calculated.amount, notes, dueDay, dueDate, brandingSnapshot);
      if (calculated.bumpPromo) bumpPromo.run(customer.id);
      createdInvoiceIds.push(Number(result.lastInsertRowid));
      existingIds.add(Number(customer.id));
    }
  })();

  if (createdInvoiceIds.length) {
    backfillUniqueQrisForUnpaidInvoices(createdInvoiceIds);
    createdInvoiceIds.forEach((invoiceId) => pushPortalInvoiceNotification(invoiceId));
  }
  return { count: createdInvoiceIds.length, createdInvoiceIds, periodMonth, periodYear };
}

function generateInvoiceForCustomer(customerId, month, year) {
  const cid = Number(customerId);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');
  if (!registrationSafety.canInvoice(customer, m, y)) return { created: false, skipped: true, reason: 'service-not-started' };

  if(customer.billing_type==='package')return {...require('./prepaidPackageService').createOrder(cid),customerName:customer.name};
  const exists = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
  if (exists) {
    return { created: false, invoiceId: exists.id, customerName: customer.name };
  }

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket pelanggan tidak ditemukan');

  const { amount, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
  const r = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    cid, m, y, amount, notesAuto, resolveInvoiceDueDay(customer, m, y), currentBrandingSnapshot()
  );
  if (bump) {
    db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?').run(cid);
  }
  if (hasStaticQrisEnabled(getSettingsWithCache())) {
    assignUniqueQrisForInvoice(r.lastInsertRowid);
  }
  pushPortalInvoiceNotification(r.lastInsertRowid);
  return { created: true, invoiceId: r.lastInsertRowid, customerName: customer.name };
}

function ensurePortalReactivationInvoice(customerId, atDate = new Date(), options = {}) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid) || cid <= 0) return { created: false, skipped: true, reason: 'invalid-customer' };

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) return { created: false, skipped: true, reason: 'customer-not-found' };
  if (!registrationSafety.canInvoice(customer, atDate.getMonth()+1, atDate.getFullYear(), atDate)) return {created:false, skipped:true, reason:'service-not-started'};
  if (String(customer.customer_type || 'existing') === 'survey') {
    return { created: false, skipped: true, reason: 'survey-customer' };
  }
  if (String(customer.billing_type || 'prepaid') !== 'prepaid') {
    return { created: false, skipped: true, reason: 'not-prepaid' };
  }

  const status = String(customer.status || '').trim().toLowerCase();
  if (!isRecoveryBillingStatus(status)) {
    return { created: false, skipped: true, reason: 'customer-active' };
  }
  if (!customer.package_id) {
    return { created: false, skipped: true, reason: 'missing-package' };
  }

  const date = atDate instanceof Date && !Number.isNaN(atDate.getTime()) ? atDate : new Date();
  const billingPeriod = getJakartaBillingPeriod(date);
  const periodMonth = billingPeriod.month;
  const periodYear = billingPeriod.year;
  const voided = options.voidPrevious === false
    ? { voided: 0, invoiceIds: [] }
    : voidPreviousUnpaidForPrepaidRestart(cid, periodYear, periodMonth, options.actorName || 'Portal', date);

  const existingCurrent = db.prepare(`
    SELECT id, status
    FROM invoices
    WHERE customer_id=? AND period_month=? AND period_year=?
    ORDER BY id DESC
    LIMIT 1
  `).get(cid, periodMonth, periodYear);
  const existingStatus = String(existingCurrent?.status || '').trim().toLowerCase();
  if (existingCurrent && ['unpaid', 'paid'].includes(existingStatus)) {
    return {
      created: false,
      invoiceId: existingCurrent.id,
      reason: existingStatus === 'paid' ? 'current-period-paid' : 'current-period-unpaid',
      voidedMonths: voided.invoiceIds.length,
      voidedInvoiceIds: voided.invoiceIds
    };
  }

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) return { created: false, skipped: true, reason: 'package-not-found' };

  const { amount, bumpPromo, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, periodMonth, periodYear);
  const notes = [notesAuto, 'AUTO: Tagihan aktivasi portal prabayar'].filter(Boolean).join(' | ');
  const r = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    cid,
    periodMonth,
    periodYear,
    amount,
    notes,
    resolveInvoiceDueDay(customer, periodMonth, periodYear),
    currentBrandingSnapshot()
  );
  if (bumpPromo) {
    db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?').run(cid);
  }
  if (hasStaticQrisEnabled(getSettingsWithCache())) {
    assignUniqueQrisForInvoice(r.lastInsertRowid);
  }
  pushPortalInvoiceNotification(r.lastInsertRowid);

  return {
    created: true,
    invoiceId: r.lastInsertRowid,
    customerName: customer.name,
    periodMonth,
    periodYear,
    amount,
    voidedMonths: voided.invoiceIds.length,
    voidedInvoiceIds: voided.invoiceIds
  };
}

function resolvePrepaidRecoveryPaymentTarget(customerId, invoiceIds = [], atDate = new Date(), options = {}) {
  const cid = Number(customerId || 0);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');

  const ids = [...new Set((Array.isArray(invoiceIds) ? invoiceIds : [invoiceIds])
    .map((id) => Number(id || 0))
    .filter((id) => Number.isFinite(id) && id > 0))];
  const requestedInvoices = ids.map((id) => getInvoiceById(id)).filter(Boolean);
  if (requestedInvoices.length !== ids.length || requestedInvoices.some((invoice) => Number(invoice.customer_id) !== cid)) {
    throw new Error('Tagihan tidak sesuai dengan pelanggan.');
  }

  const customer = db.prepare('SELECT id, status, billing_type, customer_type FROM customers WHERE id=?').get(cid);
  if(customer?.billing_type==='package') {
    if(requestedInvoices.some(i=>i.billing_type_snapshot!=='package'))throw Error('Pesanan ini bukan pembelian paket. Muat ulang halaman.');
    return {applies:false,covered:false,redirected:false,customerId:cid,invoices:requestedInvoices,requestedInvoiceIds:ids};
  }
  if (customer && String(customer.billing_type || 'prepaid') === 'postpaid') {
    const oldest = db.prepare(`
      SELECT id FROM invoices
      WHERE customer_id=? AND lower(trim(status))='unpaid'
      ORDER BY period_year ASC, period_month ASC, id ASC LIMIT 1
    `).get(cid);
    const target = oldest ? getInvoiceById(oldest.id) : null;
    const includesOldest = target && ids.includes(Number(target.id));
    return {
      applies: Boolean(target) && !includesOldest,
      covered: false,
      redirected: Boolean(target) && !includesOldest,
      customerId: cid,
      invoices: target && !includesOldest ? [target] : requestedInvoices,
      requestedInvoiceIds: ids,
      targetInvoiceId: target ? Number(target.id) : null,
      postpaidOldest: true
    };
  }
  if (!customer || !isRecoveryBillingStatus(customer.status)) {
    return {
      applies: false,
      covered: false,
      redirected: false,
      customerId: cid,
      invoices: requestedInvoices,
      requestedInvoiceIds: ids
    };
  }

  const coverage = getPrepaidCoverage(cid, atDate);
  if (coverage.covered) {
    return {
      applies: true,
      covered: true,
      redirected: ids.length > 0,
      customerId: cid,
      invoices: [],
      requestedInvoiceIds: ids,
      coverageInvoice: coverage.coverageInvoice
    };
  }

  const ensured = ensurePortalReactivationInvoice(cid, atDate, {
    voidPrevious: false,
    actorName: options.actorName || 'Portal Pembayaran'
  });
  if (ensured.skipped || !ensured.invoiceId) {
    throw new Error('Tagihan periode aktif belum dapat disiapkan.');
  }

  const targetInvoice = getInvoiceById(ensured.invoiceId);
  if (!targetInvoice || String(targetInvoice.status || '').trim().toLowerCase() !== 'unpaid') {
    throw new Error('Tagihan periode aktif sudah berubah. Silakan muat ulang.');
  }

  const redirected = ids.length !== 1 || Number(ids[0]) !== Number(targetInvoice.id);
  return {
    applies: true,
    covered: false,
    redirected,
    customerId: cid,
    invoices: [targetInvoice],
    requestedInvoiceIds: ids,
    targetInvoiceId: Number(targetInvoice.id),
    periodMonth: Number(targetInvoice.period_month),
    periodYear: Number(targetInvoice.period_year),
    created: Boolean(ensured.created)
  };
}

function pushPortalInvoiceNotification(invoiceId) {
  if (process.env.BILLING_DISABLE_NOTIFICATIONS === '1') return null;
  try {
    const invoice = getInvoiceById(invoiceId);
    if (!invoice || !invoice.customer_id) return null;
    const customerSvc = require('./customerService');
    return customerSvc.addPortalNotification(invoice.customer_id, {
      kind: 'invoice',
      tab: 'billing',
      title: `Tagihan baru INV-${invoice.id} tersedia`,
      body: `Periode ${invoice.period_month}/${invoice.period_year} - Rp ${Number(invoice.amount || 0).toLocaleString('id-ID')}`,
      payload: {
        senderName: 'Billing',
        senderRole: 'Tagihan',
        invoiceId: Number(invoice.id || 0) || null
      }
    }, { dedupeWindowMs: 30 * 24 * 60 * 60 * 1000, push: true });
  } catch (_) {
    return null;
  }
}

function queueCustomerPaidNotification(invoiceId, paidByName = 'Admin') {
  if (process.env.BILLING_DISABLE_NOTIFICATIONS === '1') return null;
  try {
    const invoice = db.prepare(`
      SELECT i.id, i.customer_id, i.period_month, i.period_year, i.amount,
             c.name AS customer_name
      FROM invoices i
      LEFT JOIN customers c ON c.id = i.customer_id
      WHERE i.id = ?
    `).get(Number(invoiceId || 0));
    if (!invoice || !invoice.customer_id) return null;
    const customerSvc = require('./customerService');
    return customerSvc.addPortalNotification(invoice.customer_id, {
      kind: 'payment',
      tab: 'billing',
      title: `Pembayaran INV-${invoice.id} lunas`,
      body: `Pembayaran tagihan ${invoice.period_month}/${invoice.period_year} sebesar Rp ${Number(invoice.amount || 0).toLocaleString('id-ID')} sudah diterima.`,
      payload: {
        senderName: 'Billing',
        senderRole: 'Pembayaran',
        source: 'invoice-paid',
        invoiceId: Number(invoice.id || 0) || null,
        paidBy: paidByName || 'Admin'
      }
    }, { dedupeWindowMs: 60 * 1000, push: true });
  } catch (error) {
    logger.warn(`[Billing] Gagal menyiapkan notifikasi lunas pelanggan: ${error.message || String(error)}`);
    return null;
  }
}

function queueAdminPaidNotification(invoiceId, paidByName, notes, actor = null, paymentDate = new Date()) {
  if (process.env.BILLING_DISABLE_NOTIFICATIONS === '1') return;
  try {
    const adminPaymentNotificationSvc = require('./adminPaymentNotificationService');
    Promise.resolve(adminPaymentNotificationSvc.notifyInvoicePaid({
      invoiceId,
      paidByName,
      notes,
      actor,
      paymentDate
    })).catch((error) => {
      logger.warn(`[Billing] Notifikasi admin pembayaran lunas gagal: ${error.message || String(error)}`);
    });
  } catch (error) {
    logger.warn(`[Billing] Gagal menyiapkan notifikasi admin pembayaran lunas: ${error.message || String(error)}`);
  }
}

function payInvoiceForCustomerPeriod(customerId, month, year, paidByName, notes, payment = {}) {
  const cid = Number(customerId);
  const m = Number(month);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(m) || m < 1 || m > 12) throw new Error('Bulan tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare('SELECT id, name FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  if(db.prepare('SELECT billing_type FROM customers WHERE id=?').get(cid)?.billing_type==='package')throw Error('Gunakan pesanan isi paket, bukan pilihan pembayaran bulan kalender.');
  const inv = db.prepare('SELECT id, status FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, m, y);
  if (inv && inv.status === 'paid') {
    return { created: false, paid: false, alreadyPaid: true, invoiceId: inv.id, customerName: customer.name };
  }

  const actor = payment.actor || null;
  const destination = financialAccountSvc.resolvePaymentDestination({ ...payment, actor, paid_by_name: paidByName });
  const ensure = generateInvoiceForCustomer(cid, m, y);
  markAsPaid(ensure.invoiceId, paidByName, notes, actor, destination);
  return { created: ensure.created, paid: true, alreadyPaid: false, invoiceId: ensure.invoiceId, customerName: ensure.customerName };
}

function voidPreviousUnpaidForPrepaidRestart(customerId, year, month, paidByName = 'Admin', paymentDate = new Date()) {
  const cid = Number(customerId || 0);
  const y = Number(year || 0);
  const m = Number(month || 0);
  if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(y) || !Number.isFinite(m)) {
    return { voided: 0, invoiceIds: [] };
  }

  const customer = db.prepare('SELECT id FROM customers WHERE id=?').get(cid);
  if (!customer) return { voided: 0, invoiceIds: [] };

  const cutoff = invoicePeriodKey(y, m);
  const rows = db.prepare(`
    SELECT id, period_month, period_year, notes
    FROM invoices
    WHERE customer_id = ?
      AND lower(trim(status)) = 'unpaid'
      AND ((period_year * 100) + period_month) < ?
    ORDER BY period_year ASC, period_month ASC, id ASC
  `).all(cid, cutoff);
  if (!rows.length) return { voided: 0, invoiceIds: [] };

  const noteSuffix = `AUTO: Hangus prabayar karena pelanggan mulai bayar periode ${String(m).padStart(2, '0')}/${y} (${paidByName || 'Admin'})`;
  const update = db.prepare(`
    UPDATE invoices
    SET status='void',
        paid_at=NULL,
        paid_by_name=?,
        notes=trim(COALESCE(NULLIF(notes, ''), '') || CASE WHEN COALESCE(NULLIF(notes, ''), '') = '' THEN '' ELSE ' | ' END || ?)
    WHERE id=?
      AND lower(trim(status))='unpaid'
  `);
  const run = db.transaction(() => {
    for (const row of rows) {
      update.run(paidByName || 'Admin', noteSuffix, row.id);
      bookkeepingSvc.removeInvoiceIncomeEntry(row.id);
    }
  });
  run();

  return { voided: rows.length, invoiceIds: rows.map((row) => row.id), paymentDate };
}

function reconcilePrepaidCoverage(customerId, asOfDate = new Date(), actorName = 'Sistem') {
  const coverage = getPrepaidCoverage(customerId, asOfDate);
  if (coverage.notPrepaid) return { ...coverage, voided: 0, voidedInvoiceIds: [] };
  if (!coverage.covered || !coverage.coverageInvoice) {
    return { ...coverage, voided: 0, voidedInvoiceIds: [] };
  }
  const invoice = coverage.coverageInvoice;
  const result = voidPreviousUnpaidForPrepaidRestart(
    customerId,
    invoice.period_year,
    invoice.period_month,
    actorName,
    asOfDate
  );
  return {
    ...coverage,
    voided: Number(result.voided || 0),
    voidedInvoiceIds: Array.isArray(result.invoiceIds) ? result.invoiceIds : []
  };
}

function payInvoicesForCustomerMonths(customerId, year, months, paidByName, notes, payment = {}) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const rawMonths = Array.isArray(months) ? months : (months == null ? [] : [months]);
  const selectedMonths = [...new Set(rawMonths.map(m => parseInt(m)).filter(m => Number.isFinite(m) && m >= 1 && m <= 12))].sort((a, b) => a - b);
  if (selectedMonths.length === 0) throw new Error('Pilih minimal 1 bulan');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket pelanggan tidak ditemukan');

  const selectInv = db.prepare('SELECT id, status, amount, due_day_snapshot, period_month, period_year FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1');
  const brandingSnapshot = currentBrandingSnapshot();
  const insertInv = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const bumpPromo = db.prepare('UPDATE customers SET promo_cycles_used = COALESCE(promo_cycles_used,0) + 1 WHERE id=?');
  const actor = payment.actor || null;
  const destination = financialAccountSvc.resolvePaymentDestination({ ...payment, actor, paid_by_name: paidByName });
  const financialAccountId = destination.financial_account_id;
  const paymentChannel = destination.payment_channel;
  const paymentProvider = destination.payment_provider;
  const payInv = db.prepare(`
    UPDATE invoices
    SET status='paid', paid_at=CURRENT_TIMESTAMP, paid_by_name=?, notes=?,
        financial_account_id=?, payment_channel=?, payment_provider=?
    WHERE id=?
  `);

  const summary = {
    customerName: customer.name,
    year: y,
    paidMonths: [],
    alreadyPaidMonths: [],
    createdMonths: [],
    voidedMonths: 0,
    voidedInvoiceIds: [],
    paidInvoices: [],
    totalAmount: 0,
    totalMonths: 0
  };
  const paymentDate = new Date();
  if(customer.billing_type==='package')throw Error('Untuk isi paket, gunakan Buat pesanan paket lalu bayar pesanan tersebut, bukan pembayaran bulan kalender.');
  const isPrepaidCustomer = String(customer.billing_type || 'prepaid') === 'prepaid';
  const paidInvoiceIds = [];
  let earliestPaidPeriod = null;
  const run = db.transaction(() => {
    for (const m of selectedMonths) {
      const inv = selectInv.get(cid, m, y);
      if (inv && inv.status === 'paid') {
        summary.alreadyPaidMonths.push(m);
        continue;
      }
      let invoiceId = inv ? inv.id : null;
      let amount = inv ? Number(inv.amount) : 0;
      if (!invoiceId) {
        const { amount: computed, bumpPromo: bump, notesAuto } = computeInvoiceAmountAndMeta(customer, pkg, m, y);
        const r = insertInv.run(cid, m, y, computed, notesAuto, resolveInvoiceDueDay(customer, m, y), brandingSnapshot);
        invoiceId = r.lastInsertRowid;
        summary.createdMonths.push(m);
        amount = computed;
        if (bump) bumpPromo.run(cid);
      }
      payInv.run(paidByName || 'Admin', notes || '', financialAccountId, paymentChannel, paymentProvider, invoiceId);
      bookkeepingSvc.upsertInvoiceIncomeEntry(invoiceId, paidByName || 'Admin', paymentDate.toISOString(), actor, destination);
      paidInvoiceIds.push(invoiceId);
      summary.paidMonths.push(m);
      summary.totalAmount += (Number.isFinite(amount) ? amount : 0);
      summary.totalMonths += 1;
      const key = invoicePeriodKey(y, m);
      earliestPaidPeriod = earliestPaidPeriod == null ? key : Math.min(earliestPaidPeriod, key);
    }
  });
  run();

  if (isPrepaidCustomer && earliestPaidPeriod != null && summary.totalMonths > 0) {
    const firstPaidMonth = earliestPaidPeriod % 100;
    const firstPaidYear = Math.floor(earliestPaidPeriod / 100);
    const voided = voidPreviousUnpaidForPrepaidRestart(cid, firstPaidYear, firstPaidMonth, paidByName, paymentDate);
    summary.voidedMonths = voided.invoiceIds.length;
    summary.voidedInvoiceIds = voided.invoiceIds;
  }

  for (const invoiceId of paidInvoiceIds) {
    salesIncentiveSvc.earnForPaidInvoice(invoiceId);
    queueAdminPaidNotification(invoiceId, paidByName || 'Admin', notes || '', actor, paymentDate);
    enqueuePaymentServiceWorkflow(invoiceId, {
      paidBy: paidByName || 'Admin',
      paymentChannel,
      paymentProvider,
      triggerType: 'bulk_payment'
    });
  }

  summary.paidInvoices = paidInvoiceIds
    .map((invoiceId) => getInvoiceById(invoiceId))
    .filter(Boolean);

  return summary;
}

function getPaidMonthsForCustomerYear(customerId, year) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');
  const rows = db.prepare(`
    SELECT period_month
    FROM invoices
    WHERE customer_id=? AND period_year=? AND lower(trim(status))='paid'
    ORDER BY period_month ASC
  `).all(cid, y);
  return rows.map(r => r.period_month);
}

function getCustomerBillingYearSummary(customerId, year) {
  const cid = Number(customerId);
  const y = Number(year);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
  if (!Number.isFinite(y) || y < 2000 || y > 3000) throw new Error('Tahun tidak valid');

  const customer = db.prepare(`
    SELECT c.id, c.name, c.discount_enabled, c.discount_amount, p.price as package_price
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE c.id=?
  `).get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  const packagePrice = Math.max(0, Math.round(Number(customer.package_price || 0) || 0) - resolveCustomerDiscount(customer, customer.package_price || 0));

  const invoices = db.prepare(`
    SELECT
      id,
      period_month as month,
      period_month,
      period_year,
      status,
      amount,
      paid_at,
      due_day_snapshot,
      notes
    FROM invoices
    WHERE customer_id=? AND period_year=?
    ORDER BY period_month ASC, id ASC
  `).all(cid, y);

  return {
    customerId: customer.id,
    customerName: customer.name,
    year: y,
    packagePrice,
    invoices
  };
}

const ONLINE_INVOICE_ACTORS = new Set(['tripay', 'midtrans', 'xendit', 'duitku', 'qris static', 'qris', 'online', 'dana', 'brimo']);
const AUTO_ONLINE_INVOICE_ACTORS = new Set(['tripay', 'midtrans', 'xendit', 'duitku', 'qris static', 'qris', 'online']);

function isManualTransferInvoice(paidBy = '', notes = '') {
  const actor = String(paidBy || '').trim().toLowerCase();
  const memo = String(notes || '').trim().toLowerCase();
  if (/^(transfer|bank)(\s|$)/.test(actor)) return true;
  return /\b(transfer manual|transfer bank|via transfer|rekening bank|bank bri|bank bca|bank bni|bank mandiri)\b/.test(`${actor} ${memo}`);
}

function getInvoicePaymentReceiver(invoice = {}) {
  const paidBy=String(invoice.paid_by_name||'').trim().toLowerCase();
  if(invoice.has_agent_payment || /^(agent|agen)\b/.test(paidBy))return 'agent';
  const actor=String(invoice.payment_actor_type||'').trim().toLowerCase();
  const prefix=/^(admin|kasir|kolektor|teknisi|sales|agent|agen)(?:\b|:)/.exec(paidBy)?.[1];
  if(prefix)return {admin:'admin',kasir:'cashier',kolektor:'collector',teknisi:'technician',sales:'sales',agent:'agent',agen:'agent'}[prefix];
  if(['admin','cashier','collector','technician','sales','agent'].includes(actor))return actor;
  if(actor==='system' || /^(tripay|doku|midtrans|xendit|duitku|qris|brimo|online)(?:\b|:)/.test(paidBy))return 'system';
  return 'other';
}

function normalizeInvoicePaymentChannel(invoice = {}) {
  if(String(invoice.status||'').trim().toLowerCase()!=='paid')return {channel:'unpaid',label:'Belum dibayar'};
  const raw=String(invoice.payment_channel||'').trim().toLowerCase();
  const actor=String(invoice.paid_by_name||'').trim().toLowerCase();
  const account=String(invoice.financial_account_code||'').trim();
  let source=require('./paymentChannelPolicy').classifyInvoice(invoice);
  if(invoice.has_agent_payment || /^(agent|agen)\b/.test(actor))source='partner';
  // Structured method and account records take priority over a recipient's name or a previously generated payment link.
  const structured=['cash','bank_transfer','payment_gateway','bank','transfer'].includes(raw)||Boolean(account);
  if(!structured && source!=='partner') {
    if(invoice.payment_gateway && /webhook|otomatis via/i.test(invoice.notes||''))source='payment_gateway';
    else if(isManualTransferInvoice(invoice.paid_by_name,invoice.notes))source='bank_transfer';
  }
  const channel={cash:'cash',bank_transfer:'transfer',payment_gateway:'online',partner:'agent'}[source]||'cash';
  const provider=String(invoice.payment_provider||invoice.payment_gateway||'').trim();
  const label={cash:'Tunai',transfer:'Transfer / QRIS statis',online:'Online / payment gateway',agent:'Saldo agen'}[channel];
  return {channel,label:channel==='online' && provider ? label+' · '+provider.toUpperCase() : label};
}

function invoiceMatchesPaymentReceiver(invoice = {}, receivedBy = 'all') {
  const wanted=String(receivedBy||'all').trim().toLowerCase();
  if(wanted==='all')return true;
  if(String(invoice.status||'').trim().toLowerCase()!=='paid')return false;
  const receiver=getInvoicePaymentReceiver(invoice);
  return wanted==='staff' ? ['admin','cashier','collector','technician','sales'].includes(receiver) : receiver===wanted;
}

function invoiceMatchesPaymentChannel(invoice = {}, payChannel = 'all') {
  const wanted=String(payChannel||'all').trim().toLowerCase();
  if(wanted==='all')return true;
  if(['staff','admin','cashier','collector','technician','sales','system','other'].includes(wanted))return invoiceMatchesPaymentReceiver(invoice,wanted);
  return normalizeInvoicePaymentChannel(invoice).channel===({bank_transfer:'transfer',payment_gateway:'online',partner:'agent',agent_balance:'agent'}[wanted]||wanted);
}

function getInvoicePaymentBreakdown(invoices = []) {
  const result=Object.fromEntries(['cash','transfer','online','agent','total'].map(key=>[key,{count:0,amount:0}]));
  for(const invoice of invoices) {
    if(String(invoice.status||'').trim().toLowerCase()!=='paid')continue;
    const key=normalizeInvoicePaymentChannel(invoice).channel;
    const amount=Number(invoice.amount||0);
    result[key].count++;result[key].amount+=amount;
    result.total.count++;result.total.amount+=amount;
  }
  return result;
}

function isInvoicePaymentOnline(invoice = {}) {
  const paidBy = String(invoice.paid_by_name || '').trim().toLowerCase();
  const gateway = String(invoice.payment_gateway || '').trim();
  const notes = String(invoice.notes || '').trim().toLowerCase();
  return Boolean(
    gateway ||
    String(invoice.payment_order_id || '').trim() ||
    String(invoice.payment_reference || '').trim() ||
    Number(invoice.qris_paid_notif_id || 0) > 0 ||
    AUTO_ONLINE_INVOICE_ACTORS.has(paidBy) ||
    notes.includes('webhook') ||
    notes.includes('otomatis via')
  );
}

function canCancelPaidInvoice(invoice = {}) {
  return String(invoice.status || '').trim().toLowerCase() === 'paid' && !isInvoicePaymentOnline(invoice);
}

function getInvoiceDueSortTime(invoice = {}) {
  const dueAt = getInvoiceDueDate(invoice, invoice.due_day_snapshot || 10);
  return dueAt ? dueAt.getTime() : 0;
}

function sortInvoiceRows(rows = [], sort = 'smart', today = new Date(), statusScope = 'all') {
  const normalizedSort = String(sort || 'smart').trim().toLowerCase();
  const normalizedStatusScope = String(statusScope || 'all').trim().toLowerCase();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const compareName = (a, b) => String(a.customer_name || '').localeCompare(String(b.customer_name || ''), 'id', { sensitivity: 'base' });
  const comparePeriodDesc = (a, b) =>
    (Number(b.period_year || 0) - Number(a.period_year || 0)) ||
    (Number(b.period_month || 0) - Number(a.period_month || 0)) ||
    compareName(a, b) ||
    (Number(b.id || 0) - Number(a.id || 0));

  return rows.slice().sort((a, b) => {
    if (normalizedSort === 'name') return compareName(a, b) || comparePeriodDesc(a, b);
    if (normalizedSort === 'paid_latest') {
      return (new Date(b.paid_at || 0).getTime() - new Date(a.paid_at || 0).getTime()) ||
        (Number(b.id || 0) - Number(a.id || 0));
    }
    if (normalizedSort === 'due_latest') {
      return (getInvoiceDueSortTime(b) - getInvoiceDueSortTime(a)) ||
        compareName(a, b) ||
        (Number(b.id || 0) - Number(a.id || 0));
    }
    if (normalizedSort === 'due_today') {
      const aDue = getInvoiceDueSortTime(a);
      const bDue = getInvoiceDueSortTime(b);
      const aToday = aDue >= todayStart && aDue < todayStart + 86400000 ? 0 : 1;
      const bToday = bDue >= todayStart && bDue < todayStart + 86400000 ? 0 : 1;
      return (aToday - bToday) || (aDue - bDue) || compareName(a, b);
    }

    const statusWeight = (row) => {
      const status = String(row.status || '').toLowerCase();
      if (status === 'paid') return 3;
      const due = getInvoiceDueSortTime(row);
      if (due >= todayStart && due < todayStart + 86400000) return 0;
      if (due < todayStart) return 1;
      return 2;
    };
    if (normalizedStatusScope === 'all' || !normalizedStatusScope) {
      const periodDiff =
        (Number(b.period_year || 0) - Number(a.period_year || 0)) ||
        (Number(b.period_month || 0) - Number(a.period_month || 0));
      if (periodDiff) return periodDiff;
    }
    return (statusWeight(a) - statusWeight(b)) ||
      (getInvoiceDueSortTime(a) - getInvoiceDueSortTime(b)) ||
      comparePeriodDesc(a, b);
  });
}

function getAllInvoices({ month, year, status, search, limit = 300, sort = 'smart', payChannel = 'all', receivedBy = 'all', periodBasis = 'invoice', today = new Date() } = {}) {
  let q = `
    SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.genieacs_tag, c.pppoe_username,
           c.connection_type, c.static_ip, c.mac_address, c.hotspot_username, c.hotspot_profile,
           c.status as customer_status, c.isolation_hold_mode, c.isolation_hold_until,
           c.isolation_hold_reason, c.isolation_hold_created_by, p.name as package_name,
           fa.code AS financial_account_code,fa.name AS financial_account_name,pa.actor_type AS payment_actor_type,
           EXISTS(SELECT 1 FROM agent_transactions atx WHERE atx.invoice_id=i.id AND atx.type='invoice_payment') AS has_agent_payment
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN financial_accounts fa ON fa.id=i.financial_account_id
    LEFT JOIN audit_trail pa ON pa.id=(SELECT id FROM audit_trail
      WHERE entity_type='invoice' AND entity_id=CAST(i.id AS TEXT) AND action='MARK_INVOICE_PAID' ORDER BY id DESC LIMIT 1)
    WHERE 1=1
  `;
  const params = [];
  if(periodBasis==='paid')q+=" AND lower(trim(i.status))='paid'";
  if (month) { q+=periodBasis==='paid' ? " AND CAST(strftime('%m',i.paid_at,'+7 hours') AS INTEGER)=?" : ' AND i.period_month=?';params.push(parseInt(month)); }
  if (year) { q+=periodBasis==='paid' ? " AND CAST(strftime('%Y',i.paid_at,'+7 hours') AS INTEGER)=?" : ' AND i.period_year=?';params.push(parseInt(year)); }
  if (status && status !== 'all') { q += ' AND lower(trim(i.status))=?'; params.push(String(status).trim().toLowerCase()); }
  if (search) {
    const invoiceSearchId = (() => {
      const raw = String(search || '').trim();
      const invMatch = raw.match(/^inv[\s-]*(\d+)$/i) || raw.match(/^#?(\d+)$/);
      return invMatch ? Number(invMatch[1] || 0) : 0;
    })();
    q += ' AND (c.name LIKE ? OR c.customer_code LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR c.genieacs_tag LIKE ? OR c.pppoe_username LIKE ? OR c.hotspot_username LIKE ? OR c.mac_address LIKE ? OR c.static_ip LIKE ? OR (? > 0 AND i.id = ?))';
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s, s, s, s, invoiceSearchId, invoiceSearchId);
  }
  q += ` ORDER BY i.period_year DESC, i.period_month DESC, c.name ASC`;
  let rows = db.prepare(q).all(...params).map((row) => {
    const payment = normalizeInvoicePaymentChannel(row);
    return {
      ...row,
      payment_channel_category: payment.channel,
      payment_receiver: getInvoicePaymentReceiver(row),
      payment_channel_label: payment.label,
      can_cancel_paid: canCancelPaidInvoice(row),
      due_sort_time: getInvoiceDueSortTime(row)
    };
  });

  rows = rows.filter((row) => invoiceMatchesPaymentChannel(row, payChannel) && invoiceMatchesPaymentReceiver(row, receivedBy));
  rows = sortInvoiceRows(rows, sort, today instanceof Date ? today : new Date(today || Date.now()), status || 'all');

  const safeLimit = parseInt(limit, 10);
  if (Number.isFinite(safeLimit) && safeLimit > 0) {
    rows = rows.slice(0, safeLimit);
  }
  return rows;
}

function getInvoiceById(id) {
  return db.prepare(`
    SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.address, c.genieacs_tag,
           p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE i.id = ?
  `).get(id);
}

function markAsPaid(invoiceId, paidByName, notes, actor = null, payment = {}) {
  const invId = Number(invoiceId || 0);
  if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');
  const paymentDate = new Date();
  const paidBy = paidByName || 'Admin';
  const paymentNotes = notes || '';
  const commitPayment = db.transaction(() => {
    const invoice = db.prepare(`
      SELECT id, customer_id, period_month, period_year, amount, status, due_day_snapshot,
             qris_unique_code, qris_amount_unique,
             COALESCE(billing_type_snapshot, 'prepaid') AS billing_type_snapshot,package_promo_applied
      FROM invoices
      WHERE id=?
    `).get(invId);
    if (!invoice) throw new Error('Tagihan tidak ditemukan');
    if (String(invoice.status || '').trim().toLowerCase() === 'paid') {
      return { invoice, changes: 0, alreadyPaid: true };
    }
    const destination = financialAccountSvc.resolvePaymentDestination({
      ...payment,
      actor,
      paid_by_name: paidBy,
      invoice
    });

    const customer = db.prepare('SELECT id, status, billing_type, customer_type FROM customers WHERE id=?').get(invoice.customer_id);
    const update = db.prepare(`
      UPDATE invoices
      SET status='paid', paid_at=CURRENT_TIMESTAMP, paid_by_name=?, notes=?,
          financial_account_id=?, payment_channel=?, payment_provider=?
      WHERE id=? AND lower(trim(status)) <> 'paid'
    `).run(paidBy, paymentNotes, destination.financial_account_id, destination.payment_channel, destination.payment_provider, invId);
    if (update.changes !== 1) {
      const current = db.prepare('SELECT status FROM invoices WHERE id=?').get(invId);
      if (String(current?.status || '').trim().toLowerCase() === 'paid') {
        return { invoice, changes: 0, alreadyPaid: true };
      }
      throw new Error('Status tagihan gagal disimpan sebagai lunas');
    }

    if(invoice.billing_type_snapshot==='package') {
      if(invoice.package_promo_applied)db.prepare('UPDATE customers SET promo_cycles_used=COALESCE(promo_cycles_used,0)+1 WHERE id=?').run(invoice.customer_id);
      require('./prepaidPackageService').applyPayment(invId,paymentDate);
    }
    const isPrepaid = String(invoice.billing_type_snapshot || customer?.billing_type || 'prepaid') === 'prepaid';
    if (isPrepaid) {
      voidPreviousUnpaidForPrepaidRestart(
        invoice.customer_id,
        invoice.period_year,
        invoice.period_month,
        paidBy,
        paymentDate
      );
      // Tanggal siklus mengikuti aktivasi jaringan yang berhasil, bukan waktu pembayaran.
    }
    bookkeepingSvc.upsertInvoiceIncomeEntry(invId, paidBy, paymentDate.toISOString(), actor, {
      financial_account_id: destination.financial_account_id,
      payment_channel: destination.payment_channel,
      payment_provider: destination.payment_provider
    });
    salesIncentiveSvc.earnForPaidInvoice(invId);
    return { invoice, changes: 1, alreadyPaid: false, destination };
  });

  const outcome = commitPayment();
  if (outcome.changes === 1) {
    queueAdminPaidNotification(invId, paidBy, paymentNotes, actor, paymentDate);
    queueCustomerPaidNotification(invId, paidBy);
    enqueuePaymentServiceWorkflow(invId, {
      paidBy,
      paymentChannel: outcome.destination?.payment_channel || '',
      paymentProvider: outcome.destination?.payment_provider || '',
      triggerType: 'payment'
    });
  }

  // Catat audit trail jika berhasil
  if (outcome.changes === 1 && actor) {
    const invoice = outcome.invoice;
    if (invoice) {
      auditTrail.logAuditTrail({
        action: 'MARK_INVOICE_PAID',
        entity_type: 'invoice',
        entity_id: String(invId),
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          customer_id: invoice.customer_id,
          period: `${invoice.period_month}/${invoice.period_year}`,
          amount: invoice.amount,
          paid_by: paidBy,
          financial_account_id: outcome.destination?.financial_account_id || null,
          financial_account_name: outcome.destination?.financial_account_name || '',
          payment_channel: outcome.destination?.payment_channel || '',
          payment_provider: outcome.destination?.payment_provider || '',
          notes: paymentNotes
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }
  }

  return { changes: outcome.changes, alreadyPaid: outcome.alreadyPaid };
}

function markAsUnpaid(invoiceId, actor = null) {
  const invId = Number(invoiceId || 0);
  if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');
  const invoice = db.prepare(`
    SELECT id, customer_id, period_month, period_year, amount, status, paid_by_name, notes,
           payment_gateway, payment_order_id, payment_reference, qris_paid_notif_id
    FROM invoices
    WHERE id=?
  `).get(invId);
  if (!invoice) throw new Error('Tagihan tidak ditemukan');
  if (String(invoice.status || '').trim().toLowerCase() !== 'paid') {
    throw new Error('Hanya tagihan yang sudah lunas yang bisa dibatalkan.');
  }
  const packageGrant=db.prepare('SELECT package_expires_at FROM invoices WHERE id=?').get(invId);
  if(packageGrant?.package_expires_at && db.prepare("SELECT id FROM invoices WHERE customer_id=? AND status='paid' AND package_expires_at>? LIMIT 1").get(invoice.customer_id,packageGrant.package_expires_at))throw Error('Batalkan pembelian paket yang paling baru terlebih dahulu agar masa aktif tidak keliru.');
  if (!canCancelPaidInvoice(invoice)) {
    throw new Error('Pembayaran online otomatis tidak bisa dibatalkan dari menu ini.');
  }
  const settlementItem = db.prepare(`
    SELECT r.status, r.request_code
    FROM cash_settlement_request_items ri
    JOIN cash_settlement_requests r ON r.id = ri.request_id
    WHERE ri.invoice_id = ? AND r.status IN ('pending', 'approved')
    ORDER BY r.id DESC LIMIT 1
  `).get(invId);
  if (settlementItem) {
    throw new Error(settlementItem.status === 'pending'
      ? `Pembayaran sedang masuk pengajuan ${settlementItem.request_code}. Batalkan atau tolak pengajuan terlebih dahulu.`
      : `Pembayaran sudah masuk setoran ${settlementItem.request_code}. Balikkan setoran terlebih dahulu sebelum membatalkan pelunasan.`);
  }
  const historicalReconciliation = db.prepare(`
    SELECT r.reconciliation_code
    FROM cash_settlement_reconciliation_items ri
    JOIN cash_settlement_reconciliations r ON r.id = ri.reconciliation_id
    WHERE ri.invoice_id = ?
    ORDER BY r.id DESC LIMIT 1
  `).get(invId);
  if (historicalReconciliation) {
    throw new Error(`Pembayaran sudah tercatat dalam ${historicalReconciliation.reconciliation_code}. Koreksi rekonsiliasi terlebih dahulu sebelum membatalkan pelunasan.`);
  }

  const result = db.prepare(`
    UPDATE invoices
    SET status='unpaid', paid_at=NULL, paid_by_name='', notes='',package_started_at=NULL,package_expires_at=NULL,package_anchor_day=NULL,
        financial_account_id=NULL, payment_channel='', payment_provider=''
    WHERE id=?
  `).run(invId);
  if (result.changes > 0) bookkeepingSvc.removeInvoiceIncomeEntry(invoiceId);
  if (result.changes > 0 && actor) {
    auditTrail.logAuditTrail({
      action: 'CANCEL_INVOICE_PAID',
      entity_type: 'invoice',
      entity_id: String(invId),
      actor_type: actor.type || 'admin',
      actor_id: actor.id || null,
      actor_name: actor.name || null,
      details: {
        customer_id: invoice.customer_id,
        period: `${invoice.period_month}/${invoice.period_year}`,
        amount: invoice.amount,
        previous_paid_by: invoice.paid_by_name || ''
      },
      ip_address: actor.ip || null,
      user_agent: actor.userAgent || null
    });
  }
  return result;
}

function deleteInvoice(id, actor = null) {
  const invoice = db.prepare('SELECT id, customer_id, period_month, period_year, amount FROM invoices WHERE id=?').get(id);
  if(db.prepare('SELECT package_expires_at FROM invoices WHERE id=?').get(id)?.package_expires_at)throw Error('Pembelian ini memiliki masa aktif. Batalkan pembayaran dengan prosedur koreksi terlebih dahulu.');
  const result = db.prepare('DELETE FROM invoices WHERE id=?').run(id);

  // Catat audit trail jika berhasil
  if (result.changes > 0 && actor && invoice) {
    auditTrail.logAuditTrail({
      action: 'DELETE_INVOICE',
      entity_type: 'invoice',
      entity_id: String(id),
      actor_type: actor.type || 'unknown',
      actor_id: actor.id || null,
      actor_name: actor.name || null,
      details: {
        customer_id: invoice.customer_id,
        period: `${invoice.period_month}/${invoice.period_year}`,
        amount: invoice.amount
      },
      ip_address: actor.ip || null,
      user_agent: actor.userAgent || null
    });
  }

  return result;
}

function getInvoiceSummary(month, year) {
  const total  = db.prepare('SELECT COUNT(*) as count, SUM(amount) as total FROM invoices WHERE period_month=? AND period_year=?').get(month, year);
  const paid   = db.prepare("SELECT COUNT(*) as count, SUM(amount) as total FROM invoices WHERE period_month=? AND period_year=? AND status='paid'").get(month, year);
  const unpaid = db.prepare("SELECT COUNT(*) as count, SUM(amount) as total FROM invoices WHERE period_month=? AND period_year=? AND status='unpaid' AND billing_type_snapshot<>'package'").get(month, year);
  return { total, paid, unpaid };
}

function getMonthlyRevenue(year) {
  const rows = db.prepare(`
    SELECT i.id, i.period_month, i.period_year, i.amount, i.status, i.paid_at, i.due_day_snapshot,i.billing_type_snapshot,
           c.isolate_day
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE i.period_year=?
    ORDER BY i.period_month ASC, i.id ASC
  `).all(year);

  const monthlyMap = new Map();
  for (let month = 1; month <= 12; month++) {
    monthlyMap.set(month, {
      month,
      revenue: 0,
      paid_amount: 0,
      unpaid_amount: 0,
      total_invoices: 0,
      paid_count: 0,
      unpaid_count: 0,
      ontime_paid_count: 0,
      ontime_paid_amount: 0,
      late_paid_count: 0,
      late_paid_amount: 0
    });
  }

  for (const row of rows) {
    const month = Number(row.period_month || 0);
    if (!monthlyMap.has(month)) continue;
    if(row.billing_type_snapshot==='package' && row.status!=='paid')continue;
    const bucket = monthlyMap.get(month);
    const amount = Number(row.amount || 0) || 0;
    bucket.total_invoices += 1;
    if (String(row.status || '').toLowerCase() === 'paid') {
      bucket.revenue += amount;
      bucket.paid_amount += amount;
      bucket.paid_count += 1;
      const dueAt = getInvoiceDueDate(row, row.isolate_day);
      const paidAt = row.paid_at ? new Date(row.paid_at) : null;
      const isLate = row.billing_type_snapshot!=='package' && dueAt && paidAt ? paidAt.getTime() > dueAt.getTime() : false;
      if (isLate) {
        bucket.late_paid_count += 1;
        bucket.late_paid_amount += amount;
      } else {
        bucket.ontime_paid_count += 1;
        bucket.ontime_paid_amount += amount;
      }
    } else if (String(row.status || '').toLowerCase() === 'unpaid') {
      bucket.unpaid_amount += amount;
      bucket.unpaid_count += 1;
    }
  }

  return Array.from(monthlyMap.values()).filter((item) =>
    item.total_invoices > 0 || item.paid_amount > 0 || item.unpaid_amount > 0
  );
}

function getDashboardStats() {
  const now = new Date();
  const m = now.getMonth() + 1;
  const y = now.getFullYear();
  const totalRevenue  = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE status='paid'").get();
  const thisMonth     = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE status='paid' AND period_month=? AND period_year=?").get(m, y);
  const pendingAmount = db.prepare("SELECT SUM(amount) as t FROM invoices WHERE status='unpaid' AND billing_type_snapshot<>'package'").get();
  const unpaidCount   = db.prepare("SELECT COUNT(*) as c FROM invoices WHERE status='unpaid' AND billing_type_snapshot<>'package'").get();
  return {
    totalRevenue:  totalRevenue.t  || 0,
    thisMonth:     thisMonth.t     || 0,
    pendingAmount: pendingAmount.t || 0,
    unpaidCount:   unpaidCount.c   || 0,
  };
}

function getRecentPayments(limit = 8) {
  return db.prepare(`
    SELECT i.*, c.name as customer_name FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    WHERE i.status='paid' ORDER BY i.paid_at DESC LIMIT ?
  `).all(limit);
}

function computeInvoiceTaxBreakdown(amount, pkg = {}) {
  const nominalInvoice = Math.max(0, Number(amount || 0) || 0);
  const includePpn = Number(pkg.include_ppn || 0) === 1;
  const ppnPercent = includePpn ? Math.max(0, Number(pkg.ppn_percent || 0) || 0) : 0;

  if (!includePpn || ppnPercent <= 0) {
    return {
      saleAmount: nominalInvoice,
      ppnAmount: 0,
      nominalInvoice
    };
  }

  const divisor = 1 + (ppnPercent / 100);
  const saleAmount = Math.round(nominalInvoice / divisor);
  const ppnAmount = Math.max(0, nominalInvoice - saleAmount);

  return {
    saleAmount,
    ppnAmount,
    nominalInvoice
  };
}

function getPaidInvoiceReport({ year, month = 0 } = {}) {
  const filterYear = Math.max(2000, parseInt(year, 10) || new Date().getFullYear());
  const filterMonth = Math.max(0, Math.min(12, parseInt(month, 10) || 0));
  const yearStr = String(filterYear);
  const monthStr = String(filterMonth).padStart(2, '0');

  const rows = db.prepare(`
    SELECT
      i.id,
      i.customer_id,
      i.period_month,
      i.period_year,
      i.amount,
      i.status,
      i.paid_at,
      i.paid_by_name,
      i.notes,
      c.name AS customer_name,
      c.nik,
      c.npwp,
      c.address,
      p.name AS package_name,
      p.include_ppn,
      p.ppn_percent
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE i.status = 'paid'
      AND strftime('%Y', i.paid_at, 'localtime') = ?
      AND (? = 0 OR strftime('%m', i.paid_at, 'localtime') = ?)
    ORDER BY datetime(i.paid_at) ASC, c.name ASC, i.id ASC
  `).all(yearStr, filterMonth, monthStr);

  const items = [];
  let totalSaleAmount = 0;
  let totalPpnAmount = 0;
  let totalInvoiceAmount = 0;

  for (const [index, row] of rows.entries()) {
    const breakdown = computeInvoiceTaxBreakdown(row.amount, row);
    totalSaleAmount += breakdown.saleAmount;
    totalPpnAmount += breakdown.ppnAmount;
    totalInvoiceAmount += breakdown.nominalInvoice;

    const descriptionParts = [];
    if (row.package_name) descriptionParts.push(`Paket ${row.package_name}`);
    if (row.paid_by_name) descriptionParts.push(`Lunas oleh ${row.paid_by_name}`);
    if (row.notes) descriptionParts.push(String(row.notes).trim());

    items.push({
      no: index + 1,
      customerId: Number(row.customer_id || 0) || null,
      customerName: String(row.customer_name || '').trim(),
      nik: String(row.nik || '').trim(),
      npwp: String(row.npwp || '').trim(),
      address: String(row.address || '').trim(),
      saleAmount: breakdown.saleAmount,
      ppnAmount: breakdown.ppnAmount,
      nominalInvoice: breakdown.nominalInvoice,
      description: descriptionParts.filter(Boolean).join(' | '),
      paidAt: row.paid_at || '',
      invoiceId: Number(row.id || 0) || null,
      periodMonth: Number(row.period_month || 0) || null,
      periodYear: Number(row.period_year || 0) || null
    });
  }

  return {
    year: filterYear,
    month: filterMonth,
    items,
    totalSaleAmount,
    totalPpnAmount,
    totalInvoiceAmount
  };
}

function getTopUnpaid(limit = 5) {
  const now = new Date();
  const activePeriodKey = (now.getFullYear() * 100) + (now.getMonth() + 1);
  return db.prepare(`
    SELECT c.name, c.phone, COUNT(*) as unpaid_count, SUM(i.amount) as total_unpaid
    FROM invoices i JOIN customers c ON i.customer_id = c.id
    WHERE i.status='unpaid' AND i.billing_type_snapshot<>'package'
      AND ((i.period_year * 100) + i.period_month) <= ?
    GROUP BY c.id ORDER BY unpaid_count DESC LIMIT ?
  `).all(activePeriodKey, limit);
}

function getInvoicesByAny(val) {
  if (!val) return [];
  const raw = String(val || '').trim();
  const cleanVal = raw.replace(/\D/g, '');
  const now = new Date();
  const activePeriodKey = (now.getFullYear() * 100) + (now.getMonth() + 1);
  
  // Find customer ID first using phone, pppoe, or genieacs_tag
  let customer = null;
  
  customer = require('./customerService').findCustomerIdByCode(raw);

  if (!customer && cleanVal.length >= 8) {
    const phoneCandidates = Array.from(new Set([
      cleanVal,
      cleanVal.startsWith('62') ? `0${cleanVal.slice(2)}` : '',
      cleanVal.startsWith('0') ? `62${cleanVal.slice(1)}` : ''
    ].filter(Boolean)));
    for (const candidate of phoneCandidates) {
      customer = db.prepare(`SELECT id FROM customers WHERE phone = ?`).get(candidate);
      if (customer) break;
    }
  }

  if (!customer && /^\d+$/.test(raw)) {
    customer = db.prepare(`SELECT id FROM customers WHERE id = ?`).get(Number(raw));
  }
  
  if (!customer) {
    customer = db.prepare(`
      SELECT id FROM customers
      WHERE pppoe_username = ?
         OR genieacs_tag = ?
         OR hotspot_username = ?
         OR static_ip = ?
         OR mac_address = ?
    `).get(raw, raw, raw, raw, raw);
  }

  if (customer) {
    return db.prepare(`
      SELECT i.*,
             c.name as customer_name,
             c.customer_code as customer_code,
             c.phone as customer_phone,
             c.address as customer_address,
             c.pppoe_username,
             c.genieacs_tag,
             c.connection_type,
             c.static_ip,
             c.status as customer_status,
             c.router_id,
             c.install_date,
             c.isolate_day,
             c.isolir_profile,
             p.name as package_name,
             p.price as package_price,
             r.name as router_name
      FROM invoices i
      JOIN customers c ON i.customer_id = c.id
      LEFT JOIN packages p ON c.package_id = p.id
      LEFT JOIN routers r ON c.router_id = r.id
      WHERE i.customer_id = ?
        AND (lower(trim(i.status)) != 'unpaid' OR ((i.period_year * 100) + i.period_month) <= ?)
      ORDER BY i.period_year DESC, i.period_month DESC
    `).all(customer.id, activePeriodKey);
  }

  const keyword = raw.toLowerCase();
  if (keyword.length < 3) return [];
  
  return db.prepare(`
    SELECT i.*,
           c.name as customer_name,
           c.customer_code as customer_code,
           c.phone as customer_phone,
           c.address as customer_address,
           c.pppoe_username,
           c.genieacs_tag,
           c.connection_type,
           c.static_ip,
           c.status as customer_status,
           c.router_id,
           c.install_date,
           c.isolate_day,
           c.isolir_profile,
           p.name as package_name,
           p.price as package_price,
           r.name as router_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    WHERE (
      lower(c.name) LIKE ?
       OR lower(c.customer_code) LIKE ?
       OR lower(c.phone) LIKE ?
       OR lower(c.genieacs_tag) LIKE ?
       OR lower(c.pppoe_username) LIKE ?
    )
      AND (lower(trim(i.status)) != 'unpaid' OR ((i.period_year * 100) + i.period_month) <= ?)
    ORDER BY i.period_year DESC, i.period_month DESC
    LIMIT 300
  `).all(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`, `%${keyword}%`, `%${keyword}%`, activePeriodKey);
}

function getUnpaidInvoicesByCustomerId(customerId) {
  return db.prepare(`
    SELECT i.*, p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE i.customer_id = ? AND lower(trim(i.status)) = 'unpaid'
    ORDER BY i.period_year ASC, i.period_month ASC
  `).all(customerId);
}

function isInvoiceDueForCollection(invoice, asOfDate = new Date()) {
  if(invoice?.billing_type_snapshot==='package')return false;
  const dueAt = getInvoiceDueDate(invoice, invoice?.due_day_snapshot || 10);
  if (!dueAt) return false;
  const current = asOfDate instanceof Date && !Number.isNaN(asOfDate.getTime()) ? asOfDate : new Date();
  const todayEnd = new Date(current.getFullYear(), current.getMonth(), current.getDate(), 23, 59, 59, 999);
  return dueAt.getTime() <= todayEnd.getTime();
}

function getDueUnpaidInvoicesByCustomerId(customerId, asOfDate = new Date()) {
  return getUnpaidInvoicesByCustomerId(customerId)
    .filter((invoice) => isInvoiceDueForCollection(invoice, asOfDate));
}

function getTodayRevenue() {
  return db.prepare(`
    SELECT SUM(amount) as total, COUNT(*) as count 
    FROM invoices 
    WHERE status='paid' AND date(paid_at, 'localtime') = date('now', 'localtime')
  `).get();
}

/**
 * Buat tagihan susulan untuk bulan kalender **tanggal pasang** (prorata sisa hari),
 * hanya jika belum ada invoice periode itu. Dasar nominal: **harga reguler** paket (bukan harga promo).
 */
function createInstallProrataCatchUpInvoice(customerId) {
  const cid = Number(customerId);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('ID pelanggan tidak valid');

  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  if (!customer.package_id) throw new Error('Pelanggan belum memiliki paket');
  if (!customer.install_date) throw new Error('Isi tanggal pasang (install_date) di data pelanggan');

  const inst = parseInstallYMD(String(customer.install_date));
  if (!inst) throw new Error('Format tanggal pasang tidak valid (gunakan YYYY-MM-DD)');

  const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
  if (!pkg) throw new Error('Paket tidak ditemukan');
  if (!pkg.prorate_first_invoice) throw new Error('Paket ini belum mengaktifkan opsi prorata tagihan pertama');

  const periodMonth = inst.m;
  const periodYear = inst.y;

  const exists = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=? AND period_year=? LIMIT 1').get(cid, periodMonth, periodYear);
  if (exists) {
    throw new Error(`Sudah ada tagihan untuk periode pasang ${String(periodMonth).padStart(2, '0')}/${periodYear}`);
  }

  const dim = daysInMonth(periodYear, periodMonth);
  const billableDays = Math.min(dim, Math.max(1, dim - inst.d + 1));
  const basePrice = Number(pkg.price) || 0;
  let amount = Math.max(0, Math.round(basePrice * (billableDays / dim)));
  const metaParts = [`Susulan prorata bulan pasang (${billableDays}/${dim} hari, dasar harga reguler Rp ${basePrice.toLocaleString('id-ID')})`];
  const discountAmount = resolveCustomerDiscount(customer, amount);
  if (discountAmount > 0) {
    amount = Math.max(0, amount - discountAmount);
    metaParts.push(`Diskon pelanggan Rp ${discountAmount.toLocaleString('id-ID')}`);
  }
  const notesAuto = `AUTO: ${metaParts.join(' | ')}`;

  const r = db.prepare('INSERT INTO invoices (customer_id, period_month, period_year, amount, notes, due_day_snapshot, branding_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    cid, periodMonth, periodYear, amount, notesAuto, resolveInvoiceDueDay(customer, periodMonth, periodYear), currentBrandingSnapshot()
  );
  if (hasStaticQrisEnabled(getSettingsWithCache())) {
    assignUniqueQrisForInvoice(r.lastInsertRowid);
  }

  return {
    invoiceId: r.lastInsertRowid,
    amount,
    periodMonth,
    periodYear,
    customerName: customer.name,
    billableDays,
    daysInMonth: dim
  };
}

function updatePaymentInfo(invoiceId, data) {
  const { 
    gateway, method, order_id, link, reference, payload, expires_at
  } = data;
  
  return db.prepare(`
    UPDATE invoices SET 
      payment_gateway = ?,
      payment_method = ?,
      payment_order_id = ?,
      payment_link = ?,
      payment_reference = ?,
      payment_payload = ?,
      payment_expires_at = ?
    WHERE id = ?
  `).run(
    gateway || '',
    String(method || '').trim().toUpperCase(),
    order_id || '',
    link || '',
    reference || '',
    payload ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : null,
    expires_at || null,
    invoiceId
  );
}

module.exports = {
  computeInvoiceAmountAndMeta,
  getInvoicesByAny,
  getUnpaidInvoicesByCustomerId,
  getDueUnpaidInvoicesByCustomerId,
  isInvoiceDueForCollection,
  generateMonthlyInvoices, ensureBillingCycleInvoices, generateInvoicesDueInDays, generateMissingDueInvoices, generatePostpaidInvoices, generateInvoiceForCustomer, ensurePortalReactivationInvoice, createInstallProrataCatchUpInvoice, payInvoiceForCustomerPeriod, payInvoicesForCustomerMonths, getPaidMonthsForCustomerYear, getCustomerBillingYearSummary, getAllInvoices, getInvoiceById,
  markAsPaid, markAsUnpaid, canCancelPaidInvoice, isInvoicePaymentOnline, deleteInvoice,
  normalizeInvoicePaymentChannel,invoiceMatchesPaymentChannel,invoiceMatchesPaymentReceiver,getInvoicePaymentReceiver,getInvoicePaymentBreakdown,
  getInvoiceSummary, getMonthlyRevenue,
  getDashboardStats, getRecentPayments, getTopUnpaid,
  getTodayRevenue,
  assignUniqueQrisForInvoice,
  backfillUniqueQrisForUnpaidInvoices,
  getInvoiceDueDate,
  resolveInvoiceDueDay,
  getEffectiveBillingDay,
  normalizeBillingAnchorDay,
  getPrepaidCoverage,
  getPaymentCoverage,
  resolvePrepaidRecoveryPaymentTarget,
  reconcilePrepaidCoverage,
  updatePaymentInfo,
  getPaidInvoiceReport
};
