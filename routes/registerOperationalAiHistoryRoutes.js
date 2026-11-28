module.exports=function register(router,{base,guard,history}){
  const handle=fn=>(req,res)=>{try{res.set('Cache-Control','no-store').json({ok:true,...fn(req)});}catch(e){res.status(e.safeAiError?e.status:500).json({ok:false,error:e.safeAiError?e.message:'Histori belum tersedia.'});}};
  router.get(base+'conversations',guard,handle(req=>history(req).list()));
  router.get(base+'conversations/:id',guard,handle(req=>({conversation:history(req).read(req.params.id)})));
  router.post(base+'conversations/:id/hide',guard,handle(req=>history(req).hide(req.params.id)));
};
