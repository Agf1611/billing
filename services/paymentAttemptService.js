const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const billingSvc = require('./billingService');
const customerSvc = require('./customerService');
const { stringifyBrandingSnapshot } = require('./brandingService');
const paymentAmountSvc = require('./paymentAmountService');
const { assertStaticQrisOpen } = require('./qrisService');

function currentBrandingSnapshot() {
  return stringifyBrandingSnapshot(getSettingsWithCache());
}

const OPEN_STATUSES = new Set(['pending', 'unknown', 'verifying']);

function normalizeId(value) {
  const id = Number(value || 0);
  return Number.isFinite(id) && id > 0 ? Math.floor(id) : 0;
}

function normalizeInvoiceIds(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(source.map(normalizeId).filter(Boolean))].sort((a, b) => a - b);
}

function parseInvoiceIds(value) {
  if (Array.isArray(value)) return normalizeInvoiceIds(value);
  try {
    return normalizeInvoiceIds(JSON.parse(String(value || '[]')));
  } catch (_) {
    return normalizeInvoiceIds(value);
  }
}

function normalizeStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  return ['pending', 'paid', 'failed', 'expired', 'cancelled', 'unknown', 'verifying'].includes(status)
    ? status
    : 'unknown';
}

function decorateAttempt(row) {
  if (!row) return null;
  const attempt = {
    ...row,
    id: normalizeId(row.id),
    customer_id: normalizeId(row.customer_id),
    invoiceIds: parseInvoiceIds(row.invoice_ids),
    amount: Number(row.amount || 0) || 0,
    exactAmount: Number(row.exact_amount || row.amount || 0) || 0,
    uniqueCode: Number(row.unique_code || 0) || 0,
    status: normalizeStatus(row.status)
  };
  const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  if (row.gateway !== 'doku' && OPEN_STATUSES.has(attempt.status) && Number.isFinite(expiresAtMs) && expiresAtMs > 0 && expiresAtMs <= Date.now()) {
    attempt.status = 'expired';
  }
  return attempt;
}

function getAttemptById(id) {
  return decorateAttempt(db.prepare('SELECT * FROM payment_attempts WHERE id=?').get(normalizeId(id)));
}

function getAttemptByGatewayReference({ gateway = '', orderId = '', reference = '' } = {}) {
  const provider = String(gateway || '').trim().toLowerCase();
  const order = String(orderId || '').trim();
  const ref = String(reference || '').trim();
  if (!order && !ref) return null;
  const matches = db.prepare(`
    SELECT * FROM payment_attempts
    WHERE (? = '' OR lower(gateway) = lower(?))
      AND ${order ? 'order_id = ?' : 'reference = ?'}
    ORDER BY id DESC
    LIMIT 2
  `).all(provider, provider, order || ref);
  if (matches.length !== 1) return null;
  if (order && ref && String(matches[0].reference || '').trim()
    && String(matches[0].reference || '').trim() !== ref) return null;
  return decorateAttempt(matches[0]);
}

function getLatestAttemptForCustomer(customerId) {
  return decorateAttempt(db.prepare(`
    SELECT * FROM payment_attempts
    WHERE customer_id=?
    ORDER BY id DESC
    LIMIT 1
  `).get(normalizeId(customerId)));
}

function expireOpenStaticQrisAttempts(customerId, message = 'Digantikan oleh QRIS baru.') {
  const cid = normalizeId(customerId);
  if (!cid) return 0;
  return db.prepare(`
    UPDATE payment_attempts
    SET status='expired', status_message=?, updated_at=CURRENT_TIMESTAMP
    WHERE customer_id=? AND gateway='static'
      AND status IN ('pending','unknown','verifying')
  `).run(String(message || 'Digantikan oleh QRIS baru.').slice(0, 500), cid).changes || 0;
}

function listAttemptsForCustomer(customerId, limit = 10) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit || 10) || 10));
  return db.prepare(`
    SELECT * FROM payment_attempts
    WHERE customer_id=?
    ORDER BY id DESC
    LIMIT ?
  `).all(normalizeId(customerId), safeLimit).map(decorateAttempt);
}

function cancelUnpaidAttempt(attemptId, customerId) {
  return db.transaction(() => {
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.customer_id !== normalizeId(customerId)) throw new Error('Transaksi tidak ditemukan.');
    if (!['static','manual'].includes(attempt.gateway)) throw new Error('Pembayaran ini dikelola penyedia pembayaran.');
    const invoices = assertInvoicesBelongToCustomer(customerId,attempt.invoiceIds,{unpaidOnly:false});
    if (attempt.paid_at || attempt.status==='paid' || invoices.some(i=>String(i.status).toLowerCase()==='paid')) {
      throw new Error('Pembayaran sudah diterima. Periksa status pembayaran.');
    }
    if (attempt.status==='verifying' || db.prepare("SELECT id FROM customer_payment_verifications WHERE payment_attempt_id=? AND status='pending'").get(attempt.id)) {
      throw new Error('Pembayaran sedang diperiksa. Tunggu hasil verifikasi admin.');
    }
    if (['cancelled','expired'].includes(attempt.status)) return attempt;
    if (!['pending','unknown'].includes(attempt.status)) throw new Error('Transaksi ini tidak dapat dibatalkan.');
    db.prepare("UPDATE payment_attempts SET status='cancelled',status_message='Dibatalkan pelanggan. Tagihan tetap belum dibayar.',updated_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=? AND status IN ('pending','unknown') AND paid_at IS NULL").run(attempt.id,attempt.customer_id);
    return getAttemptById(attempt.id);
  })();
}

function assertInvoicesBelongToCustomer(customerId, invoiceIds, { unpaidOnly = true } = {}) {
  const cid = normalizeId(customerId);
  const ids = normalizeInvoiceIds(invoiceIds);
  if (!cid || !ids.length) throw new Error('Tagihan pembayaran tidak valid.');
  const rows = ids.map((id) => billingSvc.getInvoiceById(id)).filter(Boolean);
  if (rows.length !== ids.length || rows.some((row) => Number(row.customer_id) !== cid)) {
    throw new Error('Tagihan tidak sesuai dengan pelanggan.');
  }
  if (unpaidOnly && rows.some((row) => String(row.status || '').toLowerCase() !== 'unpaid')) {
    throw new Error('Sebagian tagihan sudah berubah. Silakan cek ulang.');
  }
  return rows;
}

function expireCompetingAttempts(customerId, invoiceIds, keepGateway) {
  const cid = normalizeId(customerId);
  const ids = JSON.stringify(normalizeInvoiceIds(invoiceIds));
  const gateway = String(keepGateway || '').trim().toLowerCase();
  if (!cid || ids === '[]' || !gateway) return 0;
  return db.prepare(`
    UPDATE payment_attempts
    SET status='expired', status_message='Metode pembayaran diganti pelanggan.', updated_at=CURRENT_TIMESTAMP
    WHERE customer_id=? AND invoice_ids=? AND lower(gateway) <> ? AND gateway <> 'doku'
      AND status IN ('pending','unknown','verifying')
  `).run(cid, ids, gateway).changes || 0;
}

function resolveReservedAmount(invoices, customerId, invoiceIds, options = {}) {
  const cid = normalizeId(customerId);
  const ids = normalizeInvoiceIds(invoiceIds);
  const amount = invoices.reduce((sum, row) => sum + (Number(row.amount || 0) || 0), 0);
  const ownerKey = paymentAmountSvc.invoiceOwnerKey(cid, ids);

  if (invoices.length === 1) {
    let invoice = billingSvc.assignUniqueQrisForInvoice(invoices[0].id);
    let exactAmount = Number(invoice.qris_amount_unique || 0);
    let uniqueCode = Number(invoice.qris_unique_code || 0);
    if (!paymentAmountSvc.isAmountAvailable(exactAmount, { ownerKey, excludeInvoiceId: invoice.id })) {
      invoice = billingSvc.assignUniqueQrisForInvoice(invoice.id, {
        force: true,
        excludeCode: uniqueCode
      });
      exactAmount = Number(invoice.qris_amount_unique || 0);
      uniqueCode = Number(invoice.qris_unique_code || 0);
    }
    if (!exactAmount || exactAmount !== amount + uniqueCode) {
      throw new Error('Nominal unik tagihan tidak valid. Silakan muat ulang pembayaran.');
    }
    return { amount, exactAmount, uniqueCode, ownerKey };
  }

  return {
    ...paymentAmountSvc.allocateUniqueAmount(amount, getSettingsWithCache(), {
      ownerKey,
      excludeCode: options.excludeCode || 0
    }),
    ownerKey
  };
}

function createAttempt(input = {}) {
  const customerId = normalizeId(input.customerId);
  const invoiceIds = normalizeInvoiceIds(input.invoiceIds);
  assertInvoicesBelongToCustomer(customerId, invoiceIds, { unpaidOnly: false });
  const gateway = String(input.gateway || '').trim().toLowerCase().slice(0, 40);
  const method = String(input.method || '').trim().toUpperCase().slice(0, 40);
  const orderId = String(input.orderId || '').trim().slice(0, 180);
  const reference = String(input.reference || '').trim().slice(0, 180);
  const payload = input.payload == null
    ? null
    : (typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload));
  const values = {
    customerId,
    invoiceIds: JSON.stringify(invoiceIds),
    gateway,
    method,
    amount: Math.max(0, Math.round(Number(input.amount || 0) || 0)),
    exactAmount: Math.max(0, Math.round(Number(input.exactAmount || input.amount || 0) || 0)),
    uniqueCode: Math.max(0, Math.round(Number(input.uniqueCode || 0) || 0)),
    orderId,
    reference,
    paymentUrl: String(input.paymentUrl || '').trim().slice(0, 2000),
    status: normalizeStatus(input.status || 'pending'),
    statusMessage: String(input.statusMessage || '').trim().slice(0, 500),
    payload,
    expiresAt: input.expiresAt || null
  };

  const existing = orderId ? getAttemptByGatewayReference({ gateway, orderId }) : null;
  if (existing) {
    if (existing.customer_id !== customerId || JSON.stringify(existing.invoiceIds) !== values.invoiceIds) {
      throw new Error('Nomor order sudah dimiliki transaksi pelanggan lain.');
    }
    if (existing.reference && values.reference && existing.reference !== values.reference) {
      throw new Error('Referensi pada nomor order yang sama tidak cocok.');
    }
    if (existing.amount !== values.amount || existing.exactAmount !== values.exactAmount) {
      throw new Error('Nominal pada nomor order yang sama tidak cocok.');
    }
    if (existing.status === 'paid') return existing;
    db.prepare(`
      UPDATE payment_attempts
      SET invoice_ids=?, method=?, amount=?, exact_amount=?, unique_code=?, reference=?,
          payment_url=?, status=?, status_message=?, provider_payload=?, expires_at=?,
          updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(
      values.invoiceIds, values.method, values.amount, values.exactAmount, values.uniqueCode,
      values.reference, values.paymentUrl, values.status, values.statusMessage,
      values.payload, values.expiresAt, existing.id
    );
    return getAttemptById(existing.id);
  }

  const result = db.prepare(`
    INSERT INTO payment_attempts (
      customer_id, invoice_ids, gateway, method, amount, exact_amount, unique_code,
      order_id, reference, payment_url, status, status_message, provider_payload, expires_at,
      branding_snapshot_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    values.customerId, values.invoiceIds, values.gateway, values.method, values.amount,
    values.exactAmount, values.uniqueCode, values.orderId, values.reference,
    values.paymentUrl, values.status, values.statusMessage, values.payload, values.expiresAt,
    currentBrandingSnapshot()
  );
  return getAttemptById(result.lastInsertRowid);
}

function reserveManualAttempt({ customerId, invoiceIds, expiresInHours = 24 } = {}) {
  const invoices = assertInvoicesBelongToCustomer(customerId, invoiceIds, { unpaidOnly: true });
  const cid = normalizeId(customerId);
  const ids = invoices.map((row) => Number(row.id));
  const amount = invoices.reduce((sum, row) => sum + (Number(row.amount || 0) || 0), 0);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Nominal tagihan tidak valid untuk transfer manual.');
  const expiresAt = new Date(Date.now() + Math.max(1, Number(expiresInHours || 24)) * 60 * 60 * 1000).toISOString();

  const reserve = db.transaction(() => {
    db.prepare(`
      UPDATE payment_attempts
      SET status='expired', status_message='Waktu pembayaran berakhir.', updated_at=CURRENT_TIMESTAMP
      WHERE gateway <> 'doku' AND status IN ('pending','unknown','verifying')
        AND expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')
    `).run();

    const existing = db.prepare(`
      SELECT * FROM payment_attempts
      WHERE customer_id=? AND gateway='manual'
        AND invoice_ids=? AND status IN ('pending','unknown','verifying')
        AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
      ORDER BY id DESC LIMIT 1
    `).get(cid, JSON.stringify(ids));
    if (existing) return decorateAttempt(existing);
    expireCompetingAttempts(cid, ids, 'manual');
    const unique = resolveReservedAmount(invoices, cid, ids);

    const orderId = `MANUAL-${cid}-${Date.now()}`;
    const inserted = db.prepare(`
      INSERT INTO payment_attempts (
        customer_id, invoice_ids, gateway, method, amount, exact_amount, unique_code,
        order_id, status, status_message, expires_at, branding_snapshot_json
      ) VALUES (?, ?, 'manual', 'MANUAL_TRANSFER', ?, ?, ?, ?, 'pending', 'Menunggu transfer pelanggan.', ?, ?)
    `).run(cid, JSON.stringify(ids), amount, unique.exactAmount, unique.uniqueCode, orderId, expiresAt, currentBrandingSnapshot());
    return decorateAttempt(db.prepare('SELECT * FROM payment_attempts WHERE id=?').get(inserted.lastInsertRowid));
  });
  return reserve();
}

function reserveStaticQrisAttempt({ customerId, invoiceIds, expiresInMinutes = 30 } = {}) {
  assertStaticQrisOpen();
  const invoices = assertInvoicesBelongToCustomer(customerId, invoiceIds, { unpaidOnly: true });
  const cid = normalizeId(customerId);
  const ids = invoices.map((row) => Number(row.id));
  const amount = invoices.reduce((sum, row) => sum + (Number(row.amount || 0) || 0), 0);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Nominal tagihan tidak valid untuk QRIS dinamis.');
  const safeExpiryMinutes = Math.max(5, Math.min(1440, Number(expiresInMinutes || 30) || 30));
  const expiresAt = new Date(Date.now() + safeExpiryMinutes * 60 * 1000).toISOString();

  const reserve = db.transaction(() => {
    db.prepare(`
      UPDATE payment_attempts
      SET status='expired', status_message='Waktu pembayaran berakhir.', updated_at=CURRENT_TIMESTAMP
      WHERE gateway <> 'doku' AND status IN ('pending','unknown','verifying')
        AND expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')
    `).run();

    const previous = db.prepare(`
      SELECT unique_code FROM payment_attempts
      WHERE customer_id=? AND gateway='static' AND method='STATICQRIS' AND invoice_ids=?
      ORDER BY id DESC LIMIT 1
    `).get(cid, JSON.stringify(ids));

    const existing = db.prepare(`
      SELECT * FROM payment_attempts
      WHERE customer_id=? AND gateway='static' AND method='STATICQRIS'
        AND invoice_ids=? AND status IN ('pending','unknown','verifying')
        AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
      ORDER BY id DESC LIMIT 1
    `).get(cid, JSON.stringify(ids));
    if (existing) return decorateAttempt(existing);

    expireCompetingAttempts(cid, ids, 'static');
    expireOpenStaticQrisAttempts(cid);
    const unique = resolveReservedAmount(invoices, cid, ids, {
      excludeCode: invoices.length > 1 ? Number(previous?.unique_code || 0) : 0
    });

    const orderId = `STATIC-BULK-${cid}-${Date.now()}`;
    const inserted = db.prepare(`
      INSERT INTO payment_attempts (
        customer_id, invoice_ids, gateway, method, amount, exact_amount, unique_code,
        order_id, status, status_message, expires_at, branding_snapshot_json
      ) VALUES (?, ?, 'static', 'STATICQRIS', ?, ?, ?, ?, 'pending', 'Menunggu pembayaran QRIS dinamis.', ?, ?)
    `).run(cid, JSON.stringify(ids), amount, unique.exactAmount, unique.uniqueCode, orderId, expiresAt, currentBrandingSnapshot());
    return decorateAttempt(db.prepare('SELECT * FROM payment_attempts WHERE id=?').get(inserted.lastInsertRowid));
  });
  return reserve();
}

function updateAttemptStatus(id, status, options = {}) {
  const normalized = normalizeStatus(status);
  const payload = options.payload == null
    ? null
    : (typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload));
  db.prepare(`
    UPDATE payment_attempts
    SET status=?, status_message=?,
        provider_payload=COALESCE(?, provider_payload),
        last_checked_at=CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE last_checked_at END,
        paid_at=CASE WHEN ?='paid' THEN COALESCE(paid_at, CURRENT_TIMESTAMP) ELSE paid_at END,
        updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND (status <> 'paid' OR ?='paid')
  `).run(
    normalized,
    String(options.message || '').trim().slice(0, 500),
    payload,
    options.checked !== false ? 1 : 0,
    normalized,
    normalizeId(id), normalized
  );
  return getAttemptById(id);
}

async function settleAttempt(id, options = {}) {
  let attempt = getAttemptById(id);
  if (!attempt) throw new Error('Transaksi pembayaran tidak ditemukan.');
  if (String(attempt.status || '').toLowerCase() === 'paid') return attempt;
  let invoices = assertInvoicesBelongToCustomer(attempt.customer_id, attempt.invoiceIds, { unpaidOnly: false });
  const paidBy = String(options.paidBy || attempt.gateway || 'Pembayaran Online').trim() || 'Pembayaran Online';
  const note = String(options.note || `Pembayaran ${attempt.method || attempt.gateway} transaksi #${attempt.id}`).trim();
  const actor = options.actor || { type: 'system', id: null, name: paidBy };
  const recoveryTarget = billingSvc.resolvePrepaidRecoveryPaymentTarget(
    attempt.customer_id,
    attempt.invoiceIds,
    new Date(),
    { actorName: paidBy }
  );
  if (recoveryTarget.applies && recoveryTarget.covered) {
    db.prepare('INSERT OR IGNORE INTO payment_settlement_exceptions (attempt_id, reason) VALUES (?, ?)')
      .run(attempt.id, 'Pembayaran diterima saat periode aktif sudah lunas. Perlu pemeriksaan admin untuk mencegah pelunasan ganda.');
    updateAttemptStatus(attempt.id, 'verifying', { message: 'Pembayaran diterima dan sedang diperiksa admin.' });
    return getAttemptById(attempt.id);
  }
  if (recoveryTarget.applies && recoveryTarget.redirected) {
    const targetInvoices = recoveryTarget.invoices;
    const targetAmount = targetInvoices.reduce((total, invoice) => total + Number(invoice?.amount || 0), 0);
    if (targetInvoices.length !== 1 || targetAmount !== Number(attempt.amount)) {
      db.prepare('INSERT OR IGNORE INTO payment_settlement_exceptions (attempt_id, reason) VALUES (?, ?)')
        .run(attempt.id, 'Pembayaran pelanggan isolir diterima, tetapi nominal periode aktif berbeda. Perlu pemeriksaan admin.');
      updateAttemptStatus(attempt.id, 'verifying', { message: 'Pembayaran diterima dan sedang diperiksa admin.' });
      return getAttemptById(attempt.id);
    }
    db.prepare(`
      UPDATE payment_attempts
      SET invoice_ids=?, status_message=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status <> 'paid'
    `).run(
      JSON.stringify(targetInvoices.map((invoice) => Number(invoice.id))),
      `Pembayaran dialihkan ke periode aktif ${recoveryTarget.periodMonth}/${recoveryTarget.periodYear}.`,
      attempt.id
    );
    attempt = getAttemptById(attempt.id);
    invoices = targetInvoices;
  }
  const committed = db.transaction(() => {
    const latest = getAttemptById(attempt.id);
    if (!latest || latest.status === 'paid') return false;
    if (db.prepare('SELECT id FROM payment_settlement_exceptions WHERE attempt_id=?').get(attempt.id)) return false;
    const currentInvoices = invoices.map((invoice) => billingSvc.getInvoiceById(invoice.id));
    const changed = currentInvoices.some((current, index) => (
      !current || String(current.status || '').toLowerCase() !== 'unpaid'
      || Number(current.customer_id) !== Number(attempt.customer_id)
      || Number(current.amount) !== Number(invoices[index].amount)
    ));
    const currentTotal = currentInvoices.reduce((total, invoice) => total + Number(invoice?.amount || 0), 0);
    if (changed || currentTotal !== Number(attempt.amount)) {
      db.prepare('INSERT OR IGNORE INTO payment_settlement_exceptions (attempt_id, reason) VALUES (?, ?)')
        .run(attempt.id, 'Pembayaran diterima, tetapi status atau nominal invoice sudah berubah. Perlu pemeriksaan admin.');
      updateAttemptStatus(attempt.id, 'verifying', { message: 'Pembayaran diterima dan sedang diperiksa admin.' });
      return false;
    }
    // The attempt is the source of truth, including combined payments whose
    // unique code belongs to the attempt rather than to an individual invoice.
    const gateway = String(attempt.gateway || '').trim().toLowerCase();
    const payment = ['manual', 'static'].includes(gateway)
      ? { payment_channel: 'bank_transfer', payment_provider: '' }
      : ['doku', 'tripay'].includes(gateway)
        ? { payment_channel: 'payment_gateway', payment_provider: gateway }
        : {};
    for (const invoice of currentInvoices) {
      billingSvc.markAsPaid(invoice.id, paidBy, note, actor, payment);
    }
    const payload = options.payload == null
      ? null
      : (typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload));
    const paid = db.prepare(`
      UPDATE payment_attempts
      SET status='paid', status_message=?, provider_payload=COALESCE(?, provider_payload),
          last_checked_at=CURRENT_TIMESTAMP, paid_at=COALESCE(paid_at, CURRENT_TIMESTAMP),
          updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status <> 'paid'
    `).run(
      String(options.message || 'Pembayaran berhasil diverifikasi.').trim().slice(0, 500),
      payload,
      attempt.id
    );
    if (Number(paid.changes || 0) !== 1) throw new Error('Transaksi pembayaran sudah diproses.');
    return true;
  })();
  if (!committed) return getAttemptById(attempt.id);
  // Persist delivery jobs before network activation; invoice keys deduplicate callback retries.
  if (process.env.BILLING_DISABLE_NOTIFICATIONS !== '1') {
    const paymentWhatsapp = require('./paymentWhatsappNotificationService');
    for (const invoice of invoices) {
      const queued = await paymentWhatsapp.sendPaidInvoiceNotification(invoice.id);
      if (attempt.gateway === 'doku' && !queued) {
        const settings = getSettingsWithCache();
        const recipient = customerSvc.getCustomerById(attempt.customer_id);
        if ((settings.whatsapp_enabled === true || settings.whatsapp_enabled === 'true') && recipient?.phone) {
          throw new Error('Notifikasi pembayaran belum masuk antrean.');
        }
      }
    }
  }
  const customer = customerSvc.getCustomerById(attempt.customer_id);
  if (customer && ['suspended', 'inactive'].includes(String(customer.status || '').toLowerCase())) {
    const coverage = billingSvc.getPaymentCoverage(customer.id);
    if (coverage.covered) await customerSvc.activateCustomer(customer.id);
  }
  return getAttemptById(attempt.id);
}

function findOpenManualAttemptByExactAmount(amount) {
  const exact = Math.max(0, Math.round(Number(amount || 0) || 0));
  if (!exact) return null;
  const rows = db.prepare(`
    SELECT * FROM payment_attempts
    WHERE gateway='manual' AND exact_amount=?
      AND status IN ('pending','unknown','verifying')
      AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
    ORDER BY id ASC LIMIT 2
  `).all(exact).map(decorateAttempt);
  return rows.length === 1 ? rows[0] : null;
}

function findOpenExactAmountAttempts(amount, options = {}) {
  const exact = Math.max(0, Math.round(Number(amount || 0) || 0));
  if (!exact) return [];
  const gateways = Array.isArray(options.gateways) && options.gateways.length
    ? options.gateways.map((gateway) => String(gateway || '').trim().toLowerCase()).filter(Boolean)
    : ['manual', 'static'];
  if (!gateways.length) return [];
  const placeholders = gateways.map(() => '?').join(',');
  return db.prepare(`
    SELECT * FROM payment_attempts
    WHERE lower(gateway) IN (${placeholders}) AND exact_amount=?
      AND ((status IN ('pending','unknown','verifying') AND (expires_at IS NULL OR datetime(expires_at) > datetime('now')))
        OR (status='cancelled' AND datetime(updated_at)>=datetime('now','-48 hours')))
    ORDER BY id ASC LIMIT 20
  `).all(...gateways, exact).map(decorateAttempt);
}

function findOpenExactAmountAttempt(amount, options = {}) {
  const attempts = findOpenExactAmountAttempts(amount, options);
  const owners = new Set(attempts.map((attempt) => paymentAmountSvc.invoiceOwnerKey(attempt.customer_id, attempt.invoiceIds)));
  return owners.size === 1 ? attempts[0] : null;
}

function requestVerification(attemptId, customerId, note = '') {
  const attempt = getAttemptById(attemptId);
  const cid = normalizeId(customerId);
  if (!attempt || attempt.customer_id !== cid) throw new Error('Transaksi tidak ditemukan.');
  if (String(attempt.gateway || '').toLowerCase() !== 'manual') throw new Error('Verifikasi admin hanya tersedia untuk transfer manual.');
  if (attempt.status === 'paid') throw new Error('Pembayaran ini sudah berhasil.');
  if (attempt.status === 'expired') throw new Error('Waktu pembayaran sudah berakhir.');
  const existing = db.prepare(`
    SELECT * FROM customer_payment_verifications
    WHERE payment_attempt_id=? AND status='pending'
  `).get(attempt.id);
  if (existing) return existing;
  const result = db.prepare(`
    INSERT INTO customer_payment_verifications (
      payment_attempt_id, customer_id, status, request_note
    ) VALUES (?, ?, 'pending', ?)
  `).run(attempt.id, cid, String(note || '').trim().slice(0, 500));
  updateAttemptStatus(attempt.id, 'verifying', {
    message: 'Permintaan pengecekan sudah dikirim ke admin.',
    checked: false
  });
  return db.prepare('SELECT * FROM customer_payment_verifications WHERE id=?').get(result.lastInsertRowid);
}

function listPendingVerifications(limit = 30) {
  const reviewStore = require('./paymentReviewClaimService').getStore();
  return db.prepare(`
    SELECT v.*, a.invoice_ids, a.amount, a.exact_amount, a.unique_code,
           a.method, a.gateway, a.order_id, a.status AS attempt_status,
           c.name AS customer_name, c.phone AS customer_phone, c.customer_code
    FROM customer_payment_verifications v
    JOIN payment_attempts a ON a.id=v.payment_attempt_id
    JOIN customers c ON c.id=v.customer_id
    WHERE v.status='pending'
    ORDER BY datetime(v.created_at) ASC, v.id ASC
    LIMIT ?
  `).all(Math.max(1, Math.min(100, Number(limit || 30) || 30))).map((row) => ({
    ...row,
    review: reviewStore.current(row.id),
    invoiceIds: parseInvoiceIds(row.invoice_ids)
  }));
}

function getVerification(id) {
  const row = db.prepare(`
    SELECT v.*, a.invoice_ids, a.amount, a.exact_amount, a.unique_code,
           a.method, a.gateway, a.order_id, a.status AS attempt_status,
           c.name AS customer_name, c.phone AS customer_phone, c.customer_code
    FROM customer_payment_verifications v
    JOIN payment_attempts a ON a.id=v.payment_attempt_id
    JOIN customers c ON c.id=v.customer_id
    WHERE v.id=?
  `).get(normalizeId(id));
  return row ? { ...row, invoiceIds: parseInvoiceIds(row.invoice_ids) } : null;
}

async function decideVerification(id, decision, options = {}) {
  const verification = getVerification(id);
  if (!verification) throw new Error('Permintaan verifikasi tidak ditemukan.');
  if (verification.status !== 'pending') throw new Error('Permintaan ini sudah diproses.');
  if (!['approve','reject'].includes(decision)) throw new Error('Keputusan tidak valid.');
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const note = String(options.note || '').trim().slice(0, 500);
  if (status === 'rejected' && !note) throw new Error('Alasan penolakan wajib diisi.');
  const reviewStore = require('./paymentReviewClaimService').getStore();
  const reviewer = { key: options.reviewerKey || `${options.actorRole || 'admin'}:${options.actorName || 'Admin'}`, name: options.actorName || 'Admin' };
  const reviewToken = reviewStore.begin(verification.id, reviewer);
  try {
  if (status === 'rejected' && (getAttemptById(verification.payment_attempt_id)?.status === 'paid'
      || verification.invoiceIds.some(invoiceId => String(billingSvc.getInvoiceById(invoiceId)?.status) === 'paid'))) {
    throw new Error('Pembayaran sudah diterima. Permintaan ini tidak boleh ditolak; muat ulang lalu selesaikan pemeriksaan.');
  }
  if (status === 'approved') {
    try { await settleAttempt(verification.payment_attempt_id, {
      paidBy: options.actorName || 'Admin',
      note: note || 'Transfer manual diverifikasi admin.',
      actor: options.actor || null,
      message: 'Transfer manual telah diverifikasi admin.'
    }); } catch (error) {
      // The payment commit precedes network activation. A router failure must not ask staff to pay/approve twice.
      if (getAttemptById(verification.payment_attempt_id)?.status !== 'paid') throw error;
    }
  } else {
    updateAttemptStatus(verification.payment_attempt_id, 'failed', {
      message: note || 'Verifikasi transfer ditolak admin.',
      checked: true
    });
    if (process.env.BILLING_DISABLE_NOTIFICATIONS !== '1') {
      try {
        customerSvc.addPortalNotification(verification.customer_id, {
          kind: 'payment',
          tab: 'billing',
          title: 'Verifikasi transfer perlu diperbaiki',
          body: note || 'Transfer belum dapat diverifikasi. Silakan periksa kembali pembayaran Anda.',
          payload: {
            source: 'manual-payment-verification',
            senderName: String(options.actorName || 'Admin'),
            senderRole: 'Pembayaran',
            paymentAttemptId: Number(verification.payment_attempt_id)
          }
        }, { dedupeWindowMs: 60 * 1000, push: true });
      } catch (_) {}
    }
  }
  db.prepare(`
    UPDATE customer_payment_verifications
    SET status=?, decided_by_role=?, decided_by_name=?, decided_note=?, decided_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='pending'
  `).run(
    status,
    String(options.actorRole || 'admin').slice(0, 40),
    String(options.actorName || 'Admin').slice(0, 120),
    note,
    verification.id
  );
  reviewStore.finish(verification.id, reviewer, reviewToken, status, note);
  return getVerification(verification.id);
  } catch (error) {
    reviewStore.finish(verification.id, reviewer, reviewToken, 'retry', 'Keputusan belum selesai; periksa kembali.');
    throw error;
  }
}

function getPublicState(attempt) {
  const row = decorateAttempt(attempt);
  if (!row) return null;
  const labels = {
    pending: 'Menunggu Pembayaran',
    verifying: 'Sedang Diverifikasi',
    paid: 'Berhasil',
    failed: 'Gagal',
    expired: 'Kedaluwarsa',
    cancelled: 'Dibatalkan',
    unknown: 'Tidak Dapat Dicek'
  };
  return {
    id: row.id,
    state: row.status,
    label: labels[row.status] || labels.unknown,
    message: row.status_message || '',
    method: row.method,
    gateway: row.gateway,
    amount: row.amount,
    exactAmount: row.exactAmount,
    uniqueCode: row.uniqueCode,
    invoiceIds: row.invoiceIds,
    paymentUrl: row.payment_url || '',
    statusUrl: row.gateway === 'doku' ? require('./dokuPaymentService').returnPath(row) : null,
    expiresAt: row.expires_at || null,
    checkedAt: row.last_checked_at || row.updated_at || null,
    paidAt: row.paid_at || null
  };
}

module.exports = {
  normalizeInvoiceIds,
  parseInvoiceIds,
  normalizeStatus,
  getAttemptById,
  getAttemptByGatewayReference,
  getLatestAttemptForCustomer,
  expireOpenStaticQrisAttempts,
  listAttemptsForCustomer,
  cancelUnpaidAttempt,
  createAttempt,
  reserveManualAttempt,
  reserveStaticQrisAttempt,
  updateAttemptStatus,
  settleAttempt,
  findOpenManualAttemptByExactAmount,
  findOpenExactAmountAttempts,
  findOpenExactAmountAttempt,
  requestVerification,
  listPendingVerifications,
  getVerification,
  decideVerification,
  getPublicState
};
