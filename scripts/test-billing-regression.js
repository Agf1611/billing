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

// Test payment accounting during deterministic service hours, independent of the CI clock.
const qrisHours = require('../services/qrisService');
const originalAssertQrisOpen = qrisHours.assertStaticQrisOpen;
assert.throws(() => originalAssertQrisOpen(new Date('2026-11-23T05:00:00+07:00')), /Closed/);
qrisHours.assertStaticQrisOpen = () => originalAssertQrisOpen(new Date('2026-11-23T12:00:00+07:00'));

const db = require('../config/database');
const billing = require('../services/billingService');
const paymentIntegrity = require('../services/paymentIntegrityService');
const paymentAttempts = require('../services/paymentAttemptService');
const paymentAmounts = require('../services/paymentAmountService');
const paymentService = require('../services/paymentService');
const customerService = require('../services/customerService');
const notificationQueue = require('../services/notificationQueueService');
const networkIntegration = require('../services/networkIntegrationService');
const brandingService = require('../services/brandingService');
const timeZoneService = require('../services/timeZoneService');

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
  assert.strictEqual(
    timeZoneService.calendarDayDiff(
      { year: 2026, month: 10, day: 5 },
      new Date('2026-10-04T20:00:00+07:00')
    ),
    1,
    'Jatuh tempo besok harus tampil 1 hari lagi meskipun belum mendekati 24 jam'
  );
  assert.strictEqual(
    timeZoneService.buildJakartaEndOfDay(2026, 10, 5).toISOString(),
    '2026-10-05T16:59:59.999Z',
    'Waktu jatuh tempo harus konsisten memakai zona Asia/Jakarta'
  );
  assert.strictEqual(
    paymentAmounts.notificationContainsCustomerName('Dana Rp120.000 diterima dari NINA MARLINA:SSPI', 'Nina Marlina'),
    true,
    'Nama pengirim notifikasi harus dikenali secara case-insensitive dan berbatas kata'
  );
  assert.strictEqual(
    paymentAmounts.notificationContainsCustomerName('KET.:BFST441201031182539NINA MARLINA:SSPIIDJA', 'Nina Marlina'),
    true,
    'Nama yang menempel setelah nomor rekening harus tetap dikenali'
  );
  assert.strictEqual(
    paymentAmounts.notificationContainsCustomerName('KET.:BFST441201031182539PIPIH PUJI L:SSPIIDJA', 'Pipih Puji Lestari'),
    true,
    'Nama panjang yang dipotong bank menjadi inisial harus dikenali secara konservatif'
  );
  assert.strictEqual(
    paymentAmounts.notificationContainsCustomerName('Dana diterima dari SAEPUL ANWAR', 'ASEP SAEPULOH'),
    false,
    'Nama pelanggan yang hanya mirip tidak boleh dianggap cocok'
  );

  const reconciledPackageId = addPackage('Paket Rekonsiliasi', 120000);
  const reconciledCustomerId = addCustomer({ name: 'NINA MARLINA', packageId: reconciledPackageId });
  const reconciledInvoiceId = Number(db.prepare(`
    INSERT INTO invoices (customer_id, period_month, period_year, amount, status, paid_at)
    VALUES (?, 10, 2030, 120000, 'paid', datetime('now', '-5 minutes'))
  `).run(reconciledCustomerId).lastInsertRowid);
  const reconciled = paymentAmounts.findRecentlyPaidInvoiceByNotification(
    [120000],
    'BRImo Dana Rp120.000 masuk KET.:NINA MARLINA:SSPIIDJA'
  );
  assert.strictEqual(reconciled.invoice?.id, reconciledInvoiceId, 'Invoice yang baru lunas harus dapat ditautkan dari nama dan nominal unik');
  assert.strictEqual(
    paymentAmounts.findRecentlyPaidInvoiceByNotification([100000], 'DANA diterima dari NINA MARLINA').invoice,
    null,
    'Nama yang cocok tidak boleh menautkan invoice dengan nominal berbeda'
  );
  db.prepare("UPDATE customers SET status='inactive' WHERE id=?").run(reconciledCustomerId);

  const migratedBranding = brandingService.resolveBranding({
    company_header: 'Legacy ISP',
    company_legal_name: 'PT Legacy ISP',
    company_logo_url: '/img/legacy-isp.png',
    partner_brand_enabled: true,
    partner_brand_name: 'SICKAS WiFi',
    partner_legal_name: 'BUMDes SICKAS',
    partner_logo_url: '/img/sickas-logo.png'
  });
  assert.strictEqual(migratedBranding.operator.brandName, 'SICKAS', 'Migrasi branding wajib mempromosikan SICKAS sebagai operator');
  assert.strictEqual(migratedBranding.provider.legalName, 'PT Legacy ISP', 'Identitas ISP lama wajib dipindahkan menjadi penyelenggara');
  const migratedProductionShape = brandingService.resolveBranding({
    company_header: 'PT Media Solusi Sukses',
    company_legal_name: 'BUMDes Simpang Cipta Karta Sejahtera Simpang',
    company_logo_url: '/img/legacy-isp.png',
    partner_brand_enabled: true,
    partner_brand_name: 'SICKAS WiFi',
    partner_legal_name: 'BUMDes Simpang Cipta Karta Sejahtera',
    partner_logo_url: '/img/sickas-logo.png'
  });
  assert.strictEqual(
    migratedProductionShape.provider.legalName,
    'PT Media Solusi Sukses',
    'Nama legal operator lama tidak boleh menggantikan nama legal ISP'
  );
  const providerB = brandingService.resolveBranding({
    branding_model_version: 2,
    company_header: 'SICKAS',
    company_logo_url: '/img/sickas-logo.png',
    isp_brand_enabled: true,
    isp_brand_name: 'ISP Baru',
    isp_legal_name: 'PT ISP Baru'
  });
  assert.strictEqual(providerB.provider.displayName, 'PT ISP Baru');
  const disabledProvider = brandingService.resolveBranding({
    branding_model_version: 2,
    company_header: 'SICKAS',
    isp_brand_enabled: false,
    isp_legal_name: 'PT ISP Lama'
  });
  assert.strictEqual(disabledProvider.provider.enabled, false, 'ISP nonaktif tidak boleh menjadi identitas dokumen baru');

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
  const juneBranding = JSON.parse(db.prepare('SELECT branding_snapshot_json FROM invoices WHERE id=?').get(juneInvoice.id).branding_snapshot_json);
  assert.strictEqual(juneBranding.operator.brandName, 'SICKAS', 'Invoice baru wajib menyimpan snapshot operator SICKAS');
  assert.ok(juneBranding.capturedAt, 'Snapshot invoice wajib memiliki waktu pengambilan');
  const incorrectLegacySnapshot = {
    ...juneBranding,
    operator: { ...juneBranding.operator, legalName: 'BUMDes Simpang Cipta Karta Sejahtera' },
    provider: {
      ...juneBranding.provider,
      enabled: true,
      brandName: 'PT Legacy ISP',
      legalName: 'BUMDes Simpang Cipta Karta Sejahtera Simpang',
      displayName: 'BUMDes Simpang Cipta Karta Sejahtera Simpang'
    }
  };
  db.prepare('UPDATE invoices SET branding_snapshot_json=? WHERE id=?')
    .run(JSON.stringify(incorrectLegacySnapshot), juneInvoice.id);
  const repairedSnapshots = brandingService.backfillBrandingSnapshots(db, {
    branding_model_version: 2,
    company_header: 'SICKAS',
    company_legal_name: 'BUMDes Simpang Cipta Karta Sejahtera',
    isp_brand_enabled: true,
    isp_brand_name: 'PT Legacy ISP',
    isp_legal_name: 'PT Legacy ISP'
  });
  const repairedJuneBranding = JSON.parse(db.prepare('SELECT branding_snapshot_json FROM invoices WHERE id=?').get(juneInvoice.id).branding_snapshot_json);
  assert.strictEqual(repairedSnapshots.repairedInvoices, 1, 'Snapshot hasil migrasi lama wajib diperbaiki satu kali');
  assert.strictEqual(repairedJuneBranding.provider.legalName, 'PT Legacy ISP');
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

  const techRecoveryId = addCustomer({ name: 'Pemulihan Teknisi', packageId, status: 'suspended', isolateDay: 8 });
  const techOldInvoice = addInvoice(techRecoveryId, 8, 2026, 'unpaid', 8);
  const techRecovery = billing.ensurePortalReactivationInvoice(
    techRecoveryId,
    new Date(2026, 8, 8, 12, 0, 0),
    { voidPrevious: false, actorName: 'Teknisi QA' }
  );
  const techCurrentInvoice = billing.getInvoiceById(techRecovery.invoiceId);
  assert.strictEqual(techCurrentInvoice.period_month, 9, 'Pelunasan teknisi untuk pelanggan isolir harus menargetkan bulan berjalan');
  assert.strictEqual(techCurrentInvoice.period_year, 2026);
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=?').get(techOldInvoice).status, 'unpaid', 'Invoice lama tidak boleh diubah sebelum pembayaran berhasil');
  billing.markAsPaid(techCurrentInvoice.id, 'Teknisi QA', 'Pemulihan prabayar');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=?').get(techCurrentInvoice.id).status, 'paid');
  assert.strictEqual(db.prepare('SELECT status FROM invoices WHERE id=?').get(techOldInvoice).status, 'void', 'Invoice lama harus ditandai terlewat setelah bulan berjalan lunas');

  const gatewayRecoveryId = addCustomer({ name: 'Pemulihan Gateway', packageId, status: 'suspended', isolateDay: 10 });
  const gatewayOldInvoice = addInvoice(gatewayRecoveryId, 8, 2026, 'unpaid', 10);
  const gatewayRecovery = billing.resolvePrepaidRecoveryPaymentTarget(
    gatewayRecoveryId,
    [gatewayOldInvoice],
    new Date(2026, 8, 15, 12, 0, 0),
    { actorName: 'Gateway QA' }
  );
  assert.strictEqual(gatewayRecovery.applies, true);
  assert.strictEqual(gatewayRecovery.redirected, true, 'Link pembayaran bulan lama wajib dialihkan untuk pelanggan isolir');
  assert.strictEqual(gatewayRecovery.invoices.length, 1);
  assert.notStrictEqual(Number(gatewayRecovery.invoices[0].id), Number(gatewayOldInvoice));
  assert.strictEqual(gatewayRecovery.invoices[0].period_month, 9, 'Gateway wajib menagihkan periode berjalan');
  assert.strictEqual(gatewayRecovery.invoices[0].period_year, 2026);
  assert.strictEqual(
    db.prepare('SELECT status FROM invoices WHERE id=?').get(gatewayOldInvoice).status,
    'unpaid',
    'Invoice lama tidak boleh berubah sebelum callback pembayaran berhasil'
  );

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
    title: 'Test', message: 'Antrean persisten', targetUrl: '/customer/dashboard',
    settings: { onesignal_enabled: true, onesignal_app_id: 'test-app', onesignal_rest_api_key: 'test-key' }
  }, { dedupeKey: 'test-push-1' });
  const duplicatePush = notificationQueue.enqueuePushExternalIds(['customer-1'], {
    title: 'Test', message: 'Antrean persisten', targetUrl: '/customer/dashboard',
    settings: { onesignal_enabled: true, onesignal_app_id: 'test-app', onesignal_rest_api_key: 'test-key' }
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
  assert.strictEqual(customerService.findCustomerByPublicBillingLookup('RAD-1')?.id, radiusCustomerId, 'ID pelanggan exact harus ditemukan');
  assert.strictEqual(customerService.findCustomerByPublicBillingLookup('628111111111')?.id, radiusCustomerId, 'Nomor HP exact harus ditemukan');
  assert.strictEqual(customerService.findCustomerByPublicBillingLookup('radius-test'), null, 'Username PPPoE tidak boleh dipakai untuk pencarian publik');
  assert.strictEqual(customerService.findCustomerByPublicBillingLookup('Radius Test'), null, 'Nama tidak boleh dipakai untuk pencarian publik');

  assert.strictEqual(paymentService.normalizeProviderStatus('PAID', 'tripay'), 'paid');
  assert.strictEqual(paymentService.normalizeProviderStatus('settlement', 'midtrans'), 'paid');
  assert.strictEqual(paymentService.normalizeProviderStatus('PENDING', 'xendit'), 'pending');
  assert.strictEqual(paymentService.normalizeProviderStatus('01', 'duitku'), 'pending');
  assert.strictEqual(paymentService.normalizeProviderStatus('unknown-provider-value', 'tripay'), 'unknown');

  const manualCustomerA = addCustomer({ name: 'Transfer Manual A', packageId });
  const manualCustomerB = addCustomer({ name: 'Transfer Manual B', packageId });
  const manualInvoiceA = addInvoice(manualCustomerA, 7, 2026);
  const manualInvoiceA2 = addInvoice(manualCustomerA, 8, 2026);
  const manualInvoiceB = addInvoice(manualCustomerB, 7, 2026);
  const manualInvoiceB2 = addInvoice(manualCustomerB, 8, 2026);
  const manualAttemptA = paymentAttempts.reserveManualAttempt({ customerId: manualCustomerA, invoiceIds: [manualInvoiceA, manualInvoiceA2] });
  const repeatedAttemptA = paymentAttempts.reserveManualAttempt({ customerId: manualCustomerA, invoiceIds: [manualInvoiceA2, manualInvoiceA] });
  const manualAttemptB = paymentAttempts.reserveManualAttempt({ customerId: manualCustomerB, invoiceIds: [manualInvoiceB, manualInvoiceB2] });
  assert.deepStrictEqual(manualAttemptA.invoiceIds, [manualInvoiceA, manualInvoiceA2], 'Transfer manual gabungan harus menyimpan seluruh invoice');
  assert.strictEqual(JSON.parse(manualAttemptA.branding_snapshot_json).operator.brandName, 'SICKAS', 'Transaksi manual wajib menyimpan snapshot branding');
  assert.strictEqual(repeatedAttemptA.id, manualAttemptA.id, 'Reservasi aktif yang sama tidak boleh membuat transaksi ganda');
  assert.notStrictEqual(manualAttemptB.exactAmount, manualAttemptA.exactAmount, 'Nominal unik aktif tidak boleh bertabrakan');
  assert.strictEqual(paymentAttempts.findOpenManualAttemptByExactAmount(manualAttemptA.exactAmount).id, manualAttemptA.id);
  const verificationA = paymentAttempts.requestVerification(manualAttemptA.id, manualCustomerA, 'Mohon cek mutasi');
  const repeatedVerificationA = paymentAttempts.requestVerification(manualAttemptA.id, manualCustomerA, 'Permintaan kedua');
  assert.strictEqual(repeatedVerificationA.id, verificationA.id, 'Hanya satu permintaan verifikasi pending yang diperbolehkan');
  assert.strictEqual(paymentAttempts.getAttemptById(manualAttemptA.id).status, 'verifying');
  assert.strictEqual(paymentAttempts.listPendingVerifications(10).length, 1);

  const staticQrisCustomer = addCustomer({ name: 'QRIS Dinamis Gabungan', packageId });
  const staticQrisInvoiceA = addInvoice(staticQrisCustomer, 9, 2026);
  const staticQrisInvoiceB = addInvoice(staticQrisCustomer, 10, 2026);
  const staticQrisAttempt = paymentAttempts.reserveStaticQrisAttempt({
    customerId: staticQrisCustomer,
    invoiceIds: [staticQrisInvoiceB, staticQrisInvoiceA]
  });
  const repeatedStaticQrisAttempt = paymentAttempts.reserveStaticQrisAttempt({
    customerId: staticQrisCustomer,
    invoiceIds: [staticQrisInvoiceA, staticQrisInvoiceB]
  });
  assert.deepStrictEqual(
    staticQrisAttempt.invoiceIds,
    [staticQrisInvoiceA, staticQrisInvoiceB],
    'QRIS dinamis gabungan harus menyimpan semua invoice secara konsisten'
  );
  assert.strictEqual(staticQrisAttempt.gateway, 'static');
  assert.strictEqual(staticQrisAttempt.method, 'STATICQRIS');
  assert.strictEqual(JSON.parse(staticQrisAttempt.branding_snapshot_json).operator.brandName, 'SICKAS', 'Transaksi QRIS wajib menyimpan snapshot branding');
  assert.strictEqual(repeatedStaticQrisAttempt.id, staticQrisAttempt.id, 'QRIS gabungan aktif tidak boleh membuat transaksi ganda');
  assert.notStrictEqual(staticQrisAttempt.exactAmount, manualAttemptA.exactAmount, 'Nominal QRIS dan transfer aktif tidak boleh bertabrakan');
  assert.strictEqual(
    paymentAttempts.findOpenExactAmountAttempt(staticQrisAttempt.exactAmount).id,
    staticQrisAttempt.id,
    'Webhook harus dapat menemukan transaksi QRIS gabungan dari nominal dinamis'
  );
  db.prepare("UPDATE payment_attempts SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(staticQrisAttempt.id);
  const renewedStaticQrisAttempt = paymentAttempts.reserveStaticQrisAttempt({
    customerId: staticQrisCustomer,
    invoiceIds: [staticQrisInvoiceA, staticQrisInvoiceB],
    expiresInMinutes: 30
  });
  assert.notStrictEqual(renewedStaticQrisAttempt.id, staticQrisAttempt.id, 'QRIS kedaluwarsa harus diganti transaksi baru');
  assert.notStrictEqual(renewedStaticQrisAttempt.uniqueCode, staticQrisAttempt.uniqueCode, 'QRIS baru harus memakai kode unik baru');
  assert.strictEqual(paymentAttempts.getAttemptById(staticQrisAttempt.id).status, 'expired', 'Kode lama harus ditandai kedaluwarsa');
  assert.strictEqual(
    paymentAttempts.findOpenExactAmountAttempt(staticQrisAttempt.exactAmount),
    null,
    'Nominal QRIS lama tidak boleh lagi menerima notifikasi pembayaran'
  );
  const staticQrisInvoiceC = addInvoice(staticQrisCustomer, 11, 2026);
  const replacementForDifferentSelection = paymentAttempts.reserveStaticQrisAttempt({
    customerId: staticQrisCustomer,
    invoiceIds: [staticQrisInvoiceC],
    expiresInMinutes: 30
  });
  assert.strictEqual(
    paymentAttempts.getAttemptById(renewedStaticQrisAttempt.id).status,
    'expired',
    'Membuat QRIS lain harus menutup QRIS aktif sebelumnya milik pelanggan yang sama'
  );
  assert.strictEqual(replacementForDifferentSelection.status, 'pending');

  const canonicalCustomer = addCustomer({ name: 'Kode Invoice Kanonis', packageId });
  const canonicalInvoiceId = addInvoice(canonicalCustomer, 12, 2027);
  const canonicalInvoice = billing.assignUniqueQrisForInvoice(canonicalInvoiceId);
  const canonicalManual = paymentAttempts.reserveManualAttempt({
    customerId: canonicalCustomer,
    invoiceIds: [canonicalInvoiceId]
  });
  assert.strictEqual(
    canonicalManual.exactAmount,
    Number(canonicalInvoice.qris_amount_unique),
    'Transfer satu invoice wajib memakai kode unik bawaan invoice'
  );
  const canonicalStatic = paymentAttempts.reserveStaticQrisAttempt({
    customerId: canonicalCustomer,
    invoiceIds: [canonicalInvoiceId]
  });
  assert.strictEqual(canonicalStatic.exactAmount, canonicalManual.exactAmount, 'Ganti metode tetap memakai kode invoice yang sama');
  assert.strictEqual(paymentAttempts.getAttemptById(canonicalManual.id).status, 'expired', 'Metode lama wajib ditutup saat pelanggan ganti metode');
  assert.strictEqual(paymentAttempts.findOpenExactAmountAttempt(canonicalStatic.exactAmount).id, canonicalStatic.id);

  const secondCanonicalCustomer = addCustomer({ name: 'Kode Invoice Berbeda', packageId });
  const secondCanonicalInvoiceId = addInvoice(secondCanonicalCustomer, 12, 2027);
  const secondCanonicalInvoice = billing.assignUniqueQrisForInvoice(secondCanonicalInvoiceId);
  assert.notStrictEqual(
    Number(secondCanonicalInvoice.qris_amount_unique),
    Number(canonicalInvoice.qris_amount_unique),
    'Dua pelanggan aktif tidak boleh menerima nominal pembayaran identik'
  );

  const quarantineCustomer = addCustomer({ name: 'Karantina Nominal', packageId });
  const quarantineInvoiceId = addInvoice(quarantineCustomer, 11, 2028);
  const quarantineInvoice = billing.assignUniqueQrisForInvoice(quarantineInvoiceId);
  billing.markAsPaid(quarantineInvoiceId, 'Webhook Test', 'Uji karantina kode unik');
  const afterPaidCustomer = addCustomer({ name: 'Setelah Pembayaran', packageId });
  const afterPaidInvoiceId = addInvoice(afterPaidCustomer, 11, 2028);
  const afterPaidInvoice = billing.assignUniqueQrisForInvoice(afterPaidInvoiceId);
  assert.notStrictEqual(
    Number(afterPaidInvoice.qris_amount_unique),
    Number(quarantineInvoice.qris_amount_unique),
    'Nominal yang baru lunas tidak boleh langsung dipakai pelanggan lain'
  );
  const legacyReusedAmount = paymentAttempts.createAttempt({
    customerId: afterPaidCustomer,
    invoiceIds: [afterPaidInvoiceId],
    gateway: 'manual',
    method: 'MANUAL_TRANSFER',
    amount: 150000,
    exactAmount: Number(quarantineInvoice.qris_amount_unique),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  });
  assert.ok(
    paymentAmounts.getConflictingAmountClaims(
      legacyReusedAmount.exactAmount,
      paymentAmounts.invoiceOwnerKey(afterPaidCustomer, [afterPaidInvoiceId])
    ).some((claim) => claim.ownerKey === paymentAmounts.invoiceOwnerKey(quarantineCustomer, [quarantineInvoiceId])),
    'Notifikasi bank harus ditahan jika nominal milik pelanggan lain masih dalam masa karantina'
  );

  const gatewayOwnerA = addCustomer({ name: 'Order Gateway A', packageId });
  const gatewayOwnerB = addCustomer({ name: 'Order Gateway B', packageId });
  const gatewayInvoiceA = addInvoice(gatewayOwnerA, 1, 2030);
  const gatewayInvoiceB = addInvoice(gatewayOwnerB, 1, 2030);
  const gatewayAttemptA = paymentAttempts.createAttempt({
    customerId: gatewayOwnerA, invoiceIds: [gatewayInvoiceA], gateway: 'tripay',
    method: 'QRIS', amount: 150000, orderId: 'ORDER-ISOLATION-1', reference: 'REFERENCE-ISOLATION-1'
  });
  assert.throws(() => paymentAttempts.createAttempt({
    customerId: gatewayOwnerB, invoiceIds: [gatewayInvoiceB], gateway: 'tripay',
    method: 'QRIS', amount: 150000, orderId: 'ORDER-ISOLATION-1', reference: 'REFERENCE-ISOLATION-2'
  }), /nomor order.*pelanggan lain/i, 'Order milik akun lain tidak boleh menimpa identitas transaksi');
  assert.strictEqual(paymentAttempts.getAttemptById(gatewayAttemptA.id).customer_id, gatewayOwnerA);
  assert.strictEqual(paymentAttempts.getAttemptByGatewayReference({ gateway: 'tripay', orderId: 'ORDER-TIDAK-ADA', reference: 'REFERENCE-ISOLATION-1' }), null,
    'Order yang salah tidak boleh jatuh ke reference milik pelanggan lain');
  const gatewayAttemptB = paymentAttempts.createAttempt({
    customerId: gatewayOwnerB, invoiceIds: [gatewayInvoiceB], gateway: 'tripay',
    method: 'QRIS', amount: 150000, orderId: 'ORDER-ISOLATION-2', reference: 'REFERENCE-ISOLATION-1'
  });
  assert.notStrictEqual(gatewayAttemptB.id, gatewayAttemptA.id, 'Order baru tidak boleh mengambil transaksi dari reference yang sama');
  assert.strictEqual(paymentAttempts.getAttemptByGatewayReference({ gateway: 'tripay', reference: 'REFERENCE-ISOLATION-1' }), null,
    'Reference yang dipakai dua akun tidak boleh memilih satu transaksi secara acak');
  assert.strictEqual(paymentAttempts.getAttemptByGatewayReference({ gateway: 'tripay', orderId: 'ORDER-ISOLATION-1', reference: 'REFERENCE-SALAH' }), null,
    'Order dengan reference berbeda harus ditahan');
  assert.strictEqual(paymentIntegrity.hasGatewayAttemptClaim({
    gateway: 'tripay', orderId: 'ORDER-ISOLATION-1', reference: 'REFERENCE-SALAH'
  }), true, 'Callback konflik tidak boleh turun ke pencarian invoice legacy');
  assert.strictEqual(paymentIntegrity.hasGatewayAttemptClaim({
    gateway: 'tripay', orderId: 'ORDER-TIDAK-ADA', reference: 'REFERENCE-ISOLATION-1'
  }), true, 'Reference yang dimiliki attempt lain harus menahan fallback legacy');
  assert.strictEqual(paymentIntegrity.hasGatewayAttemptClaim({
    gateway: 'tripay', orderId: 'ORDER-TIDAK-ADA', reference: 'REFERENCE-TIDAK-ADA'
  }), false, 'Order legacy tanpa klaim attempt tetap dapat diperiksa');
  paymentAttempts.createAttempt({
    customerId: gatewayOwnerB, invoiceIds: [gatewayInvoiceB], gateway: 'tripay',
    method: 'QRIS', amount: 150000, orderId: 'ORDER-WITHOUT-REFERENCE'
  });
  assert.strictEqual(paymentIntegrity.hasGatewayAttemptClaim({ gateway: 'tripay', orderId: 'LEGACY-ORDER' }), false,
    'Reference kosong tidak boleh dianggap sebagai klaim order legacy lain');
  paymentAttempts.updateAttemptStatus(gatewayAttemptA.id, 'paid', { message: 'Lunas' });
  assert.strictEqual(paymentAttempts.createAttempt({
    customerId: gatewayOwnerA, invoiceIds: [gatewayInvoiceA], gateway: 'tripay',
    method: 'QRIS', amount: 150000, orderId: 'ORDER-ISOLATION-1', reference: 'REFERENCE-ISOLATION-1', status: 'pending'
  }).status, 'paid', 'Pencatatan order ulang tidak boleh menurunkan status lunas');

  const gatewayInvoiceA2 = addInvoice(gatewayOwnerA, 2, 2030);
  db.prepare("UPDATE invoices SET payment_gateway='tripay', payment_order_id='LEGACY-SHARED', payment_reference=? WHERE id=?")
    .run('LEGACY-REF-A', gatewayInvoiceA);
  db.prepare("UPDATE invoices SET payment_gateway='tripay', payment_order_id='LEGACY-SHARED', payment_reference=? WHERE id=?")
    .run('LEGACY-REF-B', gatewayInvoiceB);
  assert.strictEqual(paymentIntegrity.findLegacyGatewayInvoices({ gateway: 'tripay', orderId: 'LEGACY-SHARED' }).ambiguous, true,
    'Callback lama dengan order yang dimiliki dua akun harus ditahan');
  assert.deepStrictEqual(paymentIntegrity.findLegacyGatewayInvoices({
    gateway: 'tripay', orderId: 'ORDER-TIDAK-ADA', reference: 'LEGACY-REF-A'
  }).invoices, [], 'Order salah tidak boleh jatuh ke reference pelanggan lain');
  db.prepare("UPDATE invoices SET payment_gateway='tripay', payment_order_id='LEGACY-BULK', payment_reference='LEGACY-BULK-REF' WHERE id IN (?, ?)")
    .run(gatewayInvoiceA, gatewayInvoiceA2);
  const legacyBulk = paymentIntegrity.findLegacyGatewayInvoices({
    gateway: 'tripay', orderId: 'LEGACY-BULK', reference: 'LEGACY-BULK-REF'
  });
  assert.strictEqual(legacyBulk.ambiguous, false);
  assert.strictEqual(paymentIntegrity.validateLegacyBulkInvoices(legacyBulk.invoices, {
    customerId: gatewayOwnerA, invoiceIds: [gatewayInvoiceA, gatewayInvoiceA2], totalAmount: 300000
  }), true, 'Bayar Semua yang tersimpan untuk satu pelanggan harus tetap dapat diproses');
  assert.strictEqual(paymentIntegrity.validateLegacyBulkInvoices(legacyBulk.invoices, {
    customerId: gatewayOwnerA, invoiceIds: [gatewayInvoiceA, gatewayInvoiceB], totalAmount: 300000
  }), false, 'Metadata campuran pelanggan tidak boleh melunasi Bayar Semua');
  assert.strictEqual(paymentIntegrity.validateLegacyBulkInvoices(legacyBulk.invoices, {
    customerId: gatewayOwnerA, invoiceIds: [gatewayInvoiceA, gatewayInvoiceA2], totalAmount: 150000
  }), false, 'Nominal Bayar Semua yang tidak cocok harus ditahan');

  const collisionCustomer = addCustomer({ name: 'Konflik Webhook', packageId });
  const collisionInvoiceId = addInvoice(collisionCustomer, 10, 2029);
  const collisionAttemptA = paymentAttempts.createAttempt({
    customerId: collisionCustomer,
    invoiceIds: [collisionInvoiceId],
    gateway: 'manual',
    method: 'MANUAL_TRANSFER',
    amount: 150000,
    exactAmount: 150777,
    uniqueCode: 777,
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  });
  const otherCollisionCustomer = addCustomer({ name: 'Konflik Webhook Lain', packageId });
  const otherCollisionInvoiceId = addInvoice(otherCollisionCustomer, 10, 2029);
  paymentAttempts.createAttempt({
    customerId: otherCollisionCustomer,
    invoiceIds: [otherCollisionInvoiceId],
    gateway: 'static',
    method: 'STATICQRIS',
    amount: 150000,
    exactAmount: collisionAttemptA.exactAmount,
    uniqueCode: collisionAttemptA.uniqueCode,
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  });
  assert.strictEqual(
    paymentAttempts.findOpenExactAmountAttempt(collisionAttemptA.exactAmount),
    null,
    'Webhook wajib menolak nominal yang dimiliki lebih dari satu pelanggan'
  );
  assert.strictEqual(
    paymentAmounts.groupActiveClaimsByOwner([collisionAttemptA.exactAmount]).length,
    2,
    'Konflik lintas sumber wajib terlihat sebagai dua pemilik berbeda'
  );

  const repeatedWebhook = { matched_invoice_id: collisionInvoiceId, matched_agent_topup_id: null };
  assert.strictEqual(
    paymentAmounts.shouldTreatNotificationAsDuplicate(repeatedWebhook, { attempt: collisionAttemptA }),
    true,
    'Callback identik untuk invoice yang sama harus tetap dianggap duplikat'
  );
  assert.strictEqual(
    paymentAmounts.shouldTreatNotificationAsDuplicate(repeatedWebhook, {
      attempt: { invoice_ids: JSON.stringify([otherCollisionInvoiceId]) }
    }),
    false,
    'Nominal dan teks identik milik invoice aktif lain harus diproses sebagai pembayaran baru'
  );
  assert.strictEqual(
    paymentAmounts.shouldTreatNotificationAsDuplicate(repeatedWebhook, {}),
    true,
    'Callback identik tanpa pemilik aktif baru harus tetap dianggap duplikat'
  );

  console.log('OK billing regression checks');
} finally {
  qrisHours.assertStaticQrisOpen = originalAssertQrisOpen;
  try { db.close(); } catch (_) {}
  fs.rmSync(tempDir, { recursive: true, force: true });
}

process.exit(0);
