const express = require('express');
const router = express.Router();
const db = require('../config/database');
const sales = require('../services/salesPortalService');
const { getSetting } = require('../config/settingsManager');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const photos = require('../services/salesPhotoService');
const collection = require('../services/salesCollectionService');
const bookkeepingSvc = require('../services/bookkeepingService');
const cashLedgerSvc = require('../services/cashLedgerService');
const settlementSvc = require('../services/technicianSettlementService');
const { persistCompressedImageUpload } = require('../services/imageUploadService');
const fs = require('fs');
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
const settlementUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });

const loginLimiter = rateLimit({windowMs:15*60*1000,limit:20,standardHeaders:true,legacyHeaders:false,
  handler:(_req,res)=>res.status(429).render('sales/login',{title:'Masuk Sales SICKAS',notice:{type:'error',text:'Terlalu banyak percobaan. Coba lagi dalam 15 menit.'}})});

const noStore = (_req,res,next) => { res.set('Cache-Control','private, no-store'); next(); };
router.use(noStore);
router.get('/media/:filename',(req,res)=>{
  const url='/sales/media/'+req.params.filename,file=photos.filePath(url);
  if(!file)return res.sendStatus(404);
  const prospect=db.prepare('SELECT sales_id,submission_state FROM sales_prospects WHERE ktp_photo_url=? OR house_photo_url=?').get(url,url);
  const owner=prospect&&Number(req.session?.salesId)===prospect.sales_id&&sales.getSales(prospect.sales_id)?.is_active;
  if(!prospect||(!owner&&!(req.session?.isAdmin&&prospect.submission_state==='submitted')))return res.sendStatus(404);
  res.sendFile(file,error=>{if(error&&!res.headersSent)res.sendStatus(404);});
});

function requireSales(req,res,next) {
  const id = Number(req.session?.salesId || 0);
  const account = id && sales.getSales(id);
  if (!account || !account.is_active || !account.phone_normalized) {
    if (req.session) delete req.session.salesId;
    return res.redirect('/sales/login');
  }
  res.locals.salesAccount = account;
  next();
}

function message(req) {
  const value = req.session?.salesMessage || null;
  if (req.session) delete req.session.salesMessage;
  return value;
}

function render(req,res,view,extra={}) {
  const id = Number(req.session.salesId);
  const notifications = sales.listNotifications(id);
  return res.render('sales/portal', {
    title:'Sales SICKAS', view,account:res.locals.salesAccount,
    notice:message(req),areas:sales.assignedAreas(id),
    unread:notifications.filter(row=>!row.read_at).length,
    oneSignalAppId:String(getSetting('onesignal_app_id','')||''),
    headerDate:new Intl.DateTimeFormat('id-ID',{weekday:'long',day:'numeric',month:'short',year:'numeric',timeZone:'Asia/Jakarta'}).format(new Date()),
    ...extra
  });
}

function respond(req,res,ok,messageText,redirectUrl,fieldErrors={}) {
  const data = {ok,state:ok?'success':'error',message:messageText,fieldErrors,redirectUrl};
  if (req.get('accept')?.includes('application/json') || req.xhr) return res.status(ok?200:422).json(data);
  req.session.salesMessage = {type:ok?'success':'error',text:messageText};
  return res.redirect(redirectUrl);
}

router.get('/login',(req,res) => {
  if (req.session?.salesId) return res.redirect('/sales');
  res.render('sales/login',{title:'Masuk Sales SICKAS',notice:message(req)});
});

router.post('/login',loginLimiter,express.urlencoded({extended:false}),(req,res) => {
  const account = sales.authenticate(req.body.phone,req.body.pin);
  if (!account) {
    require('../services/securityWatchdogService').recordLogin(req);
    return res.status(401).render('sales/login',{
    title:'Masuk Sales SICKAS',notice:{type:'error',text:'Nomor HP atau PIN salah, akun tidak aktif, atau login sementara dikunci.'}
    });
  }
  req.session.regenerate(error => {
    if (error) return res.status(500).render('sales/login',{title:'Masuk Sales SICKAS',notice:{type:'error',text:'Sesi gagal dibuat. Coba lagi.'}});
    req.session.salesId = account.id;
    res.redirect('/sales');
  });
});

router.post('/logout',requireSales,(req,res) => req.session.destroy(() => res.redirect('/sales/login')));
router.get('/',requireSales,(req,res) => render(req,res,'home',{
  stats:sales.summary(req.session.salesId),recent:sales.listProspects(req.session.salesId).slice(0,4)
}));
router.get('/customers',requireSales,(req,res) => {
  const filters={search:String(req.query.search||'').trim().slice(0,120)};
  return render(req,res,'customers',{filters,customers:sales.listCustomers(req.session.salesId,filters)});
});
router.get('/prospects',requireSales,(req,res) => {
  const filters={status:String(req.query.status||''),area_id:Number(req.query.area_id||0),search:String(req.query.search||'')};
  return render(req,res,'prospects',{filters,prospects:sales.listProspects(req.session.salesId,filters)});
});
function renderDraft(req,res,draft=null) {
  return render(req,res,'new',{draft,packages:sales.visiblePackages(),office:{lat:Number(getSetting('office_lat',-7.14)),lng:Number(getSetting('office_lng',107))}});
}
router.get('/prospects/new',requireSales,(req,res) => renderDraft(req,res));
router.get('/prospects/:id',requireSales,(req,res) => {
  const prospect=sales.getOwnedProspect(req.session.salesId,req.params.id);
  if(!prospect)return res.status(404).send('Prospek tidak ditemukan.');
  return render(req,res,'prospect-detail',{prospect,history:sales.prospectHistory(req.session.salesId,req.params.id)});
});
router.get('/drafts/:id',requireSales,(req,res) => {
  const draft=sales.getOwnedDraft(req.session.salesId,req.params.id);
  if (!draft) return res.status(404).send('Draft tidak ditemukan.');
  return renderDraft(req,res,draft);
});
router.post('/drafts',requireSales,express.json({limit:'32kb'}),(req,res) => {
  try {
    const id=sales.createDraft(req.session.salesId);
    return res.json({ok:true,id});
  } catch(error) { return res.status(422).json({ok:false,message:'Draft gagal dibuat.'}); }
});
router.post('/drafts/:id/save',requireSales,express.json({limit:'32kb'}),(req,res) => {
  try {
    const {ktp_photo_url,house_photo_url,...fields}=req.body || {};
    const draft=sales.saveDraft(req.session.salesId,req.params.id,fields);
    return res.json({ok:true,id:draft.id,updated_at:draft.updated_at});
  } catch(error) { return res.status(422).json({ok:false,message:error.message}); }
});
router.post('/drafts/:id/photo/:kind',requireSales,(req,res,next) => {
  if (!sales.getOwnedDraft(req.session.salesId,req.params.id)) return res.status(404).json({ok:false,message:'Draft tidak ditemukan.'});
  if (!['ktp','house'].includes(req.params.kind)) return res.status(400).json({ok:false,message:'Jenis foto tidak valid.'});
  photoUpload.single('photo')(req,res,error => error ? res.status(422).json({ok:false,message:'Foto maksimal 12 MB, gunakan JPG, PNG, atau WebP.'}) : next());
},async(req,res) => {
  let photo;
  try {
    if (!/^image\/(jpeg|png|webp)$/.test(req.file?.mimetype || '')) throw new Error('Gunakan foto JPG, PNG, atau WebP.');
    photo=await photos.store(req.file,req.session.salesId);
    const field=req.params.kind==='ktp'?'ktp_photo_url':'house_photo_url';
    const previous=sales.getOwnedDraft(req.session.salesId,req.params.id)?.[field];
    sales.saveDraft(req.session.salesId,req.params.id,{[field]:photo.publicUrl});
    photos.remove(previous);
    return res.json({ok:true,url:photo.publicUrl});
  } catch(error) { if(photo)photos.remove(photo.publicUrl);return res.status(422).json({ok:false,message:error.message}); }
});
router.post('/drafts/:id/submit',requireSales,(req,res) => {
  try {
    sales.submitDraft(req.session.salesId,req.params.id);
    return res.json({ok:true,redirectUrl:'/sales/prospects?status=pending'});
  } catch(error) { return res.status(422).json({ok:false,message:error.message}); }
});
router.post('/drafts/:id/discard',requireSales,(req,res) => {
  const draft=sales.getOwnedDraft(req.session.salesId,req.params.id);
  if(sales.discardDraft(req.session.salesId,req.params.id)){photos.remove(draft?.ktp_photo_url);photos.remove(draft?.house_photo_url);}
  return res.redirect('/sales/prospects?status=draft');
});
router.post('/prospects',requireSales,express.urlencoded({extended:false}),(req,res) => {
  try {
    const {ktp_photo_url,house_photo_url,...fields}=req.body || {};
    const id = sales.createProspect(req.session.salesId,fields);
    return respond(req,res,true,'Calon pelanggan dikirim untuk ditinjau admin.',`/sales/prospects?status=pending#prospect-${id}`);
  } catch (error) {
    const safeMessage = error.code?.startsWith('SQLITE_') ? 'Prospek tidak dapat disimpan. Periksa data dan coba lagi.'
      : error.message || 'Prospek gagal disimpan.';
    return respond(req,res,false,safeMessage,'/sales/prospects/new');
  }
});
router.get('/commissions',requireSales,(req,res) => {
  const status=String(req.query.status||'earned');
  return render(req,res,'commissions',{status,items:sales.commissions(req.session.salesId,status),stats:sales.summary(req.session.salesId)});
});
function requireCollection(req,res,next) {
  if (Number(res.locals.salesAccount?.can_collect || 0) === 1) return next();
  req.session.salesMessage={type:'error',text:'Peran Kang Tagih belum diaktifkan oleh admin.'};
  return res.redirect('/sales/account');
}
router.get('/collections',requireSales,requireCollection,(req,res) => {
  const filters={status:String(req.query.status||'unpaid'),scope:String(req.query.scope||'all'),search:String(req.query.search||''),view:String(req.query.view||'tasks')};
  return render(req,res,'collections',{filters,collectionStats:collection.summary(req.session.salesId),
    collectionInvoices:collection.listInvoices(req.session.salesId,filters),collectionPayments:collection.listMyPayments(req.session.salesId),
    collectionVisits:collection.listMyVisits(req.session.salesId),collectionIncentives:collection.incentives(req.session.salesId)});
});
router.post('/collections/visits',requireSales,requireCollection,express.urlencoded({extended:false}),(req,res) => {
  try { collection.recordVisit(req.session.salesId,req.body); req.session.salesMessage={type:'success',text:'Hasil kunjungan berhasil dicatat.'}; }
  catch(error){ req.session.salesMessage={type:'error',text:error.message||'Kunjungan gagal disimpan.'}; }
  return res.redirect('/sales/collections');
});
router.post('/collections/payments',requireSales,requireCollection,(req,res,next)=>{
  settlementUpload.single('proof')(req,res,error=>error?res.status(422).send('Bukti maksimal 12 MB.'):next());
},async(req,res) => {
  let proof=null;
  try {
    if(req.file)proof=await persistCompressedImageUpload(req.file,'sales-collection-proof',{maxBytes:500*1024,maxDimension:1600});
    const payment=collection.requestPayment(req.session.salesId,{...req.body,proof_url:proof?.publicUrl||''});
    req.session.salesMessage={type:'success',text:`Pembayaran ${payment.receipt_code} dicatat dan menunggu verifikasi admin.`};
  }
  catch(error){if(proof?.filePath){try{fs.unlinkSync(proof.filePath);}catch(_){}}req.session.salesMessage={type:'error',text:error.message||'Pembayaran gagal dicatat.'};}
  return res.redirect('/sales/collections?view=history');
});
router.get('/collections/settlements',requireSales,requireCollection,(req,res) => {
  try {
    bookkeepingSvc.syncPaidInvoiceIncomeEntries(); cashLedgerSvc.backfillBookkeepingHolders();
    return render(req,res,'collection-settlements',{collectionStats:collection.summary(req.session.salesId),
      cashState:settlementSvc.buildStaffCashState('sales',req.session.salesId,{sync:false}),
      settlementRequests:settlementSvc.listRequests({role:'sales',entityId:req.session.salesId,limit:100})});
  } catch(error) { req.session.salesMessage={type:'error',text:error.message||'Data setoran gagal dimuat.'}; return res.redirect('/sales/collections'); }
});
router.post('/collections/settlements',requireSales,requireCollection,(req,res,next)=>{
  settlementUpload.single('proof')(req,res,error=>error?res.status(422).send('Bukti maksimal 12 MB.'):next());
},async(req,res)=>{
  let proof=null;
  try {
    if(req.file)proof=await persistCompressedImageUpload(req.file,'sales-settlement',{maxBytes:500*1024,maxDimension:1600});
    settlementSvc.createStaffRequest('sales',req.session.salesId,{method:req.body.method,entryIds:req.body.entry_ids,
      includeOpening:req.body.include_opening,depositAll:req.body.deposit_all,notes:req.body.notes,
      proofUrl:proof?.publicUrl||'',proofOriginalName:req.file?.originalname||'',ip:req.ip,userAgent:req.headers['user-agent']||''});
    req.session.salesMessage={type:'success',text:'Pengajuan setoran dikirim dan menunggu persetujuan admin.'};
  } catch(error) {
    if(proof?.filePath){try{fs.unlinkSync(proof.filePath);}catch(_){}}
    req.session.salesMessage={type:'error',text:error.message||'Pengajuan setoran gagal.'};
  }
  return res.redirect('/sales/collections/settlements');
});
router.post('/collections/settlements/:id/cancel',requireSales,requireCollection,express.urlencoded({extended:false}),(req,res)=>{
  try { settlementSvc.cancelStaffRequest(req.params.id,'sales',req.session.salesId,{name:res.locals.salesAccount.name,ip:req.ip,userAgent:req.headers['user-agent']||''});
    req.session.salesMessage={type:'success',text:'Pengajuan setoran dibatalkan.'}; }
  catch(error){req.session.salesMessage={type:'error',text:error.message||'Pengajuan tidak dapat dibatalkan.'};}
  return res.redirect('/sales/collections/settlements');
});
router.get('/notifications',requireSales,(req,res) => render(req,res,'notifications',{
  notifications:sales.listNotifications(req.session.salesId)
}));
router.post('/notifications/:id/read',requireSales,(req,res) => {
  sales.markRead(req.session.salesId,req.params.id);
  return res.redirect('/sales/notifications');
});
router.get('/account',requireSales,(req,res) => render(req,res,'account',{}));

module.exports = router;
