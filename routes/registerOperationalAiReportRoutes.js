'use strict';
const fail=(message,status=400)=>Object.assign(new Error(message),{status,safeAiError:true});
function queryOptions(q){
  const out={};for(const k of ['view','period','status'])if(q[k]!==undefined)out[k]=q[k];
  for(const k of ['page','minPeriods','dueDays'])if(q[k]!==undefined){if(typeof q[k]!=='string'||!/^\d{1,5}$/.test(q[k]))throw fail('Filter angka tidak valid.');out[k]=Number(q[k]);}
  return out;
}
function workbook(report,kind){
  const XLSX=require('xlsx'),wb=XLSX.utils.book_new();
  const add=(name,rows)=>{const safe=rows.length?rows:[{Keterangan:'Tidak ada data sesuai filter.'}];const ws=XLSX.utils.json_to_sheet(safe);ws['!cols']=Object.keys(safe[0]).map(()=>({wch:26}));XLSX.utils.book_append_sheet(wb,ws,name);};
  add('Keterangan',[{Laporan:report.title||kind,Sumber:report.source,Server:report.instance,Dibaca:report.checkedAt,Periode:report.period||'Posisi saat dibaca',Cakupan:report.scope||report.balancesScope||'',Jumlah:report.total??report.matchingCount??'',Terpotong:report.exportTruncated?'Ya, maksimal 5000 baris':'Lihat batas pada masing-masing bagian',Catatan:(report.notes||[]).join(' ')}]);
  if(report.query)add('Filter',[{Jenis:report.query.view,StatusPelanggan:({all:'Semua',active:'Aktif',suspended:'Isolir',inactive:'Nonaktif'})[report.query.status],Bulan:report.query.period,MinimalPeriode:report.query.minPeriods,RentangHari:report.query.dueDays}]);
  const bounds=[];
  if(report.accounts)bounds.push({Bagian:'Posisi akun',Cakupan:report.balancesScope||'',Batas:'Maksimal 30 akun',MasihAdaData:report.accountsHasMore?'Ya':'Tidak'});
  if(report.staff)bounds.push({Bagian:'Kas petugas',Cakupan:report.staff.scope,Batas:'Maksimal 20 petugas',MasihAdaData:report.staff.hasMore?'Ya':'Tidak'});
  if(report.journal)bounds.push({Bagian:'Jurnal terbaru',Cakupan:report.journal.scope||'Maksimal 20 catatan terbaru bulan terpilih; bukan jurnal lengkap.',Batas:'20 catatan',MasihAdaData:report.journal.hasMore?'Ya':'Tidak'});
  if(report.lowStock)bounds.push({Bagian:'Stok menipis',Cakupan:report.scope,Batas:'Maksimal 20 jenis',MasihAdaData:report.lowStockHasMore?'Ya':'Tidak'});
  if(report.locations)bounds.push({Bagian:'Lokasi stok',Cakupan:report.scope,Batas:'Mengikuti batas ringkasan inventaris',MasihAdaData:report.locationsHasMore?'Ya':'Tidak'});
  if(bounds.length)add('Batas rekap',bounds);
  if(report.customers)add('Pelanggan',report.customers.map(c=>({Kode:c.code,Nama:c.name,Status:c.status||'suspended',Invoice:c.invoiceCount??'',PeriodeMenunggak:c.unpaidPeriods??'',BelumDibayar:c.unpaidAmount??'',JatuhTempo:c.earliestDue||'',MulaiIsolir:c.isolatedSince||'',HariIsolir:c.isolatedDays??''})));
  if(report.accounts)add('Posisi akun',report.accounts.map(a=>({Akun:a.name,Kanal:a.channel,Saldo:a.balance,PemasukanBulan:a.periodIncome,PengeluaranBulan:a.periodExpense,PerluRekonsiliasi:a.needsReconciliation?'Ya':'Tidak'})));
  if(report.staff)add('Kas petugas',report.staff.holders.map(h=>({Nama:h.name,Peran:h.role,UangDipegang:h.balance,Selisih:h.reconciliationAmount,MenungguSetor:h.pendingSettlementAmount})));
  if(report.periodFlow)add('Arus bulan',[report.periodFlow]);
  if(report.journal)add('Jurnal terbaru',report.journal.rows);
  if(report.lowStock)add('Stok menipis',report.lowStock);
  if(report.locations)add('Lokasi stok',report.locations);
  if(report.units)add('Satuan stok',report.units);
  if(kind==='cash')add('Kas saya',[{Dipegang:report.heldAmount,SiapSetor:report.availableToSettle,MenungguSetoran:report.pendingSettlementAmount,Selisih:report.reconciliationAmount}]);
  if(report.tickets)add('Tiket saya',report.tickets);
  if(report.tasks)add('Tugas saya',report.tasks);
  if(report.checks)add('Perlu dilengkapi',report.checks);
  return XLSX.write(wb,{bookType:'xlsx',type:'buffer'});
}
module.exports=function register(router,{base,guard,context,role}){
  const read=(req,exporting=false)=>{
    const ctx=context(req),kind=req.params.kind;
    if(role==='admin'){
      if(kind==='customers')return ctx.customerReport(queryOptions(req.query),exporting);
      if(kind==='isolation'){
        const n=k=>req.query[k]===undefined?undefined:Number(req.query[k]);
        const r=ctx.isolationReport({minMonths:n('minMonths'),page:n('page')});
        // Export uses only this page; metadata makes the boundary explicit.
        r.scope='Halaman '+r.page+', maksimal 20; '+r.matchingCount+' total cocok. Tanggal belum terverifikasi: '+r.unknownSinceCount;return r;
      }
      if(kind==='finance')return ctx.finance(req.query.period);
      if(kind==='stock')return ctx.stock(req.query.period);
      if(kind==='quality')return ctx.qualityReport();
    }
    if(role==='cashier'&&kind==='cash')return ctx.summary(req.query.period);
    if(role==='technician'&&kind==='work')return ctx.issues();
    throw fail('Laporan tidak tersedia untuk peran Anda.',403);
  };
  router.get(base+'reports/:kind',guard,(req,res)=>{try{res.set('Cache-Control','no-store').json({ok:true,report:read(req)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Laporan belum tersedia.'});}});
  router.get(base+'reports/:kind/export',guard,(req,res)=>{try{const report=read(req,true),file=workbook(report,req.params.kind);res.set({'Cache-Control':'no-store','Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="rekap-'+req.params.kind+'.xlsx"'}).send(file);}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Ekspor belum tersedia.'});}});
};
module.exports.workbook=workbook;
module.exports.queryOptions=queryOptions;
