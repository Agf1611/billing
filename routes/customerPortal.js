const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const customerDevice = require('../services/customerDeviceService');
const { listConnectedDevices, filterCustomerDevices } = require('../services/connectedDeviceService');
const { presentPackage } = require('../services/packagePresentationService');
router.use((_req, res, next) => { res.locals.presentPackage = presentPackage; next(); });
const { getSettingsWithCache } = require('../config/settingsManager');
const billingSvc = require('../services/billingService');
const paymentSvc = require('../services/paymentService');
const paymentIntegritySvc = require('../services/paymentIntegrityService');
const paymentAttemptSvc = require('../services/paymentAttemptService');
const customerPaymentProgressSvc = require('../services/customerPaymentProgressService');
const gatewayPolicy = require('../services/paymentGatewayPolicy');
const dokuAdapter = require('../services/dokuCheckoutAdapter');
const dokuPayments = require('../services/dokuPaymentService');
require('./customer/registerDokuPaymentRoutes')(router);
const invoicePdfSvc = require('../services/invoicePdfService');
const customerSvc = require('../services/customerService');
require('./customer/registerSpeedBoostRoutes')(router, { getCustomer: req => getSessionCustomer(req) });
require('./customer/registerPaymentCancellationRoutes')(router, {getCustomer:req=>getSessionCustomer(req),paymentAttemptSvc,verifyPublicToken,getSettingsWithCache});
const customerMessageSvc = require('../services/customerMessageService');
const whatsappGateway = require('../services/whatsappGatewayService');
const whatsappTemplateMedia = require('../services/whatsappTemplateMediaService');
const packageChangeSvc = require('../services/packageChangeService');
const mikrotikService = require('../services/mikrotikService');
const voucherCodeSvc = require('../services/voucherCodeService');
const publicVoucherSvc = require('../services/publicVoucherService');
const networkIntegrationSvc = require('../services/networkIntegrationService');
const customerDetailSvc = require('../services/customerDetailService');
const { logger } = require('../config/logger');
const ticketSvc = require('../services/ticketService');
const supportAssistantSvc = require('../services/supportAssistantService');
const techSvc = require('../services/techService');
const usageSvc = require('../services/usageService');
const { getCustomerPackagePeriod } = require('../services/customerPackagePeriodService');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const db = require('../config/database');
const { createPortalAcsService } = require('../services/customerPortalAcsService');
const portalAcs = createPortalAcsService({
  db,
  axios: require('axios'),
  getCatalog: () => require('../services/customerDeviceService').getIdentityCatalog({ timeoutMs: 6000 }),
  getConfig: () => {
    const settings = getSettingsWithCache();
    return {
      baseURL: String(settings.genieacs_url || process.env.GENIEACS_URL || '').trim(),
      username: String(settings.genieacs_username || process.env.GENIEACS_USERNAME || '').trim(),
      password: String(settings.genieacs_password || process.env.GENIEACS_PASSWORD || '').trim()
    };
  },
  audit: ({ customerId, deviceId, kind, status, actor }) => require('../services/auditTrailService').logAuditTrail({
    action: 'PORTAL_WIFI_' + kind.toUpperCase(), entity_type: 'customer', entity_id: String(customerId),
    actor_type: 'customer', actor_id: String(customerId), actor_name: actor?.name,
    details: { device_id: deviceId, status }, ip_address: actor?.ip, user_agent: actor?.userAgent
  })
});
const { isStrongXenditCallbackToken } = require('../config/security');
const { normalizePhoneDigits } = require('../services/phoneService');
const {
  DEFAULT_MAX_BYTES,
  persistCompressedImageUpload
} = require('../services/imageUploadService');
const {
  resolveCustomerLookup,
  parsePublicInvoiceCode,
  parseShortInvoiceCheckCode,
  resolveRequestBaseUrl,
  buildCustomerCheckBillingLink,
  buildCustomerPortalLoginLink,
  buildPublicInvoicePrintLink,
  buildPublicInvoiceReceiptLink,
  formatInvoiceDueDate,
  defaultPaidWhatsappTemplate,
  fillWhatsappTemplate,
  ensureDueDateLine
} = require('../services/publicLinkService');
const {
  buildDynamicQrisPayload,
  buildDynamicQrisDataUrl,
  isStaticQrisPaymentReady,
  getStaticQrisHours,
  assertStaticQrisOpen
} = require('../services/qrisService');
const {
  notifyApprovalRequired,
  notifyTicketCreated,
  notifyTicketReply
} = require('../services/adminPaymentNotificationService');
const { registerPublicPortalRoutes } = require('./customer/registerPublicPortalRoutes');
const { registerMobileAppRoutes } = require('./customer/registerMobileAppRoutes');
const { notifyPaymentVerification } = require('../services/telegramBot');
const CUSTOMER_PERSISTENT_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_GENIE_PREFETCH_MAX_WAIT_MS = 1200;
const LOGIN_GENIE_PREFETCH_INTERVAL_MS = 500;
const LOGIN_GENIE_PREFETCH_REQUEST_TIMEOUT_MS = 900;
const INITIAL_GENIE_SYNC_MAX_WAIT_MS = 10000;
const INITIAL_GENIE_SYNC_INTERVAL_MS = 2500;
const INITIAL_GENIE_SYNC_REQUEST_TIMEOUT_MS = 5000;
const DASHBOARD_GENIE_FOLLOWUP_MAX_WAIT_MS = 3000;
const DASHBOARD_GENIE_FOLLOWUP_INTERVAL_MS = 1200;
const DASHBOARD_GENIE_FOLLOWUP_REQUEST_TIMEOUT_MS = 3000;
const DASHBOARD_PPPOE_SNAPSHOT_CACHE_MAX_AGE_MS = 60 * 1000;
const DASHBOARD_PPPOE_MONITORING_MAX_AGE_MS = 5 * 60 * 1000;
const CUSTOMER_ROUTER_REBOOT_COOLDOWN_MS = 5 * 60 * 1000;
const CUSTOMER_ROUTER_ACS_SYNC_COOLDOWN_MS = 60 * 1000;
const DASHBOARD_PAYMENT_CHANNELS_TIMEOUT_MS = 1800;
const CUSTOMER_PAYMENT_CHANNELS_CACHE_TTL_MS = 5 * 60 * 1000;
let customerPaymentChannelsCache = {
  key: '',
  expiresAt: 0,
  value: []
};
const packageChangeAttemptStore = new Map();
const customerRouterRebootStore = new Map();
const customerBulkPaymentLocks = new Set();
const PACKAGE_CHANGE_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const PACKAGE_CHANGE_RATE_LIMIT_MAX_ATTEMPTS = 6;
const TICKET_IMAGE_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const TICKET_IMAGE_MAX_STORED_BYTES = DEFAULT_MAX_BYTES;
const ticketUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: TICKET_IMAGE_MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const extOk = /\.(jpe?g|png|webp)$/i.test(String(file.originalname || ''));
    const mimeOk = /^image\/(jpeg|png|webp)$/i.test(String(file.mimetype || ''));
    if (!extOk || !mimeOk) return cb(new Error('Format gambar harus JPG, PNG, atau WebP.'));
    cb(null, true);
  }
});

const supportAssistantLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 45,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Terlalu banyak permintaan bantuan. Tunggu beberapa menit lalu coba lagi.' }
});

const publicVoucherPurchaseLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const forwardedAddress = String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '')
      .split(',')[0]
      .trim();
    return `${rateLimit.ipKeyGenerator(forwardedAddress)}:${normalizeBuyerPhone(req.body?.buyer_phone) || 'unknown'}`;
  },
  handler: (req, res) => res.redirect('/customer/voucher?err=' + encodeURIComponent('Terlalu banyak percobaan pembelian. Tunggu 15 menit lalu coba lagi.'))
});

function isAjaxRequest(req) {
  return String(req.headers.accept || '').includes('application/json')
    || String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
}

function isNativeCustomerAppRequest(req) {
  return /MSSCustomerApp\//i.test(String(req?.headers?.['user-agent'] || ''));
}

function ticketImageUpload(req, res, next) {
  ticketUpload.single('image')(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Ukuran gambar maksimal 8 MB sebelum dikompres.'
      : (error.message || 'Gagal membaca gambar.');
    if (isAjaxRequest(req)) {
      return res.status(400).json({ ok: false, error: message });
    }
    req.session._msg = { type: 'danger', text: message };
    return res.redirect('/customer/dashboard#ticketing');
  });
}

async function saveTicketChatImage(file) {
  if (!file) return null;
  const saved = await persistCompressedImageUpload(file, 'ticket-chat', {
    maxBytes: TICKET_IMAGE_MAX_STORED_BYTES,
    maxDimension: 1600,
    uploadDir: path.join(__dirname, '..', 'public', 'uploads', 'ticket-chat'),
    publicUrlPrefix: '/uploads/ticket-chat'
  });
  return {
    image_url: saved.publicUrl,
    image_original_name: String(file.originalname || '').slice(0, 260),
    image_size: saved.size
  };
}

function notifyTelegramTicketMessage({ ticketId, messageId, baseUrl }) {
  try {
    const telegram = require('../services/telegramBot');
    if (!telegram || typeof telegram.notifyTicketMessage !== 'function') return;
    telegram.notifyTicketMessage({ ticketId, messageId, baseUrl }).catch((error) => {
      logger.warn(`[TicketTelegram] Gagal kirim notifikasi tiket #${ticketId}: ${error.message || error}`);
    });
  } catch (error) {
    logger.warn(`[TicketTelegram] Service Telegram tidak siap: ${error.message || error}`);
  }
}

function attachTicketMessages(tickets = []) {
  return (Array.isArray(tickets) ? tickets : []).map((ticket) => ({
    ...ticket,
    messages: ticketSvc.getTicketMessages(ticket.id).map(ticketSvc.serializeMessage)
  }));
}

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

// API aplikasi Android memakai bearer token perangkat, bukan sesi browser portal.
registerMobileAppRoutes(router);

/** Cocokkan session login (tag GenieACS / PPPoE / nomor) ke baris customers */
function findCustomerProfileByLoginId(loginId) {
  if (!loginId) return null;
  const cleanLogin = String(loginId).replace(/\D/g, '');
  return customerSvc.getAllCustomers().find((c) => {
    const cleanDb = String(c.phone || '').replace(/\D/g, '');
    return (
      cleanDb === cleanLogin ||
      c.phone === loginId ||
      c.genieacs_tag === loginId ||
      c.pppoe_username === loginId
    );
  }) || null;
}

function resolveCustomerSessionLoginId(customer) {
  if (!customer) return '';
  return String(customer.pppoe_username || customer.genieacs_tag || customer.phone || customer.id || '').trim();
}

function getSessionCustomer(req) {
  const customerId = Number(req.session && req.session.customerId);
  if (Number.isFinite(customerId) && customerId > 0) {
    const byId = customerSvc.getCustomerById(customerId);
    if (byId) return byId;
  }

  const loginId = req.session && req.session.phone;
  return findCustomerProfileByLoginId(loginId);
}

function keepCustomerSessionPersistent(req) {
  if (!req?.session) return;
  req.session.rememberMe = true;
  req.session.customerPersistentLogin = true;
  if (req.session.cookie) {
    req.session.cookie.maxAge = CUSTOMER_PERSISTENT_SESSION_MAX_AGE_MS;
  }
}

function normalizePortalAccountStatus(status) {
  const normalized = String(status || 'active').trim().toLowerCase();
  if (normalized === 'suspended') return 'suspended';
  if (normalized === 'inactive') return 'inactive';
  return 'active';
}

function isPortalRestrictedStatus(status) {
  const normalized = normalizePortalAccountStatus(status);
  return normalized === 'suspended' || normalized === 'inactive';
}

function isPortalServiceActionRestricted(profile) {
  return profile && isPortalRestrictedStatus(profile.status);
}

function blockInactiveServiceAction(req, res, actionLabel = 'Aksi ini', targetHash = 'settings') {
  req.session._msg = {
    type: 'warning',
    text: `${actionLabel} hanya bisa digunakan saat akun pelanggan aktif. Silakan lunasi tagihan atau hubungi admin.`
  };
  return res.redirect(`/customer/dashboard#${targetHash || 'settings'}`);
}

function getPortalAccountState(status) {
  const normalized = normalizePortalAccountStatus(status);
  if (normalized === 'suspended') {
    return {
      kind: 'suspended',
      label: 'Isolir',
      heroLabel: 'Isolir',
      notice: 'Layanan internet Anda sedang diisolir sementara karena masih ada tagihan yang belum lunas.'
    };
  }
  if (normalized === 'inactive') {
    return {
      kind: 'inactive',
      label: 'Nonaktif',
      heroLabel: 'Nonaktif',
      notice: 'Akun pelanggan Anda sedang nonaktif. Silakan hubungi admin untuk aktivasi atau informasi lanjutan.'
    };
  }
  return {
    kind: 'active',
    label: 'Aktif',
    heroLabel: 'Aktif',
    notice: ''
  };
}

/** Rute yang tetap aman diakses tanpa dashboard penuh / dari link publik. */
function isSuspendedPortalExemptPath(reqPath) {
  const p = String(reqPath || '');
  if (
    p === '/login' ||
    p === '/register' ||
    p === '/login-otp' ||
    p === '/logout'
  ) return true;
  if (p.startsWith('/public/')) return true;
  if (p.startsWith('/payment/')) return true;
  const staticPages = ['/tos', '/privacy', '/about', '/contact', '/check-billing', '/voucher'];
  if (staticPages.includes(p)) return true;
  return false;
}

function dashboardNotif(message, type = 'success') {
  if (!message) return null;
  return { text: message, type };
}

function buildPaidWhatsappMessage(customer, invoice, gateway, settings, baseUrl) {
  const template = String(
    settings?.whatsapp_paid_message ||
    defaultPaidWhatsappTemplate(settings?.company_header || 'ISP')
  ).trim();
  const billingLink = buildCustomerCheckBillingLink(customer, { baseUrl });
  const invoiceLink = buildPublicInvoicePrintLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl });
  const receiptLink = buildPublicInvoiceReceiptLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl });
  const paymentProofLink = receiptLink || invoiceLink || billingLink;
  const dueDateText = formatInvoiceDueDate(invoice, customer);
  return fillWhatsappTemplate(template, {
    nama: customer?.name || 'Pelanggan',
    id_pelanggan: require('../services/publicLinkService').customerMessageCode(customer),
    paket: String(customer?.package_name || invoice?.package_name || '-').trim() || '-',
    tagihan: Number(invoice?.amount || 0).toLocaleString('id-ID'),
    rincian: `${invoice?.period_month || '-'}/${invoice?.period_year || '-'}`,
    jatuh_tempo: dueDateText,
    link: paymentProofLink,
    billing_link: billingLink,
    portal_link: buildCustomerPortalLoginLink({ baseUrl }),
    invoice_link: invoiceLink || billingLink,
    receipt_link: receiptLink || invoiceLink || billingLink,
    invoice_no: invoice?.id ? `INV-${invoice.id}` : '-',
    login_id: String(customer?.pppoe_username || customer?.genieacs_tag || customer?.phone || customer?.id || '').trim(),
    group_link: String(settings?.whatsapp_group_invite_link || '').trim(),
    group_line: String(settings?.whatsapp_group_invite_link || '').trim() ? `Grup pelanggan: ${String(settings.whatsapp_group_invite_link).trim()}` : '',
    company: settings?.company_header || 'ISP',
    paid_by: String(gateway || '-').trim() || '-',
    paid_at: new Date().toLocaleString('id-ID')
  });
}

async function trySendGatewayPaidWhatsapp(req, customer, invoice, gatewayLabel, settings) {
  try {
    if (!settings?.whatsapp_enabled) return false;
    if (!customer?.phone || !invoice) return false;
    const ready = await whatsappGateway.ensureReady(15000);
    if (!ready) throw new Error('WhatsApp belum siap');
    const ok = await whatsappTemplateMedia.sendTemplateMessage(
      customer.phone,
      buildPaidWhatsappMessage(customer, invoice, gatewayLabel, settings, resolveRequestBaseUrl(req)),
      'paid',
      { baseUrl: resolveRequestBaseUrl(req) }
    );
    if (!ok) throw new Error('Gateway WhatsApp mengembalikan gagal');
    return true;
  } catch (error) {
    logger.error(`[Webhook] Gagal kirim notif WA lunas (${gatewayLabel}): ${error.message || String(error)}`);
    return false;
  }
}

async function withTimeout(promise, timeoutMs, label, fallbackValue = null) {
  const timeout = Math.max(250, Number(timeoutMs) || 0);
  if (!timeout) return promise;

  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __timedOut: true }), timeout);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function guardExternalCall(promiseFactory, timeoutMs, label, fallbackValue = null) {
  try {
    const result = await withTimeout(Promise.resolve().then(promiseFactory), timeoutMs, label, fallbackValue);
    if (result && result.__timedOut) {
      logger.warn(`[CustomerPortal] ${label} timeout setelah ${timeoutMs}ms.`);
      return fallbackValue;
    }
    return result;
  } catch (error) {
    logger.warn(`[CustomerPortal] ${label} gagal: ${error.message}`);
    return fallbackValue;
  }
}

function b64urlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlDecodeToString(input) {
  const s = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (s.length % 4)) % 4;
  const padded = s + '='.repeat(padLen);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signPublicToken(payload, secret) {
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

function verifyPublicToken(token, secret) {
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expected = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
  if (expected.length !== sig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  try {
    const payload = JSON.parse(b64urlDecodeToString(body));
    if (!payload || typeof payload !== 'object') return null;
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch {
    return null;
  }
}

function normalizeInvoiceIdList(value) {
  const rawList = Array.isArray(value) ? value : String(value || '').split(',');
  const seen = new Set();
  const ids = [];
  for (const item of rawList) {
    const id = Number(item || 0);
    if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sortInvoicesForBulkPayment(invoices = []) {
  return [...(Array.isArray(invoices) ? invoices : [])].sort((a, b) => {
    const ay = Number(a?.period_year || 0);
    const by = Number(b?.period_year || 0);
    if (ay !== by) return ay - by;
    const am = Number(a?.period_month || 0);
    const bm = Number(b?.period_month || 0);
    if (am !== bm) return am - bm;
    return Number(a?.id || 0) - Number(b?.id || 0);
  });
}

function formatBulkInvoicePeriods(invoices = []) {
  return sortInvoicesForBulkPayment(invoices)
    .map((inv) => `${String(inv.period_month || '').padStart(2, '0')}/${inv.period_year}`)
    .filter(Boolean)
    .join(', ');
}

function buildBulkPaymentMetadata(customer, invoices = [], totalAmount = 0) {
  const sortedInvoices = sortInvoicesForBulkPayment(invoices);
  return {
    billing_bulk: true,
    billing_customer_id: Number(customer?.id || sortedInvoices[0]?.customer_id || 0) || 0,
    billing_invoice_ids: sortedInvoices.map((inv) => Number(inv.id)).filter(Boolean),
    billing_total_amount: Number(totalAmount || 0) || 0,
    billing_periods: formatBulkInvoicePeriods(sortedInvoices),
    billing_created_at: new Date().toISOString()
  };
}

function extractBulkPaymentMetadata(payload) {
  if (!payload) return null;
  let parsed = payload;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const source = parsed.billing_bulk ? parsed : (parsed.billing_meta && typeof parsed.billing_meta === 'object' ? parsed.billing_meta : null);
  if (!source || !source.billing_bulk) return null;
  const invoiceIds = normalizeInvoiceIdList(source.billing_invoice_ids);
  if (!invoiceIds.length) return null;
  return {
    customerId: Number(source.billing_customer_id || 0) || 0,
    invoiceIds,
    totalAmount: Number(source.billing_total_amount || 0) || 0,
    periods: String(source.billing_periods || '').trim()
  };
}

function normalizeBuyerPhone(input) {
  const digits = normalizePhoneDigits(input);
  return digits.length < 8 ? '' : digits;
}

function normalizeBuyerName(input) {
  return String(input || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}

function rememberPublicVoucherOrder(req, orderId, token) {
  const id = Number(orderId || 0);
  const signedToken = String(token || '').trim();
  if (!req.session || !id || !signedToken) return;
  const previous = Array.isArray(req.session.publicVoucherHistory) ? req.session.publicVoucherHistory : [];
  req.session.publicVoucherHistory = [
    { id, token: signedToken },
    ...previous.filter((item) => Number(item?.id || 0) !== id)
  ].slice(0, 8);
}

function findPublicVoucherOrderByGatewayRefs(gatewayOrderId, gatewayReferenceId) {
  const lookupValues = getGatewayOrderLookupValues(gatewayOrderId, gatewayReferenceId);
  if (!lookupValues.length) return null;
  return db.prepare(`
    SELECT *
    FROM public_voucher_orders
    WHERE payment_order_id IN (${lookupValues.map(() => '?').join(',')})
       OR payment_reference IN (${lookupValues.map(() => '?').join(',')})
    ORDER BY id ASC
    LIMIT 1
  `).get(...lookupValues, ...lookupValues) || null;
}

function isEnabledFlag(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

function isTripayEnabled(settings = {}) {
  return isEnabledFlag(settings.tripay_enabled);
}

function hasTripayCredentials(settings = {}) {
  return Boolean(
    String(settings.tripay_api_key || '').trim() &&
    String(settings.tripay_private_key || '').trim() &&
    String(settings.tripay_merchant_code || '').trim()
  );
}

function isQrisPaymentCode(code) {
  return String(code || '').trim().toUpperCase().startsWith('QRIS');
}

function getPaymentChannelRank(channel = {}, settings = {}) {
  const code = String(channel.code || '').toUpperCase();
  const source = String(channel.source || '').toLowerCase();
  const group = String(channel.group || '').trim().toLowerCase();
  const selectedGateway = gatewayPolicy.selected(settings);
  const isSelectedGateway = source === selectedGateway || (
    selectedGateway === 'static' && code === 'STATICQRIS'
  );

  if (isSelectedGateway) {
    if (code === 'DOKU_CHECKOUT') return 1;
    if (isQrisPaymentCode(code)) return 2;
    if (group === 'e-wallet') return 3;
    if (group === 'virtual account') return 4;
    if (group === 'convenience store') return 5;
    return 6;
  }
  if (code === 'STATICQRIS' && source === 'internal') return 20;
  if (isQrisPaymentCode(code) && source === 'tripay') return 30;
  if (group === 'e-wallet') return 40;
  if (group === 'virtual account') return 50;
  if (group === 'convenience store') return 60;
  if (code === 'MANUAL_TRANSFER') return 90;
  return 70;
}

function sortCustomerPaymentChannels(channels = [], settings = {}) {
  return [...channels].sort((a, b) => {
    const ra = getPaymentChannelRank(a, settings);
    const rb = getPaymentChannelRank(b, settings);
    if (ra !== rb) return ra - rb;
    return normalizePaymentMethodLabel(a).localeCompare(normalizePaymentMethodLabel(b), 'id');
  });
}

function choosePreferredCustomerPaymentMethod(channels = [], settings = {}) {
  const activeChannels = sortCustomerPaymentChannels(
    (Array.isArray(channels) ? channels : []).filter((channel) => channel && channel.active),
    settings
  );
  return String(activeChannels[0]?.code || '').toUpperCase();
}

function canFallbackToStaticQris(gateway, method, settings = {}) {
  return false;
}

function resolvePaymentExpiresAt(gateway, result) {
  const g = String(gateway || '').toLowerCase();
  const p = result && result.payload ? result.payload : null;

  const tryDate = (v) => {
    const t = new Date(v);
    const ms = t.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return t.toISOString();
  };

  const tryUnix = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    const ms = n > 1e12 ? n : n * 1000;
    const d = new Date(ms);
    const out = d.getTime();
    if (!Number.isFinite(out) || out <= 0) return null;
    return d.toISOString();
  };

  if (p && g === 'tripay') {
    return (
      tryUnix(p.expired_time ?? p.expiredTime) ||
      tryDate(p.expired_at ?? p.expiredAt) ||
      tryDate(p.expiry_date ?? p.expiryDate) ||
      null
    );
  }

  if (p && g === 'xendit') {
    return (
      tryDate(p.expiry_date ?? p.expiryDate) ||
      tryDate(p.expiration_date ?? p.expirationDate) ||
      null
    );
  }

  if (p && g === 'duitku') {
    return (
      tryDate(p.expiry_date ?? p.expiryDate) ||
      tryUnix(p.expired_time ?? p.expiredTime) ||
      null
    );
  }

  if (p && g === 'midtrans') {
    return (
      tryDate(p.expiry_time ?? p.expiryTime) ||
      tryDate(p.expired_at ?? p.expiredAt) ||
      null
    );
  }

  return null;
}

function gatewayDefaultExpiresAtIso(gateway, nowMs = Date.now()) {
  const g = String(gateway || '').toLowerCase();
  const base = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  if (g === 'xendit') return new Date(base + 86400 * 1000).toISOString();
  if (g === 'duitku') return new Date(base + 1440 * 60 * 1000).toISOString();
  return null;
}

function normalizePaymentSelectionMethod(value) {
  return String(value || '').trim().toUpperCase();
}

function canReuseInvoicePaymentLink(invoice = {}, gateway = '', method = '') {
  const requestedGateway = String(gateway || '').trim().toLowerCase();
  const storedGateway = String(invoice.payment_gateway || '').trim().toLowerCase();
  const requestedMethod = normalizePaymentSelectionMethod(method);
  const storedMethod = normalizePaymentSelectionMethod(invoice.payment_method || '');
  if (!invoice.payment_link || !requestedGateway || !requestedMethod) return false;
  return storedGateway === requestedGateway && storedMethod === requestedMethod;
}

function isInternalQrisReady(settings = {}) {
  return isStaticQrisPaymentReady(settings);
}

function getOrReserveStaticPayment(input) {
  assertStaticQrisOpen();
  if (isInternalQrisReady(getSettingsWithCache())) return paymentAttemptSvc.reserveStaticQrisAttempt(input);
  const ids = paymentAttemptSvc.normalizeInvoiceIds(input.invoiceIds);
  const existing = db.prepare(`SELECT id FROM payment_attempts WHERE customer_id=? AND invoice_ids=? AND gateway='static'
    AND status IN ('pending','unknown','verifying') AND datetime(expires_at)>datetime('now') ORDER BY id DESC LIMIT 1`)
    .get(Number(input.customerId), JSON.stringify(ids));
  if (!existing) throw new Error('QRIS internal tidak menerima transaksi baru. Silakan pilih gateway aktif.');
  return paymentAttemptSvc.getAttemptById(existing.id);
}

function normalizePaymentMethodLabel(channel = {}) {
  const code = String(channel.code || '').toUpperCase();
  const rawName = String(channel.name || '').trim();
  const map = {
    MANUAL_TRANSFER: 'Transfer Bank Manual',
    STATICQRIS: 'QRIS Dinamis SICKAS',
    QRIS: 'QRIS Tripay',
    QRIS2: 'QRIS Tripay',
    BCAVA: 'BCA Virtual Account',
    BNIVA: 'BNI Virtual Account',
    BRIVA: 'BRI Virtual Account',
    MANDIRIVA: 'Mandiri Virtual Account',
    PERMATAVA: 'Permata Virtual Account',
    CIMBVA: 'CIMB Virtual Account',
    DANAMONVA: 'Danamon Virtual Account'
  };
  return map[code] || rawName || code;
}

function getCustomerPaymentChannelsCacheKey(settings = {}) {
  return JSON.stringify({
    gateway: gatewayPolicy.selected(settings),
    dokuReady: dokuAdapter.ready(settings),
    dokuEnvironment: settings.doku_environment,
    staticQris: isInternalQrisReady(settings),
    staticQrisOpen: getStaticQrisHours().open,
    manualBank: String(settings.manual_payment_bank || '').trim(),
    manualAccount: String(settings.manual_payment_account_number || '').trim(),
    tripayEnabled: isTripayEnabled(settings),
    tripayReady: hasTripayCredentials(settings),
    tripayMode: String(settings.tripay_mode || '').trim().toLowerCase()
  });
}

function getCachedCustomerPaymentChannels(settings = {}) {
  const cacheKey = getCustomerPaymentChannelsCacheKey(settings);
  if (customerPaymentChannelsCache.key !== cacheKey) return null;
  if (Date.now() >= Number(customerPaymentChannelsCache.expiresAt || 0)) return null;
  return Array.isArray(customerPaymentChannelsCache.value)
    ? customerPaymentChannelsCache.value.map((channel) => ({ ...channel }))
    : null;
}

function setCachedCustomerPaymentChannels(settings = {}, channels = []) {
  customerPaymentChannelsCache = {
    key: getCustomerPaymentChannelsCacheKey(settings),
    expiresAt: Date.now() + CUSTOMER_PAYMENT_CHANNELS_CACHE_TTL_MS,
    value: Array.isArray(channels) ? channels.map((channel) => ({ ...channel })) : []
  };
}

function prunePackageChangeAttemptStore(now = Date.now()) {
  for (const [key, entry] of packageChangeAttemptStore.entries()) {
    const resetAt = Number(entry?.resetAt || 0);
    if (!resetAt || resetAt <= now) packageChangeAttemptStore.delete(key);
  }
}

function checkPackageChangeRateLimit(req, customerId) {
  const cid = Number(customerId || 0);
  if (!Number.isFinite(cid) || cid <= 0) return { allowed: false, retryAt: new Date(Date.now() + PACKAGE_CHANGE_RATE_LIMIT_WINDOW_MS) };

  const now = Date.now();
  prunePackageChangeAttemptStore(now);
  const key = `${cid}:${String(req.ip || '').trim()}`;
  const existing = packageChangeAttemptStore.get(key);
  if (!existing || Number(existing.resetAt || 0) <= now) {
    const fresh = { count: 1, resetAt: now + PACKAGE_CHANGE_RATE_LIMIT_WINDOW_MS };
    packageChangeAttemptStore.set(key, fresh);
    return { allowed: true, retryAt: new Date(fresh.resetAt), remaining: PACKAGE_CHANGE_RATE_LIMIT_MAX_ATTEMPTS - 1 };
  }
  if (Number(existing.count || 0) >= PACKAGE_CHANGE_RATE_LIMIT_MAX_ATTEMPTS) {
    return { allowed: false, retryAt: new Date(existing.resetAt), remaining: 0 };
  }
  existing.count += 1;
  packageChangeAttemptStore.set(key, existing);
  return { allowed: true, retryAt: new Date(existing.resetAt), remaining: Math.max(0, PACKAGE_CHANGE_RATE_LIMIT_MAX_ATTEMPTS - existing.count) };
}

function buildPortalPackageChangeViewState(profile) {
  if (!profile?.id) {
    return {
      activeRequest: null,
      latestRequest: null,
      nextEligibleAtText: '',
      canRequestNow: false,
      reason: 'Data pelanggan belum siap.',
      canRequestNowByDate: false
    };
  }

  const state = packageChangeSvc.getPortalPackageChangeState(profile.id);
  return {
    ...state,
    nextEligibleAtText: state.nextEligibleAt
      ? state.nextEligibleAt.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
      : '',
    canRequestNowByDate: !state.nextEligibleAt || state.nextEligibleAt.getTime() <= Date.now()
  };
}

function getCustomerProfileChangeState(customerId) {
  const cid = Number(customerId || 0);
  if (!Number.isFinite(cid) || cid <= 0) {
    return { activeRequest: null, latestRequest: null };
  }
  const activeRequest = db.prepare(`
    SELECT *
    FROM customer_profile_change_requests
    WHERE customer_id = ? AND status = 'pending'
    ORDER BY datetime(created_at) DESC, id DESC
    LIMIT 1
  `).get(cid) || null;
  const latestRequest = db.prepare(`
    SELECT *
    FROM customer_profile_change_requests
    WHERE customer_id = ?
    ORDER BY datetime(created_at) DESC, id DESC
    LIMIT 1
  `).get(cid) || null;
  return { activeRequest, latestRequest };
}

function normalizeCustomerProfileChangeInput(body = {}) {
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const phoneDigits = normalizePhoneDigits(body.phone || '');
  const nik = String(body.nik || '').trim().replace(/[^\dA-Za-z]/g, '').slice(0, 32);
  const address = String(body.address || '').trim().replace(/\s+/g, ' ').slice(0, 260);
  return { name, phone: phoneDigits, nik, address };
}

async function getCustomerPaymentChannels(settings = {}) {
  const cached = getCachedCustomerPaymentChannels(settings);
  if (cached) return cached;

  const channels = [];
  const selectedGateway = gatewayPolicy.selected(settings);
  const tripayReady = isTripayEnabled(settings) && hasTripayCredentials(settings);

  if (selectedGateway === 'doku' && dokuAdapter.ready(settings)) {
    channels.push({ code: 'DOKU_CHECKOUT', name: 'Bayar Online - QRIS, VA, E-Wallet', group: 'Pembayaran Online', active: true, source: 'doku', note: 'Melalui halaman resmi DOKU' });
  }
  if (['midtrans', 'xendit', 'duitku'].includes(selectedGateway) && isEnabledFlag(settings[`${selectedGateway}_enabled`])) {
    channels.push({ code: selectedGateway.toUpperCase(), name: 'Bayar Online', group: 'Pembayaran Online', active: true, source: selectedGateway, note: `Melalui ${selectedGateway}` });
  }

  if (tripayReady) {
    let tripayActiveChannels = [];
    try {
      const tripayChannels = await paymentSvc.getTripayChannels();
      tripayActiveChannels = (Array.isArray(tripayChannels) ? tripayChannels : [])
        .filter((channel) => channel && channel.active)
        .map((channel) => ({
          ...channel,
          name: normalizePaymentMethodLabel(channel),
          source: 'tripay'
        }));
      tripayActiveChannels
        .filter((channel) => selectedGateway === 'tripay' || isQrisPaymentCode(channel.code))
        .forEach((channel) => channels.push(channel));
    } catch (error) {
      logger.warn(`[Payment] Gagal menyiapkan channel Tripay: ${error.message}`);
    }

  }

  if (isInternalQrisReady(settings)) {
    channels.push({
      code: 'STATICQRIS',
      closed: !getStaticQrisHours().open,
      name: 'QRIS Dinamis SICKAS',
      group: 'QRIS Dinamis',
      active: true,
      source: 'internal',
      note: 'Pilihan kedua setelah payment gateway; nominal dan status dipantau otomatis oleh SICKAS'
    });
  }

  if (String(settings.manual_payment_bank || '').trim() && String(settings.manual_payment_account_number || '').trim()) {
    channels.push({
      code: 'MANUAL_TRANSFER',
      name: 'Transfer Bank Manual',
      group: 'Transfer Bank',
      active: true,
      source: 'internal-manual',
      note: 'Nominal unik dengan verifikasi otomatis atau admin'
    });
  }

  const seen = new Set();
  const priority = {
    QRIS: 10,
    QRIS2: 11,
    DANA: 20,
    OVO: 21,
    SHOPEEPAY: 22,
    GOPAY: 23,
    LINKAJA: 24,
    STATICQRIS: 80,
    MANUAL_TRANSFER: 99
  };

  const normalizedChannels = channels
    .filter((channel) => {
      const key = String(channel.code || '').toUpperCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const ra = getPaymentChannelRank(a, settings);
      const rb = getPaymentChannelRank(b, settings);
      if (ra !== rb) return ra - rb;
      const codeA = String(a.code || '').toUpperCase();
      const codeB = String(b.code || '').toUpperCase();
      const pa = priority[codeA] || 99;
      const pb = priority[codeB] || 99;
      if (pa !== pb) return pa - pb;
      return normalizePaymentMethodLabel(a).localeCompare(normalizePaymentMethodLabel(b), 'id');
    });
  setCachedCustomerPaymentChannels(settings, normalizedChannels);
  return normalizedChannels;
}

async function resolveCustomerPaymentGateway(settings, method) {
  const chosen = String(method || '').trim().toUpperCase();
  const channels = await getCustomerPaymentChannels(settings);
  const channel = channels.find((item) => item.active && String(item.code).toUpperCase() === chosen);
  if (!channel) throw new Error('Metode pembayaran tidak tersedia.');
  if (chosen === 'MANUAL_TRANSFER') return 'manual';
  if (chosen === 'STATICQRIS') return 'static';
  return String(channel.source || gatewayPolicy.selected(settings)).trim().toLowerCase();
}

function resolveDynamicQrisExpiryMinutes(settings = {}) {
  return Math.max(5, Math.min(1440, Number.parseInt(settings.qris_dynamic_expiry_minutes, 10) || 30));
}

function buildRequiredDynamicQrisPayload(settings, exactAmount) {
  const payload = buildDynamicQrisPayload(String(settings.qris_static_payload || '').trim(), exactAmount);
  if (!payload) {
    throw new Error('QRIS dinamis belum siap. Admin perlu menyimpan payload QRIS merchant, bukan hanya gambar QR.');
  }
  return payload;
}

function sameInvoiceIdList(left, right) {
  const a = normalizeInvoiceIdList(left).sort((x, y) => x - y);
  const b = normalizeInvoiceIdList(right).sort((x, y) => x - y);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

const pppoeTrafficSamples = new Map();

function prunePppoeTrafficSamples(now) {
  const maxAgeMs = 3 * 60 * 1000;
  for (const [k, v] of pppoeTrafficSamples.entries()) {
    if (!v || !v.t || now - v.t > maxAgeMs) pppoeTrafficSamples.delete(k);
  }
}

function numField(obj, keys) {
  for (const k of keys) {
    const v = obj && (obj[k] ?? obj[String(k)]);
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function strField(obj, keys) {
  for (const k of keys) {
    const v = obj && (obj[k] ?? obj[String(k)]);
    const s = String(v || '').trim();
    if (s) return s;
  }
  return '';
}

function hasUsableValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  const raw = String(value).trim();
  return raw !== '' && raw !== '-' && raw.toLowerCase() !== 'n/a';
}

function pickFirstUsable(...values) {
  for (const value of values) {
    if (hasUsableValue(value)) return value;
  }
  return values.length ? values[values.length - 1] : undefined;
}

function mergeCustomerDashboardData(baseCustomer, pppoeSnapshot) {
  const base = baseCustomer || {};
  if (!pppoeSnapshot) return base;

  return {
    ...base,
    pppoeUsername: pickFirstUsable(base.pppoeUsername, pppoeSnapshot.username, '-'),
    pppoeIP: pickFirstUsable(base.pppoeIP, pppoeSnapshot.pppoeIp, base.pppoeIP, '-'),
    pppoeProfile: pickFirstUsable(base.pppoeProfile, pppoeSnapshot.profile, '-'),
    pppoeService: pickFirstUsable(base.pppoeService, pppoeSnapshot.service, '-'),
    pppoeCallerId: pickFirstUsable(base.pppoeCallerId, pppoeSnapshot.callerId, '-'),
    pppoeComment: pickFirstUsable(base.pppoeComment, pppoeSnapshot.comment, '-'),
    pppoeRateLimit: pickFirstUsable(base.pppoeRateLimit, pppoeSnapshot.rateLimit, '-'),
    pppoeLocalAddress: pickFirstUsable(base.pppoeLocalAddress, pppoeSnapshot.localAddress, '-'),
    pppoeRemoteAddress: pickFirstUsable(base.pppoeRemoteAddress, pppoeSnapshot.remoteAddress, '-'),
    pppoeInterface: pickFirstUsable(base.pppoeInterface, pppoeSnapshot.interface, '-'),
    pppoeUptime: pickFirstUsable(base.pppoeUptime, pppoeSnapshot.uptime, base.uptime, '-'),
    pppoeSessionId: pickFirstUsable(base.pppoeSessionId, pppoeSnapshot.sessionId, '-'),
    pppoeDisabled: Boolean(pppoeSnapshot.disabled),
    pppoeOnline: Boolean(pppoeSnapshot.online),
    pppoeStatusText: pickFirstUsable(pppoeSnapshot.statusText, base.pppoeStatusText, '-')
  };
}

function buildPortalCustomerViewModel(profile, deviceData, pppoeSnapshot) {
  const profileBase = profile || {};
  const deviceBase = deviceData || {};

  const mergedBase = {
    ...deviceBase,
    ...profileBase,
    id: pickFirstUsable(profileBase.id, deviceBase.id, null),
    name: pickFirstUsable(profileBase.name, deviceBase.name, 'Pelanggan'),
    phone: pickFirstUsable(profileBase.phone, deviceBase.phone, '-'),
    nik: pickFirstUsable(profileBase.nik, deviceBase.nik, ''),
    address: pickFirstUsable(profileBase.address, deviceBase.address, deviceBase.lokasi, '-'),
    lokasi: pickFirstUsable(profileBase.address, profileBase.lokasi, deviceBase.lokasi, '-'),
    package_name: pickFirstUsable(profileBase.package_name, deviceBase.package_name, '-'),
    package_price: Number(profileBase.package_price || deviceBase.package_price || 0) || 0,
    genieacs_tag: pickFirstUsable(profileBase.genieacs_tag, deviceBase.genieacs_tag, deviceBase.tag, ''),
    pppoe_username: pickFirstUsable(profileBase.pppoe_username, deviceBase.pppoeUsername, deviceBase.pppoe_username, ''),
    pppoeUsername: pickFirstUsable(profileBase.pppoe_username, deviceBase.pppoeUsername, deviceBase.pppoe_username, '-'),
    pppoeIP: pickFirstUsable(profileBase.static_ip, deviceBase.pppoeIP, deviceBase.pppoeIp, '-'),
    router_name: pickFirstUsable(profileBase.router_name, deviceBase.router_name, deviceBase.routerName, '-'),
    odp_name: pickFirstUsable(profileBase.odp_name, deviceBase.odp_name, deviceBase.odpName, '-'),
    status: pickFirstUsable(profileBase.status, deviceBase.status, 'active'),
    bytes_in: Number(profileBase.bytes_in || 0) || 0,
    bytes_out: Number(profileBase.bytes_out || 0) || 0,
    connectedUsers: Array.isArray(deviceBase.connectedUsers) ? deviceBase.connectedUsers : [],
    model: pickFirstUsable(deviceBase.model, deviceBase.productClass, profileBase.router_name, '-'),
    productClass: pickFirstUsable(deviceBase.productClass, deviceBase.model, '-'),
    ssid: pickFirstUsable(deviceBase.ssid, '-'),
    serialNumber: pickFirstUsable(deviceBase.serialNumber, '-'),
    rxPower: pickFirstUsable(deviceBase.rxPower, '-'),
    uptime: pickFirstUsable(deviceBase.uptime, '-'),
    softwareVersion: pickFirstUsable(deviceBase.softwareVersion, '-'),
    totalAssociations: pickFirstUsable(deviceBase.totalAssociations, '-')
  };

  return mergeCustomerDashboardData(mergedBase, pppoeSnapshot);
}

function syncPortalSessionProfile(req, profile, customerView = null) {
  if (!req?.session || !profile || !profile.id) return;
  req.session.customerId = Number(profile.id);

  const routerId = Number(profile.router_id || customerView?.router_id || 0);
  if (Number.isFinite(routerId) && routerId > 0) {
    req.session.router_id = routerId;
  }

  const pppoeUsername = String(
    profile.pppoe_username ||
    customerView?.pppoeUsername ||
    customerView?.pppoe_username ||
    req.session.pppoe_username ||
    ''
  ).trim();
  if (pppoeUsername) {
    req.session.pppoe_username = pppoeUsername;
  }
}

function parsePortalNotificationPayload(item) {
  const raw = item?.payload_json ?? item?.payload ?? {};
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function defaultPortalNotificationSender(kind) {
  const normalized = String(kind || 'system').trim();
  if (normalized === 'announcement') return { name: 'Admin', role: 'Pengumuman' };
  if (normalized === 'invoice' || normalized === 'due-reminder') return { name: 'Billing', role: 'Tagihan' };
  if (normalized === 'ticket') return { name: 'Bantuan Pelanggan', role: 'Tiket' };
  if (normalized === 'password') return { name: 'Sistem Router', role: 'Router WiFi' };
  if (normalized === 'suspension' || normalized === 'reactivation') return { name: 'Sistem Layanan', role: 'Status Layanan' };
  return { name: 'Sistem', role: 'Info Pelanggan' };
}

function pickPortalNotificationImage(payload) {
  const value = payload?.image_url || payload?.imageUrl || payload?.image || payload?.media_url || payload?.mediaUrl || '';
  return String(value || '').trim();
}

function parsePortalNotificationTime(value, fallback = Date.now()) {
  if (!value) return Number(fallback || Date.now());
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number(fallback || Date.now());
  const raw = String(value || '').trim();
  if (!raw) return Number(fallback || Date.now());
  const looksLikeSqliteUtc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw);
  const normalized = looksLikeSqliteUtc ? `${raw.replace(' ', 'T')}Z` : raw;
  const parsed = new Date(normalized).getTime();
  return Number.isFinite(parsed) ? parsed : Number(fallback || Date.now());
}

function enrichPortalNotification(item, fallback = {}) {
  const kind = String(item?.kind || fallback.kind || 'system').trim() || 'system';
  const payload = parsePortalNotificationPayload(item);
  const sender = defaultPortalNotificationSender(kind);
  const sourceId = Number(item?.id || 0) || null;
  const rawCreatedMs = item?.created_at ? parsePortalNotificationTime(item.created_at, fallback.time || Date.now()) : Number(fallback.time || Date.now());
  const createdMs = Number.isFinite(rawCreatedMs) ? rawCreatedMs : Date.now();
  return {
    id: sourceId ? `inbox-${sourceId}` : String(fallback.id || `${kind}-${createdMs || Date.now()}`),
    sourceId,
    priority:Math.max(0,Math.min(2,Number(item?.priority||payload.priority||0))),
    expiresAt:item?.expires_at||payload.expiresAt||null,
    kind,
    payload,
    senderName: String(payload.sender_name || payload.senderName || payload.sender || fallback.senderName || sender.name || 'Sistem').trim() || sender.name,
    senderRole: String(payload.sender_role || payload.senderRole || fallback.senderRole || sender.role || 'Info Pelanggan').trim() || sender.role,
    imageUrl: pickPortalNotificationImage(payload) || String(fallback.imageUrl || '').trim(),
    tab: String(item?.tab || fallback.tab || 'home').trim() || 'home',
    title: String(item?.title || fallback.title || 'Info pelanggan').trim() || 'Info pelanggan',
    body: String(item?.body || fallback.body || '').trim(),
    time: createdMs
  };
}

function buildCustomerNotifications({ invoices = [], tickets = [], appNotif = null, seenAt = null, profile = null, inboxItems = [] } = {}) {
  const notifications = [];
  const seenMs = seenAt ? parsePortalNotificationTime(seenAt, 0) : 0;

  if (appNotif && appNotif.text) {
    notifications.push({
      ...enrichPortalNotification(null, {
        id: 'session-info',
        kind: 'system',
        tab: 'home',
        title: 'Info sistem',
        body: appNotif.text,
        time: Date.now() - 1
      }),
      unread: false
    });
  }

  inboxItems
    .filter((item) => String(item?.kind || '').trim() !== 'wifi-offline')
    .forEach((item) => {
      const enriched = enrichPortalNotification(item);
      notifications.push({
        ...enriched,
        unread: typeof item?.unread === 'boolean'
          ? item.unread
          : (item?.read_at ? false : Number(enriched.time || 0) > seenMs)
      });
    });

  notifications.sort((a, b) => Number(b.priority||0)-Number(a.priority||0) || Number(b.time || 0) - Number(a.time || 0));

  return {
    items: notifications,
    unreadCount: notifications.filter((item) => item.unread).length
  };
}

function getCustomerNotificationPayload(profile, { appNotif = null } = {}) {
  if (!profile?.id) return { items: [], unreadCount: 0 };
  const invoices = billingSvc.getInvoicesByAny(resolveCustomerSessionLoginId(profile) || String(profile.id));
  const tickets = ticketSvc.getTicketsByCustomerId(profile.id);
  const inbox = customerMessageSvc.listCustomerMessages(profile.id, { limit: 20 });
  const result = buildCustomerNotifications({
    invoices: invoices || [],
    tickets: tickets || [],
    appNotif,
    seenAt: profile.portal_notifications_seen_at || null,
    profile,
    inboxItems: inbox.items
  });
  return { ...result, counts: inbox.counts, hasMore: inbox.hasMore, nextCursor: inbox.nextCursor };
}

function getPortalAccountStateLabel(status) {
  const normalized = normalizePortalAccountStatus(status);
  if (normalized === 'suspended') return 'Isolir';
  if (normalized === 'inactive') return 'Nonaktif';
  return 'Aktif';
}

function maybeCreatePortalOfflineAlert(profile, dashboardCustomer) {
  return;
}

async function invokeRouterOsMenuCommand(menu, command, args) {
  if (!menu) return null;
  if (typeof menu.call === 'function') return await menu.call(command, args);
  if (typeof menu.command === 'function') return await menu.command(command, args);
  if (typeof menu.run === 'function') return await menu.run(command, args);
  return null;
}

const { fallbackCustomer } = customerDevice;
const {
  resolveCandidateRouterIds,
  resolvePppoeTrafficLive
} = customerDetailSvc;

function portalDeviceOwnerKey(profile) {
  return JSON.stringify([Number(profile?.id || 0), profile?.pppoe_username || '', profile?.device_serial_number || '', profile?.genieacs_tag || '']);
}
function getPortalDeviceCache(req) {
  const profile = getSessionCustomer(req);
  const cached = req?.session?.portalDeviceCache;
  if (!profile?.id || req?.session?.portalDeviceOwnerKey !== portalDeviceOwnerKey(profile)) return null;
  return cached && typeof cached === 'object' ? cached : null;
}

function getPortalPppoeSnapshotCache(req, maxAgeMs = DASHBOARD_PPPOE_SNAPSHOT_CACHE_MAX_AGE_MS) {
  const cached = req?.session?.portalPppoeSnapshotCache;
  const cachedAt = Number(req?.session?.portalPppoeSnapshotCachedAt || 0);
  if (!cached || typeof cached !== 'object' || !cachedAt) return null;
  if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && (Date.now() - cachedAt) > maxAgeMs) return null;
  return cached;
}

function setPortalDeviceCache(req, deviceData) {
  if (!req?.session) return;
  req.session.portalDeviceCache = deviceData && typeof deviceData === 'object' ? deviceData : null;
  req.session.portalDeviceCachedAt = Date.now();
  req.session.portalDeviceOwnerKey = portalDeviceOwnerKey(getSessionCustomer(req));
}

function setPortalPppoeSnapshotCache(req, snapshot) {
  if (!req?.session) return;
  req.session.portalPppoeSnapshotCache = snapshot && typeof snapshot === 'object' ? snapshot : null;
  req.session.portalPppoeSnapshotCachedAt = Date.now();
}

function getPortalPppoeMonitoringSnapshot(profile) {
  const username = String(profile?.pppoe_username || '').trim();
  if (!username) return null;

  const preferredRouterId = Number(profile?.router_id || 0) > 0 ? Number(profile.router_id) : null;
  try {
    const row = db.prepare(`
      SELECT username, is_online, profile_name, remote_address, session_uptime,
             last_online_at, offline_since, updated_at, router_id
      FROM pppoe_monitoring_state
      WHERE lower(username) = lower(?)
      ORDER BY
        CASE WHEN ? > 0 AND router_id = ? THEN 0 ELSE 1 END,
        datetime(updated_at) DESC,
        is_online DESC
      LIMIT 1
    `).get(username, preferredRouterId || 0, preferredRouterId || -1);
    if (!row) return null;

    const updatedAtMs = new Date(row.updated_at || row.last_online_at || 0).getTime();
    if (!Number.isFinite(updatedAtMs) || (Date.now() - updatedAtMs) > DASHBOARD_PPPOE_MONITORING_MAX_AGE_MS) {
      return null;
    }

    const online = Number(row.is_online || 0) === 1;
    return {
      username: row.username || username,
      online,
      statusText: online ? 'Online' : 'Offline',
      profile: row.profile_name || '',
      remoteAddress: row.remote_address || '',
      pppoeIp: row.remote_address || '',
      uptime: row.session_uptime || '',
      routerId: Number(row.router_id || 0) || preferredRouterId,
      monitoredAt: row.updated_at || row.last_online_at || ''
    };
  } catch (error) {
    logger.warn(`[Portal] Status monitoring PPPoE ${username} gagal dibaca: ${error.message}`);
    return null;
  }
}

function patchPortalDeviceCache(req, partialData = {}) {
  if (!req?.session) return;
  const current = getPortalDeviceCache(req) || {};
  setPortalDeviceCache(req, { ...current, ...partialData });
}

function sanitizePortalConnectedDevices(customerId, deviceData) {
  return listConnectedDevices(filterCustomerDevices(deviceData?.connectedUsers, getSettingsWithCache().acs_customer_excluded_subnets));
}

function getPortalAcsState(deviceData) {
  if (!deviceData || typeof deviceData !== 'object') {
    return { status: 'unknown', label: 'Belum Terbaca', lastInformAt: null };
  }
  const lastInformAt = String(deviceData.lastInformAt || '').trim() || null;
  const lastInformMs = lastInformAt ? new Date(lastInformAt).getTime() : 0;
  if (Number.isFinite(lastInformMs) && lastInformMs > 0) {
    const fresh = (Date.now() - lastInformMs) <= 15 * 60 * 1000;
    return {
      status: fresh ? 'connected' : 'stale',
      label: fresh ? 'Terhubung' : 'Terlambat Sinkron',
      lastInformAt
    };
  }
  const rawStatus = String(deviceData.status || '').trim().toLowerCase();
  if (rawStatus === 'online') return { status: 'connected', label: 'Terhubung', lastInformAt: null };
  if (rawStatus === 'offline') return { status: 'stale', label: 'Terlambat Sinkron', lastInformAt: null };
  return { status: 'unknown', label: 'Belum Terbaca', lastInformAt: null };
}

function getPortalPasswordState(profile) {
  const status = String(profile?.wifi_password_sync_status || '').trim().toLowerCase();
  const normalized = status === 'synced' ? 'synced' : ['pending', 'failed'].includes(status) ? status : 'none';
  return {
    status: normalized,
    label: normalized === 'synced'
      ? 'Tersinkron'
      : normalized === 'pending'
        ? 'Menunggu Perangkat'
        : normalized === 'failed'
          ? 'Gagal'
          : 'Belum Ada Perubahan',
    message: String(profile?.wifi_password_sync_message || '').trim(),
    requestedAt: profile?.wifi_password_requested_at || null,
    syncedAt: profile?.wifi_password_synced_at || null
  };
}

function buildPortalRouterDeviceState(req, profile, deviceData = null) {
  const data = deviceData || getPortalDeviceCache(req) || {};
  const devices = sanitizePortalConnectedDevices(profile?.id, data);
  return {
    account: {
      status: normalizePortalAccountStatus(profile?.status),
      label: getPortalAccountStateLabel(profile?.status),
      actionsLocked: isPortalServiceActionRestricted(profile)
    },
    acs: getPortalAcsState(data),
    device: {
      routerName: String(profile?.router_name || data.model || data.productClass || '-').trim().slice(0, 100) || '-',
      ssid: String(data.ssid || '-').trim().slice(0, 64) || '-',
      rxPower: String(data.rxPower || '-').trim().slice(0, 40) || '-',
      onlineCount: devices.filter((item) => item.status === 'online').length,
      totalCount: devices.length,
      cachedAt: Number(req?.session?.portalDeviceCachedAt || 0) || null
    },
    password: getPortalPasswordState(profile),
    devices
  };
}

function getCustomerRouterRebootCooldown(customerId) {
  const id = Number(customerId || 0);
  const lastRebootAt = Number(customerRouterRebootStore.get(id) || 0);
  const remainingMs = Math.max(0, CUSTOMER_ROUTER_REBOOT_COOLDOWN_MS - (Date.now() - lastRebootAt));
  if (!remainingMs && lastRebootAt) customerRouterRebootStore.delete(id);
  return {
    active: remainingMs > 0,
    retryAfter: Math.ceil(remainingMs / 1000),
    availableAt: remainingMs > 0 ? new Date(Date.now() + remainingMs).toISOString() : null
  };
}

function getPortalCustomerActor(req, profile) {
  return {
    type: 'customer',
    id: Number(profile?.id || 0) || null,
    name: String(profile?.name || 'Pelanggan').trim() || 'Pelanggan',
    ip: req.ip || null,
    userAgent: req.get('user-agent') || null
  };
}

function respondPortalRouterAction(req, res, payload, options = {}) {
  const fallbackStatus = payload?.ok ? 200 : 400;
  const statusCode = Number(options.statusCode || fallbackStatus) || fallbackStatus;
  if (isAjaxRequest(req)) return res.status(statusCode).json(payload);
  if (req.session) {
    req.session._msg = {
      type: payload?.ok ? 'success' : (statusCode >= 500 ? 'danger' : 'warning'),
      text: payload?.message || (payload?.ok ? 'Aksi berhasil.' : 'Aksi gagal.'),
      ...(options.target ? { target: options.target } : {})
    };
  }
  return res.redirect('/customer/dashboard#settings');
}

async function primePortalDeviceCache(req, _loginId, options = {}) {
  if (!req?.session) return null;
  try {
    const profile = getSessionCustomer(req);
    const result = profile?.id ? await withTimeout(portalAcs.read(profile), Number(options.maxWaitMs) || LOGIN_GENIE_PREFETCH_MAX_WAIT_MS, 'portal owned modem read', null) : null;
    const deviceData = result?.ok ? customerDevice.mapDeviceData(result.device, profile.pppoe_username || '') : null;
    // Never retain a previous/ambiguous modem after ownership cannot be verified.
    setPortalDeviceCache(req, deviceData);
    return deviceData;
  } catch {
    setPortalDeviceCache(req, null);
    return null;
  } finally {
    req.session.genieSyncPending = false;
    req.session.genieSyncLastAttemptAt = Date.now();
  }
}

async function syncPendingPortalWifiPassword(req, profile) {
  // Read back existing work only; refreshing a page never sends another password.
  const result = await portalAcs.inspect(profile, 'password');
  if (!result) return { attempted: false, ok: false };
  const customer = customerSvc.getCustomerById(profile.id) || profile;
  if (result.confirmed && !result.networkId && customer.wifi_password_sync_status !== 'synced') {
    customerSvc.updateCustomerWifiPasswordState(customer.id, { status: 'synced', message: result.message });
  }
  return { ...result, attempted: true };
}

registerPublicPortalRoutes(router, {
  getSettingsWithCache,
  customerSvc,
  billingSvc,
  getCustomerPaymentChannels,
  signPublicToken,
  verifyPublicToken,
  paymentAttemptSvc
});

router.all('/voucher/voucher.php', (req, res) => res.redirect(303, '/customer/voucher'));
router.get('/voucher/cek-pembayaran.php', (req, res) => {
  const phone = normalizeBuyerPhone(req.query.phone);
  const suffix = phone ? `?phone=${encodeURIComponent(phone)}` : '';
  res.redirect(302, `/customer/voucher${suffix}#riwayat`);
});

router.get('/voucher', async (req, res) => {
  const settings = getSettingsWithCache();
  const error = String(req.query.err || '').trim() || null;
  const info = String(req.query.info || '').trim() || null;
  const profiles = publicVoucherSvc.listPackages();
  const previewTokens = {};
  const previewCodes = profiles.reduce((result, profile) => {
    const code = voucherCodeSvc.generateCode(10, 'numbers');
    result[profile.name] = code;
    previewTokens[profile.name] = signPublicToken({
      scope: 'voucher_preview',
      code,
      profileName: profile.name,
      exp: Date.now() + 60 * 60 * 1000
    }, settings.session_secret || '');
    return result;
  }, {});
  const phoneLookup = normalizeBuyerPhone(req.query.phone);

  const selectedGateway = gatewayPolicy.selected(settings);
  const paymentChannels = (await getCustomerPaymentChannels(settings))
    .filter((channel) => publicVoucherSvc.isPaymentChannelAvailable(channel, selectedGateway));

  let order = null;
  const orderId = Number(req.query.order || 0);
  if (orderId) {
    const secret = settings.session_secret || '';
    const payload = verifyPublicToken(req.query.t, secret);
    if (payload && Number(payload.voucherOrderId) === orderId) {
      order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId) || null;
      if (order) rememberPublicVoucherOrder(req, orderId, req.query.t);
    }
  }

  if (order && order.status === 'pending' && order.payment_expires_at) {
    const exp = new Date(order.payment_expires_at).getTime();
    if (exp > 0 && Date.now() > exp) {
      db.prepare("UPDATE public_voucher_orders SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(order.id);
      order.status = 'expired';
      order.updated_at = new Date().toISOString();
    }
  }

  const sessionHistoryOrders = (Array.isArray(req.session?.publicVoucherHistory) ? req.session.publicVoucherHistory : [])
    .map((entry) => {
      const payload = verifyPublicToken(entry?.token, settings.session_secret || '');
      const id = Number(entry?.id || 0);
      if (!payload || Number(payload.voucherOrderId) !== id) return null;
      const row = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(id);
      return row ? { ...row, status_token: entry.token } : null;
    })
    .filter(Boolean);
  const phoneHistoryOrders = phoneLookup
    ? db.prepare(`
        SELECT * FROM public_voucher_orders
        WHERE buyer_phone = ?
        ORDER BY id DESC
        LIMIT 30
      `).all(phoneLookup).map((row) => ({
        ...row,
        status_token: signPublicToken({
          voucherOrderId: Number(row.id),
          exp: Date.now() + 24 * 60 * 60 * 1000
        }, settings.session_secret || '')
      }))
    : [];
  const historyOrders = Array.from(new Map(
    [...phoneHistoryOrders, ...sessionHistoryOrders].map((row) => [Number(row.id), row])
  ).values());

  res.render('public_voucher', {
    settings,
    profiles,
    previewCodes,
    previewTokens,
    paymentChannels,
    order,
    orderStatusToken: order ? String(req.query.t || '') : '',
    orderLoginUrl: order && String(order.status) === 'fulfilled'
      ? publicVoucherSvc.buildHotspotLoginUrl(settings, order.voucher_code, order.voucher_password || order.voucher_code)
      : '',
    historyOrders,
    voucherQrisDataUrl: '',
    phoneLookup,
    error,
    info
  });
});

router.get('/public/voucher/status', (req, res) => {
  const settings = getSettingsWithCache();
  const orderId = Number(req.query.order || 0);
  const payload = verifyPublicToken(req.query.t, settings.session_secret || '');
  if (!orderId || !payload || Number(payload.voucherOrderId) !== orderId) {
    return res.status(403).json({ success: false, message: 'Tautan status voucher tidak valid atau sudah kedaluwarsa.' });
  }

  let order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId) || null;
  if (!order) return res.status(404).json({ success: false, message: 'Pesanan voucher tidak ditemukan.' });

  if (String(order.status) === 'pending' && order.payment_expires_at) {
    const expiresAt = new Date(order.payment_expires_at).getTime();
    if (expiresAt > 0 && Date.now() > expiresAt) {
      db.prepare("UPDATE public_voucher_orders SET status='expired', updated_at=CURRENT_TIMESTAMP WHERE id=?").run(orderId);
      order = { ...order, status: 'expired', updated_at: new Date().toISOString() };
    }
  }

  res.set('Cache-Control', 'no-store');
  return res.json(publicVoucherSvc.buildVoucherStatusPayload(order, settings));
});

router.post('/public/voucher/create-payment', publicVoucherPurchaseLimiter, async (req, res) => {
  const settings = getSettingsWithCache();

  const buyerName = normalizeBuyerName(req.body.buyer_name);
  const buyerPhone = normalizeBuyerPhone(req.body.buyer_phone);
  const profileName = String(req.body.profile_name || '').trim();
  const tosChecked = req.body.tos === 'on' || req.body.tos === '1' || req.body.tos === true || req.body.tos === 'true';

  if (buyerName.length < 2) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Nama pembeli wajib diisi minimal 2 karakter'));
  if (!buyerPhone) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Nomor WhatsApp tidak valid'));
  if (!profileName) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Pilih paket voucher terlebih dahulu'));
  if (!tosChecked) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Harap centang persetujuan Syarat & Ketentuan (TOS) untuk melanjutkan.'));
  if (String(req.body.method || '').trim().toUpperCase() === 'STATICQRIS') {
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('QRIS statis voucher dinonaktifkan. Silakan pilih pembayaran melalui gateway.'));
  }

  const selected = publicVoucherSvc.getPackage(profileName);

  if (!selected) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Paket voucher tidak ditemukan'));
  if (!Number.isFinite(selected.price) || selected.price <= 0) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Harga voucher tidak valid'));

  let createdOrderId = null;
  let createdOrderToken = '';
  try {
    const ins = db.prepare(`
      INSERT INTO public_voucher_orders (router_id, profile_name, validity, price, buyer_name, buyer_phone, status)
      VALUES (NULL, ?, ?, ?, ?, ?, 'pending')
    `).run(selected.name, selected.validity || '', Math.floor(selected.price), buyerName, buyerPhone);
    const orderId = Number(ins.lastInsertRowid);
    createdOrderId = orderId;
    createdOrderToken = signPublicToken({ voucherOrderId: orderId, exp: Date.now() + 24 * 60 * 60 * 1000 }, settings.session_secret || '');
    const previewPayload = verifyPublicToken(req.body.voucher_token, settings.session_secret || '');
    const requestedCode = previewPayload?.scope === 'voucher_preview'
      && String(previewPayload.profileName || '') === selected.name
      ? String(previewPayload.code || '').trim()
      : '';
    let voucherReservation = /^\d{6,12}$/.test(requestedCode)
      ? voucherCodeSvc.reserveCode(requestedCode, {
          source: 'public-order-reserved',
          sourceId: orderId,
          routerId: null
        })
      : null;
    if (!voucherReservation) {
      voucherReservation = voucherCodeSvc.createReservedCode({
        length: 10,
        charset: 'numbers',
        source: 'public-order-reserved',
        sourceId: orderId,
        routerId: null
      });
    }
    voucherCodeSvc.finalizeReservation(voucherReservation, {
      source: 'public-order-reserved',
      sourceId: orderId,
      routerId: null
    });
    db.prepare(`
      UPDATE public_voucher_orders
      SET voucher_code=?, voucher_password=?, voucher_comment=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(voucherReservation.code, voucherReservation.code, `pub-reserved-${orderId}`, orderId);

    const appUrl = resolveRequestBaseUrl(req);

    const selectedGateway = gatewayPolicy.selected(settings);
    const paymentChannels = (await getCustomerPaymentChannels(settings))
      .filter((channel) => publicVoucherSvc.isPaymentChannelAvailable(channel, selectedGateway));
    if (!paymentChannels.length) throw new Error('Gateway aktif dan QRIS dinamis belum tersedia.');
    let method = String(req.body.method || choosePreferredCustomerPaymentMethod(paymentChannels, settings)).trim().toUpperCase();
    if (!method) method = choosePreferredCustomerPaymentMethod(paymentChannels, settings);
    if (!paymentChannels.some(channel => String(channel.code || '').toUpperCase() === method)) {
      throw new Error('Metode pembayaran voucher tidak tersedia.');
    }
    const gateway = await resolveCustomerPaymentGateway(settings, method);
    if (gateway === 'tripay') {
      try {
        const channels = await paymentSvc.getTripayChannels();
        const allowed = new Set((channels || []).filter((c) => c && c.active).map(c => String(c.code || '').toUpperCase()));
        if (!allowed.has(method)) method = 'QRIS';
      } catch {
        method = 'QRIS';
      }
    }

    const invoiceLike = {
      id: orderId,
      amount: Math.floor(selected.price),
      item_name: `Voucher Hotspot ${selected.name} (${selected.validity})`,
      sku: `VOUCHER-${orderId}`
    };
    const buyer = { name: buyerName, phone: buyerPhone, email: '' };

    const token = createdOrderToken;
    const returnPath = `/customer/voucher?order=${encodeURIComponent(String(orderId))}&t=${encodeURIComponent(token)}`;

    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, 'snap', appUrl, { returnPath });
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, 'xendit', appUrl, { returnPath, description: invoiceLike.item_name });
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method, appUrl, { returnPath, itemName: invoiceLike.item_name });
    } else {
      const merchantRef = `VC-${voucherReservation.code}`;
      // Persist before sending: a late signed callback must still find this order after a timeout.
      db.prepare('UPDATE public_voucher_orders SET payment_gateway=?,payment_method=?,payment_order_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .run('tripay', method, merchantRef, orderId);
      result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, {
        returnPath,
        itemName: invoiceLike.item_name,
        sku: invoiceLike.sku,
        merchantRef
      });
    }

    if (!result.success) throw new Error(result.message || 'Gagal membuat transaksi');

    db.prepare(`
      UPDATE public_voucher_orders SET
        payment_gateway = ?,
        payment_method = ?,
        payment_order_id = ?,
        payment_link = ?,
        payment_reference = ?,
        payment_payload = ?,
        payment_expires_at = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      gateway,
      method,
      result.order_id || '',
      result.link || '',
      result.reference || '',
      result.payload ? JSON.stringify(result.payload) : null,
      resolvePaymentExpiresAt(gateway, result) || gatewayDefaultExpiresAtIso(gateway),
      orderId
    );

    if (settings.whatsapp_enabled) {
      try {
        const ready = await whatsappGateway.ensureReady(15000);
        if (!ready) throw new Error('WhatsApp belum terhubung');
        const statusLink = `${String(appUrl || '').replace(/\/$/, '')}${returnPath}`;
        const message = publicVoucherSvc.buildPaymentLinkMessage({
          orderId,
          buyerName,
          packageInfo: selected,
          gateway,
          method,
          voucherCode: voucherReservation.code,
          invoiceNumber: result.order_id,
          paymentLink: result.link,
          statusLink
        });
        await whatsappGateway.sendText(buyerPhone, message);
        db.prepare(`
          UPDATE public_voucher_orders
          SET payment_wa_sent=1, payment_wa_sent_at=CURRENT_TIMESTAMP, payment_wa_error='', updated_at=CURRENT_TIMESTAMP
          WHERE id=?
        `).run(orderId);
      } catch (waError) {
        db.prepare(`
          UPDATE public_voucher_orders
          SET payment_wa_sent=0, payment_wa_error=?, updated_at=CURRENT_TIMESTAMP
          WHERE id=?
        `).run(String(waError?.message || waError || ''), orderId);
        logger.warn(`[PublicVoucher] Link pembayaran order #${orderId} gagal dikirim ke WhatsApp: ${waError?.message || waError}`);
      }
    }

    rememberPublicVoucherOrder(req, orderId, token);
    if (req.session && typeof req.session.save === 'function') {
      await new Promise((resolve) => req.session.save((sessionError) => {
        if (sessionError) logger.warn(`[PublicVoucher] Gagal menyimpan histori sesi order #${orderId}: ${sessionError.message}`);
        resolve();
      }));
    }

    return res.redirect(result.link);
  } catch (e) {
    logger.error('[PublicVoucher] Create payment error: ' + (e?.message || e));
    if (createdOrderId && createdOrderToken) {
      rememberPublicVoucherOrder(req, createdOrderId, createdOrderToken);
      return res.redirect(`/customer/voucher?order=${createdOrderId}&t=${encodeURIComponent(createdOrderToken)}&err=${encodeURIComponent('Pembayaran belum berhasil dibuat. Jika saldo sudah terpotong, jangan membayar lagi; hubungi admin dengan nomor pesanan dan referensi pembayaran.') }#statusOrder`);
    }
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Gagal membuat pembayaran. Silakan coba lagi.'));
  }
});

// ─── REGISTRATION / PENDAFTARAN ─────────────────────────────────────────────
const registrationTerms = require('../config/customerRegistrationTerms.json');
router.get('/register/form.pdf', (req, res, next) => {
  const institution = req.query.type === 'institution';
  return require('../services/customerRegistrationPdfService').sendPdf(res, {
    customer: {customer_code: institution ? 'lembaga-kosong' : 'perorangan-kosong'},
    settings: getSettingsWithCache(), blank: true, institution
  }, next);
});

router.get('/register', (req, res) => {
  const settings = getSettingsWithCache();
  const packages = customerSvc.getAllPackages().filter(p => Number(p.is_active) === 1 && Number(p.show_in_portal) === 1);
  res.render('register', { error: null, success: null, settings, packages, terms: registrationTerms, form: {registration_type: req.query.type === 'institution' ? 'institution' : 'individual'} });
});

router.post('/register', async (req, res) => {
  const settings = getSettingsWithCache();
  const packages = customerSvc.getAllPackages().filter(p => Number(p.is_active) === 1 && Number(p.show_in_portal) === 1);
  let name, phone, email, address, package_id, lat, lng, npwp, institution;

  try {
    ({name,phone,email,address,package_id,lat,lng,npwp,institution} = require('../services/publicRegistrationValidation').validatePublicRegistration(req.body, packages));

    // Store an application only: no customer, account, or invoice before approval.
    const application = require('../services/publicCustomerRequestService').submit({
      name,
      phone,
      email,
      address,
      package_id,
      package_name: packages.find(pkg => String(pkg.id) === String(package_id))?.name || '',
      lat: String(lat || '').trim(),
      lng: String(lng || '').trim(),
      registration_type: institution ? 'institution' : 'individual',
      ...(institution || {}),
      npwp,
      notes: (institution ? '[Lembaga] ' + JSON.stringify(institution) + '\n' : '') + 'Pendaftar Baru via Online | Persetujuan ketentuan ' + registrationTerms.version + ' | ' + new Date().toISOString() + ' | ' + registrationTerms.sourceUrl
    });

    const requestId = application.id;
    // Notify once: repeat submissions keep the original application.
    if (!application.duplicate && settings.whatsapp_enabled && settings.whatsapp_admin_numbers && settings.whatsapp_admin_numbers.length > 0) {
      const selectedPkg = packages.find(p => p.id.toString() === package_id.toString());
      const pkgName = selectedPkg ? selectedPkg.name : 'Tidak diketahui';
      
      const adminMsg = `🔔 *PENGAJUAN PEMASANGAN #${requestId}*\n\nMenunggu persetujuan admin, belum menjadi pelanggan:\n\n👤 *Nama:* ${name}\n📞 *WA:* ${phone}\n📍 *Alamat:* ${address}\n📦 *Paket:* ${pkgName}\n\nSilakan buka menu Persetujuan pelanggan untuk melengkapi dan menyetujui.`;
      const latStr = String(lat || '').trim();
      const lngStr = String(lng || '').trim();
      const mapLine = (latStr && lngStr) ? `\n🗺️ *Lokasi:* https://maps.google.com/?q=${encodeURIComponent(latStr)},${encodeURIComponent(lngStr)}` : '';
      const finalAdminMsg = adminMsg + mapLine + (institution ? `\n🏢 *Jenis:* ${institution.kind}\n*PIC:* ${institution.pic_name} (${institution.pic_role})` : '');
      
      const seen = new Set();
      for (const adminPhone of settings.whatsapp_admin_numbers) {
        let digits = String(adminPhone || '').replace(/\D/g, '');
        if (!digits) continue;
        if (digits.startsWith('0')) digits = '62' + digits.slice(1);
        if (seen.has(digits)) continue;
        seen.add(digits);
        try { await whatsappGateway.sendText(digits, finalAdminMsg); } catch(e) { /* ignore */ }
      }
    }

    res.render('register', { 
      error: null, 
      success: `Pengajuan #${requestId} diterima dan menunggu persetujuan admin. Anda belum terdaftar sebagai pelanggan dan belum memiliki tagihan. Tim kami akan menghubungi Anda melalui WhatsApp.`,
      settings, packages, terms: registrationTerms 
    });
  } catch (err) {
    res.render('register', { error: err.message, success: null, settings, packages, terms: registrationTerms, form: req.body });
  }
});

router.post('/login', async (req, res) => {
  const phone = String(req.body.phone || '').trim();
  const settings = getSettingsWithCache();
  const rememberMe = true;

  function renderLoginError(message) {
    return res.render('login', {
      error: message,
      settings,
      form: { phone, rememberMe }
    });
  }

  if (!phone) {
    return renderLoginError('ID pelanggan wajib diisi.');
  }

  const loginMatches = customerSvc.findCustomerLoginMatches(phone);
  if (loginMatches.length > 1) {
    logger.warn(`[Login] Ditolak: identitas cocok dengan ${loginMatches.length} akun pelanggan.`);
    return renderLoginError('Nomor WhatsApp terhubung ke lebih dari satu akun. Gunakan ID pelanggan yang unik atau hubungi admin.');
  }

  const matchedCustomer = loginMatches[0] || null;
  if (!matchedCustomer) {
    require('../services/securityWatchdogService').recordLogin(req);
    logger.warn('[Login] Gagal: pelanggan tidak ditemukan di billing DB.');
    return renderLoginError('Data pelanggan tidak ditemukan. Pastikan nomor WhatsApp sudah benar.');
  }

  const loginTag = resolveCustomerSessionLoginId(matchedCustomer);
  if (!loginTag) {
    return renderLoginError('Data login pelanggan belum lengkap. Silakan hubungi admin.');
  }

  if (!settings.login_otp_enabled) {
    require('../services/customerAppInvitationService').recordAccess(matchedCustomer.id, 'portal-login');
    req.session.phone = loginTag;
    req.session.customerId = Number(matchedCustomer.id);
    keepCustomerSessionPersistent(req);
    req.session.genieSyncPending = true;
    req.session.genieSyncStartedAt = Date.now();
    await primePortalDeviceCache(req, loginTag);
    logger.info(`[Login] Login biasa berhasil untuk customerId=${matchedCustomer.id || '-'}.`);
    return req.session.save(() => {
      return res.redirect('/customer/dashboard');
    });
  }

  const deliveryPhone = normalizeBuyerPhone(matchedCustomer.phone);
  if (!deliveryPhone) {
    logger.warn(`[Login] Gagal: pelanggan ${matchedCustomer.id || '-'} belum memiliki nomor WhatsApp terdaftar.`);
    return renderLoginError('Nomor WhatsApp pelanggan belum terdaftar. Silakan hubungi admin.');
  }

  if (!settings.whatsapp_enabled) {
    return renderLoginError('Login pelanggan sekarang mewajibkan OTP WhatsApp. Aktifkan WhatsApp bot terlebih dahulu.');
  }

  const otpGuard = require('../services/customerLoginOtpGuard');
  try {
    req.session.pending_login = await otpGuard.request({
      sessionId: req.sessionID,
      customerId: matchedCustomer.id,
      phone: deliveryPhone,
      pending: req.session.pending_login,
      send: async () => {
        const ready = await whatsappGateway.ensureReady(15000);
        if (!ready) throw new Error('Sistem WhatsApp sedang tidak aktif. Silakan hubungi Admin.');
        const loginOtp = require('crypto').randomInt(1000, 10000).toString();
        const pendingLogin = {
          customerId: Number(matchedCustomer.id), phone: deliveryPhone,
          effectiveTag: loginTag, rememberMe: true,
          otp: loginOtp, expiry: Date.now() + 5 * 60 * 1000
        };
        const msg = `*KODE VERIFIKASI (OTP)*\n\nKode Anda adalah: *${loginOtp}*\n\nJangan berikan kode ini kepada siapapun. Kode berlaku selama 5 menit.`;
        const sent = await whatsappGateway.sendText(deliveryPhone, msg);
        if (!sent) throw new Error('Gagal mengirim kode OTP melalui WhatsApp. Pastikan nomor Anda terdaftar di WhatsApp.');
        require('../services/customerAppInvitationService').recordAccess(matchedCustomer.id, 'portal-otp');
        logger.info('[Login] OTP dikirim via WhatsApp.');
        return pendingLogin;
      }
    });
    return req.session.save(error => {
      if (error) {
        logger.error('[Login] Gagal menyimpan sesi OTP.');
        return renderLoginError('Sesi login belum tersimpan. Silakan coba kembali.');
      }
      return res.redirect('/customer/login-otp');
    });
  } catch (e) {
    logger.error(`[Login] Gagal kirim OTP via WhatsApp: ${e.message}`);
    delete req.session.pending_login;
    return renderLoginError(e.message);
  }

  // 3. Tahap 3: Verifikasi Akhir
  if (!device && !customer) {
    logger.warn('[Login] Gagal: pelanggan tidak ditemukan.');
    return res.render('login', { 
      error: 'Data pelanggan tidak ditemukan. Pastikan nomor WhatsApp sudah benar.', 
      settings 
    });
  }

  if (!device) {
    logger.warn('[Login] Login dilanjutkan tanpa data ONU (device tidak ditemukan).');
  }

  // --- OTP LOGIC --- (Hanya jika perangkat ditemukan)
  if (settings.login_otp_enabled) {
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const expiry = Date.now() + 5 * 60 * 1000; // 5 menit
    
    // Simpan ke session sementara
    req.session.pending_login = {
      phone: phone,
      effectiveTag: effectiveTag,
      otp: otp,
      expiry: expiry
    };

    logger.info('[Login] OTP dibuat.');

    // Kirim via WhatsApp
    if (settings.whatsapp_enabled) {
      try {
        const ready = await whatsappGateway.ensureReady(15000);
        
        if (!ready) {
          throw new Error('Sistem WhatsApp sedang tidak aktif. Silakan hubungi Admin.');
        }

        const msg = `*KODE VERIFIKASI (OTP)*\n\nKode Anda adalah: *${otp}*\n\nJangan berikan kode ini kepada siapapun. Kode berlaku selama 5 menit.`;
        const sent = await whatsappGateway.sendText(phone, msg);
        
        if (!sent) {
          throw new Error('Gagal mengirim kode OTP melalui WhatsApp. Pastikan nomor Anda terdaftar di WhatsApp.');
        }

        logger.info('[Login] OTP dikirim via WhatsApp.');
      } catch (e) {
        logger.error(`[Login] Gagal kirim OTP via WhatsApp: ${e.message}`);
        return res.render('login', { error: e.message, settings });
      }
    }

    return res.redirect('/customer/login-otp');
  }

  // --- DIRECT LOGIN ---
  logger.info('[Login] Login direct berhasil.');
  req.session.phone = effectiveTag;
  return res.redirect('/customer/dashboard');
});

router.get('/login-otp', (req, res) => {
  const settings = getSettingsWithCache();
  if (!req.session.pending_login) return res.redirect('/customer/login');
  res.render('login_otp', { error: null, settings, phone: req.session.pending_login.phone });
});

router.post('/login-otp', async (req, res) => {
  const { otp } = req.body;
  const settings = getSettingsWithCache();
  const pending = req.session.pending_login;

  if (!pending) return res.redirect('/customer/login');

  if (Date.now() > pending.expiry) {
    delete req.session.pending_login;
    return res.render('login', { error: 'Kode OTP telah kadaluarsa. Silakan login kembali.', settings });
  }

  if (otp === pending.otp) {
    logger.info('[Login] OTP berhasil diverifikasi.');
    require('../services/customerLoginOtpGuard').clear(req.sessionID, pending.customerId);
    const customer = customerSvc.getCustomerById(pending.customerId);
    if (!customer) {
      delete req.session.pending_login;
      return res.render('login', { error: 'Data pelanggan tidak ditemukan. Silakan login kembali.', settings });
    }

    req.session.phone = pending.effectiveTag;
    req.session.customerId = Number(customer.id);
    keepCustomerSessionPersistent(req);
    req.session.genieSyncPending = true;
    req.session.genieSyncStartedAt = Date.now();
    await primePortalDeviceCache(req, pending.effectiveTag);
    delete req.session.pending_login;
    return req.session.save(() => {
      return res.redirect('/customer/dashboard');
    });
  } else {
    require('../services/securityWatchdogService').recordLogin(req);
    return res.render('login_otp', { error: 'Kode OTP salah. Silakan coba lagi.', settings, phone: pending.phone });
  }
});

// Pelanggan nonaktif / terisolir tetap boleh masuk portal untuk melihat tagihan dan melakukan pembayaran.
router.use((req, res, next) => {
  next();
});

router.post('/package/renew', (req,res) => {
  const customer=getSessionCustomer(req);
  if(!customer)return res.redirect('/customer/login');
  try {
    require('../services/prepaidPackageService').createOrder(customer.id);
  } catch(error) {
    req.session._msg={type:'danger',text:error.message};
  }
  return res.redirect('/customer/dashboard');
});

router.get('/subscription', (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');
  const customer = customerSvc.getCustomerById(profile.id);
  if (!customer) return res.sendStatus(404);
  res.set('Cache-Control', 'private, no-store');
  return res.render('customer_registration_form', { customer, settings:getSettingsWithCache(), requestStatus:null, requestId:null,
    pdfUrl:'/customer/subscription/download', backUrl:'/customer/dashboard', terms:registrationTerms, customerView:true });
});

router.get('/subscription/download', (req, res, next) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');
  const customer = customerSvc.getCustomerById(profile.id);
  if (!customer) return res.sendStatus(404);
  return require('../services/customerRegistrationPdfService').sendPdf(res, { customer, settings:getSettingsWithCache() }, next);
});

router.get('/invoices/:id/print', (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  const invoice = billingSvc.getInvoiceById(req.params.id);
  if (!invoice) return res.status(404).send('Invoice tidak ditemukan');
  if (Number(invoice.customer_id) !== Number(profile.id)) return res.status(403).send('Invoice tidak valid untuk akun ini');

  const customer = customerSvc.getCustomerById(invoice.customer_id) || profile;
  const settings = getSettingsWithCache();
  const printStyle = String(req.query.style || 'a4').toLowerCase() === 'receipt' ? 'receipt' : 'a4';

  return res.render('admin/print_invoice', {
    invoice,
    customer,
    company: settings.company_header || 'SICKAS',
    settings,
    printStyle,
    viewerRole: 'customer',
    printBasePath: `/customer/invoices/${invoice.id}/print`
  });
});

router.get('/invoices/:id/download', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');
  if (String(req.query.format || 'pdf').trim().toLowerCase() !== 'pdf') {
    return res.status(400).send('Format dokumen tidak didukung');
  }

  const invoice = billingSvc.getInvoiceById(req.params.id);
  if (!invoice) return res.status(404).send('Invoice tidak ditemukan');
  if (Number(invoice.customer_id) !== Number(profile.id)) {
    return res.status(403).send('Invoice tidak valid untuk akun ini');
  }

  try {
    const customer = customerSvc.getCustomerById(invoice.customer_id) || profile;
    const settings = getSettingsWithCache();
    const pdf = await invoicePdfSvc.createInvoicePdf({ invoice, customer, settings });
    const filename = invoicePdfSvc.buildInvoicePdfFilename(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    return res.end(pdf);
  } catch (error) {
    logger.error(`[Invoice PDF] Gagal membuat INV-${invoice.id}: ${error.message}`);
    return res.status(500).send('Invoice PDF belum dapat dibuat. Silakan coba kembali.');
  }
});

router.get('/public/invoices/:id/print', (req, res) => {
  const settings = getSettingsWithCache();
  const secret = String(settings.session_secret || '').trim();
  const payload = verifyPublicToken(req.query.t, secret);
  const invoiceId = Number(req.params.id || 0);
  if (!payload || Number(payload.invoiceId || 0) !== invoiceId) {
    return res.status(403).send('Link invoice tidak valid atau sudah kedaluwarsa');
  }

  const invoice = billingSvc.getInvoiceById(invoiceId);
  if (!invoice) return res.status(404).send('Invoice tidak ditemukan');
  if (Number(payload.customerId || 0) !== Number(invoice.customer_id || 0)) {
    return res.status(403).send('Invoice tidak valid');
  }

  const customer = customerSvc.getCustomerById(invoice.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');
  const payloadLookup = String(payload.lookup || '').trim();
  const allowedLookups = new Set([
    resolveCustomerLookup(customer),
    customer.customer_code,
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.hotspot_username,
    customer.phone,
    customer.id,
    customer.customer_id
  ].map((item) => String(item || '').trim()).filter(Boolean));
  if (payloadLookup && !allowedLookups.has(payloadLookup)) {
    return res.status(403).send('Data invoice tidak cocok');
  }

  const printStyle = String(req.query.style || 'a4').toLowerCase() === 'receipt' ? 'receipt' : 'a4';
  return res.render('admin/print_invoice', {
    invoice,
    customer,
    company: settings.company_header || 'SICKAS',
    settings,
    printStyle,
    viewerRole: 'public',
    printBasePath: `${req.path}?t=${encodeURIComponent(String(req.query.t || ''))}`
  });
});

router.get('/i/:code', (req, res) => {
  const settings = getSettingsWithCache();
  const secret = String(settings.session_secret || '').trim();
  const parsed = parsePublicInvoiceCode(req.params.code, secret);
  if (!parsed || !Number(parsed.invoiceId || 0)) {
    return res.status(403).send('Link invoice tidak valid atau sudah kedaluwarsa');
  }

  const invoice = billingSvc.getInvoiceById(parsed.invoiceId);
  if (!invoice) return res.status(404).send('Invoice tidak ditemukan');

  const customer = customerSvc.getCustomerById(invoice.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const verified = parsePublicInvoiceCode(req.params.code, secret, invoice.customer_id);
  if (!verified) {
    return res.status(403).send('Link invoice tidak valid atau sudah kedaluwarsa');
  }

  const printStyle = String(req.query.style || 'a4').toLowerCase() === 'receipt' ? 'receipt' : 'a4';
  return res.render('admin/print_invoice', {
    invoice,
    customer,
    company: settings.company_header || 'SICKAS',
    settings,
    printStyle,
    viewerRole: 'public',
    printBasePath: req.path
  });
});

function renderPublicShortInvoice(req, res, code) {
  const settings = getSettingsWithCache();
  const secret = String(settings.session_secret || '').trim();
  const parsed = parseShortInvoiceCheckCode(code, secret);
  if (!parsed || !Number(parsed.invoiceId || 0)) {
    return res.status(403).send('Link invoice tidak valid');
  }

  const invoice = billingSvc.getInvoiceById(parsed.invoiceId);
  if (!invoice) return res.status(404).send('Invoice tidak ditemukan');
  if (Number(invoice.customer_id || 0) !== Number(parsed.customerId || 0)) {
    return res.status(403).send('Invoice tidak valid');
  }

  const customer = customerSvc.getCustomerById(invoice.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const printStyle = String(req.query.style || 'a4').toLowerCase() === 'receipt' ? 'receipt' : 'a4';
  return res.render('admin/print_invoice', {
    invoice,
    customer,
    company: settings.company_header || 'SICKAS',
    settings,
    printStyle,
    viewerRole: 'public',
    printBasePath: req.path
  });
}

function redirectPublicShortInvoiceBilling(req, res, code) {
  const settings = getSettingsWithCache();
  const secret = String(settings.session_secret || '').trim();
  const parsed = parseShortInvoiceCheckCode(code, secret);
  if (!parsed || !Number(parsed.invoiceId || 0)) {
    return res.redirect('/customer/check-billing?err=' + encodeURIComponent('Link tagihan tidak valid.'));
  }

  const invoice = billingSvc.getInvoiceById(parsed.invoiceId);
  if (!invoice) {
    return res.redirect('/customer/check-billing?err=' + encodeURIComponent('Tagihan tidak ditemukan.'));
  }

  const customer = customerSvc.getCustomerById(invoice.customer_id);
  if (!customer || Number(customer.id || 0) !== Number(parsed.customerId || 0)) {
    return res.redirect('/customer/check-billing?err=' + encodeURIComponent('Data tagihan tidak valid.'));
  }

  const lookup = resolveCustomerLookup(customer);
  const token = signPublicToken({
    invoiceId: Number(invoice.id),
    customerId: Number(invoice.customer_id),
    lookup,
    exp: Date.now() + 15 * 60 * 1000
  }, secret);

  return res.redirect(`/customer/check-billing?t=${encodeURIComponent(token)}`);
}

router.get(/^\/inv(\d+[a-f0-9]{8})\/print$/i, (req, res) => {
  return renderPublicShortInvoice(req, res, req.params[0]);
});

router.get(/^\/inv\/(\d+[a-f0-9]{8})\/print$/i, (req, res) => {
  return renderPublicShortInvoice(req, res, req.params[0]);
});

router.get(/^\/inv(\d+[a-f0-9]{8})$/i, (req, res) => {
  return redirectPublicShortInvoiceBilling(req, res, req.params[0]);
});

router.get(/^\/inv\/(\d+[a-f0-9]{8})$/i, (req, res) => {
  return redirectPublicShortInvoiceBilling(req, res, req.params[0]);
});

router.get('/dashboard', async (req, res) => {
  const profile = getSessionCustomer(req);
  const loginId = (req.session && req.session.phone) || resolveCustomerSessionLoginId(profile);
  if (!loginId || !profile) return res.redirect('/customer/login');
  
  // Flash message
  let msgNotif = null;
  let settingsActionNotif = null;
  let profileActionNotif = null;
  if (req.session._msg) {
    const target = String(req.session._msg.target || '').trim().toLowerCase();
    if (target === 'ssid' || target === 'password') {
      settingsActionNotif = {
        target,
        text: req.session._msg.text,
        type: req.session._msg.type || 'success'
      };
    } else if (target === 'profile') {
      profileActionNotif = {
        text: req.session._msg.text,
        type: req.session._msg.type || 'success'
      };
    } else {
      msgNotif = dashboardNotif(req.session._msg.text, req.session._msg.type);
    }
    delete req.session._msg;
  }
  
  // Migrate legacy session caches once; login and manual refresh also use this check.
  if (req.session.portalDeviceOwnerKey !== portalDeviceOwnerKey(profile)) await primePortalDeviceCache(req);
  const deviceData = getPortalDeviceCache(req);
  if (req.session) {
    req.session.genieSyncPending = false;
    if (!req.session.genieSyncLastAttemptAt) {
      req.session.genieSyncLastAttemptAt = Date.now();
    }
  }
  const routerId = profile && profile.router_id ? Number(profile.router_id) : null;
  const refreshedProfile = profile?.id ? (customerSvc.getCustomerById(profile.id) || profile) : profile;
  const cachedPppoeSnapshot = getPortalPppoeSnapshotCache(req);
  const monitoredPppoeSnapshot = getPortalPppoeMonitoringSnapshot(refreshedProfile);
  const pppoeSnapshot = monitoredPppoeSnapshot?.online && !cachedPppoeSnapshot?.online
    ? monitoredPppoeSnapshot
    : (cachedPppoeSnapshot || monitoredPppoeSnapshot);
  if (pppoeSnapshot && pppoeSnapshot === monitoredPppoeSnapshot) {
    setPortalPppoeSnapshotCache(req, pppoeSnapshot);
  }
  const dashboardCustomer = buildPortalCustomerViewModel(
    refreshedProfile || fallbackCustomer(loginId),
    deviceData || null,
    pppoeSnapshot
  );
  maybeCreatePortalOfflineAlert(refreshedProfile, dashboardCustomer);
  syncPortalSessionProfile(req, refreshedProfile, dashboardCustomer);
  
  // Data dari Billing DB (Coba cari pakai loginId atau pppoeUsername)
  let searchToken = resolveCustomerSessionLoginId(refreshedProfile) || loginId;
  if (dashboardCustomer && dashboardCustomer.pppoeUsername && hasUsableValue(dashboardCustomer.pppoeUsername)) {
    searchToken = dashboardCustomer.pppoeUsername;
  }

  let reactivationInvoiceResult = null;
  if (refreshedProfile && ['suspended', 'inactive'].includes(String(refreshedProfile.status || '').toLowerCase())) {
    try {
      reactivationInvoiceResult = billingSvc.ensurePortalReactivationInvoice(refreshedProfile.id, new Date(), {
        voidPrevious: false,
        actorName: 'Portal Pelanggan'
      });
    } catch (error) {
      logger.warn(`[Portal] Gagal menyiapkan tagihan aktivasi untuk customerId=${refreshedProfile.id}: ${error.message}`);
    }
  }

  let invoices = billingSvc.getInvoicesByAny(searchToken);
  if (reactivationInvoiceResult?.invoiceId) {
    const payableId = Number(reactivationInvoiceResult.invoiceId);
    invoices = (invoices || []).filter((invoice) => (
      String(invoice.status || '').trim().toLowerCase() !== 'unpaid' || Number(invoice.id) === payableId
    ));
  }
  if (reactivationInvoiceResult?.created && !msgNotif) {
    msgNotif = dashboardNotif('Tagihan aktivasi sudah disiapkan. Silakan lanjutkan pembayaran agar layanan bisa aktif kembali.', 'info');
  }
  
  // Ambil tiket keluhan pelanggan
  let tickets = [];
  if (refreshedProfile) {
    tickets = attachTicketMessages(ticketSvc.getTicketsByCustomerId(refreshedProfile.id));
  }

  if (routerId) {
    req.session.router_id = routerId;
  }
  const pppoeFromProfile = refreshedProfile && String(refreshedProfile.pppoe_username || '').trim();
  const pppoeFromDevice = dashboardCustomer && String(dashboardCustomer.pppoeUsername || '').trim();
  if (pppoeFromProfile) req.session.pppoe_username = pppoeFromProfile;
  else if (pppoeFromDevice) req.session.pppoe_username = pppoeFromDevice;

  const settings = getSettingsWithCache();
  let paymentChannels = await guardExternalCall(
    () => getCustomerPaymentChannels(settings),
    DASHBOARD_PAYMENT_CHANNELS_TIMEOUT_MS,
    'payment channels customer dashboard',
    getCachedCustomerPaymentChannels(settings) || []
  );

  let trafficMaxDownMbps = 10;
  let trafficMaxUpMbps = 10;
  if (refreshedProfile) {
    const downKbps = Number(refreshedProfile.speed_down || 0);
    const upKbps = Number(refreshedProfile.speed_up || 0);
    if (Number.isFinite(downKbps) && downKbps > 0) trafficMaxDownMbps = Math.max(1, Math.round(downKbps / 1000));
    if (Number.isFinite(upKbps) && upKbps > 0) trafficMaxUpMbps = Math.max(1, Math.round(upKbps / 1000));
  }

  const genieSyncWarning = null;
  const baseNotif = msgNotif || null;
  const notificationSummary = getCustomerNotificationPayload(refreshedProfile || null, { appNotif: baseNotif });
  const portalPackages = refreshedProfile
    ? customerSvc.getPortalPackages(refreshedProfile.package_id).filter((pkg) => Number(pkg.id || 0) !== Number(refreshedProfile.package_id || 0))
    : [];
  const packageChangeState = refreshedProfile ? buildPortalPackageChangeViewState(refreshedProfile) : buildPortalPackageChangeViewState(null);
  const profileChangeState = refreshedProfile ? getCustomerProfileChangeState(refreshedProfile.id) : getCustomerProfileChangeState(null);
  const latestPaymentAttempt = refreshedProfile
    ? paymentAttemptSvc.getPublicState(paymentAttemptSvc.getLatestAttemptForCustomer(refreshedProfile.id))
    : null;

  res.render('dashboard', {
    packagePeriod: getCustomerPackagePeriod(refreshedProfile || {}),
    customer: dashboardCustomer,
    profile: refreshedProfile || null,
    invoices: invoices || [],
    tickets: tickets || [],
    ticketUnreadCount: refreshedProfile ? ticketSvc.getUnreadTicketCount('customer', refreshedProfile.id) : 0,
    settings,
    paymentChannels,
    trafficMaxDownMbps,
    trafficMaxUpMbps,
    connectedUsers: sanitizePortalConnectedDevices(refreshedProfile?.id, dashboardCustomer),
    isLoggedIn: true,
    notif: baseNotif,
    settingsActionNotif,
    profileActionNotif,
    notifications: notificationSummary.items,
    notificationUnreadCount: notificationSummary.unreadCount,
    notificationCounts: notificationSummary.counts || {},
    notificationHasMore: notificationSummary.hasMore === true,
    notificationNextCursor: notificationSummary.nextCursor || null,
    portalPackages,
    packageChangeState,
    profileChangeState,
    latestPaymentAttempt,
    nativeCustomerApp: isNativeCustomerAppRequest(req)
  });
});

router.get('/api/service-summary', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.session?.phone) return res.status(401).json({ ok: false, message: 'Silakan masuk kembali.' });
  const profile = getSessionCustomer(req);
  if (!profile?.id) return res.status(404).json({ ok: false, message: 'Data pelanggan tidak ditemukan.' });
  try {
    const notice = require('../services/customerServiceNotice').getCustomerServiceNotice(db, profile);
    return res.json({ ok: true, notice });
  } catch (error) {
    logger.warn('[Portal] Informasi layanan belum dapat dibaca: ' + error.message);
    return res.status(503).json({ ok: false, message: 'Informasi layanan belum dapat diperbarui.' });
  }
});

router.get('/api/router-status', async (req, res) => {
  const sessionLoginId = req.session && req.session.phone;
  if (!sessionLoginId) {
    return res.status(401).json({ ok: false, message: 'Sesi pelanggan telah berakhir. Silakan masuk kembali.' });
  }

  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(sessionLoginId);
  if (!profile?.id) {
    return res.status(404).json({ ok: false, message: 'Data pelanggan tidak ditemukan.' });
  }

  const refreshedProfile = customerSvc.getCustomerById(profile.id) || profile;
  const username = String(refreshedProfile.pppoe_username || req.session.pppoe_username || '').trim();
  let routerId = Number(refreshedProfile.router_id || req.session.router_id || 0) || null;
  const checkedAt = new Date().toISOString();
  const cachedSnapshot = getPortalPppoeSnapshotCache(req, Number.POSITIVE_INFINITY);
  const monitoredSnapshot = getPortalPppoeMonitoringSnapshot(refreshedProfile);
  let liveSnapshot = null;

  if (username) {
    const candidateRouterIds = resolveCandidateRouterIds(
      routerId,
      [refreshedProfile.router_id, req.session.router_id],
      3
    );
    liveSnapshot = await withTimeout(
      resolvePppoeTrafficLive(username, routerId, candidateRouterIds),
      4200,
      'customer router status',
      null
    );
  }

  let internet;
  if (liveSnapshot && typeof liveSnapshot.online === 'boolean') {
    if (liveSnapshot.routerId && Number(liveSnapshot.routerId) > 0) {
      routerId = Number(liveSnapshot.routerId);
      req.session.router_id = routerId;
    }
    setPortalPppoeSnapshotCache(req, {
      username,
      online: liveSnapshot.online,
      statusText: liveSnapshot.online ? 'Online' : 'Offline',
      uptime: liveSnapshot.uptime || null
    });
    internet = {
      status: liveSnapshot.online ? 'online' : 'offline',
      label: liveSnapshot.online ? 'Internet Online' : 'Internet Offline',
      checkedAt,
      source: 'live',
      lastKnown: null
    };
  } else {
    const lastKnownSnapshot = cachedSnapshot || monitoredSnapshot || null;
    const cacheTimestamp = Number(req.session.portalPppoeSnapshotCachedAt || 0);
    const lastKnownCheckedAt = Number.isFinite(cacheTimestamp) && cacheTimestamp > 0
      ? new Date(cacheTimestamp).toISOString()
      : (lastKnownSnapshot?.monitoredAt || null);
    internet = {
      status: 'unknown',
      label: 'Internet Tidak Terpantau',
      checkedAt,
      source: username ? 'unreachable' : 'not-configured',
      lastKnown: lastKnownSnapshot
        ? {
            status: lastKnownSnapshot.online ? 'online' : 'offline',
            label: lastKnownSnapshot.online ? 'Terakhir terpantau online' : 'Terakhir terpantau offline',
            checkedAt: lastKnownCheckedAt
          }
        : null
    };
  }

  return res.json({
    ok: true,
    message: internet.status === 'unknown'
      ? 'Koneksi internet belum dapat diperiksa. Data terakhir tetap ditampilkan.'
      : 'Status router berhasil diperiksa.',
    state: {
      ...buildPortalRouterDeviceState(req, refreshedProfile),
      internet,
      reboot: getCustomerRouterRebootCooldown(refreshedProfile.id)
    }
  });
});

router.get('/api/pppoe-traffic', async (req, res) => {
  const loginId = req.session && req.session.phone;
  if (!loginId) return res.status(401).json({ ok: false, error: 'unauthorized' });

  let routerId = req.session && req.session.router_id ? Number(req.session.router_id) : null;
  let username = String((req.session && req.session.pppoe_username) || '').trim();
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(loginId);
  const getFreshUsageProfile = () => {
    if (!profile?.id) return profile;
    return customerSvc.getCustomerById(profile.id) || profile;
  };
  const getUsagePayload = (usageMeta = null) => {
    const refreshed = getFreshUsageProfile();
    const usageRow = usageMeta?.usage || null;
    const storedUploadBytes = Math.max(0, Number(usageRow?.bytes_in ?? refreshed?.bytes_in ?? 0) || 0);
    const storedDownloadBytes = Math.max(0, Number(usageRow?.bytes_out ?? refreshed?.bytes_out ?? 0) || 0);
    const usagePayload = {
      packagePeriod: getCustomerPackagePeriod(refreshed || {}, undefined, new Date(), usageMeta?.daily),
      dailyThrough: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }),
      storedUploadBytes,
      storedDownloadBytes,
      storedTotalBytes: storedUploadBytes + storedDownloadBytes,
      updatedAt: usageMeta?.updatedAt || usageRow?.updated_at || '',
      freshnessSeconds: Number.isFinite(Number(usageMeta?.freshnessSeconds)) ? Number(usageMeta.freshnessSeconds) : null,
      usageLagSeconds: Number.isFinite(Number(usageMeta?.usageLagSeconds)) ? Number(usageMeta.usageLagSeconds) : null,
      usageSource: String(usageMeta?.usageSource || 'customer_usage').trim() || 'customer_usage',
      isAuthoritative: usageMeta?.isAuthoritative !== false,
      usageWritable: Boolean(profile?.id)
    };
    usagePayload.daily = Array.isArray(usageMeta?.daily)
      ? usageMeta.daily.map((row) => ({
          date: row.usage_date,
          uploadBytes: Math.max(0, Number(row.bytes_in || 0) || 0),
          downloadBytes: Math.max(0, Number(row.bytes_out || 0) || 0),
          totalBytes: Math.max(0, Number(row.total_bytes ?? (Number(row.bytes_in || 0) + Number(row.bytes_out || 0))) || 0)
        }))
      : [];
    return {
      usage: usagePayload,
      usageBytesIn: usagePayload.storedUploadBytes,
      usageBytesOut: usagePayload.storedDownloadBytes,
      usageUploadBytes: usagePayload.storedUploadBytes,
      usageDownloadBytes: usagePayload.storedDownloadBytes,
      usageLagSeconds: usagePayload.usageLagSeconds,
      usageSource: usagePayload.usageSource,
      usageWritable: usagePayload.usageWritable
    };
  };
  const buildSafePayload = (partial = {}, usageMeta = null) => {
    const usagePayload = getUsagePayload(usageMeta);
    const live = {
      online: false,
      interface: null,
      source: 'snapshot',
      uptime: null,
      rxMbps: 0,
      txMbps: 0,
      uploadMbps: 0,
      downloadMbps: 0,
      ...(partial.live || {})
    };
    return {
      ok: true,
      available: partial.available !== undefined ? Boolean(partial.available) : true,
      username: partial.username !== undefined ? partial.username : (username || null),
      live,
      ...usagePayload,
      online: live.online,
      warmup: Boolean(live.warmup),
      iface: live.interface,
      source: live.source,
      uptime: live.uptime,
      rxMbps: live.rxMbps,
      txMbps: live.txMbps,
      uploadMbps: live.uploadMbps,
      downloadMbps: live.downloadMbps
    };
  };

  if (!username || !routerId) {
    if (!routerId && profile && profile.router_id) {
      routerId = Number(profile.router_id);
      req.session.router_id = routerId;
    }
    if (!username) {
      const pppoeFromProfile = profile && String(profile.pppoe_username || '').trim();
      if (pppoeFromProfile) {
        username = pppoeFromProfile;
        req.session.pppoe_username = username;
      } else if (/[a-zA-Z]/.test(String(loginId))) {
        username = String(loginId).trim();
      }
    }
  }

  if (!username) {
    const usageMeta = profile?.id ? usageSvc.getUsageSnapshotMeta(profile.id, new Date()) : null;
    return res.json(buildSafePayload({ available: false, username: null }, usageMeta));
  }
  try {
    const sessionProfile = profile || findCustomerProfileByLoginId(loginId);
    const candidateRouterIds = resolveCandidateRouterIds(
      routerId,
      [sessionProfile?.router_id, req.session?.router_id],
      3
    );
    const live = await withTimeout(
      resolvePppoeTrafficLive(username, routerId, candidateRouterIds),
      4200,
      'customer portal pppoe traffic',
      null
    );

    if (live?.routerId && Number(live.routerId) > 0) {
      routerId = Number(live.routerId);
      req.session.router_id = routerId;
    }

    if (!live) {
      const cachedSnapshot = getPortalPppoeSnapshotCache(req);
      const usageMeta = profile?.id ? usageSvc.getUsageSnapshotMeta(profile.id, new Date()) : null;
      if (cachedSnapshot) {
        return res.json(buildSafePayload({
          username,
          live: {
            online: Boolean(cachedSnapshot.online),
            interface: cachedSnapshot.interface || null,
            source: 'snapshot-cache',
            uptime: cachedSnapshot.uptime || null
          }
        }, usageMeta));
      }
      return res.json(buildSafePayload({
        username,
        available: true,
        live: {
          online: false,
          source: 'fallback'
        }
      }, usageMeta));
    }

    if (!live.online) {
      setPortalPppoeSnapshotCache(req, {
        username,
        online: false,
        statusText: 'Offline'
      });
      const usageMeta = profile?.id ? usageSvc.getUsageSnapshotMeta(profile.id, new Date()) : null;
      return res.json(buildSafePayload({
        username,
        live: {
          online: false,
          source: live.source || 'ppp-active'
        }
      }, usageMeta));
    }

    let usageMeta = profile?.id ? usageSvc.getUsageSnapshotMeta(profile.id, new Date()) : null;
    if (profile?.id && ((Number(live.bytesIn || 0) > 0) || (Number(live.bytesOut || 0) > 0))) {
      const syncResult = usageSvc.syncUsageTotalsSemiLive(
        profile.id,
        Number(live.bytesIn || 0) || 0,
        Number(live.bytesOut || 0) || 0,
        new Date(),
        {
          sessionId: live.sessionId || '',
          uptime: live.uptime || '',
          source: live.source || 'portal-pppoe-traffic'
        }
      );
      usageMeta = syncResult?.usageMeta || usageSvc.getUsageSnapshotMeta(profile.id, new Date());
    }
    setPortalPppoeSnapshotCache(req, {
      username,
      interface: live.iface || null,
      uptime: live.uptime || null,
      online: true,
      statusText: 'Online',
      bytesIn: Number(live.bytesIn || 0) || 0,
      bytesOut: Number(live.bytesOut || 0) || 0
    });

    return res.json(buildSafePayload({
      username,
      live: {
        online: true,
        interface: live.iface || null,
        source: live.source || 'ppp-active',
        uptime: live.uptime || null,
        bytesIn: Number(live.bytesIn || 0) || 0,
        bytesOut: Number(live.bytesOut || 0) || 0,
        rxMbps: Number(live.rxMbps || 0) || 0,
        txMbps: Number(live.txMbps || 0) || 0,
        uploadMbps: Number(live.rxMbps || 0) || 0,
        downloadMbps: Number(live.txMbps || 0) || 0
      }
    }, usageMeta));
  } catch (e) {
    const cachedSnapshot = getPortalPppoeSnapshotCache(req);
    const usageMeta = profile?.id ? usageSvc.getUsageSnapshotMeta(profile.id, new Date()) : null;
    return res.json(buildSafePayload({
      username,
      live: {
        online: Boolean(cachedSnapshot?.online),
        interface: cachedSnapshot?.interface || null,
        source: cachedSnapshot ? 'snapshot-cache' : 'fallback-error',
        uptime: cachedSnapshot?.uptime || null
      }
    }, usageMeta));
  }
});

// A cached modem record is not proof that it can accept WiFi changes now.
router.post('/wifi-connection', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.session?.phone) return res.status(401).json({ connected: false, message: 'Sesi berakhir. Silakan masuk kembali.' });
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(req.session.phone);
  const previousVerification = hasVerifiedWifiConnection(req, profile) ? req.session.wifiConnectionVerified : null;
  req.session.wifiConnectionVerified = null;
  if (!profile?.id) return res.status(404).json({ connected: false, message: 'Data pelanggan belum ditemukan. Hubungi admin.' });
  if (isPortalServiceActionRestricted(profile)) return res.status(403).json({ connected: false, message: 'Pengaturan WiFi belum tersedia saat layanan tidak aktif. Hubungi admin.' });
  try {
    // Follow an accepted request without creating another modem task.
    const result = previousVerification
      ? { ok: true, confirmed: true }
      : req.body?.checkOnly === '1'
      ? await portalAcs.inspect(profile, 'refresh')
      : await portalAcs.submit(profile, 'refresh', null, getPortalCustomerActor(req, profile));
    if (result?.unavailable) return res.status(404).json({ connected: false, unavailable: true, message: 'Modem belum terdaftar untuk pengaturan WiFi di aplikasi. Hubungi admin untuk mengaktifkannya.' });
    if (result?.pending) return res.status(202).json({ connected: false, pending: true, message: 'Menunggu respons modem. Permintaan sudah diterima; tidak perlu menekan berulang kali.' });
    if (!result?.ok || !result.confirmed) return res.status(503).json({ connected: false, message: result?.message || 'Koneksi modem belum dapat diperiksa. Coba lagi atau hubungi admin.' });
    const wifiRead = await portalAcs.read(profile);
    if (!wifiRead.ok) return res.status(409).json({ connected: false, message: wifiRead.message });
    const deviceData = customerDevice.mapDeviceData(wifiRead.device, profile.pppoe_username || '');
    if (!deviceData) return res.status(503).json({ connected: false, message: 'Data modem belum dapat dibaca. Coba lagi nanti atau hubungi admin.' });
    setPortalDeviceCache(req, deviceData);
    const expiresAt = previousVerification ? previousVerification.expiresAt : Date.now() + 300000;
    req.session.wifiConnectionVerified = { customerId: Number(profile.id), expiresAt };
    return res.json({ connected: true, expiresAt, serverNow: Date.now(), networks: portalAcs.networks(wifiRead.device), state: buildPortalRouterDeviceState(req, profile, deviceData) });
  } catch {
    return res.status(503).json({ connected: false, message: 'Koneksi modem belum dapat diperiksa. Coba lagi nanti atau hubungi admin.' });
  }
});

function hasVerifiedWifiConnection(req, profile) {
  const verified = req.session?.wifiConnectionVerified;
  return Number(verified?.customerId) === Number(profile?.id) && Number(verified?.expiresAt) > Date.now();
}

router.post('/change-ssid', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) {
    if (isAjaxRequest(req)) return res.status(401).json({ ok: false, message: 'Sesi pelanggan telah berakhir.' });
    return res.redirect('/customer/login');
  }
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(phone);
  if (isPortalServiceActionRestricted(profile)) {
    if (isAjaxRequest(req)) {
      return res.status(403).json({
        ok: false,
        message: 'Nama WiFi tidak dapat diubah karena layanan sedang isolir atau nonaktif.',
        state: buildPortalRouterDeviceState(req, profile)
      });
    }
    return blockInactiveServiceAction(req, res, 'Ubah nama WiFi');
  }
  const ssid = String(req.body.ssid || '').trim();
  const ssidBytes = Buffer.byteLength(ssid, 'utf8');
  if (!ssid || ssidBytes > 32 || /[\u0000-\u001f\u007f]/.test(ssid)) {
    return respondPortalRouterAction(req, res, {
      ok: false,
      message: 'Nama WiFi wajib 1-32 byte dan tidak boleh berisi karakter kontrol.',
      state: buildPortalRouterDeviceState(req, profile)
    }, { statusCode: 400, target: 'ssid' });
  }

  if (!profile?.id) return respondPortalRouterAction(req, res, { ok: false, message: 'Data pelanggan tidak ditemukan.' }, { statusCode: 404 });
  if (!hasVerifiedWifiConnection(req, profile)) return respondPortalRouterAction(req, res, { ok: false, message: 'Hubungkan ulang ke modem sebelum menyimpan pengaturan WiFi.' }, { statusCode: 409 });
  const result = await portalAcs.submit(profile, 'ssid', ssid, { ...getPortalCustomerActor(req, profile), wifiNetwork: String(req.body.wifi_network || '').trim() });
  if (result.confirmed && !result.duplicate) patchPortalDeviceCache(req, { ssid });
  return respondPortalRouterAction(req, res, {
    ...result,
    state: buildPortalRouterDeviceState(req, profile)
  }, { statusCode: result.ok ? 200 : 409, target: 'ssid' });
});

router.post('/refresh-device', async (req, res) => {
  const loginId = req.session && req.session.phone;
  if (!loginId) {
    if (isAjaxRequest(req)) return res.status(401).json({ ok: false, message: 'Sesi pelanggan telah berakhir.' });
    return res.redirect('/customer/login');
  }
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(loginId);
  if (!profile) {
    if (isAjaxRequest(req)) return res.status(404).json({ ok: false, message: 'Data pelanggan tidak ditemukan.' });
    return res.redirect('/customer/login');
  }

  const acsSync = await portalAcs.submit(profile, 'refresh', null, getPortalCustomerActor(req, profile));
  const deviceData = await primePortalDeviceCache(req, null, { maxWaitMs: 6000 });
  const passwordSync = await syncPendingPortalWifiPassword(req, profile);
  const refreshedProfile = customerSvc.getCustomerById(profile.id) || profile;
  const ssidSync = await portalAcs.inspect(profile, 'ssid');
  const ok = Boolean(deviceData) && acsSync.ok;
  const message = passwordSync.pending ? passwordSync.message : ssidSync?.pending ? ssidSync.message
    : acsSync.message || (ok ? 'Data terakhir modem ditampilkan.' : 'Data modem belum dapat diperbarui. Hubungi admin.');

  return respondPortalRouterAction(req, res, {
    ok,
    message,
    pending: Boolean(acsSync.pending || passwordSync.pending || ssidSync?.pending),
    state: buildPortalRouterDeviceState(req, refreshedProfile, deviceData)
  }, { statusCode: ok ? 200 : 503, target: 'password' });
});

// Retired endpoint: cached clients must never submit an ACS access-control write.
router.post('/device-access', (req, res) => res.status(410).json({ ok: false, message: 'Fitur blokir perangkat sudah dihapus. Daftar perangkat hanya untuk informasi.' }));

router.get('/wifi/last-password', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const profile = getSessionCustomer(req);
  if (!req.session?.phone || !profile?.id) return res.status(401).json({ message: 'Silakan login kembali.' });
  try {
    const result = await portalAcs.lastPassword(profile, String(req.query.network || '').trim());
    return res.json(result);
  } catch (_) {
    return res.status(409).json({ message: 'Sandi tersimpan belum dapat dibuka. Periksa koneksi modem atau hubungi admin.' });
  }
});

router.post('/change-password', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) {
    if (isAjaxRequest(req)) return res.status(401).json({ ok: false, message: 'Sesi pelanggan telah berakhir.' });
    return res.redirect('/customer/login');
  }
  const password = String(req.body.password || '');
  const passwordConfirm = String(req.body.password_confirm || '');
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(phone);
  if (isPortalServiceActionRestricted(profile)) {
    if (isAjaxRequest(req)) {
      return res.status(403).json({
        ok: false,
        message: 'Password WiFi tidak dapat diubah karena layanan sedang isolir atau nonaktif.',
        state: buildPortalRouterDeviceState(req, profile)
      });
    }
    return blockInactiveServiceAction(req, res, 'Ubah password WiFi');
  }
  const passwordLength = Buffer.byteLength(password, 'utf8');
  if (passwordLength < 8 || passwordLength > 63 || /[^\x20-\x7e]/.test(password) || password !== password.trim()) {
    return respondPortalRouterAction(req, res, {
      ok: false,
      message: 'Password WiFi wajib 8-63 karakter huruf, angka, atau simbol; tanpa spasi di awal/akhir.',
      state: buildPortalRouterDeviceState(req, profile)
    }, { statusCode: 400, target: 'password' });
  }
  if (Object.prototype.hasOwnProperty.call(req.body, 'password_confirm') && password !== passwordConfirm) {
    return respondPortalRouterAction(req, res, {
      ok: false,
      message: 'Konfirmasi password WiFi tidak sama.',
      state: buildPortalRouterDeviceState(req, profile)
    }, { statusCode: 400, target: 'password' });
  }

  if (!profile?.id) return respondPortalRouterAction(req, res, { ok: false, message: 'Data pelanggan tidak ditemukan.' }, { statusCode: 404 });
  if (!hasVerifiedWifiConnection(req, profile)) return respondPortalRouterAction(req, res, { ok: false, message: 'Hubungkan ulang ke modem sebelum menyimpan pengaturan WiFi.' }, { statusCode: 409 });
  const result = await portalAcs.submit(profile, 'password', password, { ...getPortalCustomerActor(req, profile), wifiNetwork: String(req.body.wifi_network || '').trim() });
  if (result.ok && !result.duplicate && !req.body.wifi_network) {
    customerSvc.updateCustomerWifiPasswordState(profile.id, {
      password, status: result.confirmed ? 'synced' : 'pending', message: result.message
    });
    customerSvc.addPortalNotification(profile.id, {
      kind: 'password', tab: 'settings',
      title: result.confirmed ? 'Password WiFi diperbarui' : 'Perubahan WiFi menunggu modem',
      body: result.message
    }, { dedupeWindowMs: 60 * 1000 });
  }
  if (result.duplicate && result.confirmed && !req.body.wifi_network) {
    customerSvc.updateCustomerWifiPasswordState(profile.id, { status: 'synced', message: result.message });
  }
  const refreshedProfile = customerSvc.getCustomerById(profile.id) || profile;
  return respondPortalRouterAction(req, res, {
    ...result, state: buildPortalRouterDeviceState(req, refreshedProfile)
  }, { statusCode: result.ok ? 200 : 409, target: 'password' });
});

router.post('/reboot', async (req, res) => {
  const phone = req.session && req.session.phone;
  if (!phone) {
    if (isAjaxRequest(req)) return res.status(401).json({ ok: false, message: 'Sesi pelanggan telah berakhir.' });
    return res.redirect('/customer/login');
  }
  const profile = getSessionCustomer(req) || findCustomerProfileByLoginId(phone);
  if (isPortalServiceActionRestricted(profile)) {
    if (isAjaxRequest(req)) {
      return res.status(403).json({
        ok: false,
        message: 'Perangkat tidak dapat direboot karena layanan sedang isolir atau nonaktif.',
        state: buildPortalRouterDeviceState(req, profile)
      });
    }
    return blockInactiveServiceAction(req, res, 'Reboot perangkat');
  }
  const cooldown = getCustomerRouterRebootCooldown(profile?.id);
  if (cooldown.active) {
    return respondPortalRouterAction(req, res, {
      ok: false,
      message: `Reboot baru dapat dicoba lagi dalam ${cooldown.retryAfter} detik.`,
      retryAfter: cooldown.retryAfter,
      state: { reboot: cooldown }
    }, { statusCode: 429 });
  }

  if (!profile?.id) return respondPortalRouterAction(req, res, { ok: false, message: 'Data pelanggan tidak ditemukan.' }, { statusCode: 404 });
  const result = await portalAcs.submit(profile, 'reboot', null, getPortalCustomerActor(req, profile));
  if (result.ok && profile?.id) customerRouterRebootStore.set(Number(profile.id), Date.now());
  const nextCooldown = getCustomerRouterRebootCooldown(profile?.id);
  return respondPortalRouterAction(req, res, {
    ...result,
    message: result.message || (result.ok
      ? 'Perintah reboot terkirim. Tunggu beberapa menit hingga perangkat online.'
      : 'Gagal mengirim perintah reboot.'),
    retryAfter: nextCooldown.retryAfter,
    state: { reboot: nextCooldown }
  }, { statusCode: result.ok ? 200 : 503 });
});

// Device ownership is maintained by staff, never by a customer-supplied tag.
router.post('/change-tag', (req, res) => respondPortalRouterAction(req, res, {
  ok: false, message: 'Perubahan identitas modem dibantu admin. Silakan gunakan Chat bantuan.'
}, { statusCode: 410 }));

router.post('/profile/change', async (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) throw new Error('Sesi pelanggan tidak ditemukan');

    const rawNik = String(req.body?.nik || '').trim();
    if (rawNik && !/^[0-9A-Za-z]{1,32}$/.test(rawNik)) {
      throw new Error('NIK hanya boleh berisi angka atau huruf, maksimal 32 karakter');
    }
    const requested = normalizeCustomerProfileChangeInput(req.body || {});
    if (!requested.name) throw new Error('Nama tidak boleh kosong');
    if (!requested.phone || requested.phone.length < 10 || requested.phone.length > 15) {
      throw new Error('Nomor HP tidak valid. Gunakan 10 sampai 15 digit');
    }
    if (!requested.address) throw new Error('Alamat tidak boleh kosong');

    const current = {
      name: String(profile.name || '').trim(),
      phone: normalizePhoneDigits(profile.phone || ''),
      nik: String(profile.nik || '').trim(),
      address: String(profile.address || '').trim()
    };
    const changed = current.name !== requested.name
      || current.phone !== requested.phone
      || current.nik !== requested.nik
      || current.address !== requested.address;
    if (!changed) throw new Error('Tidak ada data yang berubah');

    if (current.phone !== requested.phone) {
      const existingPhone = db.prepare('SELECT id, name FROM customers WHERE phone = ? AND id != ? LIMIT 1').get(requested.phone, profile.id);
      if (existingPhone) throw new Error(`Nomor HP sudah dipakai pelanggan lain: ${existingPhone.name}`);
    }

    const pending = db.prepare(`
      SELECT id
      FROM customer_profile_change_requests
      WHERE customer_id = ? AND status = 'pending'
      ORDER BY id DESC
      LIMIT 1
    `).get(profile.id);
    if (pending) throw new Error('Masih ada pengajuan profil yang menunggu approval admin');

    const result = db.prepare(`
      INSERT INTO customer_profile_change_requests (
        customer_id, current_name, current_phone, current_address, current_nik,
        requested_name, requested_phone, requested_address, requested_nik,
        status, request_note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      profile.id,
      current.name,
      current.phone,
      current.address,
      current.nik,
      requested.name,
      requested.phone,
      requested.address,
      requested.nik,
      String(req.body.note || '').trim().slice(0, 240)
    );

    customerSvc.addPortalNotification(profile.id, {
      kind: 'profile',
      tab: 'profile',
      title: 'Perubahan profil diajukan',
      body: 'Data profil baru sudah dikirim dan menunggu approval admin.'
    }, { dedupeWindowMs: 60 * 1000 });

    const requestId = Number(result.lastInsertRowid || 0) || '-';
    setImmediate(() => {
      notifyApprovalRequired({
        type: 'profile_change_request',
        title: 'Approval Perubahan Profil',
        requester: profile.name || profile.phone || `Pelanggan #${profile.id}`,
        subject: `Perubahan profil ${profile.name || profile.phone || profile.id}`,
        detail: `Request #${requestId} - nama/no HP/NIK/alamat`,
        targetUrl: '/admin/customer-requests?status=pending'
      }).catch((error) => logger.warn(`[ProfileApproval] Gagal kirim notif admin: ${error.message || String(error)}`));
    });

    req.session._msg = { type: 'success', text: 'Pengajuan perubahan profil dikirim.', target: 'profile' };
  } catch (error) {
    req.session._msg = { type: 'danger', text: error.message || 'Gagal mengajukan perubahan profil.', target: 'profile' };
  }
  return res.redirect('/customer/dashboard#profile');
});

router.post('/packages/change', async (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) throw new Error('Sesi pelanggan tidak ditemukan');
    if (isPortalServiceActionRestricted(profile)) {
      return blockInactiveServiceAction(req, res, 'Perubahan paket', 'packages');
    }
    const rateLimit = checkPackageChangeRateLimit(req, profile.id);
    if (!rateLimit.allowed) {
      throw new Error(`Terlalu sering mencoba mengajukan perubahan paket. Silakan coba lagi setelah ${rateLimit.retryAt.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}.`);
    }

    const targetPackageId = Number(req.body.package_id || 0);
    const createdRequest = packageChangeSvc.createRequest(profile.id, targetPackageId, {
      requestSource: 'portal',
      requestNote: ''
    });
    const isDowngrade = String(createdRequest.change_kind || '') === 'downgrade';
    const targetName = createdRequest.target_package_name || 'paket baru';
    const nextStep = isDowngrade
      ? `Jika disetujui, paket baru akan mulai berlaku pada siklus tagihan berikutnya (${createdRequest.effective_at ? new Date(createdRequest.effective_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' }) : 'jadwal berikutnya'}).`
      : 'Jika disetujui admin, paket baru bisa langsung diproses dan profil internet Anda ikut menyesuaikan.';

    req.session._msg = {
      type: 'success',
      text: `Pengajuan perubahan paket ke ${targetName} sudah dikirim. ${nextStep}`
    };

    setImmediate(() => {
      notifyApprovalRequired({
        type: 'package_change_request',
        title: 'Approval Pindah Paket',
        requester: profile.name || profile.phone || `Pelanggan #${profile.id}`,
        subject: `${profile.name || 'Pelanggan'} ke ${targetName}`,
        detail: `Request #${Number(createdRequest.id || 0) || '-'}${createdRequest.current_package_name ? ` dari ${createdRequest.current_package_name}` : ''}`,
        targetUrl: '/admin/customer-requests?status=pending'
      }).catch((error) => logger.warn(`[PackageApproval] Gagal kirim notif admin: ${error.message || String(error)}`));
    });
  } catch (error) {
    req.session._msg = { type: 'danger', text: 'Gagal mengubah paket: ' + (error.message || 'Terjadi kesalahan') };
  }
  return res.redirect('/customer/dashboard#packages');
});

router.post('/notifications/read', (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) return res.status(401).json({ ok: false, error: 'unauthorized' });
    customerSvc.markPortalNotificationsSeen(profile.id);
    return res.json({ ok: true });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'failed' });
  }
});

router.post('/notifications/:id/read', (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const notificationId = Number(req.params.id || 0);
    const result = customerSvc.markPortalNotificationRead(profile.id, notificationId);
    if (!result?.changes) return res.status(404).json({ ok: false, error: 'Pesan tidak ditemukan.' });
    return res.json({ ok: true });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'failed' });
  }
});

router.post('/notifications/:id/delete', (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const notificationId = Number(req.params.id || 0);
    customerSvc.deletePortalNotification(profile.id, notificationId);
    const wantsJson = String(req.headers['x-requested-with'] || '').toLowerCase() === 'fetch'
      || String(req.headers.accept || '').includes('application/json');
    if (wantsJson) return res.json({ ok: true });
    return res.redirect('/customer/dashboard#notifications');
  } catch (error) {
    const wantsJson = String(req.headers['x-requested-with'] || '').toLowerCase() === 'fetch'
      || String(req.headers.accept || '').includes('application/json');
    if (wantsJson) return res.status(500).json({ ok: false, error: error.message || 'failed' });
    req.session._msg = { type: 'danger', text: error.message || 'Gagal menghapus pesan.', target: 'profile' };
    return res.redirect('/customer/dashboard#profile');
  }
});

router.get('/api/notifications', (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const inbox = customerMessageSvc.listCustomerMessages(profile.id, {
      filter: req.query.filter,
      kind: req.query.kind,
      cursor: req.query.cursor,
      limit: req.query.limit || 20
    });
    const items = inbox.items.map((item) => ({
      ...enrichPortalNotification(item),
      unread: item.unread === true,
      readAt: item.read_at || null
    }));
    return res.json({
      ok: true,
      items,
      unreadCount: inbox.unreadCount,
      counts: inbox.counts,
      hasMore: inbox.hasMore,
      nextCursor: inbox.nextCursor
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'failed' });
  }
});

router.get('/api/notifications/:id', (req, res) => {
  try {
    const profile = getSessionCustomer(req);
    if (!profile || !profile.id) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const item = customerMessageSvc.getCustomerMessage(profile.id, req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: 'Pesan tidak ditemukan.' });
    return res.json({
      ok: true,
      item: {
        ...enrichPortalNotification(item),
        unread: item.unread === true,
        readAt: item.read_at || null
      }
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || 'failed' });
  }
});

router.post('/logout', (req, res) => {
  const isNativeCustomerApp = isNativeCustomerAppRequest(req);
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect(isNativeCustomerApp ? '/customer/login?native_logout=1' : '/customer/login');
  });
});

router.post('/public/payment/create/:invoiceId', async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = settings.session_secret || '';
  const currentToken = String(req.body.token || '').trim();
  const payload = verifyPublicToken(currentToken, secret);

  const redirectBack = (lookup, err, info, token = currentToken) => {
    const t = token ? `t=${encodeURIComponent(String(token))}` : '';
    const q = lookup ? `q=${encodeURIComponent(String(lookup))}` : '';
    const e = err ? `err=${encodeURIComponent(String(err))}` : '';
    const i = info ? `info=${encodeURIComponent(String(info))}` : '';
    const qs = [t, q, e, i].filter(Boolean).join('&');
    return res.redirect(`/customer/check-billing${qs ? `?${qs}` : ''}`);
  };

  if (!payload) {
    return redirectBack('', 'Link pembayaran tidak valid atau sudah kadaluarsa.', '', '');
  }

  const requestedPaymentId = String(req.params.invoiceId || '').trim().toLowerCase();
  const isBulkPayment = requestedPaymentId === 'bulk' || requestedPaymentId === 'all' || requestedPaymentId === 'semua';
  if (!isBulkPayment && String(req.params.invoiceId) !== String(payload.invoiceId)) {
    return redirectBack(payload.lookup, 'Link pembayaran tidak valid.');
  }
  if (isBulkPayment && !normalizeInvoiceIdList(payload.invoiceIds).length) {
    return redirectBack(payload.lookup, 'Link pembayaran gabungan tidak valid.');
  }

  const tosChecked = req.body.tos === 'on' || req.body.tos === '1' || req.body.tos === true || req.body.tos === 'true';
  if (!tosChecked) {
    return redirectBack(payload.lookup, 'Harap centang persetujuan Syarat & Ketentuan (TOS) untuk melanjutkan.');
  }

  try {
    const payloadCustomerId = Number(payload.customerId || 0);
    const payloadInvoiceIds = normalizeInvoiceIdList(payload.invoiceIds);
    let invoicesToPay = [];
    if (isBulkPayment) {
      invoicesToPay = sortInvoicesForBulkPayment(payloadInvoiceIds
        .map((id) => billingSvc.getInvoiceById(id))
        .filter(Boolean)
        .filter((invoice) => Number(invoice.customer_id || 0) === payloadCustomerId)
        .filter((invoice) => String(invoice.status || '').toLowerCase() === 'unpaid'));
      if (!invoicesToPay.length) return redirectBack(payload.lookup, '', 'Tagihan ini sudah lunas.');
      if (invoicesToPay.length !== payloadInvoiceIds.length) {
        return redirectBack(payload.lookup, 'Sebagian tagihan sudah berubah. Silakan cek ulang tagihan.');
      }
    } else {
      const inv = billingSvc.getInvoiceById(req.params.invoiceId);
      if (!inv) throw new Error('Tagihan tidak ditemukan');
      if (Number(inv.customer_id) !== payloadCustomerId) throw new Error('Tagihan tidak valid');
      if (inv.status === 'paid') {
        return redirectBack(payload.lookup, '', 'Tagihan ini sudah lunas.');
      }
      invoicesToPay = [inv];
    }
    invoicesToPay = resolveCustomerPayableInvoices(payloadCustomerId, invoicesToPay, 'Portal Publik');
    if (!invoicesToPay.length) {
      return redirectBack(payload.lookup, '', 'Periode layanan aktif sudah lunas.');
    }
    const paymentIsBulk = invoicesToPay.length > 1;
    const inv = invoicesToPay[0];
    const effectiveToken = paymentIsBulk
      ? signPublicToken({
          customerId: payloadCustomerId,
          invoiceIds: invoicesToPay.map((invoice) => Number(invoice.id)),
          lookup: payload.lookup,
          exp: Date.now() + 24 * 60 * 60 * 1000
        }, secret)
      : signPublicToken({
          invoiceId: Number(inv.id),
          customerId: payloadCustomerId,
          lookup: payload.lookup,
          exp: Date.now() + 24 * 60 * 60 * 1000
        }, secret);
    const paymentTotalAmount = invoicesToPay.reduce((sum, invoice) => sum + (Number(invoice.amount || 0) || 0), 0);
    const selectedGateway = gatewayPolicy.selected(settings);
    const requestedMethod = selectedGateway === 'doku'
      ? 'DOKU_CHECKOUT'
      : String(req.body.method || '').trim().toUpperCase().slice(0, 40);
    if (requestedMethod === 'STATICQRIS' && isInternalQrisReady(settings)) {
      const destination = paymentIsBulk
        ? '/customer/public/payment/static/bulk'
        : `/customer/public/payment/static/${encodeURIComponent(String(inv.id))}`;
      return res.redirect(`${destination}?t=${encodeURIComponent(effectiveToken)}`);
    }

    const paymentChannels = await getCustomerPaymentChannels(settings);
    const activePaymentChannels = (Array.isArray(paymentChannels) ? paymentChannels : []).filter((channel) => channel && channel.active);
    const allowedMethods = new Set(activePaymentChannels.map((channel) => String(channel.code || '').trim().toUpperCase()).filter(Boolean));
    const rawMethod = String(
      selectedGateway === 'doku'
        ? 'DOKU_CHECKOUT'
        : (req.body.method || choosePreferredCustomerPaymentMethod(activePaymentChannels, settings))
    ).trim().toUpperCase().slice(0, 40);
    let method = rawMethod || choosePreferredCustomerPaymentMethod(paymentChannels, settings);
    if (!method || !allowedMethods.has(method)) {
      return redirectBack(payload.lookup, 'Metode pembayaran tidak tersedia. Silakan pilih metode yang aktif atau hubungi admin.');
    }
    if (method === 'MANUAL_TRANSFER') {
      paymentAttemptSvc.reserveManualAttempt({
        customerId: payloadCustomerId,
        invoiceIds: invoicesToPay.map((invoice) => invoice.id)
      });
      return redirectBack(payload.lookup, '', 'Nominal transfer unik sudah disiapkan. Silakan bayar sesuai nominal tepat.');
    }
    let gateway = await resolveCustomerPaymentGateway(settings, method);
    if (gateway === 'doku') {
      const result = await dokuPayments.create({ customerId: payloadCustomerId, invoiceIds: invoicesToPay.map(invoice => invoice.id), baseUrl: resolveRequestBaseUrl(req) });
      return res.redirect(result.redirect);
    }
    if (gateway === 'tripay') {
      try {
        const channels = await paymentSvc.getTripayChannels();
        const allowed = new Set((channels || []).filter((c) => c && c.active).map(c => String(c.code || '').toUpperCase()));
        if (!allowed.has(method)) throw new Error('Kanal Tripay yang dipilih sedang tidak tersedia.');
      } catch (error) {
        throw new Error(error.message || 'Daftar kanal Tripay belum dapat diperiksa. Silakan coba lagi.');
      }
    }

    const force = String(req.query.force || '').toLowerCase() === '1' || String(req.query.force || '').toLowerCase() === 'true';
    if (!paymentIsBulk && !force && canReuseInvoicePaymentLink(inv, gateway, method)) {
      let expiresAtMs = inv.payment_expires_at ? new Date(inv.payment_expires_at).getTime() : 0;
      let payloadExpiresAt = null;
      if (inv.payment_payload) {
        try {
          const parsedPayload = typeof inv.payment_payload === 'string' ? JSON.parse(inv.payment_payload) : inv.payment_payload;
          payloadExpiresAt = resolvePaymentExpiresAt(inv.payment_gateway, { payload: parsedPayload });
          const ms = payloadExpiresAt ? new Date(payloadExpiresAt).getTime() : 0;
          if (Number.isFinite(ms) && ms > 0) expiresAtMs = ms;
        } catch {}
      }

      if (payloadExpiresAt && payloadExpiresAt !== inv.payment_expires_at) {
        try {
          billingSvc.updatePaymentInfo(inv.id, {
            gateway: inv.payment_gateway,
            method: inv.payment_method || method,
            order_id: inv.payment_order_id,
            link: inv.payment_link,
            reference: inv.payment_reference,
            payload: inv.payment_payload,
            expires_at: payloadExpiresAt
          });
        } catch {}
      }

      if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
        logger.info(`[Payment] Reusing existing link for INV-${inv.id} via ${gateway}/${method} (public)`);
        return res.redirect(inv.payment_link);
      }
    }

    const cust = customerSvc.getCustomerById(inv.customer_id);

    const appUrl = resolveRequestBaseUrl(req);
    const bulkMetadata = paymentIsBulk ? buildBulkPaymentMetadata(cust, invoicesToPay, paymentTotalAmount) : null;
    const returnLookup = resolveCustomerLookup(cust || {});
    const paymentReturnPayload = paymentIsBulk
      ? {
          customerId: Number(cust?.id || inv.customer_id || 0),
          invoiceIds: invoicesToPay.map((invoice) => Number(invoice.id)).filter(Boolean),
          lookup: returnLookup,
          exp: Date.now() + 24 * 60 * 60 * 1000
        }
      : {
          invoiceId: Number(inv.id),
          customerId: Number(cust?.id || inv.customer_id || 0),
          lookup: returnLookup,
          exp: Date.now() + 24 * 60 * 60 * 1000
        };
    const paymentReturnToken = signPublicToken(paymentReturnPayload, secret);
    const paymentReturnPath = `/customer/check-billing?t=${encodeURIComponent(paymentReturnToken)}`;
    const gatewayReturnOptions = paymentIsBulk ? {
      orderPrefix: 'BULK',
      itemName: null,
      description: null,
      sku: null,
      returnPath: paymentReturnPath
    } : {
      returnPath: paymentReturnPath
    };
    const invoiceForGateway = paymentIsBulk
      ? {
          ...inv,
          amount: paymentTotalAmount,
          item_name: `Tagihan Internet ${invoicesToPay.length} bulan (${bulkMetadata.periods})`,
          description: `Pembayaran gabungan tagihan ${bulkMetadata.periods}`,
          sku: `BULK-${Number(cust?.id || inv.customer_id || 0)}-${invoicesToPay.map((invoice) => invoice.id).join('_')}`
        }
      : inv;
    if (paymentIsBulk) {
      gatewayReturnOptions.itemName = invoiceForGateway.item_name;
      gatewayReturnOptions.description = invoiceForGateway.description;
      gatewayReturnOptions.sku = invoiceForGateway.sku;
    }

    if (gateway === 'tripay' && settings.tripay_enabled) {
      try {
        const channels = await paymentSvc.getTripayChannels();
        const allowed = new Set((channels || []).map(c => String(c.code || '').toUpperCase()));
        if (!allowed.has(method)) method = 'QRIS';
      } catch {
        method = 'QRIS';
      }
    }

    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceForGateway, cust, method, appUrl, gatewayReturnOptions);
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceForGateway, cust, method, appUrl, gatewayReturnOptions);
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceForGateway, cust, method, appUrl, gatewayReturnOptions);
    } else {
      try {
        result = await paymentSvc.createTripayTransaction(invoiceForGateway, cust, method, appUrl, gatewayReturnOptions);
      } catch (error) {
        if (canFallbackToStaticQris(gateway, method, settings)) {
          if (paymentIsBulk) {
            logger.warn(`[Payment] Tripay bulk gagal untuk ${invoicesToPay.map((invoice) => `INV-${invoice.id}`).join(', ')}: ${error.message}`);
            return res.redirect(`/customer/public/payment/static/bulk?t=${encodeURIComponent(effectiveToken)}`);
          }
          logger.warn(`[Payment] Tripay scan online gagal untuk INV-${inv.id} (public), fallback ke pembayaran cadangan: ${error.message}`);
          return res.redirect(`/customer/public/payment/static/${encodeURIComponent(String(inv.id))}?t=${encodeURIComponent(effectiveToken)}`);
        }
        throw error;
      }
    }

    if (result.success) {
      const resolvedExpiresAt =
        resolvePaymentExpiresAt(gateway, result) ||
        gatewayDefaultExpiresAtIso(gateway);
      const storedPayload = paymentIsBulk
        ? {
            gateway_payload: result.payload || null,
            billing_meta: bulkMetadata
          }
        : result.payload;
      const paidInvoiceIds = paymentIsBulk ? invoicesToPay.map((invoice) => Number(invoice.id)).filter(Boolean) : [Number(inv.id)];
      paidInvoiceIds.forEach((invoiceId) => {
        billingSvc.updatePaymentInfo(invoiceId, {
          gateway: gateway,
          method,
          order_id: result.order_id,
          link: result.link,
          reference: result.reference,
          payload: storedPayload,
          expires_at: resolvedExpiresAt
        });
      });
      recordGatewayPaymentAttempt({
        customer: cust,
        invoices: invoicesToPay,
        gateway,
        method,
        result,
        expiresAt: resolvedExpiresAt
      });

      logger.info(`[Payment] New link created for ${paymentIsBulk ? `BULK ${paidInvoiceIds.join(',')}` : `INV-${inv.id}`} via ${gateway}/${method} (public)`);
      return res.redirect(result.link);
    }

    throw new Error(result.message || 'Gagal membuat transaksi');
  } catch (error) {
    logger.error(`[Payment] Create Error (public): ${error.message}`);
    return redirectBack(payload.lookup, 'Terjadi kesalahan saat membuat transaksi pembayaran. Silakan coba lagi.');
  }
});

router.get('/public/payment/static/bulk', async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = settings.session_secret || '';
  const currentToken = String(req.query.t || '').trim();
  const payload = verifyPublicToken(currentToken, secret);
  const redirectBack = (lookup, err, info, token = currentToken) => {
    const parts = [
      token ? `t=${encodeURIComponent(String(token))}` : '',
      lookup ? `q=${encodeURIComponent(String(lookup))}` : '',
      err ? `err=${encodeURIComponent(String(err))}` : '',
      info ? `info=${encodeURIComponent(String(info))}` : ''
    ].filter(Boolean);
    return res.redirect(`/customer/check-billing${parts.length ? `?${parts.join('&')}` : ''}`);
  };

  if (!payload) return redirectBack('', 'Link pembayaran QRIS tidak valid atau sudah kadaluarsa.', '', '');

  try {
    const customerId = Number(payload.customerId || 0);
    const invoiceIds = normalizeInvoiceIdList(payload.invoiceIds);
    if (!customerId || invoiceIds.length < 2) throw new Error('Tagihan gabungan tidak valid.');
    let invoices = sortInvoicesForBulkPayment(invoiceIds
      .map((id) => billingSvc.getInvoiceById(id))
      .filter((invoice) => invoice && Number(invoice.customer_id) === customerId));
    if (invoices.length !== invoiceIds.length || invoices.some((invoice) => String(invoice.status || '').toLowerCase() !== 'unpaid')) {
      throw new Error('Sebagian tagihan sudah berubah. Silakan cek ulang.');
    }
    const customer = customerSvc.getCustomerById(customerId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan.');
    invoices = resolveCustomerPayableInvoices(customerId, invoices, 'QRIS Portal Publik');
    if (!invoices.length) return redirectBack(payload.lookup, '', 'Periode layanan aktif sudah lunas.');
    if (invoices.length === 1) {
      const target = invoices[0];
      const targetToken = signPublicToken({
        invoiceId: Number(target.id),
        customerId,
        lookup: payload.lookup,
        exp: Date.now() + 24 * 60 * 60 * 1000
      }, secret);
      return res.redirect(`/customer/public/payment/static/${encodeURIComponent(String(target.id))}?t=${encodeURIComponent(targetToken)}`);
    }
    const attempt = getOrReserveStaticPayment({
      customerId,
      invoiceIds: invoices.map((invoice) => invoice.id),
      expiresInMinutes: resolveDynamicQrisExpiryMinutes(settings)
    });
    const qrisPayload = buildRequiredDynamicQrisPayload(settings, attempt.exactAmount);
    const qrisDataUrl = await buildDynamicQrisDataUrl(qrisPayload);
    return res.render('static_qris_payment', {
      settings,
      invoice: invoices[0],
      invoices,
      customer,
      qrisUrl: '',
      qrisPayload,
      qrisDataUrl,
      exactAmount: attempt.exactAmount,
      baseAmount: attempt.amount,
      qrisCode: attempt.uniqueCode,
      expiresAt: new Date(Math.min(new Date(attempt.expires_at).getTime(), new Date(getStaticQrisHours().closesAt).getTime())).toISOString(),
      isBulkPayment: true,
      statusUrl: `/customer/public/payment/static/bulk/status?a=${encodeURIComponent(String(attempt.id))}&t=${encodeURIComponent(currentToken)}`,
      isLoggedIn: false,
      backUrl: `/customer/check-billing?t=${encodeURIComponent(currentToken)}`,
      methodSelectionUrl: `/customer/check-billing?t=${encodeURIComponent(currentToken)}`,
      pageTitle: 'Bayar Semua dengan QRIS Dinamis'
    });
  } catch (error) {
    logger.error(`[QRIS Dynamic][Public Bulk] ${error.message}`);
    return redirectBack(payload.lookup, error.message || 'Gagal membuat QRIS dinamis.');
  }
});

router.get('/public/payment/static/bulk/status', async (req, res) => {
  const settings = getSettingsWithCache();
  const payload = verifyPublicToken(req.query.t, settings.session_secret || '');
  if (!payload) return res.status(403).json({ ok: false, message: 'Token tidak valid.' });

  try {
    const attempt = paymentAttemptSvc.getAttemptById(req.query.a);
    const invoiceIds = normalizeInvoiceIdList(payload.invoiceIds);
    if (!attempt || Number(attempt.customer_id) !== Number(payload.customerId) ||
      String(attempt.gateway || '').toLowerCase() !== 'static' || !sameInvoiceIdList(attempt.invoiceIds, invoiceIds)) {
      return res.status(404).json({ ok: false, message: 'Transaksi QRIS tidak ditemukan.' });
    }
    const invoices = attempt.invoiceIds.map((id) => billingSvc.getInvoiceById(id)).filter(Boolean);
    const paid = invoices.length === attempt.invoiceIds.length && invoices.every((invoice) => String(invoice.status || '').toLowerCase() === 'paid');
    if (paid && attempt.status !== 'paid') {
      paymentAttemptSvc.updateAttemptStatus(attempt.id, 'paid', { message: 'Pembayaran berhasil diverifikasi.' });
    }
    const state = paymentAttemptSvc.getPublicState(paymentAttemptSvc.getAttemptById(attempt.id));
    const receiptInvoice = invoices[0];
    return res.json({
      ok: true,
      status: paid ? 'paid' : state?.state || 'pending',
      paid,
      paidAt: state?.paidAt || invoices.find((invoice) => invoice.paid_at)?.paid_at || null,
      amount: state?.exactAmount || attempt.exactAmount,
      expiresAt: state?.expiresAt || null,
      receiptUrl: paid && receiptInvoice
        ? `/customer/public/invoices/${receiptInvoice.id}/print?style=receipt&t=${encodeURIComponent(String(req.query.t || ''))}`
        : ''
    });
  } catch (error) {
    logger.error(`[QRIS Dynamic][Public Bulk Status] ${error.message}`);
    return res.status(500).json({ ok: false, message: 'Gagal cek status pembayaran.' });
  }
});

router.get('/public/payment/static/:invoiceId', async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = settings.session_secret || '';
  const currentToken = String(req.query.t || '').trim();
  const payload = verifyPublicToken(currentToken, secret);
  const redirectBack = (lookup, err, info, token = currentToken) => {
    const t = token ? `t=${encodeURIComponent(String(token))}` : '';
    const q = lookup ? `q=${encodeURIComponent(String(lookup))}` : '';
    const e = err ? `err=${encodeURIComponent(String(err))}` : '';
    const i = info ? `info=${encodeURIComponent(String(info))}` : '';
    const qs = [t, q, e, i].filter(Boolean).join('&');
    return res.redirect(`/customer/check-billing${qs ? `?${qs}` : ''}`);
  };

  if (!payload) return redirectBack('', 'Link pembayaran cadangan tidak valid atau sudah kadaluarsa.', '', '');
  if (String(req.params.invoiceId) !== String(payload.invoiceId)) return redirectBack(payload.lookup, 'Tagihan pembayaran cadangan tidak valid.');

  try {
    let invoice = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!invoice) throw new Error('Tagihan tidak ditemukan');
    if (Number(invoice.customer_id) !== Number(payload.customerId)) throw new Error('Tagihan tidak valid');
    if (String(invoice.status || '').toLowerCase() === 'paid') {
      return redirectBack(payload.lookup, '', 'Tagihan ini sudah lunas.');
    }
    const originalInvoiceId = Number(invoice.id);
    invoice = resolveCustomerPayableInvoice(invoice.customer_id, invoice, 'QRIS Portal Publik');
    if (!invoice) return redirectBack(payload.lookup, '', 'Periode layanan aktif sudah lunas.');
    if (Number(invoice.id) !== originalInvoiceId) {
      const targetToken = signPublicToken({
        invoiceId: Number(invoice.id),
        customerId: Number(invoice.customer_id),
        lookup: payload.lookup,
        exp: Date.now() + 24 * 60 * 60 * 1000
      }, secret);
      return res.redirect(`/customer/public/payment/static/${encodeURIComponent(String(invoice.id))}?t=${encodeURIComponent(targetToken)}`);
    }
    const customer = customerSvc.getCustomerById(invoice.customer_id);
    const attempt = getOrReserveStaticPayment({
      customerId: invoice.customer_id,
      invoiceIds: [invoice.id],
      expiresInMinutes: resolveDynamicQrisExpiryMinutes(settings)
    });
    const qrisPayload = buildRequiredDynamicQrisPayload(settings, attempt.exactAmount);
    const qrisDataUrl = await buildDynamicQrisDataUrl(qrisPayload);
    res.render('static_qris_payment', {
      settings,
      invoice,
      customer,
      qrisUrl: String(settings.qris_static_qr_url || '').trim(),
      qrisPayload,
      qrisDataUrl,
      exactAmount: attempt.exactAmount,
      baseAmount: attempt.amount,
      qrisCode: attempt.uniqueCode,
      expiresAt: new Date(Math.min(new Date(attempt.expires_at).getTime(), new Date(getStaticQrisHours().closesAt).getTime())).toISOString(),
      statusUrl: `/customer/public/payment/static/${encodeURIComponent(String(invoice.id))}/status?a=${encodeURIComponent(String(attempt.id))}&t=${encodeURIComponent(String(req.query.t || ''))}`,
      isLoggedIn: false,
      backUrl: `/customer/check-billing?t=${encodeURIComponent(String(req.query.t || ''))}`,
      methodSelectionUrl: `/customer/check-billing?t=${encodeURIComponent(String(req.query.t || ''))}`,
      pageTitle: 'QRIS Dinamis'
    });
  } catch (error) {
    logger.error(`[QRIS Static][Public] ${error.message}`);
    return redirectBack(payload.lookup, error.message || 'Gagal membuka pembayaran online cadangan.');
  }
});

router.get('/public/payment/static/:invoiceId/status', async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = settings.session_secret || '';
  const payload = verifyPublicToken(req.query.t, secret);
  if (!payload) return res.status(403).json({ ok: false, message: 'Token tidak valid.' });
  if (String(req.params.invoiceId) !== String(payload.invoiceId)) return res.status(403).json({ ok: false, message: 'Tagihan tidak valid.' });

  try {
    const invoice = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!invoice) return res.status(404).json({ ok: false, message: 'Tagihan tidak ditemukan.' });
    if (Number(invoice.customer_id) !== Number(payload.customerId)) return res.status(403).json({ ok: false, message: 'Tagihan tidak valid.' });
    let attempt = paymentAttemptSvc.getAttemptById(req.query.a);
    if (!attempt) {
      attempt = paymentAttemptSvc.getAttemptByGatewayReference({ gateway: 'static', orderId: `STATIC-${invoice.id}` });
    }
    if (!attempt || Number(attempt.customer_id) !== Number(payload.customerId) ||
      String(attempt.gateway || '').toLowerCase() !== 'static' || !sameInvoiceIdList(attempt.invoiceIds, [invoice.id])) {
      return res.status(404).json({ ok: false, message: 'Transaksi QRIS tidak ditemukan.' });
    }
    if (String(invoice.status || '').toLowerCase() === 'paid') {
      if (attempt && attempt.status !== 'paid') {
        paymentAttemptSvc.updateAttemptStatus(attempt.id, 'paid', { message: 'Pembayaran berhasil diverifikasi.' });
        attempt = paymentAttemptSvc.getAttemptById(attempt.id);
      }
    }
    const paid = String(invoice.status || '').toLowerCase() === 'paid';
    const attemptState = paymentAttemptSvc.getPublicState(attempt);
    return res.json({
      ok: true,
      invoiceId: Number(invoice.id || 0) || 0,
      status: paid ? 'paid' : attemptState?.state || 'pending',
      paid,
      paidAt: invoice.paid_at || null,
      amount: Number(invoice.amount || 0) || 0,
      expiresAt: attemptState?.expiresAt || null,
      receiptUrl: paid
        ? `/customer/public/invoices/${invoice.id}/print?style=receipt&t=${encodeURIComponent(String(req.query.t || ''))}`
        : ''
    });
  } catch (error) {
    logger.error(`[QRIS Static][Public Status] ${error.message}`);
    return res.status(500).json({ ok: false, message: 'Gagal cek status pembayaran.' });
  }
});

// ─── TICKETS / KELUHAN ─────────────────────────────────────────────────────
// Asisten bantuan otomatis pelanggan.
router.get('/support/state', supportAssistantLimiter, (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan telah berakhir.' });
  try {
    return res.json({
      ok: true,
      data: {
        ...supportAssistantSvc.getCustomerState(profile.id),
        widget: ticketSvc.getCustomerWidgetState(profile.id)
      }
    });
  } catch (error) {
    logger.error(`[SupportAssistant] Gagal memuat state customerId=${profile.id}: ${error.message}`);
    return res.status(500).json({ ok: false, error: 'Bantuan otomatis belum dapat dimuat.' });
  }
});

router.post('/support/question', supportAssistantLimiter, express.json(), (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan telah berakhir.' });
  try {
    return res.json({ ok: true, data: supportAssistantSvc.sendQuestion(profile.id, req.body?.question, { topicKey: req.body?.topicKey }) });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
});

router.post('/support/topic', supportAssistantLimiter, express.json(), (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan telah berakhir.' });
  try {
    const session = supportAssistantSvc.startTopic(profile.id, req.body?.topicKey, { sessionId: req.body?.sessionId });
    return res.json({ ok: true, data: session });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
});

router.post('/support/sessions/:id/action', supportAssistantLimiter, express.json(), async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan telah berakhir.' });
  const sessionId = Number(req.params.id || 0);
  const action = String(req.body?.action || '').trim();
  try {
    let session;
    if (action === 'diagnose') session = await supportAssistantSvc.diagnoseSession(profile.id, sessionId);
    else if (action === 'ticket') session = supportAssistantSvc.prepareTicket(profile.id, sessionId);
    else if (action === 'resolved') session = supportAssistantSvc.resolveSession(profile.id, sessionId);
    else if (action === 'main_menu') session = supportAssistantSvc.showMainMenu(profile.id, sessionId);
    else if (action === 'topic') session = supportAssistantSvc.startTopic(profile.id, req.body?.topicKey, { sessionId });
    else throw new Error('Tindakan bantuan tidak dikenali.');
    return res.json({ ok: true, data: session });
  } catch (error) {
    logger.warn(`[SupportAssistant] Action gagal customerId=${profile.id} session=${sessionId}: ${error.message}`);
    return res.status(400).json({ ok: false, error: error.message });
  }
});

router.post('/support/sessions/:id/escalate', supportAssistantLimiter, ticketImageUpload, async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan telah berakhir.' });
  const sessionId = Number(req.params.id || 0);
  try {
    const idempotencyToken = String(req.body?.idempotencyToken || '');
    supportAssistantSvc.validateEscalationToken(profile.id, sessionId, idempotencyToken);
    const uploadedImage = await saveTicketChatImage(req.file);
    const result = supportAssistantSvc.escalateSession(profile.id, sessionId, uploadedImage, idempotencyToken);
    customerSvc.addPortalNotification(profile.id, {
      kind: 'ticket', tab: 'ticketing',
      title: result.duplicate ? `Laporan ditambahkan ke tiket #${result.ticket.id}` : `Tiket #${result.ticket.id} berhasil dibuat`,
      body: result.duplicate
        ? 'Hasil pemeriksaan bantuan otomatis sudah ditambahkan ke tiket aktif Anda.'
        : 'Laporan Anda sudah masuk antrean penanganan.'
    }, { dedupeWindowMs: 60 * 1000 });
    if (result.duplicate) {
      notifyTicketReply({ ticketId: result.ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
    } else {
      notifyTicketCreated({ ticketId: result.ticket.id, baseUrl: resolveRequestBaseUrl(req) }).catch((notifyError) => {
        logger.warn(`[SupportAssistant] Notifikasi tiket #${result.ticket.id} gagal: ${notifyError.message || notifyError}`);
      });
    }
    return res.json({
      ok: true,
      data: {
        session: result.session,
        ticketId: result.ticket.id,
        duplicate: result.duplicate,
        ticketUrl: `/customer/dashboard?ticket=${result.ticket.id}#ticketing`
      }
    });
  } catch (error) {
    logger.error(`[SupportAssistant] Eskalasi gagal customerId=${profile.id} session=${sessionId}: ${error.message}`);
    return res.status(400).json({ ok: false, error: error.message });
  }
});

router.post('/tickets/create', ticketImageUpload, async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');
  
  const { subject, message, customerId } = req.body;
  if (!subject || (!String(message || '').trim() && !req.file) || !customerId) {
    req.session._msg = { type: 'danger', text: 'Judul dan detail/gambar keluhan wajib diisi.' };
    return res.redirect('/customer/dashboard#ticketing');
  }

  if (Number(customerId) !== Number(profile.id)) {
    req.session._msg = { type: 'danger', text: 'Data pelanggan tidak valid.' };
    return res.redirect('/customer/dashboard#ticketing');
  }

  try {
    const uploadedImage = await saveTicketChatImage(req.file);
    const result = ticketSvc.createTicket(customerId, subject, message, {
      sender_name: profile.name || 'Pelanggan',
      category: req.body.category,
      ...(uploadedImage || {})
    });
    const ticketId = result.ticketId || result.lastInsertRowid;
    const firstMessageId = result.firstMessageId;
    customerSvc.addPortalNotification(profile.id, {
      kind: 'ticket',
      tab: 'ticketing',
      title: `Tiket #${ticketId} berhasil dikirim`,
      body: 'Keluhan Anda sudah kami terima. Tim kami akan segera menindaklanjutinya.'
    }, { dedupeWindowMs: 60 * 1000 });

    notifyTicketCreated({
      ticketId,
      baseUrl: resolveRequestBaseUrl(req)
    }).catch((notifyErr) => {
      logger.warn(`[Ticket] Notifikasi tiket gagal: ${notifyErr.message || notifyErr}`);
    });
    notifyTelegramTicketMessage({
      ticketId,
      messageId: firstMessageId,
      baseUrl: resolveRequestBaseUrl(req)
    });
    
    req.session._msg = { type: 'success', text: 'Keluhan berhasil dikirim. Tim teknisi akan segera mengeceknya.' };

    /*
    // Legacy ticket notification is handled by notifyTicketCreated().
    // --- WHATSAPP NOTIFICATION FOR NEW TICKET ---
    try {
      const settings = getSettingsWithCache();
      if (settings.whatsapp_enabled) {
        const customer = customerSvc.getCustomerById(customerId);
        
        const waMsg = `🎫 *TIKET KELUHAN BARU*\n\n` +
                     `👤 *Pelanggan:* ${customer ? customer.name : 'Unknown'}\n` +
                     `📞 *WhatsApp:* ${customer ? customer.phone : '-'}\n` +
                     `📍 *Alamat:* ${customer ? customer.address : '-'}\n` +
                     `📝 *Subjek:* ${subject}\n` +
                     `💬 *Pesan:* ${message}\n\n` +
                     `Silakan cek di panel Admin/Teknisi untuk menindaklanjuti.`;

        // Kirim ke Admin
        if (settings.whatsapp_admin_numbers && settings.whatsapp_admin_numbers.length > 0) {
          const seen = new Set();
          for (const adminPhone of settings.whatsapp_admin_numbers) {
            let digits = String(adminPhone || '').replace(/\D/g, '');
            if (!digits) continue;
            if (digits.startsWith('0')) digits = '62' + digits.slice(1);
            if (seen.has(digits)) continue;
            seen.add(digits);
            await whatsappGateway.sendText(digits, waMsg);
          }
        }

        // Kirim ke semua Teknisi Aktif
        const technicians = techSvc.getAllTechnicians().filter(t => t.is_active === 1);
        const seenTech = new Set();
        for (const tech of technicians) {
          if (tech.phone) {
            let digits = String(tech.phone || '').replace(/\D/g, '');
            if (!digits) continue;
            if (digits.startsWith('0')) digits = '62' + digits.slice(1);
            if (seenTech.has(digits)) continue;
            seenTech.add(digits);
            await whatsappGateway.sendText(digits, waMsg);
          }
        }
      }
    } catch (waErr) {
      logger.error(`[Ticket] WA Notification Error: ${waErr.message}`);
    }
    // --------------------------------------------
    */

  } catch (error) {
    req.session._msg = { type: 'danger', text: 'Gagal mengirim keluhan: ' + error.message };
  }
  res.redirect('/customer/dashboard#ticketing');
});

router.post('/tickets/:id/messages', ticketImageUpload, async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan tidak ditemukan.' });

  try {
    const ticket = ticketSvc.getTicketById(req.params.id);
    if (!ticket || Number(ticket.customer_id) !== Number(profile.id)) {
      return res.status(404).json({ ok: false, error: 'Tiket tidak ditemukan.' });
    }
    if (['resolved', 'closed', 'done'].includes(String(ticket.status || '').toLowerCase())) {
      return res.status(400).json({ ok: false, error: 'Tiket ini sudah selesai. Silakan buat tiket baru.' });
    }

    const message = String(req.body?.message || '').trim();
    if (!message && !req.file) {
      return res.status(400).json({ ok: false, error: 'Tulis pesan atau lampirkan gambar.' });
    }

    const uploadedImage = await saveTicketChatImage(req.file);
    const row = ticketSvc.addTicketMessage(ticket.id, {
      sender_type: 'customer',
      sender_name: profile.name || 'Pelanggan',
      message,
      ...(uploadedImage || {})
    });

    notifyTelegramTicketMessage({
      ticketId: ticket.id,
      messageId: row.id,
      baseUrl: resolveRequestBaseUrl(req)
    });
    notifyTicketReply({ ticketId: ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch((notifyError) => {
      logger.warn(`[Ticket] Push balasan tiket gagal: ${notifyError.message || notifyError}`);
    });

    return res.json({ ok: true, message: ticketSvc.serializeMessage(row) });
  } catch (error) {
    logger.warn(`[Ticket] Gagal kirim pesan pelanggan: ${error.message || error}`);
    return res.status(400).json({ ok: false, error: error.message || 'Gagal mengirim pesan.' });
  }
});

router.get('/tickets/:id/messages', (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan tidak ditemukan.' });

  const ticket = ticketSvc.getTicketById(req.params.id);
  if (!ticket || Number(ticket.customer_id) !== Number(profile.id)) {
    return res.status(404).json({ ok: false, error: 'Tiket tidak ditemukan.' });
  }

  const afterId = Math.max(0, Number(req.query.after || 0) || 0);
  const messages = ticketSvc.getTicketMessages(ticket.id, { afterId }).map(ticketSvc.serializeMessage);
  ticketSvc.markTicketRead(ticket.id, 'customer', profile.id);
  return res.json({
    ok: true,
    ticket: {
      id: ticket.id,
      subject: ticket.subject,
      status: ticket.status,
      status_label: ticket.status_label,
      category_label: ticket.category_label,
      technician_name: ticket.technician_name || '',
      technician_phone: ticket.is_active ? (ticket.technician_phone || '') : '',
      updated_at: ticket.updated_at,
      waiting_stage: ticket.customer_wait_stage || '',
      waiting_due_at: ticket.customer_wait_due_at || null,
      can_reply: ticket.is_active === true
    },
    messages
  });
});

router.get('/tickets/:id/tracking', (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan tidak ditemukan.' });
  res.set('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  const state = ticketSvc.getTicketTrackingState(req.params.id, profile.id);
  if (!state) return res.status(404).json({ ok: false, error: 'Tiket tidak ditemukan.' });
  return res.json({ ok: true, state });
});

router.post('/tickets/:id/confirm-resolution', express.urlencoded({ extended: true }), (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan tidak ditemukan.' });
  try {
    const ticket = ticketSvc.confirmResolution(req.params.id, profile.id, {
      result: req.body.result,
      fixed: req.body.fixed,
      rating: req.body.rating,
      feedback: req.body.feedback
    });
    customerSvc.addPortalNotification(profile.id, {
      kind: 'ticket', tab: 'ticketing', title: `Konfirmasi tiket #${ticket.id} tersimpan`,
      body: ticket.status === 'resolved' ? 'Terima kasih. Tiket sudah diselesaikan.' : 'Tiket dibuka kembali dan akan ditindaklanjuti.'
    }, { dedupeWindowMs: 60000 });
    notifyTicketReply({ ticketId: ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
    if (isAjaxRequest(req)) return res.json({ ok: true, ticket });
    req.session._msg = { type: 'success', text: ticket.status === 'resolved' ? 'Terima kasih, tiket sudah diselesaikan.' : 'Tiket dibuka kembali.' };
  } catch (error) {
    if (isAjaxRequest(req)) return res.status(400).json({ ok: false, error: error.message });
    req.session._msg = { type: 'danger', text: error.message };
  }
  return res.redirect('/customer/dashboard#ticketing');
});

router.post('/tickets/:id/reopen', express.urlencoded({ extended: true }), (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'Sesi pelanggan tidak ditemukan.' });
  try {
    const ticket = ticketSvc.reopenTicket(req.params.id, profile.id);
    notifyTicketReply({ ticketId: ticket.id, senderType: 'customer', baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
    if (isAjaxRequest(req)) return res.json({ ok: true, ticket });
    req.session._msg = { type: 'success', text: 'Tiket berhasil dibuka kembali.' };
  } catch (error) {
    if (isAjaxRequest(req)) return res.status(400).json({ ok: false, error: error.message });
    req.session._msg = { type: 'danger', text: error.message };
  }
  return res.redirect('/customer/dashboard#ticketing');
});

// ─── PAYMENT ROUTES ────────────────────────────────────────────────────────
function recordGatewayPaymentAttempt({ customer, invoices, gateway, method, result, expiresAt }) {
  const safeInvoices = Array.isArray(invoices) ? invoices.filter(Boolean) : [];
  if (!customer?.id || !safeInvoices.length || !result?.success) return null;
  const amount = safeInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount || 0) || 0), 0);
  return paymentAttemptSvc.createAttempt({
    customerId: customer.id,
    invoiceIds: safeInvoices.map((invoice) => invoice.id),
    gateway,
    method,
    amount,
    exactAmount: amount,
    orderId: result.order_id,
    reference: result.reference,
    paymentUrl: result.link,
    payload: result.payload,
    expiresAt,
    status: 'pending',
    statusMessage: 'Menunggu pembayaran dari gateway.'
  });
}

function buildPaymentStatusPayload(attempt, { publicToken = '', loggedIn = false } = {}) {
  let state = paymentAttemptSvc.getPublicState(attempt);
  if (!state) {
    return {
      ok: true,
      state: 'unpaid',
      message: 'Belum ada transaksi pembayaran aktif.',
      attempt: null,
      invoices: [],
      receiptUrl: '',
      retryAfter: 0,
      checkedAt: new Date().toISOString()
    };
  }
  const invoices = state.invoiceIds.map((id) => billingSvc.getInvoiceById(id)).filter(Boolean);
  const invoicesPaid = invoices.length > 0 && invoices.length === state.invoiceIds.length
    && invoices.every(invoice => String(invoice.status || '').toLowerCase() === 'paid');
  if (invoicesPaid) state = { ...state, state: 'paid', label: 'Pembayaran diterima', message: 'Pembayaran sudah tercatat lunas.' };
  else if (state.state === 'paid') state = { ...state, state: 'unknown', label: 'Status perlu diperiksa', message: 'Status tagihan belum terkonfirmasi. Hubungi admin sebelum membayar ulang.' };
  const firstInvoice = invoices[0] || null;
  let receiptToken = publicToken;
  if (!loggedIn && firstInvoice) {
    const settings = getSettingsWithCache();
    receiptToken = signPublicToken({
      invoiceId: Number(firstInvoice.id),
      customerId: Number(firstInvoice.customer_id),
      lookup: String(firstInvoice.customer_code || firstInvoice.customer_phone || firstInvoice.customer_id || ''),
      exp: Date.now() + 15 * 60 * 1000
    }, settings.session_secret || '');
  }
  const receiptUrl = firstInvoice && state.state === 'paid'
    ? (loggedIn
        ? `/customer/invoices/${firstInvoice.id}/print?style=receipt`
        : `/customer/public/invoices/${firstInvoice.id}/print?style=receipt&t=${encodeURIComponent(receiptToken)}`)
    : '';
  const lastCheckedMs = attempt?.last_checked_at ? new Date(attempt.last_checked_at).getTime() : 0;
  const retryAfter = Number.isFinite(lastCheckedMs) && lastCheckedMs > 0
    ? Math.max(0, Math.ceil((30000 - (Date.now() - lastCheckedMs)) / 1000))
    : 0;
  return {
    ok: true,
    state: state.state,
    message: state.message || state.label,
    attempt: state,
    invoices: invoices.map((invoice) => ({
      id: Number(invoice.id),
      periodMonth: Number(invoice.period_month),
      periodYear: Number(invoice.period_year),
      amount: Number(invoice.amount || 0),
      status: String(invoice.status || '').toLowerCase()
    })),
    receiptUrl,
    retryAfter,
    checkedAt: state.checkedAt || new Date().toISOString()
  };
}

async function refreshPaymentAttempt(attempt, req) {
  if (!attempt) throw new Error('Transaksi pembayaran tidak ditemukan.');
  if (attempt.gateway === 'doku') return (await dokuPayments.refresh(attempt.id)).attempt;
  if (['paid', 'failed', 'expired'].includes(String(attempt.status || '').toLowerCase())) return attempt;
  const lastCheckedMs = attempt.last_checked_at ? new Date(attempt.last_checked_at).getTime() : 0;
  const remainingMs = Number.isFinite(lastCheckedMs) && lastCheckedMs > 0
    ? Math.max(0, 30000 - (Date.now() - lastCheckedMs))
    : 0;
  if (remainingMs > 0) {
    const error = new Error('Status baru saja diperiksa. Tunggu sebentar sebelum mencoba lagi.');
    error.retryAfter = Math.ceil(remainingMs / 1000);
    throw error;
  }
  if (String(attempt.gateway || '').toLowerCase() === 'manual') {
    return paymentAttemptSvc.updateAttemptStatus(attempt.id, attempt.status, {
      message: attempt.status_message || 'Menunggu transfer atau verifikasi admin.',
      checked: true
    });
  }
  try {
    const result = await paymentSvc.reconcileGatewayTransaction(attempt);
    if (result.status === 'paid') {
      return paymentAttemptSvc.settleAttempt(attempt.id, {
        paidBy: String(attempt.gateway || 'Gateway'),
        note: `Otomatis setelah cek status ${attempt.gateway}`,
        actor: {
          type: 'system', id: null, name: `Rekonsiliasi ${attempt.gateway}`,
          ip: req.ip, userAgent: req.headers['user-agent'] || ''
        },
        message: 'Pembayaran berhasil diverifikasi.',
        payload: result.payload
      });
    }
    return paymentAttemptSvc.updateAttemptStatus(attempt.id, result.status, {
      message: result.status === 'pending'
        ? 'Pembayaran masih menunggu penyelesaian.'
        : result.status === 'expired'
          ? 'Waktu pembayaran sudah berakhir.'
          : result.status === 'failed'
            ? 'Pembayaran tidak berhasil diproses.'
            : 'Status provider belum dapat dipastikan.',
      payload: result.payload,
      checked: true
    });
  } catch (error) {
    logger.warn(`[Payment] Rekonsiliasi transaksi #${attempt.id} gagal: ${error.message}`);
    return paymentAttemptSvc.updateAttemptStatus(attempt.id, 'unknown', {
      message: 'Gateway belum dapat dihubungi. Pembayaran Anda tidak dianggap gagal.',
      checked: true
    });
  }
}

function getLoggedCustomerUnpaidInvoices(customerId) {
  const id = Number(customerId || 0);
  if (!Number.isFinite(id) || id <= 0) return [];
  const invoices = sortInvoicesForBulkPayment(
    (billingSvc.getUnpaidInvoicesByCustomerId(id) || [])
      .filter((invoice) => Number(invoice.customer_id || 0) === id)
      .filter((invoice) => String(invoice.status || '').trim().toLowerCase() === 'unpaid')
      .filter((invoice) => Number(invoice.amount || 0) > 0)
  );
  return resolveCustomerPayableInvoices(id, invoices, 'Portal Pelanggan');
}

function resolveCustomerPayableInvoices(customerId, invoices = [], actorName = 'Portal Pelanggan') {
  const rows = Array.isArray(invoices) ? invoices.filter(Boolean) : [];
  const resolution = billingSvc.resolvePrepaidRecoveryPaymentTarget(
    customerId,
    rows.map((invoice) => invoice.id),
    new Date(),
    { actorName }
  );
  if (!resolution.applies) return rows;
  if (resolution.redirected && resolution.invoices.length) {
    logger.info(`[Payment] Pelanggan isolir customerId=${Number(customerId)} diarahkan ke periode aktif ${resolution.periodMonth}/${resolution.periodYear}.`);
  }
  return resolution.invoices;
}

function resolveCustomerPayableInvoice(customerId, invoice, actorName = 'Portal Pelanggan') {
  return resolveCustomerPayableInvoices(customerId, invoice ? [invoice] : [], actorName)[0] || null;
}

function getAutomaticPaymentChannels(channels = []) {
  return (Array.isArray(channels) ? channels : []).filter((channel) => {
    if (!channel || !channel.active) return false;
    const code = String(channel.code || '').trim().toUpperCase();
    return Boolean(code);
  });
}

function getReusableBulkPaymentLink(invoices, gateway, method) {
  const rows = Array.isArray(invoices) ? invoices.filter(Boolean) : [];
  if (rows.length < 2) return '';
  const first = rows[0];
  if (!canReuseInvoicePaymentLink(first, gateway, method)) return '';
  const link = String(first.payment_link || '').trim();
  const orderId = String(first.payment_order_id || '').trim();
  const expiresAt = first.payment_expires_at ? new Date(first.payment_expires_at).getTime() : 0;
  if (!link || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return '';
  const reusable = rows.every((invoice) => (
    canReuseInvoicePaymentLink(invoice, gateway, method) &&
    String(invoice.payment_link || '').trim() === link &&
    String(invoice.payment_order_id || '').trim() === orderId &&
    new Date(invoice.payment_expires_at || 0).getTime() === expiresAt
  ));
  return reusable ? link : '';
}

function redirectCustomerBilling(req, res, text, type = 'warning') {
  if (req.session && text) req.session._msg = { type, text };
  return res.redirect('/customer/dashboard#billing');
}

function resolvePublicPaymentAccess(token) {
  const settings = getSettingsWithCache();
  const payload = verifyPublicToken(token, settings.session_secret || '');
  const customerId = Number(payload?.customerId || 0);
  if (!payload || !Number.isFinite(customerId) || customerId <= 0) return null;
  const customer = customerSvc.getCustomerById(customerId);
  return customer ? { payload, customer, token: String(token || '') } : null;
}

router.get('/public/payments/progress', (req, res) => {
  const access = resolvePublicPaymentAccess(req.query.t);
  if (!access) return res.status(403).json({ ok: false, message: 'Tautan sudah berakhir. Buka ulang tagihan Anda.' });
  const data = customerPaymentProgressSvc.getProgress(db, access.customer.id, { invoiceId: Number(req.query.invoiceId) || 0 });
  res.set('Cache-Control', 'private, no-store');
  return data ? res.json({ ok: true, ...data }) : res.status(404).json({ ok: false });
});

router.get('/api/payments/progress', (req, res) => {
  const customer = getSessionCustomer(req);
  if (!customer) return res.status(401).json({ ok: false, message: 'Sesi berakhir. Silakan masuk kembali.' });
  const data = customerPaymentProgressSvc.getProgress(db, customer.id, { invoiceId: Number(req.query.invoiceId) || 0 });
  res.set('Cache-Control', 'private, no-store');
  return data ? res.json({ ok: true, ...data }) : res.status(404).json({ ok: false });
});

router.get('/public/payments/status', (req, res) => {
  const access = resolvePublicPaymentAccess(req.query.t);
  if (!access) return res.status(403).json({ ok: false, state: 'unknown', message: 'Akses cek pembayaran sudah berakhir.' });
  const attempt = paymentAttemptSvc.getLatestAttemptForCustomer(access.customer.id);
  return res.json(buildPaymentStatusPayload(attempt, { publicToken: access.token, loggedIn: false }));
});

router.post('/public/payments/:id/refresh', express.urlencoded({ extended: true }), async (req, res) => {
  const access = resolvePublicPaymentAccess(req.body.token || req.query.t);
  if (!access) return res.status(403).json({ ok: false, state: 'unknown', message: 'Akses cek pembayaran sudah berakhir.' });
  const attempt = paymentAttemptSvc.getAttemptById(req.params.id);
  if (!attempt || attempt.customer_id !== Number(access.customer.id)) {
    return res.status(404).json({ ok: false, state: 'unknown', message: 'Transaksi pembayaran tidak ditemukan.' });
  }
  try {
    const refreshed = await refreshPaymentAttempt(attempt, req);
    return res.json(buildPaymentStatusPayload(refreshed, { publicToken: access.token, loggedIn: false }));
  } catch (error) {
    return res.status(error.retryAfter ? 429 : 400).json({
      ...buildPaymentStatusPayload(paymentAttemptSvc.getAttemptById(attempt.id), { publicToken: access.token, loggedIn: false }),
      ok: false,
      message: error.message,
      retryAfter: Number(error.retryAfter || 0)
    });
  }
});

router.post('/public/payments/:id/verify', express.urlencoded({ extended: true }), async (req, res) => {
  const access = resolvePublicPaymentAccess(req.body.token || req.query.t);
  if (!access) return res.status(403).json({ ok: false, message: 'Akses cek pembayaran sudah berakhir.' });
  try {
    const verification = paymentAttemptSvc.requestVerification(req.params.id, access.customer.id, req.body.note);
    const detail = paymentAttemptSvc.getVerification(verification.id);
    notifyPaymentVerification({ verification: detail, baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
    return res.json({
      ...buildPaymentStatusPayload(paymentAttemptSvc.getAttemptById(req.params.id), { publicToken: access.token, loggedIn: false }),
      ok: true,
      message: 'Permintaan pengecekan sudah dikirim ke admin.'
    });
  } catch (error) {
    return res.status(400).json({ ok: false, message: error.message });
  }
});

router.get('/api/payments/status', (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, state: 'unknown', message: 'Sesi pelanggan berakhir.' });
  const attempt = paymentAttemptSvc.getLatestAttemptForCustomer(profile.id);
  return res.json(buildPaymentStatusPayload(attempt, { loggedIn: true }));
});

router.post('/api/payments/:id/refresh', express.urlencoded({ extended: true }), async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, state: 'unknown', message: 'Sesi pelanggan berakhir.' });
  const attempt = paymentAttemptSvc.getAttemptById(req.params.id);
  if (!attempt || attempt.customer_id !== Number(profile.id)) {
    return res.status(404).json({ ok: false, state: 'unknown', message: 'Transaksi pembayaran tidak ditemukan.' });
  }
  try {
    const refreshed = await refreshPaymentAttempt(attempt, req);
    return res.json(buildPaymentStatusPayload(refreshed, { loggedIn: true }));
  } catch (error) {
    return res.status(error.retryAfter ? 429 : 400).json({
      ...buildPaymentStatusPayload(paymentAttemptSvc.getAttemptById(attempt.id), { loggedIn: true }),
      ok: false,
      message: error.message,
      retryAfter: Number(error.retryAfter || 0)
    });
  }
});

router.post('/api/payments/:id/verify', express.urlencoded({ extended: true }), async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, message: 'Sesi pelanggan berakhir.' });
  try {
    const verification = paymentAttemptSvc.requestVerification(req.params.id, profile.id, req.body.note);
    const detail = paymentAttemptSvc.getVerification(verification.id);
    notifyPaymentVerification({ verification: detail, baseUrl: resolveRequestBaseUrl(req) }).catch(() => {});
    return res.json({
      ...buildPaymentStatusPayload(paymentAttemptSvc.getAttemptById(req.params.id), { loggedIn: true }),
      ok: true,
      message: 'Permintaan pengecekan sudah dikirim ke admin.'
    });
  } catch (error) {
    return res.status(400).json({ ok: false, message: error.message });
  }
});

router.get('/payment/select/bulk', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  try {
    const settings = getSettingsWithCache();
    const invoices = getLoggedCustomerUnpaidInvoices(profile.id);
    if (invoices.length < 2) {
      if (invoices.length === 1) {
        return res.redirect(`/customer/payment/select/${encodeURIComponent(String(invoices[0].id))}`);
      }
      return redirectCustomerBilling(req, res, 'Tidak ada tagihan yang perlu dibayar.', 'info');
    }

    const customer = customerSvc.getCustomerById(profile.id) || profile;
    if (gatewayPolicy.selected(settings) === 'doku' && dokuAdapter.ready(settings)) {
      const result = await dokuPayments.create({
        customerId: profile.id,
        invoiceIds: invoices.map((invoice) => invoice.id),
        baseUrl: resolveRequestBaseUrl(req)
      });
      return res.redirect(result.redirect);
    }
    const paymentChannels = getAutomaticPaymentChannels(await getCustomerPaymentChannels(settings));
    if (!paymentChannels.length) {
      return redirectCustomerBilling(
        req,
        res,
        'Bayar semua belum tersedia. Silakan bayar satu tagihan atau hubungi admin.'
      );
    }

    const paymentTotalAmount = invoices.reduce(
      (sum, invoice) => sum + (Number(invoice.amount || 0) || 0),
      0
    );

    return res.render('customer_payment_methods', {
      settings,
      invoice: invoices[0],
      invoices,
      customer,
      paymentChannels,
      paymentMode: 'bulk',
      paymentTotalAmount,
      paymentPeriods: formatBulkInvoicePeriods(invoices),
      paymentCreateAction: '/customer/payment/create/bulk'
    });
  } catch (error) {
    logger.error(`[Payment] Select bulk method error: ${error.message}`);
    return redirectCustomerBilling(req, res, 'Gagal menyiapkan Bayar Semua. Silakan coba lagi.');
  }
});

router.post('/payment/create/bulk', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  let bulkLockKey = '';
  try {
    const settings = getSettingsWithCache();
    const invoicesToPay = getLoggedCustomerUnpaidInvoices(profile.id);
    const expectedInvoiceIds = normalizeInvoiceIdList(req.body.invoice_ids);
    const currentInvoiceIds = invoicesToPay.map((invoice) => Number(invoice.id)).filter(Boolean);

    if (invoicesToPay.length < 2) {
      return redirectCustomerBilling(
        req,
        res,
        invoicesToPay.length
          ? 'Daftar tagihan sudah berubah. Silakan bayar tagihan yang tersisa.'
          : 'Semua tagihan sudah lunas.',
        invoicesToPay.length ? 'warning' : 'success'
      );
    }

    if (
      !expectedInvoiceIds.length ||
      expectedInvoiceIds.length !== currentInvoiceIds.length ||
      expectedInvoiceIds.some((id, index) => id !== currentInvoiceIds[index])
    ) {
      return redirectCustomerBilling(
        req,
        res,
        'Status tagihan sudah berubah. Daftar telah diperbarui, silakan periksa kembali.'
      );
    }

    const selectedGateway = gatewayPolicy.selected(settings);
    const requestedMethod = selectedGateway === 'doku'
      ? 'DOKU_CHECKOUT'
      : String(req.body.method || '').trim().toUpperCase().slice(0, 40);
    if (requestedMethod === 'STATICQRIS' && isInternalQrisReady(settings)) {
      return res.redirect('/customer/payment/static/bulk');
    }

    const paymentChannels = getAutomaticPaymentChannels(await getCustomerPaymentChannels(settings));
    const allowedMethods = new Set(
      paymentChannels.map((channel) => String(channel.code || '').trim().toUpperCase()).filter(Boolean)
    );
    const defaultMethod = choosePreferredCustomerPaymentMethod(paymentChannels, settings);
    const method = String(
      selectedGateway === 'doku' ? 'DOKU_CHECKOUT' : (req.body.method || defaultMethod)
    ).trim().toUpperCase().slice(0, 40);
    if (!method || !allowedMethods.has(method)) {
      return redirectCustomerBilling(
        req,
        res,
        'Metode Bayar Semua tidak tersedia. Silakan pilih payment gateway yang aktif.'
      );
    }

    if (method === 'MANUAL_TRANSFER') {
      paymentAttemptSvc.reserveManualAttempt({
        customerId: profile.id,
        invoiceIds: currentInvoiceIds
      });
      return redirectCustomerBilling(
        req,
        res,
        'Nominal transfer unik untuk seluruh tagihan sudah disiapkan. Transfer sesuai nominal tepat.',
        'info'
      );
    }

    const gateway = await resolveCustomerPaymentGateway(settings, method);

    if (gateway === 'doku') {
      const result = await dokuPayments.create({ customerId: profile.id, invoiceIds: currentInvoiceIds, baseUrl: resolveRequestBaseUrl(req) });
      return res.redirect(result.redirect);
    }
    const customer = customerSvc.getCustomerById(profile.id) || profile;
    const reusablePaymentLink = getReusableBulkPaymentLink(invoicesToPay, gateway, method);
    if (reusablePaymentLink) return res.redirect(reusablePaymentLink);

    bulkLockKey = `${Number(profile.id)}:${currentInvoiceIds.join(',')}:${method}`;
    if (customerBulkPaymentLocks.has(bulkLockKey)) {
      return redirectCustomerBilling(
        req,
        res,
        'Pembayaran sedang disiapkan. Mohon tunggu dan jangan menekan tombol berulang kali.',
        'info'
      );
    }
    customerBulkPaymentLocks.add(bulkLockKey);

    const paymentTotalAmount = invoicesToPay.reduce(
      (sum, invoice) => sum + (Number(invoice.amount || 0) || 0),
      0
    );
    const bulkMetadata = buildBulkPaymentMetadata(customer, invoicesToPay, paymentTotalAmount);
    const firstInvoice = invoicesToPay[0];
    const invoiceForGateway = {
      ...firstInvoice,
      amount: paymentTotalAmount,
      item_name: `Tagihan Internet ${invoicesToPay.length} bulan (${bulkMetadata.periods})`,
      description: `Pembayaran gabungan tagihan ${bulkMetadata.periods}`,
      sku: `BULK-${Number(customer.id || profile.id)}-${currentInvoiceIds.join('_')}`
    };
    const appUrl = resolveRequestBaseUrl(req);
    const gatewayReturnOptions = {
      orderPrefix: 'BULK',
      itemName: invoiceForGateway.item_name,
      description: invoiceForGateway.description,
      sku: invoiceForGateway.sku,
      returnPath: '/customer/dashboard#billing'
    };

    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceForGateway, customer, method, appUrl, gatewayReturnOptions);
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceForGateway, customer, method, appUrl, gatewayReturnOptions);
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceForGateway, customer, method, appUrl, gatewayReturnOptions);
    } else {
      try {
        result = await paymentSvc.createTripayTransaction(invoiceForGateway, customer, method, appUrl, gatewayReturnOptions);
      } catch (error) {
        logger.warn(`[Payment] Tripay bulk gagal untuk ${currentInvoiceIds.join(',')}: ${error.message}`);
        if (canFallbackToStaticQris(gateway, method, settings)) {
          return res.redirect('/customer/payment/static/bulk');
        }
        return redirectCustomerBilling(
          req,
          res,
          'Payment gateway sedang gangguan. Silakan bayar satu tagihan atau coba lagi beberapa saat.'
        );
      }
    }

    if (!result || !result.success || !result.link) {
      return redirectCustomerBilling(
        req,
        res,
        'Payment gateway gagal membuat transaksi. Silakan bayar satu tagihan atau coba lagi.'
      );
    }

    const resolvedExpiresAt = resolvePaymentExpiresAt(gateway, result) || gatewayDefaultExpiresAtIso(gateway);
    const storedPayload = {
      gateway_payload: result.payload || null,
      billing_meta: bulkMetadata
    };

    currentInvoiceIds.forEach((invoiceId) => {
      billingSvc.updatePaymentInfo(invoiceId, {
        gateway,
        method,
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: storedPayload,
        expires_at: resolvedExpiresAt
      });
    });
    recordGatewayPaymentAttempt({
      customer,
      invoices: invoicesToPay,
      gateway,
      method,
      result,
      expiresAt: resolvedExpiresAt
    });

    logger.info(`[Payment] New link created for BULK ${currentInvoiceIds.join(',')} via ${gateway}/${method}`);
    return res.redirect(result.link);
  } catch (error) {
    logger.error(`[Payment] Create bulk error: ${error.message}`);
    return redirectCustomerBilling(
      req,
      res,
      'Gagal membuat transaksi Bayar Semua. Tidak ada tagihan yang diubah.'
    );
  } finally {
    if (bulkLockKey) customerBulkPaymentLocks.delete(bulkLockKey);
  }
});

router.get('/payment/create/:invoiceId', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');
  
  try {
    const settings = getSettingsWithCache();
    let inv = billingSvc.getInvoiceById(req.params.invoiceId);
    
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    if (inv.status === 'paid') throw new Error('Tagihan ini sudah lunas.');
    if (Number(inv.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid untuk akun ini.');
    inv = resolveCustomerPayableInvoice(profile.id, inv, 'Portal Pelanggan');
    if (!inv) throw new Error('Periode layanan aktif sudah lunas.');

    const selectedGateway = gatewayPolicy.selected(settings);
    const requestedMethod = selectedGateway === 'doku'
      ? 'DOKU_CHECKOUT'
      : String(req.query.method || '').trim().toUpperCase().slice(0, 40);
    if (requestedMethod === 'STATICQRIS' && isInternalQrisReady(settings)) {
      return res.redirect(`/customer/payment/static/${encodeURIComponent(String(inv.id))}`);
    }

    const paymentChannels = await getCustomerPaymentChannels(settings);
    const activeChannels = (Array.isArray(paymentChannels) ? paymentChannels : []).filter((channel) => channel && channel.active);
    const allowedMethods = new Set(activeChannels.map((channel) => String(channel.code || '').trim().toUpperCase()).filter(Boolean));
    const defaultMethod = choosePreferredCustomerPaymentMethod(activeChannels, settings);
    let method = String(
      selectedGateway === 'doku' ? 'DOKU_CHECKOUT' : (req.query.method || defaultMethod)
    ).trim().toUpperCase();
    if (!method || !allowedMethods.has(method)) {
      throw new Error('Metode pembayaran tidak tersedia. Silakan pilih metode yang aktif.');
    }
    if (method === 'MANUAL_TRANSFER') {
      paymentAttemptSvc.reserveManualAttempt({ customerId: profile.id, invoiceIds: [inv.id] });
      return res.redirect('/customer/dashboard#billing');
    }
    let gateway = await resolveCustomerPaymentGateway(settings, method);

    if (gateway === 'doku') {
      const result = await dokuPayments.create({ customerId: profile.id, invoiceIds: [inv.id], baseUrl: resolveRequestBaseUrl(req) });
      return res.redirect(result.redirect);
    }
    if (gateway === 'tripay') {
      try {
        const channels = await paymentSvc.getTripayChannels();
        const allowed = new Set((channels || []).filter((c) => c && c.active).map(c => String(c.code || '').toUpperCase()));
        if (!allowed.has(method)) throw new Error('Kanal Tripay yang dipilih sedang tidak tersedia.');
      } catch (error) {
        throw new Error(error.message || 'Daftar kanal Tripay belum dapat diperiksa. Silakan coba lagi.');
      }
    }

    const force = String(req.query.force || '').toLowerCase() === '1' || String(req.query.force || '').toLowerCase() === 'true';
    if (!force && canReuseInvoicePaymentLink(inv, gateway, method)) {
      let expiresAtMs = inv.payment_expires_at ? new Date(inv.payment_expires_at).getTime() : 0;
      let payloadExpiresAt = null;
      if (inv.payment_payload) {
        try {
          const parsedPayload = typeof inv.payment_payload === 'string' ? JSON.parse(inv.payment_payload) : inv.payment_payload;
          payloadExpiresAt = resolvePaymentExpiresAt(inv.payment_gateway, { payload: parsedPayload });
          const ms = payloadExpiresAt ? new Date(payloadExpiresAt).getTime() : 0;
          if (Number.isFinite(ms) && ms > 0) expiresAtMs = ms;
        } catch {}
      }

      if (payloadExpiresAt && payloadExpiresAt !== inv.payment_expires_at) {
        try {
          billingSvc.updatePaymentInfo(inv.id, {
            gateway: inv.payment_gateway,
            method: inv.payment_method || method,
            order_id: inv.payment_order_id,
            link: inv.payment_link,
            reference: inv.payment_reference,
            payload: inv.payment_payload,
            expires_at: payloadExpiresAt
          });
        } catch {}
      }

      if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
        logger.info(`[Payment] Reusing existing link for INV-${inv.id} via ${gateway}/${method}`);
        return res.redirect(inv.payment_link);
      }
    }

    const cust = customerSvc.getCustomerById(inv.customer_id);
    
    // Tentukan base URL aplikasi untuk callback
    const appUrl = resolveRequestBaseUrl(req);

    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(inv, cust, method, appUrl);
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(inv, cust, method, appUrl);
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(inv, cust, method, appUrl);
    } else {
      // Default ke Tripay
      try {
        result = await paymentSvc.createTripayTransaction(inv, cust, method, appUrl);
      } catch (error) {
        if (canFallbackToStaticQris(gateway, method, settings)) {
          logger.warn(`[Payment] Tripay scan online gagal untuk INV-${inv.id}, fallback ke pembayaran cadangan: ${error.message}`);
          req.session._msg = { type: 'warning', text: 'Tripay sedang gangguan. Sistem mengalihkan ke pembayaran online cadangan agar pembayaran tetap bisa dilakukan.' };
          return res.redirect(`/customer/payment/static/${encodeURIComponent(String(inv.id))}`);
        }
        throw error;
      }
    }
    
    if (result.success) {
      const resolvedExpiresAt =
        resolvePaymentExpiresAt(gateway, result) ||
        gatewayDefaultExpiresAtIso(gateway);
      // Simpan info pembayaran ke database
      billingSvc.updatePaymentInfo(inv.id, {
        gateway: gateway,
        method,
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload,
        expires_at: resolvedExpiresAt
      });
      recordGatewayPaymentAttempt({
        customer: cust,
        invoices: [inv],
        gateway,
        method,
        result,
        expiresAt: resolvedExpiresAt
      });

      logger.info(`[Payment] New link created for INV-${inv.id} via ${gateway}/${method}`);
      res.redirect(result.link);
    } else {
      throw new Error(result.message || 'Gagal membuat transaksi');
    }
  } catch (error) {
    logger.error(`[Payment] Create Error: ${error.message}`);
    res.status(500).send(`Terjadi kesalahan: ${error.message}`);
  }
});

router.get('/payment/select/:invoiceId', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  try {
    const settings = getSettingsWithCache();
    let inv = billingSvc.getInvoiceById(req.params.invoiceId);

    if (!inv) throw new Error('Tagihan tidak ditemukan');
    if (String(inv.status || '').toLowerCase() === 'paid') throw new Error('Tagihan ini sudah lunas.');
    if (Number(inv.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid untuk akun ini.');
    inv = resolveCustomerPayableInvoice(profile.id, inv, 'Portal Pelanggan');
    if (!inv) throw new Error('Periode layanan aktif sudah lunas.');

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (gatewayPolicy.selected(settings) === 'doku' && dokuAdapter.ready(settings)) {
      const result = await dokuPayments.create({
        customerId: profile.id,
        invoiceIds: [inv.id],
        baseUrl: resolveRequestBaseUrl(req)
      });
      return res.redirect(result.redirect);
    }
    const paymentChannels = await getCustomerPaymentChannels(settings);
    const activeChannels = (Array.isArray(paymentChannels) ? paymentChannels : []).filter((channel) => channel && channel.active);

    if (activeChannels.length === 0) {
      return res.redirect(`/customer/payment/create/${encodeURIComponent(String(inv.id))}`);
    }

    res.render('customer_payment_methods', {
      settings,
      invoice: inv,
      invoices: [inv],
      customer: customer || profile,
      paymentChannels: activeChannels,
      paymentMode: 'single',
      paymentTotalAmount: Number(inv.amount || 0) || 0,
      paymentPeriods: formatBulkInvoicePeriods([inv]),
      paymentCreateAction: `/customer/payment/create/${encodeURIComponent(String(inv.id))}`
    });
  } catch (error) {
    logger.error(`[Payment] Select method error: ${error.message}`);
    if (req.session) req.session._msg = { type: 'danger', text: error.message };
    res.redirect('/customer/dashboard#billing');
  }
});

router.get('/payment/static/bulk', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  const settings = getSettingsWithCache();

  try {
    const invoices = getLoggedCustomerUnpaidInvoices(profile.id);
    if (invoices.length < 2) throw new Error('Bayar Semua membutuhkan minimal dua tagihan yang belum dibayar.');
    const customer = customerSvc.getCustomerById(profile.id) || profile;
    const attempt = getOrReserveStaticPayment({
      customerId: profile.id,
      invoiceIds: invoices.map((invoice) => invoice.id),
      expiresInMinutes: resolveDynamicQrisExpiryMinutes(settings)
    });
    const qrisPayload = buildRequiredDynamicQrisPayload(settings, attempt.exactAmount);
    const qrisDataUrl = await buildDynamicQrisDataUrl(qrisPayload);
    return res.render('static_qris_payment', {
      settings,
      invoice: invoices[0],
      invoices,
      customer,
      qrisUrl: '',
      qrisPayload,
      qrisDataUrl,
      exactAmount: attempt.exactAmount,
      baseAmount: attempt.amount,
      qrisCode: attempt.uniqueCode,
      expiresAt: new Date(Math.min(new Date(attempt.expires_at).getTime(), new Date(getStaticQrisHours().closesAt).getTime())).toISOString(),
      isBulkPayment: true,
      statusUrl: `/customer/payment/static/bulk/status?a=${encodeURIComponent(String(attempt.id))}`,
      isLoggedIn: true,
      backUrl: '/customer/dashboard#billing-section',
      methodSelectionUrl: '/customer/payment/select/bulk',
      pageTitle: 'Bayar Semua dengan QRIS Dinamis'
    });
  } catch (error) {
    logger.error(`[QRIS Dynamic][Bulk] ${error.message}`);
    return redirectCustomerBilling(req, res, error.message || 'Gagal membuat QRIS dinamis.');
  }
});

router.get('/payment/static/bulk/status', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, message: 'Sesi pelanggan berakhir.' });

  try {
    const attempt = paymentAttemptSvc.getAttemptById(req.query.a);
    if (!attempt || Number(attempt.customer_id) !== Number(profile.id) || String(attempt.gateway || '').toLowerCase() !== 'static') {
      return res.status(404).json({ ok: false, message: 'Transaksi QRIS tidak ditemukan.' });
    }
    const invoices = attempt.invoiceIds.map((id) => billingSvc.getInvoiceById(id)).filter(Boolean);
    const paid = invoices.length === attempt.invoiceIds.length && invoices.every((invoice) => String(invoice.status || '').toLowerCase() === 'paid');
    if (paid && attempt.status !== 'paid') {
      paymentAttemptSvc.updateAttemptStatus(attempt.id, 'paid', { message: 'Pembayaran berhasil diverifikasi.' });
    }
    const state = paymentAttemptSvc.getPublicState(paymentAttemptSvc.getAttemptById(attempt.id));
    const receiptInvoice = invoices[0];
    return res.json({
      ok: true,
      status: paid ? 'paid' : state?.state || 'pending',
      paid,
      paidAt: state?.paidAt || invoices.find((invoice) => invoice.paid_at)?.paid_at || null,
      amount: state?.exactAmount || attempt.exactAmount,
      expiresAt: state?.expiresAt || null,
      receiptUrl: paid && receiptInvoice ? `/customer/invoices/${receiptInvoice.id}/print?style=receipt` : ''
    });
  } catch (error) {
    logger.error(`[QRIS Dynamic][Bulk Status] ${error.message}`);
    return res.status(500).json({ ok: false, message: 'Gagal cek status pembayaran.' });
  }
});

router.get('/payment/static/:invoiceId', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.redirect('/customer/login');

  const settings = getSettingsWithCache();

  try {
    let invoice = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!invoice) throw new Error('Tagihan tidak ditemukan');
    if (String(invoice.status || '').toLowerCase() === 'paid') throw new Error('Tagihan ini sudah lunas.');
    if (Number(invoice.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid untuk akun ini.');
    invoice = resolveCustomerPayableInvoice(profile.id, invoice, 'QRIS Portal Pelanggan');
    if (!invoice) throw new Error('Periode layanan aktif sudah lunas.');

    const customer = customerSvc.getCustomerById(invoice.customer_id);
    const attempt = getOrReserveStaticPayment({
      customerId: invoice.customer_id,
      invoiceIds: [invoice.id],
      expiresInMinutes: resolveDynamicQrisExpiryMinutes(settings)
    });
    const qrisPayload = buildRequiredDynamicQrisPayload(settings, attempt.exactAmount);
    const qrisDataUrl = await buildDynamicQrisDataUrl(qrisPayload);
    res.render('static_qris_payment', {
      settings,
      invoice,
      customer,
      qrisUrl: String(settings.qris_static_qr_url || '').trim(),
      qrisPayload,
      qrisDataUrl,
      exactAmount: attempt.exactAmount,
      baseAmount: attempt.amount,
      qrisCode: attempt.uniqueCode,
      expiresAt: new Date(Math.min(new Date(attempt.expires_at).getTime(), new Date(getStaticQrisHours().closesAt).getTime())).toISOString(),
      statusUrl: `/customer/payment/static/${encodeURIComponent(String(invoice.id))}/status?a=${encodeURIComponent(String(attempt.id))}`,
      isLoggedIn: true,
      backUrl: '/customer/dashboard#billing-section',
      methodSelectionUrl: `/customer/payment/select/${encodeURIComponent(String(invoice.id))}`,
      pageTitle: 'QRIS Dinamis'
    });
  } catch (error) {
    req.session._msg = { type: 'danger', text: error.message || 'Gagal membuka pembayaran online cadangan.' };
    return res.redirect('/customer/dashboard#billing-section');
  }
});

router.get('/payment/static/:invoiceId/status', async (req, res) => {
  const profile = getSessionCustomer(req);
  if (!profile) return res.status(401).json({ ok: false, message: 'Sesi pelanggan berakhir.' });

  try {
    const invoice = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!invoice) return res.status(404).json({ ok: false, message: 'Tagihan tidak ditemukan.' });
    if (Number(invoice.customer_id) !== Number(profile.id)) return res.status(403).json({ ok: false, message: 'Tagihan tidak valid untuk akun ini.' });
    let attempt = paymentAttemptSvc.getAttemptById(req.query.a);
    if (!attempt) {
      attempt = paymentAttemptSvc.getAttemptByGatewayReference({ gateway: 'static', orderId: `STATIC-${invoice.id}` });
    }
    if (!attempt || Number(attempt.customer_id) !== Number(profile.id) ||
      String(attempt.gateway || '').toLowerCase() !== 'static' || !sameInvoiceIdList(attempt.invoiceIds, [invoice.id])) {
      return res.status(404).json({ ok: false, message: 'Transaksi QRIS tidak ditemukan.' });
    }
    if (String(invoice.status || '').toLowerCase() === 'paid') {
      if (attempt && attempt.status !== 'paid') {
        paymentAttemptSvc.updateAttemptStatus(attempt.id, 'paid', { message: 'Pembayaran berhasil diverifikasi.' });
        attempt = paymentAttemptSvc.getAttemptById(attempt.id);
      }
    }
    const paid = String(invoice.status || '').toLowerCase() === 'paid';
    const attemptState = paymentAttemptSvc.getPublicState(attempt);
    return res.json({
      ok: true,
      invoiceId: Number(invoice.id || 0) || 0,
      status: paid ? 'paid' : attemptState?.state || 'pending',
      paid,
      paidAt: invoice.paid_at || null,
      amount: Number(invoice.amount || 0) || 0,
      expiresAt: attemptState?.expiresAt || null,
      receiptUrl: paid
        ? `/customer/invoices/${invoice.id}/print?style=receipt`
        : ''
    });
  } catch (error) {
    logger.error(`[QRIS Static][Status] ${error.message}`);
    return res.status(500).json({ ok: false, message: 'Gagal cek status pembayaran.' });
  }
});

/**
 * Webhook Callback (Multi-Gateway)
 */
router.get('/payment/callback', (req, res) => {
  res.json({ success: true, message: 'OK. Use POST for gateway notifications.' });
});
router.head('/payment/callback', (req, res) => res.status(200).end());

function normalizeGatewayPaidStatus(statusValue, gatewayName = '') {
  const value = String(statusValue || '').trim().toUpperCase();
  if (!value) return '';
  if (['PAID', 'SUCCESS', 'SETTLED', 'SETTLEMENT', 'CAPTURE', '00'].includes(value)) return 'paid';
  if (gatewayName === 'midtrans' && ['SETTLEMENT', 'CAPTURE'].includes(value)) return 'paid';
  return String(statusValue || '').trim();
}

function getGatewayOrderLookupValues(...values) {
  return [...new Set(values
    .map((value) => String(value || '').trim())
    .filter(Boolean)
  )];
}

router.post('/payment/callback', express.json(), async (req, res) => {
  const settings = getSettingsWithCache();
  const tripaySignature = req.headers['x-callback-signature'];
  const midtransSignature = req.headers['x-callback-token']; // Midtrans usually uses Basic Auth or IP whitelist, but let's check payload
  
  const jsonBody = req.rawBody || JSON.stringify(req.body || {});
  let gatewayOrderId = null;
  let gatewayReferenceId = null;
  let status = null;
  let gateway = null;

  // --- DETEKSI TRIPAY ---
  if (tripaySignature) {
    if (paymentSvc.verifyTripayWebhook(jsonBody, tripaySignature, settings.tripay_private_key)) {
      const { merchant_ref, reference, status: tpStatus } = req.body;
      gatewayOrderId = String(merchant_ref || '') || null;
      gatewayReferenceId = String(reference || '') || null;
      status = paymentSvc.normalizeProviderStatus(tpStatus, 'tripay');
      gateway = 'Tripay';
    } else {
      logger.error(`[Webhook] Signature Tripay tidak valid ref=${req.body?.merchant_ref || '-'} reference=${req.body?.reference || '-'} status=${req.body?.status || '-'}`);
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  } 
  // --- DETEKSI MIDTRANS ---
  else if (req.body.transaction_status && req.body.order_id) {
    const serverKey = settings.midtrans_server_key;
    if (paymentSvc.verifyMidtransWebhook(req.body, serverKey)) {
      const { order_id, transaction_status, fraud_status } = req.body;
      gatewayOrderId = String(order_id || '') || null;
      status = paymentSvc.normalizeProviderStatus(transaction_status, 'midtrans');
      if (String(transaction_status || '').toLowerCase() === 'capture' && fraud_status && String(fraud_status).toLowerCase() !== 'accept') {
        status = String(fraud_status).toLowerCase() === 'deny' ? 'failed' : 'pending';
      }
      gateway = 'Midtrans';
    } else {
      logger.error('[Webhook] Signature Midtrans tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  }
  // --- DETEKSI XENDIT ---
  else if (req.body.external_id && req.body.status && !tripaySignature) {
    // Xendit callback usually includes x-callback-token in headers
    if (!isStrongXenditCallbackToken(settings.xendit_callback_token)) {
      logger.error('[Webhook] Xendit callback token belum dikonfigurasi dengan aman');
      return res.status(503).json({ success: false, message: 'Xendit callback token not configured' });
    }
    const xenditToken = req.headers['x-callback-token'];
    if (xenditToken === settings.xendit_callback_token) {
      const { external_id, status: xStatus } = req.body;
      gatewayOrderId = String(external_id || '') || null;
      status = paymentSvc.normalizeProviderStatus(xStatus, 'xendit');
      gateway = 'Xendit';
    } else {
      logger.error('[Webhook] Callback Token Xendit tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }
  }
  // --- DETEKSI DUITKU ---
  else if (req.body.merchantCode && req.body.merchantOrderId && req.body.resultCode) {
    if (paymentSvc.verifyDuitkuWebhook(req.body, settings.duitku_api_key)) {
      const { merchantOrderId, resultCode } = req.body;
      gatewayOrderId = String(merchantOrderId || '') || null;
      status = paymentSvc.normalizeProviderStatus(resultCode, 'duitku');
      gateway = 'Duitku';
    } else {
      logger.error('[Webhook] Signature Duitku tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  }

  if (gateway && status && status !== 'paid') {
    logger.info(`[Webhook] ${gateway} callback diterima tapi status belum lunas: order=${gatewayOrderId || '-'} ref=${gatewayReferenceId || '-'} status=${status}`);
  }

  let paymentEventId = null;
  let paymentEventEntityType = '';
  let paymentEventEntityId = null;
  let paymentEventFailure = null;
  if (gateway && status === 'paid') {
    const claimed = paymentIntegritySvc.claimEvent({
      provider: gateway,
      eventKey: paymentIntegritySvc.buildGatewayEventKey({
        orderId: gatewayOrderId,
        referenceId: gatewayReferenceId,
        payload: req.body
      }),
      payload: req.body
    });
    if (!claimed.claimed) {
      logger.info(`[Webhook] Duplikat ${gateway} diabaikan event=${claimed.event?.id || '-'} order=${gatewayOrderId || '-'} ref=${gatewayReferenceId || '-'}`);
      return res.json({ success: true, duplicate: true });
    }
    paymentEventId = Number(claimed.event?.id || 0) || null;
    res.once('finish', () => {
      if (!paymentEventId) return;
      try {
        if (paymentEventFailure || res.statusCode >= 500) {
          paymentIntegritySvc.failEvent(paymentEventId, paymentEventFailure || `HTTP ${res.statusCode}`);
        } else {
          paymentIntegritySvc.completeEvent(paymentEventId, {
            entityType: paymentEventEntityType,
            entityId: paymentEventEntityId
          });
        }
      } catch (eventError) {
        logger.error(`[Webhook] Gagal memperbarui jurnal event pembayaran #${paymentEventId}: ${eventError.message}`);
      }
    });
  }

  const customerPaymentAttempt = gateway
    ? paymentAttemptSvc.getAttemptByGatewayReference({
        gateway,
        orderId: gatewayOrderId,
        reference: gatewayReferenceId
      })
    : null;
  if (customerPaymentAttempt) {
    paymentEventEntityType = customerPaymentAttempt.invoiceIds.length > 1 ? 'invoice_bulk' : 'invoice';
    paymentEventEntityId = Number(customerPaymentAttempt.invoiceIds[0] || 0) || null;
    try {
      if (status === 'paid') {
        await paymentAttemptSvc.settleAttempt(customerPaymentAttempt.id, {
          paidBy: gateway,
          note: `Otomatis via Webhook ${gateway}`,
          actor: {
            type: 'system', id: null, name: `Webhook ${gateway}`,
            ip: req.ip, userAgent: req.headers['user-agent'] || ''
          },
          message: 'Pembayaran berhasil diverifikasi.',
          payload: req.body
        });
      } else {
        paymentAttemptSvc.updateAttemptStatus(customerPaymentAttempt.id, status || 'unknown', {
          message: status === 'pending'
            ? 'Pembayaran masih menunggu penyelesaian.'
            : status === 'expired'
              ? 'Waktu pembayaran sudah berakhir.'
              : status === 'failed'
                ? 'Pembayaran tidak berhasil diproses.'
                : 'Status pembayaran belum dapat dipastikan.',
          payload: req.body,
          checked: true
        });
      }
      return res.json({ success: true });
    } catch (error) {
      paymentEventFailure = error;
      logger.error(`[Webhook] Gagal memproses payment attempt #${customerPaymentAttempt.id}: ${error.message}`);
      return res.status(500).json({ success: false, message: 'Status diterima tetapi gagal diterapkan.' });
    }
  }

  if (paymentIntegritySvc.hasGatewayAttemptClaim({
    gateway,
    orderId: gatewayOrderId,
    reference: gatewayReferenceId
  })) {
    paymentEventFailure = new Error('Order atau referensi gateway bertentangan dengan transaksi tersimpan.');
    logger.error(`[Webhook] Konflik payment attempt gateway=${gateway} order=${gatewayOrderId || '-'}`);
    return res.status(503).json({ success: false, message: 'Transaksi perlu diperiksa admin.' });
  }

  if ((gatewayOrderId || gatewayReferenceId) && ['pending', 'expired', 'failed'].includes(status)) {
    const order = findPublicVoucherOrderByGatewayRefs(gatewayOrderId, gatewayReferenceId);
    if (order) {
      paymentEventEntityType = 'public_voucher_order';
      paymentEventEntityId = Number(order.id || 0) || null;
      if (order.payment_gateway !== 'static' && !['paid', 'fulfilled'].includes(String(order.status || '').toLowerCase())) {
        db.prepare('UPDATE public_voucher_orders SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
          .run(status, order.id);
      }
      return res.json({ success: true });
    }
  }

  if ((gatewayOrderId || gatewayReferenceId) && status === 'paid') {
    const order = findPublicVoucherOrderByGatewayRefs(gatewayOrderId, gatewayReferenceId);
    if (order) {
      const orderId = Number(order.id || 0);
      if (!Number.isFinite(orderId) || orderId <= 0) return res.json({ success: true });
      paymentEventEntityType = 'public_voucher_order';
      paymentEventEntityId = orderId;

      logger.info(`[Webhook] Pembayaran diterima via ${gateway} untuk Voucher Order ID: ${orderId}`);

      if (String(order.status) !== 'paid' && String(order.status) !== 'fulfilled') {
        db.prepare(`
          UPDATE public_voucher_orders
          SET status='paid', paid_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
          WHERE id=?
        `).run(orderId);
      }

      const fresh = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
      if (!fresh) return res.json({ success: true });
      if (String(fresh.status) === 'fulfilled' && fresh.voucher_code) return res.json({ success: true });

      // The paid state is durable; a worker retries issuance even if gateway callbacks stop.
      const fulfillment = await require('../services/publicVoucherFulfillmentService').fulfill(orderId);
      return res.json({ success: true, processing: !fulfillment.ok });

    }

    const legacyMatch = paymentIntegritySvc.findLegacyGatewayInvoices({
      gateway, orderId: gatewayOrderId, reference: gatewayReferenceId
    });
    if (legacyMatch.ambiguous) {
      paymentEventFailure = new Error('Nomor order gateway dipakai lebih dari satu pelanggan.');
      logger.error(`[Webhook] Konflik identitas order gateway=${gateway} order=${gatewayOrderId || '-'}`);
      return res.status(503).json({ success: false, message: 'Transaksi perlu diperiksa admin.' });
    }
    const paymentInfoInvoice = legacyMatch.invoices[0] || null;
    const bulkMeta = extractBulkPaymentMetadata(paymentInfoInvoice?.payment_payload);
    if (bulkMeta && bulkMeta.invoiceIds.length > 1) {
      if (!paymentIntegritySvc.validateLegacyBulkInvoices(legacyMatch.invoices, bulkMeta)) {
        paymentEventFailure = new Error('Daftar atau nominal tagihan gabungan tidak cocok dengan order gateway.');
        logger.error(`[Webhook] Identitas Bayar Semua tidak cocok gateway=${gateway} order=${gatewayOrderId || '-'}`);
        return res.status(503).json({ success: false, message: 'Transaksi perlu diperiksa admin.' });
      }
      const bulkInvoices = sortInvoicesForBulkPayment(bulkMeta.invoiceIds.map((invoiceId) => billingSvc.getInvoiceById(invoiceId)));
      paymentEventEntityType = 'invoice_bulk';
      paymentEventEntityId = Number(bulkInvoices[0]?.id || 0) || null;

      logger.info(`[Webhook] Pembayaran gabungan diterima via ${gateway}: ${bulkInvoices.map((invoice) => `INV-${invoice.id}`).join(', ')}`);
      const paidNow = [];
      for (const invoice of bulkInvoices) {
        if (String(invoice.status || '').toLowerCase() === 'paid') continue;
        billingSvc.markAsPaid(invoice.id, gateway, `Otomatis via Webhook ${gateway} - bayar gabungan ${bulkInvoices.length} tagihan`, {
          type: 'system',
          id: null,
          name: `Webhook ${gateway}`,
          ip: req.ip,
          userAgent: req.headers['user-agent'] || ''
        });
        paidNow.push(invoice);
      }

      const firstInvoice = bulkInvoices[0];
      const customer = customerSvc.getCustomerById(firstInvoice.customer_id);
      if (customer && ['suspended', 'inactive'].includes(String(customer.status || '').toLowerCase())) {
        const prepaidCoverage = billingSvc.getPaymentCoverage(customer.id);
        if (prepaidCoverage.covered) {
          logger.info(`[Webhook] Mengaktifkan kembali pelanggan ${customer.name} secara otomatis setelah bayar gabungan.`);
          await customerSvc.activateCustomer(customer.id);
        }
      }

      try {
        if (customer && paidNow.length > 0) {
          const ready = await whatsappGateway.ensureReady(15000);
          if (!ready) throw new Error('WhatsApp belum siap');
          if (!customer.phone) throw new Error('Nomor WhatsApp pelanggan kosong');
          const totalPaid = bulkInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount || 0) || 0), 0);
          const periods = formatBulkInvoicePeriods(bulkInvoices);
          const msg = `✅ *PEMBAYARAN BERHASIL*\n\nTerima kasih Kak *${customer.name}*,\n\nPembayaran gabungan tagihan internet periode *${periods}* telah kami terima via *${gateway}*.\n\n💰 *Total:* Rp ${totalPaid.toLocaleString('id-ID')}\n🕒 *Waktu:* ${new Date().toLocaleString('id-ID')}\n\nStatus tagihan yang dibayar sudah lunas.`;
          await whatsappGateway.sendText(customer.phone, msg);
        }
      } catch (waErr) {
        logger.error(`[Webhook] Gagal kirim notif WA gabungan: ${waErr.message}`);
      }

      return res.json({ success: true });
    }

    if (legacyMatch.invoices.length !== 1 || bulkMeta) {
      paymentEventFailure = new Error('Order gateway tidak terhubung ke satu tagihan yang valid.');
      logger.error(`[Webhook] Order tidak cocok dengan tagihan gateway=${gateway} order=${gatewayOrderId || '-'}`);
      return res.status(503).json({ success: false, message: 'Transaksi perlu diperiksa admin.' });
    }
    const idNum = Number(paymentInfoInvoice.id);

    logger.info(`[Webhook] Pembayaran diterima via ${gateway} untuk Invoice ID: ${idNum}`);
    paymentEventEntityType = 'invoice';
    paymentEventEntityId = idNum;

    const checkInv = billingSvc.getInvoiceById(idNum);
    if (checkInv && checkInv.status !== 'paid') {
      billingSvc.markAsPaid(idNum, gateway, `Otomatis via Webhook ${gateway}`, {
        type: 'system',
        id: null,
        name: `Webhook ${gateway}`,
        ip: req.ip,
        userAgent: req.headers['user-agent'] || ''
      });

      const customer = customerSvc.getCustomerById(checkInv.customer_id);
      
      try {
        const ready = await whatsappGateway.ensureReady(15000);
        if (!ready) {
          throw new Error('WhatsApp belum siap');
        }
        if (!customer.phone) {
          throw new Error('Nomor WhatsApp pelanggan kosong');
        }
        const msg = `✅ *PEMBAYARAN BERHASIL*\n\nTerima kasih Kak *${customer.name}*,\n\nPembayaran tagihan internet periode *${checkInv.period_month}/${checkInv.period_year}* telah kami terima via *${gateway}*.\n\n💰 *Total:* Rp ${checkInv.amount.toLocaleString('id-ID')}\n📅 *Waktu:* ${new Date().toLocaleString('id-ID')}\n\nStatus layanan Anda kini telah aktif. Selamat berinternet kembali! 🚀`;
        const sent = await whatsappTemplateMedia.sendTemplateMessage(
          customer.phone,
          buildPaidWhatsappMessage(customer, checkInv, gateway, settings, resolveRequestBaseUrl(req)),
          'paid',
          { baseUrl: resolveRequestBaseUrl(req) }
        );
        if (!sent) {
          throw new Error('sendWA mengembalikan gagal');
        }
      } catch (waErr) {
        logger.error(`[Webhook] Gagal kirim notif WA: ${waErr.message}`);
      }

      if (customer && ['suspended', 'inactive'].includes(String(customer.status || '').toLowerCase())) {
        const prepaidCoverage = billingSvc.getPaymentCoverage(customer.id);
        if (prepaidCoverage.covered) {
          logger.info(`[Webhook] Mengaktifkan kembali pelanggan ${customer.name} secara otomatis.`);
          await customerSvc.activateCustomer(customer.id);
        }
      }
    }
  }

  res.json({ success: true });
});

module.exports = router;
