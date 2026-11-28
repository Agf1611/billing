'use strict';
const money = value => 'Rp ' + Math.round(Number(value) || 0).toLocaleString('id-ID');
function invoiceBreakdown(invoice = {}, customer = {}, paymentAmount = null) {
  const total = Math.max(0, Math.round(Number(invoice.amount) || 0));
  const notes = String(invoice.notes || '');
  const match = notes.match(/Diskon pelanggan Rp\s*([\d.,]+)/i);
  const discount = match ? Math.max(0, Math.round(Number(match[1].replace(/\./g, '').replace(',', '.')) || 0)) : 0;
  const percent = Math.max(0, Number(invoice.ppn_percent_snapshot ?? customer.package_ppn_percent ?? customer.ppn_percent ?? 0) || 0);
  const included = Number(invoice.include_ppn_snapshot ?? customer.package_include_ppn ?? customer.include_ppn ?? 0) === 1 && percent > 0;
  const net = included ? Math.round(total / (1 + percent / 100)) : total;
  const rows = [{label:discount ? 'Nilai layanan sebelum diskon' : 'Biaya layanan',amount:total + discount}];
  if(discount) rows.push({label:'Diskon pelanggan',amount:-discount});
  rows.push({label:'Total tagihan',amount:total,total:true});
  const info = [];
  if(included) info.push('Total sudah termasuk PPN ' + percent.toLocaleString('id-ID') + '%: ' + money(total-net) + ' (dasar layanan ' + money(net) + '). PPN tidak ditambahkan lagi.');
  const prorata = notes.match(/Prorata (\d+\/\d+) hari/i);
  if(prorata) info.push('Biaya layanan dihitung prorata ' + prorata[1] + ' hari.');
  const promo = notes.match(/Promo siklus (\d+\/\d+) @ Rp\s*([\d.,]+)/i);
  if(promo) info.push('Tarif promo siklus ' + promo[1] + ': Rp ' + promo[2] + '.');
  const exact = paymentAmount == null ? null : Math.round(Number(paymentAmount));
  if(Number.isFinite(exact) && exact >= total && exact !== total) {
    rows.push({label:'Selisih nominal pembayaran / kode unik',amount:exact-total});
    rows.push({label:'Nominal yang dibayar',amount:exact,total:true});
    info.push('Kode unik membedakan pembayaran Anda; bukan PPN atau kenaikan harga paket.');
  }
  return {total,discount,net,tax:total-net,rows,info};
}
// Notifications show the final amount; calculations remain in invoice details/receipts.
function invoiceMessageBreakdown(invoices = [], customer = {}) {
  const list = (Array.isArray(invoices) ? invoices : []).filter(Boolean);
  const discount = list.reduce((sum, invoice) => sum + invoiceBreakdown(invoice, customer).discount, 0);
  return discount ? 'Diskon ' + money(discount) + ' sudah dipotong.' : '';
}
module.exports={invoiceBreakdown,invoiceMessageBreakdown};
