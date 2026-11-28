module.exports = (router, {getCustomer}) => {
  const boost = require('../../services/customerSpeedBoostService');
  const qris = require('../../services/qrisService');
  router.get('/speed-boost', async (req,res,next) => {
    const c = getCustomer(req);
    if (!c) return res.redirect('/customer/login');
    res.set('Cache-Control','no-store');
    try {
      const state = boost.state(c.id);
      const qrUrl = state.current?.status === 'pending' ? `/customer/speed-boost/orders/${state.current.id}/qr` : '';
      return res.render('customer_speed_boost',{state,qrUrl,error:String(req.query.err || '').slice(0,250),notice:req.query.notice==='cancelled'?'Pembayaran dibatalkan. Silakan pilih durasi kembali.':''});
    } catch (e) { next(e); }
  });
  router.get('/speed-boost/orders/:id/qr', async (req,res) => {
    res.set('Cache-Control','no-store');
    res.set('X-Content-Type-Options','nosniff');
    res.set('Cross-Origin-Resource-Policy','same-origin');
    const c = getCustomer(req);
    if (!c) return res.status(401).json({error:'Silakan masuk kembali.'});
    try {
      const order = boost.state(c.id).current;
      if (!order || order.id !== Number(req.params.id)) return res.status(404).json({error:'Pesanan tidak ditemukan.'});
      if (order.status !== 'pending') return res.status(409).json({error:'Pesanan tidak lagi menunggu pembayaran.'});
      const image = await qris.buildDynamicQrisBuffer(order.qris_payload,{width:480,margin:2});
      if (!image.length) return res.status(503).json({error:'QRIS belum termuat. Silakan coba lagi.'});
      return res.type('png').send(image);
    } catch (_) { return res.status(503).json({error:'QRIS belum termuat. Silakan coba lagi.'}); }
  });
  router.post('/speed-boost', async (req,res) => {
    const c = getCustomer(req);
    if (!c) return res.redirect('/customer/login');
    try {
      await boost.createOrder(c.id,req.body.hours);
      res.redirect(303,'/customer/speed-boost');
    } catch(e) { res.redirect(303,'/customer/speed-boost?err='+encodeURIComponent(e.message)); }
  });
  router.post('/speed-boost/orders/:id/cancel', (req,res) => {
    const c = getCustomer(req);
    if (!c) return res.redirect('/customer/login');
    try {
      boost.cancelOrder(c.id,Number(req.params.id));
      return res.redirect(303,'/customer/speed-boost?notice=cancelled');
    } catch(e) { return res.redirect(303,'/customer/speed-boost?err='+encodeURIComponent(e.message)); }
  });
  router.get('/speed-boost/status',(req,res) => {
    const c = getCustomer(req);
    if (!c) return res.status(401).json({error:'Silakan masuk kembali.'});
    res.set('Cache-Control','no-store');
    const s = boost.state(c.id);
    res.json({id:s.current?.id || null,status:s.current?.status || null});
  });
};
