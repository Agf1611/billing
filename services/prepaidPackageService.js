const TYPE = 'package';
const isPackage = customer => customer?.billing_type === TYPE;
const sqlTime = date => date.toISOString().slice(0, 19).replace('T', ' ');
const parseTime = value => value ? new Date(String(value).includes('T') ? value : String(value).replace(' ', 'T') + 'Z') : null;
const database = () => require('../config/database');

function addMonth(date, anchorDay) {
  const local = new Date(date.getTime() + 7 * 3600000);
  const year = local.getUTCFullYear(), month = local.getUTCMonth() + 1;
  const day = Math.min(anchorDay || local.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return new Date(Date.UTC(year, month, day, local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds()) - 7 * 3600000);
}

function state(customer, now = new Date(), db = database()) {
  if (!isPackage(customer)) return null;
  const period = db.prepare(`SELECT id,package_started_at,package_expires_at,package_anchor_day FROM invoices
    WHERE customer_id=? AND status='paid' AND package_expires_at IS NOT NULL
    ORDER BY package_expires_at DESC,id DESC LIMIT 1`).get(customer.id);
  const end = parseTime(period?.package_expires_at);
  const covering = db.prepare(`SELECT package_started_at,package_expires_at FROM invoices
    WHERE customer_id=? AND status='paid' AND package_started_at<=? AND package_expires_at>?
    ORDER BY package_started_at DESC,id DESC LIMIT 1`).get(customer.id,sqlTime(now),sqlTime(now));
  const pending = db.prepare(`SELECT id FROM invoices WHERE customer_id=? AND status='paid'
    AND billing_type_snapshot='package' AND package_expires_at IS NULL LIMIT 1`).get(customer.id);
  const active = Boolean(end && end > now && covering);
  return { active, pending: Boolean(pending), start: covering?.package_started_at || period?.package_started_at || null,
    usageEnd: covering?.package_expires_at || period?.package_expires_at || null,
    end: period?.package_expires_at || null, anchorDay: period?.package_anchor_day || null,
    label: active ? 'Paket aktif' : pending ? 'Pembayaran diterima · menunggu aktivasi'
      : Number(customer.auto_isolate) === 0 ? 'Paket habis · auto isolir nonaktif' : 'Paket habis · isi kembali' };
}

function applyPayment(invoiceId, now = new Date(), { force = false, db = database() } = {}) {
  return db.transaction(() => {
    const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
    if (!invoice || invoice.status !== 'paid' || invoice.billing_type_snapshot !== TYPE) return null;
    if (invoice.package_expires_at) return invoice;
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(invoice.customer_id);
    if (!isPackage(customer)) throw Error('Jenis layanan berubah; aktivasi paket perlu diperiksa admin.');
    if (!force && customer.status !== 'active') return null;
    const current = state(customer, now, db);
    const reopened = parseTime(customer.package_reopened_at);
    let start = current.active ? parseTime(current.end) : now;
    if (!current.active && reopened && reopened <= now && addMonth(reopened) > now) start = reopened;
    const anchor = current.active ? current.anchorDay : new Date(start.getTime()+7*3600000).getUTCDate();
    const end = addMonth(start, anchor);
    db.prepare(`UPDATE invoices SET package_started_at=?,package_expires_at=?,package_anchor_day=?
      WHERE id=? AND package_expires_at IS NULL`).run(sqlTime(start),sqlTime(end),anchor,invoiceId);
    db.prepare('UPDATE customers SET package_reopened_at=NULL,isolate_day=? WHERE id=?').run(anchor,customer.id);
    return { ...invoice, package_started_at: sqlTime(start), package_expires_at: sqlTime(end), package_anchor_day: anchor };
  })();
}

function activated(customerId, recovering, now = new Date(), db = database()) {
  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(customerId);
  if (!isPackage(customer)) return;
  const pending = db.prepare(`SELECT id FROM invoices WHERE customer_id=? AND status='paid'
    AND billing_type_snapshot='package' AND package_expires_at IS NULL ORDER BY paid_at,id`).all(customerId);
  if (pending.length) pending.forEach(invoice => applyPayment(invoice.id, now, { force:true,db }));
  else if (recovering) db.prepare('UPDATE customers SET package_reopened_at=? WHERE id=?').run(sqlTime(now),customerId);
}

function expireOrders(now = new Date(), db = database()) {
  // Expired renewal requests are cancelled, never recorded as paid or removed from the audit history.
  return db.prepare(`UPDATE invoices SET status='void',notes=COALESCE(notes,'') || ' | Pesanan perpanjangan kedaluwarsa'
    WHERE billing_type_snapshot='package' AND status='unpaid' AND package_order_expires_at<=?
    AND NOT EXISTS(SELECT 1 FROM payment_attempts p WHERE p.customer_id=invoices.customer_id
      AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(p.invoice_ids) THEN p.invoice_ids ELSE '[]' END) j WHERE CAST(j.value AS INTEGER)=invoices.id)
      AND p.status IN ('pending','unknown','verifying') AND (p.expires_at IS NULL OR datetime(p.expires_at)>datetime(?)))
  `).run(sqlTime(now),sqlTime(now)).changes;
}

function createOrder(customerId, now = new Date(), db = database()) {
  return db.transaction(() => {
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(customerId);
    if (!isPackage(customer) || customer.customer_type === 'survey' || !customer.package_id) throw Error('Pelanggan belum menggunakan prabayar isi paket.');
    if (customer.status === 'inactive') throw Error('Layanan nonaktif. Hubungi admin untuk mengaktifkan kembali sebelum membeli paket.');
    const pending = db.prepare(`SELECT id FROM invoices WHERE customer_id=? AND status='paid'
      AND billing_type_snapshot='package' AND package_expires_at IS NULL LIMIT 1`).get(customerId);
    if (pending) throw Error('Pembayaran sebelumnya sedang diaktifkan. Tunggu prosesnya selesai.');
    expireOrders(now,db);
    const existing = db.prepare(`SELECT id,amount FROM invoices WHERE customer_id=? AND status='unpaid'
      AND billing_type_snapshot='package' ORDER BY id DESC LIMIT 1`).get(customerId);
    if (existing) return { created:false,invoiceId:existing.id,amount:existing.amount };
    const pkg = db.prepare('SELECT * FROM packages WHERE id=?').get(customer.package_id);
    if (!pkg) throw Error('Paket layanan tidak ditemukan.');
    const local = new Date(now.getTime()+7*3600000);
    if (!require('./customerRegistrationSafetyService').canInvoice(customer,local.getUTCMonth()+1,local.getUTCFullYear(),now)) throw Error('Layanan belum memasuki tanggal mulai. Hubungi admin untuk jadwal aktivasi.');
    const quote = require('./billingService').computeInvoiceAmountAndMeta(customer,{...pkg,prorate_first_invoice:0},local.getUTCMonth()+1,local.getUTCFullYear());
    if (!Number.isSafeInteger(quote.amount) || quote.amount <= 0) throw Error('Nominal paket harus lebih dari Rp0. Hubungi admin untuk paket khusus.');
    const result = db.prepare(`INSERT INTO invoices(customer_id,period_month,period_year,amount,notes,
      billing_type_snapshot,package_order_expires_at,package_promo_applied,due_date,branding_snapshot_json)
      VALUES(?,?,?,?,?,'package',?,?,?,?)`).run(customerId,local.getUTCMonth()+1,local.getUTCFullYear(),quote.amount,
      ['Pesanan isi paket 1 bulan · bukan tunggakan bulanan',quote.notesAuto].filter(Boolean).join(' | '),
      sqlTime(new Date(now.getTime()+24*3600000)),quote.bumpPromo ? 1 : 0,
      new Date(now.getTime()+24*3600000+7*3600000).toISOString().slice(0,10),
      require('./brandingService').stringifyBrandingSnapshot(require('../config/settingsManager').getSettingsWithCache()));
    // The legacy INSERT trigger snapshots monthly billing; package orders set their own snapshot in the same transaction.
    db.prepare('UPDATE invoices SET billing_type_snapshot=?,due_date=? WHERE id=?').run(TYPE,
      new Date(now.getTime()+24*3600000+7*3600000).toISOString().slice(0,10),Number(result.lastInsertRowid));
    return { created:true,invoiceId:Number(result.lastInsertRowid),amount:quote.amount };
  }).immediate();
}

async function enforceCustomer(customer, now = new Date()) {
  if (!isPackage(customer) || customer.status !== 'active' || customer.customer_type === 'survey') return false;
  const current = state(customer,now);
  if (current.active || current.pending || Number(customer.auto_isolate) === 0) return false;
  const service = require('./customerService');
  if (service.getIsolationHoldState(customer,now).active) return false;
  await service.suspendCustomer(customer.id);
  return true;
}

let enforcing = false;
async function enforceExpired(now = new Date()) {
  if (enforcing) return;
  enforcing = true;
  try {
    expireOrders(now);
    for (const customer of database().prepare("SELECT * FROM customers WHERE billing_type='package' AND status='active'").all()) {
      try { await enforceCustomer(customer,now); }
      catch(error) { require('../config/logger').logger.warn(`[Paket] Isolir pelanggan #${customer.id} tertunda: ${error.message}`); }
    }
  } finally { enforcing=false; }
}

function transition(customerId, previous, now = new Date(), db = database()) {
  const current = db.prepare('SELECT * FROM customers WHERE id=?').get(customerId);
  if (isPackage(previous) && !isPackage(current)) {
    const prior=state(previous,now,db);
    if(prior.active || prior.pending) throw Error('Masih ada masa aktif atau pembayaran paket. Pindahkan ke langganan bulanan setelah masa aktif selesai agar tidak tertagih dua kali.');
    if(db.prepare("SELECT id FROM payment_attempts WHERE customer_id=? AND status IN ('pending','unknown','verifying') LIMIT 1").get(customerId)) throw Error('Selesaikan pemeriksaan pembayaran paket terlebih dahulu.');
    const cancelled=db.prepare("UPDATE invoices SET status='void' WHERE customer_id=? AND status='unpaid' AND billing_type_snapshot='package'").run(customerId);
    db.prepare('UPDATE customers SET package_reopened_at=NULL WHERE id=?').run(customerId);
    return {voided:cancelled.changes};
  }
  if (!isPackage(current) || isPackage(previous)) return { voided:0 };
  if (previous.billing_type === 'postpaid') throw Error('Selesaikan pemeriksaan tagihan pascabayar sebelum beralih ke isi paket.');
  if (db.prepare(`SELECT id FROM payment_attempts WHERE customer_id=? AND status IN ('pending','unknown','verifying') LIMIT 1`).get(customerId)) {
    throw Error('Masih ada pembayaran yang belum selesai diperiksa. Selesaikan atau batalkan pembayarannya dahulu.');
  }
  const manual = db.prepare(`SELECT id,notes FROM invoices WHERE customer_id=? AND status='unpaid'
    AND (COALESCE(billing_type_snapshot,'prepaid')='postpaid' OR lower(COALESCE(notes,'')) LIKE '%pemasangan%'
      OR lower(COALESCE(notes,'')) LIKE '%instalasi%' OR lower(COALESCE(notes,'')) LIKE '%perangkat%') LIMIT 1`).get(customerId);
  if (manual) throw Error('Tagihan pemasangan/perangkat atau pascabayar perlu ditinjau sebelum beralih ke isi paket.');
  const lastPaid = db.prepare(`SELECT * FROM invoices WHERE customer_id=? AND status='paid'
    ORDER BY period_year DESC,period_month DESC,id DESC LIMIT 1`).get(customerId);
  if (lastPaid && !lastPaid.package_expires_at) {
    const anchor = Math.max(1,Math.min(31,Number(previous.isolate_day)||10));
    const day = Math.min(anchor,new Date(Date.UTC(lastPaid.period_year,lastPaid.period_month,0)).getUTCDate());
    const start = new Date(Date.UTC(lastPaid.period_year,lastPaid.period_month-1,day)-7*3600000);
    const end = addMonth(start,anchor);
    db.prepare('UPDATE invoices SET package_started_at=?,package_expires_at=?,package_anchor_day=? WHERE id=?')
      .run(sqlTime(start),sqlTime(end),anchor,lastPaid.id);
  }
  const result = db.prepare(`UPDATE invoices SET status='void',notes=COALESCE(notes,'') || ' | Beralih ke isi paket: periode yang tidak diisi bukan tunggakan'
    WHERE customer_id=? AND status='unpaid' AND COALESCE(billing_type_snapshot,'prepaid')='prepaid'`).run(customerId);
  if(current.status==='active' && current.isolation_hold_created_at && !state(current,now,db).active) {
    const opened=parseTime(current.isolation_hold_created_at);
    if(opened && opened<=now && addMonth(opened)>now)db.prepare('UPDATE customers SET package_reopened_at=? WHERE id=?').run(sqlTime(opened),customerId);
  }
  return { voided:result.changes };
}

module.exports = { TYPE,isPackage,addMonth,state,applyPayment,activated,createOrder,expireOrders,enforceCustomer,enforceExpired,parseTime,transition };
