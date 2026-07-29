const crypto = require('crypto');
const db = require('../config/database');

const CHARSETS = {
  numbers: '0123456789',
  letters: 'abcdefghjkmnpqrstuvwxyz',
  mixed: 'abcdefghjkmnpqrstuvwxyz23456789'
};

function normalizeCode(value) {
  return String(value || '').trim().toLowerCase();
}

function generateCode(length = 6, charset = 'numbers') {
  const size = Math.max(1, Math.min(24, Number(length) || 6));
  const chars = CHARSETS[charset] || CHARSETS.numbers;
  let result = '';
  for (let index = 0; index < size; index += 1) {
    result += chars[crypto.randomInt(0, chars.length)];
  }
  if (charset === 'numbers' && result[0] === '0') {
    result = String(crypto.randomInt(1, 10)) + result.slice(1);
  }
  return result;
}

function reserveCode(code, options = {}) {
  const displayCode = String(code || '').trim();
  const normalizedCode = normalizeCode(displayCode);
  if (!normalizedCode) return null;

  const reservationKey = crypto.randomUUID();
  const result = db.prepare(`
    INSERT OR IGNORE INTO voucher_code_registry (
      normalized_code, code, source, source_id, router_id, reservation_key
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    normalizedCode,
    displayCode,
    String(options.source || 'voucher').trim() || 'voucher',
    Number(options.sourceId || 0) || null,
    options.routerId == null ? null : Number(options.routerId),
    reservationKey
  );

  if (!result.changes) return null;
  return { code: displayCode, normalizedCode, reservationKey };
}

function createReservedCode(options = {}) {
  const prefix = String(options.prefix || '').trim();
  const totalLength = Math.max(prefix.length + 1, Math.min(24, Number(options.length || 6) || 6));
  const coreLength = Math.max(1, totalLength - prefix.length);
  const attempts = Math.max(10, Math.min(500, Number(options.maxAttempts || 100) || 100));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const code = prefix + generateCode(coreLength, options.charset || 'numbers');
    const reservation = reserveCode(code, options);
    if (reservation) return reservation;
  }
  throw new Error('Ruang kode voucher hampir habis. Tambah panjang kode lalu coba lagi.');
}

function finalizeReservation(reservation, options = {}) {
  if (!reservation?.normalizedCode || !reservation?.reservationKey) return false;
  const result = db.prepare(`
    UPDATE voucher_code_registry
    SET source = ?, source_id = ?, router_id = ?
    WHERE normalized_code = ? AND reservation_key = ?
  `).run(
    String(options.source || 'voucher').trim() || 'voucher',
    Number(options.sourceId || 0) || null,
    options.routerId == null ? null : Number(options.routerId),
    reservation.normalizedCode,
    reservation.reservationKey
  );
  return result.changes > 0;
}

function releaseReservation(reservation) {
  if (!reservation?.normalizedCode || !reservation?.reservationKey) return false;
  const result = db.prepare(`
    DELETE FROM voucher_code_registry
    WHERE normalized_code = ? AND reservation_key = ?
  `).run(reservation.normalizedCode, reservation.reservationKey);
  return result.changes > 0;
}

module.exports = {
  normalizeCode,
  generateCode,
  reserveCode,
  createReservedCode,
  finalizeReservation,
  releaseReservation
};
