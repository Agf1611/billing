(() => {
  'use strict';
  const data = document.getElementById('network-workspace-data');
  if (!data) return;
  const workspace = JSON.parse(data.textContent || '{}');
  const customers = JSON.parse(document.getElementById('customers-data')?.textContent || '[]');
  const canEdit = data.dataset.canEdit === '1';
  const labels = { server:'Server', olt:'OLT', odc:'ODC', odp:'ODP', splitter:'Splitter', closure:'Sambungan', pole:'Tiang' };
  const escape = text => String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const browser = document.querySelector('[data-no-browser]');
  const inspector = document.querySelector('[data-no-inspector]');
  const notice = document.querySelector('[data-no-notice]');
  let traceRequest, traceLayer, auditRequest;
  async function get(url, signal) {
    const response = await fetch(url, { signal, headers: { Accept: 'application/json' } });
    const result = await response.json();
    if (!response.ok || result.ok === false || result.success === false) throw Error(result.error || 'Data belum dapat dimuat.');
    return result;
  }
  function say(text) { notice.textContent = text; }
  function list(query = '') {
    const q = query.trim().toLocaleLowerCase('id-ID');
    const assets = (workspace.assets || []).filter(a => a.status !== 'inactive' && (!q || [a.name,a.code,labels[a.asset_type]].join(' ').toLocaleLowerCase('id-ID').includes(q)));
    const people = q ? customers.filter(c => [c.name,c.customer_code,c.pppoe_username].join(' ').toLocaleLowerCase('id-ID').includes(q)) : [];
    const rows = [...assets.map(a => ({ type: labels[a.asset_type], name: a.name, id: a.id, attr: 'data-nw-focus-asset' })), ...people.map(c => ({ type: c.customer_code || 'Pelanggan', name: c.name, id: c.id, attr: 'data-no-customer' }))];
    browser.querySelector('[data-no-list]').innerHTML = rows.slice(0,100).map(r => `<button type="button" ${r.attr}="${Number(r.id)}"><span>${escape(r.name)}</span><small>${escape(r.type)}</small></button>`).join('') || '<p>Belum ada hasil yang sesuai.</p>';
    browser.querySelector('[data-no-list-count]').textContent = `${rows.length} hasil${rows.length>100?' · persempit pencarian':''}`;
  }
  async function trace(query) {
    const locationUrl = new URL(location.href);
    locationUrl.searchParams.delete('trace_customer'); locationUrl.searchParams.delete('trace_asset');
    locationUrl.searchParams.set(query.customer_id ? 'trace_customer' : 'trace_asset', query.customer_id || query.asset_id);
    window.history.replaceState(null, '', locationUrl);
    traceRequest?.abort(); traceRequest = new AbortController();
    inspector.hidden = false; inspector.querySelector('[data-no-detail]').innerHTML = '<p role="status">Menelusuri pemetaan jalur…</p>';
    document.querySelector('[data-nw-selection]').hidden = true;
    if (traceLayer && typeof map !== 'undefined') map.removeLayer(traceLayer);
    try {
      const { result } = await get('/admin/api/network-operations/trace?' + new URLSearchParams(query), traceRequest.signal);
      document.querySelector('[data-nw-selection]').hidden = true;
      if (typeof map !== 'undefined') map.closePopup();
      const chain = result.chain.map(a=>`<li><strong>${escape(a.name)}</strong><small>${escape(labels[a.asset_type] || a.asset_type)}</small></li>`).join('');
      const title = result.customer?.name || result.asset?.name || 'Jalur pelanggan';
      inspector.querySelector('[data-no-detail]').innerHTML = `<h2>${escape(title)}</h2><p class="no-confidence">${result.completeToPon?'Sumber ODP/PON tercatat':'Pemetaan belum lengkap'}</p>${result.warning?`<p class="no-warning">${escape(result.warning)}</p>`:''}<dl><dt>OLT</dt><dd>${escape(result.olt?.name || 'Belum dipetakan')}</dd><dt>PON</dt><dd>${escape(result.pon || 'Belum dipetakan')}</dd><dt>ODP</dt><dd>${escape(result.odp?.name || 'Belum dipetakan')}</dd><dt>Port pelanggan</dt><dd>${escape(result.port?.port_number || 'Belum dipetakan')}</dd></dl>${chain?`<h3>Hubungan induk tercatat</h3><ol class="no-chain">${chain}</ol>`:''}<p class="no-explanation">${escape(result.note)}</p><details><summary>${result.coverage.length} pelanggan dalam cakupan tersimpan</summary><ul class="no-coverage">${result.coverage.slice(0,50).map(c=>`<li><button type="button" data-no-customer="${c.id}">${escape(c.name)}<small>${escape(c.customer_code || '')}</small></button></li>`).join('')}</ul>${result.coverage.length>50?'<p>50 pelanggan pertama ditampilkan.</p>':''}</details>`;
      if (result.excluded?.length) inspector.querySelector('[data-no-detail]').insertAdjacentHTML('beforeend',`<p class="no-warning">${result.excluded.length} pelanggan dengan hubungan bertentangan dikecualikan dari cakupan.</p><ul class="no-coverage">${result.excluded.slice(0,20).map(c=>`<li>${escape(c.name)}<small>${escape(c.reason)}</small></li>`).join('')}</ul>`);
      if (typeof map !== 'undefined' && window.L) {
        traceLayer = L.featureGroup().addTo(map);
        for (const cable of workspace.cables || []) if (result.cableIds.includes(cable.id) && cable.path?.length) L.polyline(cable.path,{color:'#f59e0b',weight:7,opacity:.9,interactive:false}).addTo(traceLayer);
      }
    } catch (error) { if (error.name !== 'AbortError') inspector.querySelector('[data-no-detail]').innerHTML = `<p role="alert">${escape(error.message)}</p>`; }
  }
  async function audit(page = 1) {
    auditRequest?.abort(); auditRequest = new AbortController();
    const body = document.querySelector('[data-no-audit-body]'); body.innerHTML = '<p role="status">Memeriksa kelengkapan data…</p>';
    try {
      const kind = document.querySelector('[data-no-audit-kind]').value;
      const result = await get(`/admin/api/network-operations/audit?kind=${encodeURIComponent(kind)}&page=${page}`,auditRequest.signal);
      const action = row => {
        if (row.entity === 'customer') return `<a href="/admin/customers?openEdit=${row.id}">Periksa pelanggan</a>`;
        if (row.entity === 'cable') return `<button type="button" ${canEdit?'data-nw-edit-cable':'data-nw-focus-cable'}="${row.id}">Periksa kabel</button>`;
        const assetId = row.entity === 'asset' ? row.id : (workspace.assets || []).find(a=>a.legacy_odp_id === row.id)?.id;
        return assetId ? `<button type="button" ${canEdit?'data-nw-edit-asset':'data-nw-focus-asset'}="${Number(assetId)}">${canEdit?'Periksa perangkat':'Lihat perangkat'}</button>` : '<span>Perlu pencocokan perangkat.</span>';
      };
      say(`${result.summary.mapped}/${result.summary.customers} pelanggan terhubung ODP · ${result.summary.completeToPon} memiliki sumber PON tercatat`);
      body.innerHTML = `<p>${result.total} catatan · diperiksa ${new Date(result.checkedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})}</p><div class="no-issue-list">${result.rows.map(r=>`<article><div><strong>${escape(r.name)}</strong><p>${escape(r.message)}</p></div>${action(r)}</article>`).join('')||'<p>Tidak ada catatan pada filter ini.</p>'}</div><div class="no-pagination"><button type="button" data-no-audit-page="${result.page-1}" ${result.page===1?'disabled':''}>Sebelumnya</button><span>${result.page} / ${result.pages}</span><button type="button" data-no-audit-page="${result.page+1}" ${result.page===result.pages?'disabled':''}>Berikutnya</button></div>`;
    } catch (error) { if (error.name!=='AbortError') body.innerHTML = `<p role="alert">${escape(error.message)}</p>`; }
  }
  async function incidents() { await window.networkIncidentsLoad(); }
  async function history() {
    const body = document.querySelector('[data-no-history]'); body.innerHTML='<p role="status">Memuat riwayat…</p>';
    try { const result=await get('/admin/api/network-operations/history'); const actions={CREATE:'Tambah',UPDATE:'Ubah',ARCHIVE:'Nonaktifkan',RESERVE:'Reservasi',ASSIGN:'Tugaskan',VERIFY:'Verifikasi'};body.innerHTML = result.rows.map(r=>`<article class="no-history-row"><strong>${escape(actions[r.action] || r.action)} ${escape(({asset:'perangkat',cable:'kabel',port:'port',cable_core:'core kabel',incident:'gangguan'})[r.entity_type] || r.entity_type)} #${r.entity_id}</strong><span>${escape(r.actor || 'Admin')}</span><small>${escape(r.timeLabel)}</small></article>`).join('') || '<p>Belum ada revisi jaringan tercatat.</p>'; }
    catch(error){body.innerHTML=`<p role="alert">${escape(error.message)}</p>`;}
  }
  window.addEventListener('nw:asset-selected',e=>trace({asset_id:e.detail.id}));
  window.addEventListener('nw:customer-selected',e=>{if(e.detail?.id)trace({customer_id:e.detail.id});});
  window.addEventListener('nw:view',e=>{if(e.detail==='audit')audit();if(e.detail==='incidents')incidents();if(e.detail==='history')history();});
  window.addEventListener('nw:workspace-updated',e=>{
    Object.assign(workspace,e.detail.workspace);
    list(document.querySelector('[data-nw-global-search]').value);
    const selected=new URL(location.href);
    if(selected.searchParams.has('trace_customer'))trace({customer_id:selected.searchParams.get('trace_customer')});
    else if(selected.searchParams.has('trace_asset'))trace({asset_id:selected.searchParams.get('trace_asset')});
    if(!document.querySelector('[data-nw-panel="audit"]').hidden)audit();
    if(!document.querySelector('[data-nw-panel="history"]').hidden)history();
  });
  document.querySelector('[data-no-audit-kind]').addEventListener('change',()=>audit());
  document.querySelector('[data-nw-global-search]').addEventListener('input',event=>{browser.hidden=false;list(event.target.value);});
  document.querySelector('[data-nw-global-search]').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();browser.querySelector('button[data-nw-focus-asset],button[data-no-customer]')?.click();}});
  document.addEventListener('click',event=>{
    if(event.target.closest('[data-no-browser-toggle]')){browser.hidden=!browser.hidden;if(!browser.hidden)list();}
    if(event.target.closest('[data-no-browser-close]'))browser.hidden=true;
    if(event.target.closest('[data-no-inspector-close]')){inspector.hidden=true;if(traceLayer&&typeof map!=='undefined')map.removeLayer(traceLayer);traceRequest?.abort();const url=new URL(location.href);url.searchParams.delete('trace_customer');url.searchParams.delete('trace_asset');window.history.replaceState(null,'',url);}
    const customer=event.target.closest('[data-no-customer]');if(customer){window.focusCustomerById?.(customer.dataset.noCustomer);trace({customer_id:customer.dataset.noCustomer});if(innerWidth<700)browser.hidden=true;}
    const page=event.target.closest('[data-no-audit-page]');if(page)audit(Number(page.dataset.noAuditPage));
    if(event.target.closest('[data-no-audit-refresh]'))audit();
    if(event.target.closest('[data-no-incidents-refresh]'))incidents();
  });

  // Session-only drafts contain network form fields, never files or login credentials.
  for (const form of document.querySelectorAll('[data-nw-asset-form],[data-nw-cable-form]')) {
    let dirty=false, baseline={};
    const kind=form.hasAttribute('data-nw-asset-form')?'asset':'cable';
    const key=()=>`network-draft:${location.host}:${data.dataset.actor}:${kind}:${form.elements.id.value||'new'}`;
    const fields=()=>Object.fromEntries([...new FormData(form)].filter(([,v])=>typeof v==='string'));
    const save=()=>{if(!dirty)return;try{sessionStorage.setItem(key(),JSON.stringify({at:Date.now(),base:baseline,fields:fields()}));}catch{say('Penyimpanan draf browser tidak tersedia; jangan tutup halaman sebelum menyimpan.');}};
    const bar=document.createElement('div');bar.className='no-draft';bar.hidden=true;bar.innerHTML='<span>Draf belum tersimpan tersedia.</span><button type="button" data-no-restore>Pulihkan draf</button><button type="button" data-no-discard>Buang draf</button>';form.querySelector('.mbody').prepend(bar);
    form.addEventListener('input',()=>{dirty=true;save();});form.addEventListener('change',()=>{dirty=true;save();});
    window.addEventListener('nw:editor-open',e=>{if(e.detail!==form)return;dirty=false;baseline=fields();try{const draft=JSON.parse(sessionStorage.getItem(key())||'null');bar.hidden=!(draft?.base&&Date.now()-draft.at<86400000);}catch{bar.hidden=true;}});
    bar.querySelector('[data-no-restore]').addEventListener('click',()=>{
      try {
        const draft=JSON.parse(sessionStorage.getItem(key()));
        const changes=Object.entries(draft.fields).filter(([name,value])=>!['id','expected_revision','_csrf','_mutation_key'].includes(name)&&value!==draft.base[name]);
        const conflicts=changes.filter(([name,value])=>form.elements[name]&&form.elements[name].value!==draft.base[name]&&form.elements[name].value!==value);
        if(conflicts.length&&!window.confirm('Petugas lain mengubah bagian yang juga Anda edit. Pulihkan nilai draf untuk bagian tersebut? Periksa kembali sebelum menyimpan.'))return;
        for(const [name,value]of changes){const field=form.elements[name];if(field&&field.type!=='file')field.value=value;}
        dirty=true;bar.hidden=true;form.dispatchEvent(new Event('change',{bubbles:true}));say('Perubahan draf dipulihkan. Periksa kembali sebelum menyimpan; foto perlu dipilih ulang.');
      } catch {say('Draf tidak dapat dipulihkan.');}
    });
    bar.querySelector('[data-no-discard]').addEventListener('click',()=>{sessionStorage.removeItem(key());dirty=false;bar.hidden=true;});
    window.addEventListener('nw:editor-saved',e=>{if(e.detail!==form)return;sessionStorage.removeItem(key());dirty=false;});
    window.addEventListener('nw:editor-committed',e=>{if(e.detail?.form!==form)return;sessionStorage.removeItem(`network-draft:${location.host}:${data.dataset.actor}:${kind}:${e.detail.previousId||'new'}`);save();});
    window.addEventListener('nw:editor-recovered',e=>{
      if(e.detail?.form!==form)return;
      const prior=`network-draft:${location.host}:${data.dataset.actor}:${kind}:${e.detail.previousId||'new'}`;
      try{const draft=sessionStorage.getItem(prior);if(draft){sessionStorage.setItem(key(),draft);if(prior!==key())sessionStorage.removeItem(prior);}}catch{}
      window.dispatchEvent(new CustomEvent('nw:editor-open',{detail:form}));
    });
    window.addEventListener('pagehide',save);
    window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
  }
  list();
  say('Hubungan jalur mengikuti data tersimpan. Data monitoring ditampilkan terpisah.');
  if (!document.querySelector('[data-nw-panel="audit"]').hidden) audit();
  if (!document.querySelector('[data-nw-panel="incidents"]').hidden) incidents();
  if (!document.querySelector('[data-nw-panel="history"]').hidden) history();
  const selectedUrl=new URL(location.href);
  if(selectedUrl.searchParams.has('trace_customer'))trace({customer_id:selectedUrl.searchParams.get('trace_customer')});
  else if(selectedUrl.searchParams.has('trace_asset'))trace({asset_id:selectedUrl.searchParams.get('trace_asset')});
})();
