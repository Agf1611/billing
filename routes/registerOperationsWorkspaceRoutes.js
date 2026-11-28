'use strict';
module.exports=function register(router,{requireAdminSession,company,flashMsg}) {
  const express=require('express'),workspace=require('../services/operationsWorkspaceService');
  const review=require('../services/paymentReviewClaimService');
  review.getStore();
  require('../services/cashClosingService').init();
  router.get('/operations',requireAdminSession,(req,res,next)=>{
    try {
      const tab=['today','payments','cash','history','search'].includes(req.query.tab)?req.query.tab:'today';
      const q=String(req.query.q||'').trim().slice(0,80);
      const data={tab,q};
      if(['today','cash'].includes(tab))data.summary=workspace.snapshot({admin:!!req.session.isAdmin});
      if(tab==='payments')data.reviews=workspace.reviews({page:req.query.page,query:q});
      if(['search','history'].includes(tab))data.results=workspace.search(q);
      if(tab==='history'&&Number(req.query.customerId))data.timeline=workspace.timeline(req.query.customerId,req.query.page);
      res.set('Cache-Control','private, no-store');
      res.render('admin/operations_workspace',{title:'Operasional Harian',company:company(),activePage:'operations_workspace',data,operator:review.identity(req.session),canAdmin:!!req.session.isAdmin,msg:flashMsg(req)});
    } catch(error){next(error);}
  });
  router.get('/api/operations/search',requireAdminSession,(req,res,next)=>{
    try{res.set('Cache-Control','private, no-store');res.json({ok:true,...workspace.search(req.query.q)});}catch(error){next(error);}
  });
  for(const action of ['claim','release'])router.post('/operations/payments/:id/'+action,requireAdminSession,express.urlencoded({extended:true}),(req,res)=>{
    try{
      review.getStore()[action](Number(req.params.id),review.identity(req.session));
      req.session._msg={type:'success',text:action==='claim'?'Pemeriksaan diambil selama 20 menit. Cocokkan mutasi sebelum menyetujui.':'Pemeriksaan dilepas; petugas lain dapat mengambilnya.'};
    }catch(error){req.session._msg={type:'error',text:error.message};}
    res.redirect('/admin/operations?tab=payments');
  });
};
