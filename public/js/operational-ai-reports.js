(() => {
  'use strict';
  const $=id=>document.getElementById(id),root=$('ai-reports');if(!root)return;
  const month=$('ai-report-period');
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit'}).formatToParts(new Date());
  if(!month.value)month.value=parts.find(p=>p.type==='year').value+'-'+parts.find(p=>p.type==='month').value;
  const el=(tag,text)=>{const x=document.createElement(tag);x.textContent=text;return x;};
  const money=n=>'Rp '+Number(n||0).toLocaleString('id-ID');
  function table(target,headers,rows){const wrap=el('div','');wrap.className='ai-report-table';const t=el('table',''),thead=el('thead',''),tr=el('tr','');headers.forEach(h=>tr.append(el('th',h)));thead.append(tr);t.append(thead);const body=el('tbody','');rows.forEach(r=>{const row=el('tr','');r.forEach(v=>row.append(el('td',String(v))));body.append(row);});t.append(body);wrap.append(t);target.append(wrap);}
  function render(target,r,type){
    target.replaceChildren();
    target.append(el('p',`Server ${r.instance} · ${r.source} · ${new Date(r.checkedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})} WIB`));
    if(type==='finance'){
      target.append(el('strong','Arus pembukuan · '+r.period));
      target.append(el('p',`Pemasukan ${money(r.periodFlow.income)} · Pengeluaran ${money(r.periodFlow.expense)}`));
      target.append(el('p',r.balancesScope));
      const channels={cash:'Kas',bank_transfer:'Bank',payment_gateway:'Payment gateway',other:'Lainnya'};
      table(target,['Posisi dana','Kelompok','Saldo tercatat'],r.accounts.map(a=>[a.name,channels[a.channel]||'Belum dipetakan',money(a.balance)+(a.needsReconciliation?' · Perlu rekonsiliasi':'')]));
      if(r.accountsHasMore)target.append(el('p','Menampilkan 30 akun; buka pembukuan untuk seluruh akun.'));
      target.append(el('p',`${r.staff.scope} Total ${money(r.staff.heldAmount)} · Menunggu persetujuan setor ${money(r.staff.pendingSettlementAmount)} · Perlu rekonsiliasi ${money(r.staff.reconciliationAmount)}`));
      if(r.staff.holders.length)table(target,['Petugas','Masih dipegang','Rekonsiliasi'],r.staff.holders.map(h=>[h.name,money(h.balance),money(h.reconciliationAmount)]));
      if(r.staff.hasMore)target.append(el('p','Rincian dibatasi 20 petugas; total mencakup semua petugas.'));
      target.append(el('p',`Setoran ${r.settlements.period}: ${r.settlements.count} perpindahan · ${money(r.settlements.amount)}. ${r.settlements.note}`));
      const journal=el('details','');journal.append(el('summary','Jurnal keuangan terbaru'));journal.append(el('p',r.journal.scope));table(journal,['Tanggal','Jenis / status','Kategori','Nominal','Akun'],r.journal.rows.map(j=>[j.date,j.type+' / '+j.status,j.category,money(j.amount),j.account]));if(r.journal.hasMore)journal.append(el('p','Masih ada catatan lainnya di pembukuan.'));target.append(journal);
    } else {
      target.append(el('p',r.scope));target.append(el('p',`${r.itemTypes} jenis barang · ${r.lowTypes} menipis · ${r.outTypes} habis · ${r.brokenTypes} jenis ada kerusakan`));
      table(target,['Satuan','Tersedia','Dipasang','Rusak','Total tanpa hilang'],r.units.map(u=>[u.unit,u.available,u.assigned,u.broken,u.total]));
      if(r.unitsHasMore)target.append(el('p','Rincian dibatasi 20 satuan.'));
      table(target,['Lokasi tercatat','Satuan','Tersedia','Dipasang','Rusak','Hilang'],r.locations.map(l=>[l.location,l.unit,l.available,l.assigned,l.broken,l.lost]));
      if(r.locationsHasMore)target.append(el('p','Menampilkan 20 kombinasi lokasi/satuan.'));
      target.append(el('strong','Perlu restok'));
      if(r.lowStock.length)table(target,['Barang','Tersedia','Minimum'],r.lowStock.map(i=>[i.name,i.available+' '+i.unit,i.minimum+' '+i.unit]));else target.append(el('p','Tidak ada barang di bawah atau sama dengan stok minimum.'));
      if(r.lowStockHasMore)target.append(el('p','Menampilkan 20 barang; buka inventaris untuk seluruh daftar.'));
      const journal=el('details','');journal.append(el('summary','Jurnal barang · '+r.journal.period));table(journal,['Waktu tercatat (UTC)','Barang','Mutasi','Jumlah','Tujuan tercatat'],r.journal.rows.map(j=>[j.date,j.item,j.type,j.quantity+' '+j.unit,j.destinationType+' · '+j.destination]));if(r.journal.hasMore)journal.append(el('p','Menampilkan 20 mutasi terbaru.'));target.append(journal);
    }
    (r.notes||[]).forEach(n=>target.append(el('p',n)));
    const links=el('div','');links.className='ai-links';for(const link of r.links||[]){if(!/^\/admin\//.test(link.url))continue;const a=el('a',link.label);a.href=link.url;links.append(a);}target.append(links);
  }
  for(const type of ['finance','stock']){
    let busy=false,controller;
    const button=$('ai-load-'+type),target=$('ai-report-'+type),message=$('ai-report-'+type+'-message');
    const clear=()=>{controller?.abort();target.replaceChildren();message.textContent='Bulan berubah. Muat ulang ringkasan.';};month.addEventListener('change',clear);
    button.addEventListener('click',async()=>{
      if(busy)return;if(!month.reportValidity())return;
      busy=true;button.disabled=true;target.replaceChildren();message.textContent='Mengambil laporan…';controller=new AbortController();const timer=setTimeout(()=>controller.abort(),20000);const selectedPeriod=month.value;
      try{
        const res=await fetch('/admin/api/operational-ai/'+type+'?period='+encodeURIComponent(selectedPeriod),{credentials:'same-origin',headers:{Accept:'application/json'},signal:controller.signal});const data=await res.json();
        if(!res.ok||!data.ok)throw new Error(data.error||'Sumber laporan tidak tersedia.');
        if(selectedPeriod!==month.value)return;render(target,data.report,type);message.textContent='Data laporan · hanya baca. Tidak menggunakan kuota Gemini.';
      }catch(e){message.textContent=e.name==='AbortError'?'Pengambilan dibatalkan atau terlalu lama. Silakan muat ulang.':e.message;}
      finally{clearTimeout(timer);busy=false;button.disabled=false;controller=null;}
    });
  }
})();
