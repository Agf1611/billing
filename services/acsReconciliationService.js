const db = require('../config/database');
const customerDevice = require('./customerDeviceService');
const { getPppConnections, getDeviceSerial } = require('./acsDeviceIdentity');

function normalizeKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function readPath(source, path) {
  let current = source;
  for (const part of String(path || '').split('.')) {
    if (!current || typeof current !== 'object' || !(part in current)) return '';
    current = current[part];
    if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, '_value')) {
      current = current._value;
    }
  }
  return String(current == null ? '' : current).trim();
}

function buildDeviceIndexes(devices = []) {
  const indexes = {
    tag: new Map(),
    serial: new Map(),
    pppoe: new Map()
  };
  const deviceById = new Map();

  function add(index, value, deviceId) {
    const key = normalizeKey(value);
    if (!key || !deviceId) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(deviceId);
  }

  for (const device of Array.isArray(devices) ? devices : []) {
    const deviceId = String(device?._id || '').trim();
    if (!deviceId) continue;
    const serial = getDeviceSerial(device);
    deviceById.set(deviceId, { deviceId, serial });
    add(indexes.tag, deviceId, deviceId);
    for (const tag of Array.isArray(device?._tags) ? device._tags : []) add(indexes.tag, tag, deviceId);
    add(indexes.serial, serial, deviceId);
    for (const connection of getPppConnections(device)) add(indexes.pppoe, connection.username, deviceId);
  }

  return { indexes, deviceById };
}

function buildReconciliationReport(customers = [], devices = []) {
  const { indexes, deviceById } = buildDeviceIndexes(devices);
  const provisional = [];

  for (const customer of Array.isArray(customers) ? customers : []) {
    const configuredTag = String(customer?.genieacs_tag || '').trim();
    const serial = String(customer?.device_serial_number || '').trim();
    const pppoe = String(customer?.pppoe_username || '').trim();
    const signals = [
      { source: 'tag', value: configuredTag, ids: indexes.tag.get(normalizeKey(configuredTag)) || new Set() },
      { source: 'serial', value: serial, ids: indexes.serial.get(normalizeKey(serial)) || new Set() },
      { source: 'pppoe', value: pppoe, ids: indexes.pppoe.get(normalizeKey(pppoe)) || new Set() }
    ].filter((signal) => signal.value && signal.ids.size > 0);
    const candidateIds = new Set(signals.flatMap((signal) => [...signal.ids]));
    let status = 'unmatched';
    let reason = 'no_matching_device';
    let deviceId = '';

    if (candidateIds.size === 1) {
      deviceId = [...candidateIds][0];
      if (configuredTag && !(indexes.tag.get(normalizeKey(configuredTag)) || new Set()).has(deviceId)) {
        status = 'review';
        reason = 'stale_configured_tag';
      } else {
        status = 'unique';
        reason = configuredTag ? 'already_linked' : `matched_by_${signals[0]?.source || 'identity'}`;
      }
    } else if (candidateIds.size > 1) {
      status = 'ambiguous';
      reason = signals.some((signal) => signal.ids.size > 1)
        ? 'duplicate_device_identity'
        : 'conflicting_customer_identities';
    }

    const device = deviceById.get(deviceId) || null;
    provisional.push({
      customerId: Number(customer.id),
      customerCode: String(customer.customer_code || ''),
      customerName: String(customer.name || ''),
      routerId: Number(customer.router_id || 0) || null,
      status,
      reason,
      matchedBy: signals.map((signal) => signal.source),
      deviceId,
      currentTag: configuredTag,
      currentSerial: serial,
      proposedTag: !configuredTag && deviceId && deviceId.length <= 128 && !/[\u0000-\u001f\u007f]/.test(deviceId) ? deviceId : '',
      proposedSerial: !serial ? String(device?.serial || '').slice(0, 160) : ''
    });
  }

  const owners = new Map();
  for (const row of provisional.filter((item) => item.status === 'unique' && item.deviceId)) {
    if (!owners.has(row.deviceId)) owners.set(row.deviceId, []);
    owners.get(row.deviceId).push(row);
  }
  for (const rows of owners.values()) {
    if (rows.length <= 1) continue;
    for (const row of rows) {
      row.status = 'ambiguous';
      row.reason = 'device_matches_multiple_customers';
      row.proposedTag = '';
      row.proposedSerial = '';
    }
  }

  for (const row of provisional) {
    row.safeToApply = row.status === 'unique'
      && Boolean(row.proposedTag || row.proposedSerial)
      && row.reason !== 'already_linked';
  }

  const stats = {
    customers: provisional.length,
    devices: deviceById.size,
    linked: provisional.filter((row) => row.status === 'unique' && !row.safeToApply).length,
    safeToApply: provisional.filter((row) => row.safeToApply).length,
    ambiguous: provisional.filter((row) => row.status === 'ambiguous').length,
    review: provisional.filter((row) => row.status === 'review').length,
    unmatched: provisional.filter((row) => row.status === 'unmatched').length
  };

  return { stats, rows: provisional };
}

function loadCustomers() {
  return db.prepare(`
    SELECT id, customer_code, name, status, router_id, genieacs_tag,
           pppoe_username, device_serial_number
    FROM customers
    WHERE COALESCE(customer_type, 'existing') <> 'survey'
    ORDER BY id ASC
  `).all();
}

function applySafeRows(report) {
  const update = db.prepare(`
    UPDATE customers
    SET genieacs_tag = ?, device_serial_number = ?
    WHERE id = ?
      AND TRIM(COALESCE(genieacs_tag, '')) = ?
      AND TRIM(COALESCE(device_serial_number, '')) = ?
  `);
  return db.transaction(() => {
    const applied = [];
    for (const row of report.rows.filter((item) => item.safeToApply)) {
      const nextTag = row.currentTag || row.proposedTag;
      const nextSerial = row.currentSerial || row.proposedSerial;
      const result = update.run(nextTag, nextSerial, row.customerId, row.currentTag, row.currentSerial);
      if (result.changes === 1) applied.push(row.customerId);
    }
    return applied;
  })();
}

async function reconcile(options = {}) {
  const devicesResult = await customerDevice.listAllDevices(Number(options.limit || 2000), {
    profile: 'summary',
    timeoutMs: Number(options.timeoutMs || 45000),
    cacheTtlMs: options.forceRefresh === false ? 60000 : 0,
    staleTtlMs: options.forceRefresh === false ? 300000 : 0,
    forceRefresh: options.forceRefresh !== false
  });
  if (!devicesResult?.ok) throw new Error(devicesResult?.message || 'Daftar perangkat GenieACS tidak dapat dibaca.');
  const report = buildReconciliationReport(loadCustomers(), devicesResult.devices);
  const appliedCustomerIds = options.apply === true ? applySafeRows(report) : [];
  return {
    ...report,
    applied: appliedCustomerIds.length,
    appliedCustomerIds,
    generatedAt: new Date().toISOString()
  };
}

module.exports = {
  normalizeKey,
  readPath,
  getDeviceSerial,
  buildDeviceIndexes,
  buildReconciliationReport,
  applySafeRows,
  reconcile
};
