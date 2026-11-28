const CATALOG = Object.freeze([
  Object.freeze({ name: '2rb', label: '3 Jam', validity: '3h', price: 2000, badge: 'Hemat' }),
  Object.freeze({ name: '5rb', label: '1 Hari', validity: '1d', price: 5000, badge: 'Populer' }),
  Object.freeze({ name: '8rb', label: '2 Hari', validity: '2d', price: 8000, badge: '' }),
  Object.freeze({ name: '20rb', label: '7 Hari', validity: '7d', price: 20000, badge: 'Paling Hemat' })
]);

function listPackages() {
  return CATALOG.map((item) => ({ ...item }));
}

function getPackage(profileName) {
  const name = String(profileName || '').trim().toLowerCase();
  const item = CATALOG.find((entry) => entry.name === name);
  return item ? { ...item } : null;
}

function isPaymentChannelAvailable(channel, selectedGateway) {
  const source = String(channel?.source || '').trim().toLowerCase();
  const code = String(channel?.code || '').trim().toUpperCase();
  const primary = String(selectedGateway || '').trim().toLowerCase();
  if (source === 'static' || code === 'STATICQRIS') return false;
  if (source === 'tripay' && code.startsWith('QRIS')) return true;
  return source === primary && !['doku', 'static', 'none'].includes(primary);
}

function buildHotspotLoginUrl(settings = {}, username = '', password = username) {
  const configured = [
    settings.voucher_hotspot_url,
    settings.hotspot_login_url,
    settings.hotspot_portal_url,
    process.env.HOTSPOT_LOGIN_URL,
    process.env.HOTSPOT_PORTAL_URL,
    'http://sickasid.net'
  ].map((value) => String(value || '').trim()).find(Boolean);
  let portal;
  try {
    portal = new URL(configured);
  } catch {
    portal = new URL('http://sickasid.net');
  }
  if (!/^https?:$/.test(portal.protocol)) portal = new URL('http://sickasid.net');
  if (!/\/login\/?$/i.test(portal.pathname)) portal.pathname = `${portal.pathname.replace(/\/$/, '')}/login`;
  portal.searchParams.set('dst', '');
  portal.searchParams.set('username', String(username || ''));
  portal.searchParams.set('password', String(password || username || ''));
  return portal.toString();
}

function buildVoucherStatusPayload(order = {}, settings = {}) {
  const status = String(order.status || 'pending').toLowerCase();
  const fulfilled = status === 'fulfilled';
  const labels = {
    pending: order.payment_gateway === 'static' ? 'Menunggu pembayaran QRIS' : (order.payment_link ? 'Belum dibayar' : 'Pembayaran belum tersedia'),
    paid: 'Menyiapkan voucher',
    fulfilled: 'Voucher aktif',
    expired: 'Kedaluwarsa',
    failed: 'Pembayaran gagal'
  };
  return {
    success: true,
    orderId: Number(order.id || 0),
    status,
    statusLabel: labels[status] || 'Menunggu pembaruan',
    ...(order.payment_gateway === 'static' ? { staticQris: true, payAmount: Number(order.qris_pay_amount || 0) } : {}),
    voucherCode: fulfilled ? String(order.voucher_code || '') : '',
    voucherPassword: fulfilled ? String(order.voucher_password || order.voucher_code || '') : '',
    loginUrl: fulfilled
      ? buildHotspotLoginUrl(settings, order.voucher_code, order.voucher_password || order.voucher_code)
      : '',
    paymentUrl: status === 'pending' && order.payment_gateway !== 'static' ? String(order.payment_link || '') : '',
    paymentExpiresAt: order.payment_expires_at || null,
    fulfilledAt: order.fulfilled_at || null,
    updatedAt: order.updated_at || null
  };
}

function rupiah(value) {
  return Number(value || 0).toLocaleString('id-ID');
}

function buildPaymentLinkMessage({ orderId, buyerName, packageInfo, gateway, method, voucherCode, invoiceNumber, paymentLink, statusLink }) {
  return [
    '*PEMBAYARAN VOUCHER WIFI*',
    '',
    `Halo ${String(buyerName || 'Pembeli')},`,
    `No. Invoice: ${String(invoiceNumber || `VC-${voucherCode || orderId}`)}`,
    `Paket: ${packageInfo.label}`,
    `Kode: ${String(voucherCode || '-')}`,
    `Harga: Rp ${rupiah(packageInfo.price)}`,
    `Pembayaran: ${String(method || gateway || '-').toUpperCase()}`,
    '',
    'Bayar sekarang:',
    String(paymentLink || ''),
    '',
    'Lihat voucher:',
    String(statusLink || ''),
    '',
    'Voucher aktif setelah pembayaran terverifikasi.'
  ].join('\n');
}

function buildVoucherReadyMessage({ buyerName, packageInfo, gateway, username, password }) {
  return [
    '*VOUCHER WIFI SIAP DIGUNAKAN*',
    '',
    `Halo ${String(buyerName || 'Pembeli')}, pembayaran sudah diterima.`,
    `Paket: ${packageInfo.label}`,
    `Harga: Rp ${rupiah(packageInfo.price)}`,
    '',
    ...(String(password || username || '') === String(username || '')
      ? [`Kode: *${String(username || '')}*`]
      : [`Username: *${String(username || '')}*`, `Password: *${String(password || '')}*`]),
    '',
    'Hubungkan ke WiFi SICKAS, lalu masukkan kode di halaman login.'
  ].join('\n');
}

module.exports = {
  listPackages,
  getPackage,
  isPaymentChannelAvailable,
  buildHotspotLoginUrl,
  buildVoucherStatusPayload,
  buildPaymentLinkMessage,
  buildVoucherReadyMessage
};
