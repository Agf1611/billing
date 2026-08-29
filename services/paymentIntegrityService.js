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

module.exports = {
  hashPayload,
  buildGatewayEventKey,
  claimEvent,
  completeEvent,
  failEvent,
  getEvent
};
