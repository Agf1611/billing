const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-regression-'));
const dbPath = path.join(tempDir, 'billing.db');
process.env.BILLING_DB_PATH = dbPath;
process.env.BILLING_BACKGROUND_WORKER = '0';
process.env.BILLING_WHATSAPP_WORKER = '0';
process.env.BILLING_DISABLE_NOTIFICATIONS = '1';
process.env.BILLING_SKIP_MIGRATION_BACKUP = '1';

const db = require('../config/database');
const billing = require('../services/billingService');
const paymentIntegrity = require('../services/paymentIntegrityService');
const notificationQueue = require('../services/notificationQueueService');
const networkIntegration = require('../services/networkIntegrationService');

function addPackage(name = 'Paket Test', price = 150000) {
  return Number(db.prepare(`
    INSERT INTO packages (name, price, is_active)
    VALUES (?, ?, 1)
  `).run(name, price).lastInsertRowid);
}

function addCustomer({ name, packageId, status = 'active', isolateDay = 1 } = {}) {
  return Number(db.prepare(`
    INSERT INTO customers (
      customer_code, name, phone, package_id, status, install_date,
      auto_isolate, isolate_day, connection_type
    ) VALUES (?, ?, ?, ?, ?, '2025-01-01', 1, ?, 'billing_only')
  `).run(`TEST-${Date.now()}-${Math.random()}`, name, `628${Math.floor(Math.random() * 1e9)}`, packageId, status, isolateDay).lastInsertRowid);
}

function addInvoice(customerId, month, year, status = 'unpaid', dueDay = 1) {
  return Number(db.prepare(`
    INSERT INTO invoices (customer_id, period_month, period_year, amount, status, due_day_snapshot)
    VALUES (?, ?, ?, 150000, ?, ?)
  `).run(customerId, month, year, status, dueDay).lastInsertRowid);
}

try {
  const packageId = addPackage();
  const activeId = addCustomer({ name: 'Aktif H7', packageId, isolateDay: 1 });
  const suspendedId = addCustomer({ name: 'Suspend H7', packageId, status: 'suspended', isolateDay: 1 });

  const h7 = billing.generateInvoicesDueInDays(7, new Date(2026, 4, 25, 12, 0, 0));
  assert.strictEqual(h7.periodMonth, 6, 'H-7 lintas bulan harus memilih periode Juni');
  assert.strictEqual(h7.periodYear, 2026);
  assert.strictEqual(h7.count, 1, 'Hanya pelanggan aktif yang boleh dibuatkan invoice rutin');
  assert.ok(db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=6 AND period_year=2026').get(activeId));
  assert.ok(!db.prepare('SELECT id FROM invoices WHERE customer_id=?').get(suspendedId));

  const juneInvoice = db.prepare('SELECT id FROM invoices WHERE customer_id=? AND period_month=6 AND period_year=2026').get(activeId);
  const prematureDue = billing.getDueUnpaidInvoicesByCustomerId(activeId, new Date(2026, 4, 27, 23, 59, 59));
  assert.strictEqual(prematureDue.length, 0, 'Invoice Juni tidak boleh jatuh tempo atau mengisolir di bulan Mei');

  const prepaidId = addCustomer({ name: 'Prabayar', packageId, isolateDay: 3 });
  const mayInvoice = addInvoice(prepaidId, 5, 2026, 'unpaid', 3);
  const currentInvoice = addInvoice(prepaidId, 6, 2026, 'unpaid', 3);
  const firstPayment = billing.markAsPaid(currentInvoice, 'Admin Test', 'Regresi prabayar');
  assert.strictEqual(firstPayment.changes, 1);
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=?').get(mayInvoice).status, 'void');
  assert.strictEqual(billing.getPrepaidCoverage(prepaidId, new Date(2026, 5, 10)).covered, true);

  db.prepare("UPDATE invoices SET paid_at='2026-06-03 01:00:00' WHERE id=?").run(currentInvoice);
  const duplicatePayment = billing.markAsPaid(currentInvoice, 'Webhook Test', 'Callback berulang');
  assert.strictEqual(duplicatePayment.changes, 0, 'Pembayaran kedua harus idempoten');
  assert.strictEqual(duplicatePayment.alreadyPaid, true);
  assert.strictEqual(
    db.prepare('SELECT paid_at FROM invoices WHERE id=?').get(currentInvoice).paid_at,
    '2026-06-03 01:00:00',
    'Callback berulang tidak boleh mengubah waktu pembayaran'
  );

  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=?').get(juneInvoice.id).status, 'unpaid');

  assert.strictEqual(
    billing.normalizeInvoicePaymentChannel({ status: 'paid', paid_by_name: 'Tunai / Cash', notes: 'Pembayaran tunai' }).channel,
    'cash'
  );
  assert.strictEqual(
    billing.normalizeInvoicePaymentChannel({ status: 'paid', paid_by_name: 'Transfer BRI', notes: 'Transfer manual BRI' }).channel,
    'transfer'
  );
  assert.strictEqual(
    billing.normalizeInvoicePaymentChannel({ status: 'paid', paid_by_name: 'Transfer Manual' }).channel,
    'transfer'
  );
  assert.strictEqual(
    billing.normalizeInvoicePaymentChannel({ status: 'paid', paid_by_name: 'Transfer BRI', payment_gateway: 'TRIPAY', notes: 'webhook' }).channel,
    'online',
    'Gateway harus tetap diklasifikasikan online meski nama penerima mengandung transfer'
  );

  const eventKey = `gateway-${Date.now()}`;
  const firstEvent = paymentIntegrity.claimEvent({ provider: 'Tripay', eventKey, payload: { reference: 'TEST-1' } });
  const duplicateEvent = paymentIntegrity.claimEvent({ provider: 'Tripay', eventKey, payload: { reference: 'TEST-1' } });
  assert.strictEqual(firstEvent.claimed, true);
  assert.strictEqual(duplicateEvent.claimed, false, 'Event gateway yang sama harus ditolak sebagai duplikat');
  paymentIntegrity.failEvent(firstEvent.event.id, new Error('simulasi retry'));
  const retriedEvent = paymentIntegrity.claimEvent({ provider: 'Tripay', eventKey, payload: { reference: 'TEST-1' } });
  assert.strictEqual(retriedEvent.claimed, true, 'Event gagal harus dapat dicoba ulang');
  paymentIntegrity.completeEvent(retriedEvent.event.id, { entityType: 'invoice', entityId: currentInvoice });
  assert.strictEqual(paymentIntegrity.claimEvent({ provider: 'Tripay', eventKey, payload: {} }).claimed, false);

  const queuedPush = notificationQueue.enqueuePushExternalIds(['customer-1'], {
    title: 'Test', message: 'Antrean persisten', targetUrl: '/customer/dashboard'
  }, { dedupeKey: 'test-push-1' });
  const duplicatePush = notificationQueue.enqueuePushExternalIds(['customer-1'], {
    title: 'Test', message: 'Antrean persisten', targetUrl: '/customer/dashboard'
  }, { dedupeKey: 'test-push-1' });
  assert.ok(queuedPush?.id);
  assert.strictEqual(duplicatePush.id, queuedPush.id, 'Deduplikasi antrean harus mengembalikan job yang sama');
  assert.strictEqual(notificationQueue.getQueueStats().pending, 1);

  const billingOnlyCustomer = db.prepare('SELECT * FROM customers WHERE id=?').get(activeId);
  assert.strictEqual(networkIntegration.isRadiusCustomer(billingOnlyCustomer), false, 'Billing-only tidak boleh dianggap pelanggan RADIUS');
  const radiusCustomerId = Number(db.prepare(`
    INSERT INTO customers (customer_code, name, phone, package_id, status, pppoe_username, connection_type)
    VALUES ('RAD-1', 'Radius Test', '628111111111', ?, 'active', 'radius-test', 'pppoe_radius')
  `).run(packageId).lastInsertRowid);
  const radiusCustomer = db.prepare('SELECT * FROM customers WHERE id=?').get(radiusCustomerId);
  assert.strictEqual(networkIntegration.isRadiusCustomer(radiusCustomer), true);
  networkIntegration.recordSyncEvent({ customerId: radiusCustomerId, provider: 'freeradius', action: 'test', status: 'skipped', message: 'not-configured' });
  assert.ok(db.prepare("SELECT id FROM network_sync_events WHERE customer_id=? AND provider='freeradius'").get(radiusCustomerId));

  console.log('OK billing regression checks');
} finally {
  try { db.close(); } catch (_) {}
  fs.rmSync(tempDir, { recursive: true, force: true });
}

process.exit(0);
