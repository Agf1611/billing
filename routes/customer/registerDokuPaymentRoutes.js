const db = require('../../config/database');
const { getSettingsWithCache } = require('../../config/settingsManager');
const doku = require('../../services/dokuPaymentService');
const attempts = require('../../services/paymentAttemptService');
const { parseBrandingSnapshot } = require('../../services/brandingService');
const { logger } = require('../../config/logger');
function state(attempt, token) {
  const publicAttempt = attempts.getPublicState(attempt);
  delete publicAttempt.statusUrl;
  // Never return provider payload, customer identity or other invoices through this token.
  const invoices = attempt.invoiceIds.map(id => db.prepare('SELECT id, period_month, period_year, amount, status FROM invoices WHERE id=?').get(id)).filter(Boolean);
  return { ok: true, state: attempt.status, message: publicAttempt.message, attempt: publicAttempt, invoices,
    paymentInstructions: { checkoutUrl: publicAttempt.paymentUrl, instrumentExpiresAt: doku.context(attempt).instrumentExpiresAt || null },
    expiresAt: attempt.expires_at, receiptUrl: attempt.status === 'paid' ? `/customer/payment/doku/receipt?t=${encodeURIComponent(token)}` : null,
    checkedAt: attempt.last_checked_at || null, retryAfter: 60 };
}
module.exports = function registerDokuPaymentRoutes(router) {
  router.post('/payment/doku/notification', (req, res) => {
    try {
      if (!req.rawBody || Buffer.byteLength(req.rawBody) > 131072) return res.sendStatus(400);
      doku.acceptNotification(req.headers, req.rawBody);
      return res.status(200).json({ status: 'OK' });
    } catch (error) {
      const invalid = /DOKU_(INVALID_NOTIFICATION|ORDER_MISMATCH)|JSON|Unexpected/.test(error.message);
      logger.warn(`[DOKU] Notification ${invalid ? 'rejected' : 'not persisted'}`);
      return res.status(invalid ? 400 : 503).json({ status: 'ERROR' });
    }
  });
  const authorize = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    const token = String(req.query.t || req.body?.t || '');
    const attempt = doku.fromToken(token);
    if (!attempt) return res.status(403).send('Tautan pembayaran tidak berlaku. Buka Cek Pembayaran untuk mengakses transaksi Anda.');
    req.dokuAttempt = attempt; req.dokuToken = token;
    next();
  };
  router.get('/payment/doku/return', authorize, (req, res) => {
    const branding = parseBrandingSnapshot(req.dokuAttempt.branding_snapshot_json, getSettingsWithCache());
    res.render('doku_payment', { data: state(req.dokuAttempt, req.dokuToken), token: req.dokuToken, branding, receipt: false });
  });
  router.get('/payment/doku/status', authorize, (req, res) => res.json(state(req.dokuAttempt, req.dokuToken)));
  router.post('/payment/doku/refresh', authorize, async (req, res) => {
    try {
      const result = await doku.refresh(req.dokuAttempt.id);
      return res.json({ ...state(result.attempt, req.dokuToken), retryAfter: result.retryAfter });
    } catch (_) { return res.status(503).json({ ok: false, state: 'unknown', message: 'Status belum dapat diperiksa.', retryAfter: 60 }); }
  });
  router.get('/payment/doku/receipt', authorize, (req, res) => {
    if (req.dokuAttempt.status !== 'paid') return res.status(409).send('Struk tersedia setelah pembayaran terverifikasi.');
    const branding = parseBrandingSnapshot(req.dokuAttempt.branding_snapshot_json, getSettingsWithCache());
    res.render('doku_payment', { data: state(req.dokuAttempt, req.dokuToken), token: req.dokuToken, branding, receipt: true });
  });
};
