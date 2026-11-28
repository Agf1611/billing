const { createService } = require('../../services/operationalAiService');
const { createContext } = require('../../services/operationalAiContext');
function adminOnly(req, res, next) {
  res.set('Cache-Control','no-store');
  if (req.session?.isAdmin === true) return next();
  if (!req.path.startsWith('/api/') && !req.session?.isCashier) return res.redirect('/admin/login');
  return res.status(req.session?.isCashier ? 403 : 401).json({ ok:false, error:'Asisten Operasional hanya tersedia untuk admin.' });
}
module.exports = function register(router, { express, db, overview, company, service, audit, diagnose, context, actions, request }) {
  const data = context || (db && createContext({ db, diagnose }));
  const ai = service || createService({ db, overview, context:data });
  const models=require('../../services/operationalAiModels').createModelCatalog({config:ai.config});
  require('./registerCashierAiRoutes')(router,{express,db,company,config:ai.config,request});
  const actor = req => String(req.session.adminId || req.session.adminUser || req.session.adminUsername || req.session.username || 'admin').slice(0,100);
  if(db)require('../registerOperationalAiWhatsappRoutes')(router,{express,db,guard:adminOnly,company,actor:req=>({type:'admin',id:actor(req),name:String(req.session.adminName||req.session.adminUsername||'Admin').slice(0,100),sessionId:req.sessionID})});
  const history=req=>require('../../services/operationalAiConversations').createConversations({db,actor:actor(req),role:'admin',context:data});
  if(db)require('../registerOperationalAiHistoryRoutes')(router,{base:'/api/operational-ai/',guard:adminOnly,history});
  if(db)require('../registerOperationalAiReportRoutes')(router,{express,base:'/api/operational-ai/',guard:adminOnly,context:()=>data,role:'admin'});
  if(db)require('../registerOperationalAiActionRoutes')(router,{express,db,guard:adminOnly,actions,actor:req=>({type:'admin',id:actor(req),name:String(req.session.adminName||req.session.adminUsername||'Admin').slice(0,100),sessionId:req.sessionID})});
  const handle = fn => async (req,res) => {
    try { res.json({ ok:true, ...await fn(req,res) }); }
    catch(e) { res.status(e.status || 500).json({ ok:false, error:e.status ? e.message : 'Layanan asisten belum tersedia. Coba lagi nanti.' }); }
  };
  router.get('/operational-ai',adminOnly,(req,res) => res.render('admin/operational_ai',{ title:'Asisten Operasional',company:company(),config:ai.config.publicConfig(),usage:ai.usage(),chatEmbedded:req.query.embed==='1',chatInstance:String(process.env.BILLING_INSTANCE_ID||global.appSettings?.port||process.env.PORT||'lokal'),chatScope:require('crypto').createHash('sha256').update('admin:'+String(req.sessionID||'')+':'+actor(req)).digest('hex').slice(0,24) }));
  router.get('/api/operational-ai/status',adminOnly,handle(() => ({config:ai.config.publicConfig(),usage:ai.usage()})));
  router.get('/api/operational-ai/models',adminOnly,handle(() => models.list()));
  router.get('/api/operational-ai/overview',adminOnly,handle(() => ({snapshot:ai.snapshot()})));
  router.get('/api/operational-ai/finance',adminOnly,handle(req => ({report:data.finance(req.query.period)})));
  router.get('/api/operational-ai/stock',adminOnly,handle(req => ({report:data.stock(req.query.period)})));
  router.get('/api/operational-ai/customers',adminOnly,handle(req => data.search(req.query.q)));
  router.get('/api/operational-ai/customers/:id',adminOnly,handle(req => ({detail:data.detail(req.params.id),work:data.tickets(req.params.id)})));
  router.post('/api/operational-ai/customers/:id/diagnostics',adminOnly,handle(async req => ({diagnostics:await data.diagnostics(req.params.id)})));
  router.post('/api/operational-ai/config',adminOnly,express.json({limit:'8kb'}),handle(req => {
    const config = ai.config.save(req.body || {});
    audit?.({ action:'AI_CONFIG_UPDATE',entity_type:'operational_ai',actor_type:'admin',actor_id:actor(req),details:{enabled:config.enabled,techEnabled:config.techEnabled,model:config.model,keyChanged:Boolean(req.body.apiKey || req.body.deleteKey)} });
    return {config};
  }));
  router.post('/api/operational-ai/test',adminOnly,handle(req => ai.run(actor(req),'test')));
  router.post('/api/operational-ai/ask',adminOnly,express.json({limit:'24kb'}),handle(async (req,res) => {
    const controller=new AbortController();
    const closed=()=>{if(!res.writableEnded)controller.abort();};res.on('close',closed);
    try {const opts={customerId:req.body?.customerId,period:req.body?.period},thread=db?history(req):null;
      const previous=thread?.prepare(req.body?.conversationId,opts);
      const result=await ai.run(actor(req),'overview',req.body?.question,{...opts,history:previous||req.body?.history,previousReport:thread?.reportMemory(req.body?.conversationId,opts),signal:controller.signal});
      return {...result,conversationId:thread?.append(req.body?.conversationId,req.body?.question,result.answer,opts,result)};}
    finally {res.off('close',closed);}
  }));
};
module.exports.adminOnly = adminOnly;
