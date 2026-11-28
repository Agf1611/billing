'use strict';

const db = require('../config/database');

function visiblePackages() {
  return db.prepare(`SELECT id, name, price, speed_down FROM packages
    WHERE is_active=1 AND show_in_portal=1 ORDER BY price, name`).all();
}

// Keep NOC settings out of technician submissions, including hand-crafted POSTs.
async function prepare(body, files, existingPhotos = {}) {
  for (const [field, label] of [['ktp_photo_file', 'KTP'], ['house_photo_file', 'rumah']]) {
    if (!files?.[field]?.[0] && !existingPhotos[field]) throw new Error(`Foto ${label} wajib dilampirkan sebelum mengirim pengajuan.`);
  }
  const customerType = String(body.customer_type || 'new');
  if (!['new', 'existing', 'survey'].includes(customerType)) throw new Error('Jenis pelanggan tidak valid.');
  const packageId = Number(body.package_id || 0);
  if ((customerType !== 'survey' || packageId) && (!Number.isSafeInteger(packageId)
      || !visiblePackages().some(pkg => pkg.id === packageId))) {
    throw new Error('Pilih paket yang tersedia di aplikasi pelanggan. Jika perlu paket khusus, hubungi admin.');
  }
  const mode = String(body.create_pppoe_secret ?? '1');
  if (!['0', '1'].includes(mode)) throw new Error('Pilihan akun internet tidak valid.');
  const data = {};
  for (const field of ['registration_type', 'kind', 'pic_name', 'pic_role', 'npwp', 'name', 'nik', 'phone', 'email', 'address', 'area_id', 'install_date', 'isolate_day',
    'lat', 'lng', 'location_landmark', 'location_source', 'location_accuracy_m', 'location_confirmed',
    'shared_phone_confirmed', 'registration_key', 'odp_id', 'pon_port', 'device_serial_number', 'sales_id', 'notes']) {
    if (body[field] !== undefined) data[field] = String(body[field]).trim();
  }
  Object.assign(data, {
    customer_type: customerType, package_id: packageId || null, connection_type: 'pppoe',
    create_pppoe_secret: mode, pppoe_username: '', pppoe_password: mode === '1' ? '4321' : '',
    billing_type: 'prepaid', billing_started_at: data.install_date || '',
    router_id: null, normal_pppoe_profile: '', isolir_profile: 'BEATISOLIR',
    status: customerType === 'survey' ? 'inactive' : 'active', auto_isolate: customerType === 'survey' ? 0 : 1,
    incentive_mode: 'none', incentive_value: 0
  });
  if (data.odp_id) {
    const odpId = Number(data.odp_id);
    if (!Number.isSafeInteger(odpId) || !db.prepare('SELECT id FROM odps WHERE id=?').get(odpId)) {
      throw new Error('ODP tidak ditemukan. Pilih dari daftar atau kosongkan.');
    }
  }
  if (data.pon_port && !/^[1-9][0-9]{0,2}$/.test(data.pon_port)) throw new Error('Nomor port ODP harus berupa angka 1 sampai 999.');
  if (mode === '0' && customerType !== 'survey') {
    const username = String(body.pppoe_username || '').trim();
    if (!username || username.length > 128 || /[\u0000-\u001f\u007f]/.test(username)) throw new Error('Isi username akun internet lama dengan benar.');
    data.pppoe_username = username;
    const mikrotik = require('./mikrotikService');
    const routers = db.prepare('SELECT id FROM routers WHERE is_active=1 ORDER BY id').all();
    const targets = routers.length ? routers.map(router => router.id) : [null];
    const results = await Promise.allSettled(targets.map(async routerId => {
      let connection;
      try {
        connection = await mikrotik.getConnection(routerId);
        const rows = await connection.client.menu('/ppp/secret').where('name', username).get();
        return rows.some(row => row.name === username && ['pppoe', 'any', ''].includes(String(row.service || ''))) ? routerId : undefined;
      } finally { if (connection?.api) await connection.api.close(); }
    }));
    if (results.some(result => result.status === 'rejected')) throw new Error('Akun lama belum dapat diverifikasi. Coba lagi atau minta admin memeriksa koneksi.');
    const matches = results.map(result => result.value).filter(value => value !== undefined);
    if (matches.length !== 1) throw new Error(matches.length ? 'Akun lama ditemukan lebih dari satu. Minta admin memastikan akun pelanggan.' : 'Akun lama tidak ditemukan. Periksa username atau pilih buat akun baru.');
    data.router_id = matches[0];
  }
  // ponytail: new accounts use the existing default; NOC can choose the router at approval.
  return data;
}

module.exports = { visiblePackages, prepare };
