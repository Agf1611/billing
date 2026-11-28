function createQualityReport({db,instance}){
  return ()=>db.transaction(()=>{
    const checks=[];
    const add=(label,sql,url)=>checks.push({label,count:db.prepare(sql).get().n,url});
    add('Tanggal isolir belum bisa dipastikan',"SELECT COUNT(*) n FROM customers c LEFT JOIN customer_lifecycle l ON l.customer_id=c.id WHERE c.status='suspended' AND (l.verified IS NOT 1 OR datetime(l.suspended_since) IS NULL OR datetime(l.suspended_since)>CURRENT_TIMESTAMP)",'/admin/customer-lifecycle');
    add('Catatan keuangan belum mempunyai akun sumber',"SELECT COUNT(*) n FROM bookkeeping_entries WHERE status='posted' AND financial_account_id IS NULL",'/admin/bookkeeping');
    add('Stok tersedia belum dicatat lokasinya',"SELECT COUNT(*) n FROM inventory_stock WHERE status='available' AND trim(COALESCE(location,''))=''",'/admin/inventory');
    add('Tugas aktif belum ditugaskan teknisi',"SELECT COUNT(*) n FROM technician_tasks WHERE status IN ('assigned','en_route','in_progress','waiting_customer') AND technician_id IS NULL",'/admin/technician-tasks');
    return {reportKind:'quality',title:'Data yang perlu dilengkapi',source:'Pemeriksaan kolom sumber billing; bukan bukti transaksi salah atau barang hilang',checkedAt:new Date().toISOString(),instance:String(instance||'lokal'),checks,notes:['Jumlah di sini berarti perlu diperiksa, bukan otomatis kesalahan atau utang.','Lengkapi dari bukti pada formulir resmi. AI tidak mengubah tanggal, akun sumber atau stok.'],links:checks.filter(c=>c.count>0).map(c=>({label:c.label,url:c.url}))};
  })();
}
module.exports={createQualityReport};
