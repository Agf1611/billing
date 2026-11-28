// Read-only projection: polling this status must never contact a router or settle a payment.
function getProgress(db, customerId, { invoiceId = 0 } = {}) {
  const customer = db.prepare('SELECT id, status, connection_type FROM customers WHERE id=?').get(customerId);
  if (!customer) return null;
  const invoice = invoiceId
    ? db.prepare('SELECT id, status, paid_at FROM invoices WHERE id=? AND customer_id=?').get(invoiceId, customerId)
    : db.prepare("SELECT id, status, paid_at FROM invoices WHERE customer_id=? AND status='paid' ORDER BY datetime(paid_at) DESC, id DESC LIMIT 1").get(customerId);
  if (invoiceId && !invoice) return null;
  let attempt = db.prepare('SELECT * FROM payment_attempts WHERE customer_id=? ORDER BY id DESC LIMIT 1').get(customerId);
  let ids = [];
  try { ids = JSON.parse(attempt?.invoice_ids || '[]').map(Number); } catch (_) { /* Invalid legacy metadata cannot establish payment. */ }
  if (invoiceId && !ids.includes(Number(invoiceId))) attempt = null;
  const associated = attempt && ids.length
    ? db.prepare(`SELECT id,status FROM invoices WHERE customer_id=? AND id IN (${ids.map(() => '?').join(',')})`).all(customerId, ...ids)
    : [];
  const allPaid = associated.length === ids.length && associated.length > 0 && associated.every(row => row.status === 'paid');
  let paymentState = attempt?.status || (invoice?.status === 'paid' ? 'paid' : 'unpaid');
  // Invoice truth wins after manual settlement; an expired checkout is not a failed payment.
  if (allPaid || (invoiceId && invoice?.status === 'paid')) paymentState = 'paid';
  if (paymentState === 'paid' && attempt && !allPaid && !(invoiceId && invoice?.status === 'paid')) paymentState = 'unknown';
  const labels = { unpaid: 'Belum dibayar', pending: 'Menunggu pembayaran', verifying: 'Menunggu pengecekan admin', paid: 'Pembayaran diterima', failed: 'Pembayaran belum berhasil', expired: 'Transaksi kedaluwarsa', cancelled: 'Pembayaran dibatalkan', unknown: 'Status perlu diperiksa' };
  const payment = {
    state: paymentState,
    label: labels[paymentState] || labels.unknown,
    message: paymentState === 'verifying' ? 'Permintaan sudah masuk. Tidak perlu membayar ulang.'
      : paymentState === 'paid' ? 'Pembayaran sudah tercatat lunas.'
      : paymentState === 'expired' ? 'Buat transaksi baru jika belum membayar. Jika sudah, hubungi admin sebelum membayar ulang.'
      : paymentState === 'cancelled' ? 'Permintaan pembayaran ditutup. Tagihan tetap ada dan dapat dibayar kembali saat siap.'
      : 'Jika sudah membayar, tunggu konfirmasi atau ajukan pengecekan pada transaksi Anda.',
    updatedAt: attempt?.last_checked_at || attempt?.updated_at || invoice?.paid_at || null
  };
  if (paymentState === 'verifying' && attempt?.gateway !== 'manual') {
    payment.label = 'Pembayaran sedang diverifikasi';
    payment.message = 'Konfirmasi pembayaran sedang diproses. Tidak perlu membayar ulang.';
  }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const overdue = Number(db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE customer_id=? AND status='unpaid' AND date(due_date)<=date(?)").get(customerId, today)?.count || 0);
  const paidInvoiceId = paymentState === 'paid' ? (invoiceId || (allPaid ? ids[ids.length - 1] : invoice?.id)) : 0;
  const workflow = paidInvoiceId ? db.prepare("SELECT * FROM service_workflows WHERE customer_id=? AND invoice_id=? AND workflow_type='payment_activation' ORDER BY id DESC LIMIT 1").get(customerId, paidInvoiceId) : null;
  const restore = workflow ? db.prepare("SELECT status FROM service_workflow_steps WHERE workflow_id=? AND step_key='restore_service'").get(workflow.id) : null;
  // Legacy PPPoE rows may retain 'pending' although this provision queue does not manage PPPoE.
  const networkJob = ['static', 'dhcp', 'hotspot_binding'].includes(customer.connection_type)
    ? db.prepare("SELECT status FROM network_sync_jobs WHERE customer_id=? AND action='provision' ORDER BY id DESC LIMIT 1").get(customerId) : null;
  let service = { state: customer.status, label: 'Status layanan', message: 'Hubungi admin untuk informasi layanan.' };
  if (customer.status === 'inactive') service = { state: 'inactive', label: 'Layanan nonaktif', message: 'Aktivasi kembali memerlukan bantuan admin.' };
  else if (customer.status === 'active') {
    service = { state: 'active', label: 'Layanan aktif', message: 'Status layanan aktif di billing. Jika belum bisa internet, hubungi admin untuk pengecekan koneksi.' };
    if (['pending','processing','retry','failed'].includes(networkJob?.status)) service = { state: networkJob.status === 'failed' ? 'attention' : 'activating', label: networkJob.status === 'failed' ? 'Aktivasi perlu diperiksa' : 'Sinkronisasi layanan diproses', message: 'Konfigurasi router sedang ditindaklanjuti. Jika sudah membayar, tidak perlu membayar ulang.' };
  } else if (paymentState === 'paid') {
    service = overdue ? { state: 'blocked', label: 'Masih ada tagihan jatuh tempo', message: 'Pembayaran ini sudah diterima. Periksa tagihan lainnya atau hubungi admin.' }
      : { state: 'activating', label: 'Menunggu aktivasi layanan', message: 'Pembayaran diterima. Sistem sedang memproses pengaktifan internet.' };
    if (!overdue && (workflow?.status === 'failed' || (workflow?.status === 'retry' && restore?.status !== 'completed'))) service = { state: 'attention', label: 'Aktivasi sedang ditindaklanjuti', message: 'Pembayaran tetap lunas. Sistem akan mencoba kembali dan kendala tercatat untuk admin. Tidak perlu membayar ulang.' };
  } else if (customer.status === 'suspended') service = { state: 'suspended', label: 'Layanan diisolir', message: 'Selesaikan tagihan atau hubungi admin untuk bantuan.' };
  return { payment, service, observedAt: new Date().toISOString() };
}

module.exports = { getProgress };
