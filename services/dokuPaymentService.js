const crypto = require('crypto');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const attempts = require('./paymentAttemptService');
const adapter = require('./dokuCheckoutAdapter');
const { logger } = require('../config/logger');
const NOTIFICATION_PATH = '/customer/payment/doku/notification';
function context(attempt) {
  try { return JSON.parse(attempt.gateway_context_json || '{}'); } catch (_) { return {}; }
}
function credentials(attempt) {
  const saved = context(attempt);
  const c = adapter.config(getSettingsWithCache(), saved.environment);
  if (!saved.clientId || saved.clientId !== c.clientId || !c.secret) throw new Error('DOKU_CREDENTIALS_UNAVAILABLE');
  return c;
}
function token(attempt, expires = Date.now() + 86400000) {
  const secret = getSettingsWithCache().session_secret;
  if (!secret) throw new Error('Konfigurasi keamanan belum tersedia.');
  const payload = Buffer.from(JSON.stringify({ purpose: 'doku-status-receipt', id: attempt.id, order: attempt.order_id, exp: expires })).toString('base64url');
  return payload + '.' + crypto.createHmac('sha256', secret).update('doku-return:' + payload).digest('base64url');
}
function fromToken(value) {
  try {
    const [payload, sig, extra] = String(value || '').split('.');
    const secret = getSettingsWithCache().session_secret;
    if (extra || !secret || !adapter.safeEqual(sig, crypto.createHmac('sha256', secret).update('doku-return:' + payload).digest('base64url'))) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const attempt = attempts.getAttemptById(data.id);
    return data.purpose === 'doku-status-receipt' && data.exp > Date.now() && attempt?.gateway === 'doku' && attempt.order_id === data.order ? attempt : null;
  } catch (_) { return null; }
}
function returnPath(attempt) { return `/customer/payment/doku/return?t=${encodeURIComponent(token(attempt))}`; }
async function create({ customerId, invoiceIds, baseUrl }) {
  const settings = getSettingsWithCache();
  if (String(settings.default_gateway).toLowerCase() !== 'doku' || !adapter.ready(settings)) throw new Error('DOKU belum aktif atau konfigurasi belum lengkap.');
  const c = adapter.config(settings);
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && c.environment === 'live') throw new Error('DOKU live memerlukan URL publik HTTPS.');
  // The write lock covers invoice validation and reservation across requests/processes.
  const reserved = db.transaction(() => {
    const ids = attempts.normalizeInvoiceIds(invoiceIds);
    const rows = ids.map(id => db.prepare('SELECT id, customer_id, amount, status FROM invoices WHERE id=?').get(id));
    if (!rows.length || rows.some(row => !row || row.customer_id !== Number(customerId) || row.status !== 'unpaid')) throw new Error('Tagihan telah berubah. Silakan periksa kembali.');
    const amount = rows.reduce((sum, row) => sum + Number(row.amount), 0);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Nominal tagihan tidak valid.');
    const old = db.prepare(`SELECT id FROM payment_attempts WHERE customer_id=? AND gateway='doku' AND invoice_ids=?
      AND (
        status='verifying' OR
        (status='pending' AND payment_url<>'' AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))) OR
        (status IN ('pending','unknown') AND payment_url='' AND datetime(created_at)>=datetime('now','-5 minutes'))
      ) ORDER BY id DESC LIMIT 1`).get(customerId, JSON.stringify(ids));
    if (old) return { attempt: attempts.getAttemptById(old.id), fresh: false };
    const attempt = attempts.createAttempt({ customerId, invoiceIds: ids, gateway: 'doku', method: 'DOKU_CHECKOUT', amount,
      orderId: 'SICKAS-' + crypto.randomUUID(), reference: crypto.randomUUID(), status: 'unknown',
      statusMessage: 'Sedang menyiapkan pembayaran. Jangan membuat transaksi berulang.',
      expiresAt: new Date(Date.now() + 1800000).toISOString() });
    db.prepare('UPDATE payment_attempts SET gateway_context_json=? WHERE id=?').run(JSON.stringify({ environment: c.environment, clientId: c.clientId, currency: 'IDR' }), attempt.id);
    return { attempt: attempts.getAttemptById(attempt.id), fresh: true };
  }).immediate();
  let attempt = reserved.attempt;
  const path = returnPath(attempt);
  if (reserved.fresh) {
    try {
      const result = await adapter.create(c, attempt, url.origin + path, url.origin + NOTIFICATION_PATH);
      db.prepare(`UPDATE payment_attempts SET payment_url=?, expires_at=COALESCE(?, expires_at),
        gateway_context_json=json_set(gateway_context_json, '$.tokenId', ?),
        status=CASE WHEN status='unknown' THEN 'pending' ELSE status END,
        status_message=CASE WHEN status='unknown' THEN 'Menunggu pembayaran di DOKU.' ELSE status_message END
        WHERE id=?`).run(result.url, result.expiresAt, result.tokenId, attempt.id);
    } catch (error) {
      const info = adapter.errorInfo(error);
      const responseMismatch = error?.code === 'DOKU_RESPONSE_MISMATCH' || error?.message === 'DOKU_RESPONSE_MISMATCH';
      const definitive = responseMismatch || (info.httpStatus >= 400 && info.httpStatus < 500 && !info.retryable);
      const status = definitive ? 'failed' : 'unknown';
      const message = responseMismatch
        ? 'Respons DOKU tidak sesuai dengan transaksi. Tidak ada pembayaran yang diterapkan.'
        : info.httpStatus === 401 || info.httpStatus === 403
          ? 'Kredensial DOKU ditolak. Silakan hubungi admin.'
          : definitive
            ? 'Permintaan ditolak DOKU. Admin perlu memeriksa kanal pembayaran yang aktif.'
            : 'Pembuatan pembayaran belum dapat dipastikan. Gunakan Cek Lagi untuk memeriksa order yang sama.';
      attempts.updateAttemptStatus(attempt.id, status, {
        message,
        checked: false,
        payload: { phase: 'create', httpStatus: info.httpStatus || null, code: info.code || (responseMismatch ? 'response_mismatch' : null) }
      });
      logger.warn(`[DOKU] Creation ${definitive ? 'rejected' : 'uncertain'} attempt=${attempt.id} http=${info.httpStatus || '-'} code=${info.code || error?.code || '-'}`);
    }
    attempt = attempts.getAttemptById(attempt.id);
  }
  return { attempt, redirect: attempt.status === 'pending' && attempt.payment_url ? attempt.payment_url : path };
}
function enqueue(attempt, event) {
  const payload = JSON.stringify(event);
  const eventKey = `${attempt.id}:` + crypto.createHash('sha256').update(payload).digest('hex');
  db.prepare('INSERT OR IGNORE INTO payment_callback_jobs (attempt_id, event_key, payload_json) VALUES (?, ?, ?)').run(attempt.id, eventKey, payload);
}
function acceptNotification(headers, rawBody) {
  const data = JSON.parse(rawBody);
  const attempt = attempts.getAttemptByGatewayReference({ gateway: 'doku', orderId: String(data?.order?.invoice_number || '') });
  if (!attempt) throw new Error('DOKU_INVALID_NOTIFICATION');
  const c = credentials(attempt);
  const requestId = headers['request-id']; const timestamp = headers['request-timestamp'];
  if (!requestId || String(requestId).length > 128 || !Number.isFinite(Date.parse(timestamp)) || headers['client-id'] !== c.clientId ||
    !adapter.safeEqual(headers.signature, adapter.signature({ clientId: c.clientId, requestId, timestamp, target: NOTIFICATION_PATH, body: rawBody, secret: c.secret }))) throw new Error('DOKU_INVALID_NOTIFICATION');
  const event = adapter.normalizeEvent(data, attempt);
  enqueue(attempt, event);
  return attempt.id;
}
async function applyEvent(attempt, event) {
  if (event.orderId !== attempt.order_id || event.amount !== attempt.amount || event.currency !== 'IDR') throw new Error('DOKU_ORDER_MISMATCH');
  const saved = context(attempt);
  // The instrument request ID is distinct from the Checkout request ID.
  if (saved.instrumentReference && event.reference && saved.instrumentReference !== event.reference) throw new Error('DOKU_REFERENCE_MISMATCH');
  if (event.reference) db.prepare("UPDATE payment_attempts SET gateway_context_json=json_set(gateway_context_json, '$.instrumentReference', ?) WHERE id=?").run(event.reference, attempt.id);
  if (event.instrumentExpiresAt) db.prepare("UPDATE payment_attempts SET gateway_context_json=json_set(gateway_context_json, '$.instrumentExpiresAt', ?) WHERE id=?").run(event.instrumentExpiresAt, attempt.id);
  if (event.state === 'paid') {
    await attempts.settleAttempt(attempt.id, { paidBy: 'DOKU', note: `DOKU ${attempt.order_id}`, payload: event });
  } else if (attempt.status !== 'paid' && !db.prepare('SELECT id FROM payment_settlement_exceptions WHERE attempt_id=?').get(attempt.id)) {
    attempts.updateAttemptStatus(attempt.id, event.state, { message: event.state === 'unknown' ? 'Status belum dapat dipastikan.' : 'Status pembayaran diperbarui dari DOKU.', payload: event });
  }
}
let busy = false; let timer;
async function processJobs() {
  if (busy) return;
  busy = true;
  try {
    for (let i = 0; i < 10; i += 1) {
      const job = db.transaction(() => {
        const row = db.prepare(`SELECT j.* FROM payment_callback_jobs j WHERE (
          (j.status='pending' AND datetime(j.run_at)<=datetime('now')) OR
          (j.status='processing' AND datetime(j.leased_at)<datetime('now','-10 minutes')))
          AND NOT EXISTS (SELECT 1 FROM payment_callback_jobs active WHERE active.attempt_id=j.attempt_id
            AND active.id<>j.id AND active.status='processing' AND datetime(active.leased_at)>=datetime('now','-10 minutes'))
          ORDER BY j.id LIMIT 1`).get();
        if (!row) return null;
        db.prepare("UPDATE payment_callback_jobs SET status='processing', leased_at=CURRENT_TIMESTAMP, attempts=attempts+1 WHERE id=?").run(row.id);
        return row;
      }).immediate();
      if (!job) break;
      try {
        await applyEvent(attempts.getAttemptById(job.attempt_id), JSON.parse(job.payload_json));
        db.prepare("UPDATE payment_callback_jobs SET status='completed', completed_at=CURRENT_TIMESTAMP, last_error='' WHERE id=?").run(job.id);
      } catch (_) {
        const delay = Math.min(3600, 15 * 2 ** Math.min(job.attempts, 8));
        db.prepare("UPDATE payment_callback_jobs SET status='pending', run_at=datetime('now', ?), last_error='Pemrosesan perlu dicoba kembali.' WHERE id=?").run(`+${delay} seconds`, job.id);
        logger.warn(`[DOKU] Callback queued for retry job=${job.id}`);
      }
    }
  } finally { busy = false; }
}
async function refresh(id) {
  let attempt = attempts.getAttemptById(id);
  if (!attempt || attempt.gateway !== 'doku') throw new Error('Transaksi tidak ditemukan.');
  if (attempt.status === 'paid') return { attempt, retryAfter: 0 };
  const claimed = db.prepare(`UPDATE payment_attempts SET last_checked_at=CURRENT_TIMESTAMP WHERE id=? AND
    (last_checked_at IS NULL OR datetime(last_checked_at)<=datetime('now','-60 seconds'))`).run(attempt.id);
  if (!claimed.changes) return { attempt, retryAfter: 60 };
  try {
    const data = await adapter.status(credentials(attempt), attempt);
    const event = adapter.normalizeEvent(data, attempt);
    enqueue(attempt, event);
    await processJobs();
  } catch (error) {
    const info = adapter.errorInfo(error);
    const expiryMs = attempt.expires_at ? Date.parse(attempt.expires_at) : 0;
    const hasCheckout = Boolean(attempt.payment_url);
    const notFound = info.httpStatus === 404;
    const fallbackState = notFound && hasCheckout
      ? (Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs <= Date.now() ? 'expired' : 'pending')
      : 'unknown';
    const message = fallbackState === 'pending'
      ? 'Checkout tersedia. DOKU belum menerbitkan status pembayaran untuk kanal yang dipilih.'
      : fallbackState === 'expired'
        ? 'Masa berlaku Checkout telah berakhir. Silakan buat pembayaran baru.'
        : 'Tidak Dapat Dicek. Pembayaran tidak dianggap gagal; silakan cek lagi nanti.';
    if (!db.prepare('SELECT id FROM payment_settlement_exceptions WHERE attempt_id=?').get(id)) {
      attempts.updateAttemptStatus(id, fallbackState, { message, payload: { phase: 'status', httpStatus: info.httpStatus || null, code: info.code || null } });
    }
    logger.warn(`[DOKU] Status unavailable attempt=${id} http=${info.httpStatus || '-'} code=${info.code || error?.code || '-'}`);
  }
  return { attempt: attempts.getAttemptById(id), retryAfter: 60 };
}
function startWorker() {
  if (timer) return;
  timer = setInterval(() => processJobs().catch(() => logger.warn('[DOKU] Callback worker unavailable')), 5000);
  timer.unref();
  processJobs().catch(() => logger.warn('[DOKU] Callback worker unavailable'));
}
function stopWorker() { clearInterval(timer); timer = null; }
module.exports = { create, token, fromToken, returnPath, acceptNotification, refresh, processJobs, startWorker, stopWorker, context };
