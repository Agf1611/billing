const express=require('express'),router=express.Router();
const announcements=require('../services/customerAnnouncementService');
const db=require('../config/database');
const {getSetting}=require('../config/settingsManager');
router.use((req,res,next)=>{
  if(!req.session?.isAdmin)return res.redirect('/admin/login');
  res.set('Cache-Control','private, no-store');next();
});
router.use(express.urlencoded({extended:false,limit:'16kb'}));
function render(req,res,extra={}){
  const notice=req.session.announcementNotice||null;delete req.session.announcementNotice;
  return res.render('admin/announcements',{title:'Pengumuman Pelanggan',company:getSetting('company_header','SICKAS'),activePage:'announcements',
    items:announcements.list(),priorities:announcements.PRIORITIES,areas:db.prepare('SELECT id,name FROM service_areas ORDER BY name').all(),
    notice,preview:null,...extra});
}
function audit(req,action,id){require('../services/auditTrailService').logAuditTrail({action,entity_type:'announcement',entity_id:String(id),actor_type:'admin',actor_name:req.session.adminUser||'Admin',ip_address:req.ip});}
router.get('/',(req,res)=>render(req,res));
router.post('/',(req,res)=>{
  try{const id=announcements.save(req.body,req.session.adminUser);audit(req,'ANNOUNCEMENT_DRAFT',id);return res.redirect(`/admin/announcements/${id}`);}
  catch(e){return render(req,res,{notice:{type:'error',text:e.message},form:req.body});}
});
router.get('/:id',(req,res)=>{
  try{return render(req,res,{preview:announcements.preview(req.params.id)});}
  catch(e){return res.status(404).send('Pengumuman tidak ditemukan.');}
});
router.post('/:id/publish',(req,res)=>{
  try{
    const base=`${req.protocol}://${req.get('host')}`;
    const result=announcements.publish(req.params.id,String(req.body.fingerprint||''),base);
    audit(req,'ANNOUNCEMENT_PUBLISH',result.id);
    req.session.announcementNotice={type:'success',text:`Pengumuman tersedia untuk ${result.count} pelanggan. Status kanal dapat dipantau di riwayat pesan.`};
  }catch(e){req.session.announcementNotice={type:'error',text:e.message};}
  res.redirect(`/admin/announcements/${encodeURIComponent(req.params.id)}`);
});
router.post('/:id/withdraw',(req,res)=>{
  try{announcements.withdraw(req.params.id,req.session.adminUser||'Admin');audit(req,'ANNOUNCEMENT_WITHDRAW',req.params.id);req.session.announcementNotice={type:'success',text:'Pengumuman ditarik dari aplikasi. Pesan WhatsApp yang sudah terkirim tetap ada di HP penerima.'};}
  catch(e){req.session.announcementNotice={type:'error',text:e.message};}
  res.redirect('/admin/announcements');
});
module.exports=router;
