(() => {
  'use strict';
  const publishSelection=detail=>{window.operationalAiSelection=detail;document.dispatchEvent(new CustomEvent('operational-ai-selection',{detail}));};
  const $ = id => document.getElementById(id);
  let busy = false;
  let selectedCustomer=null,analysisController=null;
  const labels = {activeWorkflows:'Proses layanan aktif',failedWorkflows:'Proses layanan gagal · seluruh riwayat',openExceptions:'Masalah terbuka',criticalExceptions:'Masalah kritis',stateMismatches:'Status layanan berbeda',stalePayments:'Pembayaran tertahan >24 jam',failedNotifications:'Notifikasi gagal · 24 jam'};
  async function api(endpoint, body, signal) {
    const controller = new AbortController();
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)controller.abort();
    const timer = setTimeout(() => controller.abort(),80000);
    try {
      const response = await fetch('/admin/api/operational-ai/' + endpoint, { method:body ? 'POST' : 'GET', credentials:'same-origin',signal:controller.signal,
        headers:{Accept:'application/json',...(body ? {'Content-Type':'application/json','x-csrf-token':document.querySelector('meta[name=csrf-token]')?.content || ''} : {})},
        ...(body ? {body:JSON.stringify(body)} : {}) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'Permintaan gagal.');
      return data;
    } catch(e) { if (e.name === 'AbortError') throw new Error(signal?.aborted?'Analisis dibatalkan.':'Koneksi terlalu lama. Muat ulang status sebelum mencoba lagi.'); throw e; }
    finally { clearTimeout(timer);signal?.removeEventListener('abort',abort); }
  }
  const formatTime=value=>value?new Date(value).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})+' WIB':'Belum tersedia';
  function element(tag,text,className) {const el=document.createElement(tag);el.textContent=text;if(className)el.className=className;return el;}
  function links(target,items) {target.replaceChildren(...items.filter(i=>/^\/admin\//.test(i.url||'')).map(i=>{const a=element('a',i.label);a.href=i.url;return a;}));}
  function showResults(data,target=$('ai-search-results')) {
    target.replaceChildren();
    for(const customer of data.customers || []) {
      const button=element('button',`${customer.name} · ${customer.code || '#'+customer.id} · ${customer.area || 'Area belum diisi'}`,'ai-customer-result');
      button.type='button';button.addEventListener('click',()=>selectCustomer(customer.id));target.append(button);
    }
    target.append(element('p',data.hasMore?'Lebih dari 20 hasil. Perjelas nama atau kode.':data.customers?.length?'Pilih satu pelanggan untuk melanjutkan.':'Tidak ada pelanggan yang cocok.','ai-muted'));
  }
  function renderWork(detail,work) {
    const target=$('ai-customer-work');target.replaceChildren();
    target.append(element('p',`${detail.billing.unpaidCount} tagihan belum dibayar · ${Number(detail.billing.unpaidAmount).toLocaleString('id-ID',{style:'currency',currency:'IDR',maximumFractionDigits:0})} · semua periode`));
    for(const period of detail.billing.periods || []) target.append(element('p',`${period.month}/${period.year}: ${period.count} invoice · Rp ${Number(period.amount).toLocaleString('id-ID')}`,'ai-muted'));
    target.append(element('p','Rincian menampilkan hingga 13 periode terakhir; total mencakup semua periode.','ai-muted'));
    target.append(element('strong','Tiket terkait'));
    if(!work.tickets.length)target.append(element('p','Tidak ada tiket yang belum diarsipkan.','ai-muted'));
    for(const ticket of work.tickets){const row=element('p',`#${ticket.id} · ${ticket.status} · ${ticket.technician} · ${formatTime(ticket.updatedAt)} `);const a=element('a','Buka tiket');a.href=ticket.url;row.append(a);target.append(row);}
    target.append(element('strong','Tugas teknisi'));
    if(!work.tasks.length)target.append(element('p','Tidak ada tugas terkait.','ai-muted'));
    for(const task of work.tasks)target.append(element('p',`#${task.id} · ${task.status} · ${task.technician} · Jadwal: ${formatTime(task.scheduledStart)}`));
  }
  function renderDiagnostics(data,target=$('ai-diagnostics')) {
    target.replaceChildren();
    if(data.error){target.append(element('p',data.error,'ai-muted'));return;}
    const status={online:'Online',offline:'Offline',unknown:'Belum diketahui',error:'Gagal diperiksa',not_found:'Belum ditemukan',not_used:'Tidak digunakan',disabled:'Nonaktif',not_configured:'Belum diatur'};
    target.append(element('p',`MikroTik: ${status[data.mikrotik.status] || 'Belum diketahui'} · RADIUS: ${status[data.radius.status] || 'Belum diketahui'}`));
    const acsStatus=data.acs.status==='offline'?'Laporan lama':data.acs.status==='online'?'Laporan terbaru':status[data.acs.status] || 'Belum diketahui';
    target.append(element('p',`ACS: ${acsStatus} · Sinyal: ${data.acs.signal==null?'-':data.acs.signal+' dBm'} · Perangkat: ${data.acs.connectedDevices ?? '-'}`));
    target.append(element('p',`Laporan modem terakhir: ${formatTime(data.acs.lastInformAt)}`,'ai-muted'));
    target.append(element('p',`${data.source} · ${formatTime(data.checkedAt)}${data.cached?' · Cache ≤30 detik':''}`,'ai-muted'));
  }
  function selectCustomer(id) {
    return perform($('ai-customer-message'),'Mengambil data pelanggan…',async()=>{
      const data=await api('customers/'+encodeURIComponent(id));
      selectedCustomer=data.detail.customer;
      $('ai-question-label').textContent='Tanya tentang pelanggan ini';$('ai-question').placeholder='Bagaimana kondisi koneksi dan tiket pelanggan ini?';
      $('ai-selected-name').textContent=`${selectedCustomer.name} · ${selectedCustomer.code || '#'+selectedCustomer.id}`;
      $('ai-selected-info').textContent=`Server ${data.detail.instance} · ${selectedCustomer.area || 'Area belum diisi'} · ${selectedCustomer.package || 'Paket belum diisi'} · Status: ${selectedCustomer.status} · ${formatTime(data.detail.checkedAt)}`;
      $('ai-selected').hidden=false;$('ai-search-results').replaceChildren();$('ai-answer-box').hidden=true;$('ai-diagnostics').replaceChildren();
      links($('ai-customer-links'),[...data.detail.links,...data.work.links]);renderWork(data.detail,data.work);
      publishSelection({customer:selectedCustomer,tasks:data.work.tasks});
      $('ai-customer-message').textContent='Pelanggan dipilih. Pemeriksaan hanya untuk pelanggan ini.';
    });
  }
  function renderConfig(c) {
    $('ai-state').textContent = c.enabled ? 'Gemini aktif' : (c.hasKey ? 'Perlu uji / aktivasi' : 'Gemini belum diatur');
    $('ai-key-state').textContent = c.hasKey ? 'Tersimpan' : 'Belum tersedia';
    $('ai-enabled').checked = c.enabled;
    $('ai-tech-enabled').checked = c.techEnabled === true;
    $('ai-delete').hidden = !c.hasKey;
  }
  async function refreshStatus() {
    const data = await api('status'); renderConfig(data.config);
    $('ai-usage').textContent = `${data.usage.requests} / ${data.config.dailyLimit}`;
  }
  async function refreshOverview() {
    const data = await api('overview'); const snap = data.snapshot;
    $('ai-counts').replaceChildren(...Object.entries(labels).map(([field,label]) => {
      const card = document.createElement('div'); card.className='ai-count';
      const text=document.createElement('span'); text.textContent=label;
      const value=document.createElement('strong'); value.textContent=snap.counts[field];
      card.append(text,value); return card;
    }));
    $('ai-source').textContent = `Server ${snap.instance} · ${snap.source} · ${new Date(snap.checkedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})} WIB`;
  }
  async function perform(target, message, task) {
    if (busy) return;
    busy=true; target.textContent=message; target.classList.add('ai-busy');
    document.querySelectorAll('.ai-page button,.ai-page input,.ai-page textarea').forEach(el => {el.disabled=el.id!=='ai-cancel';});
    try { await task(); }
    catch(e) { target.textContent=e.message || 'Permintaan gagal. Silakan coba lagi.'; }
    finally {
      busy=false;target.classList.remove('ai-busy');
      document.querySelectorAll('.ai-page button,.ai-page input,.ai-page textarea').forEach(el => {el.disabled=false;});
      refreshStatus().catch(() => {});
    }
  }
  $('ai-config-form').addEventListener('submit',event => {
    event.preventDefault();
    const body={enabled:$('ai-enabled').checked,techEnabled:$('ai-tech-enabled').checked,apiKey:$('ai-key').value.trim(),model:$('ai-model').value.trim(),dailyLimit:Number($('ai-limit').value)};
    perform($('ai-settings-message'),'Menyimpan pengaturan…',async () => {
      const data=await api('config',body);$('ai-key').value='';renderConfig(data.config);
      $('ai-settings-message').textContent = body.apiKey ? 'Key disimpan. Uji koneksi sebelum mengaktifkan.' : 'Pengaturan disimpan.';
    });
  });
  $('ai-test').addEventListener('click',() => {
    if ($('ai-key').value.trim()) {$('ai-settings-message').textContent='Simpan API key baru sebelum uji koneksi.';return;}
    perform($('ai-settings-message'),'Menguji koneksi Gemini…',async () => {
      const data=await api('test',{});renderConfig(data.config);
      $('ai-settings-message').textContent='Koneksi berhasil. Centang aktifkan lalu simpan.';
    });
  });
  $('ai-delete').addEventListener('click',() => {
    if (!confirm('Hapus API key dan nonaktifkan Gemini?')) return;
    perform($('ai-settings-message'),'Menghapus key…',async () => {
      const data=await api('config',{enabled:false,deleteKey:true,model:$('ai-model').value.trim(),dailyLimit:Number($('ai-limit').value)});
      $('ai-key').value='';renderConfig(data.config);$('ai-settings-message').textContent='API key dihapus. Gemini dinonaktifkan.';
    });
  });
  $('ai-question-form').addEventListener('submit',event => {
    event.preventDefault();
    const question=$('ai-question').value.trim();
    perform($('ai-progress'),'Mengambil data dan menyusun saran Gemini…',async () => {
      $('ai-answer-box').hidden=true;analysisController=new AbortController();$('ai-cancel').hidden=false;
      let data;
      try{data=await api('ask',{question,customerId:selectedCustomer?.id || null,period:$('ai-report-period')?.value || undefined},analysisController.signal);}
      finally{analysisController=null;$('ai-cancel').hidden=true;}
      $('ai-answer').textContent=data.answer;
      $('ai-answer-source').textContent=`Sumber: database billing · ${new Date(data.snapshot.checkedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})} WIB. Saran AI belum menjalankan tindakan.`;
      $('ai-answer-box').hidden=false;$('ai-progress').textContent='Saran tersedia.';
      $('ai-evidence').replaceChildren();
      for(const evidence of data.evidence || []) {
        if(evidence.tool==='search_customers'){const results=document.createElement('div');showResults(evidence.result,results);$('ai-evidence').append(results);}
        else if(evidence.tool==='get_customer_diagnostics'){const result=document.createElement('div');renderDiagnostics(evidence.result,result);$('ai-evidence').append(result);}
        else $('ai-evidence').append(element('p',`${evidence.tool==='get_financial_summary'?'Keuangan · '+(evidence.result.period||''):evidence.tool==='get_inventory_summary'?'Stok saat dibaca':evidence.tool==='get_customer_tickets'?'Tiket dan tugas':evidence.tool==='get_operational_issues'?'Antrean Perlu Tindakan':'Detail pelanggan'} · ${formatTime(evidence.result.checkedAt)}${evidence.result.error?' · '+evidence.result.error:''}`,'ai-muted'));
      }
    });
  });
  $('ai-search-form').addEventListener('submit',event=>{event.preventDefault();const query=$('ai-search').value.trim();perform($('ai-customer-message'),'Mencari pelanggan…',async()=>{const data=await api('customers?q='+encodeURIComponent(query));showResults(data);$('ai-customer-message').textContent='Hasil pencarian tersedia.';});});
  $('ai-clear-customer').addEventListener('click',()=>{selectedCustomer=null;publishSelection(null);$('ai-question-label').textContent='Tanya tentang ringkasan';$('ai-question').placeholder='Apa yang sebaiknya ditangani lebih dulu?';$('ai-selected').hidden=true;$('ai-answer-box').hidden=true;$('ai-customer-message').textContent='Cari dan pilih pelanggan berikutnya.';$('ai-search').focus();});
  $('ai-diagnose').addEventListener('click',()=>{if(!selectedCustomer)return;perform($('ai-customer-message'),'Memeriksa jaringan pelanggan terpilih…',async()=>{const data=await api('customers/'+selectedCustomer.id+'/diagnostics',{});renderDiagnostics(data.diagnostics);$('ai-customer-message').textContent='Pemeriksaan tersedia; lihat sumber dan waktu laporan.';});});
  $('ai-cancel').addEventListener('click',()=>analysisController?.abort());
  $('ai-refresh').addEventListener('click',() => perform($('ai-progress'),'Mengambil ringkasan…',async () => {await refreshOverview();$('ai-progress').textContent='Ringkasan diperbarui.';}));
  refreshOverview().catch(e => {$('ai-counts').textContent='Ringkasan belum tersedia.';$('ai-source').textContent=e.message;});
  const requestedCustomer=new URLSearchParams(location.search).get('customerId');
  if(requestedCustomer)selectCustomer(requestedCustomer);
})();
