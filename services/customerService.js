/**
 * Service: CRUD Pelanggan & Paket
 */
const db = require('../config/database');
const { daysSincePayment } = require('./timeZoneService');
const customerMessageSvc = require('./customerMessageService');
const { logger } = require('../config/logger');
const { normalizePhoneDigits } = require('./phoneService');
const { getSetting } = require('../config/settingsManager');
const whatsappGateway = require('./whatsappGatewayService');
const whatsappTemplateMedia = require('./whatsappTemplateMediaService');
const networkIntegration = require('./networkIntegrationService');
const customerCommercialSvc = require('./customerCommercialService');
const salesIncentiveSvc = require('./salesIncentiveService');
const networkSyncQueueSvc = require('./networkSyncQueueService');
const {
  buildCustomerPortalLoginLink,
  buildCustomerCheckBillingLink,
  defaultReactivationWhatsappTemplate,
  fillWhatsappTemplate,
  customerMessageCode,
  ensureCustomerIdLine
} = require('./publicLinkService');

let portalNotificationsSchemaReady = false;
let customerCodeSchemaReady = false;
let customerCodeBackfillDone = false;
let hotspotBindingSchemaReady = false;
let customerWifiPasswordSchemaReady = false;

function normalizeBillingAnchorDay(day, fallback = 10) {
  const n = parseInt(day, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(31, n));
}

function getEffectiveBillingDay(day, month1to12, year) {
  const month = Math.max(1, Math.min(12, parseInt(month1to12, 10) || 1));
  const y = Math.max(2000, parseInt(year, 10) || new Date().getFullYear());
  const normalized = normalizeBillingAnchorDay(day, 10);
  return Math.min(normalized, new Date(y, month, 0).getDate());
}

function syncUnpaidInvoiceDueDaySnapshots(customerId, dueDay) {
  const cid = Number(customerId || 0);
  if (!Number.isFinite(cid) || cid <= 0) return 0;
  const normalizedDueDay = normalizeBillingAnchorDay(dueDay, 10);
  const invoices = db.prepare(`
    SELECT id, period_month, period_year, COALESCE(billing_type_snapshot, 'prepaid') AS billing_type_snapshot
    FROM invoices
    WHERE customer_id = ? AND status = 'unpaid'
  `).all(cid);
  if (!invoices.length) return 0;

  const update = db.prepare('UPDATE invoices SET due_day_snapshot = ?, due_date = ? WHERE id = ?');
  let changed = 0;
  for (const invoice of invoices) {
    if(invoice.billing_type_snapshot==='package')continue;
    let dueMonth = Number(invoice.period_month);
    let dueYear = Number(invoice.period_year);
    if (invoice.billing_type_snapshot === 'postpaid') {
      dueMonth += 1;
      if (dueMonth > 12) {
        dueMonth = 1;
        dueYear += 1;
      }
    }
    const effectiveDueDay = getEffectiveBillingDay(normalizedDueDay, dueMonth, dueYear);
    const dueDate = `${dueYear}-${String(dueMonth).padStart(2, '0')}-${String(effectiveDueDay).padStart(2, '0')}`;
    changed += update.run(effectiveDueDay, dueDate, invoice.id).changes || 0;
  }
  return changed;
}

function ensureHotspotBindingSchema() {
  if (hotspotBindingSchemaReady) return;
  try { db.exec("ALTER TABLE customers ADD COLUMN hotspot_username TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN hotspot_profile TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN hotspot_binding_id TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_customers_hotspot_username ON customers(router_id, hotspot_username)"); } catch (_) {}
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_customers_hotspot_mac ON customers(router_id, mac_address)"); } catch (_) {}
  hotspotBindingSchemaReady = true;
}

function ensureCustomerWifiPasswordSchema() {
  if (customerWifiPasswordSchemaReady) return;
  try { db.exec("ALTER TABLE customers ADD COLUMN wifi_password_last TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN wifi_password_sync_status TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN wifi_password_requested_at DATETIME"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN wifi_password_synced_at DATETIME"); } catch (_) {}
  try { db.exec("ALTER TABLE customers ADD COLUMN wifi_password_sync_message TEXT DEFAULT ''"); } catch (_) {}
  customerWifiPasswordSchemaReady = true;
}

function ensurePortalNotificationsSchema() {
  if (portalNotificationsSchemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_portal_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'system',
      tab TEXT NOT NULL DEFAULT 'home',
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      payload_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_customer_portal_notifications_customer_created
    ON customer_portal_notifications(customer_id, created_at DESC);
  `);
  try {
    db.exec('ALTER TABLE customers ADD COLUMN portal_notifications_seen_at DATETIME');
  } catch (_) {}
  portalNotificationsSchemaReady = true;
}

function parseSqliteUtcTimestampMs(value, fallback = Date.now()) {
  if (!value) return Number(fallback || Date.now());
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number(fallback || Date.now());
  const raw = String(value || '').trim();
  if (!raw) return Number(fallback || Date.now());
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = new Date(normalized).getTime();
  return Number.isFinite(parsed) ? parsed : Number(fallback || Date.now());
}

async function trySendLifecycleWhatsapp(phone, message, templateKey = '') {
  try {
    if (!getSetting('whatsapp_enabled', false)) return false;
    const to = String(phone || '').trim();
    if (!to) return false;
    const ready = await whatsappGateway.ensureReady(10000);
    if (!ready) return false;
    return Boolean(await whatsappTemplateMedia.sendTemplateMessage(to, String(message || '').trim(), templateKey));
  } catch (e) {
    logger.warn(`[customerService] Gagal kirim WhatsApp lifecycle: ${e.message}`);
    return false;
  }
}

function withOperationalTimeout(promise, timeoutMs, label = 'operasi') {
  const ms = Math.max(1000, Number(timeoutMs || 0) || 0);
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => {
        clearTimeout(timer);
        reject(new Error(`${label} timeout ${ms}ms`));
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
    })
  ]);
}

async function runCustomerNetworkSync(label, fn, timeoutMs = 9000) {
  try {
    await withOperationalTimeout(Promise.resolve().then(fn), timeoutMs, label);
    return true;
  } catch (error) {
    logger.warn(`[customerService] ${label} gagal/timeout: ${error.message || String(error)}`);
    return false;
  }
}

async function runRequiredCustomerNetworkSync(label, fn, timeoutMs = 12000) {
  try {
    const result = await withOperationalTimeout(Promise.resolve().then(fn), timeoutMs, label);
    if (result === false || result?.ok === false) {
      throw new Error(result?.message || `${label} tidak berhasil`);
    }
    return result;
  } catch (error) {
    logger.warn(`[customerService] ${label} gagal/timeout dan status billing dipertahankan: ${error.message || String(error)}`);
    throw error;
  }
}

// ─── CUSTOMERS ───────────────────────────────────────────────
function buildCustomerSearch(search) {
  const keyword = String(search || '').trim();
  const escapeLike = value => String(value).replace(/[\\%_]/g, '\\$&');
  const fields = ['name', 'customer_code', 'phone', 'genieacs_tag', 'pppoe_username', 'hotspot_username', 'mac_address', 'static_ip', 'address', 'device_serial_number', 'onu_name'];
  const clauses = fields.map(field => `c.${field} LIKE ? ESCAPE '\\'`);
  const params = fields.map(() => `%${escapeLike(keyword)}%`);
  if (/^[+\d\s().-]+$/.test(keyword) && keyword.replace(/\D/g, '').length >= 5) {
    const digits = keyword.replace(/\D/g, '');
    const normalized = normalizePhoneDigits(keyword);
    const variants = [...new Set([digits, normalized, normalized.startsWith('62') ? '0' + normalized.slice(2) : digits])];
    for (const value of variants) {
      clauses.push("REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(c.phone, '+', ''), ' ', ''), '-', ''), '(', ''), ')', ''), '.', '') LIKE ?");
      params.push(`%${value}%`);
    }
  }
  const mac = keyword.replace(/[:.\s-]/g, '');
  if (/^[a-f\d]{6,12}$/i.test(mac)) {
    clauses.push("REPLACE(REPLACE(REPLACE(c.mac_address, ':', ''), '-', ''), '.', '') LIKE ?");
    params.push(`%${mac}%`);
  }
  return { sql: `(${clauses.join(' OR ')})`, params };
}

function getAllCustomers(search = '') {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  ensureCustomerWifiPasswordSchema();
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();

  const base = `
    SELECT c.*, p.name as package_name, p.price as package_price, p.price_before_tax as package_price_before_tax,
           p.include_ppn as package_include_ppn, p.ppn_percent as package_ppn_percent, p.pppoe_profile as package_pppoe_profile,
           p.promo_cycles as package_promo_cycles,
           p.prorate_first_invoice as package_prorate_first_invoice,
           p.speed_down, p.speed_up, p.fup_limit_gb, p.use_fup,
           r.name as router_name,
           o.name as olt_name,
           odp.name as odp_name,
           a.name as area_name,
           s.name as sales_name,
           (
             SELECT COUNT(*)
             FROM invoices
             WHERE customer_id=c.id
               AND status='unpaid'
               AND ((period_year * 100) + period_month) <= (${year} * 100 + ${month})
           ) as unpaid_count,
           u.bytes_in, u.bytes_out
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN olts o ON c.olt_id = o.id
    LEFT JOIN odps odp ON c.odp_id = odp.id
    LEFT JOIN service_areas a ON c.area_id = a.id
    LEFT JOIN sales_people s ON c.sales_id = s.id
    LEFT JOIN customer_usage u ON u.customer_id = c.id AND u.period_month = ${month} AND u.period_year = ${year}
  `;
  if (search) {
    const match = buildCustomerSearch(search);
    return db.prepare(base + ` WHERE ${match.sql} ORDER BY c.name ASC`).all(...match.params);
  }
  return db.prepare(base + ` ORDER BY c.name ASC`).all();
}

function getCustomersPage(options = {}) {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  ensureCustomerWifiPasswordSchema();

  const now = new Date();
  const usageMonth = now.getMonth() + 1;
  const usageYear = now.getFullYear();
  const pageSize = Math.max(1, Math.min(100, parseInt(options.pageSize, 10) || 25));
  const requestedPage = Math.max(1, parseInt(options.page, 10) || 1);
  const search = String(options.search || '').trim();
  const status = String(options.status || '').trim().toLowerCase();
  const segment = String(options.segment || '').trim().toLowerCase();
  const selectedMonth = Math.min(12, Math.max(1, parseInt(options.month, 10) || usageMonth));
  const selectedYear = parseInt(options.year, 10) || usageYear;
  const billingDayStart = Math.max(0, parseInt(options.billingDayStart, 10) || 0);
  const billingDayEnd = Math.max(0, parseInt(options.billingDayEnd, 10) || 0);
  const packageId = Math.max(0, parseInt(options.packageId, 10) || 0);
  const areaId = Math.max(0, parseInt(options.areaId, 10) || 0);
  const salesId = Math.max(0, parseInt(options.salesId, 10) || 0);
  const connectionType = String(options.connectionType || '').trim();
  const customerType = String(options.customerType || '').trim();
  const billingType = String(options.billingType || '').trim();
  const allowedSortBy = new Set(['name', 'address', 'package', 'status', 'billing', 'last_payment']);
  const sortBy = allowedSortBy.has(String(options.sortBy || '').trim()) ? String(options.sortBy).trim() : 'name';
  const sortDir = String(options.sortDir || '').trim().toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const where = [];
  const params = [];

  if (search) {
    const match = buildCustomerSearch(search);
    where.push(match.sql);
    params.push(...match.params);
  }
  if (status && status !== 'all') {
    where.push('LOWER(COALESCE(c.status, \'\')) = ?');
    params.push(status);
  }
  if (segment === 'new') {
    where.push("strftime('%m', COALESCE(NULLIF(c.install_date, ''), c.created_at)) = ? AND strftime('%Y', COALESCE(NULLIF(c.install_date, ''), c.created_at)) = ?");
    params.push(String(selectedMonth).padStart(2, '0'), String(selectedYear));
  }
  if (packageId > 0) {
    where.push('c.package_id = ?');
    params.push(packageId);
  }
  if (connectionType) {
    where.push("COALESCE(NULLIF(c.connection_type, ''), 'pppoe') = ?");
    params.push(connectionType);
  }
  if (areaId > 0) {
    where.push('c.area_id = ?');
    params.push(areaId);
  }
  if (salesId > 0) {
    where.push('c.sales_id = ?');
    params.push(salesId);
  }
  if (customerType) {
    where.push("COALESCE(NULLIF(c.customer_type, ''), 'existing') = ?");
    params.push(customerType);
  }
  if (billingType) {
    where.push("COALESCE(NULLIF(c.billing_type, ''), 'prepaid') = ?");
    params.push(billingType);
  }
  if (billingDayStart > 0) {
    where.push('CAST(COALESCE(c.isolate_day, 0) AS INTEGER) >= ?');
    params.push(billingDayStart);
  }
  if (billingDayEnd > 0) {
    where.push('CAST(COALESCE(c.isolate_day, 0) AS INTEGER) <= ?');
    params.push(billingDayEnd);
  }
  if (billingDayStart > 0 || billingDayEnd > 0) {
    where.push('CAST(COALESCE(c.isolate_day, 0) AS INTEGER) > 0');
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.prepare(`SELECT COUNT(1) AS count FROM customers c ${whereClause}`).get(...params)?.count || 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const offset = (page - 1) * pageSize;
  const orderBy = {
    name: `c.name ${sortDir}, c.address ${sortDir}`,
    address: `c.address ${sortDir}, c.name ${sortDir}`,
    package: `p.name ${sortDir}, c.name ${sortDir}`,
    status: `
      CASE WHEN COALESCE(c.auto_isolate, 0) = 0 THEN 99 ELSE COALESCE(c.isolate_day, 99) END ${sortDir},
      CASE LOWER(COALESCE(c.status, '')) WHEN 'suspended' THEN 0 WHEN 'active' THEN 1 WHEN 'inactive' THEN 2 ELSE 3 END ${sortDir},
      c.name ${sortDir}
    `,
    last_payment: `COALESCE(datetime(last_paid_at), '0000-01-01') ${sortDir}, c.name ASC`,
    billing: `unpaid_count ${sortDir}, COALESCE(c.isolate_day, 0) ${sortDir}, c.name ${sortDir}`
  }[sortBy];

  const rows = db.prepare(`
    SELECT c.*, p.name AS package_name, p.price AS package_price, p.price_before_tax AS package_price_before_tax,
           p.include_ppn AS package_include_ppn, p.ppn_percent AS package_ppn_percent, p.pppoe_profile AS package_pppoe_profile,
           p.promo_cycles AS package_promo_cycles, p.prorate_first_invoice AS package_prorate_first_invoice,
           p.speed_down, p.speed_up, p.fup_limit_gb, p.use_fup,
           r.name AS router_name, o.name AS olt_name, odp.name AS odp_name,
           a.name AS area_name, s.name AS sales_name,
           (SELECT i.paid_at FROM invoices i WHERE i.customer_id=c.id AND i.status='paid'
             AND datetime(i.paid_at) IS NOT NULL ORDER BY datetime(i.paid_at) DESC, i.id DESC LIMIT 1) AS last_paid_at,
           (
             SELECT COUNT(1)
             FROM invoices i
             WHERE i.customer_id = c.id
               AND i.status = 'unpaid'
               AND ((i.period_year * 100) + i.period_month) <= (? * 100 + ?)
           ) AS unpaid_count,
           u.bytes_in, u.bytes_out
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN olts o ON c.olt_id = o.id
    LEFT JOIN odps odp ON c.odp_id = odp.id
    LEFT JOIN service_areas a ON c.area_id = a.id
    LEFT JOIN sales_people s ON c.sales_id = s.id
    LEFT JOIN customer_usage u ON u.customer_id = c.id AND u.period_month = ? AND u.period_year = ?
    ${whereClause}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).all(usageYear, usageMonth, usageMonth, usageYear, ...params, pageSize, offset);

  for (const row of rows) row.last_payment_days = daysSincePayment(row.last_paid_at, now);
  return { rows, total, page, pageSize, totalPages };
}

function getCustomerServiceCounts() {
  const counts = { billing_only: 0, pppoe: 0, pppoe_radius: 0, static: 0, dhcp: 0, hotspot_binding: 0 };
  const rows = db.prepare(`
    SELECT COALESCE(NULLIF(connection_type, ''), 'pppoe') AS connection_type, COUNT(1) AS count
    FROM customers
    GROUP BY COALESCE(NULLIF(connection_type, ''), 'pppoe')
  `).all();
  for (const row of rows) {
    const key = String(row.connection_type || 'pppoe');
    if (Object.prototype.hasOwnProperty.call(counts, key)) counts[key] = Number(row.count || 0);
    else counts.pppoe += Number(row.count || 0);
  }
  return counts;
}

function getCustomerSearchSuggestions(search = '', limit = 8) {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  const keyword = String(search || '').trim();
  if (!keyword) return [];
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 8, 20));
  const match = buildCustomerSearch(keyword);
  const prefix = `${keyword.replace(/[\\%_]/g, '\\$&')}%`;
  return db.prepare(`
    SELECT
      c.id,
      c.customer_code,
      c.name,
      c.phone,
      c.pppoe_username,
      c.hotspot_username,
      c.mac_address,
      c.genieacs_tag,
      c.address,
      c.device_serial_number,
      c.onu_name,
      c.static_ip
    FROM customers c
    WHERE ${match.sql}
    ORDER BY
      CASE
        WHEN c.name LIKE ? ESCAPE '\\' THEN 0
        WHEN c.customer_code LIKE ? ESCAPE '\\' THEN 1
        WHEN c.phone LIKE ? ESCAPE '\\' THEN 2
        WHEN c.pppoe_username LIKE ? ESCAPE '\\' THEN 3
        WHEN c.hotspot_username LIKE ? ESCAPE '\\' THEN 4
        WHEN c.mac_address LIKE ? ESCAPE '\\' THEN 5
        WHEN c.genieacs_tag LIKE ? ESCAPE '\\' THEN 6
        ELSE 6
      END,
      c.name ASC
    LIMIT ${safeLimit}
  `).all(
    ...match.params, prefix, prefix, prefix, prefix, prefix, prefix, prefix
  );
}

function resetPromoCyclesUsed(customerId) {
  const id = Number(customerId);
  if (!Number.isFinite(id) || id <= 0) throw new Error('ID pelanggan tidak valid');
  return db.prepare('UPDATE customers SET promo_cycles_used = 0 WHERE id=?').run(id);
}

function parseMoneyInput(value) {
  if (value == null) return 0;
  const raw = String(value).trim();
  if (!raw) return 0;
  const numeric = Number(raw.replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.round(numeric));
}

function normalizeCustomerDiscount(data = {}) {
  const enabled = data.discount_enabled === true
    || data.discount_enabled === 1
    || data.discount_enabled === '1'
    || data.discount_enabled === 'on'
    || data.discount_enabled === 'true';
  const amount = parseMoneyInput(data.discount_amount);
  return {
    discountEnabled: enabled && amount > 0 ? 1 : 0,
    discountAmount: enabled ? amount : 0
  };
}

function hasOwn(data, key) {
  return Object.prototype.hasOwnProperty.call(data || {}, key);
}

function normalizeDateTimeInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString();
}

function normalizeSpeedBoost(data = {}, current = {}) {
  if (String(current.speed_boost_note || '').startsWith('paid-boost:')) {
    return {profile:current.speed_boost_profile,until:current.speed_boost_until,startedAt:current.speed_boost_started_at,note:current.speed_boost_note};
  }
  const hasBoostInput = ['speed_boost_profile', 'speed_boost_until', 'speed_boost_days', 'speed_boost_note']
    .some((key) => hasOwn(data, key));
  if (!hasBoostInput) {
    return {
      profile: String(current.speed_boost_profile || '').trim(),
      until: String(current.speed_boost_until || '').trim(),
      startedAt: String(current.speed_boost_started_at || '').trim(),
      note: String(current.speed_boost_note || '').trim()
    };
  }

  const profile = String(data.speed_boost_profile || '').trim();
  if (!profile) {
    return { profile: '', until: '', startedAt: '', note: '' };
  }

  let until = normalizeDateTimeInput(data.speed_boost_until);
  const days = Number(data.speed_boost_days || 0);
  if (!until && Number.isFinite(days) && days > 0) {
    const untilDate = new Date();
    untilDate.setDate(untilDate.getDate() + Math.min(365, Math.max(1, Math.round(days))));
    until = untilDate.toISOString();
  }

  return {
    profile,
    until,
    startedAt: String(current.speed_boost_started_at || '').trim() || new Date().toISOString(),
    note: String(data.speed_boost_note || '').trim()
  };
}

function applyCustomerDiscountToAmount(customer = {}, amount = 0) {
  const base = Math.max(0, Math.round(Number(amount || 0) || 0));
  if (Number(customer.discount_enabled || 0) !== 1) return base;
  const discount = Math.max(0, Math.round(Number(customer.discount_amount || 0) || 0));
  return Math.max(0, base - Math.min(discount, base));
}

function normalizeCustomerCodePrefix(value) {
  const raw = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (raw || 'SCK').slice(0, 10);
}

function normalizeCustomerCodeValue(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

function getCustomerCodePrefix() {
  return normalizeCustomerCodePrefix(getSetting('customer_id_prefix', 'SCK'));
}

function findCustomerIdByCode(value) {
  const code = String(value || '').trim();
  if (!code) return null;
  return db.prepare('SELECT id FROM customers WHERE customer_code=? COLLATE NOCASE').get(code)
    || db.prepare('SELECT customer_id AS id FROM customer_code_aliases WHERE code=? COLLATE NOCASE').get(code)
    || null;
}

function ensureCustomerCodeSchema() {
  if (customerCodeSchemaReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS customer_code_reservations (
    registration_key TEXT PRIMARY KEY,
    customer_code TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  try {
    db.exec("ALTER TABLE customers ADD COLUMN customer_code TEXT DEFAULT ''");
  } catch (_) {}
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_code_unique ON customers(customer_code) WHERE customer_code IS NOT NULL AND TRIM(customer_code) <> ''");
  } catch (_) {}
  customerCodeSchemaReady = true;
}

function resolveCustomerCodeSuffix(code, prefix) {
  const raw = String(code || '').trim().toUpperCase();
  const safePrefix = normalizeCustomerCodePrefix(prefix);
  if (!raw.startsWith(safePrefix)) return 0;
  const suffix = raw.slice(safePrefix.length).replace(/^-/, '');
  if (!/^\d+$/.test(suffix)) return 0;
  return Math.max(0, parseInt(suffix, 10) || 0);
}

function getNextCustomerCode(prefix = getCustomerCodePrefix(), usedCodes = null) {
  ensureCustomerCodeSchema();
  const safePrefix = normalizeCustomerCodePrefix(prefix);
  // Numeric prefixes need a separator: SCK2-1 must never become SCK21.
  const separator = /[0-9]$/.test(safePrefix) ? '-' : '';
  const rows = db.prepare(`
    SELECT customer_code
    FROM customers
    WHERE customer_code IS NOT NULL
      AND TRIM(customer_code) <> ''
      AND UPPER(customer_code) LIKE ?
  `).all(`${safePrefix}%`);
  let maxSuffix = 0;
  for (const row of db.prepare('SELECT customer_code FROM customer_code_reservations').all()) {
    maxSuffix = Math.max(maxSuffix, resolveCustomerCodeSuffix(row.customer_code, safePrefix));
  }
  for (const row of rows) {
    maxSuffix = Math.max(maxSuffix, resolveCustomerCodeSuffix(row.customer_code, safePrefix));
  }

  let next = maxSuffix + 1;
  const isUsed = (code) => {
    if (usedCodes && usedCodes.has(code)) return true;
    return Boolean(db.prepare('SELECT id FROM customers WHERE UPPER(customer_code) = ? OR UPPER(pppoe_username) = ? LIMIT 1').get(code, code)
      || db.prepare('SELECT customer_id FROM customer_code_aliases WHERE code=? COLLATE NOCASE').get(code));
  };
  let code = `${safePrefix}${separator}${next}`;
  while (isUsed(code)) {
    next += 1;
    code = `${safePrefix}${separator}${next}`;
  }
  return code;
}

function reserveRegistrationIdentity(data) {
  ensureMissingCustomerCodes();
  if (!/^[a-f0-9-]{36}$/i.test(String(data.registration_key || ''))) throw new Error('Kunci pendaftaran tidak valid.');
  const code = db.transaction(() => {
    const existing = db.prepare('SELECT customer_code FROM customer_code_reservations WHERE registration_key=?').get(data.registration_key);
    if (existing) return existing.customer_code;
    const next = getNextCustomerCode();
    // ponytail: ID yang sudah direservasi tidak dipakai ulang agar pengajuan/retry tetap konsisten.
    db.prepare('INSERT INTO customer_code_reservations(registration_key,customer_code) VALUES(?,?)').run(data.registration_key, next);
    return next;
  }).immediate();
  data.customer_code = code;
  const newAccount = ['1', 'on', 'true'].includes(String(data.create_pppoe_secret || '').toLowerCase());
  if (data.customer_type !== 'survey' && (data.connection_type === 'pppoe_radius'
      || (String(data.connection_type || 'pppoe') === 'pppoe' && newAccount))) data.pppoe_username = code;
  return data;
}

function preservePppoeCommentNotes(label, previous = '') {
  const old = String(previous || '').trim();
  const marker = ' | Catatan: ';
  const note = old.includes(marker) ? old.slice(old.indexOf(marker) + marker.length)
    : old && !/^Customer:/i.test(old) && !/^(ACTIVE - (Manual restore|Package changed)|SUSPENDED - Telat bayar)$/i.test(old)
      && !/ \| JT\d{1,2}(?: \| |$)/.test(old) ? old : '';
  return label + (note ? marker + note : '');
}

function formatPppoeComment(customer, previous = '') {
  const clean = value => String(value || '').replace(/[\x00-\x1f\x7f|]/g, ' ').replace(/\s+/g, ' ').trim();
  const address = clean(customer.address).replace(/\bkampung\b/gi, 'Kp').replace(/\bdusun\b/gi, 'Dsn').replace(/\bdesa\b/gi, 'Ds');
  return preservePppoeCommentNotes([clean(customer.name).slice(0, 60), `JT${normalizeBillingAnchorDay(customer.isolate_day, 10)}`, address.slice(0, 60)].filter(Boolean).join(' | '), previous);
}

function ensureMissingCustomerCodes() {
  ensureCustomerCodeSchema();
  if (customerCodeBackfillDone) return;
  const prefix = getCustomerCodePrefix();
  const rows = db.prepare(`
    SELECT id
    FROM customers
    WHERE customer_code IS NULL OR TRIM(customer_code) = ''
    ORDER BY id ASC
  `).all();
  if (!rows.length) {
    customerCodeBackfillDone = true;
    return;
  }

  const usedRows = db.prepare(`
    SELECT customer_code
    FROM customers
    WHERE customer_code IS NOT NULL AND TRIM(customer_code) <> ''
  `).all();
  const usedCodes = new Set(usedRows.map((row) => String(row.customer_code || '').trim()).filter(Boolean));
  const updateStmt = db.prepare('UPDATE customers SET customer_code = ? WHERE id = ?');
  const backfill = db.transaction((items) => {
    for (const item of items) {
      const code = getNextCustomerCode(prefix, usedCodes);
      usedCodes.add(code);
      updateStmt.run(code, item.id);
    }
  });
  backfill(rows);
  customerCodeBackfillDone = true;
}

function getCustomerById(id) {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  ensureCustomerWifiPasswordSchema();
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();
  const result = db.prepare(`
    SELECT c.*, p.name as package_name, p.price as package_price, p.price_before_tax as package_price_before_tax,
           p.include_ppn as package_include_ppn, p.ppn_percent as package_ppn_percent, p.pppoe_profile as package_pppoe_profile,
           p.promo_cycles as package_promo_cycles,
           p.prorate_first_invoice as package_prorate_first_invoice,
           p.speed_down, p.speed_up, p.fup_limit_gb, p.use_fup,
           r.name as router_name, o.name as olt_name, odp.name as odp_name,
           a.name as area_name, s.name as sales_name
           ,u.bytes_in, u.bytes_out
    FROM customers c 
    LEFT JOIN packages p ON c.package_id = p.id 
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN olts o ON c.olt_id = o.id
    LEFT JOIN odps odp ON c.odp_id = odp.id
    LEFT JOIN service_areas a ON c.area_id = a.id
    LEFT JOIN sales_people s ON c.sales_id = s.id
    LEFT JOIN customer_usage u ON u.customer_id = c.id AND u.period_month = ${month} AND u.period_year = ${year}
    WHERE c.id = ?
  `).get(id);
  return result;
}

function createCustomer(data) {
  if (data.installer_technician_id != null) require('./customerRegistrationService').assignInstaller(data, data.installer_technician_id);
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  if (data.registration_key) reserveRegistrationIdentity(data);
  const normalizedPhone = normalizePhoneDigits(data.phone || '');
  const discount = normalizeCustomerDiscount(data);
  const speedBoost = normalizeSpeedBoost(data, {});
  const customerCode = normalizeCustomerCodeValue(data.customer_code) || getNextCustomerCode();
  const commercial = customerCommercialSvc.normalizeCommercialPayload(data);
  customerCommercialSvc.assertReferences(commercial);
  const isSurvey = commercial.customerType === 'survey';
  return db.transaction(() => {
  if (db.prepare('SELECT 1 FROM customer_code_aliases WHERE code=? COLLATE NOCASE').get(customerCode)) throw new Error('ID pelanggan sudah pernah digunakan. Gunakan ID baru.');
  if (data.registration_key) require('./customerRegistrationSafetyService').assertAvailable(data);
  const result = db.prepare(`
    INSERT INTO customers (customer_code, name, phone, email, address, nik, npwp, house_photo_url, ktp_photo_url, package_id, router_id, olt_id, odp_id, pon_port, lat, lng, genieacs_tag, pppoe_username, normal_pppoe_profile, isolir_profile, status, install_date, discount_enabled, discount_amount, speed_boost_profile, speed_boost_until, speed_boost_started_at, speed_boost_note, notes, auto_isolate, isolate_day, connection_type, static_ip, mac_address, hotspot_username, hotspot_profile, hotspot_binding_id, area_id, customer_type, billing_type, billing_started_at, onu_name, device_serial_number, sales_id, incentive_mode, incentive_value, dhcp_server, network_sync_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    customerCode,
    data.name, normalizedPhone || '', data.email || '', data.address || '',
    data.nik || '', data.npwp || '', data.house_photo_url || '', data.ktp_photo_url || '',
    data.package_id ? parseInt(data.package_id) : null,
    data.router_id ? parseInt(data.router_id) : null,
    data.olt_id ? parseInt(data.olt_id) : null,
    data.odp_id ? parseInt(data.odp_id) : null,
    data.pon_port || '',
    data.lat || '',
    data.lng || '',
    data.genieacs_tag || '', data.pppoe_username || '',
    data.normal_pppoe_profile || '',
    data.isolir_profile || 'BEATISOLIR',
    isSurvey ? 'inactive' : commercial.billingType === 'package' ? 'suspended' : (data.status || 'active'),
    data.install_date || null,
    discount.discountEnabled,
    discount.discountAmount,
    speedBoost.profile,
    speedBoost.until || null,
    speedBoost.startedAt || null,
    speedBoost.note,
    data.notes || '',
    isSurvey ? 0 : (data.auto_isolate !== undefined ? parseInt(data.auto_isolate) : 1),
    data.isolate_day !== undefined ? parseInt(data.isolate_day) : 10,
    data.connection_type || 'pppoe',
    data.static_ip || '',
    data.mac_address || '',
    data.hotspot_username || '',
    data.hotspot_profile || '',
    data.hotspot_binding_id || '',
    commercial.areaId,
    commercial.customerType,
    commercial.billingType,
    commercial.billingStartedAt,
    commercial.onuName,
    commercial.deviceSerialNumber,
    commercial.salesId,
    commercial.incentiveMode,
    commercial.incentiveValue,
    commercial.dhcpServer,
    isSurvey ? 'not_applicable' : 'pending'
  );
  if (data.registration_key) db.prepare('UPDATE customers SET registration_key=? WHERE id=?').run(data.registration_key, result.lastInsertRowid);
  if (data.installer_technician_id) db.prepare('UPDATE customers SET installer_technician_id=?, installer_name=? WHERE id=?').run(data.installer_technician_id, data.installer_name, result.lastInsertRowid);
  if (String(data.location_confirmed || '') === '1') {
    const location = require('./customerRegistrationService').validateLocation(data);
    db.prepare(`UPDATE customers SET location_landmark=?, location_source=?, location_accuracy_m=?, location_confirmed_at=CURRENT_TIMESTAMP WHERE id=?`).run(location.location_landmark, location.location_source, location.location_accuracy_m, result.lastInsertRowid);
  }
  salesIncentiveSvc.syncCustomer(result.lastInsertRowid);
  networkSyncQueueSvc.enqueue(result.lastInsertRowid);
  return result;
  }).immediate();
}

function updateCustomer(id, data) {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  const current = db.prepare('SELECT * FROM customers WHERE id=?').get(id) || {};
  const changesBoostIdentity = ['package_id','router_id','pppoe_username','connection_type'].some(key =>
    Object.prototype.hasOwnProperty.call(data,key) && String(data[key] ?? '') !== String(current[key] ?? ''));
  if (changesBoostIdentity && db.prepare("SELECT 1 FROM sqlite_master WHERE name='customer_speed_boost_orders'").get()
      && db.prepare("SELECT 1 FROM customer_speed_boost_orders WHERE customer_id=? AND status IN ('paid','provisioning','verifying','active','restoring')").get(id)) {
    throw new Error('Masih ada Speed Boost berbayar. Tunggu pemulihan boost sebelum mengubah paket atau identitas jaringan.');
  }
  const prev = db.prepare('SELECT package_id, discount_enabled, discount_amount FROM customers WHERE id=?').get(id);
  const newPkgId = data.package_id ? parseInt(data.package_id, 10) : null;
  const pkgChanged = prev && Number(prev.package_id || 0) !== Number(newPkgId || 0);
  const hasDiscountInput = Object.prototype.hasOwnProperty.call(data, 'discount_enabled') || Object.prototype.hasOwnProperty.call(data, 'discount_amount');
  const discount = hasDiscountInput
    ? normalizeCustomerDiscount(data)
    : {
        discountEnabled: Number(current.discount_enabled || 0) === 1 ? 1 : 0,
        discountAmount: Math.max(0, Math.round(Number(current.discount_amount || 0) || 0))
      };
  const normalizedPhone = normalizePhoneDigits(data.phone || '');
  const speedBoost = normalizeSpeedBoost(data, current);
  const previousDueDay = normalizeBillingAnchorDay(current.isolate_day, 10);
  const nextDueDay = data.isolate_day !== undefined
    ? normalizeBillingAnchorDay(data.isolate_day, 10)
    : previousDueDay;
  const commercial = customerCommercialSvc.normalizeCommercialPayload(data, current);
  customerCommercialSvc.assertReferences(commercial);
  const isSurvey = commercial.customerType === 'survey';

  const persistCustomer = db.transaction(() => {
    const result = db.prepare(`
      UPDATE customers SET name=?, phone=?, email=?, address=?, nik=?, npwp=?, house_photo_url=?, ktp_photo_url=?, package_id=?, router_id=?, olt_id=?, odp_id=?, pon_port=?, lat=?, lng=?, genieacs_tag=?, pppoe_username=?, normal_pppoe_profile=?, isolir_profile=?, status=?, install_date=?, discount_enabled=?, discount_amount=?, speed_boost_profile=?, speed_boost_until=?, speed_boost_started_at=?, speed_boost_note=?, notes=?, auto_isolate=?, isolate_day=?, cable_path=?, connection_type=?, static_ip=?, mac_address=?, hotspot_username=?, hotspot_profile=?, hotspot_binding_id=?, area_id=?, customer_type=?, billing_type=?, billing_started_at=?, onu_name=?, device_serial_number=?, sales_id=?, incentive_mode=?, incentive_value=?, dhcp_server=?, network_sync_status=?
      WHERE id=?
    `).run(
      data.name, normalizedPhone || '', data.email || '', data.address || '',
      data.nik !== undefined ? (data.nik || '') : (current.nik || ''),
      data.npwp !== undefined ? (data.npwp || '') : (current.npwp || ''),
      data.house_photo_url !== undefined ? (data.house_photo_url || '') : (current.house_photo_url || ''),
      data.ktp_photo_url !== undefined ? (data.ktp_photo_url || '') : (current.ktp_photo_url || ''),
      data.package_id ? parseInt(data.package_id) : null,
      data.router_id ? parseInt(data.router_id) : null,
      data.olt_id ? parseInt(data.olt_id) : null,
      data.odp_id ? parseInt(data.odp_id) : null,
      data.pon_port || '',
      data.lat || '',
      data.lng || '',
      data.genieacs_tag || '', data.pppoe_username || '',
      data.normal_pppoe_profile || '',
      data.isolir_profile || 'BEATISOLIR',
      isSurvey ? 'inactive' : (data.status || current.status || 'active'),
      data.install_date || null,
      discount.discountEnabled,
      discount.discountAmount,
      speedBoost.profile,
      speedBoost.until || null,
      speedBoost.startedAt || null,
      speedBoost.note,
      data.notes || '',
      isSurvey ? 0 : (data.auto_isolate !== undefined ? parseInt(data.auto_isolate) : Number(current.auto_isolate ?? 1)),
      nextDueDay,
      data.cable_path || null,
      data.connection_type || 'pppoe',
      data.static_ip || '',
      data.mac_address || '',
      data.hotspot_username || '',
      data.hotspot_profile || '',
      data.hotspot_binding_id !== undefined ? (data.hotspot_binding_id || '') : (current.hotspot_binding_id || ''),
      commercial.areaId,
      commercial.customerType,
      commercial.billingType,
      commercial.billingStartedAt,
      commercial.onuName,
      commercial.deviceSerialNumber,
      commercial.salesId,
      commercial.incentiveMode,
      commercial.incentiveValue,
      commercial.dhcpServer,
      isSurvey ? 'not_applicable' : (current.network_sync_status || 'pending'),
      id
    );

    if (pkgChanged) {
      db.prepare('UPDATE customers SET promo_cycles_used = 0 WHERE id=?').run(id);
    }

    if ((data.lat !== undefined && String(data.lat || '') !== String(current.lat || ''))
        || (data.lng !== undefined && String(data.lng || '') !== String(current.lng || ''))) {
      db.prepare("UPDATE customers SET location_source='manual', location_accuracy_m=NULL, location_confirmed_at=NULL WHERE id=?").run(id);
    }
    require('./prepaidPackageService').transition(id,current);
    result.dueDayChanged = nextDueDay !== previousDueDay;
    result.invoiceDueDatesUpdated = result.dueDayChanged
      ? syncUnpaidInvoiceDueDaySnapshots(id, nextDueDay)
      : 0;
    salesIncentiveSvc.syncCustomer(id);
    networkSyncQueueSvc.enqueue(id);
    return result;
  });

  return persistCustomer();
}

function updateCustomerCablePath(id, path) {
  return db.prepare('UPDATE customers SET cable_path = ? WHERE id = ?').run(path, id);
}

function updateCustomerGenieAcsTag(id, tag) {
  const customerId = Number(id || 0);
  if (!Number.isFinite(customerId) || customerId <= 0) throw new Error('ID pelanggan tidak valid');
  const normalizedTag = String(tag || '').trim();
  return db.prepare('UPDATE customers SET genieacs_tag = ? WHERE id = ?').run(normalizedTag, customerId);
}

function updateCustomerMapLocation(id, lat, lng, options = {}) {
  const customerId = Number(id);
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(customerId) || customerId <= 0) throw new Error('ID pelanggan tidak valid');
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error('Koordinat pelanggan tidak valid');
  const clearCablePath = options.clearCablePath !== false;
  return db.prepare(`
    UPDATE customers
    SET lat = ?, lng = ?, cable_path = CASE WHEN ? = 1 THEN NULL ELSE cable_path END,
        location_source='manual', location_accuracy_m=NULL, location_confirmed_at=CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(latitude.toFixed(6), longitude.toFixed(6), clearCablePath ? 1 : 0, customerId);
}

function updateCustomerOdpLink(id, odpId, options = {}) {
  const customerId = Number(id);
  const normalizedOdpId = odpId == null || odpId === '' ? null : Number(odpId);
  if (!Number.isFinite(customerId) || customerId <= 0) throw new Error('ID pelanggan tidak valid');
  if (normalizedOdpId !== null && (!Number.isFinite(normalizedOdpId) || normalizedOdpId <= 0)) {
    throw new Error('ID ODP tidak valid');
  }
  const clearCablePath = options.clearCablePath !== false;
  return db.prepare(`
    UPDATE customers
    SET odp_id = ?, cable_path = CASE WHEN ? = 1 THEN NULL ELSE cable_path END
    WHERE id = ?
  `).run(normalizedOdpId, clearCablePath ? 1 : 0, customerId);
}

function updateCustomerWifiPasswordState(id, data = {}) {
  ensureCustomerWifiPasswordSchema();
  const customerId = Number(id || 0);
  if (!Number.isFinite(customerId) || customerId <= 0) return { changes: 0 };
  const hasPassword = Object.prototype.hasOwnProperty.call(data, 'password');
  const current = hasPassword
    ? null
    : db.prepare('SELECT wifi_password_last FROM customers WHERE id = ?').get(customerId);
  const password = hasPassword
    ? String(data.password || '').trim()
    : String(current?.wifi_password_last || '').trim();
  const status = String(data.status || '').trim().toLowerCase() || 'pending';
  const message = String(data.message || '').trim();
  const now = new Date().toISOString();
  const syncedAt = status === 'synced' ? now : null;
  return db.prepare(`
    UPDATE customers
    SET wifi_password_last = ?,
        wifi_password_sync_status = ?,
        wifi_password_requested_at = ?,
        wifi_password_synced_at = ?,
        wifi_password_sync_message = ?
    WHERE id = ?
  `).run(password, status, now, syncedAt, message, customerId);
}

function markPortalNotificationsSeen(customerId, seenAt = null) {
  ensurePortalNotificationsSchema();
  const id = Number(customerId);
  if (!Number.isFinite(id) || id <= 0) throw new Error('ID pelanggan tidak valid');
  const ts = seenAt || new Date().toISOString();
  const result = customerMessageSvc.markAllMessagesRead(id);
  db.prepare('UPDATE customers SET portal_notifications_seen_at = ? WHERE id = ?').run(ts, id);
  return result;
}

function markPortalNotificationRead(customerId, notificationId) {
  ensurePortalNotificationsSchema();
  return customerMessageSvc.markMessageRead(customerId, notificationId);
}

function pruneOldPortalNotifications(retentionDays = 30) {
  ensurePortalNotificationsSchema();
  const days = Math.max(1, Math.min(Number(retentionDays || 30) || 30, 365));
  const result = customerMessageSvc.pruneMessages(days, 90);
  return { changes: Number(result.customer || 0), adminChanges: Number(result.admin || 0) };
}

function getPortalNotifications(customerId, limit = 20) {
  ensurePortalNotificationsSchema();
  const id = Number(customerId);
  if (!Number.isFinite(id) || id <= 0) return [];
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 20, 100));
  return customerMessageSvc.listCustomerMessages(id, { limit: safeLimit }).items;
}

function deletePortalNotification(customerId, notificationId) {
  ensurePortalNotificationsSchema();
  const cid = Number(customerId);
  const nid = Number(notificationId);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('ID pelanggan tidak valid');
  if (!Number.isFinite(nid) || nid <= 0) throw new Error('ID pesan tidak valid');
  return customerMessageSvc.deleteCustomerMessage(cid, nid);
}

function addPortalNotification(customerId, data = {}, options = {}) {
  ensurePortalNotificationsSchema();
  const id = Number(customerId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const kind = String(data.kind || 'system').trim() || 'system';
  const tab = String(data.tab || 'home').trim() || 'home';
  const title = String(data.title || '').trim();
  const customer = db.prepare('SELECT id, name, customer_code, phone FROM customers WHERE id=?').get(id) || {};
  const body = ensureCustomerIdLine(data.body, customerMessageCode(customer));
  if (!title) return null;

  const dedupeWindowMs = Math.max(0, Number(options.dedupeWindowMs || 0) || 0);
  if (dedupeWindowMs > 0) {
    const existing = db.prepare(`
      SELECT id, created_at
      FROM customer_portal_notifications
      WHERE customer_id = ? AND kind = ? AND title = ? AND body = ?
      ORDER BY datetime(created_at) DESC, id DESC
      LIMIT 1
    `).get(id, kind, title, body);
    if (existing?.created_at) {
      const ageMs = Date.now() - parseSqliteUtcTimestampMs(existing.created_at, Date.now());
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < dedupeWindowMs) {
        return existing;
      }
    }
  }

  const payloadData = data.payload && typeof data.payload === 'object' ? data.payload : {};
  let messageLog = customerMessageSvc.getMessageLog(
    data.messageLogId || data.message_log_id || options.messageLogId || payloadData.messageLogId
  );
  if (!messageLog) {
    messageLog = customerMessageSvc.createMessageLog({
      sourceKey: options.sourceKey || payloadData.sourceKey || '',
      sourceType: options.sourceType || payloadData.source || 'portal',
      sourceId: options.sourceId || payloadData.invoiceId || payloadData.ticketId || payloadData.requestId || '',
      kind,
      title,
      body,
      targetLabel: customer.name || customer.customer_code || `Pelanggan #${id}`,
      targetCount: 1,
      actionTab: tab,
      imageUrl: payloadData.image_url || payloadData.imageUrl || payloadData.image || '',
      createdBy: options.createdBy || payloadData.sender_name || payloadData.senderName || 'Sistem'
    });
  }
  const messageLogId = Number(messageLog?.id || 0) || null;
  const payloadJson = JSON.stringify({
    ...payloadData,
    ...(messageLogId ? { messageLogId } : {})
  });
  const result = db.prepare(`
    INSERT INTO customer_portal_notifications (
      customer_id, message_log_id, kind, tab, title, body, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, messageLogId, kind, tab, title, body, payloadJson);
  const row = db.prepare(`
    SELECT id, customer_id, message_log_id, kind, tab, title, body, payload_json,
           created_at, read_at, deleted_at, withdrawn_at
    FROM customer_portal_notifications
    WHERE id = ?
  `).get(result.lastInsertRowid);

  if (messageLogId) customerMessageSvc.recordInboxStored(messageLogId, 1);

  if (row?.id && options.push === true) {
    try {
      const { getSettingsWithCache } = require('../config/settingsManager');
      const { isPushConfigured } = require('./pushNotificationService');
      const notificationQueue = require('./notificationQueueService');
      const settings = getSettingsWithCache();
      if (isPushConfigured(settings)) {
        const targetTab = String(tab || 'home').replace(/^#/, '') || 'home';
        notificationQueue.enqueuePushExternalIds([`customer-${id}`], {
          title,
          message: body || title,
          targetUrl: `/customer/dashboard#inbox/message/${Number(row.id || 0)}`,
          data: {
            ...payloadData,
            kind,
            source: 'portal-notification',
            notificationId: Number(row.id || 0) || null,
            messageLogId,
            actionTab: targetTab,
            customerId: id
          },
          timeoutMs: Number(options.pushTimeoutMs || 7000)
        }, {
          dedupeKey: `portal-push:${row.id}`,
          priority: kind === 'payment' || kind === 'isolation' ? 9 : 6,
          messageLogId,
          recipientCount: 1
        });
      }
    } catch (error) {
      try {
        const { logger } = require('../config/logger');
        logger.warn(`[CustomerPortal] Gagal memasukkan push pelanggan ${id} ke antrean: ${error.message || String(error)}`);
      } catch (_) {}
    }
  }

  return row;
}

function addPortalNotificationsBulk(customerIds = [], data = {}, options = {}) {
  ensurePortalNotificationsSchema();
  const ids = Array.from(new Set((Array.isArray(customerIds) ? customerIds : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0)));
  if (!ids.length) return 0;

  const tx = db.transaction((resolvedIds) => {
    let inserted = 0;
    resolvedIds.forEach((customerId) => {
      const row = addPortalNotification(customerId, data, options);
      if (row?.id) inserted += 1;
    });
    return inserted;
  });

  return tx(ids);
}

async function deleteCustomer(id) {
  const customer = getCustomerById(id);
  if (customer && networkIntegration.isRadiusCustomer(customer)) {
    await runCustomerNetworkSync(
      `Hapus akses FreeRADIUS pelanggan ${customer.id}`,
      () => networkIntegration.syncRadiusCustomer({ ...customer, status: 'inactive' }, 'delete')
    );
  } else if (customer && customer.connection_type === 'static' && customer.static_ip) {
    const mikrotikSvc = require('./mikrotikService');
    try {
      await mikrotikSvc.removeStaticIp(customer.static_ip, customer.router_id);
    } catch (e) {
      console.error('Failed to remove static IP from MikroTik during customer deletion:', e);
    }
  }
  return db.prepare('DELETE FROM customers WHERE id=?').run(id);
}

function getCustomerStats() {
  return {
    total:     db.prepare('SELECT COUNT(*) as c FROM customers').get().c,
    active:    db.prepare("SELECT COUNT(*) as c FROM customers WHERE status='active'").get().c,
    suspended: db.prepare("SELECT COUNT(*) as c FROM customers WHERE status='suspended'").get().c,
    inactive:  db.prepare("SELECT COUNT(*) as c FROM customers WHERE status='inactive'").get().c,
  };
}

// ─── PACKAGES ────────────────────────────────────────────────
function getAllPackages() {
  return db.prepare(`
    SELECT p.*, COUNT(c.id) as customer_count
    FROM packages p LEFT JOIN customers c ON c.package_id = p.id
    GROUP BY p.id ORDER BY p.price ASC
  `).all();
}

function getPortalPackages(currentPackageId = null) {
  const currentId = Number(currentPackageId || 0) || 0;
  return db.prepare(`
    SELECT *
    FROM packages
    WHERE is_active = 1
      AND (show_in_portal = 1 OR id = ?)
    ORDER BY price ASC, name ASC
  `).all(currentId);
}

function getPackageById(id) {
  return db.prepare('SELECT * FROM packages WHERE id=?').get(id);
}

function parseTaxInclusiveFields(data) {
  const grossPrice = Math.max(0, parseInt(data.price, 10) || 0);
  const includePpn =
    data.include_ppn === 1 ||
    data.include_ppn === '1' ||
    data.include_ppn === true ||
    data.include_ppn === 'true' ||
    data.include_ppn === 'on';
  const ppnPercent = includePpn ? Math.max(0, parseFloat(data.ppn_percent) || 0) : 0;
  const divisor = 1 + (ppnPercent / 100);
  const basePrice = includePpn && divisor > 0
    ? Math.round(grossPrice / divisor)
    : grossPrice;
  return {
    grossPrice,
    includePpn: includePpn ? 1 : 0,
    ppnPercent,
    basePrice
  };
}

function createPackage(data) {
  const down = Math.round(parseFloat(data.speed_down || 0) * 1000);
  const up = Math.round(parseFloat(data.speed_up || 0) * 1000);
  const n_down = Math.round(parseFloat(data.night_speed_down || 0) * 1000);
  const n_up = Math.round(parseFloat(data.night_speed_up || 0) * 1000);
  const f_down = Math.round(parseFloat(data.fup_speed_down || 0) * 1000);
  const f_limit = parseFloat(data.fup_limit_gb || 0);
  const normalProfile = String(data.pppoe_profile || data.name || '').trim();

  const promoPrice = parsePromoPrice(data.promo_price);
  const promoCycles = Math.max(0, parseInt(data.promo_cycles, 10) || 0);
  const prorateFirst = data.prorate_first_invoice ? 1 : 0;
  const tax = parseTaxInclusiveFields(data);

  return db.prepare(`
    INSERT INTO packages (
      name, pppoe_profile, price, price_before_tax, include_ppn, ppn_percent, promo_price, promo_cycles, prorate_first_invoice,
      speed_down, speed_up, 
      use_night_speed, night_profile_name, night_speed_down, night_speed_up, 
      use_fup, fup_profile_name, fup_limit_gb, fup_speed_down, 
      description, show_in_portal
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.name, normalProfile, tax.grossPrice, tax.basePrice, tax.includePpn, tax.ppnPercent, promoPrice, promoCycles, prorateFirst,
    down, up,
    data.use_night_speed ? 1 : 0, data.night_profile_name || null, n_down, n_up,
    data.use_fup ? 1 : 0, data.fup_profile_name || null, f_limit, f_down,
    data.description || '',
    data.show_in_portal ? 1 : 0
  );
}

function parsePromoPrice(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function updatePackage(id, data) {
  const down = Math.round(parseFloat(data.speed_down || 0) * 1000);
  const up = Math.round(parseFloat(data.speed_up || 0) * 1000);
  const n_down = Math.round(parseFloat(data.night_speed_down || 0) * 1000);
  const n_up = Math.round(parseFloat(data.night_speed_up || 0) * 1000);
  const f_down = Math.round(parseFloat(data.fup_speed_down || 0) * 1000);
  const f_limit = parseFloat(data.fup_limit_gb || 0);
  const normalProfile = String(data.pppoe_profile || data.name || '').trim();
  const promoPrice = parsePromoPrice(data.promo_price);
  const promoCycles = Math.max(0, parseInt(data.promo_cycles, 10) || 0);
  const prorateFirst = data.prorate_first_invoice ? 1 : 0;
  const tax = parseTaxInclusiveFields(data);

  return db.prepare(`
    UPDATE packages 
    SET name=?, pppoe_profile=?, price=?, price_before_tax=?, include_ppn=?, ppn_percent=?, promo_price=?, promo_cycles=?, prorate_first_invoice=?,
        speed_down=?, speed_up=?, 
        use_night_speed=?, night_profile_name=?, night_speed_down=?, night_speed_up=?, 
        use_fup=?, fup_profile_name=?, fup_limit_gb=?, fup_speed_down=?, 
        description=?, is_active=?, show_in_portal=? 
    WHERE id=?
  `).run(
    data.name, normalProfile, tax.grossPrice, tax.basePrice, tax.includePpn, tax.ppnPercent, promoPrice, promoCycles, prorateFirst,
    down, up,
    data.use_night_speed ? 1 : 0, data.night_profile_name || null, n_down, n_up,
    data.use_fup ? 1 : 0, data.fup_profile_name || null, f_limit, f_down,
    data.description || '', data.is_active == '1' ? 1 : 0, data.show_in_portal ? 1 : 0, id
  );
}

function deletePackage(id) {
  return db.prepare('DELETE FROM packages WHERE id=?').run(id);
}

function resolvePackageNormalProfile(targetPackage) {
  const packageProfile = String(targetPackage?.pppoe_profile || targetPackage?.name || '').trim();
  return packageProfile || 'default';
}

function normalizeInvoiceAdjustmentMode(mode) {
  const raw = String(mode || 'all_unpaid').trim().toLowerCase();
  if (['all_unpaid', 'from_effective_period', 'none'].includes(raw)) return raw;
  return 'all_unpaid';
}

async function applyCustomerPackageChange(customerId, targetPackageId, options = {}) {
  const cid = Number(customerId || 0);
  const pid = Number(targetPackageId || 0);
  if (!Number.isFinite(cid) || cid <= 0) throw new Error('Pelanggan tidak valid');
  if (!Number.isFinite(pid) || pid <= 0) throw new Error('Paket tujuan tidak valid');

  const customer = getCustomerById(cid);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const targetPackage = getPackageById(pid);
  if (!targetPackage || Number(targetPackage.is_active || 0) !== 1) {
    throw new Error('Paket tujuan tidak tersedia');
  }
  if (options.requirePortalVisibility !== false && Number(targetPackage.show_in_portal || 0) !== 1) {
    throw new Error('Paket ini belum dibuka untuk pelanggan');
  }
  if (Number(customer.package_id || 0) === pid) {
    throw new Error('Paket yang dipilih sudah menjadi paket aktif Anda');
  }

  const currentPackage = customer.package_id ? getPackageById(customer.package_id) : null;
  const targetProfile = resolvePackageNormalProfile(targetPackage);
  const targetInvoiceAmount = applyCustomerDiscountToAmount(customer, targetPackage.price);
  const note = String(options.changeNote || `Paket diubah dari ${currentPackage?.name || '-'} ke ${targetPackage.name}`).trim();
  const invoiceAdjustmentMode = normalizeInvoiceAdjustmentMode(options.invoiceAdjustmentMode);
  const effectiveMonth = Number(options.effectiveMonth || 0) || null;
  const effectiveYear = Number(options.effectiveYear || 0) || null;
  const updatePendingInvoices = db.transaction(() => {
    db.prepare('UPDATE customers SET package_id = ?, normal_pppoe_profile = ?, promo_cycles_used = 0 WHERE id = ?').run(pid, targetProfile, cid);
    if (invoiceAdjustmentMode === 'none') return 0;

    if (invoiceAdjustmentMode === 'from_effective_period' && effectiveMonth && effectiveYear) {
      const updated = db.prepare(`
        UPDATE invoices
        SET amount = ?,
            notes = TRIM(COALESCE(notes, '') || CASE WHEN COALESCE(notes, '') = '' THEN '' ELSE ' | ' END || ?)
        WHERE customer_id = ?
          AND status = 'unpaid'
          AND (
            period_year > ?
            OR (period_year = ? AND period_month >= ?)
          )
      `).run(targetInvoiceAmount, note, cid, effectiveYear, effectiveYear, effectiveMonth);
      return updated.changes || 0;
    }

    const updated = db.prepare(`
      UPDATE invoices
      SET amount = ?,
          notes = TRIM(COALESCE(notes, '') || CASE WHEN COALESCE(notes, '') = '' THEN '' ELSE ' | ' END || ?)
      WHERE customer_id = ? AND status = 'unpaid'
    `).run(targetInvoiceAmount, note, cid);
    return updated.changes || 0;
  });

  const updatedInvoiceCount = updatePendingInvoices();
  const refreshedCustomer = getCustomerById(cid);
  let mikrotikProfileSynced = false;
  let mikrotikSyncSkipped = false;
  let mikrotikSyncMessage = '';
  let mikrotikSessionReset = false;
  let mikrotikSessionResetMessage = '';

  if (refreshedCustomer?.pppoe_username && refreshedCustomer?.router_id) {
    if (String(refreshedCustomer.status || '').toLowerCase() === 'active') {
      try {
        const mikrotikSvc = require('./mikrotikService');
        await mikrotikSvc.setPppoeProfile(refreshedCustomer.pppoe_username, targetProfile, refreshedCustomer.router_id);
        mikrotikProfileSynced = true;
        if (options.resetActiveSession !== false) {
          const kicked = await mikrotikSvc.kickPppoeUser(refreshedCustomer.pppoe_username, refreshedCustomer.router_id);
          mikrotikSessionReset = Boolean(kicked);
          mikrotikSessionResetMessage = kicked
            ? 'Koneksi aktif PPPoE diputus agar pelanggan reconnect dengan profil paket terbaru.'
            : 'Tidak ada sesi PPPoE aktif yang perlu diputus saat perubahan paket diterapkan.';
        }
      } catch (error) {
        mikrotikSyncMessage = error.message || 'Sinkron profil MikroTik gagal';
        logger.warn(`[customerService] Gagal sinkron profil PPPoE saat pindah paket customer ${cid}: ${mikrotikSyncMessage}`);
      }
    } else {
      mikrotikSyncSkipped = true;
      mikrotikSyncMessage = 'Pelanggan sedang tidak aktif/suspend, profil normal disimpan dan akan dipakai saat layanan aktif kembali.';
    }
  } else if (refreshedCustomer?.pppoe_username) {
    mikrotikSyncSkipped = true;
    mikrotikSyncMessage = 'Router pelanggan belum terhubung, jadi profil normal hanya diperbarui di database.';
  }

  return {
    customer: refreshedCustomer,
    currentPackage,
    targetPackage,
    targetProfile,
    updatedInvoiceCount,
    mikrotikProfileSynced,
    mikrotikSyncSkipped,
    mikrotikSyncMessage,
    mikrotikSessionReset,
    mikrotikSessionResetMessage
  };
}

async function applyPortalPackageChange(customerId, targetPackageId) {
  return applyCustomerPackageChange(customerId, targetPackageId, {
    requirePortalVisibility: true,
    invoiceAdjustmentMode: 'all_unpaid',
    changeNote: undefined
  });
}

function findCustomerByAny(val) {
  ensureMissingCustomerCodes();
  if (!val) return null;
  const cleanVal = val.toString().trim();

  const byCode = findCustomerIdByCode(cleanVal);
  if (byCode) return getCustomerById(byCode.id);
  
  // 1. Try Phone (Priority for Login)
  const normalizedPhone = normalizePhoneDigits(cleanVal);
  const rawPhoneDigits = cleanVal.replace(/\D/g, '');
  const phoneCandidates = Array.from(new Set([
    normalizedPhone,
    rawPhoneDigits,
    normalizedPhone ? normalizedPhone.slice(-12) : '',
    normalizedPhone ? normalizedPhone.slice(-11) : '',
    normalizedPhone ? normalizedPhone.slice(-10) : '',
    normalizedPhone ? normalizedPhone.slice(-9) : ''
  ].filter(Boolean)));

  for (const candidate of phoneCandidates) {
    const p1 = db.prepare('SELECT id FROM customers WHERE phone = ?').get(candidate);
    if (p1) return getCustomerById(p1.id);
  }

  if (phoneCandidates.length) {
    for (const candidate of phoneCandidates) {
      const p2 = db.prepare('SELECT id FROM customers WHERE phone LIKE ?').get(`%${candidate}`);
      if (p2) return getCustomerById(p2.id);
    }
  }

  // 2. Try GenieACS Tag atau PPPoE Username (Exact Match)
  const t = db.prepare('SELECT id FROM customers WHERE genieacs_tag = ? OR pppoe_username = ?').get(cleanVal, cleanVal);
  if (t) return getCustomerById(t.id);

  // 3. Try ID if numeric
  if (/^\d+$/.test(cleanVal) && cleanVal.length < 8) {
    const c = getCustomerById(parseInt(cleanVal));
    if (c) return c;
  }
  
  return null;
}

// Login portal harus menolak identitas yang menunjuk ke lebih dari satu akun.
// Urutan pencarian sengaja sama dengan findCustomerByAny agar ID pelanggan
// yang unik tetap menjadi jalan masuk ketika nomor WhatsApp dipakai bersama.
function findCustomerLoginMatches(val) {
  ensureMissingCustomerCodes();
  if (!val) return [];
  const cleanVal = String(val).trim();
  if (!cleanVal) return [];

  const hydrate = (rows) => rows
    .map((row) => getCustomerById(row.id))
    .filter(Boolean);

  const byCode = findCustomerIdByCode(cleanVal);
  if (byCode) return hydrate([byCode]);

  const normalizedPhone = normalizePhoneDigits(cleanVal);
  const rawPhoneDigits = cleanVal.replace(/\D/g, '');
  const phoneCandidates = Array.from(new Set([
    normalizedPhone,
    rawPhoneDigits,
    normalizedPhone ? normalizedPhone.slice(-12) : '',
    normalizedPhone ? normalizedPhone.slice(-11) : '',
    normalizedPhone ? normalizedPhone.slice(-10) : '',
    normalizedPhone ? normalizedPhone.slice(-9) : ''
  ].filter(Boolean)));

  for (const candidate of phoneCandidates) {
    const exactPhone = db.prepare(`
      SELECT id FROM customers WHERE phone = ? ORDER BY id ASC
    `).all(candidate);
    if (exactPhone.length) return hydrate(exactPhone);
  }

  for (const candidate of phoneCandidates) {
    const suffixPhone = db.prepare(`
      SELECT id FROM customers WHERE phone LIKE ? ORDER BY id ASC
    `).all(`%${candidate}`);
    if (suffixPhone.length) return hydrate(suffixPhone);
  }

  const byNetworkIdentity = db.prepare(`
    SELECT id FROM customers
    WHERE genieacs_tag = ? OR pppoe_username = ?
    ORDER BY id ASC
  `).all(cleanVal, cleanVal);
  if (byNetworkIdentity.length) return hydrate(byNetworkIdentity);

  if (/^\d+$/.test(cleanVal) && cleanVal.length < 8) {
    const customer = getCustomerById(parseInt(cleanVal, 10));
    return customer ? [customer] : [];
  }

  return [];
}

function findCustomerByPublicBillingLookup(val) {
  ensureMissingCustomerCodes();
  ensureHotspotBindingSchema();
  if (!val) return null;
  const raw = String(val || '').trim();
  if (!raw) return null;

  const byCode = findCustomerIdByCode(raw);
  if (byCode) return getCustomerById(byCode.id);

  const normalizedPhone = normalizePhoneDigits(raw);
  const rawPhoneDigits = raw.replace(/\D/g, '');
  const phoneCandidates = Array.from(new Set([
    normalizedPhone,
    rawPhoneDigits,
    normalizedPhone && normalizedPhone.startsWith('62') ? `0${normalizedPhone.slice(2)}` : '',
    rawPhoneDigits && rawPhoneDigits.startsWith('62') ? `0${rawPhoneDigits.slice(2)}` : ''
  ].filter(Boolean)));

  for (const candidate of phoneCandidates) {
    const phoneMatch = db.prepare('SELECT id FROM customers WHERE phone = ?').get(candidate);
    if (phoneMatch) return getCustomerById(phoneMatch.id);
  }

  if (/^\d+$/.test(raw) && raw.length < 8) {
    const byId = getCustomerById(Number(raw));
    if (byId) return byId;
  }

  return null;
}

function getExpiredSpeedBoostCustomers(now = new Date()) {
  ensureCustomerCodeSchema();
  const iso = (now instanceof Date ? now : new Date(now)).toISOString();
  return db.prepare(`
    SELECT c.*, p.pppoe_profile AS package_pppoe_profile, p.name AS package_name
    FROM customers c
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE TRIM(COALESCE(c.speed_boost_profile, '')) <> ''
      AND c.speed_boost_until IS NOT NULL
      AND TRIM(c.speed_boost_until) <> ''
      AND datetime(c.speed_boost_until) <= datetime(?)
      AND TRIM(COALESCE(c.pppoe_username, '')) <> ''
  `).all(iso);
}

function clearSpeedBoost(customerId) {
  const id = Number(customerId);
  if (!Number.isFinite(id) || id <= 0) throw new Error('ID pelanggan tidak valid');
  return db.prepare(`
    UPDATE customers
    SET speed_boost_profile = '',
        speed_boost_until = NULL,
        speed_boost_started_at = NULL,
        speed_boost_note = ''
    WHERE id = ?
  `).run(id);
}

function normalizeIsolationHoldMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return ['grace', 'manual', 'normal'].includes(mode) ? mode : 'grace';
}

function getWibDateValue(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function createIsolationHoldFromInput(input = {}, { createdBy = 'Admin', now = new Date() } = {}) {
  const mode = normalizeIsolationHoldMode(input.mode || input.isolation_hold_mode);
  if (mode === 'normal') return null;

  const reason = String(input.reason || input.isolation_hold_reason || 'Kelonggaran pembayaran')
    .trim().slice(0, 240) || 'Kelonggaran pembayaran';
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) throw new Error('Waktu sistem tidak valid.');

  let until = null;
  if (mode === 'grace') {
    const defaultDate = new Date(base.getTime() + (3 * 24 * 60 * 60 * 1000));
    const dateValue = String(input.hold_until || input.isolation_hold_until || getWibDateValue(defaultDate)).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
      throw new Error('Tanggal batas kelonggaran tidak valid.');
    }
    const parsed = new Date(`${dateValue}T23:59:59.999+07:00`);
    if (Number.isNaN(parsed.getTime()) || parsed <= base) {
      throw new Error('Batas kelonggaran harus setelah waktu sekarang.');
    }
    if (parsed.getTime() > base.getTime() + (32 * 24 * 60 * 60 * 1000)) {
      throw new Error('Kelonggaran maksimal 31 hari.');
    }
    until = parsed.toISOString();
  }

  return {
    mode,
    until,
    reason,
    createdAt: base.toISOString(),
    createdBy: String(createdBy || 'Admin').trim().slice(0, 120) || 'Admin'
  };
}

function getIsolationHoldState(customer, now = new Date()) {
  const mode = String(customer?.isolation_hold_mode || '').trim().toLowerCase();
  if (mode === 'manual') return { active: true, expired: false, mode, until: null };
  if (mode !== 'grace') return { active: false, expired: false, mode: '', until: null };
  const until = new Date(customer?.isolation_hold_until || '');
  if (Number.isNaN(until.getTime())) return { active: false, expired: true, mode, until: null };
  const reference = now instanceof Date ? now : new Date(now);
  const active = until.getTime() > reference.getTime();
  return { active, expired: !active, mode, until };
}

function setIsolationHold(customerId, hold) {
  if (!hold) return clearIsolationHold(customerId);
  return db.prepare(`
    UPDATE customers
    SET isolation_hold_mode = ?, isolation_hold_until = ?, isolation_hold_reason = ?,
        isolation_hold_created_at = ?, isolation_hold_created_by = ?
    WHERE id = ?
  `).run(hold.mode, hold.until || null, hold.reason || '', hold.createdAt || new Date().toISOString(), hold.createdBy || '', customerId);
}

function clearIsolationHold(customerId) {
  return db.prepare(`
    UPDATE customers
    SET isolation_hold_mode = '', isolation_hold_until = NULL, isolation_hold_reason = '',
        isolation_hold_created_at = NULL, isolation_hold_created_by = ''
    WHERE id = ?
  `).run(customerId);
}

async function suspendCustomer(id) {
  const customer = getCustomerById(id);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');
  
  const mikrotikSvc = require('./mikrotikService');

  if (networkIntegration.isRadiusCustomer(customer)) {
    await runRequiredCustomerNetworkSync(
      `Sinkron isolir FreeRADIUS pelanggan ${customer.id}`,
      () => networkIntegration.syncRadiusCustomer({ ...customer, status: 'suspended' }, 'suspend')
    );
  } else if (customer.connection_type === 'hotspot_binding') {
    await runRequiredCustomerNetworkSync(`Sinkron isolir hotspot pelanggan ${customer.id}`, () => mikrotikSvc.setHotspotBindingCustomerAccess(customer, false));
  } else if (customer.connection_type === 'static' && customer.static_ip) {
    const pkg = getPackageById(customer.package_id);
    const limit = pkg ? `${Math.round(pkg.speed_up/1000)}M/${Math.round(pkg.speed_down/1000)}M` : '5M/5M';
    await runRequiredCustomerNetworkSync(`Sinkron isolir IP statis pelanggan ${customer.id}`, () => mikrotikSvc.manageStaticIp({
      ip: customer.static_ip,
      name: customer.name,
      limit: limit,
      isolate: true
    }, customer.router_id));
  } else if (customer.pppoe_username) {
    const isolirProfile = customer.isolir_profile || 'BEATISOLIR';
    if (customer.router_id) {
      try {
        await withOperationalTimeout(
          mikrotikSvc.ensurePppProfileIsolirAddressListHook(isolirProfile, customer.router_id),
          12000,
          `Address-list profil isolir ${isolirProfile}`
        );
      } catch (e) {
        logger.warn(`[suspendCustomer] Address-list profil isolir "${isolirProfile}" di router ${customer.router_id}: ${e.message}`);
      }
    }
    let previousProfile = '';
    let normalProfileExists = false;
    await runRequiredCustomerNetworkSync(
      `Sinkron isolir PPPoE pelanggan ${customer.id}`,
      async () => {
        const result = await mikrotikSvc.setPppoeProfile(customer.pppoe_username, isolirProfile, customer.router_id, {
          forceKick: true, capturePreviousProfile: true, normalProfile: customer.normal_pppoe_profile
        });
        previousProfile = String(result?.previousProfile || '').trim();
        normalProfileExists = result?.normalProfileExists === true;
        return result;
      }
    );
    // Simpan profil yang benar-benar dipakai router sebelum isolir. Nama profil
    // paket billing dapat berbeda antar-router; profil boost bukan profil normal.
    if (!normalProfileExists && previousProfile && previousProfile !== isolirProfile
        && previousProfile !== String(customer.speed_boost_profile || '').trim()) {
      customer.normal_pppoe_profile = previousProfile;
    }
  }
  // Billing mengikuti hasil jaringan. Jika dependensi gagal, status lama dipertahankan
  // agar pelanggan tidak terlihat terisolir padahal akses router belum berubah.
  updateCustomer(id, { ...customer, status: 'suspended' });
  clearIsolationHold(id);
  addPortalNotification(id, {
    kind: 'suspension',
    tab: 'billing',
    title: 'Layanan diisolir sementara',
    body: 'Masih ada tagihan yang belum lunas. Silakan cek tagihan atau hubungi admin untuk bantuan.'
  }, { dedupeWindowMs: 6 * 60 * 60 * 1000 });
  return true;
}

async function activateCustomer(id, options = {}) {
  const customer = getCustomerById(id);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const isolationHold = Object.prototype.hasOwnProperty.call(options, 'isolationHold')
    ? options.isolationHold
    : null;
  const mikrotikSvc = require('./mikrotikService');

  if (networkIntegration.isRadiusCustomer(customer)) {
    await runRequiredCustomerNetworkSync(
      `Sinkron aktif FreeRADIUS pelanggan ${customer.id}`,
      () => networkIntegration.syncRadiusCustomer({ ...customer, status: 'active' }, 'activate')
    );
  } else if (customer.connection_type === 'hotspot_binding') {
    await runRequiredCustomerNetworkSync(`Sinkron aktif hotspot pelanggan ${customer.id}`, () => mikrotikSvc.setHotspotBindingCustomerAccess(customer, true));
  } else if (customer.connection_type === 'static' && customer.static_ip) {
    const pkg = getPackageById(customer.package_id);
    const limit = pkg ? `${Math.round(pkg.speed_up/1000)}M/${Math.round(pkg.speed_down/1000)}M` : '5M/5M';
    await runRequiredCustomerNetworkSync(`Sinkron aktif IP statis pelanggan ${customer.id}`, () => mikrotikSvc.manageStaticIp({
      ip: customer.static_ip,
      name: customer.name,
      limit: limit,
      isolate: false
    }, customer.router_id));
  } else if (customer.pppoe_username) {
    const pkg = getPackageById(customer.package_id);
    const boostActive = customer.speed_boost_profile && Date.parse(customer.speed_boost_until) > Date.now();
    const targetProfile = boostActive ? customer.speed_boost_profile : (customer.normal_pppoe_profile || (pkg ? (pkg.pppoe_profile || pkg.name) : 'default'));
    const recovering = ['suspended', 'inactive', 'isolir', 'isolated', 'nonaktif', 'nonactive'].includes(String(customer.status || '').trim().toLowerCase());
    const commentDay = recovering ? Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', day: 'numeric' }).format(new Date())) : customer.isolate_day;
    await runRequiredCustomerNetworkSync(`Sinkron aktif PPPoE pelanggan ${customer.id}`, () => mikrotikSvc.setPppoeProfile(customer.pppoe_username, targetProfile, customer.router_id, { forceKick: true, comment: formatPppoeComment({ ...customer, isolate_day: commentDay }) }));
  }

  // Status billing baru boleh aktif setelah perubahan akses jaringan berhasil.
  // Jika router/RADIUS gagal, pelanggan tetap berstatus sebelumnya dan aman untuk di-retry.
  db.transaction(() => {
    const current = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
    const recovering = ['suspended', 'inactive', 'isolir', 'isolated', 'nonaktif', 'nonactive'].includes(String(current.status || '').trim().toLowerCase());
    const reopenDay = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', day: 'numeric' }).format(new Date()));
    updateCustomer(id, { ...current, status: 'active', isolate_day: recovering && current.customer_type !== 'survey' ? reopenDay : current.isolate_day });
    setIsolationHold(id, isolationHold);
    require('./prepaidPackageService').activated(id,recovering);
  })();

  if (customer.phone) {
    const groupLink = String(getSetting('whatsapp_group_invite_link', '') || '').trim();
    const template = String(
      getSetting('whatsapp_reactivation_message', defaultReactivationWhatsappTemplate(getSetting('company_header', 'ISP'))) ||
      defaultReactivationWhatsappTemplate(getSetting('company_header', 'ISP'))
    ).trim();
    const normalMessage = fillWhatsappTemplate(template, {
      nama: customer.name || 'Pelanggan',
      id_pelanggan: require('./publicLinkService').customerMessageCode(customer),
      paket: customer.package_name || '-',
      link: buildCustomerCheckBillingLink(customer),
      portal_link: buildCustomerPortalLoginLink(),
      login_id: String(customer.pppoe_username || customer.genieacs_tag || customer.phone || customer.id || '').trim(),
      group_link: groupLink,
      group_line: groupLink ? `Grup pelanggan: ${groupLink}` : '',
      company: getSetting('company_header', 'ISP')
    });
    const holdUntilLabel = isolationHold?.until
      ? new Date(isolationHold.until).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'long', year: 'numeric' })
      : '';
    const message = isolationHold
      ? [
          `Halo ${customer.name || 'Pelanggan'}, layanan internet Anda telah dibuka sementara oleh admin.`,
          `ID Pelanggan: ${customerMessageCode(customer)}`,
          isolationHold.mode === 'grace' ? `Batas kelonggaran: ${holdUntilLabel}.` : 'Layanan akan tetap terbuka sampai ada tindak lanjut admin.',
          'Tagihan yang belum lunas tetap tercatat. Mohon selesaikan pembayaran sesuai kesepakatan.',
          `Cek tagihan: ${buildCustomerCheckBillingLink(customer)}`
        ].join('\n')
      : normalMessage;
    withOperationalTimeout(
      trySendLifecycleWhatsapp(customer.phone, message, isolationHold ? 'temporary_reactivation' : 'reactivation'),
      12000,
      `WhatsApp reaktivasi pelanggan ${customer.id}`
    ).catch((error) => {
      logger.warn(`[customerService] WhatsApp reaktivasi pelanggan ${customer.id} gagal/timeout: ${error.message || String(error)}`);
    });
  }
  addPortalNotification(id, {
    kind: 'reactivation',
    tab: isolationHold ? 'billing' : 'home',
    title: isolationHold ? 'Layanan dibuka sementara' : 'Layanan aktif kembali',
    body: isolationHold
      ? (isolationHold.mode === 'grace'
          ? `Admin memberi kelonggaran sampai ${new Date(isolationHold.until).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'long', year: 'numeric' })}. Tagihan tetap perlu diselesaikan.`
          : 'Layanan dibuka sementara oleh admin. Tagihan yang belum lunas tetap tercatat.')
      : 'Pembayaran atau aktivasi Anda sudah kami terima. Internet bisa dipakai kembali seperti biasa.'
  }, { dedupeWindowMs: 6 * 60 * 60 * 1000 });
  return true;
}

module.exports = {
  reserveRegistrationIdentity, formatPppoeComment, preservePppoeCommentNotes, findCustomerIdByCode,
  getAllCustomers, getCustomersPage, getCustomerServiceCounts, getCustomerById, createCustomer, updateCustomer, deleteCustomer, getCustomerStats,
  getAllPackages, getPortalPackages, getPackageById, createPackage, updatePackage, deletePackage, applyCustomerPackageChange, applyPortalPackageChange,
  suspendCustomer, activateCustomer, findCustomerByAny, findCustomerLoginMatches, findCustomerByPublicBillingLookup, updateCustomerCablePath, updateCustomerGenieAcsTag, updateCustomerMapLocation, updateCustomerOdpLink,
  normalizeIsolationHoldMode, createIsolationHoldFromInput, getIsolationHoldState, setIsolationHold, clearIsolationHold,
  updateCustomerWifiPasswordState,
  resetPromoCyclesUsed, markPortalNotificationsSeen, markPortalNotificationRead, pruneOldPortalNotifications, getPortalNotifications, deletePortalNotification, addPortalNotification, addPortalNotificationsBulk,
  getCustomerSearchSuggestions, getExpiredSpeedBoostCustomers, clearSpeedBoost
};
