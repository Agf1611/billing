const express = require('express');
const router = express.Router();
const sales = require('../services/salesPortalService');
const commercial = require('../services/customerCommercialService');
const incentives = require('../services/salesIncentiveService');
const audit = require('../services/auditTrailService');
const collection = require('../services/salesCollectionService');
const db = require('../config/database');
const { getSetting,getSettingsWithCache } = require('../config/settingsManager');

function adminOnly(req,res,next) {
  if (!req.session?.isAdmin) return res.redirect('/admin/login');
  res.set('Cache-Control','private, no-store');
  res.locals.settings = getSettingsWithCache();
  res.locals.session = req.session;
  res.locals.adminPendingCustomerRequests = 0;
  res.locals.adminPendingTechnicianCustomerRequests = 0;
  res.locals.adminPendingCollectorApprovals = 0;
  res.locals.adminPendingSettlementRequests = 0;
  res.locals.adminUnreadTickets = 0;
  res.locals.adminPendingSales = sales.countAdminPending();
  next();
}

function flash(req) {
  const result=req.session.salesAdminMessage||null;
  delete req.session.salesAdminMessage;
  return result;
}

function setFlash(req,type,text) { req.session.salesAdminMessage={type,text}; }

function record(req, action, id, details = {}) {
  audit.logAuditTrail({action,entity_type:'sales',entity_id:String(id),actor_type:'admin',
    actor_name:req.session.adminUser||'Admin',details,ip_address:req.ip,user_agent:req.get('user-agent')});
}

router.get('/sales',adminOnly,(req,res) => {
  const tab=['overview','prospects','team','areas','collections','incentives'].includes(req.query.tab)?req.query.tab:'overview';
  const range=sales.normalizeAdminRange(req.query.range);
  const filters={search:String(req.query.search||''),status:String(req.query.status||''),sales_id:Number(req.query.sales_id||0),
    account:['locked','missing_login','missing_area'].includes(String(req.query.account||''))?String(req.query.account):''};
  const commandCenter=sales.adminCommandCenter(range);
  const prospectCounts=sales.adminProspectCounts();
  filters.period = /^20\d{2}-(0[1-9]|1[0-2])$/.test(range) ? range : '';
  const incentiveSummary=incentives.getSummary(filters);
  const selected=req.query.prospect?sales.getProspect(req.query.prospect):null;
  const formData=req.session.salesFormData||null; delete req.session.salesFormData;
  const message=flash(req)||req.session._msg||null; delete req.session._msg;
  res.render('admin/sales',{title:'Sales',company:getSetting('company_header','SICKAS'),activePage:'sales',tab,filters,range,
    updatedAt:new Date().toLocaleString('id-ID',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Jakarta'}),
    msg:message,stats:commandCenter.stats,commandCenter,prospectCounts,
    people:tab==='team'?sales.adminTeamPerformance(range,filters):sales.listSalesProfiles(),
    areas:commercial.listAreas({includeInactive:true}),areaMonitoring:sales.adminAreaCoverage(range),
    items:tab==='prospects'?sales.adminProspects(filters.status||'pending',filters.search):[],
    selected:selected?.submission_state==='submitted'?selected:null,
    history:selected?.submission_state==='submitted'?db.prepare('SELECT * FROM sales_prospect_events WHERE prospect_id=? ORDER BY id').all(selected.id):[],
    editing:formData||(req.query.edit?sales.listSalesProfiles().find(p=>p.id===Number(req.query.edit)):null),
    editOpen:Boolean(formData||req.query.edit||req.query.add),
    incentives:tab==='incentives'?incentives.list(filters):[],incentiveSummary,
    collectionSummary:collection.adminSummary(),
    collectionPayments:tab==='collections'?collection.adminPayments(filters.status||'pending'):[],
    collectionVisits:tab==='collections'?collection.adminVisits(80):[],
    collectionIncentives:tab==='collections'?collection.adminIncentives():[],
    collectionAssignments:tab==='collections'?collection.assignments():[],
    collectionCollectors:sales.listSalesProfiles().filter(person=>Number(person.can_collect||0)===1&&Number(person.is_active||0)===1),
    collectionCustomers:tab==='collections'?db.prepare(`SELECT c.id,c.customer_code,c.name,c.address,a.name AS area_name
      FROM customers c LEFT JOIN service_areas a ON a.id=c.area_id
      WHERE EXISTS(SELECT 1 FROM invoices i WHERE i.customer_id=c.id AND lower(i.status)='unpaid')
      ORDER BY c.name COLLATE NOCASE LIMIT 1000`).all():[],
    salesPeople:commercial.listSales({includeInactive:true})});
});
for (const [old,tab] of [['sales-accounts','team'],['sales-prospects','prospects'],['customer-masters','areas'],['sales-incentives','incentives']]) {
  router.get('/'+old,adminOnly,(req,res)=>{const query=new URLSearchParams({tab});for(const key of ['status','search','sales_id','range','account'])if(req.query[key])query.set(key,String(req.query[key]));res.redirect('/admin/sales?'+query);});
}
router.post(['/sales/team','/settings/sales'],adminOnly,express.urlencoded({extended:true}),(req,res)=>{
  try {
    const before=req.body.id?sales.getSales(req.body.id):null;
    const result=sales.saveSalesProfile(req.body,req.body.id);
    record(req,result.created?'CREATE':'UPDATE',result.salesId,{name:req.body.name,areas:result.areas,can_collect:Number(req.body.can_collect||0)});
    if(req.body.pin&&!result.created)record(req,'RESET_PIN',result.salesId);
    if(before&&Number(before.is_active)!==Number(req.body.is_active))record(req,'STATUS_CHANGE',result.salesId,{is_active:Number(req.body.is_active)});
    setFlash(req,'success','Profil, akun, dan wilayah sales berhasil disimpan.');
  } catch(error) {
    const {pin,_csrf,...safe}=req.body;
    req.session.salesFormData={...safe,areaIds:[].concat(safe.area_ids||[]).map(Number)};
    setFlash(req,'error',error.message);
  }
  res.redirect('/admin/sales?tab=team');
});
router.post('/sales/team/:id/unlock',adminOnly,(req,res)=>{
  try{sales.unlockAccount(req.params.id);record(req,'UNLOCK',req.params.id);setFlash(req,'success','Kunci akun telah dibuka.');}
  catch(error){setFlash(req,'error',error.message);}res.redirect('/admin/sales?tab=team');
});
router.post('/sales/collections/assign',adminOnly,express.urlencoded({extended:false}),(req,res)=>{
  try{collection.assignCustomer(req.body.sales_id,req.body.customer_id,req.session.adminUser||'Admin');record(req,'COLLECTION_ASSIGN',req.body.sales_id,{customer_id:Number(req.body.customer_id)});setFlash(req,'success','Pelanggan berhasil ditugaskan.');}
  catch(error){setFlash(req,'error',error.message);}return res.redirect('/admin/sales?tab=collections');
});
router.post('/sales/collections/assignments/:id/remove',adminOnly,express.urlencoded({extended:false}),(req,res)=>{
  try{collection.removeAssignment(req.params.id);record(req,'COLLECTION_UNASSIGN',req.params.id);setFlash(req,'success','Penugasan khusus dilepas; pelanggan kembali mengikuti wilayah.');}
  catch(error){setFlash(req,'error',error.message);}return res.redirect('/admin/sales?tab=collections');
});
router.post('/sales/collections/payments/:id/approve',adminOnly,express.urlencoded({extended:false}),(req,res)=>{
  try{collection.approvePayment(req.params.id,{name:req.session.adminUser||'Admin',note:req.body.decided_note,ip:req.ip,userAgent:req.get('user-agent')});setFlash(req,'success','Pembayaran disetujui dan tagihan dilunasi.');}
  catch(error){setFlash(req,'error',error.message);}return res.redirect('/admin/sales?tab=collections&status=pending');
});
router.post('/sales/collections/payments/:id/reject',adminOnly,express.urlencoded({extended:false}),(req,res)=>{
  try{collection.rejectPayment(req.params.id,{name:req.session.adminUser||'Admin',note:req.body.decided_note,ip:req.ip,userAgent:req.get('user-agent')});setFlash(req,'success','Pengajuan pembayaran ditolak.');}
  catch(error){setFlash(req,'error',error.message);}return res.redirect('/admin/sales?tab=collections&status=pending');
});
router.post('/sales/collections/incentives/:id/pay',adminOnly,express.urlencoded({extended:false}),(req,res)=>{
  try{collection.markIncentivePaid(req.params.id,req.body,{role:'admin',name:req.session.adminUser||'Admin',ip:req.ip,userAgent:req.get('user-agent')});setFlash(req,'success','Insentif dibayar dan jurnal pengeluaran dibuat.');}
  catch(error){setFlash(req,'error',error.message);}return res.redirect('/admin/sales?tab=collections&status=approved');
});
router.post('/sales/areas',adminOnly,express.urlencoded({extended:true}),(req,res)=>{
  try{if(req.body.id&&!db.prepare('SELECT id FROM service_areas WHERE id=?').get(Number(req.body.id)))throw Error('Wilayah tidak ditemukan.');
    const id=commercial.saveArea(req.body,req.body.id);record(req,'AREA_SAVE',id);setFlash(req,'success','Wilayah berhasil disimpan.');}
  catch(error){setFlash(req,'error',error.message);}res.redirect('/admin/sales?tab=areas');
});

router.post('/sales-accounts/:id',adminOnly,express.urlencoded({extended:true}),(req,res) => {
  try {
    sales.saveAccount(req.params.id,req.body);
    record(req,req.body.pin?'RESET_PIN':'UPDATE',req.params.id);
    setFlash(req,'success','Akun sales, PIN, dan wilayah kerja berhasil disimpan.');
  } catch (error) { setFlash(req,'error',error.message||'Akun sales gagal disimpan.'); }
  return res.redirect(`/admin/sales-accounts#sales-${encodeURIComponent(req.params.id)}`);
});

router.post('/sales-prospects/:id/review',adminOnly,express.urlencoded({extended:false}),(req,res) => {
  try {
    sales.reviewProspect(req.params.id,'reviewed',req.body.note,req.session.adminUser||'Admin');
    record(req,'PROSPECT_ACCEPT',req.params.id);
    setFlash(req,'success','Prospek ditinjau. Lengkapi data pelanggan saat siap dikonversi.');
  } catch (error) { setFlash(req,'error',error.message||'Prospek gagal ditinjau.'); }
  return res.redirect('/admin/sales-prospects');
});

router.post('/sales-prospects/:id/reject',adminOnly,express.urlencoded({extended:false}),(req,res) => {
  try {
    sales.reviewProspect(req.params.id,'rejected',req.body.note,req.session.adminUser||'Admin');
    record(req,'PROSPECT_REJECT',req.params.id);
    setFlash(req,'success','Prospek ditolak dan sales telah diberi notifikasi.');
  } catch (error) { setFlash(req,'error',error.message||'Prospek gagal ditolak.'); }
  return res.redirect('/admin/sales-prospects');
});

module.exports = router;
