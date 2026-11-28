const express = require('express');
const path = require('node:path');
const { listApps } = require('../services/customerDownloadService');
function createRouter({ catalog } = {}) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  router.get('/assets/logo.png', (_req, res) => res.sendFile(path.resolve(__dirname, '../public/img/sickas-logo.png')));
  router.get('/assets/customer-download.css', (_req, res) => res.sendFile(path.resolve(__dirname, '../public/css/customer-download.css')));
  router.get('/', (_req, res) => res.render('customer-download', { apps: listApps(catalog) }));
  router.use((_req, res) => res.sendStatus(404));
  return router;
}
module.exports = { createRouter };
