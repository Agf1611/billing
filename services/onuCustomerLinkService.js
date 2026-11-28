// Exact identifiers only: never infer ownership from a WiFi name or partial tag.
function key(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ['', '-', 'n/a', 'null', 'undefined'].includes(normalized) ? '' : normalized;
}

function createMatcher(customers = []) {
  const indexes = {serial: new Map(), pppoe: new Map(), tag: new Map()};
  const records = new Map();
  function add(index, value, id) {
    const normalized = key(value);
    if (!normalized) return;
    if (!index.has(normalized)) index.set(normalized, new Set());
    index.get(normalized).add(id);
  }
  for (const customer of customers) {
    const id = Number(customer.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    records.set(id, customer);
    add(indexes.serial, customer.device_serial_number, id);
    add(indexes.pppoe, customer.pppoe_username, id);
    // A legacy ACS tag can also be the customer's PPPoE username.
    add(indexes.tag, customer.genieacs_tag, id);
    add(indexes.tag, customer.pppoe_username, id);
  }
  return device => {
    const candidates = new Set();
    function collect(index, value) {
      for (const id of index.get(key(value)) || []) candidates.add(id);
    }
    collect(indexes.serial, device.serialNumber);
    collect(indexes.pppoe, device.pppoeUsername);
    for (const tag of Array.isArray(device.tags) ? device.tags : []) collect(indexes.tag, tag);
    if (candidates.size !== 1) return {
      customerId: null, customerName: '', customerMatchStatus: candidates.size ? 'ambiguous' : 'unlinked'
    };
    const customerId = [...candidates][0];
    return {customerId, customerName: String(records.get(customerId).name || ''), customerMatchStatus: 'matched'};
  };
}

function loadMatcher(db) {
  return createMatcher(db.prepare(`
    SELECT id, name, genieacs_tag, pppoe_username, device_serial_number FROM customers
  `).all());
}

module.exports = {createMatcher, loadMatcher};
