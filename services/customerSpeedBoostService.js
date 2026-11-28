const { PROFILE } = require('./speedBoostRouterService');
const PRICES = { 150000: [20000,30000,45000], 170000: [17000,26000,39000], 180000: [17000,26000,39000], 200000: [15000,23000,34000], 240000: [10000,15000,22000] };
const LABELS = { pending: 'Menunggu pembayaran', cancelled: 'Dibatalkan', expired: 'Pembayaran kedaluwarsa', paid: 'Pembayaran diterima', provisioning: 'Menyiapkan boost', verifying: 'Menunggu sesi 30 Mbps', active: 'Boost aktif', restoring: 'Memulihkan paket utama', completed: 'Selesai', review: 'Perlu bantuan admin', late_paid:'Pembayaran perlu diperiksa · hubungi admin' };
function createService(deps = {}) {
  const db = deps.db || require('../config/database');
  const adapter = deps.adapter || require('./speedBoostRouterService').createAdapter();
  const settings = deps.settings || (() => require('../config/settingsManager').getSettingsWithCache());
  const qris = deps.qris || require('./qrisService');
  const amountSvc = deps.amountSvc || require('./paymentAmountService');
  const accountSvc = deps.accountSvc || require('./financialAccountService');
  const book = deps.book || require('./bookkeepingService');
  let running = false;
  const customer = id => db.prepare(`SELECT c.*, p.price AS package_price, p.speed_down AS package_speed, p.pppoe_profile AS package_profile FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(id);
  const get = id => db.prepare('SELECT * FROM customer_speed_boost_orders WHERE id=?').get(id);
  function expirePending() {
    db.prepare("UPDATE customer_speed_boost_orders SET status='expired',updated_at=CURRENT_TIMESTAMP WHERE status='pending' AND datetime(expires_at)<=datetime('now')").run();
  }
  function eligibility(c) {
    if (!c || c.status !== 'active') return 'Boost hanya tersedia untuk layanan aktif.';
    if (!c.pppoe_username || !c.router_id || !['pppoe',''].includes(String(c.connection_type || '').toLowerCase())) return 'Boost mandiri belum tersedia untuk jenis koneksi ini. Hubungi admin.';
    if (!PRICES[Number(c.package_price)] || !(Number(c.package_speed)>0 && Number(c.package_speed)<30000)) return 'Boost tersedia untuk paket Home Rp150–240 ribu dengan kecepatan utama di bawah 30 Mbps.';
    return '';
  }
  function state(customerId) {
    expirePending();
    const c = customer(customerId);
    const orders = db.prepare('SELECT * FROM customer_speed_boost_orders WHERE customer_id=? ORDER BY id DESC LIMIT 15').all(customerId);
    const current = orders.find(o => !['completed','expired','cancelled'].includes(o.status));
    const reason = eligibility(c);
    const s = settings();
    const enabled = ['true','1','yes'].includes(String(s.customer_speed_boost_enabled || '').toLowerCase());
    return { customer: c, orders, current, reason, ready: enabled && !reason && qris.isStaticQrisPaymentReady(s), enabled,
      offers: (PRICES[Number(c?.package_price)] || []).map((price,i) => ({hours: (i+1)*24, days:i+1, price})), labels: LABELS };
  }
  async function createOrder(customerId, hours) {
    const initial = state(customerId);
    if (initial.current) return initial.current;
    if (!initial.ready) throw new Error(initial.reason || 'Pembelian boost belum dibuka. Hubungi admin.');
    const offer = initial.offers.find(o => o.hours === Number(hours));
    if (!offer) throw new Error('Pilih durasi 1, 2, atau 3 hari.');
    const identity = {router_id:initial.customer.router_id, username:initial.customer.pppoe_username};
    const readiness = await adapter.inspect(identity);
    if (readiness.local || readiness.remote) throw new Error('Akun memiliki IP PPPoE khusus. Hubungi admin untuk boost. Belum ada pembayaran dibuat.');
    return db.transaction(() => {
      const fresh = state(customerId);
      if (fresh.current) return fresh.current;
      if (!fresh.ready || fresh.customer.package_id !== initial.customer.package_id || fresh.customer.router_id !== identity.router_id || fresh.customer.pppoe_username !== identity.username) throw new Error('Data layanan berubah. Muat ulang halaman.');
      if (fresh.customer.speed_boost_profile) throw new Error('Masih ada boost dari admin. Tunggu hingga selesai.');
      const s = settings();
      const allocated = amountSvc.allocateUniqueAmount(offer.price,s);
      const destination = accountSvc.resolvePaymentDestination({payment_channel:'bank_transfer'});
      const payload = qris.buildDynamicQrisPayload(s.qris_static_payload,allocated.exactAmount);
      if (!payload) throw new Error('QRIS belum siap.');
      const r = db.prepare(`INSERT INTO customer_speed_boost_orders(customer_id,package_id,router_id,username,hours,amount,pay_amount,unique_code,qris_payload,financial_account_id,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,datetime('now','+30 minutes'))`).run(customerId,fresh.customer.package_id,identity.router_id,identity.username,offer.hours,offer.price,allocated.exactAmount,allocated.uniqueCode,payload,destination.financial_account_id);
      return get(r.lastInsertRowid);
    })();
  }
  function findPending(amount) {
    return db.prepare("SELECT * FROM customer_speed_boost_orders WHERE status IN ('pending','expired','cancelled') AND paid_at IS NULL AND pay_amount=? AND datetime(expires_at)>datetime('now','-48 hours')").all(amount);
  }
  function cancelOrder(customerId, orderId) {
    return db.transaction(() => {
      expirePending();
      const o = get(orderId);
      if (!o || Number(o.customer_id)!==Number(customerId)) throw new Error('Pesanan tidak ditemukan.');
      if (['cancelled','expired'].includes(o.status) && !o.paid_at) return o;
      if (o.status!=='pending' || o.paid_at) throw new Error('Pembayaran sudah diproses. Pesanan tidak dapat dibatalkan.');
      db.prepare("UPDATE customer_speed_boost_orders SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=? AND status='pending' AND paid_at IS NULL").run(o.id,customerId);
      return get(o.id);
    })();
  }
  function settle(orderId, notifId) {
    if (!Number.isSafeInteger(Number(notifId)) || Number(notifId)<=0) throw new Error('Referensi pembayaran wajib ada.');
    return db.transaction(() => {
      const o = get(orderId);
      if (!o) throw new Error('Pesanan tidak ditemukan.');
      if (o.paid_at) return o;
      if (!['pending','expired','cancelled'].includes(o.status)) throw new Error('Status pesanan tidak menerima pembayaran.');
      const late = o.status==='cancelled' || Date.parse(o.expires_at.replace(' ','T')+'Z')<=Date.now();
      // Payment and journal commit together; a callback retry cannot create a second income.
      const account = accountSvc.getAccountById(o.financial_account_id);
      if (!account) throw new Error('Tujuan dana QRIS perlu diperiksa admin.');
      book.createEntry({type:'income',category:'Pendapatan Lainnya',amount:o.pay_amount,entry_date:new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()),description:`Speed Boost 30 Mbps ${o.hours/24} hari · pesanan #${o.id}`,customer_id:o.customer_id,source_type:'speed_boost',source_id:o.id,created_by_role:'system',created_by_name:'Sistem QRIS',holder_role:'account',holder_entity_id:account.id,holder_label:account.name,payment_method:'transfer',payment_channel:'bank_transfer',financial_account_id:o.financial_account_id});
      db.prepare("UPDATE customer_speed_boost_orders SET status=?,last_error=?,paid_at=CURRENT_TIMESTAMP,paid_notif_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(late?'late_paid':'paid',late?'Pembayaran diterima setelah pesanan dibatalkan atau kedaluwarsa. Jangan aktifkan otomatis; admin perlu menindaklanjuti.':'',notifId,o.id);
      db.prepare('UPDATE webhook_payment_notifs SET matched_speed_boost_id=? WHERE id=?').run(o.id,notifId);
      return get(o.id);
    })();
  }
  const update = (id,status,error='') => db.prepare('UPDATE customer_speed_boost_orders SET status=?,last_error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,String(error).slice(0,500),id);
  async function processOrder(o) {
    let c = customer(o.customer_id);
    if (!c) throw new Error('Pelanggan tidak ditemukan.');
    if (Number(c.router_id)!==Number(o.router_id) || c.pppoe_username!==o.username) { update(o.id,'review','Identitas jaringan berubah; periksa router asal sebelum melanjutkan.'); return; }
    const identityChanged = Number(c.package_id)!==Number(o.package_id);
    const expired = o.ends_at && Date.parse(o.ends_at)<=Date.now();
    const activationTimedOut = !o.started_at && Date.parse(o.paid_at.replace(' ','T')+'Z') < Date.now()-24*3600000;
    if (o.status==='restoring' || expired || activationTimedOut || (o.snapshot_json && (c.status!=='active' || identityChanged))) {
      update(o.id,'restoring');
      const normal = c.normal_pppoe_profile || c.package_profile || JSON.parse(o.snapshot_json||'{}').profile;
      if (await adapter.restore(o,c,normal) === false) return;
      db.transaction(() => {
        db.prepare("UPDATE customers SET speed_boost_profile='',speed_boost_until='',speed_boost_started_at='',speed_boost_note='' WHERE id=? AND speed_boost_note=?").run(c.id,`paid-boost:${o.id}`);
        update(o.id, expired ? 'completed' : 'review', expired ? '' : 'Boost dihentikan karena status/paket berubah atau aktivasi belum terverifikasi dalam 24 jam. Hubungi admin untuk tindak lanjut pembayaran.');
      })();
      return;
    }
    if (o.status==='active') {
      if (Date.parse(o.updated_at.replace(' ','T')+'Z')>Date.now()-5*60000) return;
      if (await adapter.verified(o)) { update(o.id,'active'); return; }
      update(o.id,'provisioning','Sesi boost berubah; sedang diterapkan kembali.');
      o = get(o.id);
    }
    if (c.status!=='active' || identityChanged) { update(o.id,'review','Layanan/paket berubah sesudah pembayaran. Admin perlu menindaklanjuti pembayaran.'); return; }
    if (!o.snapshot_json) {
      if (c.speed_boost_profile && c.speed_boost_note!==`paid-boost:${o.id}`) { update(o.id,'review','Ada boost admin lain. Pembayaran perlu diperiksa.'); return; }
      const snapshot = await adapter.inspect(o);
      if (snapshot.local || snapshot.remote) { update(o.id,'review','IP PPPoE khusus ditemukan setelah pembayaran. Admin perlu menindaklanjuti.'); return; }
      if (snapshot.profile===PROFILE) throw new Error('Profil boost sudah ada tanpa snapshot pemulihan.');
      db.prepare("UPDATE customer_speed_boost_orders SET snapshot_json=?,status='provisioning',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(snapshot),o.id);
      o = get(o.id);
    }
    if (o.status==='provisioning') {
      await adapter.apply(o);
      update(o.id,'verifying');
    }
    if (!await adapter.verified(o)) {
      update(o.id,'verifying','Sesi 30 Mbps belum terverifikasi. Pastikan modem menyala; periksa antrean bila berlanjut.');
      return;
    }
    c = customer(o.customer_id);
    if (c.status!=='active' || Number(c.package_id)!==Number(o.package_id)) return;
    if (o.started_at) { update(o.id,'active'); return; }
    const start = new Date().toISOString(), end = new Date(Date.now()+o.hours*3600000).toISOString();
    db.transaction(() => {
      db.prepare("UPDATE customer_speed_boost_orders SET status='active',started_at=?,ends_at=?,last_error='',updated_at=CURRENT_TIMESTAMP WHERE id=? AND started_at IS NULL").run(start,end,o.id);
      db.prepare('UPDATE customers SET speed_boost_profile=?,speed_boost_until=?,speed_boost_started_at=?,speed_boost_note=? WHERE id=?').run(PROFILE,end,start,`paid-boost:${o.id}`,c.id);
    })();
  }
  async function tick() {
    if (running) return;
    running = true;
    try {
      expirePending();
      const rows = db.prepare(`SELECT o.* FROM customer_speed_boost_orders o LEFT JOIN customers c ON c.id=o.customer_id
        WHERE o.status IN ('paid','provisioning','verifying','restoring')
          OR (o.status='active' AND (datetime(o.ends_at)<=datetime('now') OR c.status<>'active' OR datetime(o.updated_at)<=datetime('now','-5 minutes')))
        ORDER BY CASE WHEN o.status='restoring' OR datetime(o.ends_at)<=datetime('now') THEN 0 ELSE 1 END,
          datetime(o.updated_at),o.id LIMIT 50`).all();
      for (const o of rows) {
        try { await processOrder(o); } catch(e) {
          db.prepare('UPDATE customer_speed_boost_orders SET last_error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(String(e.message).slice(0,500),o.id);
        }
      }
      if (!deps.db) {
        const exceptions = db.prepare("SELECT * FROM customer_speed_boost_orders WHERE status IN ('review','late_paid') OR (paid_at IS NOT NULL AND last_error<>'' AND datetime(paid_at)<datetime('now','-5 minutes') AND status<>'completed') ORDER BY id DESC LIMIT 50").all();
        for (const o of exceptions) require('./serviceOrchestratorService').openException({dedupeKey:`speed-boost:${o.id}`,sourceType:'speed_boost',sourceId:String(o.id),severity:'high',title:`Speed Boost #${o.id} perlu diperiksa`,message:o.last_error || LABELS[o.status],actionUrl:'/admin/speed-boost'});
      }
    } finally { running=false; }
  }
  return {state,createOrder,cancelOrder,findPending,settle,tick,get,eligibility};
}
let singleton;
const service = () => singleton || (singleton=createService());
let workerTimer;
function startWorker() {
  if (workerTimer) return;
  const run = () => service().tick().catch(e => require('../config/logger').logger.error(`[SpeedBoost] Worker: ${e.message}`));
  workerTimer = setInterval(run,60000);
  workerTimer.unref();
  const startup = setTimeout(run,15000);
  startup.unref();
  require('../config/logger').logger.info('[SpeedBoost] Worker per database aktif (interval 60 detik).');
}
module.exports = { PRICES, LABELS, createService, startWorker, state:(...x)=>service().state(...x), createOrder:(...x)=>service().createOrder(...x), cancelOrder:(...x)=>service().cancelOrder(...x), findPending:(...x)=>service().findPending(...x), settle:(...x)=>service().settle(...x), tick:(...x)=>service().tick(...x) };
