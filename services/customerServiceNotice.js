'use strict';

function sqlTime(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const date = new Date(text.includes('T') ? text : text.replace(' ', 'T') + 'Z');
  return Number.isFinite(date.getTime()) ? date : null;
}

// Only expose the customer's assigned router and customer-visible uplinks.
// Never interpret missing monitoring data as proof that the internet is healthy.
function getCustomerServiceNotice(db, profile, now = new Date()) {
  const routerId = Number(profile?.router_id);
  if (!profile?.id || !Number.isInteger(routerId) || routerId <= 0) return null;
  const rows = db.prepare(`
    SELECT i.id, i.status, i.started_at, i.recovered_at, u.last_checked_at
    FROM isp_outage_incidents i
    JOIN isp_uplinks u ON u.id = i.uplink_id
    WHERE u.router_id = ? AND u.is_enabled = 1 AND u.notify_customers = 1
      AND (i.status = 'open' OR (i.status = 'recovered' AND i.recovered_at >= ?))
    ORDER BY CASE WHEN i.status = 'open' THEN 0 ELSE 1 END,
      COALESCE(i.recovered_at, i.started_at) DESC
  `).all(routerId, new Date(now.getTime() - 30 * 60000).toISOString().slice(0, 19).replace('T', ' '));
  if (!rows.length) return null;
  const row = rows[0];
  const checked = sqlTime(row.last_checked_at);
  const fresh = checked && now.getTime() - checked.getTime() >= -60000 && now.getTime() - checked.getTime() <= 180000;
  if (row.status === 'recovered' && !fresh) return null;
  const state = !fresh ? 'stale' : row.status === 'open' ? 'disrupted' : 'recovered';
  return {
    state,
    title: state === 'disrupted' ? 'Gangguan layanan internet'
      : state === 'recovered' ? 'Layanan internet telah pulih' : 'Pembaruan informasi layanan tertunda',
    message: state === 'disrupted'
      ? 'Koneksi di jalur layanan Anda sedang terganggu. Kami akan memperbarui informasi setelah layanan pulih.'
      : state === 'recovered'
        ? 'Jalur internet kembali tersedia. Jika masih terkendala, hubungi admin melalui Bantuan.'
        : 'Informasi gangguan terakhir belum dapat diperbarui. Hubungi admin jika koneksi masih bermasalah.',
    startedAt: sqlTime(row.started_at)?.toISOString() || null,
    recoveredAt: sqlTime(row.recovered_at)?.toISOString() || null,
    checkedAt: checked?.toISOString() || null
  };
}

module.exports = { getCustomerServiceNotice };
