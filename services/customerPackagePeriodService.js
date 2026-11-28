const { getCalendarParts, calendarDayDiff, parseBillingTimestamp } = require('./timeZoneService');

const dateKey = ({ year, month, day }) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
const parts = key => ({ year: Number(key.slice(0, 4)), month: Number(key.slice(5, 7)), day: Number(key.slice(8, 10)) });
const label = key => key ? new Date(`${key}T00:00:00+07:00`).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', year: 'numeric' }) : 'Belum tersedia';
function anchorDate(year, month, day) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  return dateKey({ year: first.getUTCFullYear(), month: first.getUTCMonth() + 1, day: Math.min(day, new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()) });
}
function validDateKey(value) {
  const key = String(value || '').slice(0, 10);
  const date = new Date(`${key}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === key ? key : null;
}
function invoiceDueKey(invoice, anchor) {
  if (validDateKey(invoice.due_date)) return validDateKey(invoice.due_date);
  const month = Number(invoice.period_month), year = Number(invoice.period_year);
  const day = Number(invoice.due_day_snapshot || anchor);
  return Number.isInteger(year) && year >= 2000 && Number.isInteger(month) && month >= 1 && month <= 12 && Number.isInteger(day) && day >= 1 && day <= 31 ? anchorDate(year, month, day) : null;
}

function buildPackagePeriod(customer = {}, invoices = [], dailyRows = [], now = new Date()) {
  const todayParts = getCalendarParts(now), today = dateKey(todayParts);
  const anchor = Number(customer.isolate_day);
  const hasAnchor = Number.isInteger(anchor) && anchor >= 1 && anchor <= 31;
  let start = null, end = null;
  const packageMode=customer.billing_type==='package';
  const pack=customer.packageState;
  const packKey=value=>{const date=require('./prepaidPackageService').parseTime(value);return date&&Number.isFinite(date.getTime()) ? dateKey(getCalendarParts(date)) : null;};
  if(packageMode) {
    start=packKey(pack?.start);
    end=packKey(pack?.usageEnd || pack?.end);
  } else if (hasAnchor) {
    const thisAnchor = anchorDate(todayParts.year, todayParts.month, anchor);
    const offset = today < thisAnchor ? -1 : 0;
    start = anchorDate(todayParts.year, todayParts.month + offset, anchor);
    const next = anchorDate(todayParts.year, todayParts.month + offset + 1, anchor);
    end = new Date(Date.parse(`${next}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const installed = validDateKey(customer.billing_started_at || customer.install_date);
    if (installed && installed > start) {
      if (installed <= today) start = installed;
      else start = end = null;
    }
  }
  const unpaid = invoices.filter(i => String(i.status).toLowerCase() === 'unpaid')
    .map(i => invoiceDueKey(i, anchor)).filter(Boolean).sort();
  let due = packageMode ? packKey(pack?.end) : unpaid[0] || null;
  if (!packageMode && !due && hasAnchor) {
    due = anchorDate(todayParts.year, todayParts.month, anchor);
    if (due < today) due = anchorDate(todayParts.year, todayParts.month + 1, anchor);
    const paidDue = invoices.filter(i => String(i.status).toLowerCase() === 'paid')
      .map(i => invoiceDueKey(i, anchor)).filter(Boolean).sort().pop();
    if (paidDue && paidDue >= due) {
      const paid = parts(paidDue);
      due = anchorDate(paid.year, paid.month + 1, anchor);
    }
  }
  const days = due ? calendarDayDiff(parts(due), now) : null;
  const rows = start ? dailyRows.filter(row => row.usage_date >= start && row.usage_date <= today && row.usage_date <= end) : [];
  const upload = rows.reduce((sum, row) => sum + Math.max(0, Number(row.bytes_in) || 0), 0);
  const download = rows.reduce((sum, row) => sum + Math.max(0, Number(row.bytes_out) || 0), 0);
  const formatGb = bytes => `${(bytes / 1024 ** 3).toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`;
  const first = rows.map(row => row.usage_date).sort()[0];
  const updatedAt = rows.map(row => row.updated_at).filter(Boolean).sort().pop();
  const updated = parseBillingTimestamp(updatedAt);
  const restricted = ['suspended', 'inactive'].includes(String(customer.status).toLowerCase());
  return {
    start, end, due, days,
    startLabel: label(start), endLabel: label(end), dueLabel: label(due),
    periodLabel: start ? `${label(start)} – ${label(end)}` : 'Periode paket belum tersedia',
    packageActive:pack?.active || false,packagePending:pack?.pending || false,
    cycleLabel: packageMode ? 'Isi paket 1 bulan' : 'Siklus 1 bulan',
    statusLabel: packageMode ? pack?.label || 'Belum ada paket aktif' : customer.status === 'suspended' ? 'Layanan diisolir' : customer.status === 'inactive' ? 'Layanan nonaktif' : start ? 'Periode berjalan' : 'Periode belum tersedia',
    deadlineLabel: packageMode ? 'Masa aktif berakhir' : unpaid.length ? 'Jatuh tempo tagihan' : 'Jadwal tagihan berikutnya',
    countdownLabel: days === null ? 'Jadwal belum tersedia' : days < 0 ? `Lewat ${Math.abs(days)} hari` : days === 0 ? 'Jatuh tempo hari ini' : `${days} hari lagi`,
    tone: days !== null && days < 0 ? 'danger' : days !== null && days <= 3 ? 'warning' : 'neutral',
    restricted,
    hasUsage: rows.length > 0,
    uploadBytes: upload, downloadBytes: download, totalBytes: upload + download,
    totalLabel: rows.length ? formatGb(upload + download) : 'Belum tercatat',
    uploadLabel: rows.length ? formatGb(upload) : '—', downloadLabel: rows.length ? formatGb(download) : '—',
    usageNote: !rows.length ? 'Belum ada trafik tercatat untuk periode ini.' : first > start ? `Data tercatat mulai ${label(first)}.` : 'Akumulasi trafik tercatat pada periode ini.',
    updatedLabel: updated ? `Diperbarui ${updated.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} WIB` : ''
  };
}

function getCustomerPackagePeriod(customer, invoices, now = new Date(), dailyRows = null) {
  if (!customer?.id) return buildPackagePeriod(customer, [], [], now);
  const db = require('../config/database');
  if(customer.billing_type==='package')customer={...customer,packageState:require('./prepaidPackageService').state(customer,now)};
  const rows = invoices || db.prepare('SELECT status, period_month, period_year, due_day_snapshot, due_date FROM invoices WHERE customer_id = ?').all(customer.id);
  const daily = dailyRows || require('./usageService').getDailyUsage(customer.id, 32, now);
  return buildPackagePeriod(customer, rows, daily, now);
}

module.exports = { buildPackagePeriod, getCustomerPackagePeriod };
