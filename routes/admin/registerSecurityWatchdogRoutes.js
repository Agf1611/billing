'use strict';
const {adminOnly}=require('./registerOperationalAiRoutes');
module.exports=function register(router,{express,company,service,protection}) {
  const watch=()=>service||require('../../services/securityWatchdogService').getWatchdog();
  const guard=()=>protection||require('../../services/securityWatchdogRouterService').getRouterProtection();
  router.get('/security',adminOnly,(req,res)=>res.render('admin/security_watchdog',{title:'Keamanan',company:company()}));
  router.get('/api/security/status',adminOnly,(req,res)=>{
    try {res.json({ok:true,...watch().status()});}catch{res.status(503).json({ok:false,error:'Pemantauan keamanan belum tersedia.'});}
  });
  router.post('/api/security/incidents/:id/acknowledge',adminOnly,express.json({limit:'1kb'}),(req,res)=>{
    const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({ok:false,error:'Insiden tidak valid.'});
    try {res.json({ok:true,...watch().acknowledge(id,req.session.adminUser||'admin')});}catch{res.status(503).json({ok:false,error:'Catatan belum tersimpan.'});}
  });
  const act=fn=>async(req,res)=>{try{res.json({ok:true,...await fn(req)});}catch{res.status(409).json({ok:false,error:'Aksi belum terverifikasi. Muat ulang dan periksa router. Jika perlu, biarkan blokir sementara kedaluwarsa.'});}};
  router.post('/api/security/blocks/:id/release',adminOnly,express.json({limit:'1kb'}),act(req=>guard().release(req.params.id,req.session.adminUser||'admin')));
  router.post('/api/security/routers/:id/pause',adminOnly,express.json({limit:'1kb'}),act(req=>guard().pause(req.params.id,req.session.adminUser||'admin')));
  router.post('/api/security/routers/:id/resume',adminOnly,express.json({limit:'1kb'}),act(req=>guard().resume(req.params.id)));
};
