const svc = require('../../services/technicianSettlementService');

module.exports = function registerCashierSettlementRoutes(router, { express, requireAdminSession, restrictToAdmin, company, resolveAccountingActor }) {
  const target = req => `/admin/cashiers/${Number(req.params.id)}/settlements`;
  function authorize(req, res, next) {
    if (req.session?.isAdmin || (req.session?.isCashier && Number(req.session.cashierId) === Number(req.params.id))) return next();
    return res.status(403).send('Anda tidak memiliki akses setoran kasir ini.');
  }
  router.get('/cashiers/:id/settlements', requireAdminSession, authorize, (req, res) => {
    try {
      const state = svc.buildStaffCashState('cashier', req.params.id);
      const history = svc.listDepositHistory('cashier', req.params.id, { limit: 25, page: req.query.page });
      // Resolve the physical handover for both legacy and request events.
      const db = require('../../config/database');
      for (const row of history.deposits) {
        row.settlementId = row.kind === 'legacy' ? row.id : db.prepare('SELECT settlement_id FROM cash_settlement_requests WHERE id = ?').get(row.id)?.settlement_id;
      }
      const mapping = req.session.isAdmin && req.query.complete ? svc.getSettlementMapping('cashier', req.params.id, req.query.complete) : null;
      const cashier = db.prepare('SELECT id, name, username FROM cashiers WHERE id = ?').get(Number(req.params.id));
      const msg = req.session._msg || null; delete req.session._msg;
      res.render('admin/cashier_settlements', { company: company(), cashier, state, history, mapping, msg, isAdmin: Boolean(req.session.isAdmin), activePage: 'cashiers_reports', session: req.session });
    } catch (error) {
      req.session._msg = { type: 'error', text: error.message };
      res.redirect('/admin/cashiers/reports');
    }
  });
  router.post('/cashiers/:id/settlements', requireAdminSession, authorize, express.urlencoded({ extended: true }), (req, res) => {
    try {
      const data = { entryIds: req.body.entry_ids, expectedTotal: req.body.expected_total, includeOpening: req.body.include_opening,
        method: req.body.method, notes: req.body.notes };
      if (!String(req.body.expected_total || '').trim()) throw new Error('Pilih pembayaran yang akan disetor.');
      if (req.session.isAdmin) svc.createDirectSettlement('cashier', req.params.id, data, resolveAccountingActor(req));
      else svc.createStaffRequest('cashier', req.params.id, data);
      req.session._msg = { type: 'success', text: req.session.isAdmin ? 'Setoran diterima. Rincian pelanggan tersimpan.' : 'Setoran diajukan. Menunggu konfirmasi admin.' };
    } catch (error) { req.session._msg = { type: 'error', text: error.message }; }
    res.redirect(303, target(req));
  });
  router.post('/cashiers/:id/settlements/:settlementId/complete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
    try {
      const result = svc.completeSettlementMapping('cashier', req.params.id, req.params.settlementId,
        { entryIds: req.body.entry_ids, expectedTotal: req.body.expected_total, notes: req.body.notes }, resolveAccountingActor(req));
      req.session._msg = { type: 'success', text: `Rincian disimpan tanpa menambah setoran. Belum dirinci: Rp ${result.remaining.toLocaleString('id-ID')}.` };
    } catch (error) { req.session._msg = { type: 'error', text: error.message }; }
    res.redirect(303, target(req));
  });
};
