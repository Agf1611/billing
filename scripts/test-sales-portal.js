const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ejs = require('ejs');

process.env.BILLING_DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'billing-sales-')), 'billing.db');
process.env.BILLING_BACKGROUND_WORKER = '0';
process.env.BILLING_WHATSAPP_WORKER = '0';
process.env.BILLING_DISABLE_NOTIFICATIONS = '1';
process.env.BILLING_SKIP_MIGRATION_BACKUP = '1';

const db = require('../config/database');
const commercial = require('../services/customerCommercialService');
const sales = require('../services/salesPortalService');
const customers = require('../services/customerService');
const incentives = require('../services/salesIncentiveService');
const billing = require('../services/billingService');

async function render(view, locals) {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', view), locals, { async: false });
  assert.match(html, /SICKAS/);
  return html;
}

async function main() {
  const areaA = commercial.saveArea({name:'Dusun Cicadas',code:'DCC',is_active:1});
  const areaB = commercial.saveArea({name:'Dusun Sukajadi',code:'DSJ',is_active:1});
  const salesA = commercial.saveSales({name:'Rina Sales',phone:'081234567890',is_active:1});
  const salesB = commercial.saveSales({name:'Budi Sales',phone:'081234567891',is_active:1});
  const pkg = Number(db.prepare("INSERT INTO packages(name,price,is_active,show_in_portal) VALUES('Paket QA',150000,1,1)").run().lastInsertRowid);
  sales.saveAccount(salesA,{phone:'081234567890',pin:'123456',area_ids:[areaA,areaB]});
  sales.saveAccount(salesB,{phone:'081234567891',pin:'654321',area_ids:[areaA]});
  assert.deepStrictEqual(sales.assignedAreas(salesA).map(a=>a.id).sort(),[areaA,areaB].sort());
  assert.deepStrictEqual(sales.assignedAreas(salesB).map(a=>a.id),[areaA]);
  assert.equal(sales.authenticate('081234567890','bad'),null);
  assert.equal(sales.authenticate('081234567890','123456').id,salesA);
  for (let attempt=0;attempt<5;attempt++) assert.equal(sales.authenticate('081234567891','000000'),null);
  assert.equal(sales.authenticate('081234567891','654321'),null,'PIN dikunci sementara setelah lima kegagalan');
  sales.saveAccount(salesB,{phone:'081234567891',pin:'654321',area_ids:[areaA]});
  assert.equal(sales.authenticate('081234567891','654321').id,salesB);
  assert.throws(()=>sales.createProspect(salesA,{name:'Lokasi separuh',phone:'081277711122',address:'Alamat',area_id:areaA,latitude:'-7.14'}),/Koordinat/);
  assert.throws(()=>sales.createProspect(salesB,{name:'Di luar area',phone:'081299999999',address:'Alamat',area_id:areaB}),/Area/);
  const prospectId = sales.createProspect(salesA,{name:'Pelanggan QA',phone:'081288877766',address:'Kp Cicadas',area_id:areaA,package_id:pkg,note:'Dekat masjid'});
  assert.equal(sales.listProspects(salesB).length,0);
  assert.throws(()=>sales.createProspect(salesB,{name:'Duplikat',phone:'6281288877766',address:'Alamat',area_id:areaA,package_id:pkg}),/terdaftar/);
  sales.reviewProspect(prospectId,'reviewed','Siap dipasang');
  assert.throws(()=>sales.assertConversion(prospectId,{sales_id:salesA,area_id:areaA,phone:'081288877766',package_id:pkg,customer_type:'new',connection_type:'billing_only',install_date:'2026-09-17',incentive_mode:'none'}),/komisi/);
  const payload={name:'Pelanggan QA',phone:'081288877766',address:'Kp Cicadas',area_id:areaA,package_id:pkg,
    sales_id:salesA,customer_type:'new',connection_type:'billing_only',install_date:'2026-09-17',incentive_mode:'nominal',incentive_value:20000};
  sales.assertConversion(prospectId,payload);
  const customerId = Number(db.transaction(()=>{
    const created=customers.createCustomer(payload);
    sales.linkConverted(prospectId,created.lastInsertRowid);
    return created.lastInsertRowid;
  })());
  assert.equal(sales.getProspect(prospectId).customer_id,customerId);
  assert.deepEqual(db.prepare('SELECT status FROM sales_prospect_events WHERE prospect_id=? ORDER BY id').all(prospectId).map(row=>row.status),['submitted','reviewed','converted']);
  assert.equal(customers.getCustomerById(customerId).sales_id,salesA);
  assert.throws(()=>sales.createProspect(salesA,{name:'Pelanggan QA',phone:'081288877766',address:'Alamat',area_id:areaA,package_id:pkg}),/terdaftar/);
  // Direct assignments must appear even without prospects or area grants.
  const assignedId=Number(customers.createCustomer({...payload,name:'Aziz <QA>',phone:'081255566677',address:'Ciaul',sales_id:salesB,area_id:areaB,incentive_mode:'none',incentive_value:0}).lastInsertRowid);
  db.prepare('UPDATE customers SET name=? WHERE id=?').run('Aziz <QA>',assignedId);
  assert.equal(sales.listProspects(salesB).length,0);
  assert.deepEqual(sales.listCustomers(salesB).map(c=>c.id),[assignedId]);
  assert.equal(sales.summary(salesB).customer_count,1);
  assert.equal(sales.listCustomers(salesB,{search:'ciaul'})[0].id,assignedId);
  assert.equal(sales.listCustomers(salesB,{search:'Pelanggan QA'}).length,0);
  assert.equal(sales.listCustomers(salesA).some(c=>c.id===assignedId),false);
  assert.equal(sales.listCustomers(salesB,{search:"' OR 1=1 --"}).length,0);
  assert.equal('phone' in sales.listCustomers(salesB)[0],false);
  const invoiceId = Number(db.prepare("INSERT INTO invoices(customer_id,period_month,period_year,amount) VALUES(?,9,2030,150000)").run(customerId).lastInsertRowid);
  billing.markAsPaid(invoiceId,'QA');
  const earned = incentives.syncCustomer(customerId);
  assert.equal(earned.status,'earned');
  assert.equal(sales.summary(salesA).ready_amount,20000);
  assert.equal(sales.commissions(salesB,'earned').length,0);
  const paid = incentives.markPaid(earned.id,{payment_method:'cash'});
  assert.equal(paid.item.status,'paid');
  assert.equal(incentives.markPaid(earned.id).alreadyPaid,true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sales_notifications WHERE sales_id=? AND event_key LIKE 'commission:%'").get(salesA).n,2);
  const salesWithoutAccount = commercial.saveSales({name:'Sales Tanpa Akun',phone:'081234567899',is_active:1});
  db.prepare("UPDATE sales_accounts SET locked_until=datetime('now','+15 minutes') WHERE sales_id=?").run(salesB);
  assert.equal(sales.normalizeAdminRange('invalid'),'30');
  assert.equal(sales.normalizeAdminRange('90'),'90');
  assert(sales.listSalesProfiles({account:'locked'}).some(person=>person.id===salesB));
  assert(sales.listSalesProfiles({account:'missing_login'}).some(person=>person.id===salesWithoutAccount));
  assert(sales.listSalesProfiles({account:'missing_area'}).some(person=>person.id===salesWithoutAccount));
  const commandCenter=sales.adminCommandCenter('all');
  assert.equal(commandCenter.stats.active_sales,3);
  assert(commandCenter.funnel.created>=1);
  assert(commandCenter.funnel.converted>=1);
  assert(commandCenter.team.some(person=>person.id===salesA&&person.converted_count>=1&&person.conversion_rate>=1));
  assert(commandCenter.areas.some(area=>area.id===areaA&&area.active_customer_count>=1));
  assert(commandCenter.activity.some(item=>item.status==='converted'));
  assert.equal(sales.adminProspectCounts().converted,1);
  const base={title:'Sales SICKAS',account:sales.getSales(salesA),notice:null,areas:sales.assignedAreas(salesA),unread:2,oneSignalAppId:'',
    customers:sales.listCustomers(salesB),stats:sales.summary(salesA),recent:sales.listProspects(salesA),filters:{status:'converted',area_id:0,search:''},prospects:sales.listProspects(salesA),
    draft:null,office:{lat:-7.14,lng:107},packages:db.prepare('SELECT * FROM packages').all(),status:'paid',items:sales.commissions(salesA,'paid'),notifications:sales.listNotifications(salesA)};
  await render('sales/login.ejs',{title:'Sales SICKAS',notice:null});
  for (const view of ['home','customers','prospects','new','commissions','notifications','account']) await render('sales/portal.ejs',{...base,view});
  const customerHtml=await render('sales/portal.ejs',{...base,view:'customers'});
  assert(customerHtml.includes('Aziz &lt;QA&gt;'));
  assert(!customerHtml.includes('Aziz <QA>'));
  await render('sales/portal.ejs',{...base,view:'prospect-detail',prospect:sales.getOwnedProspect(salesA,prospectId),history:sales.prospectHistory(salesA,prospectId)});
  assert.equal(sales.getOwnedProspect(salesB,prospectId),undefined);
  assert.deepEqual(sales.prospectHistory(salesB,prospectId),[]);
  const adminBase={company:'SICKAS',settings:{},session:{isAdmin:true},t:(_key,fallback)=>fallback,
    adminPendingCustomerRequests:0,adminPendingTechnicianCustomerRequests:0,adminPendingCollectorApprovals:0,
    adminPendingSettlementRequests:0,adminUnreadTickets:0,msg:null};
  await render('admin/sales_accounts.ejs',{...adminBase,title:'Akun Sales',people:[{
    ...commercial.listSales({includeInactive:true})[0],account:sales.getSales(salesA),areaIds:[areaA,areaB]
  }],areas:commercial.listAreas()});
  await render('admin/sales_prospects.ejs',{...adminBase,title:'Prospek Sales',status:'converted',items:sales.adminProspects('converted')});
  const hub={...adminBase,title:'Sales',filters:{status:'',search:'',sales_id:0,account:''},range:'30',updatedAt:'21 Sep 2026 10.00',
    stats:commandCenter.stats,commandCenter,prospectCounts:sales.adminProspectCounts(),
    people:sales.adminTeamPerformance('30'),areas:commercial.listAreas(),areaMonitoring:sales.adminAreaCoverage('30'),items:sales.adminProspects('converted'),
    selected:sales.getProspect(prospectId),editing:null,editOpen:true,incentives:incentives.list({}),
    incentiveSummary:incentives.getSummary(),salesPeople:commercial.listSales()};
  for(const tab of ['overview','prospects','team','areas','incentives'])await render('admin/sales.ejs',{...hub,tab});
  const partial=sales.createDraft(salesA);
  sales.saveDraft(salesA,partial,{name:'Draft lintas sesi',draft_step:2});
  assert.equal(sales.getOwnedDraft(salesA,partial).draft_step,2);
  assert.equal(sales.getOwnedDraft(salesB,partial),undefined);
  assert.throws(()=>sales.saveDraft(salesB,partial,{name:'Disusupi'}),/milik/);
  assert.equal(sales.discardDraft(salesB,partial),0);
  assert(!sales.adminProspects().some(p=>p.id===partial));
  assert.throws(()=>sales.submitDraft(salesA,partial));
  const hidden=Number(db.prepare("INSERT INTO packages(name,price,is_active,show_in_portal) VALUES('Rahasia',50000,1,0)").run().lastInsertRowid);
  const inactive=Number(db.prepare("INSERT INTO packages(name,price,is_active,show_in_portal) VALUES('Tidak aktif',50000,0,1)").run().lastInsertRowid);
  assert(!sales.visiblePackages().some(p=>[hidden,inactive].includes(p.id)));
  for(const package_id of [hidden,inactive])assert.throws(()=>sales.saveDraft(salesA,partial,{package_id}),/Paket/);
  sales.saveDraft(salesA,partial,{phone:'081233344455',address:'Jalan QA',area_id:areaB,package_id:pkg,email:'qa@example.com',nik:'1234567890123456',latitude:-7,longitude:107,location_source:'gps',location_accuracy_m:10,preferred_install_date:'2026-10-01'});
  assert.equal(sales.getOwnedDraft(salesA,partial).location_source,'gps');
  assert.equal(sales.getOwnedDraft(salesA,partial).location_accuracy_m,10);
  db.prepare('UPDATE packages SET show_in_portal=0 WHERE id=?').run(pkg);
  assert.throws(()=>sales.submitDraft(salesA,partial),/paket/);
  db.prepare('UPDATE packages SET show_in_portal=1 WHERE id=?').run(pkg);
  db.prepare('DELETE FROM sales_area_assignments WHERE sales_id=? AND area_id=?').run(salesA,areaB);
  assert.throws(()=>sales.submitDraft(salesA,partial),/wilayah/);
  db.prepare('INSERT INTO sales_area_assignments(sales_id,area_id) VALUES(?, ?)').run(salesA,areaB);
  sales.submitDraft(salesA,partial);
  assert(sales.adminProspects().some(p=>p.id===partial));
  assert.throws(()=>sales.saveDraft(salesA,partial,{name:'ubah'}),/Draft/);
  const duplicateDraft=sales.createDraft(salesB);
  sales.saveDraft(salesB,duplicateDraft,{name:'Duplikat',phone:'081233344455',address:'Jalan QA',area_id:areaA,package_id:pkg});
  assert.throws(()=>sales.submitDraft(salesB,duplicateDraft),/terdaftar/);
  assert.equal(sales.discardDraft(salesB,duplicateDraft),1);
  const beforeCount=db.prepare('SELECT COUNT(*) n FROM sales_people').get().n;
  assert.throws(()=>sales.saveSalesProfile({name:'Gagal',phone:'081234560001',pin:'123456',area_ids:[]}),/wilayah/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sales_people').get().n,beforeCount);
  db.exec("CREATE TRIGGER sales_qa_rollback BEFORE INSERT ON sales_area_assignments WHEN NEW.area_id="+areaB+" BEGIN SELECT RAISE(ABORT,'qa transaction failure'); END");
  assert.throws(()=>sales.saveSalesProfile({name:'Rollback',phone:'081234560002',pin:'123456',area_ids:[areaA,areaB]}),/transaction failure/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sales_people').get().n,beforeCount);
  assert(!db.prepare('SELECT 1 FROM sales_accounts WHERE phone_normalized=?').get('6281234560002'));
  db.exec('DROP TRIGGER sales_qa_rollback');
  sales.saveSalesProfile({name:'Rina edit',phone:'081234567890',pin:'',area_ids:[areaA]},salesA);
  assert(sales.authenticate('081234567890','123456'));
  assert.throws(()=>sales.saveSalesProfile({name:'Duplikat akun',phone:'081234567890',pin:'123456',area_ids:[areaA]}),/dipakai/);
  sales.saveSalesProfile({is_active:0,area_ids:[areaA]},salesA);
  assert.equal(sales.authenticate('081234567890','123456'),null);
  sales.saveSalesProfile({is_active:1,area_ids:[areaA]},salesA);
  for(let n=0;n<5;n++)sales.authenticate('081234567890','000000');
  sales.saveSalesProfile({notes:'Tidak membuka kunci',area_ids:[areaA]},salesA);
  assert.equal(sales.authenticate('081234567890','123456'),null);
  sales.unlockAccount(salesA);assert(sales.authenticate('081234567890','123456'));
  assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
  assert.deepEqual(db.pragma('foreign_key_check'),[]);
  const notifications=sales.listNotifications(salesA);
  assert.equal(sales.markRead(salesB,notifications[0].id),0);
  assert.equal(sales.markRead(salesA,notifications[0].id),1);
  console.log('OK sales portal: login, areas, prospect isolation, conversion, commission, notification, EJS');
}
main().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1)});

