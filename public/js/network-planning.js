(function networkPlanningWorkspace() {
  'use strict';

  const dataNode = document.getElementById('network-workspace-data');
  if (!dataNode) return;
  let workspace;
  try { workspace = JSON.parse(dataNode.textContent || '{}'); } catch (_) { workspace = {}; }
  workspace.assets = Array.isArray(workspace.assets) ? workspace.assets : [];
  workspace.cables = Array.isArray(workspace.cables) ? workspace.cables : [];
  workspace.plans = Array.isArray(workspace.plans) ? workspace.plans : [];
  const canEdit = dataNode.dataset.canEdit === '1';
  const assetById = new Map(workspace.assets.map((item) => [Number(item.id), item]));
  const cableById = new Map(workspace.cables.map((item) => [Number(item.id), item]));
  const labels = { server:'Server', olt:'OLT', odc:'ODC', splitter:'Splitter', odp:'ODP', closure:'Joint Closure', pole:'Tiang' };
  const statusLabels = { planned:'Rencana', building:'Dibangun', active:'Aktif', inactive:'Nonaktif' };
  const legacyBlocks = ['.map-stats','.legend-grid','.map-tools-bar','.map-live-layout','.staff-live-panel','.odps-panel'];
  let assetLayer = null;
  let cableLayer = null;
  let assetMarkers = new Map();
  let cableLines = new Map();
  let drawState = null;
  let pickLocationState = null;
  let contextPoint = null;
  let cableContextPoint = null;
  let motionFrame = 0;
  let motionEnabled = true;
  let currentMode = 'operations';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>'"]/g, (char) => ({ '&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;' }[char]));
  }

  function csrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
  }

  async function api(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) headers.set('Content-Type','application/json');
    const token = csrfToken();
    if (token) headers.set('x-csrf-token', token);
    let response;
    try { response = await fetch(url, { ...options, headers }); }
    catch(error) { if(error.name==='AbortError')throw error; throw Error('Koneksi ke server terputus. Periksa hasil penyimpanan sebelum mencoba lagi.'); }
    const payload = await response.json().catch(() => { throw Error('Respons server belum dapat dibaca. Periksa hasil penyimpanan atau muat ulang aplikasi.'); });
    if (!response.ok || payload.ok === false) throw new Error(payload.error || payload.validation?.errors?.join(' ') || 'Permintaan gagal.');
    return payload;
  }

  let refreshController;
  async function refreshWorkspace() {
    if (drawState || pickLocationState) throw Error('Selesaikan pemilihan titik atau gambar jalur sebelum memperbarui peta.');
    refreshController?.abort(); refreshController = new AbortController();
    const result = await api('/admin/api/network-workspace?fragments=1', { signal:refreshController.signal });
    if (!result.html || !Array.isArray(result.assets) || !Array.isArray(result.cables) || !Array.isArray(result.legacyOdps) || !Array.isArray(result.networkLinks)) throw Error('Data tersimpan; tampilan jaringan belum lengkap. Gunakan Perbarui untuk mencoba lagi.');
    const template = document.createElement('template'); template.innerHTML = result.html;
    for(const tab of document.querySelectorAll('[data-nw-tab]')) {
      const count=tab.querySelector('b'),incoming=template.content.querySelector('[data-nw-tab="'+tab.dataset.nwTab+'"] b');
      if(count&&incoming)count.textContent=incoming.textContent;
    }
    for(const selector of ['[data-nw-assets-body]','[data-nw-cables-grid]','.nw-plan-grid','.nw-optical-table tbody']) {
      const current=document.querySelector(selector), incoming=template.content.querySelector(selector);
      if(current&&incoming)current.replaceChildren(...incoming.childNodes);
    }
    for(const selector of ['[data-nw-map-area]','[data-nw-asset-area]','[data-nw-asset-form] select[name=parent_asset_id]','[data-nw-asset-form] select[name=legacy_olt_id]','[data-nw-asset-form] select[name=plan_id]','[data-nw-asset-form] select[name=inventory_item_id]','[data-nw-cable-form] select[name=from_asset_id]','[data-nw-cable-form] select[name=to_asset_id]','[data-nw-cable-form] select[name=plan_id]','[data-nw-cable-form] select[name=inventory_item_id]']) {
      const current=document.querySelector(selector),incoming=template.content.querySelector(selector);
      if(!current||!incoming)continue;
      const value=current.value;current.replaceChildren(...incoming.childNodes);current.value=value;
      if(current.selectedIndex<0)current.selectedIndex=0;
    }
    const {html,legacyOdps,networkLinks,ok,...next}=result;
    workspace=next;assetById.clear();cableById.clear();
    workspace.assets.forEach(a=>assetById.set(Number(a.id),a));workspace.cables.forEach(c=>cableById.set(Number(c.id),c));
    dataNode.textContent=JSON.stringify(workspace);
    const center=map.getCenter(),zoom=map.getZoom();
    window.networkMapApplySnapshot?.(legacyOdps,networkLinks);
    renderNetworkLayers();filterAssetTable();
    if(!map.getCenter().equals(center)||map.getZoom()!==zoom)map.setView(center,zoom,{animate:false});
    window.dispatchEvent(new CustomEvent('nw:workspace-updated',{detail:{workspace}}));
  }

  function pendingKeyStorage(form,entityId=form.elements.id.value) {
    return 'network-request:'+location.host+':'+dataNode.dataset.actor+':'+(form.hasAttribute('data-nw-asset-form')?'asset':'cable')+':'+(entityId||'new');
  }
  function ensureMutationKey(form) {
    let stored='';try{stored=sessionStorage.getItem(pendingKeyStorage(form))||'';}catch{}
    const field=form.elements._mutation_key;
    if(stored)field.value=stored;
    if(!field.value){
      field.value=window.crypto.randomUUID ? window.crypto.randomUUID() : Array.from(window.crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
    }
    try{sessionStorage.setItem(pendingKeyStorage(form),field.value);}catch{}
    return field.value;
  }
  function acknowledgeSave(form,entity) {
    const previousId=form.elements.id.value;
    try{sessionStorage.removeItem(pendingKeyStorage(form,previousId));}catch{}
    form.elements.id.value=entity.id;form.elements.expected_revision.value=entity.revision;form.elements._mutation_key.value='';
    return previousId;
  }

  let toastTimer;
  function toast(message, type = 'success') {
    const node = document.querySelector('[data-nw-toast]');
    if (!node) return;
    clearTimeout(toastTimer);
    node.textContent = String(message || 'Berhasil.');
    node.classList.toggle('error', type === 'error');
    node.classList.add('show');
    toastTimer = setTimeout(() => node.classList.remove('show'), 3500);
  }

  function openModal(id) {
    const node = document.getElementById(id);
    if (!node) return;
    node.classList.add('show');
    node.setAttribute('aria-hidden','false');
    document.body.style.overflow = 'hidden';
    const form = node.querySelector('[data-nw-asset-form],[data-nw-cable-form]');
    if (form) { ensureMutationKey(form); const status=form.querySelector('[data-nw-save-status]'); if(status)status.hidden=true; }
    if (form) window.dispatchEvent(new CustomEvent('nw:editor-open', { detail: form }));
  }

  function closeModal(id) {
    const node = document.getElementById(id);
    if (!node) return;
    node.classList.remove('show');
    node.setAttribute('aria-hidden','true');
    if (!document.querySelector('.mo.show')) document.body.style.overflow = '';
  }

  function beginAsset(type, point) {
    setMode('planning', false);
    const form = document.querySelector('[data-nw-asset-form]');
    if (!form) return;
    form.reset();
    form.elements.id.value = '';
    form.elements.asset_type.disabled = false;
    Array.from(form.elements.asset_type.options).forEach((option) => { option.disabled = false; });
    form.querySelector('[data-nw-type-hint]').hidden = true;
    form.elements.asset_type.value = type || 'server';
    form.elements.status.value = 'active';
    form.elements.capacity.value = type === 'server' ? '1' : '8';
    if (point) {
      form.elements.lat.value = point.lat.toFixed(7);
      form.elements.lng.value = point.lng.toFixed(7);
    }
    document.querySelector('[data-nw-asset-title]').textContent = 'Tambah ' + (labels[type] || 'Perangkat');
    updateSplitterField();
    openModal('nwAssetModal');
  }

  function beginCable(point) {
    setMode('planning', false);
    const form = document.querySelector('[data-nw-cable-form]');
    if (!form) return;
    form.reset();
    form.elements.id.value = '';
    form.elements.core_count.value = '12';
    form.elements.slack_percent.value = '10';
    form.elements.connector_count.value = '2';
    form.elements.splice_count.value = '0';
    form.elements.color.value = '#2563eb';
    form.elements.path_json.value = '';
    cableContextPoint = point || null;
    if (point) {
      const nearby = workspace.assets.filter((asset) => asset.status !== 'inactive' && asset.lat != null && asset.lng != null && asset.lat !== '' && asset.lng !== '' && Number.isFinite(Number(asset.lat)) && Number.isFinite(Number(asset.lng)))
        .map((asset) => ({ asset, distance: drawDistanceMeters([point.lat, point.lng], [Number(asset.lat), Number(asset.lng)]) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (nearby && nearby.distance <= 30) form.elements.from_asset_id.value = String(nearby.asset.id);
    }
    document.querySelector('[data-nw-cable-title]').textContent = 'Tambah Jalur Kabel';
    updatePathState();
    openModal('nwCableModal');
  }

  function openMapCreateMenu(point) {
    if (!canEdit || currentMode !== 'planning' || drawState || pickLocationState || !point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return;
    contextPoint = point;
    const choices = [
      ['server', 'hdd-rack', 'Server'], ['olt', 'hdd-network', 'OLT'],
      ['odc', 'box-seam', 'ODC'], ['odp', 'inboxes', 'ODP'],
      ['customer', 'router', 'ONU / Pelanggan'], ['cable', 'bezier2', 'Jalur Kabel'],
      ['splitter', 'diagram-2', 'Splitter'], ['closure', 'bounding-box', 'Joint Closure'],
      ['pole', 'signpost', 'Tiang']
    ];
    const html = '<div class="nw-create-menu" role="group" aria-label="Tambah pada titik peta">' +
      '<div class="nw-create-heading"><strong>Tambah di lokasi ini</strong><small>' + point.lat.toFixed(6) + ', ' + point.lng.toFixed(6) + '</small></div>' +
      '<div class="nw-create-grid">' + choices.map(([type, icon, label]) =>
        '<button type="button" data-nw-create-at="' + type + '"><i class="bi bi-' + icon + '" aria-hidden="true"></i><span>' + label + '</span></button>').join('') + '</div></div>';
    L.popup({ className: 'nw-create-popup', maxWidth: 330, autoPan: true }).setLatLng([point.lat, point.lng]).setContent(html).openOn(map);
    setTimeout(() => document.querySelector('.nw-create-popup [data-nw-create-at]')?.focus({ preventScroll: true }), 0);
  }

  function setMode(mode, openDefault = true) {
    currentMode = ['planning','incidents'].includes(mode) ? mode : 'operations';
    document.body.dataset.networkMode = currentMode;
    document.querySelectorAll('[data-nw-mode]').forEach((button) => {
      const active = button.dataset.nwMode === currentMode;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const title = document.querySelector('[data-nw-mode-title]');
    const description = document.querySelector('[data-nw-mode-description]');
    const eyebrow = document.querySelector('[data-nw-mode-eyebrow]');
    if (eyebrow) eyebrow.textContent = currentMode === 'planning' ? 'WORKSPACE PERENCANAAN' : 'PUSAT OPERASIONAL JARINGAN';
    if (title) title.textContent = currentMode === 'planning' ? 'Edit jaringan' : currentMode === 'incidents' ? 'Gangguan jaringan' : 'Peta jaringan';
    if (description) description.textContent = currentMode === 'planning'
      ? 'Rancang perangkat, jalur kabel, kapasitas, dan kebutuhan material sebelum diaktifkan.'
      : 'Cari pelanggan dan perangkat, periksa jalur, lalu selesaikan data lokasi yang belum lengkap.';
    const url = new URL(window.location.href);
    url.searchParams.set('mode', currentMode);
    history.replaceState(null, '', url);
    if (openDefault) switchTab(currentMode === 'incidents' ? 'incidents' : 'map');
  }

  function switchTab(name) {
    const selected = ['map','assets','cables','planning','optical','settings','audit','history','incidents'].includes(name) ? name : 'map';
    if (['cables','planning','optical'].includes(selected) && currentMode !== 'planning') setMode('planning', false);
    document.querySelectorAll('[data-nw-tab]').forEach((button) => {
      const active = button.dataset.nwTab === selected;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-nw-view]').forEach((button) => {
      const active = button.dataset.nwView === selected;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-nw-panel]').forEach((panel) => { panel.hidden = panel.dataset.nwPanel !== selected; });
    document.querySelectorAll('[data-nw-map-only]').forEach((node) => { node.hidden = selected !== 'map'; });
    legacyBlocks.forEach((selector) => document.querySelectorAll(selector).forEach((node) => { node.hidden = selected !== 'map'; }));
    const url = new URL(window.location.href);
    url.searchParams.set('view', selected);
    history.replaceState(null, '', url);
    if (selected === 'map' && typeof map !== 'undefined') setTimeout(() => map.invalidateSize(), 80);
    scheduleMotionSync();
    window.dispatchEvent(new CustomEvent('nw:view', { detail: selected }));
  }

  function formObject(form) {
    const output = {};
    new FormData(form).forEach((value,key) => { if (!(value instanceof File)) output[key] = value; });
    return output;
  }

  function setForm(form, values) {
    Array.from(form.elements).forEach((element) => {
      if (!element.name || element.type === 'file') return;
      const value = values[element.name];
      element.value = value == null ? '' : value;
    });
  }

  function assetSvg(type, status, count) {
    const colors = { server:'#4338ca',olt:'#2563eb',odc:'#c2410c',splitter:'#7c3aed',odp:'#047857',closure:'#be185d',pole:'#475569' };
    const color = colors[type] || '#2563eb';
    const shapes = {
      server:'<rect x="14" y="10" width="20" height="27" rx="3" fill="white"/><path d="M18 15h12M18 21h12M18 27h12M18 33h12" stroke="'+color+'" stroke-width="2"/><circle cx="29" cy="15" r="1" fill="'+color+'"/>',
      olt:'<rect x="9" y="14" width="30" height="18" rx="3" fill="white"/><path d="M14 20h15M14 25h15" stroke="'+color+'" stroke-width="2"/><circle cx="34" cy="20" r="2" fill="#22c55e"/><circle cx="34" cy="26" r="2" fill="#f59e0b"/>',
      odc:'<rect x="13" y="8" width="22" height="31" rx="3" fill="white"/><path d="M24 9v29M17 14h14M17 20h14M17 26h14M17 32h14" stroke="'+color+'" stroke-width="1.5"/>',
      odp:'<rect x="11" y="10" width="26" height="27" rx="5" fill="white"/><rect x="15" y="15" width="18" height="13" rx="2" fill="none" stroke="'+color+'" stroke-width="2"/><circle cx="18" cy="32" r="1.5" fill="'+color+'"/><circle cx="24" cy="32" r="1.5" fill="'+color+'"/><circle cx="30" cy="32" r="1.5" fill="'+color+'"/>',
      splitter:'<circle cx="15" cy="24" r="3" fill="white"/><path d="M18 24h7M25 24l9-9M25 24l9-3M25 24l9 3M25 24l9 9" stroke="white" stroke-width="2.5" stroke-linecap="round"/>',
      closure:'<rect x="11" y="17" width="26" height="14" rx="7" fill="white"/><path d="M16 20v8M21 20v8M27 20v8M32 20v8" stroke="'+color+'" stroke-width="1.5"/>',
      pole:'<path d="M23 8h3l2 30h-7l2-30Z" fill="white"/><path d="M13 14h22M16 20h16" stroke="white" stroke-width="2"/>'
    };
    return '<span class="nw-asset-pin status-'+escapeHtml(status)+'"><svg viewBox="0 0 48 56" aria-hidden="true"><path d="M24 1C11.9 1 2 10.8 2 23c0 16.7 17.3 29.6 20.1 31.6 1.1.8 2.7.8 3.8 0C28.7 52.6 46 39.7 46 23 46 10.8 36.1 1 24 1Z" fill="'+color+'" stroke="white" stroke-width="2"/>'+shapes[type]+'</svg>'+(count>1?'<em>'+count+'</em>':'')+'</span>';
  }

  function assetPopup(asset) {
    const free = Math.max(0, Number(asset.port_total||0)-Number(asset.port_used||0)-Number(asset.port_reserved||0)-Number(asset.port_damaged||0)-Number(asset.port_unmapped||0));
    return '<div class="nw-asset-popup"><span class="nw-overline">'+escapeHtml(labels[asset.asset_type]||asset.asset_type)+'</span><h3>'+escapeHtml(asset.name)+'</h3><span class="nw-status status-'+escapeHtml(asset.status)+'">'+escapeHtml(statusLabels[asset.status]||asset.status)+'</span>'+
      ((asset.area||asset.address)?'<p><i class="bi bi-geo-alt"></i> '+escapeHtml([asset.area,asset.address].filter(Boolean).join(' · '))+'</p>':'')+
      '<div class="nw-popup-grid"><div><strong>'+Number(asset.port_used||0)+'/'+Number(asset.port_total||asset.capacity||0)+'</strong><span>Port digunakan</span></div><div><strong>'+free+'</strong><span>Port tersedia</span></div></div>'+
      (Number(asset.port_unmapped||0)?'<p><i class="bi bi-exclamation-circle"></i> '+Number(asset.port_unmapped)+' port lama belum dipetakan.</p>':'')+'</div>';
  }

  function hideAssetSelection() {
    const panel = document.querySelector('[data-nw-selection]');
    if (panel) panel.hidden = true;
  }

  function showAssetSelection(asset) {
    window.dispatchEvent(new CustomEvent('nw:asset-selected', { detail: { id: asset.id } }));
    const panel = document.querySelector('[data-nw-selection]');
    if (!panel || !asset) return;
    const related = workspace.cables.filter((cable) => Number(cable.from_asset_id) === Number(asset.id) || Number(cable.to_asset_id) === Number(asset.id));
    const free = Math.max(0, Number(asset.port_total || 0) - Number(asset.port_used || 0) - Number(asset.port_reserved || 0) - Number(asset.port_damaged || 0) - Number(asset.port_unmapped || 0));
    panel.querySelector('[data-nw-selection-type]').textContent = labels[asset.asset_type] || 'Perangkat';
    panel.querySelector('[data-nw-selection-name]').textContent = asset.name || 'Perangkat';
    panel.querySelector('[data-nw-selection-body]').innerHTML =
      '<div class="nw-selection-meta"><span class="nw-status status-' + escapeHtml(asset.status) + '">' + escapeHtml(statusLabels[asset.status] || asset.status) + '</span>' +
      '<span>' + escapeHtml(asset.area || 'Wilayah belum diisi') + '</span></div>' +
      '<div class="nw-selection-metrics"><div><strong>' + Number(asset.port_used || 0) + '/' + Number(asset.port_total || 0) + '</strong><span>Port dipakai</span></div><div><strong>' + free + '</strong><span>Port siap</span></div></div>' +
      (Number(asset.port_unmapped || 0) ? '<p class="nw-selection-hint">' + Number(asset.port_unmapped) + ' port lama belum dipetakan; belum dihitung sebagai tersedia.</p>' : '') +
      '<p class="nw-selection-source"><i class="bi bi-diagram-3"></i> Sumber: ' + escapeHtml(asset.parent_name || 'Belum ditentukan') + '</p>' +
      '<div class="nw-selection-actions"><button type="button" data-nw-asset-detail="' + Number(asset.id) + '"><i class="bi bi-grid-3x3-gap"></i> Detail port</button>' +
      (canEdit ? '<button type="button" data-nw-edit-asset="' + Number(asset.id) + '"><i class="bi bi-pencil"></i> Edit</button>' : '') + '</div>' +
      '<div class="nw-selection-routes"><strong>Jalur terkait</strong>' + (related.length ? related.slice(0, 5).map((cable) =>
        '<button type="button" data-nw-focus-cable="' + Number(cable.id) + '"><i class="bi bi-bezier2"></i> ' + escapeHtml(cable.name) + '</button>').join('') : '<span>Belum ada jalur terstruktur yang dicatat.</span>') + '</div>';
    panel.hidden = false;
  }

  function groupedPopup(group) {
    return '<div class="nw-asset-popup"><span class="nw-overline">SATU LOKASI</span><h3>'+group.length+' perangkat</h3>'+group.map((asset) => '<button type="button" class="btn btn-g btn-sm" style="width:100%;margin-top:6px" data-nw-popup-asset="'+asset.id+'">'+escapeHtml(labels[asset.asset_type])+' · '+escapeHtml(asset.name)+'</button>').join('')+'</div>';
  }

  function buildMapLayers() {
    if (typeof map === 'undefined' || typeof L === 'undefined') return;
    assetLayer = L.layerGroup().addTo(map);
    cableLayer = L.layerGroup().addTo(map);
    renderNetworkLayers();
    try { if(window.networkMapLayerControl){window.networkMapLayerControl.addOverlay(assetLayer,'Perangkat jaringan');window.networkMapLayerControl.addOverlay(cableLayer,'Kabel terstruktur');}else{L.control.layers(null, { 'Perangkat jaringan':assetLayer, 'Kabel terstruktur':cableLayer }, { collapsed:true }).addTo(map);} } catch (_) {}
  }

  function renderNetworkLayers() {
    if (!assetLayer || !cableLayer) return;
    assetLayer.clearLayers(); cableLayer.clearLayers(); assetMarkers = new Map(); cableLines = new Map();
    const typeFilter = document.querySelector('[data-nw-map-type]')?.value || 'all';
    const statusFilter = document.querySelector('[data-nw-map-status]')?.value || 'all';
    const areaFilter = document.querySelector('[data-nw-map-area]')?.value || 'all';
    const visibleAssets = workspace.assets.filter((asset) => asset.lat != null && asset.lng != null && (typeFilter==='all'||asset.asset_type===typeFilter) && (statusFilter==='all'||asset.status===statusFilter) && (areaFilter==='all'||String(asset.area||'')===areaFilter));
    const groups = new Map();
    visibleAssets.forEach((asset) => {
      if (asset.legacy_odp_id) return;
      const key = Number(asset.lat).toFixed(6)+','+Number(asset.lng).toFixed(6);
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(asset);
    });
    groups.forEach((group) => {
      const primary=group[0];
      const marker=L.marker([Number(primary.lat),Number(primary.lng)],{icon:L.divIcon({className:'nw-asset-marker',html:assetSvg(primary.asset_type,primary.status,group.length),iconSize:[44,56],iconAnchor:[22,54],popupAnchor:[0,-48]}),zIndexOffset:700}).addTo(assetLayer);
      marker.bindPopup(group.length>1?groupedPopup(group):assetPopup(primary),{maxWidth:290});
      marker.on('click', () => showAssetSelection(primary));
      group.forEach((asset)=>assetMarkers.set(Number(asset.id),marker));
    });
    workspace.cables.forEach((cable) => {
      if (cable.legacy_link_id || cable.status==='inactive') return;
      if (statusFilter!=='all'&&cable.status!==statusFilter) return;
      const path=Array.isArray(cable.path)?cable.path:[];
      if(path.length<2)return;
      const color=cable.color||(cable.status==='planned'?'#f59e0b':cable.status==='building'?'#0ea5e9':'#2563eb');
      const line=L.polyline(path,{color,weight:cable.cable_type==='feeder'?6:cable.cable_type==='backbone'?5:4,opacity:.9,dashArray:'10 10',className:'nw-map-cable'}).addTo(cableLayer);
      line.bindPopup('<div class="nw-asset-popup"><span class="nw-overline">'+escapeHtml(cable.cable_type)+'</span><h3>'+escapeHtml(cable.name)+'</h3><p>'+escapeHtml(cable.from_name)+' → '+escapeHtml(cable.to_name)+'</p><div class="nw-popup-grid"><div><strong>'+Math.round(Number(cable.length_m||0))+' m</strong><span>Panjang</span></div><div><strong>'+Number(cable.core_used||0)+'/'+Number(cable.core_count||0)+'</strong><span>Core</span></div></div></div>');
      cableLines.set(Number(cable.id),line);
    });
    scheduleMotionSync();
  }

  function getDisplayPreference(key, fallback) {
    try { return localStorage.getItem('sickas-network-map-' + key) || fallback; } catch (_) { return fallback; }
  }

  function saveDisplayPreference(key, value) {
    try { localStorage.setItem('sickas-network-map-' + key, value); } catch (_) {}
  }

  function applyBaseMap(value) {
    if (typeof map === 'undefined' || typeof googleHybrid === 'undefined' || typeof osm === 'undefined') return;
    const satellite = value !== 'street';
    if (satellite) {
      if (map.hasLayer(osm)) map.removeLayer(osm);
      if (!map.hasLayer(googleHybrid)) googleHybrid.addTo(map);
    } else {
      if (map.hasLayer(googleHybrid)) map.removeLayer(googleHybrid);
      if (!map.hasLayer(osm)) osm.addTo(map);
    }
    const select = document.querySelector('[data-nw-base-map]');
    if (select) select.value = satellite ? 'satellite' : 'street';
    const label = document.querySelector('[data-nw-base-toggle-label]');
    if (label) label.textContent = satellite ? 'Peta Jalan' : 'Satelit';
    const toggle = document.querySelector('[data-nw-base-toggle]');
    if (toggle) toggle.setAttribute('aria-label', satellite ? 'Ganti ke peta jalan' : 'Ganti ke citra satelit');
    saveDisplayPreference('base', satellite ? 'satellite' : 'street');
  }

  function scheduleMotionSync() {
    if (motionFrame || typeof map === 'undefined') return;
    motionFrame = requestAnimationFrame(() => { motionFrame = 0; syncVisibleCableMotion(); });
  }

  function syncVisibleCableMotion() {
    const container = map.getContainer();
    const paths = container.querySelectorAll('path.nw-map-cable');
    const active = motionEnabled && !reducedMotion.matches && document.visibilityState === 'visible' && !document.querySelector('[data-nw-panel="settings"]:not([hidden])') && !document.querySelector('[data-nw-panel="assets"]:not([hidden])') && !document.querySelector('[data-nw-panel="cables"]:not([hidden])') && !document.querySelector('[data-nw-panel="planning"]:not([hidden])') && !document.querySelector('[data-nw-panel="optical"]:not([hidden])');
    container.classList.toggle('nw-motion-on', active);
    if (!active) { paths.forEach((path) => path.classList.remove('nw-motion-active')); return; }
    const viewport = container.getBoundingClientRect();
    const budget = viewport.width < 600 ? 64 : 160;
    let count = 0;
    paths.forEach((path) => {
      const box = path.getBoundingClientRect();
      const visible = box.width > 0 && box.height > 0 && box.right >= viewport.left && box.left <= viewport.right && box.bottom >= viewport.top && box.top <= viewport.bottom;
      path.classList.toggle('nw-motion-active', visible && count < budget);
      if (visible && count < budget) count += 1;
    });
    const note = document.querySelector('[data-nw-motion-note]');
    if (note) note.textContent = paths.length > budget ? `Animasi ${count} jalur terlihat agar peta tetap ringan.` : 'Animasi aktif pada jalur yang terlihat.';
  }

  function initMapDisplay() {
    const kpis = document.querySelector('.nw-kpis');
    const issues = document.querySelector('[data-nw-issues]');
    const mapLayout = document.querySelector('.map-live-layout');
    if (kpis && mapLayout) {
      mapLayout.after(kpis);
      if (issues) kpis.after(issues);
      const staffPanel = document.getElementById('staffLivePanel');
      if (staffPanel) (issues || kpis).after(staffPanel);
    }
    const base = getDisplayPreference('base', 'satellite');
    applyBaseMap(base);
    motionEnabled = getDisplayPreference('motion', 'off') !== 'off';
    const motionInput = document.querySelector('[data-nw-motion]');
    if (motionInput) motionInput.checked = motionEnabled;
    const labelsVisible = getDisplayPreference('labels', 'off') !== 'off';
    const labelInput = document.querySelector('[data-nw-customer-labels]');
    if (labelInput) labelInput.checked = labelsVisible;
    map.getContainer().classList.toggle('nw-hide-customer-labels', !labelsVisible);
    document.querySelector('[data-nw-base-map]')?.addEventListener('change', (event) => applyBaseMap(event.target.value));
    document.querySelector('[data-nw-base-toggle]')?.addEventListener('click', () => applyBaseMap(map.hasLayer(googleHybrid) ? 'street' : 'satellite'));
    motionInput?.addEventListener('change', () => { motionEnabled = motionInput.checked; saveDisplayPreference('motion', motionEnabled ? 'on' : 'off'); scheduleMotionSync(); });
    labelInput?.addEventListener('change', () => { const visible = labelInput.checked; map.getContainer().classList.toggle('nw-hide-customer-labels', !visible); saveDisplayPreference('labels', visible ? 'on' : 'off'); });
    map.on('movestart zoomstart', () => map.getContainer().classList.add('nw-motion-paused'));
    map.on('moveend zoomend resize layeradd layerremove', () => { map.getContainer().classList.remove('nw-motion-paused'); scheduleMotionSync(); });
    document.addEventListener('visibilitychange', scheduleMotionSync);
    reducedMotion.addEventListener?.('change', scheduleMotionSync);
    scheduleMotionSync();
  }

  function focusAsset(id) {
    const asset=assetById.get(Number(id));
    if(!asset||asset.lat==null||asset.lng==null){toast('Perangkat belum memiliki koordinat.','error');return;}
    switchTab('map');
    map.setView([Number(asset.lat),Number(asset.lng)],Math.max(17,map.getZoom()),{animate:true});
    showAssetSelection(asset);
    // Detail selection is shown in the inspector without a second popup.
  }

  function focusCable(id) {
    const line=cableLines.get(Number(id));
    switchTab('map');
    if(line){map.fitBounds(line.getBounds(),{padding:[50,50]});setTimeout(()=>line.openPopup(),250);return;}
    const cable=cableById.get(Number(id));
    if(cable?.path?.length)map.fitBounds(cable.path,{padding:[50,50]});
  }

  function fitNetwork() {
    const points=workspace.assets.filter((a)=>a.lat!=null&&a.lng!=null).map((a)=>[Number(a.lat),Number(a.lng)]);
    if(!points.length){toast('Belum ada perangkat dengan koordinat.','error');return;}
    map.fitBounds(points,{padding:[36,36],maxZoom:17});
  }

  function editAsset(id) {
    setMode('planning', false);
    const asset=assetById.get(Number(id)); if(!asset)return;
    const form=document.querySelector('[data-nw-asset-form]');
    form.reset();
    setForm(form,{...asset,ratio:asset.splitter_ratio||8,expected_revision:asset.revision,olt_pon_port:asset.metadata?.oltPonPort||''});
    const canConvertToClosure = asset.asset_type === 'odp';
    form.elements.asset_type.disabled = !canConvertToClosure;
    Array.from(form.elements.asset_type.options).forEach((option) => {
      option.disabled = canConvertToClosure && !['odp', 'closure'].includes(option.value);
    });
    form.querySelector('[data-nw-type-hint]').hidden = !canConvertToClosure;
    document.querySelector('[data-nw-asset-title]').textContent='Edit Perangkat';
    updateSplitterField(); openModal('nwAssetModal');
  }

  function editCable(id) {
    setMode('planning', false);
    const cable=cableById.get(Number(id));if(!cable)return;
    const form=document.querySelector('[data-nw-cable-form]');form.reset();
    setForm(form,{...cable,path_json:JSON.stringify(cable.path||[]),expected_revision:cable.revision});
    document.querySelector('[data-nw-cable-title]').textContent='Edit Jalur Kabel';
    updatePathState();openModal('nwCableModal');
  }

  function updateSplitterField(){const form=document.querySelector('[data-nw-asset-form]');const field=form?.querySelector('.nw-splitter-field');if(field)field.hidden=form.elements.asset_type.value!=='splitter';const oltField=form.querySelector('[data-nw-olt-field]');const ponField=form.querySelector('[data-nw-pon-field]');if(oltField){oltField.hidden=!['olt','odp'].includes(form.elements.asset_type.value);form.elements.legacy_olt_id.disabled=oltField.hidden;}if(ponField){ponField.hidden=form.elements.asset_type.value!=='odp';form.elements.olt_pon_port.disabled=ponField.hidden;}}
  function updatePathState(){const form=document.querySelector('[data-nw-cable-form]');const node=document.querySelector('[data-nw-path-state]');let path=[];try{path=JSON.parse(form.elements.path_json.value||'[]')}catch(_){}node.classList.toggle('ready',path.length>=2);node.innerHTML=path.length>=2?'<i class="bi bi-check2-circle"></i> '+path.length+' titik jalur siap disimpan.':'<i class="bi bi-info-circle"></i> Pilih titik awal dan akhir. Jalur lurus akan dibuat otomatis, atau gambar titik belokan di peta.';}

  function statusSelect(kind,id,status){if(!canEdit)return '<span class="nw-status status-'+escapeHtml(status==='available'?'active':status==='damaged'?'inactive':status==='reserved'?'planned':'building')+'">'+escapeHtml(status)+'</span>';const values=kind==='port'?['available','used','reserved','damaged','unmapped']:['available','used','reserved','damaged'];return '<select class="nw-status-select" data-nw-'+kind+'-status="'+id+'">'+values.map((value)=>'<option value="'+value+'" '+(value===status?'selected':'')+'>'+value+'</option>').join('')+'</select>';}
  function coreEditor(core,cable){const summary=(core.from_asset_name?escapeHtml(core.from_asset_name)+' '+escapeHtml(core.from_port_number||''):'Belum disambung')+(core.to_asset_name?' → '+escapeHtml(core.to_asset_name)+' '+escapeHtml(core.to_port_number||''):'');if(!canEdit)return statusSelect('core',core.id,core.status)+'<small>'+summary+'</small>';const options=(rows,selected,label)=>'<option value="">'+label+'</option>'+rows.map((port)=>'<option value="'+port.id+'" '+(Number(port.id)===Number(selected)?'selected':'')+'>'+escapeHtml(port.port_type)+' '+escapeHtml(port.port_number)+' · '+escapeHtml(port.status)+'</option>').join('');return '<div class="nw-core-connect"><select data-nw-core-state>'+['available','used','reserved','damaged'].map((value)=>'<option value="'+value+'" '+(value===core.status?'selected':'')+'>'+value+'</option>').join('')+'</select><select data-nw-core-from>'+options(cable.fromPorts||[],core.from_port_id,'Port '+escapeHtml(cable.from_name))+'</select><select data-nw-core-to>'+options(cable.toPorts||[],core.to_port_id,'Port '+escapeHtml(cable.to_name))+'</select><button type="button" data-nw-save-core="'+core.id+'">Simpan</button></div><small>'+summary+'</small>';}
  async function showAssetDetail(id){const title=document.querySelector('[data-nw-detail-title]');const body=document.querySelector('[data-nw-detail-body]');title.textContent='Detail Port';body.innerHTML='<div class="nw-empty"><i class="bi bi-arrow-repeat"></i><strong>Memuat detail...</strong></div>';openModal('nwDetailModal');try{const result=await api('/admin/api/network-assets/'+id);const asset=result.asset;const counts=(asset.ports||[]).reduce((acc,port)=>{acc[port.status]=(acc[port.status]||0)+1;return acc;},{});body.innerHTML='<div class="nw-device-cell"><span class="nw-mini-icon type-'+escapeHtml(asset.asset_type)+'"><i class="bi bi-hdd-network"></i></span><div><strong>'+escapeHtml(asset.name)+'</strong><small>'+escapeHtml(labels[asset.asset_type]||asset.asset_type)+' · '+escapeHtml(statusLabels[asset.status]||asset.status)+'</small></div></div><div class="nw-capacity-summary"><div><strong>'+Number(asset.ports?.length||0)+'</strong><span>Total</span></div><div><strong>'+Number(counts.used||0)+'</strong><span>Terpakai</span></div><div><strong>'+Number(counts.available||0)+'</strong><span>Tersedia</span></div><div><strong>'+Number(counts.unmapped||0)+'</strong><span>Belum dipetakan</span></div></div><h4 class="nw-detail-section-title">Matriks port fisik</h4><div class="nw-port-grid">'+(asset.ports||[]).map((port)=>'<article class="nw-port-item"><div class="nw-port-item-head"><strong>'+escapeHtml(port.port_type)+' '+escapeHtml(port.port_number)+'</strong></div>'+statusSelect('port',port.id,port.status)+'<small>'+(port.customer_name?'Pelanggan: '+escapeHtml(port.customer_name):port.connected_asset_name?'Ke: '+escapeHtml(port.connected_asset_name):escapeHtml(port.note||'Belum terhubung'))+'</small></article>').join('')+'</div>'+(asset.cables?.length?'<h4 class="nw-detail-section-title">Jalur terhubung</h4><div class="nw-route">'+asset.cables.map((cable)=>escapeHtml(cable.name)).join(' • ')+'</div>':'');}catch(error){body.innerHTML='<div class="nw-empty"><i class="bi bi-exclamation-circle"></i><strong>Detail gagal dimuat</strong><span>'+escapeHtml(error.message)+'</span></div>';}}
  async function showCableDetail(id){const title=document.querySelector('[data-nw-detail-title]');const body=document.querySelector('[data-nw-detail-body]');title.textContent='Matriks Core Kabel';body.innerHTML='<div class="nw-empty"><i class="bi bi-arrow-repeat"></i><strong>Memuat detail...</strong></div>';openModal('nwDetailModal');try{const result=await api('/admin/api/network-cables/'+id);const cable=result.cable;const counts=(cable.cores||[]).reduce((acc,core)=>{acc[core.status]=(acc[core.status]||0)+1;return acc;},{});body.innerHTML='<div><span class="nw-overline">'+escapeHtml(cable.cable_type)+'</span><h3 style="margin:4px 0">'+escapeHtml(cable.name)+'</h3><p style="color:var(--muted);font-size:12px">'+escapeHtml(cable.from_name)+' → '+escapeHtml(cable.to_name)+'</p></div><div class="nw-capacity-summary"><div><strong>'+Number(cable.cores?.length||0)+'</strong><span>Total core</span></div><div><strong>'+Number(counts.used||0)+'</strong><span>Terpakai</span></div><div><strong>'+Number(counts.available||0)+'</strong><span>Tersedia</span></div><div><strong>'+Number(counts.damaged||0)+'</strong><span>Rusak</span></div></div><div class="nw-core-grid">'+(cable.cores||[]).map((core)=>'<article class="nw-core-item" data-nw-core-card="'+core.id+'"><div class="nw-core-item-head"><strong>Core '+core.core_number+'</strong><span style="width:10px;height:10px;border-radius:50%;background:'+['#2563eb','#f97316','#22c55e','#92400e','#94a3b8','#fff','#ef4444','#111827','#eab308','#7c3aed','#ec4899','#14b8a6'][(Number(core.core_number)-1)%12]+';border:1px solid #94a3b8"></span></div>'+coreEditor(core,cable)+'</article>').join('')+'</div>';}catch(error){body.innerHTML='<div class="nw-empty"><i class="bi bi-exclamation-circle"></i><strong>Detail gagal dimuat</strong><span>'+escapeHtml(error.message)+'</span></div>';}}

  function startCableDrawing() {
    const form=document.querySelector('[data-nw-cable-form]');
    const from=assetById.get(Number(form.elements.from_asset_id.value));const to=assetById.get(Number(form.elements.to_asset_id.value));
    if(!from||!to||from.lat==null||from.lng==null||to.lat==null||to.lng==null){toast('Titik awal dan akhir harus memiliki koordinat.','error');return;}
    closeModal('nwCableModal');switchTab('map');
    let existing=[];try{existing=JSON.parse(form.elements.path_json.value||'[]')}catch(_){}
    const points=Array.isArray(existing)&&existing.length>=2?existing.slice(0,-1).map((point)=>[Number(point[0]),Number(point[1])]):[[Number(from.lat),Number(from.lng)]];
    points[0]=[Number(from.lat),Number(from.lng)];
    if (points.length === 1 && cableContextPoint && drawDistanceMeters(points[0], [cableContextPoint.lat, cableContextPoint.lng]) > 5 && drawDistanceMeters([Number(to.lat), Number(to.lng)], [cableContextPoint.lat, cableContextPoint.lng]) > 5) {
      points.push([cableContextPoint.lat, cableContextPoint.lng]);
    }
    points[0]=[Number(from.lat),Number(from.lng)];
    cableContextPoint = null;
    drawState={form,from,to,points,line:null,markers:[],undo:[],redo:[],selectedIndex:null,dragBefore:null};
    const shell=document.querySelector('.map-shell');
    const bar=document.createElement('div');bar.className='nw-draw-bar';bar.dataset.nwDrawBar='1';
    bar.innerHTML='<div class="nw-draw-copy"><strong>Gambar jalur '+escapeHtml(from.name)+' → '+escapeHtml(to.name)+'</strong><span>Klik peta untuk menambah titik. Pilih titik untuk digeser atau dihapus; titik dekat aset akan tersambung otomatis.</span></div><div class="nw-draw-actions"><button type="button" data-nw-draw-undo>Undo</button><button type="button" data-nw-draw-redo>Redo</button><button type="button" data-nw-draw-delete>Hapus titik</button><button type="button" data-nw-draw-cancel>Batal</button><button type="button" class="primary" data-nw-draw-finish>Selesai</button></div>';
    shell.appendChild(bar);
    map.on('click',addDrawPoint);renderDrawPreview();
  }

  function drawDistanceMeters(a,b){const rad=(v)=>v*Math.PI/180;const dLat=rad(b[0]-a[0]);const dLng=rad(b[1]-a[1]);const x=Math.sin(dLat/2)**2+Math.cos(rad(a[0]))*Math.cos(rad(b[0]))*Math.sin(dLng/2)**2;return 6371000*2*Math.atan2(Math.sqrt(x),Math.sqrt(1-x));}
  function snapDrawPoint(lat,lng){const raw=[Number(lat),Number(lng)];let closest=null;workspace.assets.forEach((asset)=>{if(asset.lat==null||asset.lng==null||asset.status==='inactive')return;const point=[Number(asset.lat),Number(asset.lng)];const distance=drawDistanceMeters(raw,point);if(distance<=25&&(!closest||distance<closest.distance))closest={point,distance};});return closest?closest.point:raw;}
  function rememberDraw(){if(!drawState)return;drawState.undo.push(JSON.stringify(drawState.points));if(drawState.undo.length>50)drawState.undo.shift();drawState.redo=[];}
  function addDrawPoint(event){if(!drawState)return;rememberDraw();drawState.points.push(snapDrawPoint(event.latlng.lat,event.latlng.lng));drawState.selectedIndex=drawState.points.length-1;renderDrawPreview();}
  function renderDrawPreview(){if(!drawState)return;if(drawState.line)map.removeLayer(drawState.line);drawState.markers.forEach((m)=>map.removeLayer(m));drawState.markers=[];const preview=drawState.points.concat([[Number(drawState.to.lat),Number(drawState.to.lng)]]);drawState.line=L.polyline(preview,{color:'#f59e0b',weight:5,dashArray:'8 7'}).addTo(map);drawState.points.forEach((point,index)=>{const selected=drawState.selectedIndex===index;const marker=L.marker(point,{draggable:index>0,icon:L.divIcon({className:'nw-draw-point-marker',html:'<span class="nw-draw-point '+(selected?'selected':'')+'">'+(index+1)+'</span>',iconSize:[28,28],iconAnchor:[14,14]})}).addTo(map);marker.on('click',(event)=>{L.DomEvent.stopPropagation(event);drawState.selectedIndex=index;renderDrawPreview();});if(index>0){marker.on('dragstart',()=>{drawState.dragBefore=JSON.stringify(drawState.points);});marker.on('dragend',()=>{if(drawState.dragBefore){drawState.undo.push(drawState.dragBefore);drawState.redo=[];drawState.dragBefore=null;}const pos=marker.getLatLng();drawState.points[index]=snapDrawPoint(pos.lat,pos.lng);renderDrawPreview();});}drawState.markers.push(marker);});const undo=document.querySelector('[data-nw-draw-undo]');const redo=document.querySelector('[data-nw-draw-redo]');const del=document.querySelector('[data-nw-draw-delete]');if(undo)undo.disabled=!drawState.undo.length;if(redo)redo.disabled=!drawState.redo.length;if(del)del.disabled=!(drawState.selectedIndex>0);}
  function stopDrawing(save){if(!drawState)return;map.off('click',addDrawPoint);if(drawState.line)map.removeLayer(drawState.line);drawState.markers.forEach((m)=>map.removeLayer(m));document.querySelector('[data-nw-draw-bar]')?.remove();if(save){drawState.form.elements.path_json.value=JSON.stringify(drawState.points.concat([[Number(drawState.to.lat),Number(drawState.to.lng)]]));updatePathState();}const reopen=drawState.form;drawState=null;openModal('nwCableModal');reopen.querySelector('input[name="name"]')?.focus();if(save)reopen.dispatchEvent(new Event('input',{bubbles:true}));}

  window.addEventListener('nw:map-context', (event) => {
    if (document.querySelector('[data-nw-panel="map"]')?.hidden) return;
    openMapCreateMenu({ lat: Number(event.detail?.lat), lng: Number(event.detail?.lng) });
  });

  document.addEventListener('click',async(event)=>{
    const createAt = event.target.closest('[data-nw-create-at]');
    if (createAt && canEdit && contextPoint) {
      const point = contextPoint;
      const type = createAt.dataset.nwCreateAt;
      map.closePopup();
      contextPoint = null;
      if (type === 'customer') {
        const url = new URL('/admin/customers', window.location.origin);
        url.searchParams.set('openAdd', '1');
        url.searchParams.set('mapLat', point.lat.toFixed(7));
        url.searchParams.set('mapLng', point.lng.toFixed(7));
        window.location.assign(url.toString());
      } else if (type === 'cable') {
        beginCable(point);
      } else if (labels[type]) {
        beginAsset(type, point);
      }
      return;
    }
    if(event.target.closest('[data-nw-refresh-workspace]')){try{await refreshWorkspace();toast('Tampilan jaringan diperbarui.');}catch(error){toast(error.message,'error');}return;}
    const modeButton=event.target.closest('[data-nw-mode]');if(modeButton){setMode(modeButton.dataset.nwMode);return;}
    if(event.target.closest('[data-nw-close-selection]')){hideAssetSelection();return;}
    if(event.target.closest('[data-nw-open-issues]')){switchTab('audit');return;}
    const openSection=event.target.closest('[data-nw-open-section]');if(openSection){setMode('planning',false);switchTab(openSection.dataset.nwOpenSection);return;}
    const tab=event.target.closest('[data-nw-tab]');if(tab){switchTab(tab.dataset.nwTab);return;}
    const view=event.target.closest('[data-nw-view]');if(view){switchTab(view.dataset.nwView);return;}
    if(event.target.closest('[data-nw-focus-search]')){switchTab('map');document.querySelector('[data-nw-global-search]')?.focus();return;}
    if(event.target.closest('.no-create-options button'))event.target.closest('details')?.removeAttribute('open');
    const quickAsset=event.target.closest('[data-nw-quick-asset]');if(quickAsset&&canEdit){beginAsset(quickAsset.dataset.nwQuickAsset);return;}
    const saveCore=event.target.closest('[data-nw-save-core]');if(saveCore){const card=saveCore.closest('[data-nw-core-card]');saveCore.disabled=true;try{await api('/admin/api/network-cores/'+saveCore.dataset.nwSaveCore,{method:'PUT',body:JSON.stringify({status:card.querySelector('[data-nw-core-state]').value,from_port_id:card.querySelector('[data-nw-core-from]').value,to_port_id:card.querySelector('[data-nw-core-to]').value})});toast('Sambungan core berhasil disimpan.');}catch(error){toast(error.message,'error');}finally{saveCore.disabled=false;}return;}
    const closer=event.target.closest('[data-nw-close]');if(closer){closeModal(closer.dataset.nwClose);return;}
    if(event.target.closest('[data-nw-open-asset]')){beginAsset('server');return;}
    if(event.target.closest('[data-nw-open-cable]')){beginCable();return;}
    if(event.target.closest('[data-nw-open-plan]')){document.querySelector('[data-nw-plan-form]').reset();openModal('nwPlanModal');return;}
    const focusA=event.target.closest('[data-nw-focus-asset]');if(focusA){focusAsset(focusA.dataset.nwFocusAsset);return;}
    const focusC=event.target.closest('[data-nw-focus-cable]');if(focusC){focusCable(focusC.dataset.nwFocusCable);return;}
    const focusCustomer=event.target.closest('[data-nw-focus-customer]');if(focusCustomer){switchTab('map');window.focusCustomerById?.(focusCustomer.dataset.nwFocusCustomer);return;}
    const detailA=event.target.closest('[data-nw-asset-detail]');if(detailA){showAssetDetail(detailA.dataset.nwAssetDetail);return;}
    const detailC=event.target.closest('[data-nw-cable-detail]');if(detailC){showCableDetail(detailC.dataset.nwCableDetail);return;}
    const editA=event.target.closest('[data-nw-edit-asset]');if(editA){editAsset(editA.dataset.nwEditAsset);return;}
    const editC=event.target.closest('[data-nw-edit-cable]');if(editC){editCable(editC.dataset.nwEditCable);return;}
    const archiveA=event.target.closest('[data-nw-archive-asset]');if(archiveA&&confirm('Nonaktifkan perangkat ini? Jalur aktif harus dinonaktifkan lebih dahulu.')){try{await api('/admin/api/network-assets/'+archiveA.dataset.nwArchiveAsset,{method:'DELETE'});await refreshWorkspace();}catch(error){toast(error.message,'error');}return;}
    const archiveC=event.target.closest('[data-nw-archive-cable]');if(archiveC&&confirm('Nonaktifkan jalur kabel ini?')){try{await api('/admin/api/network-cables/'+archiveC.dataset.nwArchiveCable,{method:'DELETE'});await refreshWorkspace();}catch(error){toast(error.message,'error');}return;}
    if(event.target.closest('[data-nw-fit]')){fitNetwork();return;}
    if(event.target.closest('[data-nw-locate]')){if(!navigator.geolocation){toast('GPS tidak tersedia.','error');return;}navigator.geolocation.getCurrentPosition((position)=>{switchTab('map');map.setView([position.coords.latitude,position.coords.longitude],17);L.circle([position.coords.latitude,position.coords.longitude],{radius:Math.max(8,position.coords.accuracy||10),color:'#2563eb'}).addTo(map);},(error)=>toast(error.message||'Lokasi gagal dibaca.','error'),{enableHighAccuracy:true,timeout:12000});return;}
    if(event.target.closest('[data-nw-start-draw]')){startCableDrawing();return;}
    if(event.target.closest('[data-nw-draw-undo]')){if(drawState&&drawState.undo.length){drawState.redo.push(JSON.stringify(drawState.points));drawState.points=JSON.parse(drawState.undo.pop());drawState.selectedIndex=null;renderDrawPreview();}return;}
    if(event.target.closest('[data-nw-draw-redo]')){if(drawState&&drawState.redo.length){drawState.undo.push(JSON.stringify(drawState.points));drawState.points=JSON.parse(drawState.redo.pop());drawState.selectedIndex=null;renderDrawPreview();}return;}
    if(event.target.closest('[data-nw-draw-delete]')){if(drawState&&drawState.selectedIndex>0){rememberDraw();drawState.points.splice(drawState.selectedIndex,1);drawState.selectedIndex=null;renderDrawPreview();}return;}
    if(event.target.closest('[data-nw-draw-cancel]')){stopDrawing(false);return;}
    if(event.target.closest('[data-nw-draw-finish]')){stopDrawing(true);return;}
    if(event.target.closest('[data-nw-pick-location]')){const form=document.querySelector('[data-nw-asset-form]');closeModal('nwAssetModal');switchTab('map');pickLocationState=form;toast('Klik titik lokasi perangkat pada peta.');map.once('click',(click)=>{form.elements.lat.value=click.latlng.lat.toFixed(7);form.elements.lng.value=click.latlng.lng.toFixed(7);pickLocationState=null;openModal('nwAssetModal');form.dispatchEvent(new Event('input',{bubbles:true}));});return;}
    const material=event.target.closest('[data-nw-plan-material]');if(material){const form=document.querySelector('[data-nw-material-form]');form.reset();form.elements.plan_id.value=material.dataset.nwPlanMaterial;openModal('nwMaterialModal');return;}
    const validate=event.target.closest('[data-nw-validate-plan]');if(validate){try{const result=await api('/admin/api/network-plans/'+validate.dataset.nwValidatePlan+'/validate',{method:'POST'});toast(result.validation.warnings?.length?'Validasi berhasil dengan catatan: '+result.validation.warnings.join(' '):'Rencana valid dan siap diaktifkan.');await refreshWorkspace();}catch(error){toast(error.message,'error');}return;}
    const activate=event.target.closest('[data-nw-activate-plan]');if(activate&&confirm('Aktifkan rencana ini dan konsumsi material yang sudah direservasi?')){try{await api('/admin/api/network-plans/'+activate.dataset.nwActivatePlan+'/activate',{method:'POST'});await refreshWorkspace();}catch(error){toast(error.message,'error');}return;}
    const cancel=event.target.closest('[data-nw-cancel-plan]');if(cancel&&confirm('Batalkan rencana dan lepaskan semua reservasi material?')){try{await api('/admin/api/network-plans/'+cancel.dataset.nwCancelPlan+'/cancel',{method:'POST'});await refreshWorkspace();}catch(error){toast(error.message,'error');}return;}
    const popupAsset=event.target.closest('[data-nw-popup-asset]');if(popupAsset){const asset=assetById.get(Number(popupAsset.dataset.nwPopupAsset));if(asset){assetMarkers.get(Number(asset.id))?.setPopupContent(assetPopup(asset));showAssetSelection(asset);}return;}
  });

  document.querySelector('[data-nw-asset-form]')?.addEventListener('change',(event)=>{
    if(event.target.name!=='asset_type')return;
    const form=event.currentTarget;
    const original=assetById.get(Number(form.elements.id.value));
    if(original?.asset_type==='odp')form.elements.capacity.value=form.elements.asset_type.value==='closure'?'0':String(original.capacity||0);
    updateSplitterField();
  });
  document.addEventListener('change',async(event)=>{const port=event.target.closest('[data-nw-port-status]');const core=event.target.closest('[data-nw-core-status]');if(!port&&!core)return;event.target.disabled=true;try{const kind=port?'ports':'cores';const id=(port||core).dataset[port?'nwPortStatus':'nwCoreStatus'];await api('/admin/api/network-'+kind+'/'+id,{method:'PUT',body:JSON.stringify({status:event.target.value})});toast((port?'Port':'Core')+' berhasil diperbarui.');}catch(error){toast(error.message,'error');event.target.disabled=false;}});
  async function submitNetworkEditor(event,kind) {
    event.preventDefault();if(!canEdit)return;
    const form=event.currentTarget,submit=form.querySelector('[type=submit]');
    if(submit.disabled)return;
    submit.disabled=true;const status=form.querySelector('[data-nw-save-status]');status.hidden=true;
    let committed=false;
    try {
      ensureMutationKey(form);
      const body=formObject(form),target=body.id;delete body.id;
      const saved=await api('/admin/api/network-'+(kind==='asset'?'assets':'cables')+(target?'/'+target:''),{method:target?'PUT':'POST',body:JSON.stringify(body)});
      const entity=saved[kind];committed=true;
      const previousId=acknowledgeSave(form,entity);
      window.dispatchEvent(new CustomEvent('nw:editor-committed',{detail:{form,previousId}}));
      const photo=kind==='asset'?form.elements.photo.files?.[0]:null;
      if(photo){const fd=new FormData();fd.append('photo',photo);await api('/admin/api/network-assets/'+entity.id+'/photo',{method:'POST',body:fd});}
      window.dispatchEvent(new CustomEvent('nw:editor-saved',{detail:form}));
      closeModal(kind==='asset'?'nwAssetModal':'nwCableModal');
      toast(saved.replayed?'Permintaan sebelumnya sudah tersimpan. Data terbaru ditampilkan.':kind==='asset'?'Perangkat berhasil disimpan.':'Jalur kabel berhasil disimpan.');
      try{await refreshWorkspace();}catch(error){toast('Data sudah tersimpan. Tampilan belum diperbarui; gunakan tombol Perbarui.','error');}
    } catch(error) {
      status.hidden=false;status.querySelector('[data-nw-save-message]').textContent=committed?'Data perangkat sudah tersimpan. Foto belum berhasil diproses: '+error.message:error.message;
      status.querySelector('[data-nw-check-save]').hidden=committed;
      toast(committed?'Data perangkat tersimpan; periksa bagian foto.':error.message,'error');
    } finally {submit.disabled=false;}
  }
  for(const [selector,kind]of [['[data-nw-asset-form]','asset'],['[data-nw-cable-form]','cable']]) {
    const form=document.querySelector(selector);if(!form)continue;
    const status=document.createElement('div');status.className='no-warning';status.dataset.nwSaveStatus='';status.hidden=true;
    const message=document.createElement('p');message.dataset.nwSaveMessage='';status.append(message);
    const check=document.createElement('button');check.type='button';check.className='btn btn-g btn-sm';check.dataset.nwCheckSave='';check.textContent='Periksa hasil penyimpanan';status.append(check);form.querySelector('.mbody').prepend(status);
    form.addEventListener('submit',event=>submitNetworkEditor(event,kind));
    check.addEventListener('click',async()=>{
      check.disabled=true;
      try {
        const saved=await api('/admin/api/network-editor-requests/'+encodeURIComponent(ensureMutationKey(form)));
        const entity=saved[kind];if(!entity)throw Error('Jenis permintaan berbeda. Periksa kembali editor.');
        const previousId=acknowledgeSave(form,entity);
        setForm(form,{...entity,expected_revision:entity.revision,path_json:entity.path_json||JSON.stringify(entity.path||[]),ratio:entity.splitter_ratio||8,olt_pon_port:entity.metadata?.oltPonPort||''});
        updateSplitterField();if(kind==='cable')updatePathState();
        window.dispatchEvent(new CustomEvent('nw:editor-recovered',{detail:{form,previousId}}));
        message.textContent='Penyimpanan ditemukan. Data terbaru dimuat; perubahan lokal tetap tersedia pada Pulihkan draf.';check.hidden=true;
        try{await refreshWorkspace();}catch{toast('Penyimpanan ditemukan; tampilan peta belum diperbarui.','error');}
      }catch(error){message.textContent=error.message;}finally{check.disabled=false;}
    });
  }

  for(const kind of ['plan','material','optical']) {
    const form=document.querySelector('[data-nw-'+kind+'-form]');if(!form)continue;
    form.addEventListener('submit',async(event)=>{
      event.preventDefault();if(!canEdit)return;
      const submit=form.querySelector('[type=submit]');if(submit.disabled)return;
      submit.disabled=true;
      try {
        const body=formObject(form),planId=body.plan_id;delete body.plan_id;
        const url=kind==='plan'?'/admin/api/network-plans':kind==='material'?'/admin/api/network-plans/'+planId+'/materials':'/admin/api/network-optical-settings';
        await api(url,{method:kind==='optical'?'PUT':'POST',body:JSON.stringify(body)});
        if(kind!=='optical')closeModal(kind==='plan'?'nwPlanModal':'nwMaterialModal');
        toast(kind==='plan'?'Rencana berhasil dibuat.':kind==='material'?'Material berhasil direservasi.':'Parameter optik berhasil disimpan.');
        try{await refreshWorkspace();}catch{toast('Data sudah tersimpan. Gunakan Perbarui untuk memperbarui tampilan.','error');}
      }catch(error){toast(error.message,'error');}finally{submit.disabled=false;}
    });
  }


  function filterAssetTable(){const search=(document.querySelector('[data-nw-asset-search]')?.value||'').trim().toLowerCase();const type=document.querySelector('[data-nw-asset-type]')?.value||'all';const status=document.querySelector('[data-nw-asset-status]')?.value||'all';const area=document.querySelector('[data-nw-asset-area]')?.value||'all';let visible=0;document.querySelectorAll('[data-nw-assets-body] tr').forEach((row)=>{const show=(!search||row.dataset.search.includes(search))&&(type==='all'||row.dataset.type===type)&&(status==='all'||row.dataset.status===status)&&(area==='all'||row.dataset.area===area);row.hidden=!show;if(show)visible+=1;});document.querySelectorAll('[data-nw-customer-row]').forEach((row)=>{const show=(!search||row.dataset.search.includes(search))&&(type==='all'||type==='customer')&&(status==='all'||row.dataset.status===status)&&(area==='all'||row.dataset.area===area);row.hidden=!show;if(show)visible+=1;});const empty=document.querySelector('[data-nw-assets-empty]');if(empty)empty.hidden=visible>0;}
  ['[data-nw-asset-search]','[data-nw-asset-type]','[data-nw-asset-status]','[data-nw-asset-area]'].forEach((selector)=>document.querySelector(selector)?.addEventListener('input',filterAssetTable));
  ['[data-nw-map-type]','[data-nw-map-status]','[data-nw-map-area]'].forEach((selector)=>document.querySelector(selector)?.addEventListener('change',renderNetworkLayers));

  document.addEventListener('keydown',(event)=>{if(event.key==='Escape'){if(drawState)stopDrawing(false);document.querySelectorAll('.mo.show').forEach((node)=>closeModal(node.id));}});

  window.addEventListener('nw:legacy-odp-selected', (event) => {
    const asset = workspace.assets.find((item) => Number(item.legacy_odp_id) === Number(event.detail?.legacyOdpId));
    if (asset) showAssetSelection(asset);
  });
  window.addEventListener('nw:customer-selected', hideAssetSelection);

  initMapDisplay();
  const initialUrl = new URL(window.location.href);
  const requestedView=initialUrl.searchParams.get('view')||'map';
  setMode(initialUrl.searchParams.get('mode') === 'incidents' ? 'incidents' : initialUrl.searchParams.get('mode') === 'planning' || ['cables','planning','optical'].includes(requestedView) ? 'planning' : 'operations', false);
  switchTab(requestedView);
  buildMapLayers();
})();
