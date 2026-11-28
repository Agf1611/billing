const {createActionService}=require('../services/operationalAiActionService');
module.exports=function registerActionRoutes(router,{express,db,guard,actor,prefix='/api/operational-ai',actions}) {
  const service=actions||createActionService({db,tickets:require('../services/ticketService'),tasks:require('../services/techService')});
  const handle=fn=>async(req,res)=>{try{res.json({ok:true,action:await fn(actor(req),req)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Tindak lanjut belum dapat disimpan. Periksa status draf sebelum mencoba lagi.'});}};
  router.get(prefix+'/actions/technicians',guard,handle(who=>{if(who.type!=='admin')throw Object.assign(new Error('Hanya admin dapat memilih penugasan.'),{safeAiError:true,status:403});return db.prepare('SELECT id,name FROM technicians WHERE is_active=1 ORDER BY name,id LIMIT 200').all();}));
  router.get(prefix+'/actions/reboots',guard,handle((who,req)=>service.activeReboots(who,req.query.customerId)));
  router.post(prefix+'/actions/draft',guard,express.json({limit:'12kb'}),handle((who,req)=>service.draft(who,req.body)));
  router.get(prefix+'/actions/:id',guard,handle((who,req)=>service.read(who,req.params.id)));
  router.post(prefix+'/actions/:id/confirm',guard,handle((who,req)=>service.confirm(who,req.params.id)));
  router.post(prefix+'/actions/:id/cancel',guard,handle((who,req)=>service.cancel(who,req.params.id)));
  router.post(prefix+'/actions/:id/closure-preview',guard,express.json({limit:'4kb'}),handle((who,req)=>service.closureDraft(who,req.params.id,req.body)));
};
