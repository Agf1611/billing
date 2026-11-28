const {createConfigStore}=require('../../services/operationalAiConfig');
const {createContext}=require('../../services/operationalAiContext');
const {createTechnicianContext}=require('../../services/operationalAiTechnicianContext');
const {createService}=require('../../services/operationalAiService');
module.exports=function register(router,{express,db,diagnose,render,config=createConfigStore(),request,actions}) {
  const network=createContext({db,diagnose});
  function scope(req){return createTechnicianContext({db,techId:req.session.techId,network});}
  function guard(req,res,next){
    res.set('Cache-Control','no-store');
    if(!req.session?.isTechnician || !req.session?.techId){if(req.path.startsWith('/api/'))return res.status(401).json({ok:false,error:'Sesi teknisi berakhir. Silakan login ulang.'});return res.redirect('/tech/login');}
    try{scope(req).assertActive();next();}catch(_e){res.status(403).json({ok:false,error:'Akses teknisi tidak aktif.'});}
  }
  function status(){const c=config.publicConfig();return {enabled:Boolean(c.enabled && c.techEnabled && c.hasKey && c.testedAt),message:c.enabled && c.techEnabled && c.hasKey && c.testedAt?'Gemini tersedia untuk pekerjaan Anda.':'Gemini belum diaktifkan admin. Pencarian dan pemeriksaan biasa tetap tersedia.'};}
  require('../registerOperationalAiActionRoutes')(router,{express,db,guard,actions,actor:req=>({type:'technician',id:req.session.techId,name:String(req.session.techName||'Teknisi').slice(0,100),sessionId:req.sessionID,context:scope(req)})});
  const handle=fn=>async(req,res)=>{try{res.json({ok:true,...await fn(req,res)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Asisten belum tersedia. Silakan coba lagi.'});}};
  const history=req=>require('../../services/operationalAiConversations').createConversations({db,actor:String(req.session.techId),role:'technician',context:scope(req)});
  require('../registerOperationalAiHistoryRoutes')(router,{base:'/api/operational-ai/',guard,history});
  require('../registerOperationalAiReportRoutes')(router,{express,base:'/api/operational-ai/',guard,context:scope,role:'technician'});
  router.get('/assistant',guard,(req,res)=>render(req,res,'tech/operational_ai',{title:'Asisten Teknisi',activePage:'operational_ai',aiStatus:status(),chatEmbedded:req.query.embed==='1',chatInstance:String(process.env.BILLING_INSTANCE_ID||global.appSettings?.port||process.env.PORT||'lokal'),chatScope:require('crypto').createHash('sha256').update('tech:'+String(req.sessionID||'')+':'+req.session.techId).digest('hex').slice(0,24)}));
  router.get('/api/operational-ai/status',guard,handle(()=>status()));
  router.get('/api/operational-ai/overview',guard,handle(req=>({snapshot:scope(req).overview()})));
  router.get('/api/operational-ai/customers',guard,handle(req=>scope(req).search(req.query.q)));
  router.get('/api/operational-ai/customers/:id',guard,handle(req=>{const ctx=scope(req);return {detail:ctx.detail(req.params.id),work:ctx.tickets(req.params.id)};}));
  router.post('/api/operational-ai/customers/:id/diagnostics',guard,handle(async req=>({diagnostics:await scope(req).diagnostics(req.params.id)})));
  router.post('/api/operational-ai/ask',guard,express.json({limit:'24kb'}),handle(async(req,res)=>{
    if(!status().enabled)throw Object.assign(new Error('Gemini belum diaktifkan admin. Gunakan pemeriksaan biasa.'),{status:403,safeAiError:true});
    const context=scope(req),ai=createService({db,context,config,request});
    const controller=new AbortController(),closed=()=>{if(!res.writableEnded)controller.abort();};res.on('close',closed);
    try{const opts={customerId:req.body?.customerId},thread=history(req),previous=thread.prepare(req.body?.conversationId,opts);const {answer,snapshot,selectedCustomer,evidence,mode}=await ai.run('tech:'+req.session.techId,'technician',req.body?.question,{...opts,history:previous||req.body?.history,signal:controller.signal});return {answer,snapshot,selectedCustomer,evidence,mode,conversationId:thread.append(req.body?.conversationId,req.body?.question,answer,opts,{snapshot,evidence})};}
    finally{res.off('close',closed);}
  }));
};
