const db = require('../config/database');

function id(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('ID jaringan tidak valid.');
  return Number(value);
}
function hasPoint(row) {
  return row.lat != null && row.lng != null && String(row.lat).trim() !== '' && String(row.lng).trim() !== ''
    && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lng))
    && Math.abs(Number(row.lat)) <= 90 && Math.abs(Number(row.lng)) <= 180
    && !(Number(row.lat) === 0 && Number(row.lng) === 0);
}
function snapshot() {
  // ponytail: snapshot untuk jaringan saat ini; gunakan pemuatan per cabang jika audit ribuan aset menjadi lambat.
  const assets = db.prepare('SELECT id,name,asset_type,status,lat,lng,parent_asset_id,legacy_odp_id,legacy_olt_id FROM network_assets').all();
  const customers = db.prepare('SELECT id,customer_code,name,status,lat,lng,odp_id,olt_id FROM customers').all();
  const odps = db.prepare('SELECT id,name,olt_id,pon_port,lat,lng FROM odps').all();
  const olts = db.prepare('SELECT id,name FROM olts').all();
  const ports = db.prepare("SELECT p.id,p.customer_id,p.asset_id,p.port_number,a.legacy_odp_id FROM network_ports p JOIN network_assets a ON a.id=p.asset_id WHERE p.status='used' AND a.status='active' AND p.customer_id IS NOT NULL").all();
  const cables = db.prepare('SELECT id,name,status,from_asset_id,to_asset_id,path_json FROM network_cables').all();
  const byAsset = new Map(assets.map(a => [a.id, a]));
  const byOdp = new Map(odps.map(a => [a.id, a]));
  const byOlt = new Map(olts.map(a => [a.id, a]));
  const portsByCustomer = new Map();
  for (const port of ports) {
    if (!portsByCustomer.has(port.customer_id)) portsByCustomer.set(port.customer_id, []);
    portsByCustomer.get(port.customer_id).push(port);
  }
  function mapping(customer) {
    const links = portsByCustomer.get(customer.id) || [];
    if (links.some(p => !p.legacy_odp_id)) return { issue: 'Pemetaan port pelanggan belum terkait ODP atau bertentangan.' };
    const odpIds = new Set([customer.odp_id, ...links.map(p => p.legacy_odp_id)].filter(Boolean));
    if (odpIds.size > 1 || links.length > 1) return { issue: 'Pemetaan pelanggan dan port jaringan bertentangan.' };
    const odp = byOdp.get([...odpIds][0]);
    if (!odp) return { issue: odpIds.size ? 'ODP yang dirujuk tidak ditemukan.' : 'Pelanggan belum dipasangkan ke ODP.' };
    const asset = assets.find(a => a.legacy_odp_id === odp.id);
    if (asset && asset.status !== 'active') return { issue: 'ODP pelanggan belum aktif pada data jaringan.' };
    if (customer.olt_id && odp.olt_id && customer.olt_id !== odp.olt_id) return { issue: 'OLT pelanggan berbeda dengan sumber ODP.' };
    return { odp, port: links[0] || null };
  }
  return { assets, customers, odps, olts, cables, byAsset, byOdp, byOlt, mapping };
}

function audit(options = {}) {
  const page = options.page == null ? 1 : id(options.page);
  const allowed = ['all', 'location', 'mapping', 'trunk', 'topology'];
  const kind = options.kind || 'all';
  if (!allowed.includes(kind)) throw new Error('Jenis pemeriksaan tidak valid.');
  return db.transaction(() => {
    const s = snapshot(), issues = [];
    const add = (kind, entity, row, message) => issues.push({ kind, entity, id: row.id, name: row.name, message });
    let mapped = 0, complete = 0;
    for (const customer of s.customers) {
      if (!hasPoint(customer)) add('location', 'customer', customer, 'Titik rumah belum lengkap atau tidak valid.');
      const link = s.mapping(customer);
      if (link.issue) add('mapping', 'customer', customer, link.issue);
      else {
        mapped++;
        if (s.byOlt.has(link.odp.olt_id) && String(link.odp.pon_port || '').trim()) complete++;
      }
    }
    for (const odp of s.odps) {
      if (!s.byOlt.has(odp.olt_id) || !String(odp.pon_port || '').trim()) add('trunk', 'odp', odp, 'Sumber OLT dan port PON belum lengkap.');
    }
    for (const asset of s.assets.filter(a => a.status !== 'inactive')) {
      if (!hasPoint(asset)) add('location', 'asset', asset, 'Lokasi perangkat belum lengkap atau tidak valid.');
      const seen = new Set(); let cursor = asset;
      while (cursor?.parent_asset_id) {
        if (seen.has(cursor.id)) { add('topology', 'asset', asset, 'Hubungan induk membentuk putaran.'); break; }
        seen.add(cursor.id);
        const parent = s.byAsset.get(cursor.parent_asset_id);
        if (!parent || parent.status === 'inactive') { add('topology', 'asset', asset, 'Perangkat induk tidak tersedia atau nonaktif.'); break; }
        cursor = parent;
      }
    }
    for (const cable of s.cables.filter(c => c.status !== 'inactive')) {
      let path; try { path = JSON.parse(cable.path_json || '[]'); } catch (_) { path = []; }
      const validPath=Array.isArray(path)&&path.length>=2&&path.every(p=>Array.isArray(p)&&hasPoint({lat:p[0],lng:p[1]}));
      if (!validPath) add('topology', 'cable', cable, 'Lintasan kabel belum lengkap atau koordinatnya tidak valid.');
      if (!s.byAsset.has(cable.from_asset_id) || !s.byAsset.has(cable.to_asset_id) || cable.from_asset_id === cable.to_asset_id) add('topology', 'cable', cable, 'Titik awal atau akhir kabel tidak valid.');
      if(validPath){
        const from=s.byAsset.get(cable.from_asset_id),to=s.byAsset.get(cable.to_asset_id);
        const length=require('./networkPlanningService').pathLength;
        if((from&&hasPoint(from)&&length([path[0],[Number(from.lat),Number(from.lng)]])>30)||(to&&hasPoint(to)&&length([path.at(-1),[Number(to.lat),Number(to.lng)]])>30)) add('topology','cable',cable,'Ujung jalur berjarak lebih dari 30 m dari perangkat. Periksa titik awal/akhir melalui Gambar jalur.');
      }
    }
    const counts = Object.fromEntries(allowed.filter(k => k !== 'all').map(k => [k, issues.filter(i => i.kind === k).length]));
    const rows = issues.filter(i => kind === 'all' || i.kind === kind);
    const pages = Math.max(1, Math.ceil(rows.length / 50)), current = Math.min(page, pages);
    return { checkedAt: new Date().toISOString(), summary: { customers: s.customers.length, mapped, completeToPon: complete, issues: issues.length, counts }, kind, page: current, pages, total: rows.length, rows: rows.slice((current - 1) * 50, current * 50) };
  })();
}

function trace(options = {}) {
  if (Boolean(options.customer_id) === Boolean(options.asset_id)) throw new Error('Pilih satu pelanggan atau perangkat.');
  const targetId = id(options.customer_id || options.asset_id);
  return db.transaction(() => {
    const s = snapshot();
    let customer = null, source = null, odp = null, warning = '', port = null;
    if (options.customer_id) {
      customer = s.customers.find(c => c.id === targetId);
      if (!customer) throw new Error('Pelanggan tidak ditemukan.');
      const link = s.mapping(customer); odp = link.odp; warning = link.issue || ''; port = link.port;
      if (odp) source = s.assets.find(a => a.legacy_odp_id === odp.id && a.status === 'active');
    } else {
      source = s.byAsset.get(targetId);
      if (!source) throw new Error('Perangkat tidak ditemukan.');
      odp = s.byOdp.get(source.legacy_odp_id);
    }
    const chain = [], seen = new Set(); let cursor = source;
    while (cursor) {
      if (seen.has(cursor.id)) { warning = 'Topologi berputar; penelusuran dihentikan.'; break; }
      seen.add(cursor.id); chain.push(cursor);
      if (cursor.status !== 'active') { warning = 'Jalur melewati perangkat yang belum aktif.'; break; }
      if (!cursor.parent_asset_id) break;
      cursor = s.byAsset.get(cursor.parent_asset_id);
      if (!cursor) warning = 'Data induk jalur tidak ditemukan.';
    }
    const descendantIds = new Set(source ? [source.id] : []);
    // Only explicit parent relationships establish coverage. Crossing/nearby cables do not.
    for (let changed = true; changed;) {
      changed = false;
      for (const asset of s.assets) if (asset.status === 'active' && descendantIds.has(asset.parent_asset_id) && !descendantIds.has(asset.id)) { descendantIds.add(asset.id); changed = true; }
    }
    const odpIds = new Set(s.assets.filter(a => descendantIds.has(a.id)).map(a => a.legacy_odp_id).filter(Boolean));
    if (odp) odpIds.add(odp.id);
    const coverage = s.customers.filter(c => { const link = s.mapping(c); return !link.issue && odpIds.has(link.odp.id); });
    const excluded = s.customers.filter(c => odpIds.has(c.odp_id) && s.mapping(c).issue)
      .map(c => ({ id:c.id, name:c.name, customer_code:c.customer_code, reason:s.mapping(c).issue }));
    const olt = odp && s.byOlt.get(odp.olt_id), pon = String(odp?.pon_port || '').trim();
    const cableIds = [];
    for (let i = 0; i < chain.length - 1; i++) {
      const matching = s.cables.filter(c => c.status === 'active' && c.from_asset_id === chain[i + 1].id && c.to_asset_id === chain[i].id);
      if (matching.length === 1) cableIds.push(matching[0].id);
    }
    return {
      customer, asset: source || null, odp: odp || null, port, olt: olt || null, pon,
      chain: chain.slice().reverse(), cableIds,
      coverage: coverage.map(c => ({ id: c.id, name: c.name, customer_code: c.customer_code, billingStatus: c.status })),
      excluded,
      completeToPon: Boolean(!warning && olt && pon), warning,
      note: 'Cakupan berdasarkan pemetaan tersimpan, bukan daftar pelanggan offline. Core dan kondisi lapangan tetap perlu diverifikasi.'
    };
  })();
}

function history() {
  const { formatBillingDateTime } = require('./timeZoneService');
  return db.prepare('SELECT id,entity_type,entity_id,action,actor,created_at FROM network_revisions ORDER BY id DESC LIMIT 50').all()
    .map(row => ({ ...row, timeLabel: formatBillingDateTime(row.created_at) }));
}

function revision(kind, entityId) {
  return Number(db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM network_revisions WHERE entity_type=? AND entity_id=?').get(kind, id(entityId)).n);
}

function guardedUpdate(kind, entityId, expected, update) {
  if (!['asset', 'cable'].includes(kind) || !/^\d+$/.test(String(expected)) || !Number.isSafeInteger(Number(expected))) throw new Error('Muat ulang data sebelum menyimpan perubahan.');
  return db.transaction(() => {
    if (revision(kind, entityId) !== Number(expected)) throw new Error('Data sudah diubah petugas lain. Draf Anda tetap tersedia; muat ulang data sebelum mencoba lagi.');
    return update();
  }).immediate();
}

function requestKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{24,80}$/.test(value)) throw new Error('Muat ulang editor sebelum menyimpan. Identitas permintaan belum tersedia.');
  return value;
}

function editorRequest(key, actor) {
  const row = db.prepare('SELECT operation,entity_id,actor FROM network_editor_requests WHERE request_key=?').get(requestKey(key));
  if (!row) return null;
  if (row.actor !== String(actor).trim()) { const error = new Error('Permintaan ini bukan milik sesi petugas Anda.'); error.status = 403; throw error; }
  const planning = require('./networkPlanningService');
  const kind = row.operation.split(':')[0];
  const entity = kind === 'asset' ? planning.getAssetDetail(row.entity_id) : planning.getCableDetail(row.entity_id);
  return { kind, entity, replayed: true };
}

function mutate(operation, key, actor, data, work) {
  if (!['asset:create','asset:update','cable:create','cable:update'].includes(operation)) throw new Error('Operasi editor tidak valid.');
  requestKey(key);
  const owner = String(actor || '').trim();
  if (!owner || owner.length > 120) throw new Error('Identitas petugas tidak valid.');
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().filter(k=>!['_csrf','_mutation_key'].includes(k)).map(k=>[k,canonical(value[k])])) : value;
  const fingerprint = require('crypto').createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
  return db.transaction(() => {
    const prior = db.prepare('SELECT operation,actor,fingerprint FROM network_editor_requests WHERE request_key=?').get(key);
    if (prior) {
      if (prior.actor !== owner || prior.operation !== operation || prior.fingerprint !== fingerprint) {
        const error = new Error('Permintaan sebelumnya sudah tercatat dengan isi berbeda. Periksa hasil penyimpanan sebelum melanjutkan.'); error.status = 409; throw error;
      }
      return editorRequest(key, owner);
    }
    const entity = work();
    db.prepare('INSERT INTO network_editor_requests(request_key,actor,operation,fingerprint,entity_id) VALUES(?,?,?,?,?)')
      .run(key, owner, operation, fingerprint, id(entity.id));
    const saved = editorRequest(key, owner);
    return { ...saved, replayed: false };
  }).immediate();
}

function incidentRows(where,params=[]) {
  const {formatBillingDateTime}=require('./timeZoneService');
  return db.prepare(`SELECT m.id,m.zone_label,m.status AS monitoring_status,m.detected_at,m.recovered_at,
    m.last_snapshot_at,m.baseline_count,m.offline_count,l.task_id,l.asset_id,l.verified_by,l.verified_at,l.recovery_note,
    t.status AS task_status,t.technician_id,t.completion_note,tech.name AS technician_name,a.name AS asset_name,
    (SELECT COUNT(*) FROM technician_task_evidence e WHERE e.task_id=t.id) AS evidence_count
    FROM mass_outage_incidents m LEFT JOIN network_incident_tasks l ON l.incident_id=m.id
    LEFT JOIN technician_tasks t ON t.id=l.task_id LEFT JOIN technicians tech ON tech.id=t.technician_id
    LEFT JOIN network_assets a ON a.id=l.asset_id ${where}
    ORDER BY m.detected_at DESC,m.id DESC LIMIT 50`).all(...params).map(row=>({
      ...row,detected_label:formatBillingDateTime(row.detected_at),recovered_label:formatBillingDateTime(row.recovered_at),
      snapshot_label:formatBillingDateTime(row.last_snapshot_at),verified_label:formatBillingDateTime(row.verified_at),
      can_verify:Boolean(row.task_status==='done'&&row.evidence_count>0&&row.monitoring_status==='recovered'&&row.recovered_at&&!row.verified_at)
    }));
}

function incidents(options={}) {
  const status=options.status||'active';if(!['active','recent'].includes(status))throw Error('Filter gangguan tidak valid.');
  const rows=incidentRows(status==='active'?"WHERE m.status='open' OR (l.task_id IS NOT NULL AND l.verified_at IS NULL AND t.status<>'cancelled')":'');
  return {rows,technicians:db.prepare('SELECT id,name FROM technicians WHERE is_active=1 ORDER BY name').all(),
    assets:db.prepare("SELECT id,name FROM network_assets WHERE status='active' ORDER BY name").all()};
}

function incidentNote(value) {
  if(typeof value!=='string'||value.trim().length<10||value.trim().length>2000)throw Error('Isi catatan pemeriksaan 10–2000 karakter.');
  return value.trim();
}

function incidentRevision(incidentId,action,details,actor) {
  db.prepare('INSERT INTO network_revisions(entity_type,entity_id,action,snapshot_json,actor) VALUES(?,?,?,?,?)')
    .run('incident',incidentId,action,JSON.stringify(details),actor);
}

function assignIncident(incidentId,data,actor='Admin') {
  const target=id(incidentId),technician=id(data.technician_id),assetId=data.asset_id?id(data.asset_id):null,note=incidentNote(data.note);
  return db.transaction(()=>{
    const incident=db.prepare('SELECT id,zone_label FROM mass_outage_incidents WHERE id=?').get(target);
    if(!incident)throw Error('Kejadian monitoring tidak ditemukan.');
    const prior=incidentRows('WHERE m.id=?',[target])[0];
    if(prior.task_id&&prior.task_status!=='cancelled')return {...prior,replayed:true};
    const asset=assetId?db.prepare("SELECT id,name,lat,lng,address FROM network_assets WHERE id=? AND status='active'").get(assetId):null;
    if(assetId&&!asset)throw Error('Titik pemeriksaan tidak ditemukan atau tidak aktif.');
    const result=require('./techService').createTechnicianTask({
      title:'Periksa jaringan · '+String(incident.zone_label||'Wilayah').slice(0,100),task_type:'repair',status:'assigned',priority:'high',
      description:'Kejadian monitoring #'+target+'. Pengelompokan wilayah belum memastikan titik kabel putus.\n'+note,
      customer_address:asset?.address||'',location_note:asset?asset.name+' — titik pemeriksaan, bukan kepastian kerusakan.':'Lokasi fisik belum terverifikasi; cocokkan di lapangan.',
      technician_id:technician,created_by_name:actor
    });
    const taskId=Number(result.lastInsertRowid);
    db.prepare(`INSERT INTO network_incident_tasks(incident_id,task_id,asset_id,assigned_by) VALUES(?,?,?,?)
      ON CONFLICT(incident_id) DO UPDATE SET task_id=excluded.task_id,asset_id=excluded.asset_id,assigned_by=excluded.assigned_by,
      assigned_at=CURRENT_TIMESTAMP,verified_at=NULL,verified_by=NULL,recovery_note=''`).run(target,taskId,assetId,actor);
    incidentRevision(target,'ASSIGN',{taskId,assetId,note},actor);
    return {...incidentRows('WHERE m.id=?',[target])[0],replayed:false};
  }).immediate();
}

function verifyIncident(incidentId,data,actor='Admin') {
  const target=id(incidentId),taskId=id(data.task_id),note=incidentNote(data.note);
  return db.transaction(()=>{
    const row=incidentRows('WHERE m.id=?',[target])[0];
    if(!row?.task_id||row.task_id!==taskId)throw Error('Tugas berubah atau belum ditautkan. Perbarui data gangguan.');
    if(row.verified_at)return {...row,replayed:true};
    if(!row.can_verify)throw Error('Verifikasi memerlukan monitoring pulih, tugas selesai, dan foto bukti teknisi.');
    db.prepare('UPDATE network_incident_tasks SET verified_at=CURRENT_TIMESTAMP,verified_by=?,recovery_note=? WHERE incident_id=?').run(actor,note,target);
    incidentRevision(target,'VERIFY',{taskId,note},actor);
    return {...incidentRows('WHERE m.id=?',[target])[0],replayed:false};
  }).immediate();
}

function taskNetworkContext(taskId,technicianId) {
  return db.prepare(`SELECT l.incident_id,l.asset_id,a.name AS asset_name,m.zone_label,l.verified_at
    FROM network_incident_tasks l JOIN technician_tasks t ON t.id=l.task_id
    JOIN mass_outage_incidents m ON m.id=l.incident_id LEFT JOIN network_assets a ON a.id=l.asset_id
    WHERE l.task_id=? AND t.technician_id=?`).get(id(taskId),id(technicianId))||null;
}


module.exports = { incidents, assignIncident, verifyIncident, taskNetworkContext, audit, trace, history, hasPoint, revision, guardedUpdate, mutate, editorRequest };
