'use strict';
module.exports=function register(router,{express,db,guard,actor,company,workflow}){
 const service=workflow||require('../services/operationalAiWhatsapp').createWhatsappWorkflow({db,company});
 const base='/api/operational-ai/whatsapp';
 const handle=fn=>async(req,res)=>{res.set('Cache-Control','no-store');try{res.json({ok:true,...await fn(actor(req),req)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Pesan belum dapat diproses. Periksa status pratinjau sebelum mencoba lagi.'});}};
 router.get(base+'/recipients',guard,handle((who,req)=>service.recipients(who,req.query)));
 router.post(base+'/recipients',guard,express.json({limit:'8kb'}),handle((who,req)=>service.recipients(who,req.body)));
 router.post(base+'/preview',guard,express.json({limit:'12kb'}),handle((who,req)=>({draft:service.preview(who,req.body)})));
 router.get(base+'/:id',guard,handle((who,req)=>({draft:service.read(who,req.params.id)})));
 router.post(base+'/:id/confirm',guard,handle((who,req)=>({draft:service.confirm(who,req.params.id)})));
 router.post(base+'/:id/cancel',guard,handle((who,req)=>({draft:service.cancel(who,req.params.id)})));
};
