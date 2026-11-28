const crypto = require('crypto');

function createService(options = {}) {
  const db = options.db || require('../config/database');
  const syncVoucher = options.syncVoucher || (voucher => require('./nativeHotspotVoucherService').provision(voucher));
  const codes = options.codes || require('./voucherCodeService');
  const logger = options.logger || require('../config/logger').logger;
  const getOrder = id => db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(Number(id));

  function queueReady(order) {
    if (options.notify === false) return;
    const settings = require('../config/settingsManager').getSettingsWithCache();
    if (!settings.whatsapp_enabled || !order.buyer_phone) return;
    const queue = require('./notificationQueueService');
    const catalog = require('./publicVoucherService');
    const text = catalog.buildVoucherReadyMessage({ buyerName: order.buyer_name,
      packageInfo: catalog.getPackage(order.profile_name) || { label: order.profile_name, price: order.price },
      username: order.voucher_code, password: order.voucher_password || order.voucher_code });
    const job = queue.enqueueWhatsappText(order.buyer_phone, text, { dedupeKey: `public-voucher-ready:${order.id}` });
    if (job?.status === 'sent') db.prepare("UPDATE public_voucher_orders SET wa_sent=1,wa_sent_at=COALESCE(wa_sent_at,CURRENT_TIMESTAMP),wa_error='' WHERE id=?").run(order.id);
  }

  async function fulfill(orderId) {
    const id = Number(orderId);
    let order = getOrder(id);
    if (!order) throw new Error('Pesanan voucher tidak ditemukan.');
    if (order.status === 'fulfilled') return { ok: true, alreadyFulfilled: true, order };
    if (order.status !== 'paid' || !order.paid_at) return { ok: false, skipped: true, reason: 'not_paid' };
    const token = crypto.randomUUID();
    const claim = db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO public_voucher_fulfillment_jobs(order_id) VALUES (?)').run(id);
      return db.prepare(`UPDATE public_voucher_fulfillment_jobs SET status='processing',lock_token=?,locked_at=CURRENT_TIMESTAMP,
        attempts=attempts+1,updated_at=CURRENT_TIMESTAMP WHERE order_id=? AND
        ((status IN ('pending','retry') AND datetime(next_attempt_at)<=datetime('now'))
         OR (status='processing' AND datetime(locked_at)<=datetime('now','-2 minutes')))`)
        .run(token, id).changes === 1;
    })();
    if (!claim) return { ok: false, queued: true, reason: 'busy_or_backoff' };
    try {
      // Save the code before the network request. A timeout must reuse this code.
      order = db.transaction(() => {
        const fresh = getOrder(id);
        if (fresh.status !== 'paid') throw new Error('Status pesanan berubah sebelum penerbitan.');
        let code = String(fresh.voucher_code || '').trim();
        if (!code) {
          const reservation = codes.createReservedCode({ length: 10, charset: 'numbers', source: 'public-order-reserved', sourceId: id, routerId: fresh.router_id });
          code = reservation.code;
          db.prepare("UPDATE public_voucher_orders SET voucher_code=?,voucher_password=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='paid'").run(code, code, id);
        }
        const registry = db.prepare('SELECT source,source_id FROM voucher_code_registry WHERE normalized_code=?').get(codes.normalizeCode(code));
        if (!registry || Number(registry.source_id) !== id || !String(registry.source).startsWith('public-order')) throw new Error('Kepemilikan kode voucher perlu diperiksa admin.');
        return getOrder(id);
      })();
      const code = order.voucher_code;
      const result = await syncVoucher({ requestId: `public-order:${id}:${code}`, username: code,
        password: order.voucher_password || code, profile: order.profile_name, validity: order.validity, origin: 'online', enabled: true });
      if (!result?.ok) throw new Error(result?.message || 'Layanan voucher belum siap.');
      db.transaction(() => {
        const lock = db.prepare("SELECT 1 FROM public_voucher_fulfillment_jobs WHERE order_id=? AND status='processing' AND lock_token=?").get(id, token);
        if (!lock) throw new Error('Penerbitan dilanjutkan worker lain.');
        const updated = db.prepare(`UPDATE public_voucher_orders SET status='fulfilled',fulfilled_at=COALESCE(fulfilled_at,CURRENT_TIMESTAMP),
          voucher_comment=?,router_id=COALESCE(?,router_id),updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='paid' AND voucher_code=?`)
          .run(`pub-${id}-${code}-${order.profile_name}`, Number(result.routerId) || null, id, code);
        if (updated.changes !== 1) throw new Error('Status pesanan berubah setelah sinkronisasi.');
        db.prepare("UPDATE voucher_code_registry SET source='public-order' WHERE normalized_code=? AND source_id=? AND source LIKE 'public-order%'").run(codes.normalizeCode(code), id);
        db.prepare("UPDATE public_voucher_fulfillment_jobs SET status='completed',lock_token=NULL,locked_at=NULL,last_error='',updated_at=CURRENT_TIMESTAMP WHERE order_id=? AND lock_token=?").run(id, token);
      })();
      order = getOrder(id);
      try { queueReady(order); } catch (error) { logger.warn(`[Voucher] Notifikasi pesanan ${id} belum masuk antrean: ${error.message}`); }
      return { ok: true, order };
    } catch (error) {
      const attempts = Number(db.prepare('SELECT attempts FROM public_voucher_fulfillment_jobs WHERE order_id=?').get(id)?.attempts || 1);
      const delay = Math.min(900, 15 * 2 ** Math.min(attempts, 6));
      db.prepare(`UPDATE public_voucher_fulfillment_jobs SET status='retry',next_attempt_at=datetime('now',?),
        last_error=?,lock_token=NULL,locked_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE order_id=? AND lock_token=?`)
        .run(`+${delay} seconds`, String(error.message || 'Penerbitan tertunda').slice(0, 500), id, token);
      logger.warn(`[Voucher] Pesanan ${id} dibayar, penerbitan dijadwalkan ulang: ${error.message}`);
      return { ok: false, queued: true, reason: 'retry' };
    }
  }

  async function processDue(limit = 5) {
    const rows = db.prepare(`SELECT o.id FROM public_voucher_orders o LEFT JOIN public_voucher_fulfillment_jobs j ON j.order_id=o.id
      WHERE o.status='paid' AND o.paid_at IS NOT NULL AND (j.order_id IS NULL
        OR (j.status IN ('pending','retry') AND datetime(j.next_attempt_at)<=datetime('now'))
        OR (j.status='processing' AND datetime(j.locked_at)<=datetime('now','-2 minutes')))
      ORDER BY o.id LIMIT ?`).all(Math.max(1, Math.min(10, Number(limit) || 5)));
    let completed = 0;
    for (const row of rows) if ((await fulfill(row.id)).ok) completed++;
    if (options.notify !== false) {
      for (const order of db.prepare(`SELECT o.* FROM public_voucher_orders o JOIN public_voucher_fulfillment_jobs j ON j.order_id=o.id
        WHERE o.status='fulfilled' AND o.wa_sent=0 AND j.status='completed' AND datetime(o.fulfilled_at)>=datetime('now','-1 day') ORDER BY o.id DESC LIMIT 10`).all()) {
        try { queueReady(order); } catch (_) {}
      }
    }
    return { scanned: rows.length, completed };
  }
  return { fulfill, processDue };
}

let singleton, timer;
const service = () => singleton || (singleton = createService());
function startWorker({ startDelayMs = 15000, intervalMs = 30000 } = {}) {
  if (timer) return;
  let running = false;
  const run = async () => { if (running) return; running = true; try { await service().processDue(); }
    catch (error) { require('../config/logger').logger.warn(`[Voucher] Worker: ${error.message}`); } finally { running = false; } };
  const initial = setTimeout(run, startDelayMs); initial.unref?.();
  timer = setInterval(run, intervalMs); timer.unref?.();
}
module.exports = { createService, fulfill: id => service().fulfill(id), processDue: limit => service().processDue(limit), startWorker };
