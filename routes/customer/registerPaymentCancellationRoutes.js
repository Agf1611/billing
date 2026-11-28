module.exports = (router,{getCustomer,paymentAttemptSvc,verifyPublicToken,getSettingsWithCache}) => {
  const ids = value => [...new Set((Array.isArray(value)?value:[]).map(Number).filter(n=>Number.isSafeInteger(n)&&n>0))].sort((a,b)=>a-b);
  const handler = isPublic => (req,res) => {
    res.set('Cache-Control','no-store');
    const token = String(req.body?.t || '');
    const payload = isPublic ? verifyPublicToken(token,getSettingsWithCache().session_secret || '') : null;
    const customer = isPublic ? payload&&{id:Number(payload.customerId)} : getCustomer(req);
    if (!customer || !customer.id) return res.status(isPublic?403:401).json({ok:false,message:'Sesi pembayaran berakhir. Muat ulang halaman.'});
    const attempt = paymentAttemptSvc.getAttemptById(req.params.id);
    const allowedIds = ids(payload?.invoiceIds || (payload?.invoiceId?[payload.invoiceId]:[]));
    if (!attempt || Number(attempt.customer_id)!==Number(customer.id) || (isPublic && JSON.stringify(ids(attempt.invoiceIds))!==JSON.stringify(allowedIds))) {
      return res.status(404).json({ok:false,message:'Transaksi tidak ditemukan.'});
    }
    // This action only closes an internal QRIS request; provider orders must be handled by their own API.
    if (attempt.gateway!=='static') return res.status(400).json({ok:false,message:'Transaksi bukan pembayaran QRIS internal.'});
    try {
      const result = paymentAttemptSvc.cancelUnpaidAttempt(attempt.id,customer.id);
      const redirect = isPublic ? '/customer/check-billing?t='+encodeURIComponent(token) : '/customer/dashboard#billing-section';
      if (String(req.get('accept') || '').includes('application/json')) return res.json({ok:true,status:result.status,redirect});
      return res.redirect(303,redirect);
    } catch(e) { return res.status(409).json({ok:false,message:e.message}); }
  };
  router.post('/payment/attempts/:id/cancel',handler(false));
  router.post('/public/payment/attempts/:id/cancel',handler(true));
};
