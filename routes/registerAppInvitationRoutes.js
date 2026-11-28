'use strict';
module.exports = function register(router, { requireAdminSession, company, flashMsg }) {
  const service = () => require('../services/customerAppInvitationService').getService();
  const admin = (req, res, next) => req.session?.isAdmin ? next() : res.status(403).send('Hanya admin yang dapat mengelola ajakan aplikasi.');
  const actor = req => String(req.session.adminUser || 'Admin');
  router.get('/app-invitations', requireAdminSession, admin, (req, res, next) => {
    try {
      res.set('Cache-Control', 'private, no-store');
      res.render('admin/app_invitations', { title: 'Aplikasi Pelanggan', company: company(), activePage: 'app_invitations',
        data: service().snapshot(req.query), msg: flashMsg(req) });
    } catch (e) { next(e); }
  });
  for (const action of ['schedule', 'cancel', 'exclude']) router.post('/app-invitations/' + action,
    requireAdminSession, admin, require('express').urlencoded({ extended: true }), (req, res) => {
      try {
        let message;
        if (action === 'schedule') {
          const rows = service().schedule(req.body.customerIds, actor(req), req.body.consent === 'yes');
          message = `${rows.filter(r => r.status === 'queued').length} ajakan dijadwalkan; ${rows.filter(r => r.status === 'failed').length} gagal mengantre. Tidak ada pengulangan otomatis setiap hari.`;
        } else if (action === 'cancel') message = `${service().cancel()} ajakan yang belum diproses dihentikan di kedua billing.`;
        else { service().exclude(req.body.customerId, actor(req)); message = 'Nomor dikecualikan dari ajakan aplikasi di kedua billing.'; }
        req.session._msg = { type: 'success', text: message };
      } catch (e) { req.session._msg = { type: 'error', text: e.message }; }
      res.redirect('/admin/app-invitations');
    });
};
