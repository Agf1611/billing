const db = require('../config/database');

const CUSTOMER_TYPES = new Set(['new', 'existing', 'survey']);
const BILLING_TYPES = new Set(['prepaid', 'postpaid', 'package']);
const INCENTIVE_MODES = new Set(['none', 'nominal', 'percentage']);

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 18);
}

function normalizeCustomerType(value, fallback = 'existing') {
  const type = String(value || '').trim().toLowerCase();
  return CUSTOMER_TYPES.has(type) ? type : fallback;
}

function normalizeBillingType(value, fallback = 'prepaid') {
  const type = String(value || '').trim().toLowerCase();
  return BILLING_TYPES.has(type) ? type : fallback;
}

function normalizeIncentiveMode(value, fallback = 'none') {
  const mode = String(value || '').trim().toLowerCase();
  return INCENTIVE_MODES.has(mode) ? mode : fallback;
}

function normalizeCommercialPayload(data = {}, current = {}) {
  const customerType = normalizeCustomerType(data.customer_type, current.customer_type || 'existing');
  const billingType = normalizeBillingType(data.billing_type, current.billing_type || 'prepaid');
  const salesValue = data.sales_id !== undefined ? data.sales_id : current.sales_id;
  const areaValue = data.area_id !== undefined ? data.area_id : current.area_id;
  const salesId = Number(salesValue || 0) > 0 ? Number(salesValue) : null;
  const areaId = Number(areaValue || 0) > 0 ? Number(areaValue) : null;
  const incentiveMode = salesId
    ? normalizeIncentiveMode(data.incentive_mode, current.incentive_mode || 'none')
    : 'none';
  const rawIncentiveValue = data.incentive_value !== undefined ? data.incentive_value : current.incentive_value;
  let incentiveValue = Number(rawIncentiveValue || 0);
  if (!Number.isFinite(incentiveValue) || incentiveValue < 0) throw new Error('Nilai insentif harus berupa angka positif atau nol.');
  if (incentiveMode === 'percentage') incentiveValue = Math.min(100, incentiveValue);
  if (incentiveMode === 'none') incentiveValue = 0;
  return {
    areaId,
    customerType,
    billingType,
    billingStartedAt: String(data.billing_started_at !== undefined ? (data.billing_started_at || '') : (current.billing_started_at || data.install_date || '')).trim() || null,
    onuName: String(data.onu_name !== undefined ? data.onu_name : (current.onu_name || '')).trim().slice(0, 160),
    deviceSerialNumber: String(data.device_serial_number !== undefined ? data.device_serial_number : (current.device_serial_number || '')).trim().slice(0, 160),
    salesId,
    incentiveMode,
    incentiveValue,
    dhcpServer: String(data.dhcp_server !== undefined ? data.dhcp_server : (current.dhcp_server || '')).trim().slice(0, 120)
  };
}

function listAreas({ includeInactive = false } = {}) {
  return db.prepare(`SELECT * FROM service_areas ${includeInactive ? '' : 'WHERE is_active=1'} ORDER BY sort_order ASC, name COLLATE NOCASE ASC`).all();
}

function saveArea(data = {}, id = 0) {
  const name = String(data.name || '').trim().slice(0, 120);
  if (!name) throw new Error('Nama area wajib diisi.');
  const payload = [String(data.code || '').trim().slice(0, 40), String(data.notes || '').trim().slice(0, 500), Number.parseInt(data.sort_order, 10) || 0, Number(data.is_active) === 0 ? 0 : 1];
  if (Number(id) > 0) {
    db.prepare('UPDATE service_areas SET name=?, code=?, notes=?, sort_order=?, is_active=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(name, ...payload, Number(id));
    return Number(id);
  }
  return Number(db.prepare('INSERT INTO service_areas (name, code, notes, sort_order, is_active) VALUES (?, ?, ?, ?, ?)').run(name, ...payload).lastInsertRowid);
}

function listSales({ includeInactive = false } = {}) {
  return db.prepare(`SELECT * FROM sales_people ${includeInactive ? '' : 'WHERE is_active=1'} ORDER BY name COLLATE NOCASE ASC`).all();
}

function saveSales(data = {}, id = 0) {
  const name = String(data.name || '').trim().slice(0, 140);
  if (!name) throw new Error('Nama sales wajib diisi.');
  const payload = [normalizePhone(data.phone), String(data.notes || '').trim().slice(0, 500), Number(data.is_active) === 0 ? 0 : 1];
  if (Number(id) > 0) {
    db.prepare('UPDATE sales_people SET name=?, phone=?, notes=?, is_active=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(name, ...payload, Number(id));
    return Number(id);
  }
  return Number(db.prepare('INSERT INTO sales_people (name, phone, notes, is_active) VALUES (?, ?, ?, ?)').run(name, ...payload).lastInsertRowid);
}

function assertReferences(payload = {}) {
  for (const id of [payload.areaId, payload.salesId]) {
    if (id !== null && id !== undefined && (!Number.isSafeInteger(id) || id <= 0)) throw new Error('Pilihan area atau sales tidak valid.');
  }
  if (payload.billingStartedAt) {
    const raw = payload.billingStartedAt;
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) throw new Error('Tanggal mulai billing tidak valid.');
  }
  if (payload.areaId && !db.prepare('SELECT id FROM service_areas WHERE id=?').get(payload.areaId)) throw new Error('Area layanan tidak ditemukan.');
  if (payload.salesId && !db.prepare('SELECT id FROM sales_people WHERE id=?').get(payload.salesId)) throw new Error('Sales tidak ditemukan.');
  if (payload.customerType === 'survey') return;
  if (payload.billingType === 'postpaid' && !payload.billingStartedAt) throw new Error('Tanggal mulai billing pascabayar wajib diisi.');
}

module.exports = {
  CUSTOMER_TYPES,
  BILLING_TYPES,
  INCENTIVE_MODES,
  normalizeCustomerType,
  normalizeBillingType,
  normalizeIncentiveMode,
  normalizeCommercialPayload,
  listAreas,
  saveArea,
  listSales,
  saveSales,
  assertReferences
};
