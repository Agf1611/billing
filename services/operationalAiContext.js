// Fixed, bounded read projections; no secrets or free-form SQL enter AI context.
function invalid(message, status=400) { throw Object.assign(new Error(message),{status,safeAiError:true}); }
function customerId(value) {
  if (!/^[1-9]\d{0,9}$/.test(String(value || ''))) invalid('Pilih ID pelanggan yang valid.');
  return Number(value);
}
function timestamp(value) {
  if (!value) return null;
  const date=new Date(/^[0-9-]+ [0-9:]+$/.test(value) ? value.replace(' ','T')+'Z' : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function createContext({db,diagnose,instance=process.env.BILLING_INSTANCE_ID || global.appSettings?.port || process.env.PORT || 'lokal'}={}) {
  const reports=require('./operationalAiReports').createReports({db,instance});
  const pending=new Map(),cache=new Map();
  function envelope(source,data) { return {source,checkedAt:new Date().toISOString(),instance:String(instance).slice(0,60),...data}; }
  function detail(id) {
    id=customerId(id);
    const row=db.prepare(`SELECT c.id,c.name,c.customer_code,c.status,p.name AS package_name,a.name AS area_name
      FROM customers c LEFT JOIN packages p ON p.id=c.package_id LEFT JOIN service_areas a ON a.id=c.area_id WHERE c.id=?`).get(id);
    if (!row) invalid('Pelanggan tidak ditemukan pada server ini.',404);
    const customer={id:row.id,name:String(row.name||'').slice(0,100),code:String(row.customer_code||'').slice(0,40),status:String(row.status||'').slice(0,30),package:String(row.package_name||'').slice(0,100),area:String(row.area_name||'').slice(0,100)};
    const invoices=db.prepare(`SELECT period_year AS year,period_month AS month,COUNT(*) AS count,COALESCE(SUM(amount),0) AS amount
      FROM invoices WHERE customer_id=? AND status='unpaid' GROUP BY period_year,period_month ORDER BY period_year DESC,period_month DESC LIMIT 13`).all(id);
    const total=db.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(amount),0) AS amount FROM invoices WHERE customer_id=? AND status='unpaid'").get(id);
    return envelope('Database pelanggan dan invoice; semua periode tagihan belum bayar',{customer,billing:{unpaidCount:total.count,unpaidAmount:total.amount,periods:invoices,periodLimit:13},links:[{label:'Detail pelanggan',url:'/admin/customers?openDetail='+id}]});
  }
  function search(query) {
    if (typeof query !== 'string' || query.trim().length < 2 || query.length > 100) invalid('Ketik nama atau kode pelanggan minimal 2, maksimal 100 karakter.');
    const escaped=query.trim().replace(/[\\%_]/g,'\\$&');
    const rows=db.prepare(`SELECT c.id,c.name,c.customer_code,a.name AS area_name FROM customers c LEFT JOIN service_areas a ON a.id=c.area_id
      WHERE c.name LIKE ? ESCAPE '\\' OR c.customer_code LIKE ? ESCAPE '\\' ORDER BY c.name,c.id LIMIT 21`).all('%'+escaped+'%','%'+escaped+'%');
    return envelope('Pencarian database instance ini; pilih satu pelanggan sebelum pemeriksaan',{customers:rows.slice(0,20).map(r=>({id:r.id,name:String(r.name||'').slice(0,100),code:String(r.customer_code||'').slice(0,40),area:String(r.area_name||'').slice(0,100)})),hasMore:rows.length>20});
  }
  function issues() {
    const rows=db.prepare(`SELECT id,source_type,customer_id,severity,status,last_seen_at FROM operational_exceptions
      WHERE status IN ('open','acknowledged') ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,last_seen_at DESC LIMIT 20`).all();
    return envelope('Antrean Perlu Tindakan yang ada; maksimal 20, kritis lebih dahulu',{issues:rows.map(r=>({id:r.id,type:r.source_type,customerId:r.customer_id,severity:r.severity,status:r.status,lastSeenAt:timestamp(r.last_seen_at)})),links:[{label:'Buka Perlu Tindakan',url:'/admin/service-operations'}]});
  }
  function tickets(id) {
    id=customerId(id);detail(id);
    const rows=db.prepare(`SELECT t.id,t.status,t.category,t.priority,t.updated_at,t.response_due_at,t.resolution_due_at,tech.name AS technician_name
      FROM tickets t LEFT JOIN technicians tech ON tech.id=t.technician_id
      WHERE t.customer_id=? AND t.archived_at IS NULL ORDER BY CASE WHEN t.status IN ('resolved','cancelled') THEN 1 ELSE 0 END,t.updated_at DESC,t.id DESC LIMIT 10`).all(id);
    const tasks=db.prepare(`SELECT tt.id,tt.status,tt.task_type,tt.scheduled_start_at,tt.scheduled_end_at,tt.updated_at,tech.name AS technician_name
      FROM technician_tasks tt LEFT JOIN technicians tech ON tech.id=tt.technician_id WHERE tt.customer_id=?
      ORDER BY CASE WHEN tt.status IN ('done','cancelled') THEN 1 ELSE 0 END,tt.updated_at DESC,tt.id DESC LIMIT 10`).all(id);
    return envelope('Tiket tidak diarsipkan dan tugas pelanggan; masing-masing maksimal 10 terbaru',{customerId:id,tickets:rows.map(r=>({id:r.id,status:r.status,category:r.category,priority:r.priority,technician:String(r.technician_name||'Belum ditugaskan').slice(0,100),updatedAt:timestamp(r.updated_at),responseDueAt:timestamp(r.response_due_at),resolutionDueAt:timestamp(r.resolution_due_at),url:'/admin/tickets/'+r.id})),tasks:tasks.map(r=>({id:r.id,status:r.status,type:r.task_type,technician:String(r.technician_name||'Belum ditugaskan').slice(0,100),scheduledStart:timestamp(r.scheduled_start_at),scheduledEnd:timestamp(r.scheduled_end_at),updatedAt:timestamp(r.updated_at)})),links:[{label:'Tugas teknisi',url:'/admin/technician-tasks'},{label:'Tiket pelanggan',url:'/admin/tickets?search='+id}]});
  }
  async function diagnostics(id) {
    id=customerId(id);detail(id);
    const cached=cache.get(id);
    if (cached && Date.now()-cached.at < 30000) return {...cached.result,cached:true};
    if (pending.has(id)) invalid('Pemeriksaan pelanggan ini masih berjalan. Tunggu sebelum mencoba lagi.',409);
    if (pending.size >= 4) invalid('Pemeriksaan jaringan sedang penuh. Coba sebentar lagi.',429);
    let timer;
    const work=Promise.resolve().then(()=>diagnose(id)).then(raw=>{
      const state=v=>['online','offline','unknown','error','not_found','not_used','disabled','not_configured'].includes(v)?v:'unknown';
      const signal=raw.genieacs?.signal;
      const result=envelope('Diagnostik MikroTik/RADIUS dan data ACS terakhir; lastInform bukan uji koneksi langsung',{
        customerId:id,observedAt:timestamp(raw.timestamp),
        mikrotik:{status:state(raw.mikrotik?.status)},
        radius:{status:state(raw.freeradius?.status)},
        acs:{status:state(raw.genieacs?.status),signal:signal !== null && signal !== undefined && signal !== '' && Number.isFinite(Number(signal)) ? Number(signal) : null,lastInformAt:timestamp(raw.genieacs?.lastInformAt),connectedDevices:Number.isFinite(Number(raw.genieacs?.connectedDevices)) && raw.genieacs?.connectedDevices !== null ? Number(raw.genieacs.connectedDevices) : null},
        cached:false
      });
      if(cache.size>=100)cache.delete(cache.keys().next().value);
      cache.set(id,{at:Date.now(),result});return result;
    }).finally(()=>pending.delete(id));
    pending.set(id,work);
    // A timeout does not cancel the underlying router read. Keep its live promise in pending
    // until settled so retry cannot pile up more router requests for this customer.
    try { return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('Pemeriksaan jaringan belum selesai. Hasil belum diketahui; coba lagi nanti.'),{status:504,safeAiError:true})),15000);})]); }
    catch(e) {if(e.safeAiError)throw e;invalid('Pemeriksaan jaringan tidak tersedia. Status perangkat belum diketahui.',502);}
    finally{clearTimeout(timer);}
  }
  function customersSummary(value){
    const p=require('./operationalAiReports').period(value);
    return db.transaction(()=>{
      const rows=db.prepare('SELECT status,COUNT(*) count FROM customers GROUP BY status').all();
      const counts=Object.fromEntries(rows.map(r=>[String(r.status||'unknown'),r.count]));
      const unpaid=db.prepare("SELECT COUNT(*) invoiceCount,COUNT(DISTINCT customer_id) customerCount,COALESCE(SUM(amount),0) amount FROM invoices WHERE status='unpaid' AND period_year=? AND period_month=?").get(p.year,p.month);
      const all=db.prepare("SELECT COUNT(*) invoiceCount,COUNT(DISTINCT customer_id) customerCount,COALESCE(SUM(amount),0) amount FROM invoices WHERE status='unpaid'").get();
      return envelope('Status pelanggan dan invoice database billing; bukan pembacaan profil router langsung',{total:rows.reduce((n,r)=>n+r.count,0),active:counts.active||0,isolated:counts.suspended||0,inactive:counts.inactive||0,byStatus:counts,isolationDefinition:'Terisolir berarti status suspended di billing. Nonaktif/inactive terpisah; status router belum diverifikasi.',unpaid:{period:p.value,...unpaid},unpaidAllPeriods:all,links:[{label:'Pelanggan',url:'/admin/customers'},{label:'Tagihan bulan laporan',url:'/admin/billing?month='+p.month+'&year='+p.year}]});
    })();
  }
  return {search,detail,tickets,diagnostics,issues,customersSummary,customerReport:require('./operationalAiCustomerReports').createCustomerReports({db,instance}),qualityReport:require('./operationalAiDataQuality').createQualityReport({db,instance}),isolationReport:require('./operationalAiCustomerLifecycle').createIsolationReport({db,instance}),finance:reports.finance,stock:reports.stock};
}
module.exports={createContext,customerId};
