const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbPath = path.join(os.tmpdir(), `sickas-network-planning-${process.pid}-${Date.now()}.db`);
process.env.BILLING_DB_PATH = dbPath;
process.env.BILLING_SKIP_MIGRATION_BACKUP = '1';

const planning = require('../services/networkPlanningService');
const db = require('../config/database');

function cleanup() {
  try { db.close(); } catch (_) {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch (_) {}
  }
}

try {
  const plan = planning.createPlan({ name: 'Perluasan pengujian', cable_slack_percent: 10 }, 'Test');
  const item = db.prepare("INSERT INTO inventory_items(name,unit,min_stock) VALUES ('Kabel FO 12C','meter',0)").run();
  db.prepare("INSERT INTO inventory_stock(item_id,quantity,status) VALUES (?,1000,'available')").run(item.lastInsertRowid);

  const server = planning.createAsset({ asset_type:'server', name:'Server Utama', area:'Cicadas', status:'planned', lat:-7.1, lng:107.1, capacity:4, plan_id:plan.id }, 'Test');
  const olt = planning.createAsset({ asset_type:'olt', name:'OLT 01', status:'planned', lat:-7.101, lng:107.101, capacity:8, parent_asset_id:server.id, plan_id:plan.id }, 'Test');
  const odc = planning.createAsset({ asset_type:'odc', name:'ODC 01', status:'planned', lat:-7.102, lng:107.102, capacity:24, parent_asset_id:olt.id, plan_id:plan.id }, 'Test');
  const splitter = planning.createAsset({ asset_type:'splitter', name:'Splitter 1:8', status:'planned', lat:-7.103, lng:107.103, parent_asset_id:odc.id, plan_id:plan.id, ratio:8 }, 'Test');
  const odp = planning.createAsset({ asset_type:'odp', name:'ODP TEST', status:'planned', lat:-7.104, lng:107.104, capacity:8, parent_asset_id:splitter.id, plan_id:plan.id }, 'Test');
  const ids = [server.id, olt.id, odc.id, splitter.id, odp.id];
  assert.equal(planning.listAssets({ area:'Cicadas' }).length, 1);
  assert.equal(planning.getAsset(splitter.id).port_total, 8);
  assert.throws(() => planning.updateAsset(server.id, { parent_asset_id:olt.id }, 'Test'), /tidak valid|loop/i);
  assert.equal(planning.updateAsset(olt.id, { parent_asset_id:'' }, 'Test').parent_asset_id, null);
  planning.updateAsset(olt.id, { parent_asset_id:server.id }, 'Test');

  const cables = ids.slice(0, -1).map((fromId, index) => {
    return planning.saveCable({
      name:`Jalur ${index + 1}`,
      cable_type:index === 0 ? 'feeder' : 'distribution',
      status:'planned',
      from_asset_id:fromId,
      to_asset_id:ids[index + 1],
      core_count:12,
      plan_id:plan.id,
      inventory_item_id:item.lastInsertRowid,
      connector_count:2,
      splice_count:index
    }, 'Test');
  });

  const firstCable = planning.getCableDetail(cables[0].id);
  const secondCable = planning.getCableDetail(cables[1].id);
  planning.updateCore(firstCable.cores[0].id, {
    status:'used',
    from_port_id:firstCable.fromPorts[0].id,
    to_port_id:firstCable.toPorts[0].id
  }, 'Test');
  assert.throws(() => planning.updateCore(secondCable.cores[0].id, {
    status:'used',
    from_port_id:secondCable.fromPorts[0].id,
    to_port_id:secondCable.toPorts[0].id
  }, 'Test'), /sudah dipakai/i);

  assert.throws(() => planning.saveCable({ name:'Loop', from_asset_id:odp.id, to_asset_id:server.id, core_count:1, status:'planned' }, 'Test'), /loop/i);
  const estimate = planning.estimatePlanMaterials(plan.id);
  assert.equal(estimate.length, 1);
  assert(estimate[0].quantity > 0 && estimate[0].sufficient);
  planning.reserveMaterial(plan.id, { inventory_item_id:item.lastInsertRowid, quantity:Math.ceil(estimate[0].quantity), unit:'meter' }, 'Test');
  const validation = planning.validatePlan(plan.id);
  assert.equal(validation.ok, true, validation.errors.join('; '));

  const optical = planning.calculateOpticalOverview().find((asset) => Number(asset.id) === Number(odp.id));
  assert(optical.optical.lossDb > 0);
  assert(optical.optical.rxDbm < 3);
  assert.equal(planning.activatePlan(plan.id, 'Test').status, 'active');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM odps WHERE id=?').get(odp.legacy_odp_id).count, 1);
  const formerOdp = planning.createAsset({ asset_type:'odp', name:'Closure salah jenis', status:'active', lat:-7.105, lng:107.105, capacity:8, parent_asset_id:splitter.id }, 'Test');
  const linkedCable = planning.saveCable({ name:'Jalur ke closure', cable_type:'distribution', status:'active', from_asset_id:odp.id, to_asset_id:formerOdp.id, core_count:4 }, 'Test');
  assert(linkedCable.legacy_link_id);
  assert.throws(() => planning.updateAsset(formerOdp.id, { asset_type:'server' }, 'Test'), /hanya ODP ke Joint Closure/i);
  const busyPort = db.prepare('SELECT id FROM network_ports WHERE asset_id=? LIMIT 1').get(formerOdp.id);
  db.prepare("UPDATE network_ports SET status='used' WHERE id=?").run(busyPort.id);
  assert.throws(() => planning.updateAsset(formerOdp.id, { asset_type:'closure' }, 'Test'), /port ODP masih digunakan/i);
  assert.equal(planning.getAsset(formerOdp.id).asset_type, 'odp');
  db.prepare("UPDATE network_ports SET status='available' WHERE id=?").run(busyPort.id);
  const converted = planning.updateAsset(formerOdp.id, { asset_type:'closure' }, 'Test');
  assert.equal(converted.asset_type, 'closure');
  assert.equal(converted.legacy_odp_id, null);
  assert.equal(converted.port_total, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM odps WHERE id=?').get(formerOdp.legacy_odp_id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM network_map_links WHERE id=?').get(linkedCable.legacy_link_id).count, 0);
  assert.equal(planning.getCableDetail(linkedCable.id).legacy_link_id, null);
  const customerOdp = planning.createAsset({ asset_type:'odp', name:'ODP pelanggan', status:'active', lat:-7.106, lng:107.106, capacity:8, parent_asset_id:splitter.id }, 'Test');
  db.prepare("INSERT INTO customers(name,phone,address,status,odp_id) VALUES('Pelanggan uji','628123400000','Alamat uji','active',?)").run(customerOdp.legacy_odp_id);
  assert.throws(() => planning.updateAsset(customerOdp.id, { asset_type:'closure' }, 'Test'), /masih ada pelanggan/i);
  assert.equal(planning.getAsset(customerOdp.id).asset_type, 'odp');
  assert.equal(db.pragma('integrity_check', { simple:true }), 'ok');
  assert.equal(db.pragma('foreign_key_check').length, 0);

  const unknownCapacity=planning.createAsset({asset_type:'odp',name:'ODP belum terukur',status:'active',capacity:0},'Test');
  assert.equal(unknownCapacity.capacity,0);assert.equal(unknownCapacity.port_total,0);
  assert.equal(require('../services/odpService').getOdpPortUsage(unknownCapacity.legacy_odp_id).capacity,0);
  planning.updateAsset(unknownCapacity.id,{name:'ODP belum terukur diperbarui'},'Test');
  assert.equal(db.prepare('SELECT port_capacity FROM odps WHERE id=?').get(unknownCapacity.legacy_odp_id).port_capacity,0);
  console.log('Network planning tests passed.');
  cleanup();
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
