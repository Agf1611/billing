const {createConfigStore}=require('../../services/operationalAiConfig');
const {createContext}=require('../../services/operationalAiContext');
const {createCashierContext}=require('../../services/operationalAiCashierContext');
const {createService}=require('../../services/operationalAiService');
module.exports=function register(router,{express,db,company,config=createConfigStore(),request,cash}={}){
  if(!db)return;
  const network=createContext({db});
  const scope=req=>createCashierContext({db,cashierId:req.session.cashierId,network,cash});
  function guard(req,res,next){res.set('Cache-Control','no-store');if(!req.session?.isCashier||req.session.isAdmin||!req.session.cashierId)return res.status(403).json({ok:false,error:'Asisten ini khusus akun kasir yang aktif.'});try{scope(req).assertActive();next();}catch{res.status(403).json({ok:false,error:'Akses kasir tidak aktif.'});}}
  function status(){const c=config.publicConfig();return {enabled:Boolean(c.enabled&&c.cashierEnabled&&c.hasKey&&c.testedAt),message:c.enabled&&c.cashierEnabled&&c.testedAt?'Gemini tersedia untuk pekerjaan kasir.':'AI kasir belum diaktifkan admin. Data tagihan tetap dapat diperiksa.'};}
  const handle=fn=>async(req,res)=>{try{res.json({ok:true,...await fn(req,res)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Asisten kasir belum tersedia. Coba lagi.'});}};
  router.get('/cashier-assistant',guard,(req,res)=>res.render('admin/operational_ai',{title:'Asisten Kasir',company:company(),pageChatRole:'cashier',aiStatus:status(),chatEmbedded:req.query.embed==='1',chatInstance:String(process.env.BILLING_INSTANCE_ID||global.appSettings?.port||process.env.PORT||'lokal'),chatScope:require('crypto').createHash('sha256').update('cashier:'+req.sessionID+':'+req.session.cashierId).digest('hex').slice(0,24)}));
  const base='/api/cashier-ai/';
  const history=req=>require('../../services/operationalAiConversations').createConversations({db,actor:String(req.session.cashierId),role:'cashier',context:scope(req)});
  require('../registerOperationalAiHistoryRoutes')(router,{base,guard,history});
  require('../registerOperationalAiReportRoutes')(router,{express,base,guard,context:scope,role:'cashier'});
  router.get(base+'status',guard,handle(()=>status()));
  router.get(base+'customers',guard,handle(req=>scope(req).search(req.query.q)));
  router.get(base+'customers/:id',guard,handle(req=>({detail:scope(req).detail(req.params.id),work:{tasks:[],tickets:[],links:[{label:'Buka tagihan',url:'/admin/billing'}]}})));
  router.get(base+'summary',guard,handle(req=>({report:scope(req).summary(req.query.period)})));
  router.post(base+'ask',guard,express.json({limit:'24kb'}),handle(async(req,res)=>{const context=scope(req),ai=createService({db,config,context,request}),controller=new AbortController(),closed=()=>{if(!res.writableEnded)controller.abort();};res.on('close',closed);try{const opts={customerId:req.body?.customerId,period:req.body?.period},thread=history(req),previous=thread.prepare(req.body?.conversationId,opts);const {answer,snapshot,selectedCustomer,evidence,mode}=await ai.run('cashier:'+req.session.cashierId,'cashier',req.body?.question,{...opts,history:previous||req.body?.history,signal:controller.signal});return {answer,snapshot,selectedCustomer,evidence,mode,conversationId:thread.append(req.body?.conversationId,req.body?.question,answer,opts,{snapshot,evidence})};}finally{res.off('close',closed);}}));
};
