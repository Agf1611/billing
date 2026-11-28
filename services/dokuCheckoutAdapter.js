const crypto = require('crypto');
const axios = require('axios');

// Checkout Non-SNAP channel names. No cards, instalments or paylater.
const CHANNELS = [
  'QRIS', 'VIRTUAL_ACCOUNT_BCA', 'VIRTUAL_ACCOUNT_BANK_MANDIRI',
  'VIRTUAL_ACCOUNT_BANK_SYARIAH_MANDIRI', 'VIRTUAL_ACCOUNT_BRI',
  'VIRTUAL_ACCOUNT_BNI', 'VIRTUAL_ACCOUNT_DOKU', 'VIRTUAL_ACCOUNT_BANK_PERMATA',
  'VIRTUAL_ACCOUNT_BANK_CIMB', 'VIRTUAL_ACCOUNT_BANK_DANAMON',
  'VIRTUAL_ACCOUNT_BTN', 'VIRTUAL_ACCOUNT_BNC', 'EMONEY_OVO',
  'EMONEY_SHOPEE_PAY', 'EMONEY_DOKU', 'EMONEY_LINKAJA', 'EMONEY_DANA'
];
function channels(value) {
  const input = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(input.map(v => String(v).trim()).filter(v => CHANNELS.includes(v)))];
}
function config(settings, environment = settings.doku_environment || 'sandbox') {
  if (!['sandbox', 'live'].includes(environment)) throw new Error('Lingkungan DOKU tidak valid.');
  return {
    environment,
    clientId: String(settings[`doku_${environment}_client_id`] || '').trim(),
    secret: String(settings[`doku_${environment}_secret_key`] || '').trim(),
    channels: channels(settings.doku_channels),
    baseUrl: environment === 'live' ? 'https://api.doku.com' : 'https://api-sandbox.doku.com'
  };
}
function ready(settings) {
  try { const c = config(settings); return !!(c.clientId && c.secret); }
  catch (_) { return false; }
}
function signature({ clientId, requestId, timestamp, target, body, secret }) {
  let content = `Client-Id:${clientId}\nRequest-Id:${requestId}\nRequest-Timestamp:${timestamp}\nRequest-Target:${target}`;
  if (body !== undefined) content += `\nDigest:${crypto.createHash('sha256').update(body).digest('base64')}`;
  return `HMACSHA256=${crypto.createHmac('sha256', secret).update(content).digest('base64')}`;
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || '')); const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}
function parseExpiry(value) {
  const v = String(value || '');
  if (/^\d{14}$/.test(v)) return new Date(`${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T${v.slice(8,10)}:${v.slice(10,12)}:${v.slice(12,14)}+07:00`).toISOString();
  return null;
}
function checkoutUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && (u.hostname === 'doku.com' || u.hostname.endsWith('.doku.com')) ? u.href : '';
  } catch (_) { return ''; }
}
function errorInfo(error) {
  const httpStatus = Number(error?.response?.status || 0) || 0;
  const payload = error?.response?.data;
  const rawCode = payload?.error?.code || payload?.code || payload?.response?.code || error?.code || '';
  const rawMessage = payload?.error?.message || payload?.response?.message || payload?.message || '';
  const providerMessage = (Array.isArray(rawMessage) ? rawMessage.join(', ') : String(rawMessage || ''))
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 180);
  const code = String(rawCode || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
  const retryable = !httpStatus || [408, 409, 425, 429].includes(httpStatus) || httpStatus >= 500;
  return { httpStatus, code, providerMessage, retryable };
}
async function request(c, target, data, requestId = crypto.randomUUID()) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const response = await axios({
    method: body === undefined ? 'GET' : 'POST', url: c.baseUrl + target,
    data: body, timeout: 20000, maxRedirects: 0,
    headers: { 'Content-Type': 'application/json', 'Client-Id': c.clientId,
      'Request-Id': requestId, 'Request-Timestamp': timestamp,
      Signature: signature({ clientId: c.clientId, requestId, timestamp, target, body, secret: c.secret }) }
  });
  return response.data;
}
async function create(c, attempt, returnUrl, notificationUrl) {
  const data = {
    order: { amount: attempt.amount, invoice_number: attempt.order_id, currency: 'IDR',
      callback_url: returnUrl, callback_url_result: returnUrl, callback_url_cancel: returnUrl,
      language: 'ID', auto_redirect: true, disable_retry_payment: false,
      line_items: [{ name: `Tagihan SICKAS (${attempt.invoiceIds.length} invoice)`, price: attempt.amount, quantity: 1 }] },
    // DOKU menampilkan metode yang diaktifkan dan diurutkan dari Checkout Settings merchant.
    payment: { payment_due_date: 30 },
    additional_info: { override_notification_url: notificationUrl }
  };
  const result = await request(c, '/checkout/v1/payment', data, attempt.reference);
  const order = result?.response?.order;
  const payment = result?.response?.payment;
  if (!order || String(order.invoice_number || '') !== attempt.order_id ||
      Number(order.amount) !== attempt.amount ||
      (order.currency && String(order.currency).toUpperCase() !== 'IDR')) {
    const error = new Error('DOKU_RESPONSE_MISMATCH');
    error.code = 'DOKU_RESPONSE_MISMATCH';
    throw error;
  }
  const url = checkoutUrl(payment?.url);
  if (!url) throw new Error('DOKU_CREATE_UNCERTAIN');
  return { url, expiresAt: parseExpiry(payment.expired_date), tokenId: String(payment.token_id || '') };
}
async function status(c, attempt) {
  return request(c, `/orders/v1/status/${encodeURIComponent(attempt.order_id)}`);
}
function normalizeEvent(data, attempt) {
  const order = data?.order;
  if (!order || order.invoice_number !== attempt.order_id || Number(order.amount) !== attempt.amount ||
      (order.currency && order.currency !== 'IDR')) throw new Error('DOKU_ORDER_MISMATCH');
  const transactionStatus = String(data.transaction?.status || '').trim().toUpperCase();
  const orderStatus = String(order.status || '').trim().toUpperCase();
  const transactionStates = { SUCCESS: 'paid', PENDING: 'pending', EXPIRED: 'expired', FAILED: 'failed' };
  const orderStates = {
    SUCCESS: 'paid', ORDER_SUCCESS: 'paid',
    PENDING: 'pending', ORDER_GENERATED: 'pending', ORDER_RECOVERED: 'pending',
    EXPIRED: 'expired', ORDER_EXPIRED: 'expired',
    FAILED: 'failed', ORDER_FAILED: 'failed', ORDER_CANCELLED: 'failed', CANCELLED: 'failed'
  };
  let state = transactionStates[transactionStatus] || orderStates[orderStatus] || 'unknown';
  // A late SUCCESS notification remains authoritative even after an order expiry.
  if (transactionStatus === 'SUCCESS') state = 'paid';
  else if (orderStates[orderStatus] === 'expired') state = 'expired';
  return { orderId: order.invoice_number, amount: Number(order.amount), currency: 'IDR',
    state,
    reference: String(data.transaction?.original_request_id || '').slice(0, 128),
    channel: String(data.channel?.id || '').slice(0, 80),
    instrumentExpiresAt: parseExpiry(data.virtual_account_info?.expired_date),
    paidAt: state === 'paid' ? (data.transaction?.date || null) : null };
}
async function probe(settings, environment = settings.doku_environment || 'sandbox') {
  const c = config(settings, environment);
  if (!c.clientId || !c.secret) {
    return { ok: false, environment, message: 'Client ID dan Secret Key belum lengkap.' };
  }
  try {
    await status(c, { order_id: `SICKAS-CONFIG-CHECK-${Date.now()}` });
    return { ok: true, environment, message: 'Koneksi dan signature DOKU berhasil diverifikasi.' };
  } catch (error) {
    const info = errorInfo(error);
    if (info.httpStatus === 404 && /data_not_found|not_found/i.test(`${info.code} ${info.providerMessage}`)) {
      return { ok: true, environment, message: 'Koneksi dan signature DOKU berhasil diverifikasi.' };
    }
    const message = info.httpStatus === 401 || info.httpStatus === 403
      ? 'Kredensial atau signature DOKU ditolak.'
      : info.httpStatus
        ? `DOKU merespons HTTP ${info.httpStatus}${info.code ? ` (${info.code})` : ''}.`
        : 'Server belum dapat terhubung ke DOKU.';
    return { ok: false, environment, message, httpStatus: info.httpStatus || null, code: info.code || null };
  }
}
module.exports = { CHANNELS, channels, config, ready, signature, safeEqual, parseExpiry, checkoutUrl, errorInfo, create, status, normalizeEvent, probe };
