const db = require('../config/database');

const ASSET_TYPES = new Set(['server', 'olt', 'odc', 'splitter', 'odp', 'closure', 'pole']);
const NETWORK_STATUSES = new Set(['planned', 'building', 'active', 'inactive']);
const CABLE_TYPES = new Set(['feeder', 'backbone', 'distribution', 'drop']);
const PORT_TYPES = new Set(['server_uplink', 'olt_pon', 'odc_output', 'splitter_input', 'splitter_output', 'odp_output']);
const PORT_STATUSES = new Set(['available', 'used', 'reserved', 'damaged', 'unmapped']);
const SPLITTER_LOSS = Object.freeze({ 2: 3.7, 4: 7.2, 8: 10.5, 16: 13.7, 32: 17, 64: 20.5 });
const CORE_COLORS = ['Biru', 'Oranye', 'Hijau', 'Cokelat', 'Abu-abu', 'Putih', 'Merah', 'Hitam', 'Kuning', 'Ungu', 'Merah muda', 'Toska'];

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function integer(value, fallback = 0) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function cleanText(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function parseJson(value, fallback) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed == null ? fallback : parsed;
  } catch (_) {
    return fallback;
  }
}

function normalizeCoordinate(value, axis) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  const min = axis === 'lat' ? -90 : -180;
  const max = axis === 'lat' ? 90 : 180;
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Koordinat ${axis === 'lat' ? 'latitude' : 'longitude'} tidak valid.`);
  }
  return Number(parsed.toFixed(7));
}

function normalizePath(path) {
  const rows = parseJson(path, []);
  if (!Array.isArray(rows)) throw new Error('Jalur kabel tidak valid.');
  return rows.slice(0, 1000).map((point) => {
    const lat = Array.isArray(point) ? point[0] : point?.lat;
    const lng = Array.isArray(point) ? point[1] : point?.lng;
    return [normalizeCoordinate(lat, 'lat'), normalizeCoordinate(lng, 'lng')];
  });
}

function haversineMeters(a, b) {
  const rad = (value) => value * Math.PI / 180;
  const earth = 6371000;
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const x = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return earth * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function pathLength(path) {
  return Math.round(path.slice(1).reduce((total, point, index) => total + haversineMeters(path[index], point), 0) * 10) / 10;
}

function createRevision(entityType, entityId, action, snapshot, actor = 'Admin') {
  db.prepare(`
    INSERT INTO network_revisions(entity_type, entity_id, action, snapshot_json, actor)
    VALUES (?, ?, ?, ?, ?)
  `).run(entityType, entityId || null, action, JSON.stringify(snapshot || {}), cleanText(actor, 120));
}

function ensurePorts(assetId, portType, capacity, defaultStatus = 'available') {
  const count = Math.max(0, Math.min(integer(capacity, 0), 512));
  const existing = db.prepare(`
    SELECT id, CAST(port_number AS INTEGER) AS port_no, status
    FROM network_ports WHERE asset_id=? AND port_type=? ORDER BY port_no
  `).all(assetId, portType);
  const maxUsed = existing.reduce((max, row) => row.status !== 'available' && row.status !== 'unmapped' ? Math.max(max, row.port_no) : max, 0);
  if (count < maxUsed) throw new Error(`Kapasitas tidak dapat diperkecil karena port ${maxUsed} masih digunakan.`);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO network_ports(asset_id, port_type, port_number, status)
    VALUES (?, ?, ?, ?)
  `);
  for (let index = 1; index <= count; index += 1) insert.run(assetId, portType, String(index).padStart(2, '0'), defaultStatus);
  db.prepare(`
    DELETE FROM network_ports
    WHERE asset_id=? AND port_type=? AND CAST(port_number AS INTEGER)>?
      AND status IN ('available','unmapped')
  `).run(assetId, portType, count);
}

function portTypeForAsset(assetType) {
  return {
    server: 'server_uplink',
    olt: 'olt_pon',
    odc: 'odc_output',
    odp: 'odp_output'
  }[assetType] || null;
}

function listAssets(filters = {}) {
  const clauses = ['1=1'];
  const params = [];
  if (ASSET_TYPES.has(filters.type)) {
    clauses.push('a.asset_type=?');
    params.push(filters.type);
  }
  if (NETWORK_STATUSES.has(filters.status)) {
    clauses.push('a.status=?');
    params.push(filters.status);
  }
  if (cleanText(filters.area, 120)) {
    clauses.push('LOWER(a.area)=LOWER(?)');
    params.push(cleanText(filters.area, 120));
  }
  if (filters.planId) {
    clauses.push('a.plan_id=?');
    params.push(integer(filters.planId));
  }
  if ([filters.minLat, filters.minLng, filters.maxLat, filters.maxLng].every((value) => Number.isFinite(Number(value)))) {
    clauses.push('a.lat BETWEEN ? AND ? AND a.lng BETWEEN ? AND ?');
    params.push(number(filters.minLat), number(filters.maxLat), number(filters.minLng), number(filters.maxLng));
  }
  return db.prepare(`
    SELECT a.*, (SELECT COALESCE(MAX(r.id),0) FROM network_revisions r WHERE r.entity_type='asset' AND r.entity_id=a.id) AS revision, parent.name AS parent_name, parent.asset_type AS parent_type,
           o.name AS legacy_olt_name,
           COUNT(DISTINCT CASE WHEN a.asset_type<>'splitter' OR p.port_type='splitter_output' THEN p.id END) AS port_total,
           COUNT(DISTINCT CASE WHEN p.status='used' AND (a.asset_type<>'splitter' OR p.port_type='splitter_output') THEN p.id END) AS port_used,
           COUNT(DISTINCT CASE WHEN p.status='reserved' AND (a.asset_type<>'splitter' OR p.port_type='splitter_output') THEN p.id END) AS port_reserved,
           COUNT(DISTINCT CASE WHEN p.status='damaged' AND (a.asset_type<>'splitter' OR p.port_type='splitter_output') THEN p.id END) AS port_damaged,
           COUNT(DISTINCT CASE WHEN p.status='unmapped' AND (a.asset_type<>'splitter' OR p.port_type='splitter_output') THEN p.id END) AS port_unmapped,
           s.ratio AS splitter_ratio, s.insertion_loss_db
    FROM network_assets a
    LEFT JOIN network_assets parent ON parent.id=a.parent_asset_id
    LEFT JOIN olts o ON o.id=a.legacy_olt_id
    LEFT JOIN network_ports p ON p.asset_id=a.id
    LEFT JOIN network_splitters s ON s.asset_id=a.id
    WHERE ${clauses.join(' AND ')}
    GROUP BY a.id
    ORDER BY CASE a.asset_type
      WHEN 'server' THEN 1 WHEN 'olt' THEN 2 WHEN 'odc' THEN 3 WHEN 'splitter' THEN 4
      WHEN 'odp' THEN 5 WHEN 'closure' THEN 6 ELSE 7 END, a.name COLLATE NOCASE
  `).all(...params).map((row) => ({ ...row, metadata: parseJson(row.metadata_json, {}) }));
}

function getAsset(id) {
  return listAssets({}).find((item) => Number(item.id) === Number(id)) || null;
}

function normalizeAsset(data = {}) {
  const assetType = cleanText(data.asset_type || data.assetType, 24).toLowerCase();
  if (!ASSET_TYPES.has(assetType)) throw new Error('Jenis perangkat jaringan tidak valid.');
  const name = cleanText(data.name, 120);
  if (!name) throw new Error('Nama perangkat wajib diisi.');
  const status = cleanText(data.status || 'active', 20).toLowerCase();
  if (!NETWORK_STATUSES.has(status)) throw new Error('Status perangkat tidak valid.');
  const lat = normalizeCoordinate(data.lat, 'lat');
  const lng = normalizeCoordinate(data.lng, 'lng');
  if ((lat == null) !== (lng == null)) throw new Error('Latitude dan longitude harus diisi bersama.');
  const capacity = Math.max(0, Math.min(integer(data.capacity, 0), 512));
  const parentAssetId = integer(data.parent_asset_id ?? data.parentAssetId, 0) || null;
  const planId = integer(data.plan_id ?? data.planId, 0) || null;
  const legacyOltId = integer(data.legacy_olt_id ?? data.legacyOltId, 0) || null;
  const inventoryItemId = integer(data.inventory_item_id ?? data.inventoryItemId, 0) || null;
  const metadata = parseJson(data.metadata_json || data.metadata, {});
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Metadata jaringan tidak valid.');
  if (Object.hasOwn(data, 'olt_pon_port')) metadata.oltPonPort = cleanText(data.olt_pon_port, 80);
  if (legacyOltId && !db.prepare('SELECT id FROM olts WHERE id=?').get(legacyOltId)) throw new Error('Sumber OLT tidak ditemukan.');
  return {
    assetType, name, code: cleanText(data.code, 80), status, lat, lng,
    area: cleanText(data.area, 120), address: cleanText(data.address, 500), photoUrl: cleanText(data.photo_url || data.photoUrl, 500),
    description: cleanText(data.description, 1000), capacity, parentAssetId, planId,
    legacyOltId, inventoryItemId, metadata
  };
}

function assertValidParent(assetId, parentAssetId, childType, childStatus = 'active') {
  if (!parentAssetId) return;
  const parent = db.prepare('SELECT id,parent_asset_id,asset_type,status FROM network_assets WHERE id=?').get(parentAssetId);
  if (!parent) throw new Error('Perangkat induk tidak ditemukan.');
  const allowedParents = {
    server: [],
    olt: ['server'],
    odc: ['olt'],
    splitter: ['olt', 'odc', 'closure', 'splitter'],
    odp: ['olt', 'odc', 'splitter', 'closure'],
    closure: ['server', 'olt', 'odc', 'splitter', 'closure'],
    pole: ['server', 'olt', 'odc', 'splitter', 'odp', 'closure', 'pole']
  };
  if (childType && !(allowedParents[childType] || []).includes(parent.asset_type)) {
    throw new Error(`Hubungan ${childType.toUpperCase()} ke ${parent.asset_type.toUpperCase()} tidak valid.`);
  }
  if (childStatus !== 'inactive' && parent.status === 'inactive') {
    throw new Error('Perangkat aktif atau rencana tidak dapat memakai induk nonaktif.');
  }
  let cursor = parent;
  const visited = new Set();
  while (cursor) {
    if (Number(cursor.id) === Number(assetId)) throw new Error('Hubungan induk ditolak karena membentuk loop topologi.');
    if (visited.has(Number(cursor.id))) throw new Error('Topologi induk yang dipilih sudah memiliki loop.');
    visited.add(Number(cursor.id));
    cursor = cursor.parent_asset_id ? db.prepare('SELECT id,parent_asset_id FROM network_assets WHERE id=?').get(cursor.parent_asset_id) : null;
  }
}

function createAsset(data, actor = 'Admin') {
  const payload = normalizeAsset(data);
  assertValidParent(null, payload.parentAssetId, payload.assetType, payload.status);
  return db.transaction(() => {
    let legacyOdpId = null;
    if (payload.assetType === 'odp') {
      const legacy = db.prepare(`
        INSERT INTO odps(name, olt_id, pon_port, port_capacity, lat, lng, description)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        payload.name, payload.legacyOltId, cleanText(payload.metadata.oltPonPort, 80),
        payload.capacity, payload.lat == null ? '' : String(payload.lat),
        payload.lng == null ? '' : String(payload.lng), payload.description
      );
      legacyOdpId = Number(legacy.lastInsertRowid);
    }
    const result = db.prepare(`
      INSERT INTO network_assets(
        asset_type,name,code,status,lat,lng,area,address,photo_url,description,capacity,
        parent_asset_id,plan_id,legacy_odp_id,legacy_olt_id,inventory_item_id,metadata_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      payload.assetType, payload.name, payload.code, payload.status, payload.lat, payload.lng,
      payload.area, payload.address, payload.photoUrl, payload.description, payload.capacity,
      payload.parentAssetId, payload.planId, legacyOdpId, payload.legacyOltId,
      payload.inventoryItemId, JSON.stringify(payload.metadata)
    );
    const id = Number(result.lastInsertRowid);
    const portType = portTypeForAsset(payload.assetType);
    if (portType && payload.capacity) ensurePorts(id, portType, payload.capacity);
    if (payload.assetType === 'splitter') {
      const ratio = integer(data.ratio, 8);
      if (!SPLITTER_LOSS[ratio]) throw new Error('Rasio splitter harus 1:2, 1:4, 1:8, 1:16, 1:32, atau 1:64.');
      const loss = number(data.insertion_loss_db || data.insertionLossDb, SPLITTER_LOSS[ratio]);
      db.prepare('INSERT INTO network_splitters(asset_id,ratio,insertion_loss_db) VALUES (?,?,?)').run(id, ratio, loss);
      ensurePorts(id, 'splitter_input', 1);
      ensurePorts(id, 'splitter_output', ratio);
      db.prepare('UPDATE network_assets SET capacity=? WHERE id=?').run(ratio, id);
    }
    const created = getAsset(id);
    createRevision('asset', id, 'CREATE', created, actor);
    return created;
  })();
}

function updateAsset(id, data, actor = 'Admin') {
  const current = getAsset(id);
  if (!current) throw new Error('Perangkat jaringan tidak ditemukan.');
  const requestedType = cleanText(data.asset_type || current.asset_type, 24).toLowerCase();
  const changingType = requestedType !== current.asset_type;
  if (changingType && !(current.asset_type === 'odp' && requestedType === 'closure')) {
    throw new Error('Perubahan jenis perangkat ini belum didukung. Saat ini hanya ODP ke Joint Closure yang dapat dikonversi.');
  }
  const payload = normalizeAsset({ ...current, ...data, asset_type: requestedType });
  if (changingType) {
    payload.capacity = 0;
    payload.legacyOltId = null;
  }
  if (payload.parentAssetId === Number(id)) throw new Error('Perangkat tidak dapat menjadi induk dirinya sendiri.');
  assertValidParent(id, payload.parentAssetId, payload.assetType, payload.status);
  return db.transaction(() => {
    let detachedLinks = [];
    if (changingType) {
      const occupied = db.prepare(`
        SELECT COUNT(*) AS count FROM network_ports p
        WHERE p.asset_id=? AND (
          p.status NOT IN ('available','unmapped') OR p.customer_id IS NOT NULL
          OR p.connected_asset_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM network_cable_cores cc WHERE cc.from_port_id=p.id OR cc.to_port_id=p.id)
        )
      `).get(id);
      if (occupied.count) throw new Error('Jenis perangkat tidak dapat diubah karena port ODP masih digunakan atau tersambung.');
      if (current.legacy_odp_id) {
        const customers = db.prepare('SELECT COUNT(*) AS count FROM customers WHERE odp_id=?').get(current.legacy_odp_id);
        if (customers.count) throw new Error('Jenis perangkat tidak dapat diubah karena masih ada pelanggan yang memakai ODP ini.');
        detachedLinks = db.prepare('SELECT id FROM network_map_links WHERE from_odp_id=? OR to_odp_id=?')
          .all(current.legacy_odp_id, current.legacy_odp_id);
        const cableForLink = db.prepare('SELECT id FROM network_cables WHERE legacy_link_id=?');
        if (detachedLinks.some((link) => !cableForLink.get(link.id))) {
          throw new Error('Jalur kabel lama belum tersalin ke peta baru. Lengkapi jalurnya sebelum mengubah jenis perangkat.');
        }
        db.prepare('DELETE FROM odps WHERE id=?').run(current.legacy_odp_id);
      }
      db.prepare('DELETE FROM network_ports WHERE asset_id=?').run(id);
    }
    db.prepare(`
      UPDATE network_assets SET asset_type=?,name=?,code=?,status=?,lat=?,lng=?,area=?,address=?,photo_url=?,description=?,
        capacity=?,parent_asset_id=?,plan_id=?,legacy_odp_id=?,legacy_olt_id=?,inventory_item_id=?,metadata_json=?,updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(
      payload.assetType,payload.name,payload.code,payload.status,payload.lat,payload.lng,payload.area,payload.address,payload.photoUrl,
      payload.description,payload.capacity,payload.parentAssetId,payload.planId,changingType ? null : current.legacy_odp_id,payload.legacyOltId,
      payload.inventoryItemId,JSON.stringify(payload.metadata),id
    );
    if (current.legacy_odp_id && !changingType) {
      db.prepare(`UPDATE odps SET name=?,olt_id=?,pon_port=?,port_capacity=?,lat=?,lng=?,description=? WHERE id=?`).run(
        payload.name,payload.legacyOltId,cleanText(payload.metadata.oltPonPort,80),payload.capacity,
        payload.lat == null ? '' : String(payload.lat),payload.lng == null ? '' : String(payload.lng),
        payload.description,current.legacy_odp_id
      );
    }
    const portType = portTypeForAsset(payload.assetType);
    if (portType) ensurePorts(id, portType, payload.capacity, current.legacy_odp_id ? 'unmapped' : 'available');
    if (current.asset_type === 'splitter') {
      const ratio = integer(data.ratio || current.splitter_ratio, current.splitter_ratio || 8);
      if (!SPLITTER_LOSS[ratio]) throw new Error('Rasio splitter tidak valid.');
      const loss = number(data.insertion_loss_db || data.insertionLossDb, SPLITTER_LOSS[ratio]);
      db.prepare(`UPDATE network_splitters SET ratio=?,insertion_loss_db=?,updated_at=CURRENT_TIMESTAMP WHERE asset_id=?`).run(ratio,loss,id);
      ensurePorts(id,'splitter_output',ratio);
      db.prepare('UPDATE network_assets SET capacity=? WHERE id=?').run(ratio,id);
    }
    const updated = getAsset(id);
    createRevision('asset', id, changingType ? 'CHANGE_TYPE' : 'UPDATE', {
      before: current, after: updated,
      ...(changingType ? { legacyLinksReplacedByCables: detachedLinks.map((link) => link.id) } : {})
    }, actor);
    return updated;
  })();
}

function archiveAsset(id, actor = 'Admin') {
  const current = getAsset(id);
  if (!current) throw new Error('Perangkat jaringan tidak ditemukan.');
  const dependency = db.prepare(`
    SELECT COUNT(1) AS count FROM network_cables
    WHERE (from_asset_id=? OR to_asset_id=?) AND status<>'inactive'
  `).get(id,id);
  if (Number(dependency?.count || 0) > 0) throw new Error('Perangkat masih terhubung ke jalur aktif atau rencana. Nonaktifkan jalurnya lebih dahulu.');
  db.prepare(`UPDATE network_assets SET status='inactive',updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(id);
  if (current.legacy_odp_id) db.prepare(`UPDATE odps SET description=TRIM(COALESCE(description,'') || ' [Nonaktif di peta jaringan]') WHERE id=?`).run(current.legacy_odp_id);
  createRevision('asset', id, 'ARCHIVE', current, actor);
  return getAsset(id);
}

function listCables(filters = {}) {
  const clauses = ['1=1'];
  const params = [];
  if (CABLE_TYPES.has(filters.type)) { clauses.push('c.cable_type=?'); params.push(filters.type); }
  if (NETWORK_STATUSES.has(filters.status)) { clauses.push('c.status=?'); params.push(filters.status); }
  if (filters.planId) { clauses.push('c.plan_id=?'); params.push(integer(filters.planId)); }
  return db.prepare(`
    SELECT c.*, (SELECT COALESCE(MAX(r.id),0) FROM network_revisions r WHERE r.entity_type='cable' AND r.entity_id=c.id) AS revision, af.name AS from_name, af.asset_type AS from_type,
           at.name AS to_name, at.asset_type AS to_type,
           COUNT(core.id) AS core_total,
           COUNT(CASE WHEN core.status='used' THEN 1 END) AS core_used,
           COUNT(CASE WHEN core.status='reserved' THEN 1 END) AS core_reserved,
           COUNT(CASE WHEN core.status='damaged' THEN 1 END) AS core_damaged
    FROM network_cables c
    JOIN network_assets af ON af.id=c.from_asset_id
    JOIN network_assets at ON at.id=c.to_asset_id
    LEFT JOIN network_cable_cores core ON core.cable_id=c.id
    WHERE ${clauses.join(' AND ')}
    GROUP BY c.id ORDER BY c.name COLLATE NOCASE
  `).all(...params).map((row) => ({ ...row, path: parseJson(row.path_json, []) }));
}

function createsCycle(fromAssetId, toAssetId, ignoredCableId = 0) {
  const links = db.prepare(`
    SELECT id,from_asset_id,to_asset_id FROM network_cables
    WHERE status<>'inactive' AND id<>?
  `).all(ignoredCableId || -1);
  const graph = new Map();
  links.concat([{ from_asset_id: fromAssetId, to_asset_id: toAssetId }]).forEach((link) => {
    const key = Number(link.from_asset_id);
    if (!graph.has(key)) graph.set(key, []);
    graph.get(key).push(Number(link.to_asset_id));
  });
  const visiting = new Set();
  const visited = new Set();
  function visit(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const next of graph.get(node) || []) if (visit(next)) return true;
    visiting.delete(node);
    visited.add(node);
    return false;
  }
  return Array.from(graph.keys()).some(visit);
}

function normalizeCable(data = {}, current = {}) {
  const name = cleanText(data.name || current.name, 140);
  if (!name) throw new Error('Nama jalur kabel wajib diisi.');
  const cableType = cleanText(data.cable_type || data.cableType || current.cable_type || 'distribution', 24).toLowerCase();
  if (!CABLE_TYPES.has(cableType)) throw new Error('Jenis kabel tidak valid.');
  const status = cleanText(data.status || current.status || 'active', 20).toLowerCase();
  if (!NETWORK_STATUSES.has(status)) throw new Error('Status kabel tidak valid.');
  const fromAssetId = integer(data.from_asset_id || data.fromAssetId || current.from_asset_id, 0);
  const toAssetId = integer(data.to_asset_id || data.toAssetId || current.to_asset_id, 0);
  if (!fromAssetId || !toAssetId || fromAssetId === toAssetId) throw new Error('Titik awal dan akhir kabel tidak valid.');
  const endpoints = db.prepare('SELECT id,status,lat,lng,legacy_odp_id FROM network_assets WHERE id IN (?,?)').all(fromAssetId,toAssetId);
  if (endpoints.length !== 2) throw new Error('Perangkat awal atau akhir tidak ditemukan.');
  if (status !== 'inactive' && endpoints.some((item) => item.status === 'inactive')) throw new Error('Jalur tidak dapat menggunakan perangkat nonaktif.');
  let path = normalizePath(data.path_json || data.path || current.path_json || []);
  if (path.length < 2 && endpoints.every((item) => item.lat != null && item.lng != null)) {
    const from = endpoints.find((item) => Number(item.id) === fromAssetId);
    const to = endpoints.find((item) => Number(item.id) === toAssetId);
    path = [[from.lat,from.lng],[to.lat,to.lng]];
  }
  if (path.length < 2) throw new Error('Jalur kabel minimal memiliki titik awal dan akhir.');
  const coreCount = Math.max(1, Math.min(integer(data.core_count || data.coreCount || current.core_count, 1), 576));
  return {
    name,cableType,status,fromAssetId,toAssetId,coreCount,path,
    lengthM:pathLength(path),slackPercent:Math.max(0,Math.min(number(data.slack_percent || data.slackPercent || current.slack_percent,10),100)),
    connectorCount:Math.max(0,Math.min(integer(data.connector_count ?? data.connectorCount ?? current.connector_count,2),1000)),
    spliceCount:Math.max(0,Math.min(integer(data.splice_count ?? data.spliceCount ?? current.splice_count,0),10000)),
    color:cleanText(data.color !== undefined ? data.color : current.color,24),
    description:cleanText(data.description !== undefined ? data.description : current.description,1000),
    planId:integer(data.plan_id !== undefined ? data.plan_id : (data.planId !== undefined ? data.planId : current.plan_id),0)||null,
    inventoryItemId:integer(data.inventory_item_id !== undefined ? data.inventory_item_id : (data.inventoryItemId !== undefined ? data.inventoryItemId : current.inventory_item_id),0)||null,
    endpoints
  };
}

function syncCableCores(cableId, count) {
  const insert = db.prepare(`INSERT OR IGNORE INTO network_cable_cores(cable_id,core_number,color_name) VALUES (?,?,?)`);
  for (let index=1; index<=count; index+=1) insert.run(cableId,index,CORE_COLORS[(index-1)%CORE_COLORS.length]);
  const usedAbove = db.prepare(`SELECT COUNT(1) AS count FROM network_cable_cores WHERE cable_id=? AND core_number>? AND status<>'available'`).get(cableId,count);
  if (Number(usedAbove?.count||0)>0) throw new Error('Jumlah core tidak dapat diperkecil karena core di atas batas masih digunakan.');
  db.prepare(`DELETE FROM network_cable_cores WHERE cable_id=? AND core_number>? AND status='available'`).run(cableId,count);
}

function saveCable(data, actor = 'Admin', id = null) {
  const current = id ? db.prepare('SELECT * FROM network_cables WHERE id=?').get(id) : null;
  if (id && !current) throw new Error('Jalur kabel tidak ditemukan.');
  const payload = normalizeCable(data,current||{});
  if (payload.status !== 'inactive' && createsCycle(payload.fromAssetId,payload.toAssetId,id||0)) {
    throw new Error('Jalur ditolak karena membentuk loop topologi.');
  }
  return db.transaction(() => {
    let cableId = Number(id||0);
    if (current) {
      db.prepare(`
        UPDATE network_cables SET name=?,cable_type=?,status=?,from_asset_id=?,to_asset_id=?,core_count=?,
          path_json=?,length_m=?,slack_percent=?,connector_count=?,splice_count=?,color=?,description=?,plan_id=?,inventory_item_id=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=?
      `).run(payload.name,payload.cableType,payload.status,payload.fromAssetId,payload.toAssetId,payload.coreCount,
        JSON.stringify(payload.path),payload.lengthM,payload.slackPercent,payload.connectorCount,payload.spliceCount,payload.color,payload.description,payload.planId,payload.inventoryItemId,id);
    } else {
      const result=db.prepare(`
        INSERT INTO network_cables(name,cable_type,status,from_asset_id,to_asset_id,core_count,path_json,length_m,
          slack_percent,connector_count,splice_count,color,description,plan_id,inventory_item_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(payload.name,payload.cableType,payload.status,payload.fromAssetId,payload.toAssetId,payload.coreCount,
        JSON.stringify(payload.path),payload.lengthM,payload.slackPercent,payload.connectorCount,payload.spliceCount,payload.color,payload.description,payload.planId,payload.inventoryItemId);
      cableId=Number(result.lastInsertRowid);
    }
    syncCableCores(cableId,payload.coreCount);
    const from=payload.endpoints.find((item)=>Number(item.id)===payload.fromAssetId);
    const to=payload.endpoints.find((item)=>Number(item.id)===payload.toAssetId);
    if (from?.legacy_odp_id && to?.legacy_odp_id) {
      let legacyId=Number(current?.legacy_link_id||0);
      if (legacyId) {
        db.prepare(`UPDATE network_map_links SET from_odp_id=?,to_odp_id=?,link_kind=?,cable_size=?,path_json=?,color=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(
          from.legacy_odp_id,to.legacy_odp_id,payload.cableType,`${payload.coreCount} Core`,JSON.stringify(payload.path),payload.color,legacyId);
      } else {
        const legacy=db.prepare(`INSERT INTO network_map_links(from_odp_id,to_odp_id,link_kind,cable_size,path_json,color) VALUES (?,?,?,?,?,?)`).run(
          from.legacy_odp_id,to.legacy_odp_id,payload.cableType,`${payload.coreCount} Core`,JSON.stringify(payload.path),payload.color);
        legacyId=Number(legacy.lastInsertRowid);
        db.prepare('UPDATE network_cables SET legacy_link_id=? WHERE id=?').run(legacyId,cableId);
      }
    }
    const saved=listCables({}).find((item)=>Number(item.id)===cableId);
    createRevision('cable',cableId,current?'UPDATE':'CREATE',current?{before:current,after:saved}:saved,actor);
    return saved;
  })();
}

function archiveCable(id, actor='Admin') {
  const cable=db.prepare('SELECT * FROM network_cables WHERE id=?').get(id);
  if(!cable) throw new Error('Jalur kabel tidak ditemukan.');
  db.prepare(`UPDATE network_cables SET status='inactive',updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(id);
  createRevision('cable',id,'ARCHIVE',cable,actor);
  return listCables({}).find((item)=>Number(item.id)===Number(id));
}

function updatePort(id,data,actor='Admin') {
  const current=db.prepare('SELECT * FROM network_ports WHERE id=?').get(id);
  if(!current) throw new Error('Port tidak ditemukan.');
  const status=cleanText(data.status||current.status,20).toLowerCase();
  if(!PORT_STATUSES.has(status)) throw new Error('Status port tidak valid.');
  const field=(key,alias)=>Object.hasOwn(data,key)?data[key]:Object.hasOwn(data,alias)?data[alias]:current[key];
  const customerId=integer(field('customer_id','customerId'),0)||null;
  const connectedAssetId=integer(field('connected_asset_id','connectedAssetId'),0)||null;
  const planId=integer(field('plan_id','planId'),0)||null;
  if (status==='available' && (customerId || connectedAssetId)) throw new Error('Port masih terhubung. Lepaskan sambungan secara eksplisit sebelum menandainya tersedia.');
  if (customerId && connectedAssetId) throw new Error('Satu port hanya dapat terhubung ke pelanggan atau perangkat.');
  if (customerId && !db.prepare('SELECT id FROM customers WHERE id=?').get(customerId)) throw new Error('Pelanggan tidak ditemukan.');
  if (connectedAssetId) {
    const linked=db.prepare('SELECT id,status FROM network_assets WHERE id=?').get(connectedAssetId);
    if(!linked) throw new Error('Perangkat tujuan tidak ditemukan.');
    if(status!=='available'&&linked.status==='inactive') throw new Error('Port tidak dapat dihubungkan ke perangkat nonaktif.');
  }
  if(customerId){
    const duplicate=db.prepare('SELECT id FROM network_ports WHERE customer_id=? AND id<>?').get(customerId,id);
    if(duplicate) throw new Error('Pelanggan sudah memakai port lain.');
  }
  db.prepare(`UPDATE network_ports SET status=?,customer_id=?,connected_asset_id=?,plan_id=?,note=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(
    status,customerId,connectedAssetId,planId,cleanText(data.note ?? current.note,500),id);
  const updated=db.prepare('SELECT * FROM network_ports WHERE id=?').get(id);
  createRevision('port',id,'UPDATE',{before:current,after:updated},actor);
  return updated;
}

function updateCore(id,data,actor='Admin') {
  const current=db.prepare('SELECT * FROM network_cable_cores WHERE id=?').get(id);
  if(!current) throw new Error('Core kabel tidak ditemukan.');
  const status=cleanText(data.status||current.status,20).toLowerCase();
  if(!new Set(['available','used','reserved','damaged']).has(status)) throw new Error('Status core tidak valid.');
  const field=(key,alias)=>Object.hasOwn(data,key)?data[key]:Object.hasOwn(data,alias)?data[alias]:current[key];
  const fromPortId=integer(field('from_port_id','fromPortId'),0)||null;
  const toPortId=integer(field('to_port_id','toPortId'),0)||null;
  const planId=integer(field('plan_id','planId'),0)||null;
  if((fromPortId&&!toPortId)||(!fromPortId&&toPortId)) throw new Error('Port awal dan akhir core harus dipilih bersama.');
  if(fromPortId&&toPortId){
    if(fromPortId===toPortId) throw new Error('Port awal dan akhir core harus berbeda.');
    const cable=db.prepare('SELECT from_asset_id,to_asset_id FROM network_cables WHERE id=?').get(current.cable_id);
    const ports=db.prepare(`SELECT p.id,p.asset_id,a.status AS asset_status FROM network_ports p JOIN network_assets a ON a.id=p.asset_id WHERE p.id IN (?,?)`).all(fromPortId,toPortId);
    if(!cable||ports.length!==2) throw new Error('Port sambungan core tidak ditemukan.');
    const fromPort=ports.find((item)=>Number(item.id)===fromPortId);
    const toPort=ports.find((item)=>Number(item.id)===toPortId);
    if(Number(fromPort.asset_id)!==Number(cable.from_asset_id)||Number(toPort.asset_id)!==Number(cable.to_asset_id)) throw new Error('Port core harus sesuai titik awal dan akhir kabel.');
    if(status!=='available'&&ports.some((item)=>item.asset_status==='inactive')) throw new Error('Core tidak dapat memakai perangkat nonaktif.');
    if(status==='used'||status==='reserved'){
      const duplicate=db.prepare(`SELECT id FROM network_cable_cores WHERE id<>? AND status IN ('used','reserved') AND (from_port_id IN (?,?) OR to_port_id IN (?,?))`).get(id,fromPortId,toPortId,fromPortId,toPortId);
      if(duplicate) throw new Error('Salah satu port sudah dipakai core lain.');
    }
  }
  db.prepare(`UPDATE network_cable_cores SET status=?,from_port_id=?,to_port_id=?,plan_id=?,note=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(
    status,fromPortId,toPortId,planId,cleanText(data.note ?? current.note,500),id);
  const updated=db.prepare('SELECT * FROM network_cable_cores WHERE id=?').get(id);
  createRevision('cable_core',id,'UPDATE',{before:current,after:updated},actor);
  return updated;
}

function getAssetDetail(id) {
  const asset=getAsset(id);
  if(!asset) throw new Error('Perangkat jaringan tidak ditemukan.');
  const ports=db.prepare(`
    SELECT p.*,c.name AS customer_name,linked.name AS connected_asset_name
    FROM network_ports p
    LEFT JOIN customers c ON c.id=p.customer_id
    LEFT JOIN network_assets linked ON linked.id=p.connected_asset_id
    WHERE p.asset_id=? ORDER BY p.port_type,CAST(p.port_number AS INTEGER),p.port_number
  `).all(id);
  const cables=db.prepare(`
    SELECT c.id,c.name,c.cable_type,c.status,c.length_m,c.core_count,
      af.name AS from_name,at.name AS to_name
    FROM network_cables c
    JOIN network_assets af ON af.id=c.from_asset_id
    JOIN network_assets at ON at.id=c.to_asset_id
    WHERE c.from_asset_id=? OR c.to_asset_id=? ORDER BY c.name
  `).all(id,id);
  return {...asset,ports,cables};
}

function getCableDetail(id) {
  const cable=listCables({}).find((item)=>Number(item.id)===Number(id));
  if(!cable) throw new Error('Jalur kabel tidak ditemukan.');
  const cores=db.prepare(`
    SELECT core.*,fp.port_number AS from_port_number,fa.name AS from_asset_name,
      tp.port_number AS to_port_number,ta.name AS to_asset_name
    FROM network_cable_cores core
    LEFT JOIN network_ports fp ON fp.id=core.from_port_id
    LEFT JOIN network_assets fa ON fa.id=fp.asset_id
    LEFT JOIN network_ports tp ON tp.id=core.to_port_id
    LEFT JOIN network_assets ta ON ta.id=tp.asset_id
    WHERE core.cable_id=? ORDER BY core.core_number
  `).all(id);
  const fromPorts=db.prepare(`SELECT id,port_type,port_number,status FROM network_ports WHERE asset_id=? ORDER BY port_type,CAST(port_number AS INTEGER),port_number`).all(cable.from_asset_id);
  const toPorts=db.prepare(`SELECT id,port_type,port_number,status FROM network_ports WHERE asset_id=? ORDER BY port_type,CAST(port_number AS INTEGER),port_number`).all(cable.to_asset_id);
  return {...cable,cores,fromPorts,toPorts};
}

function listPlans() {
  return db.prepare(`
    SELECT p.*,
      (SELECT COUNT(1) FROM network_assets a WHERE a.plan_id=p.id) AS asset_count,
      (SELECT COUNT(1) FROM network_cables c WHERE c.plan_id=p.id) AS cable_count,
      (SELECT COUNT(1) FROM network_material_reservations r WHERE r.plan_id=p.id) AS material_count,
      (SELECT COALESCE(SUM(r.quantity),0) FROM network_material_reservations r WHERE r.plan_id=p.id AND r.status='reserved') AS reserved_quantity
    FROM network_plans p
    ORDER BY p.id DESC
  `).all().map((row)=>({...row,validation:parseJson(row.validation_json,{})}));
}

function createPlan(data,actor='Admin') {
  const name=cleanText(data.name,140);
  if(!name) throw new Error('Nama rencana wajib diisi.');
  const result=db.prepare(`INSERT INTO network_plans(name,description,cable_slack_percent,created_by) VALUES (?,?,?,?)`).run(
    name,cleanText(data.description,1000),Math.max(0,Math.min(number(data.cable_slack_percent||data.cableSlackPercent,10),100)),cleanText(actor,120));
  const plan=listPlans().find((item)=>Number(item.id)===Number(result.lastInsertRowid));
  createRevision('plan',plan.id,'CREATE',plan,actor);
  return plan;
}

function inventoryAvailability(itemId,excludePlanId=0) {
  const stock=number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS qty FROM inventory_stock WHERE item_id=? AND status='available' AND COALESCE(condition,'new')!='broken'`).get(itemId)?.qty,0);
  const reserved=number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS qty FROM network_material_reservations WHERE inventory_item_id=? AND status='reserved' AND plan_id<>?`).get(itemId,excludePlanId||-1)?.qty,0);
  return {stock,reserved,available:Math.max(0,stock-reserved)};
}

function reserveMaterial(planId,data,actor='Admin') {
  const plan=db.prepare('SELECT * FROM network_plans WHERE id=?').get(planId);
  if(!plan||!['draft','validated'].includes(plan.status)) throw new Error('Rencana tidak dapat menerima reservasi material.');
  const itemId=integer(data.inventory_item_id||data.inventoryItemId,0);
  const quantity=number(data.quantity,0);
  if(!itemId||quantity<=0) throw new Error('Barang dan jumlah wajib diisi.');
  const availability=inventoryAvailability(itemId,planId);
  if(quantity>availability.available) throw new Error(`Stok tersedia hanya ${availability.available}.`);
  db.prepare(`DELETE FROM network_material_reservations WHERE plan_id=? AND inventory_item_id=? AND status='reserved'`).run(planId,itemId);
  const result=db.prepare(`INSERT INTO network_material_reservations(plan_id,inventory_item_id,quantity,unit,status,note) VALUES (?,?,?,?, 'reserved',?)`).run(
    planId,itemId,quantity,cleanText(data.unit||'pcs',30),cleanText(data.note,500));
  createRevision('material_reservation',result.lastInsertRowid,'RESERVE',{planId,itemId,quantity},actor);
  return result;
}

function estimatePlanMaterials(planId) {
  const plan=db.prepare('SELECT * FROM network_plans WHERE id=?').get(planId);
  if(!plan) throw new Error('Rencana tidak ditemukan.');
  const cableRows=db.prepare(`SELECT inventory_item_id,SUM(length_m*(1+slack_percent/100.0)) AS qty FROM network_cables WHERE plan_id=? AND status<>'inactive' GROUP BY inventory_item_id`).all(planId);
  const assetRows=db.prepare(`SELECT inventory_item_id,COUNT(1) AS qty FROM network_assets WHERE plan_id=? AND status<>'inactive' GROUP BY inventory_item_id`).all(planId);
  const merged=new Map();
  cableRows.concat(assetRows).forEach((row)=>{
    if(!row.inventory_item_id) return;
    merged.set(Number(row.inventory_item_id),number(merged.get(Number(row.inventory_item_id)),0)+number(row.qty,0));
  });
  const itemStmt=db.prepare('SELECT id,name,unit FROM inventory_items WHERE id=?');
  return Array.from(merged.entries()).map(([itemId,quantity])=>{
    const item=itemStmt.get(itemId)||{};
    const availability=inventoryAvailability(itemId,planId);
    return {itemId,itemName:item.name||`Barang #${itemId}`,unit:item.unit||'pcs',quantity:Math.ceil(quantity*100)/100,...availability,sufficient:quantity<=availability.available};
  });
}

function validatePlan(planId) {
  const plan=db.prepare('SELECT * FROM network_plans WHERE id=?').get(planId);
  if(!plan) throw new Error('Rencana tidak ditemukan.');
  const errors=[];
  const warnings=[];
  const assets=listAssets({planId});
  const cables=listCables({planId});
  if(!assets.length&&!cables.length) errors.push('Rencana belum memiliki perangkat atau jalur.');
  assets.filter((item)=>item.lat==null||item.lng==null).forEach((item)=>errors.push(`${item.name} belum memiliki koordinat.`));
  cables.filter((item)=>!Array.isArray(item.path)||item.path.length<2).forEach((item)=>errors.push(`${item.name} belum memiliki jalur lengkap.`));
  assets.filter((item)=>item.asset_type==='splitter'&&number(item.port_used)>number(item.splitter_ratio)).forEach((item)=>errors.push(`${item.name} melebihi kapasitas splitter.`));
  const incomingByAsset=new Set(cables.map((item)=>Number(item.to_asset_id)));
  assets.filter((item)=>!['server','pole'].includes(item.asset_type)&&!item.parent_asset_id&&!incomingByAsset.has(Number(item.id))).forEach((item)=>errors.push(`${item.name} belum tersambung ke sumber jaringan.`));
  const materials=estimatePlanMaterials(planId);
  materials.filter((item)=>!item.sufficient).forEach((item)=>errors.push(`Stok ${item.itemName} tidak cukup (${item.available} tersedia, ${item.quantity} dibutuhkan).`));
  const reservedRows=db.prepare(`SELECT inventory_item_id,SUM(quantity) AS quantity FROM network_material_reservations WHERE plan_id=? AND status='reserved' GROUP BY inventory_item_id`).all(planId);
  const reservedByItem=new Map(reservedRows.map((row)=>[Number(row.inventory_item_id),number(row.quantity,0)]));
  materials.filter((item)=>number(reservedByItem.get(Number(item.itemId)),0)<number(item.quantity,0)).forEach((item)=>errors.push(`Material ${item.itemName} belum direservasi sesuai kebutuhan (${item.quantity} ${item.unit}).`));
  assets.filter((item)=>item.asset_type==='pole'&&!item.parent_asset_id&&!incomingByAsset.has(Number(item.id))).forEach((item)=>warnings.push(`${item.name} belum dikaitkan ke jalur atau perangkat.`));
  const result={ok:errors.length===0,errors,warnings,materials,checkedAt:new Date().toISOString()};
  db.prepare(`UPDATE network_plans SET status=?,validation_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(result.ok?'validated':'draft',JSON.stringify(result),planId);
  return result;
}

function consumeInventory(itemId,quantity,actor,planId) {
  let remaining=Math.ceil(quantity);
  const rows=db.prepare(`SELECT * FROM inventory_stock WHERE item_id=? AND status='available' AND COALESCE(condition,'new')!='broken' AND quantity>0 ORDER BY id`).all(itemId);
  for(const row of rows){
    if(remaining<=0) break;
    const take=Math.min(remaining,integer(row.quantity));
    const after=integer(row.quantity)-take;
    db.prepare(`UPDATE inventory_stock SET quantity=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(after,row.id);
    db.prepare(`INSERT INTO inventory_logs(item_id,stock_id,type,quantity,actor,note) VALUES (?,?,'out',?,?,?)`).run(itemId,row.id,take,actor,`Aktivasi rencana jaringan #${planId}`);
    remaining-=take;
  }
  if(remaining>0) throw new Error('Stok berubah dan tidak lagi mencukupi. Jalankan validasi ulang.');
}

function activatePlan(planId,actor='Admin') {
  return db.transaction(()=>{
    const validation=validatePlan(planId);
    if(!validation.ok) throw new Error(validation.errors.join(' '));
    const reservations=db.prepare(`SELECT * FROM network_material_reservations WHERE plan_id=? AND status='reserved'`).all(planId);
    for(const reservation of reservations){
      const availability=inventoryAvailability(reservation.inventory_item_id,planId);
      if(reservation.quantity>availability.available) throw new Error('Stok reservasi tidak lagi mencukupi.');
      consumeInventory(reservation.inventory_item_id,reservation.quantity,actor,planId);
    }
    db.prepare(`UPDATE network_material_reservations SET status='consumed',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status='reserved'`).run(planId);
    db.prepare(`UPDATE network_assets SET status='active',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status IN ('planned','building')`).run(planId);
    db.prepare(`UPDATE network_cables SET status='active',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status IN ('planned','building')`).run(planId);
    db.prepare(`UPDATE network_ports SET status='used',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status='reserved'`).run(planId);
    db.prepare(`UPDATE network_cable_cores SET status='used',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status='reserved'`).run(planId);
    db.prepare(`UPDATE network_plans SET status='active',activated_by=?,activated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(cleanText(actor,120),planId);
    const plan=listPlans().find((item)=>Number(item.id)===Number(planId));
    createRevision('plan',planId,'ACTIVATE',plan,actor);
    return plan;
  })();
}

function cancelPlan(planId,actor='Admin') {
  return db.transaction(()=>{
    const plan=db.prepare('SELECT * FROM network_plans WHERE id=?').get(planId);
    if(!plan||plan.status==='active') throw new Error('Rencana aktif tidak dapat dibatalkan.');
    db.prepare(`UPDATE network_material_reservations SET status='released',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status='reserved'`).run(planId);
    db.prepare(`UPDATE network_assets SET status='inactive',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status IN ('planned','building')`).run(planId);
    db.prepare(`UPDATE network_cables SET status='inactive',updated_at=CURRENT_TIMESTAMP WHERE plan_id=? AND status IN ('planned','building')`).run(planId);
    db.prepare(`UPDATE network_plans SET status='cancelled',cancelled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(planId);
    createRevision('plan',planId,'CANCEL',plan,actor);
    return listPlans().find((item)=>Number(item.id)===Number(planId));
  })();
}

function getOpticalSettings() {
  return db.prepare('SELECT * FROM network_optical_settings WHERE id=1').get() || {};
}

function saveOpticalSettings(data,actor='Admin') {
  const values={
    fiber:Math.max(0,Math.min(number(data.fiber_loss_db_km,0.35),5)),
    connector:Math.max(0,Math.min(number(data.connector_loss_db,0.5),10)),
    splice:Math.max(0,Math.min(number(data.splice_loss_db,0.1),5)),
    margin:Math.max(0,Math.min(number(data.safety_margin_db,3),20)),
    tx:Math.max(-20,Math.min(number(data.default_tx_power_dbm,3),20))
  };
  db.prepare(`UPDATE network_optical_settings SET fiber_loss_db_km=?,connector_loss_db=?,splice_loss_db=?,safety_margin_db=?,default_tx_power_dbm=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=1`).run(
    values.fiber,values.connector,values.splice,values.margin,values.tx,cleanText(actor,120));
  createRevision('optical_settings',1,'UPDATE',values,actor);
  return getOpticalSettings();
}

function calculateOpticalOverview() {
  const settings=getOpticalSettings();
  const assets=listAssets({});
  const cables=listCables({}).filter((item)=>item.status!=='inactive');
  const incoming=new Map();
  cables.forEach((cable)=>{
    if(!incoming.has(Number(cable.to_asset_id))) incoming.set(Number(cable.to_asset_id),[]);
    incoming.get(Number(cable.to_asset_id)).push(cable);
  });
  const assetById=new Map(assets.map((asset)=>[Number(asset.id),asset]));
  const memo=new Map();
  function estimate(assetId,stack=new Set()) {
    if(memo.has(assetId)) return memo.get(assetId);
    if(stack.has(assetId)) return {lossDb:null,rxDbm:null,error:'loop'};
    stack.add(assetId);
    const asset=assetById.get(assetId);
    const options=incoming.get(assetId)||[];
    let upstreamLoss=0;
    let source='Sumber';
    if(options.length){
      const cable=options[0];
      const parent=estimate(Number(cable.from_asset_id),stack);
      if(parent.lossDb==null) return parent;
      upstreamLoss=parent.lossDb+(number(cable.length_m)/1000*number(settings.fiber_loss_db_km,0.35))
        +(Math.max(0,integer(cable.connector_count,2))*number(settings.connector_loss_db,0.5))
        +(Math.max(0,integer(cable.splice_count,0))*number(settings.splice_loss_db,0.1));
      source=parent.source||assetById.get(Number(cable.from_asset_id))?.name||'Sumber';
    }
    if(asset?.asset_type==='splitter') upstreamLoss+=number(asset.insertion_loss_db,SPLITTER_LOSS[asset.splitter_ratio]||0);
    const result={lossDb:Math.round(upstreamLoss*100)/100,rxDbm:Math.round((number(settings.default_tx_power_dbm,3)-upstreamLoss-number(settings.safety_margin_db,3))*100)/100,source};
    memo.set(assetId,result);
    stack.delete(assetId);
    return result;
  }
  return assets.map((asset)=>({...asset,optical:estimate(Number(asset.id))}));
}

function listInventoryOptions() {
  return db.prepare(`
    SELECT i.id,i.name,i.unit,COALESCE(SUM(CASE WHEN s.status='available' AND COALESCE(s.condition,'new')!='broken' THEN s.quantity ELSE 0 END),0) AS stock_available
    FROM inventory_items i LEFT JOIN inventory_stock s ON s.item_id=i.id
    GROUP BY i.id ORDER BY i.name COLLATE NOCASE
  `).all().map((item)=>({...item,reserved:number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS qty FROM network_material_reservations WHERE inventory_item_id=? AND status='reserved'`).get(item.id)?.qty,0)}));
}

function getWorkspaceSnapshot(filters={}) {
  const assets=listAssets(filters);
  const cables=listCables(filters);
  const plans=listPlans();
  const inventory=listInventoryOptions();
  const opticalSettings=getOpticalSettings();
  const optical=calculateOpticalOverview();
  const statusCounts=assets.reduce((acc,item)=>{acc[item.status]=(acc[item.status]||0)+1;return acc;},{});
  const typeCounts=assets.reduce((acc,item)=>{acc[item.asset_type]=(acc[item.asset_type]||0)+1;return acc;},{});
  return {
    assets,cables,plans,inventory,opticalSettings,optical,
    olts: db.prepare('SELECT id,name FROM olts ORDER BY name,id').all(),
    stats:{
      assets:assets.length,cables:cables.length,planned:number(statusCounts.planned)+number(statusCounts.building),
      active:number(statusCounts.active),unmappedPorts:assets.reduce((sum,item)=>sum+number(item.port_unmapped),0),
      capacity:assets.reduce((sum,item)=>sum+number(item.port_total),0),usedPorts:assets.reduce((sum,item)=>sum+number(item.port_used),0),
      types:typeCounts
    }
  };
}

module.exports={
  ASSET_TYPES,NETWORK_STATUSES,CABLE_TYPES,SPLITTER_LOSS,
  listAssets,getAsset,createAsset,updateAsset,archiveAsset,
  listCables,saveCable,archiveCable,updatePort,updateCore,getAssetDetail,getCableDetail,
  listPlans,createPlan,reserveMaterial,estimatePlanMaterials,validatePlan,activatePlan,cancelPlan,
  getOpticalSettings,saveOpticalSettings,calculateOpticalOverview,
  listInventoryOptions,getWorkspaceSnapshot,pathLength
};
