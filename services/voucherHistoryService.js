const { parseRouterDurationSeconds } = require('./mikhmonVoucherService');

const inventory = `WITH history AS (
  SELECT 'batch' AS source,v.id,v.code,v.status,v.created_at,v.used_at,v.sold_at,v.printed_at,
    v.last_seen_at,v.last_seen_uptime,v.router_id,v.comment,
    b.profile_name,b.validity,b.price,b.created_by,b.id AS batch_id,b.agent_id
  FROM vouchers v JOIN voucher_batches b ON b.id=v.batch_id
  UNION ALL
  SELECT 'single',t.id,t.voucher_code,CASE WHEN t.voucher_used_at IS NOT NULL THEN 'used' ELSE 'sold' END,
    t.created_at,t.voucher_used_at,t.created_at,NULL,NULL,'',t.router_id,'',
    t.profile_name,'',t.amount_sell,'',NULL,t.agent_id
  FROM agent_transactions t WHERE t.type='voucher_sale' AND t.voucher_batch_id IS NULL
    AND trim(COALESCE(t.voucher_code,''))<>''
    AND NOT EXISTS(SELECT 1 FROM vouchers v WHERE v.code=t.voucher_code AND v.router_id IS t.router_id)
)`;

function search(filters = {}, database = require('../config/database')) {
  const q = String(filters.q || '').trim();
  const agentId = filters.agentId == null ? null : Number(filters.agentId);
  if (q.length > 64 || /[\x00-\x1f\x7f]/.test(q)
    || (agentId !== null && (!Number.isSafeInteger(agentId) || agentId < 1))
    || !['all', 'used'].includes(filters.status || 'all')) {
    throw Object.assign(Error('Kode atau filter voucher tidak valid (maksimal 64 karakter).'), { status: 400 });
  }
  const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  const rows = database.prepare(`${inventory} SELECT v.*,a.name AS agent_name,r.name AS router_name
    FROM history v LEFT JOIN agents a ON a.id=v.agent_id LEFT JOIN routers r ON r.id=v.router_id
    WHERE (@agentId IS NULL OR v.agent_id=@agentId)
      AND (@q='' OR v.code LIKE @pattern ESCAPE '\\')
      AND (@status='all' OR v.used_at IS NOT NULL OR v.status='used')
    ORDER BY CASE WHEN v.code=@q THEN 0 ELSE 1 END,v.created_at DESC,v.id DESC LIMIT 51
  `).all({ q, pattern, agentId, status: filters.status || 'all' });
  return { rows: rows.slice(0, 50), hasMore: rows.length > 50 };
}

function present(row) {
  const used = Boolean(row.used_at || row.status === 'used');
  const archived = ['expired_deleted', 'cancelled', 'canceled'].includes(row.status);
  const status = used ? 'Sudah digunakan' : row.status === 'failed' ? 'Gagal dibuat'
    : row.status === 'pending' ? 'Menunggu dibuat' : row.sold_at ? 'Terjual · pemakaian belum tercatat'
      : 'Pemakaian belum tercatat';
  return { id: row.id, source: row.source, code: row.code, batchId: row.batch_id,
    agent: row.agent_name || (row.agent_id ? 'Agen #' + row.agent_id : row.created_by || 'Admin / tidak tercatat'),
    profile: row.profile_name, price: Number(row.price || 0), router: row.router_name || 'Router lama / default',
    generatedAt: row.created_at, usedAt: row.used_at, soldAt: row.sold_at, printedAt: row.printed_at,
    lastSeenAt: row.last_seen_at, used, archived, status, uptime: row.last_seen_uptime || '',
    usageNote: row.used_at ? 'Waktu pemakaian yang tercatat; data lama dapat berupa waktu pertama terdeteksi.'
      : 'Belum ada waktu pemakaian yang tercatat.', check: row.check || '' };
}

async function lookup(filters = {}, database = require('../config/database'), dependencies = {}) {
  let result = search(filters, database);
  const q = String(filters.q || '').trim();
  const exact = search({ ...filters, status: 'all' }, database).rows.filter(row => row.code === q);
  // ponytail: only an unambiguous exact code triggers a router read; use a separate audit job for bulk reconciliation.
  if (q && exact.length === 1 && filters.check === true
    && database.prepare(`${inventory} SELECT COUNT(*) AS n FROM history WHERE code=?`).get(q).n === 1) {
    const row = exact[0];
    try {
      const native = dependencies.native || require('./nativeHotspotVoucherService');
      const mikrotik = dependencies.mikrotik || require('./mikrotikService');
      const nativeRow = native.nativeRouterId() ? await native.findManaged(q) : null;
      let found = nativeRow;
      if (!found && row.router_id) {
        const rows = await mikrotik.getHotspotUsersByNames([q], row.router_id, { strict: true, timeoutMs: 3500 });
        if (rows.length === 1 && rows[0].name === q) found = rows[0];
      }
      let firstUsed = null;
      const meta = nativeRow && native.metadata(nativeRow.comment);
      const pack = nativeRow && native.resolvePackage({ profile: nativeRow.profile, validity: row.validity || nativeRow['limit-uptime'] });
      if (meta?.expires && pack) {
        const timestamp = (meta.expires - pack.seconds) * 1000;
        const created = Date.parse(String(row.created_at).replace(' ', 'T') + 'Z');
        if (Number.isFinite(timestamp) && timestamp >= created && timestamp <= Date.now()) {
          firstUsed = new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ');
        }
      }
      if (found) {
        const used = firstUsed || parseRouterDurationSeconds(found.uptime) > 0
          || ['bytes-in', 'bytes-out', 'bytesIn', 'bytesOut', 'packets-in', 'packets-out']
            .some(key => Number(found[key]) > 0);
        if (row.source === 'single') {
          if (used) database.prepare(`UPDATE agent_transactions SET voucher_used_at=CASE
            WHEN ? IS NOT NULL AND (voucher_used_at IS NULL OR datetime(?)<datetime(voucher_used_at)) THEN ?
            ELSE COALESCE(voucher_used_at,CURRENT_TIMESTAMP) END WHERE id=?`).run(firstUsed,firstUsed,firstUsed,row.id);
        } else database.prepare(`UPDATE vouchers SET last_seen_at=CURRENT_TIMESTAMP,last_seen_uptime=?,
          last_seen_comment=?,used_at=CASE WHEN ? IS NOT NULL AND (used_at IS NULL OR datetime(?)<datetime(used_at))
            THEN ? WHEN ?=1 THEN COALESCE(used_at,CURRENT_TIMESTAMP) ELSE used_at END,
          status=CASE WHEN ?=1 AND status NOT IN ('expired_deleted','cancelled','canceled') THEN 'used' ELSE status END
          WHERE id=?`).run(String(found.uptime || ''),String(found.comment || ''),firstUsed,firstUsed,firstUsed,used ? 1 : 0,used ? 1 : 0,row.id);
        row.check = firstUsed ? 'Tanggal mulai dari MikroTik berhasil diperiksa.' : 'Status terbaru berhasil diperiksa di MikroTik.';
      } else row.check = 'Kode tidak ditemukan di router saat ini; riwayat tersimpan tetap ditampilkan.';
      const check = row.check;
      result = search(filters, database);
      const updated = result.rows.find(item => item.id === row.id && item.source === row.source);
      if (updated) updated.check = check;
    } catch (_) {
      row.check = 'Router belum dapat diperiksa. Hasil ini memakai riwayat yang tersimpan.';
      const displayed = result.rows.find(item => item.id === row.id && item.source === row.source);
      if (displayed) displayed.check = row.check;
    }
  } else if (exact.length > 1) {
    result.rows.filter(row => row.code === q).forEach(row => { row.check = 'Kode sama ditemukan pada beberapa router. Cocokkan agen dan batch.'; });
  }
  return { items: result.rows.map(present), hasMore: result.hasMore };
}

module.exports = { search, lookup };
