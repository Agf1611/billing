'use strict';
function integer(value, fallback, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw Object.assign(new Error(label + ' tidak valid.'), {status:400, safeAiError:true});
  }
  return value;
}
function isolationOptions(args = {}) {
  return {minMonths:integer(args.minMonths, 2, 24, 'Batas bulan isolir'), page:integer(args.page, 1, 1000, 'Halaman')};
}
// Subtract calendar months in WIB, clamping month-end (31 March -> 28/29 February).
function cutoffFor(now, months) {
  const local = new Date(now.getTime() + 7 * 3600000);
  const day = local.getUTCDate();
  local.setUTCDate(1);
  local.setUTCMonth(local.getUTCMonth() - months);
  const last = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth()+1, 0)).getUTCDate();
  local.setUTCDate(Math.min(day, last));
  return new Date(local.getTime() - 7 * 3600000).toISOString();
}
function createIsolationReport({db, instance, now = () => new Date()}) {
  return function isolationReport(args = {}) {
    const {minMonths,page} = isolationOptions(args), at = now(), cutoff = cutoffFor(at,minMonths), limit = 20;
    return db.transaction(() => {
      const base = `FROM customers c LEFT JOIN customer_lifecycle l ON l.customer_id=c.id WHERE c.status='suspended'`;
      const known = `l.verified=1 AND datetime(l.suspended_since) IS NOT NULL AND datetime(l.suspended_since)<=datetime(@at)`;
      const params = {at:at.toISOString(), cutoff};
      const counts = db.prepare(`SELECT COUNT(*) totalIsolated,
        COALESCE(SUM(CASE WHEN ${known} THEN 0 ELSE 1 END),0) unknownSinceCount,
        COALESCE(SUM(CASE WHEN ${known} AND datetime(l.suspended_since)<=datetime(@cutoff) THEN 1 ELSE 0 END),0) matchingCount ${base}`).get(params);
      const rows = db.prepare(`SELECT c.id,c.name,c.customer_code,l.suspended_since,
        CAST(julianday(@at)-julianday(l.suspended_since) AS INTEGER) days
        ${base} AND ${known} AND datetime(l.suspended_since)<=datetime(@cutoff)
        ORDER BY datetime(l.suspended_since),c.id LIMIT @limit OFFSET @offset`).all({...params,limit,offset:(page-1)*limit});
      return {source:'Status suspended billing dan tanggal isolir terverifikasi di Tindak Lanjut Pelanggan; bukan jumlah invoice menunggak atau pemeriksaan router',
        checkedAt:at.toISOString(),instance:String(instance || 'lokal').slice(0,60),minMonths,cutoff,definition:'Masih berstatus isolir dan sudah minimal '+minMonths+' bulan kalender WIB berdasarkan tanggal isolir terverifikasi. Nonaktif tidak termasuk.',
        ...counts,page,pageSize:limit,hasMore:page*limit<counts.matchingCount,
        customers:rows.map(r=>({id:r.id,name:String(r.name||'').slice(0,100),code:String(r.customer_code||'').slice(0,40),isolatedSince:r.suspended_since,isolatedDays:r.days,url:'/admin/customers?openDetail='+r.id})),
        notes:['Tanggal isolir yang belum terverifikasi, kosong, tidak valid atau di masa depan tidak dihitung sebagai isolir lama. Durasi kelompok ini belum diketahui; jangan menyebut mereka belum mencapai batas bulan.','Dua invoice belum bayar tidak membuktikan dua bulan isolir. Ini pembacaan data; tidak menonaktifkan pelanggan.'],
        links:[{label:'Verifikasi tanggal dan tindak lanjut isolir',url:'/admin/customer-lifecycle'}]};
    })();
  };
}
module.exports={createIsolationReport,isolationOptions,cutoffFor};
