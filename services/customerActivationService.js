'use strict';
const db = require('../config/database');
const mikrotik = require('./mikrotikService');
const integrations = require('./networkIntegrationService');
const queue = require('./networkSyncQueueService');
async function verify(customerId, { retry = false, password = '', repairIsolationOnly = false } = {}) {
  let connection;
  try {
    const customer = db.prepare(`SELECT c.*,p.pppoe_profile AS package_profile,p.pppoe_profile AS package_pppoe_profile,p.name AS package_name FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(customerId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan.');
    let message, status = 'synced';
    if (customer.customer_type === 'survey' || customer.connection_type === 'billing_only') {
      status = 'not_applicable'; message = 'Tidak memerlukan aktivasi router.';
    } else if (integrations.isRadiusCustomer(customer)) {
      const result = await integrations.syncRadiusCustomer({...customer, pppoe_password:password}, retry ? 'manual_sync' : 'registration_verify');
      if (!result.ok) throw new Error(result.message || 'Sinkron RADIUS gagal.');
      message = 'Konfigurasi RADIUS tersinkron; status online mengikuti sesi pelanggan.';
    } else if (String(customer.connection_type || 'pppoe') === 'pppoe') {
      if (!customer.router_id || !customer.pppoe_username) throw new Error('Router dan akun PPPoE harus ditentukan.');
      const boostActive = customer.speed_boost_profile && Date.parse(customer.speed_boost_until) > Date.now();
      const expected = customer.status === 'suspended' ? (customer.isolir_profile || 'BEATISOLIR') : (boostActive ? customer.speed_boost_profile : (customer.normal_pppoe_profile || customer.package_profile));
      if (!expected) throw new Error('Profil paket belum ditentukan. Periksa pengaturan paket.');
      connection = await mikrotik.getConnection(customer.router_id);
      const secrets = await connection.client.menu('/ppp/secret').where('name', customer.pppoe_username).get();
      if (secrets.length !== 1) throw new Error('Akun PPPoE belum ditemukan secara pasti di router. Periksa akun sebelum aktivasi.');
      const disabled = value => value === true || value === 'true' || value === 'yes';
      if (disabled(secrets[0].disabled) && customer.status === 'active') throw new Error('Akun PPPoE masih dinonaktifkan di router; periksa penyebabnya sebelum mengaktifkan.');
      if (secrets[0].profile !== expected) {
        if (!retry || customer.status !== 'active') throw new Error(`Profil router belum sesuai paket (${expected}). Gunakan Sinkron jaringan setelah memeriksa paket.`);
        if (repairIsolationOnly && secrets[0].profile !== (customer.isolir_profile || 'BEATISOLIR') && !/isolir/i.test(secrets[0].profile || '')) throw new Error(`Profil khusus ${secrets[0].profile} berbeda dari ${expected}; periksa paket sebelum menggantinya.`);
        const profiles = await connection.client.menu('/ppp/profile').where('name', expected).get();
        if (profiles.length !== 1) throw new Error(`Profil ${expected} belum tersedia di router. Tidak menggunakan profil pengganti.`);
        await connection.api.close(); connection = null;
        await mikrotik.setPppoeProfile(customer.pppoe_username, expected, customer.router_id, { forceKick: true });
        connection = await mikrotik.getConnection(customer.router_id);
        const checked = await connection.client.menu('/ppp/secret').where('name', customer.pppoe_username).get();
        if (checked.length !== 1 || checked[0].profile !== expected || disabled(checked[0].disabled)) throw new Error('Hasil perubahan profil belum terverifikasi.');
      }
      const active = await connection.client.menu('/ppp/active').where('name', customer.pppoe_username).get();
      const comment = require('./customerService').formatPppoeComment(customer, secrets[0].comment);
      if (secrets[0].comment !== comment) {
        await connection.api.close(); connection = null;
        await mikrotik.updatePppoeSecret(secrets[0]['.id'] || secrets[0].id, { comment }, customer.router_id);
      }
      message = `Profil ${expected} sesuai; ${active.length ? 'sesi PPPoE sedang online' : 'sesi PPPoE belum online'}.`;
    } else if (queue.supportsAutomaticProvision(customer.connection_type)) {
      const result = await queue.provisionCustomer(customerId);
      if (!result.synced) throw new Error('Konfigurasi router belum tersinkron.');
      message = 'Konfigurasi router tersinkron; konektivitas perangkat diperiksa terpisah.';
    } else throw new Error('Jenis koneksi belum mendukung pemeriksaan otomatis.');
    db.prepare('UPDATE customers SET network_sync_status=?,network_sync_message=?,network_synced_at=CURRENT_TIMESTAMP WHERE id=?').run(status,message,customerId);
    if (retry && customer.connection_type === 'pppoe' && customer.router_id) require('./monitoringCollectorService').refreshRouterSnapshot(customer.router_id).catch(() => {});
    return { ok:true, message, status };
  } catch (error) {
    const message = String(error.message || error).slice(0,500);
    db.prepare("UPDATE customers SET network_sync_status='failed',network_sync_message=? WHERE id=?").run(message,customerId);
    return { ok:false, message, status:'failed' };
  } finally {
    if (connection?.api) { try { await connection.api.close(); } catch (_) {} }
  }
}
const recovering = new Set();
async function recoverService(customerId) {
  const id = Number(customerId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID pelanggan tidak valid.');
  if (recovering.has(id)) throw new Error('Pemulihan pelanggan ini sedang diproses.');
  // ponytail: one PM2 process per database; use a database lease if this becomes clustered.
  recovering.add(id);
  try {
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
    if (!customer || !['active','suspended'].includes(customer.status) || customer.customer_type === 'survey') throw new Error('Pemulihan otomatis hanya untuk pelanggan aktif atau isolir.');
    if (!db.prepare("SELECT 1 FROM invoices WHERE customer_id=? AND status='paid'").get(id)) throw new Error('Belum ada pembayaran lunas untuk pelanggan ini.');
    const invoices = db.prepare("SELECT * FROM invoices WHERE customer_id=? AND status='unpaid'").all(id);
    if (require('./customerServiceHealth').countDueInvoices(customer, invoices)) throw new Error('Masih ada tagihan jatuh tempo atau tanggal tagihan belum valid. Periksa tagihan terlebih dahulu.');
    if (db.prepare("SELECT 1 FROM service_workflows WHERE customer_id=? AND status='processing'").get(id)) throw new Error('Aktivasi pembayaran sedang diproses. Tunggu proses selesai.');
    if (customer.status === 'suspended') await require('./customerService').activateCustomer(id);
    // No payment posting, commission, or invoice mutation is performed by this retry.
    return await verify(id, {retry:true, repairIsolationOnly:true});
  } finally { recovering.delete(id); }
}
module.exports = { verify, recoverService };
