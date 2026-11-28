const db = require('../config/database');

function currentJakartaMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

function normalizeMonth(value) {
  const month = String(value || '').trim();
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : currentJakartaMonth();
}

function groupSales(rows, key, fallback) {
  const groups = new Map();
  rows.forEach((row) => {
    const label = String(row[key] || '').trim() || fallback;
    const current = groups.get(label) || { label, count: 0, amount: 0 };
    current.count += 1;
    current.amount += Number(row.amount || 0);
    groups.set(label, current);
  });
  return [...groups.values()].sort((a, b) => b.amount - a.amount || b.count - a.count || a.label.localeCompare(b.label));
}

function getMonthlyVoucherReport(filters = {}, database = db) {
  const month = normalizeMonth(filters.month);
  const routerId = Number(filters.routerId || 0) || null;
  const rows = database.prepare(`
    SELECT *
    FROM (
      SELECT
        'batch' AS source,
        v.id AS source_id,
        COALESCE(v.sold_at, v.used_at) AS sold_at,
        v.code AS identifier,
        '' AS buyer_name,
        b.profile_name,
        COALESCE(b.price, 0) AS amount,
        b.router_id,
        COALESCE(r.name, 'Default') AS router_name,
        CASE WHEN b.agent_id IS NOT NULL THEN 'Agen' ELSE 'Batch / Admin' END AS payment_method
      FROM vouchers v
      JOIN voucher_batches b ON b.id = v.batch_id
      LEFT JOIN routers r ON r.id = b.router_id
      WHERE v.sold_at IS NOT NULL OR v.used_at IS NOT NULL

      UNION ALL

      SELECT
        'online' AS source,
        o.id AS source_id,
        COALESCE(o.paid_at, o.fulfilled_at) AS sold_at,
        COALESCE(NULLIF(o.voucher_code, ''), 'Order #' || o.id) AS identifier,
        COALESCE(o.buyer_name, '') AS buyer_name,
        o.profile_name,
        COALESCE(o.price, 0) AS amount,
        o.router_id,
        COALESCE(r.name, 'Semua MikroTik / RADIUS') AS router_name,
        COALESCE(NULLIF(o.payment_method, ''), NULLIF(o.payment_gateway, ''), 'Online') AS payment_method
      FROM public_voucher_orders o
      LEFT JOIN routers r ON r.id = o.router_id
      WHERE lower(trim(o.status)) IN ('paid', 'fulfilled')
        AND COALESCE(o.paid_at, o.fulfilled_at) IS NOT NULL
    ) sales
    WHERE strftime('%Y-%m', sales.sold_at, 'localtime') = ?
      AND (? IS NULL OR sales.router_id = ?)
    ORDER BY datetime(sales.sold_at) DESC, sales.source_id DESC
  `).all(month, routerId, routerId);

  const batchRows = rows.filter((row) => row.source === 'batch');
  const onlineRows = rows.filter((row) => row.source === 'online');
  const sum = (items) => items.reduce((total, row) => total + Number(row.amount || 0), 0);

  return {
    month,
    summary: {
      count: rows.length,
      amount: sum(rows),
      batch_count: batchRows.length,
      batch_amount: sum(batchRows),
      online_count: onlineRows.length,
      online_amount: sum(onlineRows)
    },
    profiles: groupSales(rows, 'profile_name', 'Tanpa profil'),
    payment_methods: groupSales(rows, 'payment_method', 'Tidak tercatat'),
    recent: rows.slice(0, 100)
  };
}

function getMonthlyAgentReport(filters = {}, database = db) {
  const month = normalizeMonth(filters.month);
  const agentId = Number(filters.agentId || 0);
  if (!Number.isSafeInteger(agentId) || agentId < 0) throw Error('Agen tidak valid');
  const page = Math.max(1, Math.min(100000, Math.floor(Number(filters.page) || 1)));
  const startDate = new Date(`${month}-01T00:00:00+07:00`);
  // Jakarta's midnight is 17:00 UTC on the preceding date. Move by calendar month, not days.
  const [year, monthNumber] = month.split('-').map(Number);
  const end = new Date(Date.UTC(year,monthNumber,1)-7*3600000).toISOString().slice(0,19).replace('T',' ');
  const start = startDate.toISOString().slice(0,19).replace('T',' ');
  const rows = database.prepare(`WITH inventory AS (
    SELECT b.agent_id,datetime(v.created_at) AS created_at,datetime(v.sold_at) AS sold_at,
      datetime(v.used_at) AS used_at,b.price
    FROM vouchers v JOIN voucher_batches b ON b.id=v.batch_id
    WHERE b.agent_id IS NOT NULL AND lower(v.status) NOT IN ('failed','pending')
    UNION ALL
    SELECT t.agent_id,datetime(t.created_at),datetime(t.created_at),datetime(t.voucher_used_at),t.amount_sell
    FROM agent_transactions t WHERE t.type='voucher_sale' AND t.voucher_batch_id IS NULL
      AND trim(COALESCE(t.voucher_code,''))<>''
      AND NOT EXISTS(SELECT 1 FROM vouchers v WHERE v.code=t.voucher_code)
  ) SELECT a.id,a.name,a.username,
    COALESCE(SUM(v.created_at>=@start AND v.created_at<@end),0) AS created_count,
    COALESCE(SUM(v.sold_at>=@start AND v.sold_at<@end),0) AS sold_count,
    COALESCE(SUM(v.used_at>=@start AND v.used_at<@end),0) AS used_count,
    COALESCE(SUM(v.created_at<@end AND (v.sold_at IS NULL OR v.sold_at>=@end)
      AND (v.used_at IS NULL OR v.used_at>=@end)),0) AS stock_count,
    COALESCE(SUM(CASE WHEN v.sold_at>=@start AND v.sold_at<@end THEN v.price ELSE 0 END),0) AS sold_amount
    FROM agents a LEFT JOIN inventory v ON v.agent_id=a.id
    WHERE (@agentId=0 OR a.id=@agentId)
    GROUP BY a.id ORDER BY sold_count DESC,used_count DESC,a.name COLLATE NOCASE
  `).all({start,end,agentId});
  const transactions = database.prepare(`SELECT t.id,t.type,t.created_at,t.amount_buy,t.amount_sell,t.fee,
    t.balance_after,t.profile_name,t.voucher_batch_id,t.note,t.invoice_id,t.amount_invoice,
    a.name AS agent_name,c.name AS customer_name,r.name AS router_name
    FROM agent_transactions t JOIN agents a ON a.id=t.agent_id
    LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN routers r ON r.id=t.router_id
    WHERE t.created_at>=@start AND t.created_at<@end AND (@agentId=0 OR t.agent_id=@agentId)
    ORDER BY t.created_at DESC,t.id DESC LIMIT 51 OFFSET @offset
  `).all({start,end,agentId,offset:(page-1)*50});
  const totals = rows.reduce((sum,row)=>{
    for (const key of ['created_count','sold_count','used_count','stock_count','sold_amount']) sum[key]+=Number(row[key]||0);
    return sum;
  },{created_count:0,sold_count:0,used_count:0,stock_count:0,sold_amount:0});
  return {month,agentId,page,rows,totals,transactions:transactions.slice(0,50),hasMore:transactions.length>50};
}

let syncingUsage = false;
async function syncRadiusVoucherUsage() {
  if (syncingUsage) return {skipped:true};
  syncingUsage = true;
  let after = '', checked = 0, updated = 0;
  try {
    const update = db.prepare(`UPDATE vouchers SET used_at=?,
      status=CASE WHEN status='expired_deleted' THEN status ELSE 'used' END,last_seen_at=CURRENT_TIMESTAMP
      WHERE code=? AND batch_id IN (SELECT id FROM voucher_batches WHERE agent_id IS NOT NULL)
      AND datetime(created_at)<=datetime(?) AND (used_at IS NULL OR datetime(used_at)>datetime(?))`);
    const updateSingle = db.prepare(`UPDATE agent_transactions SET voucher_used_at=?
      WHERE type='voucher_sale' AND voucher_batch_id IS NULL AND voucher_code=?
      AND datetime(created_at)<=datetime(?)
      AND (voucher_used_at IS NULL OR datetime(voucher_used_at)>datetime(?))`);
    const nativeUsage = await require('./nativeHotspotVoucherService').getUsage();
    db.transaction(() => {
      for (const item of nativeUsage) {
        checked++;
        updated += update.run(item.first_used_at, item.username, item.first_used_at, item.first_used_at).changes;
        updated += updateSingle.run(item.first_used_at, item.username, item.first_used_at, item.first_used_at).changes;
      }
    })();
    const radiusUsage = require('./networkIntegrationService').getRadiusVoucherUsage;
    if (typeof radiusUsage !== 'function') return {checked,updated,radiusSkipped:true};
    // ponytail: 50,000 used vouchers per pass; add a persisted cursor if a source grows beyond this ceiling.
    for (let page=0;page<100;page++) {
      const result = await radiusUsage(after);
      db.transaction(()=>{
        for (const item of result.items) {
          const timestamp = String(item.first_used_at || '');
          if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timestamp) || !Number.isFinite(Date.parse(timestamp.replace(' ','T')+'Z'))) continue;
          checked++;
          updated += update.run(timestamp,String(item.username||''),timestamp,timestamp).changes;
          updated += updateSingle.run(timestamp,String(item.username||''),timestamp,timestamp).changes;
        }
      })();
      if (!result.next) return {checked,updated,skipped:result.skipped||false};
      if (String(result.next)<=after) throw Error('Cursor pemakaian RADIUS tidak bergerak');
      after = String(result.next);
    }
    throw Error('Batas sinkronisasi pemakaian tercapai');
  } finally { syncingUsage=false; }
}

module.exports = { currentJakartaMonth, normalizeMonth, getMonthlyVoucherReport, getMonthlyAgentReport, syncRadiusVoucherUsage };
