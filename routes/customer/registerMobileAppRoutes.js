const rateLimit = require('express-rate-limit');
const customerService = require('../../services/customerService');
const ticketService = require('../../services/ticketService');
const mobileAppService = require('../../services/customerMobileAppService');
const { resolveRequestBaseUrl } = require('../../services/publicLinkService');
const { notifyTicketCreated } = require('../../services/adminPaymentNotificationService');
const { logger } = require('../../config/logger');

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' }
});
const CUSTOMER_WEBVIEW_SESSION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

function sendError(res, status, error) {
  return res.status(status).json({ ok: false, error: String(error?.message || error || 'Terjadi kesalahan.') });
}

function requireMobileAuth(req, res, next) {
  try {
    req.mobileAuth = mobileAppService.authenticate(req);
    return next();
  } catch (error) {
    return sendError(res, 401, error);
  }
}

function registerMobileAppRoutes(router) {
  router.get('/app/config', (req, res) => {
    try {
      return res.json({ ok: true, data: mobileAppService.getAppConfig(req) });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.get('/app/web-session/:code', (req, res) => {
    try {
      const customer = mobileAppService.consumeWebBridge(req.params.code);
      const loginId = String(
        customer.pppoe_username ||
        customer.genieacs_tag ||
        customer.phone ||
        customer.customer_code ||
        customer.id
      ).trim();
      req.session.customerId = Number(customer.id);
      req.session.phone = loginId;
      req.session.rememberMe = true;
      req.session.customerPersistentLogin = true;
      if (req.session.cookie) req.session.cookie.maxAge = CUSTOMER_WEBVIEW_SESSION_MAX_AGE_MS;
      return req.session.save((error) => {
        if (error) return sendError(res, 500, error);
        return res.redirect('/customer/dashboard');
      });
    } catch (error) {
      return sendError(res, 401, error);
    }
  });

  router.post('/app/auth/request-otp', otpLimiter, async (req, res) => {
    try {
      const loginId = String(req.body?.login_id || req.body?.loginId || '').trim();
      const result = await mobileAppService.requestOtp(loginId, {
        deviceId: req.body?.device_id || req.body?.deviceId,
        ip: mobileAppService.getClientIp(req)
      });
      return res.json({ ok: true, data: result });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/auth/verify-otp', otpLimiter, (req, res) => {
    try {
      const loginId = String(req.body?.login_id || req.body?.loginId || '').trim();
      const result = mobileAppService.verifyOtp(loginId, req.body?.otp, {
        deviceId: req.body?.device_id || req.body?.deviceId,
        deviceName: req.body?.device_name || req.body?.deviceName,
        platform: req.body?.platform || 'android'
      });
      const data = mobileAppService.getDashboard(result.customer, { baseUrl: resolveRequestBaseUrl(req) });
      return res.json({
        ok: true,
        data: {
          token: result.token,
          expiresAt: result.expiresAt,
          deviceId: result.deviceId,
          ...data
        }
      });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.get('/app/session', requireMobileAuth, (req, res) => {
    try {
      return res.json({
        ok: true,
        data: mobileAppService.getDashboard(req.mobileAuth.customer, { baseUrl: resolveRequestBaseUrl(req) })
      });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.get('/app/dashboard', requireMobileAuth, (req, res) => {
    try {
      return res.json({
        ok: true,
        data: mobileAppService.getDashboard(req.mobileAuth.customer, { baseUrl: resolveRequestBaseUrl(req) })
      });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.post('/app/web-session', requireMobileAuth, (req, res) => {
    try {
      return res.json({
        ok: true,
        data: mobileAppService.createWebBridge(req.mobileAuth, {
          baseUrl: resolveRequestBaseUrl(req),
          ip: mobileAppService.getClientIp(req)
        })
      });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.get('/app/invoices', requireMobileAuth, (req, res) => {
    try {
      return res.json({
        ok: true,
        data: mobileAppService.getInvoices(req.mobileAuth.customer, resolveRequestBaseUrl(req))
      });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.get('/app/notifications', requireMobileAuth, (req, res) => {
    try {
      const items = customerService.getPortalNotifications(req.mobileAuth.customer.id, 50)
        .map(mobileAppService.serializeNotification);
      return res.json({ ok: true, data: items });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.post('/app/notifications/read', requireMobileAuth, (req, res) => {
    try {
      customerService.markPortalNotificationsSeen(req.mobileAuth.customer.id);
      return res.json({ ok: true });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.delete('/app/notifications/:id', requireMobileAuth, (req, res) => {
    try {
      customerService.deletePortalNotification(req.mobileAuth.customer.id, req.params.id);
      return res.json({ ok: true });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.get('/app/tickets', requireMobileAuth, (req, res) => {
    try {
      const tickets = ticketService.getTicketsByCustomerId(req.mobileAuth.customer.id)
        .map(mobileAppService.serializeTicket);
      return res.json({ ok: true, data: tickets });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.post('/app/tickets', requireMobileAuth, (req, res) => {
    try {
      const ticket = mobileAppService.createTicket(req.mobileAuth.customer, req.body || {});
      notifyTicketCreated({ ticketId: ticket.id, baseUrl: resolveRequestBaseUrl(req) }).catch((notifyError) => {
        logger.warn(`[CustomerApp] Notifikasi tiket #${ticket.id} gagal: ${notifyError.message || notifyError}`);
      });
      return res.status(201).json({ ok: true, data: mobileAppService.serializeTicket(ticket) });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/auth/logout', requireMobileAuth, (req, res) => {
    try {
      mobileAppService.logout(req);
      return res.json({ ok: true });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });
}

module.exports = { registerMobileAppRoutes };
