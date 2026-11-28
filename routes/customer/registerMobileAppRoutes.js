const rateLimit = require('express-rate-limit');
const customerService = require('../../services/customerService');
const customerMessageService = require('../../services/customerMessageService');
const ticketService = require('../../services/ticketService');
const supportAssistantService = require('../../services/supportAssistantService');
const mobileAppService = require('../../services/customerMobileAppService');
const { resolveRequestBaseUrl } = require('../../services/publicLinkService');
const { notifyTicketCreated, notifyTicketReply } = require('../../services/adminPaymentNotificationService');
const { logger } = require('../../config/logger');

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' }
});
const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 45,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak permintaan bantuan. Coba lagi beberapa menit lagi.' }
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
      const inbox = customerMessageService.listCustomerMessages(req.mobileAuth.customer.id, {
        filter: req.query.filter,
        kind: req.query.kind,
        cursor: req.query.cursor,
        limit: req.query.limit || 20
      });
      const items = inbox.items
        .map(mobileAppService.serializeNotification);
      return res.json({
        ok: true,
        data: items,
        unreadCount: inbox.unreadCount,
        counts: inbox.counts,
        hasMore: inbox.hasMore,
        nextCursor: inbox.nextCursor
      });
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

  router.post('/app/notifications/:id/read', requireMobileAuth, (req, res) => {
    try {
      const result = customerService.markPortalNotificationRead(req.mobileAuth.customer.id, req.params.id);
      if (!result?.changes) return sendError(res, 404, 'Pesan tidak ditemukan.');
      return res.json({ ok: true });
    } catch (error) {
      return sendError(res, 400, error);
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

  router.get('/app/support/state', requireMobileAuth, supportLimiter, (req, res) => {
    try {
      return res.json({
        ok: true,
        data: {
          ...supportAssistantService.getCustomerState(req.mobileAuth.customer.id),
          widget: ticketService.getCustomerWidgetState(req.mobileAuth.customer.id)
        }
      });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.post('/app/support/question', requireMobileAuth, supportLimiter, (req, res) => {
    try {
      return res.json({ ok: true, data: supportAssistantService.sendQuestion(req.mobileAuth.customer.id, req.body?.question) });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/support/topic', requireMobileAuth, supportLimiter, (req, res) => {
    try {
      const session = supportAssistantService.startTopic(req.mobileAuth.customer.id, req.body?.topicKey, { sessionId: req.body?.sessionId });
      return res.json({ ok: true, data: session });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/support/sessions/:id/action', requireMobileAuth, supportLimiter, async (req, res) => {
    try {
      const customerId = req.mobileAuth.customer.id;
      const sessionId = Number(req.params.id || 0);
      const action = String(req.body?.action || '').trim();
      let session;
      if (action === 'diagnose') session = await supportAssistantService.diagnoseSession(customerId, sessionId);
      else if (action === 'ticket') session = supportAssistantService.prepareTicket(customerId, sessionId);
      else if (action === 'resolved') session = supportAssistantService.resolveSession(customerId, sessionId);
      else if (action === 'main_menu') session = supportAssistantService.showMainMenu(customerId, sessionId);
      else if (action === 'topic') session = supportAssistantService.startTopic(customerId, req.body?.topicKey, { sessionId });
      else throw new Error('Tindakan bantuan tidak dikenali.');
      return res.json({ ok: true, data: session });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/support/sessions/:id/escalate', requireMobileAuth, supportLimiter, (req, res) => {
    try {
      const result = supportAssistantService.escalateSession(
        req.mobileAuth.customer.id,
        req.params.id,
        null,
        req.body?.idempotencyToken
      );
      if (result.duplicate) {
        notifyTicketReply({ ticketId: result.ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
      } else {
        notifyTicketCreated({ ticketId: result.ticket.id, baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
      }
      return res.status(result.duplicate ? 200 : 201).json({
        ok: true,
        data: {
          session: result.session,
          ticket: mobileAppService.serializeTicket(result.ticket),
          duplicate: result.duplicate
        }
      });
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

  router.get('/app/tickets/:id', requireMobileAuth, (req, res) => {
    try {
      const ticket = ticketService.getTicketById(req.params.id);
      if (!ticket || Number(ticket.customer_id) !== Number(req.mobileAuth.customer.id)) throw new Error('Tiket tidak ditemukan.');
      ticketService.markTicketRead(ticket.id, 'customer', req.mobileAuth.customer.id);
      return res.json({
        ok: true,
        data: {
          ...mobileAppService.serializeTicket(ticket),
          messages: ticketService.getTicketMessages(ticket.id).map(ticketService.serializeMessage)
        }
      });
    } catch (error) {
      return sendError(res, 404, error);
    }
  });

  router.get('/app/tickets/:id/tracking', requireMobileAuth, (req, res) => {
    try {
      res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      const state = ticketService.getTicketTrackingState(req.params.id, req.mobileAuth.customer.id);
      if (!state) return sendError(res, 404, 'Tiket tidak ditemukan.');
      return res.json({ ok: true, data: state });
    } catch (error) {
      return sendError(res, 500, error);
    }
  });

  router.post('/app/tickets/:id/messages', requireMobileAuth, (req, res) => {
    try {
      const ticket = ticketService.getTicketById(req.params.id);
      if (!ticket || Number(ticket.customer_id) !== Number(req.mobileAuth.customer.id)) throw new Error('Tiket tidak ditemukan.');
      const row = ticketService.addTicketMessage(ticket.id, {
        sender_type: 'customer', sender_name: req.mobileAuth.customer.name || 'Pelanggan', message: req.body?.message
      });
      notifyTicketReply({ ticketId: ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
      return res.status(201).json({ ok: true, data: ticketService.serializeMessage(row) });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/tickets/:id/confirm-resolution', requireMobileAuth, (req, res) => {
    try {
      const ticket = ticketService.confirmResolution(req.params.id, req.mobileAuth.customer.id, req.body || {});
      return res.json({ ok: true, data: mobileAppService.serializeTicket(ticket) });
    } catch (error) {
      return sendError(res, 400, error);
    }
  });

  router.post('/app/tickets/:id/reopen', requireMobileAuth, (req, res) => {
    try {
      const ticket = ticketService.reopenTicket(req.params.id, req.mobileAuth.customer.id);
      notifyTicketReply({ ticketId: ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
      return res.json({ ok: true, data: mobileAppService.serializeTicket(ticket) });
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
