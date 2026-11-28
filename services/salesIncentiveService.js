const db = require('../config/database');
const bookkeepingSvc = require('./bookkeepingService');

function calculateAmount(mode, value, packagePrice) {
  const safePrice = Math.max(0, Math.round(Number(packagePrice || 0) || 0));
  const safeValue = Math.max(0, Number(value || 0) || 0);
  if (mode === 'percentage') return Math.round(safePrice * Math.min(100, safeValue) / 100);
  if (mode === 'nominal') return Math.round(safeValue);
  return 0;
}

function syncCustomer(customerId) {
  const customer = db.prepare(`
    SELECT c.*, s.name AS sales_name, p.price AS package_price
    FROM customers c
    LEFT JOIN sales_people s ON s.id = c.sales_id
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE c.id = ?
  `).get(Number(customerId));
  if (!customer) throw new Error('Pelanggan tidak ditemukan.');

  const existing = db.prepare("SELECT * FROM sales_incentives WHERE customer_id=? AND commission_period=''").get(customer.id);
  if (customer.incentive_cycle === 'monthly') {
    if (existing?.status === 'waiting_first_payment') db.prepare('DELETE FROM sales_incentives WHERE id=?').run(existing.id);
    return null;
  }
  const mode = String(customer.incentive_mode || 'none');
  const eligible = customer.sales_id && ['nominal', 'percentage'].includes(mode) && Number(customer.incentive_value || 0) > 0;
  if (!eligible) {
    if (existing && existing.status === 'waiting_first_payment') {
      db.prepare('DELETE FROM sales_incentives WHERE id=?').run(existing.id);
    }
    return null;
  }
  if (existing && existing.status !== 'waiting_first_payment') return existing;

  const packagePrice = Math.max(0, Math.round(Number(customer.package_price || 0) || 0));
  const amount = calculateAmount(mode, customer.incentive_value, packagePrice);
  if (existing) {
    db.prepare(`
      UPDATE sales_incentives
      SET sales_id=?, sales_name_snapshot=?, incentive_mode=?, incentive_value=?,
          package_price_snapshot=?, amount=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(customer.sales_id, customer.sales_name || '', mode, customer.incentive_value, packagePrice, amount, existing.id);
    return db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(existing.id);
  }

  const result = db.prepare(`
    INSERT INTO sales_incentives (
      customer_id, sales_id, sales_name_snapshot, incentive_mode, incentive_value,
      package_price_snapshot, amount, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting_first_payment')
  `).run(customer.id, customer.sales_id, customer.sales_name || '', mode, customer.incentive_value, packagePrice, amount);
  return db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(result.lastInsertRowid);
}

function earnForPaidInvoice(invoiceId) {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id=?').get(Number(invoiceId));
  if (!invoice || String(invoice.status || '').toLowerCase() !== 'paid') return null;
  const customer = db.prepare(`SELECT c.*,s.name AS sales_name,p.price AS package_price FROM customers c
    LEFT JOIN sales_people s ON s.id=c.sales_id LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(invoice.customer_id);
  if (customer?.incentive_cycle === 'monthly') {
    const month = Number(invoice.period_month), year = Number(invoice.period_year);
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 9999) return null;
    const period = `${year}-${String(month).padStart(2,'0')}`;
    const amount = calculateAmount(customer.incentive_mode, customer.incentive_value, customer.package_price);
    if (!customer.sales_id || !amount || period < customer.incentive_start_period) return null;
    const result = db.prepare(`INSERT INTO sales_incentives(customer_id,sales_id,sales_name_snapshot,
      incentive_mode,incentive_value,package_price_snapshot,amount,status,earned_invoice_id,earned_at,commission_period)
      VALUES(?,?,?,?,?,?,?,'earned',?,CURRENT_TIMESTAMP,?) ON CONFLICT DO NOTHING`)
      .run(customer.id,customer.sales_id,customer.sales_name||'',customer.incentive_mode,customer.incentive_value,
        customer.package_price||0,amount,invoice.id,period);
    const earned = db.prepare('SELECT * FROM sales_incentives WHERE customer_id=? AND commission_period=?').get(customer.id,period);
    if (result.changes) require('./salesPortalService').notify(earned.sales_id,
      `commission:${earned.id}:earned`,'Komisi bulanan siap dibayar',
      `Komisi periode ${period} Rp ${Number(earned.amount).toLocaleString('id-ID')} telah menjadi hak Anda.`,
      '/sales/commissions?status=earned');
    return earned || null;
  }
  let incentive = syncCustomer(invoice.customer_id);
  if (!incentive || incentive.status !== 'waiting_first_payment') return incentive;

  const firstPaid = db.prepare(`
    SELECT id FROM invoices
    WHERE customer_id=? AND lower(trim(status))='paid'
    ORDER BY datetime(COALESCE(paid_at, created_at)) ASC, id ASC
    LIMIT 1
  `).get(invoice.customer_id);
  if (!firstPaid || Number(firstPaid.id) !== Number(invoice.id)) return incentive;

  const changed = db.prepare(`
    UPDATE sales_incentives
    SET status='earned', earned_invoice_id=?, earned_at=COALESCE(earned_at, CURRENT_TIMESTAMP), updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='waiting_first_payment'
  `).run(invoice.id, incentive.id);
  const earned = db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(incentive.id);
  if (changed.changes) require('./salesPortalService').notify(earned.sales_id,
    `commission:${earned.id}:earned`,'Komisi siap dibayar',
    `Insentif Rp ${Number(earned.amount||0).toLocaleString('id-ID')} telah menjadi hak Anda.`,
    '/sales/commissions?status=earned');
  return earned;
}

function list(filters = {}) {
  const where = [];
  const params = [];
  if (filters.status && ['waiting_first_payment', 'earned', 'paid', 'void'].includes(filters.status)) {
    where.push('si.status=?');
    params.push(filters.status);
  }
  if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(String(filters.period))) {
    where.push(`COALESCE(CASE WHEN i.period_year IS NOT NULL THEN printf('%04d-%02d',i.period_year,i.period_month) END, strftime('%Y-%m',COALESCE(si.earned_at,si.created_at),'+7 hours'))=?`);
    params.push(filters.period);
  }
  if (Number(filters.sales_id) > 0) {
    where.push('si.sales_id=?');
    params.push(Number(filters.sales_id));
  }
  if (String(filters.search || '').trim()) {
    const like = `%${String(filters.search).trim()}%`;
    where.push('(c.name LIKE ? OR si.sales_name_snapshot LIKE ? OR c.customer_code LIKE ?)');
    params.push(like, like, like);
  }
  return db.prepare(`
    SELECT si.*, c.name AS customer_name, c.customer_code, p.name AS package_name,
           i.period_month, i.period_year
    FROM sales_incentives si
    JOIN customers c ON c.id=si.customer_id
    LEFT JOIN packages p ON p.id=c.package_id
    LEFT JOIN invoices i ON i.id=si.earned_invoice_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE si.status WHEN 'earned' THEN 0 WHEN 'waiting_first_payment' THEN 1 WHEN 'paid' THEN 2 ELSE 3 END,
             si.id DESC
  `).all(...params);
}

function getSummary(filters = {}) {
  if (filters.period) {
    const rows = list(filters);
    return rows.reduce((sum, row) => {
      const key = row.status === 'earned' ? 'unpaid' : row.status === 'paid' ? 'paid' : '';
      if (key) { sum[key + '_amount'] += Number(row.amount || 0); sum[key + '_count']++; }
      return sum;
    }, { unpaid_amount: 0, paid_amount: 0, unpaid_count: 0, paid_count: 0 });
  }
  return db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status='earned' THEN amount ELSE 0 END), 0) AS unpaid_amount,
      COALESCE(SUM(CASE WHEN status='paid' THEN amount ELSE 0 END), 0) AS paid_amount,
      COUNT(CASE WHEN status='earned' THEN 1 END) AS unpaid_count,
      COUNT(CASE WHEN status='paid' THEN 1 END) AS paid_count
    FROM sales_incentives
  `).get();
}

function recordPaid(id, data = {}, actor = {}) {
  const incentiveId = Number(id);
  const method = String(data.payment_method || '').toLowerCase() === 'transfer' ? 'transfer' : 'cash';
  const requestedPaidAt = String(data.paid_at || '').trim();
  const paidAt = requestedPaidAt || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidAt)) throw new Error('Tanggal pembayaran tidak valid.');
  const parsedPaidAt = new Date(`${paidAt}T00:00:00Z`);
  if (Number.isNaN(parsedPaidAt.getTime()) || parsedPaidAt.toISOString().slice(0, 10) !== paidAt) {
    throw new Error('Tanggal pembayaran tidak valid.');
  }
  const result = db.transaction(() => {
    const item = db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(incentiveId);
    if (!item) throw new Error('Insentif tidak ditemukan.');
    if (item.status === 'paid') return { item, alreadyPaid: true };
    if (item.status !== 'earned') throw new Error('Insentif belum menjadi hak bayar.');
    const entry = bookkeepingSvc.createEntry({
      type: 'expense',
      category: 'Gaji Karyawan',
      amount: item.amount,
      entry_date: paidAt,
      description: `Pembayaran insentif sales ${item.sales_name_snapshot}`,
      source_type: 'sales_incentive',
      source_id: item.id,
      created_by_role: actor.role || actor.type || 'admin',
      created_by_name: actor.name || 'Admin',
      payment_method: method
    });
    db.prepare(`
      UPDATE sales_incentives
      SET status='paid', paid_at=CURRENT_TIMESTAMP, payment_method=?, payment_reference=?,
          payment_note=?, payment_proof_url=?, bookkeeping_entry_id=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='earned'
    `).run(method, String(data.payment_reference || '').trim(), String(data.payment_note || '').trim(), String(data.payment_proof_url || '').trim(), entry.lastInsertRowid, item.id);
    return { item: db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(item.id), alreadyPaid: false };
  })();
  return result;
}

function markPaid(id, data = {}, actor = {}) {
  const result = recordPaid(id, data, actor);
  if (!result.alreadyPaid) require('./salesPortalService').notify(result.item.sales_id,
    `commission:${result.item.id}:paid:${result.item.bookkeeping_entry_id}`,'Komisi dibayar',
    `Insentif Rp ${Number(result.item.amount||0).toLocaleString('id-ID')} telah dibayar.`,
    '/sales/commissions?status=paid');
  return result;
}

function markPaidMany(selection, data = {}, actor = {}) {
  // ponytail: maksimum 500 komisi sekali simpan; gunakan antrean jika melebihi batas ini.
  if (!Array.isArray(selection) || !selection.length || selection.length > 500) {
    throw new Error('Pilih 1–500 komisi untuk dibayar sekaligus.');
  }
  const ids = new Set();
  for (const row of selection) {
    if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 || ids.has(row.id)
        || !Number.isSafeInteger(row.amount) || row.amount <= 0
        || !Number.isSafeInteger(row.sales_id) || row.sales_id <= 0) {
      throw new Error('Pilihan komisi tidak valid. Muat ulang halaman dan pilih kembali.');
    }
    ids.add(row.id);
  }
  if (!['cash', 'transfer'].includes(data.payment_method)
      || String(data.payment_reference || '').length > 120 || String(data.payment_note || '').length > 500) {
    throw new Error('Metode, referensi, atau catatan pembayaran tidak valid.');
  }
  return db.transaction(() => {
    const get = db.prepare('SELECT * FROM sales_incentives WHERE id=?');
    for (const row of selection) {
      const current = get.get(row.id);
      if (!current || current.status !== 'earned' || current.amount !== row.amount || current.sales_id !== row.sales_id) {
        throw new Error('Ada komisi yang berubah atau sudah dibayar. Belum ada pembayaran disimpan; muat ulang lalu pilih kembali.');
      }
    }
    const groups = new Map();
    for (const row of selection) {
      const { item } = recordPaid(row.id, data, actor);
      const group = groups.get(item.sales_id) || { sales_id:item.sales_id, name:item.sales_name_snapshot, count:0, amount:0, entry_id:item.bookkeeping_entry_id };
      group.count++;
      group.amount += item.amount;
      groups.set(item.sales_id, group);
    }
    const total = selection.reduce((sum, row) => sum + row.amount, 0);
    for (const group of groups.values()) require('./salesPortalService').notify(group.sales_id,
      `commission:bulk-paid:${group.entry_id}`, 'Komisi dibayar',
      `${group.count} komisi senilai Rp ${group.amount.toLocaleString('id-ID')} telah dibayar.`,
      '/sales/commissions?status=paid');
    db.prepare(`INSERT INTO audit_trail(action,entity_type,entity_id,actor_type,actor_id,actor_name,details)
      VALUES('PAY_SALES_INCENTIVES_BULK','sales_incentive',?,'admin',?,?,?)`)
      .run(String(selection[0].id), actor.id || null, actor.name || 'Admin', JSON.stringify({
        ids:[...ids], count:selection.length, total, sales:[...groups.values()],
        payment_method:data.payment_method, paid_at:data.paid_at, payment_reference:data.payment_reference || ''
      }));
    return { count:selection.length, total, salesCount:groups.size };
  }).immediate();
}

function voidPayment(id, reason, actor = {}) {
  const incentiveId = Number(id);
  const normalizedReason = String(reason || '').trim();
  if (normalizedReason.length < 5) throw new Error('Alasan pembatalan wajib diisi minimal 5 karakter.');
  return db.transaction(() => {
    const item = db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(incentiveId);
    if (!item) throw new Error('Insentif tidak ditemukan.');
    if (item.status !== 'paid' || !item.bookkeeping_entry_id) throw new Error('Pembayaran insentif belum tercatat.');
    bookkeepingSvc.voidEntry(item.bookkeeping_entry_id, actor, normalizedReason);
    db.prepare(`
      UPDATE sales_incentives
      SET status='earned', paid_at=NULL, payment_note=TRIM(COALESCE(payment_note,'') || ' | VOID: ' || ?),
          bookkeeping_entry_id=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(normalizedReason, incentiveId);
    return db.prepare('SELECT * FROM sales_incentives WHERE id=?').get(incentiveId);
  })();
}

module.exports = {
  calculateAmount,
  syncCustomer,
  earnForPaidInvoice,
  list,
  getSummary,
  markPaid,
  markPaidMany,
  voidPayment
};
