function createService(options = {}) {
  const db = options.db || require('../config/database');
  const qris = require('./qrisService');
  const amounts = options.amounts || require('./paymentAmountService');
  const fulfill = options.fulfill || (id => require('./publicVoucherFulfillmentService').fulfill(id));
  const get = id => db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(Number(id));

  function reserve(orderId, settings, statusPath) {
    if (!qris.isStaticQrisPaymentReady(settings)) throw Error('QRIS cadangan belum siap.');
    if (!String(statusPath).startsWith(`/customer/voucher?order=${Number(orderId)}&t=`)) throw Error('Tautan pesanan tidak valid.');
    return db.transaction(() => {
      const order = get(orderId);
      if (!order || order.status !== 'pending' || order.paid_at) throw Error('Status pesanan sudah berubah.');
      if (order.qris_payload) {
        if (Date.parse(order.payment_expires_at) <= Date.now()) throw Error('QRIS pesanan ini sudah kedaluwarsa.');
        return order;
      }
      if (order.payment_link || order.payment_reference) throw Error('Pesanan sudah memiliki pembayaran. Gunakan tautan yang tersedia.');
      const unique = amounts.allocateUniqueAmount(order.price, settings, { ownerKey: `public-voucher:${order.id}` });
      const payload = qris.buildDynamicQrisPayload(settings.qris_static_payload, unique.exactAmount);
      if (!payload) throw Error('Payload QRIS cadangan tidak valid.');
      const minutes = Math.max(5, Math.min(1440, Number(settings.qris_dynamic_expiry_minutes) || 30));
      const expires = new Date(Date.now() + minutes * 60000).toISOString();
      db.prepare(`UPDATE public_voucher_orders SET payment_gateway='static',payment_method='STATICQRIS',
        payment_link=?,qris_pay_amount=?,qris_unique_code=?,qris_payload=?,payment_expires_at=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='pending'`).run(statusPath, unique.exactAmount, unique.uniqueCode, payload, expires, order.id);
      return get(order.id);
    })();
  }

  async function fallback(orderId, error, settings, statusPath) {
    const status = Number(error?.status || error?.response?.status || 0);
    const networkFailure = /^(ETIMEDOUT|ECONNABORTED|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/.test(error?.code || '');
    if (!((status >= 500 && status < 600) || [408, 429].includes(status) || networkFailure) || !qris.isStaticQrisPaymentReady(settings)) throw error;
    const order = get(orderId);
    if (!order || order.payment_gateway !== 'tripay' || !/^QRIS/.test(order.payment_method)) throw error;
    // A timeout can occur after Tripay created a checkout. Recover it before offering a second payment method.
    const lookup = options.lookupTripay || (async row => {
      const base = ['live', 'production'].includes(settings.tripay_mode) ? 'api' : 'api-sandbox';
      const response = await require('axios').get(`https://tripay.co.id/${base}/merchant/transactions`, {
        params: { merchant_ref: row.payment_order_id }, headers: { Authorization: `Bearer ${settings.tripay_api_key}` }, timeout: 8000
      });
      if (response.data?.success !== true || !Array.isArray(response.data.data)) throw Error('Status Tripay belum dapat dipastikan. Pilih QRIS cadangan setelah status diperiksa admin.');
      return response.data.data;
    });
    const rows = await lookup(order);
    if (!Array.isArray(rows) || rows.length > 1) throw Error('Status pembayaran Tripay perlu diperiksa admin.');
    if (rows.length) {
      const row = rows[0];
      if (row.merchant_ref !== order.payment_order_id || Number(row.amount) !== Number(order.price)) throw Error('Identitas transaksi Tripay tidak cocok.');
      const state = String(row.status).toUpperCase();
      if (!['UNPAID', 'PAID', 'FAILED', 'EXPIRED'].includes(state)) throw Error('Status pembayaran Tripay perlu diperiksa admin.');
      if (['UNPAID', 'PAID'].includes(state)) {
        const url = new URL(row.checkout_url);
        if (url.protocol !== 'https:' || !(url.hostname === 'tripay.co.id' || url.hostname.endsWith('.tripay.co.id')) || url.username || url.password || !row.reference) throw Error('Tautan pembayaran Tripay tidak valid.');
        return { recovered: true, success: true, link: url.toString(), reference: row.reference, order_id: row.merchant_ref, payload: row };
      }
    }
    return { fallback: true, order: reserve(order.id, settings, statusPath) };
  }

  function findPending(amount) {
    return db.prepare(`SELECT * FROM public_voucher_orders WHERE payment_gateway='static' AND qris_pay_amount=?
      AND qris_payload IS NOT NULL AND status='pending' AND datetime(payment_expires_at)>datetime('now')`).all(Number(amount));
  }

  async function settle(orderId, notifId) {
    const order = db.transaction(() => {
      const row = get(orderId);
      const notif = db.prepare('SELECT * FROM webhook_payment_notifs WHERE id=?').get(Number(notifId));
      if (!row || !notif || !notif.parsed_ok || Number(notif.parsed_amount) !== Number(row.qris_pay_amount)
        || notif.matched_invoice_id || notif.matched_agent_topup_id || notif.matched_speed_boost_id
        || (notif.matched_voucher_order_id && Number(notif.matched_voucher_order_id) !== Number(row.id))) throw Error('Referensi pembayaran voucher tidak cocok.');
      if (['paid', 'fulfilled'].includes(row.status)) return row;
      if (row.status !== 'pending' || row.payment_gateway !== 'static' || Date.parse(row.payment_expires_at) <= Date.now()) throw Error('Pesanan QRIS sudah kedaluwarsa atau berubah; admin perlu memeriksa pembayaran.');
      db.prepare("UPDATE public_voucher_orders SET status='paid',paid_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").run(row.id);
      db.prepare('UPDATE webhook_payment_notifs SET matched_voucher_order_id=? WHERE id=?').run(row.id, notif.id);
      return get(row.id);
    })();
    if (order.status !== 'fulfilled') await fulfill(order.id);
    return get(order.id);
  }
  return { reserve, fallback, findPending, settle };
}
let singleton;
const service = () => singleton || (singleton = createService());
module.exports = { createService, reserve: (...args) => service().reserve(...args), fallback: (...args) => service().fallback(...args),
  findPending: amount => service().findPending(amount), settle: (...args) => service().settle(...args) };
