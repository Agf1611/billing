'use strict';
const crypto = require('node:crypto');
const db = require('../config/database');
const phoneKey = value => String(value || '').replace(/\D/g, '').replace(/^0/, '62');
const deviceKey = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function validateDates(data) {
  if (data.customer_type === 'survey') return;
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value;
  const installed = String(data.install_date || '').trim();
  const start = String(data.billing_started_at || installed).trim();
  if (!valid(installed) || !valid(start)) throw new Error('Tanggal pemasangan dan mulai tagihan wajib valid.');
  if (start < installed) throw new Error('Mulai tagihan tidak boleh sebelum tanggal pemasangan.');
  data.install_date = installed;
  data.billing_started_at = start;
}
function assertAvailable(data) {
  const key = String(data.registration_key || '');
  if (key && db.prepare('SELECT id FROM customers WHERE registration_key=?').get(key)) throw new Error('Pendaftaran ini sudah tersimpan. Periksa daftar pelanggan sebelum mengulang.');
  const rows = db.prepare('SELECT id, name, customer_code, phone, router_id, pppoe_username, device_serial_number, mac_address, static_ip, status FROM customers').all();
  const account = String(data.pppoe_username || '').trim();
  const sameRouter = row => Number(row.router_id || 0) === Number(data.router_id || 0);
  const serial = deviceKey(data.device_serial_number);
  const mac = deviceKey(data.mac_address);
  for (const row of rows) {
    const label = `${row.name} (${row.customer_code || row.id})`;
    if (account && (String(data.connection_type) === 'pppoe_radius' || sameRouter(row)) && String(row.pppoe_username || '').trim() === account) throw new Error(`Akun PPPoE sudah digunakan oleh ${label}. Edit pelanggan tersebut, jangan daftarkan ulang.`);
    if (row.status !== 'inactive' && ((serial.length >= 6 && serial === deviceKey(row.device_serial_number)) || (mac.length === 12 && mac === deviceKey(row.mac_address)))) throw new Error(`Perangkat sudah digunakan oleh ${label}. Periksa data perangkat terlebih dahulu.`);
    if (data.static_ip && sameRouter(row) && row.status !== 'inactive' && String(row.static_ip || '') === String(data.static_ip)) throw new Error(`IP sudah digunakan oleh ${label}.`);
    if (phoneKey(data.phone) && phoneKey(row.phone) === phoneKey(data.phone) && !['1','on','true'].includes(String(data.shared_phone_confirmed || ''))) {
      const error = new Error(`Nomor WhatsApp sudah dipakai oleh ${label}. Jika ini pelanggan atau lembaga berbeda dengan kontak yang sama, centang konfirmasi pada "Nomor WhatsApp dipakai bersama?", lalu simpan kembali.`);
      error.fieldErrors = { shared_phone_confirmed: error.message };
      throw error;
    }
  }
  const pending = db.prepare("SELECT id,payload_json FROM technician_customer_requests WHERE status='pending'").all();
  for (const row of pending) {
    if (Number(row.id) === Number(data._registrationRequestId)) continue;
    let other; try { other = JSON.parse(row.payload_json); } catch (_) { continue; }
    if ((key && key === other.registration_key) || (account && sameRouter(other) && account === String(other.pppoe_username || '').trim())) throw new Error('Pendaftaran akun ini masih menunggu persetujuan admin. Periksa pengajuan yang sudah ada.');
  }
}
function prepare(data) {
  if (data.isolate_day === undefined || String(data.isolate_day).trim() === '') {
    data.isolate_day = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', day: 'numeric' }).format(new Date()));
  }
  if (!/^\d{1,2}$/.test(String(data.isolate_day)) || Number(data.isolate_day) < 1 || Number(data.isolate_day) > 31) {
    throw new Error('Tanggal jatuh tempo harus antara 1 sampai 31.');
  }
  validateDates(data);
  if (data.registration_key && !/^[a-f0-9-]{36}$/i.test(String(data.registration_key))) throw new Error('Kunci pendaftaran tidak valid. Muat ulang formulir.');
  data.registration_key ||= crypto.randomUUID();
  require('./customerService').reserveRegistrationIdentity(data);
  assertAvailable(data);
  return data;
}
// Only registrations created by the interactive workflow use the new date policy.
function canInvoice(customer, month, year, now = new Date()) {
  if (!customer.registration_key) return true;
  if (customer.customer_type === 'survey') return false;
  const start = String(customer.billing_started_at || customer.install_date || '');
  const today = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  const periodEnd = `${year}-${String(month).padStart(2,'0')}-${new Date(Number(year), Number(month), 0).getDate()}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(start) && start <= today && start <= periodEnd && String(customer.install_date || '') <= today;
}
module.exports = { prepare, assertAvailable, validateDates, canInvoice };
