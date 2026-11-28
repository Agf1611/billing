const crypto = require('crypto');
const db = require('../config/database');

const PROCESSING_STALE_MINUTES = 10;

function normalizeProvider(value) {
  return String(value || 'unknown').trim().toLowerCase().slice(0, 80) || 'unknown';
}

function normalizeEventKey(value) {
  const key = String(value || '').trim();
  if (!key) throw new Error('Event key pembayaran kosong');
  return key.slice(0, 240);
}

function stablePayload(value) {
  if (value == null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return `[${value.map(stablePayload).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stablePayload(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(stablePayload(payload)).digest('hex');
}

function buildGatewayEventKey({ orderId, referenceId, payload } = {}) {
  const order = String(orderId || '').trim();
  const reference = String(referenceId || '').trim();
  if (order || reference) return `order:${order || '-'}|reference:${reference || '-'}`;
  return `payload:${hashPayload(payload)}`;
}

function claimEvent({ provider, eventKey, payload } = {}) {
  const normalizedProvider = normalizeProvider(provider);
  const normalizedKey = normalizeEventKey(eventKey);
  const payloadHash = hashPayload(payload);
  const claim = db.transaction(() => {
    const existing = db.prepare(`
      SELECT * FROM payment_webhook_events
      WHERE provider=? AND event_key=?
    `).get(normalizedProvider, normalizedKey);

    if (!existing) {
      const inserted = db.prepare(`
        INSERT INTO payment_webhook_events (provider, event_key, payload_hash, status)
        VALUES (?, ?, ?, 'processing')
      `).run(normalizedProvider, normalizedKey, payloadHash);
      return {
        claimed: true,
        duplicate: false,
        event: db.prepare('SELECT * FROM payment_webhook_events WHERE id=?').get(inserted.lastInsertRowid)
      };
    }

    const status = String(existing.status || '').toLowerCase();
    const stale = Boolean(db.prepare(`
      SELECT 1 AS stale
      WHERE datetime(?) <= datetime('now', ?)
    `).get(existing.updated_at || existing.created_at, `-${PROCESSING_STALE_MINUTES} minutes`)?.stale);
    const canRetry = status === 'failed' || (status === 'processing' && stale);
    if (!canRetry) return { claimed: false, duplicate: true, event: existing };

    db.prepare(`
      UPDATE payment_webhook_events
      SET status='processing', payload_hash=?, attempts=attempts+1,
          last_error='', updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(payloadHash, existing.id);
    return {
      claimed: true,
      duplicate: false,
      retried: true,
      event: db.prepare('SELECT * FROM payment_webhook_events WHERE id=?').get(existing.id)
    };
  });
  return claim();
}

function completeEvent(eventId, { entityType = '', entityId = null } = {}) {
  return db.prepare(`
    UPDATE payment_webhook_events
    SET status='completed', entity_type=?, entity_id=?, last_error='',
        processed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(String(entityType || '').slice(0, 50), Number(entityId || 0) || null, Number(eventId || 0));
}

function failEvent(eventId, error) {
  return db.prepare(`
    UPDATE payment_webhook_events
    SET status='failed', last_error=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(String(error?.message || error || 'Gagal memproses webhook').slice(0, 1000), Number(eventId || 0));
}

function getEvent(eventId) {
  return db.prepare('SELECT * FROM payment_webhook_events WHERE id=?').get(Number(eventId || 0));
}

function hasGatewayAttemptClaim({ gateway = '', orderId = '', reference = '' } = {}) {
  const provider = String(gateway || '').trim().toLowerCase();
  const order = String(orderId || '').trim();
  const ref = String(reference || '').trim();
  if (!provider || (!order && !ref)) return false;
  return Boolean(db.prepare(`
    SELECT 1 FROM payment_attempts
    WHERE lower(gateway)=? AND ((? <> '' AND order_id=?) OR (? <> '' AND reference=?))
    LIMIT 1
  `).get(provider, order, order, ref, ref));
}

function findLegacyGatewayInvoices({ gateway = '', orderId = '', reference = '' } = {}) {
  const provider = String(gateway || '').trim().toLowerCase();
  const order = String(orderId || '').trim();
  const ref = String(reference || '').trim();
  if (!provider || (!order && !ref)) return { invoices: [], ambiguous: false };
  const invoices = db.prepare(`
    SELECT * FROM invoices
    WHERE lower(trim(payment_gateway))=?
      AND ${order ? 'payment_order_id=?' : 'payment_reference=?'}
    ORDER BY id ASC
  `).all(provider, order || ref);
  if (!invoices.length) return { invoices: [], ambiguous: false };
  const customerId = Number(invoices[0].customer_id || 0);
  const ambiguous = !customerId || invoices.some((invoice) => (
    Number(invoice.customer_id || 0) !== customerId
    || (order && ref && String(invoice.payment_reference || '').trim()
      && String(invoice.payment_reference || '').trim() !== ref)
  ));
  return { invoices: ambiguous ? [] : invoices, ambiguous };
}

function validateLegacyBulkInvoices(storedInvoices = [], metadata = {}) {
  const ids = [...new Set((Array.isArray(metadata.invoiceIds) ? metadata.invoiceIds : [])
    .map((id) => Number(id || 0)).filter((id) => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  const storedIds = storedInvoices.map((invoice) => Number(invoice.id || 0)).sort((a, b) => a - b);
  const customerId = Number(metadata.customerId || 0);
  const totalAmount = Number(metadata.totalAmount || 0);
  if (ids.length < 2 || ids.length !== storedIds.length || !customerId
    || !ids.every((id, index) => id === storedIds[index]) || !Number.isSafeInteger(totalAmount) || totalAmount <= 0) return false;
  const placeholders = ids.map(() => '?').join(',');
  const current = db.prepare(`SELECT id, customer_id, amount FROM invoices WHERE id IN (${placeholders})`).all(...ids);
  return current.length === ids.length
    && current.every((invoice) => Number(invoice.customer_id) === customerId)
    && current.reduce((sum, invoice) => sum + Number(invoice.amount || 0), 0) === totalAmount;
}

module.exports = {
  hashPayload,
  buildGatewayEventKey,
  claimEvent,
  completeEvent,
  failEvent,
  getEvent,
  hasGatewayAttemptClaim,
  findLegacyGatewayInvoices,
  validateLegacyBulkInvoices
};
