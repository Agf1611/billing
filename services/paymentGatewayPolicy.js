const GATEWAYS = ['doku', 'tripay', 'duitku', 'midtrans', 'xendit', 'static', 'none'];
function selected(settings = {}) {
  const value = String(settings.default_gateway ?? 'tripay').trim().toLowerCase();
  return GATEWAYS.includes(value) ? value : 'none';
}
function assertSelected(settings, gateway) {
  if (selected(settings) !== gateway) throw new Error('Gateway pembayaran sudah berubah. Silakan pilih ulang metode pembayaran.');
}
module.exports = { GATEWAYS, selected, assertSelected };
