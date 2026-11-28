'use strict';
const db = require('../config/database');
const collector = require('./monitoringCollectorService');

function fresh(section, maxAge, now) {
  const time = Date.parse(section?.updatedAt || section?.lastSuccessAt || '');
  return section?.ok === true && Number.isFinite(time) && now >= time && now - time <= maxAge;
}

function describe(customer, routers, now = Date.now()) {
  const type = String(customer.connection_type || 'pppoe');
  const home = routers.find(r => Number(r.id) === Number(customer.router_id));
  const username = String(customer.pppoe_username || '').trim();
  const isPppoe = type === 'pppoe';
  const inventories = routers.filter(r => fresh(r.snapshot?.sections?.pppoeSecretsRaw, 11 * 60000, now));
  const locations = isPppoe && username ? inventories.filter(r => r.snapshot.raw.pppoeSecretsRaw.some(s => s.name === username)) : [];
  const homeFresh = home && inventories.includes(home);
  const secret = homeFresh ? home.snapshot.raw.pppoeSecretsRaw.find(s => s.name === username) : null;
  const live = isPppoe && fresh(home?.snapshot?.sections?.pppoeActiveRaw, 3 * 60000, now);
  const session = live ? home.snapshot.raw.pppoeActiveRaw.find(s => s.name === username) : null;
  const disabled = secret && ['true', 'yes', '1'].includes(String(secret.disabled));
  const isolated = Boolean(secret && (secret.profile === (customer.isolir_profile || 'BEATISOLIR') || /isolir/i.test(secret.profile || '')));
  const overdue = Number(customer.overdue_count || 0);
  const unpaid = Number(customer.unpaid_total || 0);
  const paid = Number(customer.paid_count || 0);
  const issues = [];
  if (isPppoe && customer.status !== 'inactive' && customer.customer_type !== 'survey' && (!home || (homeFresh && !secret))) issues.push('router_mismatch');
  if (customer.status === 'active' && (isolated || disabled)) issues.push('active_isolated');
  if (isPppoe && customer.status === 'suspended' && secret && !isolated && !disabled) issues.push('suspended_active');
  if (paid && !overdue && customer.status === 'suspended' && (customer.billing_type!=='package' || Date.parse(String(customer.package_valid_until||'').replace(' ','T')+'Z')>now)) issues.push('paid_isolated');
  if (customer.network_sync_status === 'failed') issues.push('sync_failed');
  const reasons = {
    router_mismatch: locations.length ? `Akun ditemukan di ${locations.map(r => r.name).join(', ')}; periksa router pengelola.` : 'Akun belum ditemukan di router pengelola. Periksa pemetaan.',
    active_isolated: disabled ? 'Layanan aktif, tetapi akun router dinonaktifkan.' : 'Layanan aktif, tetapi profil router masih isolir.',
    suspended_active: 'Billing mencatat isolir, tetapi profil router masih nonisolir. Periksa keputusan layanan sebelum mengubah akses.',
    paid_isolated: 'Pembayaran tercatat; layanan masih isolir tanpa tagihan jatuh tempo.',
    sync_failed: customer.network_sync_message || 'Sinkronisasi jaringan belum berhasil.'
  };
  return {
    billing: customer.billing_type==='package' ? (Date.parse(String(customer.package_valid_until||'').replace(' ','T')+'Z')>now ? 'Paket aktif' : 'Paket habis · isi kembali') : unpaid ? `${unpaid} tagihan belum lunas` : paid ? 'Lunas' : 'Belum ada tagihan',
    service: ({active:'Aktif', suspended:'Isolir', inactive:'Nonaktif'})[customer.status] || customer.status || 'Belum diketahui',
    connection: !isPppoe ? 'Periksa detail koneksi' : !live ? 'Belum terverifikasi' : session ? 'Online' : 'Offline',
    connectionTone: live ? (session ? 'success' : 'muted') : 'warning',
    router: home?.name || 'Belum dipilih',
    routerId: home?.id || null,
    observedAt: live ? home.snapshot.sections.pppoeActiveRaw.updatedAt || home.snapshot.sections.pppoeActiveRaw.lastSuccessAt : null,
    profile: secret?.profile || '',
    access: !isPppoe ? 'Dikelola sesuai jenis koneksi' : !homeFresh ? 'Belum terverifikasi' : !secret ? 'Akun tidak ditemukan' : disabled ? 'Akun dinonaktifkan' : isolated ? 'Profil isolir' : 'Profil nonisolir',
    issues, message: issues.map(i => reasons[i]).join(' '),
    canRecover: ['active','suspended'].includes(customer.status) && paid > 0 && overdue === 0 && customer.customer_type !== 'survey',
    paidCount: paid, overdueCount: overdue, unpaidCount: unpaid
  };
}

function countDueInvoices(customer, invoices, now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now));
  const part = key => parts.find(p => p.type === key).value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  if(customer.billing_type==='package')return 0;
  return invoices.filter(invoice => {
    const due = require('./billingService').getInvoiceDueDate(invoice, customer.isolate_day);
    if (!due || !Number.isFinite(due.getTime())) return true;
    // Due dates are calendar dates; converting end-of-day UTC to WIB would add a day.
    const date = `${due.getFullYear()}-${String(due.getMonth()+1).padStart(2,'0')}-${String(due.getDate()).padStart(2,'0')}`;
    return date <= today;
  }).length;
}

function snapshot() {
  // ponytail: reuse the collector cache in this process; do not ping routers per row/page.
  const routers = db.prepare('SELECT id,name FROM routers WHERE is_active=1').all().map(r => ({...r, snapshot:collector.getSnapshotWithComputedMeta(r.id)}));
  const customers = db.prepare(`SELECT c.*, p.pppoe_profile AS package_profile,
    (SELECT MAX(package_expires_at) FROM invoices i WHERE i.customer_id=c.id AND i.status='paid') AS package_valid_until,
    (SELECT COUNT(*) FROM invoices i WHERE i.customer_id=c.id AND i.status='paid') AS paid_count,
    (SELECT COUNT(*) FROM invoices i WHERE i.customer_id=c.id AND i.status='unpaid') AS unpaid_total
    FROM customers c LEFT JOIN packages p ON p.id=c.package_id`).all();
  const unpaidByCustomer = new Map();
  for (const i of db.prepare("SELECT customer_id,due_date,due_day_snapshot,period_month,period_year FROM invoices WHERE status='unpaid'").all()) {
    if (!unpaidByCustomer.has(i.customer_id)) unpaidByCustomer.set(i.customer_id, []);
    unpaidByCustomer.get(i.customer_id).push(i);
  }
  const byId = new Map(customers.map(c => [c.id, describe({...c, overdue_count:countDueInvoices(c, unpaidByCustomer.get(c.id) || [])}, routers)]));
  return {byId, customers, routers};
}

function getCustomer(id) { return snapshot().byId.get(Number(id)) || null; }
function getOverview() {
  const {byId, customers} = snapshot();
  const counts = {paid_isolated:0, active_isolated:0, suspended_active:0, sync_failed:0, router_mismatch:0};
  const items = [];
  for (const c of customers) {
    const health = byId.get(c.id);
    for (const issue of health.issues) counts[issue]++;
    if (health.issues.length) items.push({id:c.id, name:c.name, code:c.customer_code, ...health});
  }
  items.sort((a,b) => Number(b.issues.includes('active_isolated')) - Number(a.issues.includes('active_isolated')) || b.issues.length - a.issues.length || a.id - b.id);
  return {counts, total:items.length, items:items.slice(0,6)};
}

module.exports = {describe, countDueInvoices, snapshot, getCustomer, getOverview};
