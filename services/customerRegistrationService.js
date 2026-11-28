'use strict';

// Only interactive registrations use this guard; imports and existing customers
// retain their existing workflow until their location is verified in the field.
function validateLocation(data) {
  const rawLat = String(data.lat ?? '').trim();
  const rawLng = String(data.lng ?? '').trim();
  const lat = Number(rawLat), lng = Number(rawLng);
  if (!rawLat || !rawLng || !Number.isFinite(lat) || !Number.isFinite(lng)
      || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new Error('Titik lokasi rumah wajib diisi dengan koordinat yang valid.');
  }
  const landmark = String(data.location_landmark || '').trim();
  if (!landmark || landmark.length > 240) throw new Error('Isi patokan rumah (maksimal 240 karakter).');
  if (!['1', 'on', 'true'].includes(String(data.location_confirmed || ''))) {
    throw new Error('Konfirmasikan bahwa pin lokasi sudah tepat di rumah pelanggan.');
  }
  const source = String(data.location_source || 'manual');
  if (!['gps', 'manual'].includes(source)) throw new Error('Sumber lokasi tidak valid.');
  const accuracy = data.location_accuracy_m === '' || data.location_accuracy_m == null
    ? null : Number(data.location_accuracy_m);
  if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000)) {
    throw new Error('Akurasi GPS tidak valid.');
  }
  if (source === 'gps' && (accuracy === null || accuracy > 50)) {
    throw new Error('GPS belum cukup akurat. Ambil ulang di depan rumah atau koreksi pin di peta.');
  }
  return { lat: lat.toFixed(6), lng: lng.toFixed(6), location_landmark: landmark,
    location_source: source, location_accuracy_m: source === 'gps' ? accuracy : null,
    location_confirmed: '1' };
}

function assignInstaller(data, technicianId) {
  const id = Number(technicianId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Pilih petugas pemasang dari daftar teknisi.');
  const technician = require('../config/database').prepare('SELECT id, name FROM technicians WHERE id=?').get(id);
  if (!technician || !String(technician.name || '').trim()) throw new Error('Petugas pemasang tidak ditemukan. Pilih teknisi yang terdaftar.');
  data.installer_technician_id = technician.id;
  data.installer_name = technician.name;
  return data;
}

function validateRegistration(data) {
  const identity = require('./publicRegistrationValidation');
  Object.assign(data, identity.validateContact(data));
  // Approval revalidates the technician payload, including institution details.
  const {institution,npwp,registration_type} = identity.validateInstitution(data);
  data.registration_type = registration_type;
  if (institution) data.npwp = npwp;
  data.notes = identity.withInstitutionNotes(data.notes, institution);
  data.nik = String(data.nik || '').trim();
  if (!/^[0-9]{16}$/.test(data.nik)) throw new Error(institution ? 'NIK penanggung jawab wajib diisi 16 angka sesuai KTP.' : 'NIK wajib diisi 16 angka sesuai KTP pelanggan.');
  if (String(data.customer_type || 'new') !== 'survey'
      && (!Number.isSafeInteger(Number(data.package_id)) || Number(data.package_id) <= 0)) {
    throw new Error('Pilih paket layanan pelanggan.');
  }
  if (data.package_id && !require('../config/database').prepare('SELECT id FROM packages WHERE id=? AND is_active=1').get(Number(data.package_id))) throw new Error('Paket tidak tersedia atau sudah dinonaktifkan. Pilih paket aktif.');
  const newPppAccount = data.customer_type !== 'survey' && (data.connection_type === 'pppoe_radius'
    || (String(data.connection_type || 'pppoe') === 'pppoe' && ['1', 'on', 'true'].includes(String(data.create_pppoe_secret || '').toLowerCase())));
  if (newPppAccount) {
    data.pppoe_password = String(data.pppoe_password || '').trim() || '4321';
    if (data.pppoe_password.length < 4 || data.pppoe_password.length > 128 || /[\u0000-\u001f\u007f]/.test(data.pppoe_password)) {
      throw new Error('Password PPPoE harus 4–128 karakter tanpa karakter kontrol.');
    }
  }
  Object.assign(data, validateLocation(data));
  require('./customerRegistrationSafetyService').prepare(data);
  return data;
}

function registrationSummary(customer, options = {}) {
  const price = Math.max(0, Number(customer.package_price || 0));
  const discount = Number(customer.discount_enabled) === 1 ? Math.min(price, Math.max(0, Number(customer.discount_amount || 0))) : 0;
  return {
    customerId: Number(customer.id || 0),
    customerCode: String(customer.customer_code || ''),
    name: String(customer.name || ''),
    installerName: String(customer.installer_name || ''),
    packageName: String(customer.package_name || 'Belum ditentukan'),
    monthlyPrice: price - discount,
    dueDay: Number(customer.isolate_day),
    connectionType: String(customer.connection_type || 'pppoe'),
    username: String(customer.pppoe_username || ''),
    // Existing accounts are only shown with a password actually read from the router.
    password: options.password == null ? null : String(options.password),
    pending: Boolean(options.pending),
    survey: customer.customer_type === 'survey',
    printUrl: options.printUrl || ''
  };
}

module.exports = { validateLocation, validateRegistration, registrationSummary, assignInstaller };
