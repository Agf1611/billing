const {customerId}=require('./operationalAiContext');
function createCashierContext({db,cashierId,network,cash,instance=process.env.BILLING_INSTANCE_ID||global.appSettings?.port||process.env.PORT||'lokal'}={}){
  cashierId=customerId(cashierId);
  function assertActive(){const row=db.prepare('SELECT id,name,username FROM cashiers WHERE id=? AND is_active=1').get(cashierId);if(!row)throw Object.assign(new Error('Akses kasir tidak aktif.'),{status:403,safeAiError:true});return row;}
  const wrap=(source,data)=>({source,checkedAt:new Date().toISOString(),instance:String(instance).slice(0,60),...data});
  function permissionStamp(){const row=assertActive();return require('crypto').createHash('sha256').update(JSON.stringify(row)).digest('hex');}
  function assertCustomer(id){assertActive();network.detail(customerId(id));return Number(id);}
  function search(query){assertActive();return network.search(query);}
  function detail(id){assertCustomer(id);const data=network.detail(id);return {...data,source:'Data layanan dan tagihan pelanggan untuk kasir; pembayaran melalui formulir resmi'};}
  function overview(){assertActive();return wrap('Panduan pekerjaan kasir; bukan laporan keuangan perusahaan',{scope:'Tagihan pelanggan terpilih dan uang yang tercatat dipegang kasir ini saja.',steps:['Cari dan pilih pelanggan sebelum membaca tagihannya.','Periksa periode, nominal dan tujuan dana pada formulir pembayaran.','Pencatat pengeluaran bukan otomatis pemilik uang. Pilih sumber kas/bank yang benar.','Setoran memindahkan dana, bukan pendapatan baru.'],links:[{label:'Tagihan',url:'/admin/billing'},{label:'Pencatatan keuangan',url:'/admin/bookkeeping'}]});}
  function summary(value){
    assertActive();const p=require('./operationalAiReports').period(value),ledger=cash||require('./cashLedgerService');
    const row=ledger.getCashBalances({month:p.month,year:p.year}).find(r=>r.role==='cashier'&&Number(r.entityId)===cashierId)||{};
    const num=v=>Number(v||0);
    return wrap('Service kas petugas; hanya pemegang kas akun kasir yang sedang login',{period:p.value,scope:'Arus bulan terpilih untuk uang milik pemegang kas ini. Posisi sisa kumulatif; bukan semua transaksi yang dicatat kasir dan bukan saldo rekening perusahaan.',periodFlow:{invoiceIncome:num(row.invoiceIncome),manualIncome:num(row.manualIncome),expense:num(row.expense),settlementIn:num(row.settlementIn),settlementOut:num(row.settlementOut),invoiceCount:num(row.invoiceCount)},heldAmount:num(row.currentBalance),reconciliationAmount:num(row.cashShortfall),pendingSettlementAmount:num(row.pendingSettlementAmount),availableToSettle:num(row.availableToSettle),notes:['Pencatat pengeluaran berbeda dari sumber uang. Pengeluaran dari rekening perusahaan tidak otomatis mengurangi uang kasir.','Selisih rekonsiliasi bukan utang otomatis; periksa catatan bersama admin.','Tidak mencakup saldo bank perusahaan atau uang petugas lain.'],links:[{label:'Pembukuan dan setoran',url:'/admin/bookkeeping'}]});
  }
  return {role:'cashier',assertActive,assertCustomer,permissionStamp,search,detail,overview,issues:overview,summary};
}
module.exports={createCashierContext};
