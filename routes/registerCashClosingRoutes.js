'use strict';
module.exports = function register(router, { requireAdminSession, restrictToAdmin, company }) {
  const svc = require('../services/cashClosingService');
  const express = require('express');
  const actor = req => ({ role: req.session.isAdmin ? 'admin' : 'cashier', name: req.session.isAdmin ? (req.session.adminUser || 'Admin') : (req.session.cashierUsername || req.session.cashierName || 'Kasir') });
  router.get('/bookkeeping/daily-close', requireAdminSession, (req, res, next) => {
    try {
      const data = svc.dashboard(req.query.date || svc.today(), req.query.page);
      const msg = req.session._msg || null; delete req.session._msg;
      res.set('Cache-Control', 'no-store');
      res.render('admin/cash_daily_close', { title: 'Tutup Kas Harian', company: company(), activePage: 'bookkeeping', data, msg, canReview: !!req.session.isAdmin });
    } catch (e) { next(e); }
  });
  router.post('/bookkeeping/daily-close', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
    let day = svc.today();
    try {
      const counted = {};
      for (const [key, value] of Object.entries(req.body)) if (/^counted_\d+$/.test(key)) counted[key.slice(8)] = value;
      const row = svc.submit({ ...req.body, counted }, actor(req));
      day = row.closing_date;
      req.session._msg = { type: 'success', text: 'Pemeriksaan kas diajukan. Saldo pembukuan tidak diubah.' };
    } catch (e) { req.session._msg = { type: 'error', text: e.message }; }
    res.redirect('/admin/bookkeeping/daily-close?date=' + encodeURIComponent(day));
  });
  router.post('/bookkeeping/daily-close/:id/review', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
    let day = svc.today();
    try {
      const row = svc.review(req.params.id, req.body.revision, req.body.action, req.body.reason, actor(req));
      day = row.closing_date;
      req.session._msg = { type: 'success', text: req.body.action === 'approve' ? 'Tutup kas telah diverifikasi. Riwayat pemeriksaan tersimpan.' : 'Pemeriksaan dibuka kembali. Catatan sebelumnya tetap tersimpan.' };
    } catch (e) { req.session._msg = { type: 'error', text: e.message }; }
    res.redirect('/admin/bookkeeping/daily-close?date=' + encodeURIComponent(day));
  });
};
