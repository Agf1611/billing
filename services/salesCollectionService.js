const crypto = require('crypto');
const db = require('../config/database');
const billingSvc = require('./billingService');
const bookkeepingSvc = require('./bookkeepingService');
const cashLedgerSvc = require('./cashLedgerService');
const auditTrail = require('./auditTrailService');

const VISIT_RESULTS = new Set(['promise', 'not_met', 'address_not_found', 'problem', 'paid']);
const PAYMENT_METHODS = new Set(['cash', 'transfer']);

function clean(value, max = 500) {
  return String(value || '').trim().slice(0, max);
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function collector(salesId) {
  const row = db.prepare(`SELECT id,name,phone,is_active,can_collect,collection_cash_limit,
    collection_incentive_mode,collection_incentive_value FROM sales_people WHERE id=?`).get(Number(salesId));
  if (!row || !row.is_active || !row.can_collect) throw new Error('Akses penagihan belum diaktifkan oleh admin.');
  return row;
}

function assignmentSql(customerAlias = 'c') {
  return `(
    EXISTS(SELECT 1 FROM sales_collection_assignments sca
      WHERE sca.customer_id=${customerAlias}.id AND sca.sales_id=? AND sca.is_active=1)
    OR (
      NOT EXISTS(SELECT 1 FROM sales_collection_assignments other
        WHERE other.customer_id=${customerAlias}.id AND other.is_active=1)
      AND EXISTS(SELECT 1 FROM sales_area_assignments saa
        WHERE saa.sales_id=? AND saa.area_id=${customerAlias}.area_id)
    )
  )`;
}

function getAssignedInvoice(salesId, invoiceId) {
  collector(salesId);
  return db.prepare(`SELECT i.*,c.name AS customer_name,c.phone AS customer_phone,c.address AS customer_address,
    c.area_id,c.status AS customer_status,c.lat,c.lng,p.name AS package_name
    FROM invoices i JOIN customers c ON c.id=i.customer_id
    LEFT JOIN packages p ON p.id=c.package_id
    WHERE i.id=? AND ${assignmentSql('c')}`).get(Number(invoiceId), Number(salesId), Number(salesId));
}

function listInvoices(salesId, filters = {}) {
  collector(salesId);
  const status = ['unpaid', 'paid', 'all'].includes(String(filters.status || 'unpaid')) ? String(filters.status || 'unpaid') : 'unpaid';
  const scope = ['all', 'overdue', 'today', 'promise'].includes(String(filters.scope || 'all')) ? String(filters.scope || 'all') : 'all';
  const search = clean(filters.search, 80);
  let where = `WHERE ${assignmentSql('c')}`;
  const params = [Number(salesId), Number(salesId)];
  if (status !== 'all') { where += ' AND lower(i.status)=?'; params.push(status); }
  if (scope === 'overdue') where += " AND lower(i.status)='unpaid' AND i.due_date IS NOT NULL AND date(i.due_date)<date('now','localtime')";
  if (scope === 'today') where += " AND lower(i.status)='unpaid' AND date(COALESCE(i.due_date,printf('%04d-%02d-01',i.period_year,i.period_month)))<=date('now','localtime')";
  if (scope === 'promise') where += " AND EXISTS(SELECT 1 FROM sales_collection_visits v WHERE v.customer_id=c.id AND v.sales_id=? AND v.result='promise' AND date(v.promise_date)<=date('now','localtime'))";
  if (scope === 'promise') params.push(Number(salesId));
  if (search) {
    where += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR c.customer_code LIKE ?)';
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }
  return db.prepare(`SELECT i.*,c.name AS customer_name,c.phone AS customer_phone,c.address AS customer_address,
    c.customer_code,c.status AS customer_status,c.lat,c.lng,p.name AS package_name,a.name AS area_name,
    (SELECT sp.status FROM sales_collection_payments sp WHERE sp.invoice_id=i.id ORDER BY sp.id DESC LIMIT 1) AS request_status,
    (SELECT sp.receipt_code FROM sales_collection_payments sp WHERE sp.invoice_id=i.id ORDER BY sp.id DESC LIMIT 1) AS receipt_code,
    (SELECT v.result FROM sales_collection_visits v WHERE v.customer_id=c.id AND v.sales_id=? ORDER BY v.id DESC LIMIT 1) AS last_visit_result,
    (SELECT v.promise_date FROM sales_collection_visits v WHERE v.customer_id=c.id AND v.sales_id=? AND v.result='promise' ORDER BY v.id DESC LIMIT 1) AS promise_date
    FROM invoices i JOIN customers c ON c.id=i.customer_id
    LEFT JOIN packages p ON p.id=c.package_id LEFT JOIN service_areas a ON a.id=c.area_id
    ${where}
    ORDER BY CASE WHEN lower(i.status)='unpaid' THEN 0 ELSE 1 END,
      date(COALESCE(i.due_date,printf('%04d-%02d-01',i.period_year,i.period_month))) ASC,c.name COLLATE NOCASE ASC,i.id DESC
    LIMIT 500`).all(Number(salesId), Number(salesId), ...params);
}

function summary(salesId) {
  const person = collector(salesId);
  const base = db.prepare(`SELECT
    COUNT(*) AS unpaid_count,COALESCE(SUM(i.amount),0) AS unpaid_amount,
    COUNT(CASE WHEN i.due_date IS NOT NULL AND date(i.due_date)<date('now','localtime') THEN 1 END) AS overdue_count,
    COALESCE(SUM(CASE WHEN i.due_date IS NOT NULL AND date(i.due_date)<date('now','localtime') THEN i.amount ELSE 0 END),0) AS overdue_amount
    FROM invoices i JOIN customers c ON c.id=i.customer_id
    WHERE lower(i.status)='unpaid' AND ${assignmentSql('c')}`).get(Number(salesId), Number(salesId));
  const activity = db.prepare(`SELECT
    COUNT(CASE WHEN status='pending' THEN 1 END) AS pending_count,
    COALESCE(SUM(CASE WHEN status='pending' AND payment_method='cash' THEN amount ELSE 0 END),0) AS pending_cash,
    COALESCE(SUM(CASE WHEN status='approved' AND date(decided_at)=date('now','localtime') THEN amount ELSE 0 END),0) AS collected_today
    FROM sales_collection_payments WHERE sales_id=?`).get(Number(salesId));
  const cash = cashLedgerSvc.getCashBalances().find((row) => row.role === 'sales' && Number(row.entityId) === Number(salesId));
  const incentive = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='earned' THEN amount ELSE 0 END),0) ready_amount,
    COUNT(CASE WHEN status='earned' THEN 1 END) ready_count FROM sales_collection_incentives WHERE sales_id=?`).get(Number(salesId));
  return { ...base, ...activity, ...incentive, cash_balance: Number(cash?.currentBalance || 0), cash_limit: Number(person.collection_cash_limit || 0) };
}

function coordinates(data = {}) {
  const lat = data.latitude === '' || data.latitude == null ? null : number(data.latitude);
  const lng = data.longitude === '' || data.longitude == null ? null : number(data.longitude);
  const accuracy = data.accuracy_m === '' || data.accuracy_m == null ? null : Math.max(0, number(data.accuracy_m) || 0);
  if ((lat == null) !== (lng == null)) throw new Error('Koordinat lokasi belum lengkap.');
  if (lat != null && (lat < -90 || lat > 90 || lng < -180 || lng > 180)) throw new Error('Koordinat lokasi tidak valid.');
  return { lat, lng, accuracy };
}

function recordVisit(salesId, data = {}) {
  const customerId = Number(data.customer_id || 0);
  const invoiceId = Number(data.invoice_id || 0) || null;
  const result = clean(data.result, 40);
  if (!VISIT_RESULTS.has(result) || result === 'paid') throw new Error('Hasil kunjungan tidak valid.');
  const invoice = invoiceId ? getAssignedInvoice(salesId, invoiceId) : null;
  if (invoiceId && !invoice) throw new Error('Tagihan tidak ditemukan dalam penugasan Anda.');
  if (!invoiceId) {
    collector(salesId);
    const assigned = db.prepare(`SELECT c.id FROM customers c WHERE c.id=? AND ${assignmentSql('c')}`).get(customerId, Number(salesId), Number(salesId));
    if (!assigned) throw new Error('Pelanggan tidak ditemukan dalam penugasan Anda.');
  }
  const promiseDate = result === 'promise' ? clean(data.promise_date, 10) : null;
  if (result === 'promise' && !/^\d{4}-\d{2}-\d{2}$/.test(promiseDate)) throw new Error('Tanggal janji bayar wajib diisi.');
  const point = coordinates(data);
  return Number(db.prepare(`INSERT INTO sales_collection_visits
    (sales_id,customer_id,invoice_id,result,promise_date,note,latitude,longitude,accuracy_m)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(Number(salesId), invoice?.customer_id || customerId, invoiceId, result, promiseDate,
      clean(data.note, 500), point.lat, point.lng, point.accuracy).lastInsertRowid);
}

function receiptCode() {
  return `STG-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function requestPayment(salesId, data = {}) {
  const person = collector(salesId);
  const invoice = getAssignedInvoice(salesId, data.invoice_id);
  if (!invoice) throw new Error('Tagihan tidak ditemukan dalam penugasan Anda.');
  if (String(invoice.status).toLowerCase() === 'paid') throw new Error('Tagihan sudah lunas.');
  const method = clean(data.payment_method, 20).toLowerCase();
  if (!PAYMENT_METHODS.has(method)) throw new Error('Metode pembayaran tidak valid.');
  const proofUrl = clean(data.proof_url, 500);
  if (method === 'transfer' && !proofUrl) throw new Error('Bukti transfer wajib diunggah.');
  const amount = Math.round(Number(data.amount || 0));
  if (amount !== Number(invoice.amount || 0)) throw new Error('Nominal harus sama dengan nilai tagihan. Pembayaran sebagian belum diaktifkan.');
  if (db.prepare("SELECT 1 FROM sales_collection_payments WHERE invoice_id=? AND status='pending'").get(invoice.id)) {
    throw new Error('Tagihan sedang menunggu verifikasi pembayaran.');
  }
  if (method === 'cash') {
    const current = cashLedgerSvc.getCashBalances().find((row) => row.role === 'sales' && Number(row.entityId) === Number(salesId));
    const pending = db.prepare("SELECT COALESCE(SUM(amount),0) total FROM sales_collection_payments WHERE sales_id=? AND status='pending' AND payment_method='cash'").get(Number(salesId)).total;
    const projected = Number(current?.currentBalance || 0) + Number(pending || 0) + amount;
    if (Number(person.collection_cash_limit || 0) > 0 && projected > Number(person.collection_cash_limit)) {
      throw new Error('Batas uang tunai tercapai. Setorkan uang yang sudah diterima sebelum menagih tunai lagi.');
    }
  }
  const point = coordinates(data);
  return db.transaction(() => {
    let code = receiptCode();
    while (db.prepare('SELECT 1 FROM sales_collection_payments WHERE receipt_code=?').get(code)) code = receiptCode();
    const paymentId = Number(db.prepare(`INSERT INTO sales_collection_payments
      (receipt_code,sales_id,invoice_id,customer_id,amount,payment_method,note,latitude,longitude,accuracy_m,proof_url)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(code, Number(salesId), invoice.id, invoice.customer_id, amount, method,
        clean(data.note, 500), point.lat, point.lng, point.accuracy, proofUrl).lastInsertRowid);
    db.prepare(`INSERT INTO sales_collection_visits(sales_id,customer_id,invoice_id,result,note,latitude,longitude,accuracy_m)
      VALUES(?,?,?,'paid',?,?,?,?)`).run(Number(salesId), invoice.customer_id, invoice.id,
        `Pembayaran ${method === 'cash' ? 'tunai' : 'transfer'} ${code}`, point.lat, point.lng, point.accuracy);
    return db.prepare('SELECT * FROM sales_collection_payments WHERE id=?').get(paymentId);
  })();
}

function listMyPayments(salesId, status = '') {
  const selected = ['pending','approved','rejected'].includes(String(status)) ? String(status) : '';
  return db.prepare(`SELECT sp.*,i.period_month,i.period_year,c.name AS customer_name,c.phone AS customer_phone
    FROM sales_collection_payments sp JOIN invoices i ON i.id=sp.invoice_id JOIN customers c ON c.id=sp.customer_id
    WHERE sp.sales_id=? AND (?='' OR sp.status=?) ORDER BY sp.id DESC LIMIT 150`).all(Number(salesId), selected, selected);
}

function listMyVisits(salesId, limit = 50) {
  return db.prepare(`SELECT v.*,c.name AS customer_name,c.phone AS customer_phone,i.period_month,i.period_year
    FROM sales_collection_visits v JOIN customers c ON c.id=v.customer_id LEFT JOIN invoices i ON i.id=v.invoice_id
    WHERE v.sales_id=? ORDER BY v.id DESC LIMIT ?`).all(Number(salesId), Math.max(1, Math.min(200, Number(limit) || 50)));
}

function adminPayments(status = 'pending') {
  const selected = ['pending','approved','rejected','all'].includes(String(status)) ? String(status) : 'pending';
  return db.prepare(`SELECT sp.*,s.name AS sales_name,s.phone AS sales_phone,i.period_month,i.period_year,i.status AS invoice_status,
    c.name AS customer_name,c.phone AS customer_phone,c.address AS customer_address
    FROM sales_collection_payments sp JOIN sales_people s ON s.id=sp.sales_id JOIN invoices i ON i.id=sp.invoice_id
    JOIN customers c ON c.id=sp.customer_id WHERE (?='all' OR sp.status=?) ORDER BY sp.id DESC LIMIT 500`).all(selected, selected);
}

function adminVisits(limit = 100) {
  return db.prepare(`SELECT v.*,s.name AS sales_name,c.name AS customer_name,c.address AS customer_address
    FROM sales_collection_visits v JOIN sales_people s ON s.id=v.sales_id JOIN customers c ON c.id=v.customer_id
    ORDER BY v.id DESC LIMIT ?`).all(Math.max(1, Math.min(500, Number(limit) || 100)));
}

function adminSummary() {
  return db.prepare(`SELECT
    (SELECT COUNT(*) FROM sales_people WHERE is_active=1 AND can_collect=1) AS active_collectors,
    (SELECT COUNT(*) FROM sales_collection_payments WHERE status='pending') AS pending_payments,
    (SELECT COALESCE(SUM(amount),0) FROM sales_collection_payments WHERE status='pending' AND payment_method='cash') AS pending_cash,
    (SELECT COALESCE(SUM(amount),0) FROM sales_collection_payments WHERE status='approved' AND date(decided_at)=date('now','localtime')) AS collected_today,
    (SELECT COUNT(*) FROM sales_collection_visits WHERE date(created_at,'localtime')=date('now','localtime')) AS visits_today,
    (SELECT COUNT(*) FROM sales_collection_incentives WHERE status='earned') AS incentive_count,
    (SELECT COALESCE(SUM(amount),0) FROM sales_collection_incentives WHERE status='earned') AS incentive_amount`).get();
}

function assignments() {
  return db.prepare(`SELECT a.*,s.name AS sales_name,c.name AS customer_name,c.customer_code,c.address,ar.name AS area_name
    FROM sales_collection_assignments a JOIN sales_people s ON s.id=a.sales_id JOIN customers c ON c.id=a.customer_id
    LEFT JOIN service_areas ar ON ar.id=c.area_id WHERE a.is_active=1 ORDER BY s.name,c.name`).all();
}

function assignCustomer(salesId, customerId, actor = 'Admin') {
  collector(salesId);
  const customer = db.prepare('SELECT id FROM customers WHERE id=?').get(Number(customerId));
  if (!customer) throw new Error('Pelanggan tidak ditemukan.');
  db.prepare(`INSERT INTO sales_collection_assignments(sales_id,customer_id,assigned_by,is_active)
    VALUES(?,?,?,1) ON CONFLICT(customer_id) DO UPDATE SET sales_id=excluded.sales_id,assigned_by=excluded.assigned_by,
      is_active=1,updated_at=CURRENT_TIMESTAMP`).run(Number(salesId), Number(customerId), clean(actor, 120));
  return true;
}

function removeAssignment(id) {
  const result = db.prepare('UPDATE sales_collection_assignments SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(Number(id));
  if (!result.changes) throw new Error('Penugasan tidak ditemukan.');
  return true;
}

function incentiveAmount(person, paymentAmount) {
  const mode = String(person.collection_incentive_mode || 'none');
  const value = Math.max(0, Number(person.collection_incentive_value || 0));
  if (mode === 'fixed') return Math.round(value);
  if (mode === 'percentage') return Math.round(Number(paymentAmount || 0) * Math.min(100, value) / 100);
  return 0;
}

function notify(salesId, eventKey, title, body, targetUrl) {
  db.prepare(`INSERT OR IGNORE INTO sales_notifications(sales_id,event_key,title,body,target_url) VALUES(?,?,?,?,?)`)
    .run(Number(salesId), eventKey, title, body, targetUrl || '/sales/collections');
}

function approvePayment(id, actor = {}) {
  const paymentId = Number(id);
  const outcome = db.transaction(() => {
    const row = db.prepare(`SELECT sp.*,s.name AS sales_name,s.phone AS sales_phone,s.collection_incentive_mode,s.collection_incentive_value,
      i.status AS invoice_status FROM sales_collection_payments sp JOIN sales_people s ON s.id=sp.sales_id
      JOIN invoices i ON i.id=sp.invoice_id WHERE sp.id=?`).get(paymentId);
    if (!row) throw new Error('Pembayaran penagihan tidak ditemukan.');
    if (row.status !== 'pending') throw new Error('Pembayaran sudah diproses.');
    if (String(row.invoice_status).toLowerCase() === 'paid') throw new Error('Tagihan sudah dibayar melalui kanal lain. Tolak pengajuan ini.');
    const salesLabel = `Sales ${row.sales_name}${row.sales_phone ? ` (@${row.sales_phone})` : ''}`;
    const paidBy = row.payment_method === 'transfer' ? `Transfer via ${salesLabel}` : salesLabel;
    billingSvc.markAsPaid(row.invoice_id, paidBy, `Penagihan lapangan ${row.receipt_code}${row.note ? ` | ${row.note}` : ''}`, {
      type: 'sales', id: row.sales_id, name: salesLabel, ip: actor.ip, userAgent: actor.userAgent
    }, {
      payment_channel: row.payment_method === 'transfer' ? 'bank_transfer' : 'cash'
    });
    db.prepare(`UPDATE sales_collection_payments SET status='approved',decided_by=?,decided_note=?,decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'`)
      .run(clean(actor.name || 'Admin', 120), clean(actor.note, 500), paymentId);
    const fee = incentiveAmount(row, row.amount);
    if (fee > 0) db.prepare(`INSERT OR IGNORE INTO sales_collection_incentives(payment_id,sales_id,amount,note) VALUES(?,?,?,?)`)
      .run(paymentId, row.sales_id, fee, `Insentif penagihan ${row.receipt_code}`);
    notify(row.sales_id, `collection:${paymentId}:approved`, 'Pembayaran disetujui', `${row.receipt_code} telah diverifikasi admin.`, '/sales/collections?view=history');
    return { ...row, fee };
  })();
  auditTrail.logAuditTrail({ action:'APPROVE_SALES_COLLECTION', entity_type:'sales_collection_payment', entity_id:String(paymentId),
    actor_type:'admin', actor_name:actor.name || 'Admin', details:{invoice_id:outcome.invoice_id,sales_id:outcome.sales_id,amount:outcome.amount,method:outcome.payment_method},
    ip_address:actor.ip || null,user_agent:actor.userAgent || null });
  return outcome;
}

function rejectPayment(id, actor = {}) {
  const row = db.prepare("SELECT * FROM sales_collection_payments WHERE id=? AND status='pending'").get(Number(id));
  if (!row) throw new Error('Pembayaran tidak ditemukan atau sudah diproses.');
  const note = clean(actor.note, 500);
  if (note.length < 5) throw new Error('Alasan penolakan minimal 5 karakter.');
  db.prepare(`UPDATE sales_collection_payments SET status='rejected',decided_by=?,decided_note=?,decided_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'`)
    .run(clean(actor.name || 'Admin',120), note, Number(id));
  notify(row.sales_id, `collection:${row.id}:rejected`, 'Pembayaran ditolak', `${row.receipt_code}: ${note}`, '/sales/collections?view=history');
  auditTrail.logAuditTrail({ action:'REJECT_SALES_COLLECTION', entity_type:'sales_collection_payment', entity_id:String(row.id),
    actor_type:'admin',actor_name:actor.name || 'Admin',details:{reason:note},ip_address:actor.ip || null,user_agent:actor.userAgent || null });
  return row;
}

function incentives(salesId, status = '') {
  const selected = ['earned','paid','cancelled'].includes(String(status)) ? String(status) : '';
  return db.prepare(`SELECT si.*,sp.receipt_code,sp.amount AS payment_amount,c.name AS customer_name
    FROM sales_collection_incentives si JOIN sales_collection_payments sp ON sp.id=si.payment_id
    JOIN customers c ON c.id=sp.customer_id WHERE si.sales_id=? AND (?='' OR si.status=?) ORDER BY si.id DESC`)
    .all(Number(salesId), selected, selected);
}

function adminIncentives(status = '') {
  const selected = ['earned','paid','cancelled'].includes(String(status)) ? String(status) : '';
  return db.prepare(`SELECT si.*,sp.receipt_code,sp.amount AS payment_amount,s.name AS sales_name,c.name AS customer_name
    FROM sales_collection_incentives si JOIN sales_collection_payments sp ON sp.id=si.payment_id
    JOIN sales_people s ON s.id=si.sales_id JOIN customers c ON c.id=sp.customer_id
    WHERE (?='' OR si.status=?) ORDER BY si.id DESC LIMIT 300`).all(selected,selected);
}

function markIncentivePaid(id, data = {}, actor = {}) {
  const incentiveId = Number(id);
  const method = clean(data.payment_method, 20).toLowerCase() === 'transfer' ? 'transfer' : 'cash';
  const paidDate = clean(data.paid_at, 10) || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) throw new Error('Tanggal pembayaran tidak valid.');
  const parsedPaidDate = new Date(`${paidDate}T00:00:00Z`);
  if (Number.isNaN(parsedPaidDate.getTime()) || parsedPaidDate.toISOString().slice(0, 10) !== paidDate) {
    throw new Error('Tanggal pembayaran tidak valid.');
  }
  const outcome = db.transaction(() => {
    const item = db.prepare(`SELECT si.*,s.name AS sales_name,c.name AS customer_name
      FROM sales_collection_incentives si
      JOIN sales_people s ON s.id=si.sales_id
      JOIN sales_collection_payments sp ON sp.id=si.payment_id
      JOIN customers c ON c.id=sp.customer_id WHERE si.id=?`).get(incentiveId);
    if (!item) throw new Error('Insentif tidak ditemukan.');
    if (item.status === 'paid') throw new Error('Insentif sudah dibayar.');
    if (item.status !== 'earned') throw new Error('Insentif belum siap dibayar.');
    const entry = bookkeepingSvc.createEntry({
      type: 'expense', category: 'Gaji Karyawan', amount: item.amount, entry_date: paidDate,
      description: `Pembayaran insentif penagihan ${item.sales_name} - ${item.customer_name}`,
      source_type: 'sales_collection_incentive', source_id: item.id,
      created_by_role: actor.role || 'admin', created_by_name: actor.name || 'Admin', payment_method: method
    });
    const updated = db.prepare(`UPDATE sales_collection_incentives
      SET status='paid',paid_at=CURRENT_TIMESTAMP,payment_method=?,payment_reference=?,bookkeeping_entry_id=?,
          note=TRIM(COALESCE(note,'') || CASE WHEN ?='' THEN '' ELSE ' | ' || ? END)
      WHERE id=? AND status='earned'`).run(method, clean(data.payment_reference, 160), Number(entry.lastInsertRowid),
        clean(data.note, 500), clean(data.note, 500), incentiveId);
    if (updated.changes !== 1) throw new Error('Insentif sudah berubah. Muat ulang halaman.');
    notify(item.sales_id, `collection-incentive:${item.id}:paid`, 'Insentif penagihan dibayar',
      `Insentif Rp ${Number(item.amount || 0).toLocaleString('id-ID')} telah dibayar.`, '/sales/collections?view=incentives');
    return { ...item, bookkeeping_entry_id: Number(entry.lastInsertRowid), payment_method: method };
  })();
  auditTrail.logAuditTrail({ action:'PAY_SALES_COLLECTION_INCENTIVE', entity_type:'sales_collection_incentive', entity_id:String(incentiveId),
    actor_type:'admin',actor_name:actor.name || 'Admin',details:{sales_id:outcome.sales_id,amount:outcome.amount,method},
    ip_address:actor.ip || null,user_agent:actor.userAgent || null });
  return outcome;
}

module.exports = {
  collector, listInvoices, getAssignedInvoice, summary, recordVisit, requestPayment, listMyPayments, listMyVisits,
  adminPayments, adminVisits, adminSummary, assignments, assignCustomer, removeAssignment, approvePayment, rejectPayment,
  incentives, adminIncentives, markIncentivePaid
};
