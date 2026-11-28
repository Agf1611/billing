'use strict';
const {period}=require('./operationalAiReports');
const kinds=['unpaid_period','arrears','overdue','due_soon','unknown_isolation'];
function fail(message){throw Object.assign(new Error(message),{status:400,safeAiError:true});}
function options(input={}){
  if(!input||typeof input!=='object'||Array.isArray(input))fail('Filter rekap tidak valid.');
  if(Object.keys(input).some(k=>!['view','period','page','minPeriods','dueDays','status'].includes(k)))fail('Filter rekap tidak diizinkan.');
  const n=(key,fallback,min,max)=>{const v=input[key]===undefined?fallback:input[key];if(!Number.isInteger(v)||v<min||v>max)fail('Filter '+key+' tidak valid.');return v;};
  const view=input.view||'unpaid_period',status=input.status||'all';
  if(!kinds.includes(view)||!['all','active','suspended','inactive'].includes(status))fail('Jenis rekap atau status tidak valid.');
  return {view,status,period:period(input.period).value,page:n('page',1,1,10000),minPeriods:n('minPeriods',2,1,24),dueDays:n('dueDays',7,0,30)};
}
function createCustomerReports({db,instance,now=()=>new Date()}){
  return function customerReport(input={},exporting=false){
    const q=options(input),at=now(),today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).format(at),p=period(q.period);
    const limit=exporting?5000:20,offset=exporting?0:(q.page-1)*limit;
    // Invoice due snapshots are authoritative; legacy invoices use customer isolate_day,
    // matching the existing billing fallback, clamped to the actual month's last day.
    const due=`CASE WHEN i.due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(i.due_date) IS NOT NULL THEN date(i.due_date)
      ELSE printf('%04d-%02d-%02d',i.period_year,i.period_month,
        MIN(MAX(1,COALESCE(i.due_day_snapshot,c.isolate_day,10)),CAST(strftime('%d',date(printf('%04d-%02d-01',i.period_year,i.period_month),'+1 month','-1 day')) AS INTEGER))) END`;
    let invFilter='';if(q.view==='unpaid_period')invFilter=' AND i.period_year=@year AND i.period_month=@month';
    if(q.view==='overdue')invFilter=' AND due<@today';
    if(q.view==='due_soon')invFilter=" AND due>=@today AND due<=date(@today,'+'||@days||' days')";
    const unknown=`(l.verified IS NOT 1 OR datetime(l.suspended_since) IS NULL OR datetime(l.suspended_since)>datetime(@at))`;
    const cte=`WITH unpaid AS (SELECT i.customer_id,i.period_year,i.period_month,i.amount,${due} due
      FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.status='unpaid'), totals AS (
      SELECT i.customer_id,COUNT(*) invoice_count,COUNT(DISTINCT printf('%04d-%02d',i.period_year,i.period_month)) period_count,
      SUM(i.amount) unpaid_amount,MIN(due) earliest_due FROM unpaid i WHERE 1=1 ${invFilter} GROUP BY i.customer_id)
      SELECT c.id,c.name,c.customer_code,c.status,COALESCE(t.invoice_count,0) invoice_count,COALESCE(t.period_count,0) period_count,
        COALESCE(t.unpaid_amount,0) unpaid_amount,t.earliest_due,l.suspended_since
      FROM customers c LEFT JOIN totals t ON t.customer_id=c.id LEFT JOIN customer_lifecycle l ON l.customer_id=c.id
      WHERE (@status='all' OR c.status=@status) AND ${q.view==='unknown_isolation'?"c.status='suspended' AND "+unknown:q.view==='arrears'?'t.period_count>=@minPeriods':'t.invoice_count>0'}`;
    const params={year:p.year,month:p.month,today,at:at.toISOString(),days:q.dueDays,status:q.status,minPeriods:q.minPeriods};
    return db.transaction(()=>{
      const summary=db.prepare('SELECT COUNT(*) total,COALESCE(SUM(unpaid_amount),0) totalAmount FROM ('+cte+')').get(params);
      const rows=db.prepare(cte+' ORDER BY unpaid_amount DESC,c.name,c.id LIMIT @limit OFFSET @offset').all({...params,limit,offset});
      const labels={unpaid_period:'Belum bayar bulan '+p.value,arrears:'Tunggakan minimal '+q.minPeriods+' periode',overdue:'Tagihan lewat jatuh tempo',due_soon:'Jatuh tempo dalam '+q.dueDays+' hari',unknown_isolation:'Tanggal isolir perlu verifikasi'};
      return {source:'Database pelanggan, invoice unpaid dan tanggal isolir yang tercatat; hanya baca',checkedAt:at.toISOString(),instance:String(instance||'lokal'),reportKind:'customers',query:q,title:labels[q.view],period:q.view==='unpaid_period'?p.value:null,
        total:summary.total,totalAmount:summary.totalAmount,page:q.page,pageSize:limit,hasMore:offset+rows.length<summary.total,exportTruncated:exporting&&summary.total>limit,
        notes:[q.view==='arrears'?'Periode berbeda yang belum lunas, tidak harus berturut-turut. Bukan durasi isolir.':q.view==='unknown_isolation'?'Lama isolir belum diketahui; tanggal harus diverifikasi dari bukti, jangan ditebak.':'Hanya invoice berstatus unpaid. Pembayaran masih pending belum dianggap lunas.','Nominal adalah invoice sesuai filter, bukan saldo bank/kas atau seluruh tunggakan bila filter bulan tertentu.','Tanggal jatuh tempo mengikuti snapshot invoice; data lama memakai hari isolir pelanggan (default 10) sesuai perhitungan billing.'],
        customers:rows.map(r=>({id:r.id,name:String(r.name||'').slice(0,100),code:String(r.customer_code||'').slice(0,40),status:r.status,invoiceCount:r.invoice_count,unpaidPeriods:r.period_count,unpaidAmount:r.unpaid_amount,earliestDue:r.earliest_due,isolationDateNeedsReview:q.view==='unknown_isolation',url:'/admin/customers?openDetail='+r.id})),
        links:[{label:q.view==='unknown_isolation'?'Verifikasi tanggal isolir':'Buka tagihan',url:q.view==='unknown_isolation'?'/admin/customer-lifecycle':'/admin/billing?month='+p.month+'&year='+p.year}]};
    })();
  };
}
module.exports={createCustomerReports,options,kinds};
