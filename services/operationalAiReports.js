// Read existing report calculations. No synchronization, posting or reconciliation here.
function period(value, now = new Date()) {
  const current = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit'}).formatToParts(now);
  const fallback = current.find(p=>p.type==='year').value+'-'+current.find(p=>p.type==='month').value;
  const raw=value==null||value===''?fallback:value;
  if(typeof raw!=='string'||! /^(20\d{2})-(0[1-9]|1[0-2])$/.test(raw)||Number(raw.slice(0,4))<=2000)throw Object.assign(new Error('Pilih bulan laporan yang valid (2001–2099, YYYY-MM).'),{status:400,safeAiError:true});
  return {value:raw,year:Number(raw.slice(0,4)),month:Number(raw.slice(5))};
}
function createReports({db,accounts,bookkeeping,cash,inventory,instance=process.env.BILLING_INSTANCE_ID||global.appSettings?.port||process.env.PORT||'lokal'}={}) {
  const wrap=(source,data)=>({source,checkedAt:new Date().toISOString(),instance:String(instance).slice(0,60),...data});
  const number=v=>Number(v||0),text=v=>String(v||'').slice(0,100);
  function finance(value){
    const p=period(value);
    const a=accounts||require('./financialAccountService'),b=bookkeeping||require('./bookkeepingService'),c=cash||require('./cashLedgerService');
    // Keep the source calculations unchanged and read one consistent SQLite snapshot.
    return db.transaction(()=>{
      const summary=b.getSummary(p),balances=a.getAccountBalances(p),holders=c.getCashBalances(),settlements=c.getSettlementSummary(p),journal=b.listEntries({...p,limit:21});
      const staffRoles=['cashier','technician','collector','sales','agent'];
      const staff=holders.filter(r=>staffRoles.includes(r.role));
      return wrap('Service pembukuan, akun keuangan dan kas petugas pada instance ini',{
        period:p.value,
        periodFlow:{income:number(summary.total_income),expense:number(summary.total_expense),incomeCount:number(summary.income_count),expenseCount:number(summary.expense_count)},
        balancesScope:'Posisi kumulatif sesuai laporan akun saat dibaca; bukan saldo langsung bank. Tidak dibatasi bulan laporan.',
        accounts:balances.slice(0,30).map(r=>({id:r.id,name:text(r.name),channel:a.channelForAccount(r),balance:number(r.currentBalance),periodIncome:number(r.periodIncome),periodExpense:number(r.periodExpense),needsReconciliation:!!r.needsReconciliation})),
        accountsHasMore:balances.length>30,
        staff:{scope:'Uang kumulatif yang masih di petugas; terpisah dari saldo kas/bank. Pengaju pencatatan bukan otomatis sumber uang.',holderCount:staff.length,heldAmount:staff.reduce((n,r)=>n+number(r.currentBalance),0),reconciliationAmount:staff.reduce((n,r)=>n+number(r.cashShortfall),0),pendingSettlementAmount:staff.reduce((n,r)=>n+number(r.pendingSettlementAmount),0),holders:staff.slice(0,20).map(r=>({role:r.role,name:text(r.name),balance:number(r.currentBalance),reconciliationAmount:number(r.cashShortfall),pendingSettlementAmount:number(r.pendingSettlementAmount)})),hasMore:staff.length>20},
        settlements:{period:p.value,count:number(settlements.totalCount),amount:number(settlements.totalAmount),note:'Perpindahan dana internal; jangan ditambahkan ke pendapatan.'},
        journal:{scope:'Maksimal 20 catatan terbaru bulan terpilih, termasuk catatan batal. Total arus hanya catatan posted; daftar ini bukan seluruh transaksi.',hasMore:journal.length>20,rows:journal.slice(0,20).map(r=>({id:r.id,date:r.entry_date,type:r.type,status:r.status||'posted',category:text(r.category),amount:number(r.amount),account:text(r.financial_account_name||'Belum ditentukan')}))},
        notes:['Dana payment_gateway tetap di gateway sampai pencairan dicatat. Jangan dianggap sudah ada di BRI/BJB/kas.','Saldo awal dan transfer internal bukan pendapatan bulan ini. Angka hanya mengikuti pencatatan yang tersedia.'],
        links:[{label:'Pembukuan, posisi dana dan jurnal',url:'/admin/bookkeeping?month='+p.month+'&year='+p.year},{label:'Laporan keuangan',url:'/admin/reports?month='+p.month+'&year='+p.year}]
      });
    })();
  }
  function stock(value){
    const p=period(value);
    const inv=inventory||require('./inventoryService');
    return db.transaction(()=>{
      const items=inv.getAllItems(),summary=inv.getInventorySummary(items),locations=inv.getStockLocationSummary(),journal=inv.listInventoryJournal({...p,limit:21});
      const low=items.filter(i=>number(i.stock_available)<=number(i.min_stock));
      return wrap('Service inventaris; kondisi dan lokasi yang tercatat, bukan pemeriksaan fisik',{
        scope:'Stok saat dibaca, tidak mengikuti bulan keuangan. Stok tersedia dapat berada di berbagai lokasi; nama lokasi tidak membuktikan barang ada di kantor.',
        itemTypes:summary.itemTypes,lowTypes:summary.low,outTypes:summary.out,brokenTypes:summary.brokenTypes,
        units:Object.entries(summary.units).slice(0,20).map(([unit,v])=>({unit:text(unit),available:v.available,assigned:v.assigned,broken:v.broken,total:v.total})),unitsHasMore:Object.keys(summary.units).length>20,
        lowStock:low.slice(0,20).map(i=>({id:i.id,name:text(i.name),unit:text(i.unit||'pcs'),available:number(i.stock_available),minimum:number(i.min_stock)})),lowStockHasMore:low.length>20,
        locations:locations.rows,locationsHasMore:locations.hasMore,
        journal:{period:p.value,hasMore:journal.length>20,rows:journal.slice(0,20).map(r=>({id:r.id,date:r.created_at,item:text(r.item_name),unit:text(r.unit||'pcs'),type:text(r.type),quantity:number(r.quantity),destinationType:text(r.destination_type),destination:text(r.destination_label)}))},
        notes:['Jangan menjumlahkan satuan berbeda seperti meter dan pcs.','Assigned berarti dialokasikan pelanggan; available berdasarkan kondisi layak. Rusak dan hilang ditampilkan terpisah. Lokasi kosong perlu dilengkapi pada formulir inventaris.'],
        links:[{label:'Inventaris dan jurnal barang',url:'/admin/inventory'}]
      });
    })();
  }
  return {finance,stock};
}
module.exports={createReports,period};
