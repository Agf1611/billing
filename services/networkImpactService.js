const db = require('../config/database');
// ponytail: cakupan mengikuti pemetaan tersimpan; tambahkan status gangguan setelah sumber monitoring terverifikasi.

function getNetworkImpact(options = {}) {
  const positiveId = (value, label) => {
    if (value == null || value === '') return 0;
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${label} tidak valid.`);
    return Number(value);
  };
  const odpId = positiveId(options.odp_id, 'ODP');
  const oltId = positiveId(options.olt_id, 'OLT');
  const pon = String(options.pon || '').trim();
  if (pon.length > 100 || (odpId && (oltId || pon)) || Boolean(oltId) !== Boolean(pon)) throw new Error('Pilih satu ODP atau satu jalur OLT/PON.');
  const page = positiveId(options.page, 'Halaman') || 1;
  const odps = db.prepare(`SELECT d.id,d.name,d.olt_id,d.pon_port,o.name AS olt_name
    FROM odps d LEFT JOIN olts o ON o.id=d.olt_id ORDER BY d.name,d.id`).all();
  const odpById = new Map(odps.map(d => [d.id, d]));
  const linksByCustomer = new Map();
  for (const link of db.prepare(`SELECT p.customer_id,a.legacy_odp_id AS odp_id
    FROM network_ports p JOIN network_assets a ON a.id=p.asset_id
    WHERE p.customer_id IS NOT NULL AND a.legacy_odp_id IS NOT NULL
      AND p.status='used' AND a.status='active'`).all()) {
    if (!linksByCustomer.has(link.customer_id)) linksByCustomer.set(link.customer_id, new Set());
    linksByCustomer.get(link.customer_id).add(link.odp_id);
  }
  const rows = db.prepare(`SELECT id,customer_code,name,pppoe_username,status,connection_type,odp_id,olt_id,pon_port
    FROM customers ORDER BY name,id`).all().map(customer => {
    const ids = new Set(linksByCustomer.get(customer.id) || []);
    if (customer.odp_id) ids.add(customer.odp_id);
    let odp = ids.size === 1 ? odpById.get([...ids][0]) : null;
    let issue = ids.size > 1 ? 'Pemetaan ODP berbeda antara pelanggan dan port jaringan.'
      : ids.size && !odp ? 'ODP yang dirujuk tidak ditemukan.' : !odp ? 'Belum terhubung ke ODP.' : '';
    if (odp && customer.olt_id && odp.olt_id && customer.olt_id !== odp.olt_id) {
      issue = 'OLT pelanggan berbeda dengan OLT pada ODP.';
      odp = null;
    }
    const ponPort = String(odp?.pon_port || '').trim();
    const complete = Boolean(odp?.olt_id && odp.olt_name && ponPort);
    if (odp && !complete) issue = 'OLT atau PON trunk pada ODP belum lengkap.';
    return { ...customer, mapped_odp_id: odp?.id || null, odp_name: odp?.name || '',
      mapped_olt_id: complete ? odp.olt_id : null, olt_name: odp?.olt_name || '',
      trunk_pon: complete ? ponPort : '', source: customer.odp_id ? 'Data pelanggan' : odp ? 'Port jaringan' : '', issue };
  });
  const odpGroups = odps.map(odp => ({ ...odp, total: 0, active: 0 }));
  const groupsById = new Map(odpGroups.map(d => [d.id, d]));
  const ponGroups = new Map();
  for (const customer of rows) {
    const group = groupsById.get(customer.mapped_odp_id);
    if (group) { group.total++; if (customer.status === 'active') group.active++; }
    if (!customer.trunk_pon) continue;
    const key = JSON.stringify([customer.mapped_olt_id, customer.trunk_pon.toLowerCase()]);
    if (!ponGroups.has(key)) ponGroups.set(key, { olt_id: customer.mapped_olt_id, olt_name: customer.olt_name,
      pon: customer.trunk_pon, total: 0, active: 0, odpIds: new Set() });
    const trunk = ponGroups.get(key);
    trunk.total++; trunk.odpIds.add(customer.mapped_odp_id);
    if (customer.status === 'active') trunk.active++;
  }
  const pons = [...ponGroups.values()].map(({ odpIds, ...group }) => ({ ...group, odp_count: odpIds.size }))
    .sort((a, b) => a.olt_name.localeCompare(b.olt_name) || a.pon.localeCompare(b.pon, 'id', { numeric: true }));
  let selected = [], title = '', selection = '';
  if (odpId) {
    if (!odpById.has(odpId)) throw new Error('ODP tidak ditemukan.');
    selected = rows.filter(c => c.mapped_odp_id === odpId); title = odpById.get(odpId).name; selection = 'odp';
  } else if (oltId) {
    const group = pons.find(p => p.olt_id === oltId && p.pon.toLowerCase() === pon.toLowerCase());
    if (!group) throw new Error('Jalur OLT/PON tidak ditemukan atau belum memiliki pelanggan terpetakan.');
    selected = rows.filter(c => c.mapped_olt_id === oltId && c.trunk_pon.toLowerCase() === pon.toLowerCase());
    title = `${group.olt_name} / ${group.pon}`; selection = 'pon';
  } else if (options.issues === '1') {
    selected = rows.filter(c => c.issue); title = 'Data pemetaan yang perlu diperiksa'; selection = 'issues';
  }
  const pages = Math.max(1, Math.ceil(selected.length / 50));
  const currentPage = Math.min(page, pages);
  return { summary: { total: rows.length, mapped: rows.filter(c => c.mapped_odp_id).length,
    complete: rows.filter(c => c.trunk_pon).length, issues: rows.filter(c => c.issue).length },
    odps: odpGroups, pons, selected: { title, type: selection, total: selected.length, page: currentPage, pages,
      rows: selected.slice((currentPage - 1) * 50, currentPage * 50) } };
}

module.exports = { getNetworkImpact };
