const db = require('../config/database');

// Recheck immediately before delivery: a queued reminder can outlive a payment.
function getSkipReason(customerId, invoiceIds = [], database = db) {
  const ids = [...new Set((Array.isArray(invoiceIds) ? invoiceIds : []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!ids.length) return 'Tagihan pengingat tidak tersedia';
  const customer = database.prepare('SELECT * FROM customers WHERE id=?').get(Number(customerId));
  if (!customer || String(customer.status).toLowerCase() !== 'active') return 'Pelanggan tidak aktif';
  if(customer.billing_type==='package')return 'Isi paket tidak menggunakan pengingat tunggakan bulanan';
  const invoices = database.prepare(`SELECT id, status FROM invoices WHERE customer_id=? AND id IN (${ids.map(() => '?').join(',')})`).all(Number(customerId), ...ids);
  if (invoices.length !== ids.length || invoices.some(row => row.status !== 'unpaid')) return 'Tagihan sudah berubah atau lunas';
  const pending = database.prepare(`
    SELECT a.invoice_ids FROM customer_payment_verifications v
    JOIN payment_attempts a ON a.id=v.payment_attempt_id AND a.customer_id=v.customer_id
    WHERE v.customer_id=? AND v.status='pending' AND a.status='verifying'
  `).all(Number(customerId));
  for (const row of pending) {
    let covered;
    try { covered = JSON.parse(row.invoice_ids); } catch (_) { covered = String(row.invoice_ids || '').split(','); }
    if (Array.isArray(covered) && covered.some(id => ids.includes(Number(id)))) return 'Pembayaran sedang diperiksa admin';
  }
  return '';
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.startsWith('0') ? '62' + digits.slice(1) : digits;
}

function getRemindedPhonesToday(now = new Date(), database = db) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const rows = database.prepare("SELECT recipient FROM notification_jobs WHERE channel='whatsapp' AND dedupe_key LIKE 'billing-reminder:%' AND date(created_at,'+7 hours')=? AND status!='discarded'").all(date);
  return { count: rows.length, phones: rows.map(row => normalizePhone(row.recipient)).filter(Boolean) };
}

// Reuse the scheduled milestone when catching up after downtime: H-3 sent at
// H-2 still uses h3, preventing a second message for the same reminder.
function getReminderMilestone(daysLeft, days = [3]) {
  if (daysLeft == null || !Number.isFinite(Number(daysLeft))) return null;
  const candidates = days.map(Number).filter(day => [7, 3, 2, 1].includes(day) && Number(daysLeft) <= day).sort((a, b) => a - b);
  return candidates[0] ?? null;
}

function hasReminderStage(invoiceId, milestone, database = db) {
  return Boolean(database.prepare('SELECT id FROM notification_jobs WHERE dedupe_key=? LIMIT 1')
    .get('billing-reminder:' + Number(invoiceId) + ':h' + Number(milestone)));
}

function getIsolationReminderHold(invoices, now = new Date(), requireWhatsapp = true, database = db) {
  const time = now.getTime();
  for (const invoice of invoices) {
    if (requireWhatsapp) {
      const sent = database.prepare("SELECT MIN(completed_at) AS completed_at FROM notification_jobs WHERE channel='whatsapp' AND status='sent' AND dedupe_key LIKE ?")
        .get('billing-reminder:' + Number(invoice.id) + ':h%');
      if (!sent?.completed_at) return 'Pengingat tagihan belum berhasil dikirim';
      const raw = String(sent.completed_at);
      const sentAt = Date.parse(/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
      if (!Number.isFinite(sentAt) || time - sentAt < 24 * 60 * 60 * 1000) return 'Menunggu 24 jam setelah pengingat terkirim';
    } else {
      const raw = String(invoice.created_at || '');
      const createdAt = Date.parse(/Z$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
      if (Number.isFinite(createdAt) && time - createdAt < 24 * 60 * 60 * 1000) return 'Tagihan baru dibuat kurang dari 24 jam';
    }
  }
  return '';
}

module.exports = { getSkipReason, getReminderMilestone, hasReminderStage, getIsolationReminderHold, normalizePhone, getRemindedPhonesToday };
