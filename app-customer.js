const express = require('express');
const helmet = require('helmet');
const path = require('path');
const dns = require('dns');
require('dotenv').config();
process.env.TZ = process.env.TZ || 'Asia/Jakarta';
const crypto = require('crypto');
const { logger } = require('./config/logger');
const db = require('./config/database');
const customerSvc = require('./services/customerService');
const whatsappGateway = require('./services/whatsappGatewayService');
const { normalizePhoneDigits, formatPhoneDisplay, buildWhatsAppLink } = require('./services/phoneService');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const { loginRateLimiter, agentLoginRateLimiter } = require('./middleware/loginRateLimiter');
const { createReportOnlyCsp } = require('./middleware/reportOnlyCsp');
const {
  csrfProtection,
  ensureCsrfToken,
  installCsrfHtmlInjector
} = require('./middleware/csrfProtection');
const { scheduleAutoBackup } = require('./services/backupService');
const { getCriticalSecurityIssues, isStrongAdminApiKey } = require('./config/security');
const {
  installSafeRedirectMiddleware,
  getRuntimeConfigurationWarnings,
  isSelfUpdateEnabled,
  isUsablePaymentNotifSecret
} = require('./config/runtimeSafety');

// Prefer IPv4 to avoid AggregateError (IPv6 timeouts) on some servers
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

// Handle unhandled promise rejections to prevent silent crashes
process.on('unhandledRejection', (reason, promise) => {
  const errorMsg = reason instanceof Error ? reason.stack : JSON.stringify(reason);
  logger.error(`Unhandled Rejection: ${errorMsg}`);
});

// Keep the app alive if external libraries emit uncaught runtime errors
// during transient MikroTik connectivity failures.
process.on('uncaughtException', (err) => {
  const errorMsg = err instanceof Error ? err.stack : String(err);
  logger.error(`uncaughtException: ${errorMsg}`);
});

// Settings Management
const session = require('express-session');
const { getSetting, getSettingsWithCache } = require('./config/settingsManager');
const {
  DEFAULT_OPERATOR_LOGO,
  DEFAULT_PWA_LOGO,
  resolveBranding,
  backfillBrandingSnapshots
} = require('./services/brandingService');
const { SUPPORTED_LANGS, FALLBACK_LANG, normalizeLang, t } = require('./config/i18n');
const { createSqliteSessionStore } = require('./config/sqliteSessionStore');
const billingSvc = require('./services/billingService');
const agentSvc = require('./services/agentService');
const paymentAttemptSvc = require('./services/paymentAttemptService');
const paymentAmountSvc = require('./services/paymentAmountService');
const operationalAlertWebhookSvc = require('./services/operationalAlertWebhookService');
const {
  buildCustomerCheckBillingLink,
  buildCustomerPortalLoginLink,
  buildPublicInvoicePrintLink,
  buildPublicInvoiceReceiptLink,
  formatInvoiceDueDate,
  defaultPaidWhatsappTemplate,
  fillWhatsappTemplate,
  ensureDueDateLine,
  resolveRequestBaseUrl
} = require('./services/publicLinkService');
const {
  buildAiKnowledge,
  buildAiKnowledgeText
} = require('./services/aiKnowledgeService');

// Inisialisasi aplikasi Express
const app = express();
app.locals.formatBillingDateTime = require('./services/timeZoneService').formatBillingDateTime;
app.locals.parseBillingTimestamp = require('./services/timeZoneService').parseBillingTimestamp;
app.locals.invoiceBreakdown = require('./services/invoiceAmountPresentationService').invoiceBreakdown;

backfillBrandingSnapshots(db, getSettingsWithCache());

function buildPortalManifest(portalKey = 'customer') {
  const settings = getSettingsWithCache();
  const branding = resolveBranding(settings);
  const companyName = branding.operator.brandName;
  const logoSrc = branding.operator.pwaLogoUrl || DEFAULT_PWA_LOGO;
  const logo192 = logoSrc === DEFAULT_PWA_LOGO ? '/img/sickas-pwa-192.png' : logoSrc;
  const portalMap = {
    customer: {
      id: '/pwa/customer',
      name: 'SICKAS Pelanggan',
      shortName: 'SICKAS',
      startUrl: '/customer/login?source=pwa',
      scope: '/customer/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    },
    admin: {
      id: '/pwa/admin',
      name: 'SICKAS Admin',
      shortName: 'SICKAS',
      startUrl: '/admin?source=pwa',
      scope: '/admin/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    },
    tech: {
      id: '/pwa/tech',
      name: 'SICKAS Teknisi',
      shortName: 'Teknisi',
      startUrl: '/tech/login?source=pwa',
      scope: '/tech/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    },
    agent: {
      id: '/pwa/agent',
      name: 'SICKAS Agen',
      shortName: 'Agen',
      startUrl: '/agent/login?source=pwa',
      scope: '/agent/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    },
    collector: {
      id: '/pwa/collector',
      name: 'SICKAS Kolektor',
      shortName: 'Kolektor',
      startUrl: '/collector/login?source=pwa',
      scope: '/collector/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    },
    sales: {
      id: '/pwa/sales',
      name: 'SICKAS Sales',
      shortName: 'Sales',
      startUrl: '/sales/login?source=pwa',
      scope: '/sales/',
      themeColor: '#073dcc',
      backgroundColor: '#f5f8ff'
    }
  };
  const portal = portalMap[portalKey] || portalMap.customer;
  return {
    id: portal.id,
    name: portal.name,
    short_name: portal.shortName,
    description: portal.name.includes(companyName) ? portal.name : `${portal.name} ${companyName}`,
    start_url: portal.startUrl,
    scope: portal.scope,
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    launch_handler: {
      client_mode: ['navigate-existing', 'auto']
    },
    orientation: 'portrait',
    background_color: portal.backgroundColor,
    theme_color: portal.themeColor,
    icons: [
      { src: logo192, sizes: '192x192', purpose: 'any maskable' },
      { src: logoSrc, sizes: '512x512', purpose: 'any maskable' },
      { src: '/img/pwa-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }
    ]
  };
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const manifestMap = {
    '/manifest.webmanifest': 'customer',
    '/admin/manifest.webmanifest': 'admin',
    '/tech/manifest.webmanifest': 'tech',
    '/agent/manifest.webmanifest': 'agent',
    '/collector/manifest.webmanifest': 'collector',
    '/sales/manifest.webmanifest': 'sales'
  };
  const portalKey = manifestMap[req.path];
  if (!portalKey) return next();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.type('application/manifest+json');
  return res.send(buildPortalManifest(portalKey));
});

const bootSettings = getSettingsWithCache();
const bootSecurityIssues = getCriticalSecurityIssues(bootSettings);
if (bootSecurityIssues.length) {
  logger.warn(`[security] Instalasi belum aman penuh: ${bootSecurityIssues.join('; ')}. Aplikasi tetap dijalankan supaya konfigurasi awal bisa diselesaikan dari Admin.`);
}

const isProduction = process.env.NODE_ENV === 'production';
const cookieSecure = getSetting('cookie_secure', isProduction);
// Produksi berjalan di belakang reverse proxy lokal (Nginx). Memercayai hanya
// loopback membuat req.ip membaca IP pelanggan tanpa menerima spoofing dari
// koneksi publik langsung.
const trustProxy = getSetting('trust_proxy', isProduction ? 'loopback' : false);
const DEFAULT_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REMEMBER_ME_SESSION_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const CUSTOMER_PERSISTENT_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const sessionCookieName = String(getSetting('session_cookie_name', 'billing.sid') || 'billing.sid').trim() || 'billing.sid';
const sessionCookieDomain = String(getSetting('session_cookie_domain', '') || '').trim();
const rawSessionCookieSameSite = String(getSetting('session_cookie_same_site', 'lax') || 'lax').trim().toLowerCase();
const sessionCookieSameSite = ['lax', 'strict', 'none'].includes(rawSessionCookieSameSite)
  ? rawSessionCookieSameSite
  : 'lax';
const sessionStore = createSqliteSessionStore({
  defaultMaxAgeMs: REMEMBER_ME_SESSION_MAX_AGE_MS,
  cleanupIntervalMs: 30 * 60 * 1000,
});

function applySessionLifetime(sessionState) {
  if (!sessionState || !sessionState.cookie) return;
  const keepSignedIn = Boolean(sessionState.rememberMe || sessionState.adminRememberMe);
  const maxAge = sessionState.customerPersistentLogin
    ? CUSTOMER_PERSISTENT_SESSION_MAX_AGE_MS
    : (keepSignedIn ? REMEMBER_ME_SESSION_MAX_AGE_MS : DEFAULT_SESSION_MAX_AGE_MS);
  sessionState.cookie.maxAge = maxAge;
}

if (trustProxy) {
  app.set('trust proxy', trustProxy === true ? 1 : trustProxy);
}

installSafeRedirectMiddleware(app);

// Middleware dasar
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));
app.use(createReportOnlyCsp());
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf?.toString('utf8') || '';
  }
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(session({
  name: sessionCookieName,
  secret: getSetting('session_secret', ''),
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    secure: Boolean(cookieSecure),
    httpOnly: true,
    sameSite: sessionCookieSameSite,
    ...(sessionCookieDomain ? { domain: sessionCookieDomain } : {}),
    maxAge: DEFAULT_SESSION_MAX_AGE_MS
  }
}));

app.use((req, res, next) => {
  applySessionLifetime(req.session);
  next();
});

app.use(ensureCsrfToken);
app.use(installCsrfHtmlInjector);
app.use([
  '/admin/login',
  '/customer/login',
  '/customer/login-otp',
  '/tech/login',
  '/collector/login'
], loginRateLimiter);
app.use('/agent/login', agentLoginRateLimiter);
app.use(csrfProtection);

app.get('/api/csrf-token', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  return res.json({
    success: true,
    csrfToken: String(req.session?.csrfToken || '')
  });
});

app.post('/api/ops/v1/uptime-webhook', (req, res) => {
  const configuredSecret = operationalAlertWebhookSvc.getConfiguredSecret();
  if (!configuredSecret) {
    return res.status(503).json({ success: false, error: 'ops_webhook_not_configured' });
  }
  const providedSecret = String(
    req.get('x-sickas-ops-token') ||
    String(req.get('authorization') || '').replace(/^Bearer\s+/i, '') ||
    ''
  );
  if (!operationalAlertWebhookSvc.verifyWebhookSecret(providedSecret)) {
    return res.status(401).json({ success: false, error: 'invalid_ops_webhook_token' });
  }
  try {
    const result = operationalAlertWebhookSvc.dispatchUptimeAlert(req.body);
    return res.status(result.ignored ? 202 : 200).json({ success: true, ...result });
  } catch (error) {
    logger.error(`[OpsWebhook] Gagal memproses alert Uptime Kuma: ${error.stack || error.message || error}`);
    return res.status(500).json({ success: false, error: 'ops_webhook_failed' });
  }
});

app.use((req, res, next) => {
  const settings = getSettingsWithCache();
  const branding = resolveBranding(settings);
  res.locals.settings = settings;
  res.locals.branding = branding;
  res.locals.runtimeWarnings = getRuntimeConfigurationWarnings(settings, process.env);
  res.locals.selfUpdateEnabled = isSelfUpdateEnabled(settings, process.env);
  res.locals.companyLogoUrl = branding.operator.logoUrl || DEFAULT_OPERATOR_LOGO;
  res.locals.pwaLogoUrl = branding.operator.pwaLogoUrl || DEFAULT_PWA_LOGO;
  res.locals.normalizePhoneDigits = normalizePhoneDigits;
  res.locals.formatPhoneDisplay = formatPhoneDisplay;
  res.locals.buildWhatsAppLink = buildWhatsAppLink;
  next();
});

// i18n middleware (aman: hanya teks UI, tidak mengubah logic fitur)
app.use((req, res, next) => {
  if (req.query && typeof req.query.lang === 'string') {
    const requested = normalizeLang(req.query.lang);
    req.session.lang = requested;
  }
  const saved = req.session?.lang || getSetting('default_lang', FALLBACK_LANG);
  const lang = normalizeLang(saved);
  res.locals.lang = lang;
  res.locals.availableLangs = Array.from(SUPPORTED_LANGS);
  res.locals.t = (key, fallback = '') => t(lang, key, fallback);
  next();
});

app.get('/lang/:lang', (req, res) => {
  const targetLang = normalizeLang(req.params.lang);
  req.session.lang = targetLang;
  const referer = req.get('referer');
  if (referer) return res.redirect(referer);
  return res.redirect('/');
});

const runtimeWarnings = getRuntimeConfigurationWarnings(bootSettings, process.env);
runtimeWarnings.forEach((item) => {
  logger.warn(`[Runtime] ${item.text}`);
});

// Konstanta
const VERSION = '2.0.0';

function extractRequestApiKey(req) {
  const auth = String(req.headers.authorization || '').trim();
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  return String(
    req.headers['x-api-key'] ||
    req.headers['x-whatsapp-api-key'] ||
    req.headers.apikey ||
    bearer ||
    req.query?.api_key ||
    req.query?.apikey ||
    req.query?.key ||
    req.query?.token ||
    req.body?.api_key ||
    req.body?.apikey ||
    ''
  ).trim();
}

function getWhatsappApiKey() {
  const dedicatedKey = String(getSetting('whatsapp_api_key', '') || '').trim();
  if (dedicatedKey) return dedicatedKey;
  return String(getSetting('admin_api_key', '') || '').trim();
}

function requireWhatsappApiKey(req, res, next) {
  const configuredKey = getWhatsappApiKey();
  if (!isStrongAdminApiKey(configuredKey)) {
    return res.status(503).json({
      success: false,
      error: 'whatsapp_api_key_not_configured',
      message: 'WhatsApp API key belum diatur atau terlalu lemah.'
    });
  }
  const providedKey = extractRequestApiKey(req);
  if (!providedKey || providedKey !== configuredKey) {
    return res.status(401).json({
      success: false,
      error: 'unauthorized',
      message: 'API key tidak valid.'
    });
  }
  return next();
}

app.get('/api/whatsapp/status', requireWhatsappApiKey, async (req, res) => {
  try {
    const whatsappStatus = await whatsappGateway.getStatus();
    return res.json({
      success: true,
      enabled: Boolean(getSetting('whatsapp_enabled', false)),
      provider: whatsappStatus?.provider || 'local',
      connection: whatsappStatus?.connection || 'unknown',
      reason: whatsappStatus?.reason || '',
      user: whatsappStatus?.user || null
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message || 'Gagal membaca status WhatsApp.'
    });
  }
});

app.post('/api/whatsapp/send-message', requireWhatsappApiKey, async (req, res) => {
  try {
    if (!getSetting('whatsapp_enabled', false)) {
      return res.status(503).json({
        success: false,
        error: 'whatsapp_disabled',
        message: 'WhatsApp bot sedang nonaktif.'
      });
    }

    const to = String(req.body?.number || req.body?.phone || req.body?.to || req.body?.target || '').trim();
    const message = String(req.body?.message || req.body?.text || req.body?.body || '').trim();
    if (!to) return res.status(400).json({ success: false, error: 'missing_number', message: 'Nomor tujuan wajib diisi.' });
    if (!message) return res.status(400).json({ success: false, error: 'missing_message', message: 'Pesan wajib diisi.' });
    if (message.length > 5000) return res.status(400).json({ success: false, error: 'message_too_long', message: 'Pesan maksimal 5000 karakter.' });

    const whatsappStatus = await whatsappGateway.getStatus();
    const ready = await whatsappGateway.ensureReady(15000);
    if (!ready) {
      return res.status(503).json({
        success: false,
        error: 'whatsapp_not_ready',
        message: 'WhatsApp bot belum terhubung.',
        connection: whatsappStatus?.connection || 'unknown'
      });
    }

    const sent = await whatsappGateway.sendText(to, message);
    if (!sent) {
      return res.status(502).json({
        success: false,
        error: 'send_failed',
        message: 'WhatsApp gagal mengirim pesan.'
      });
    }

    return res.json({
      success: true,
      message: 'Pesan WhatsApp berhasil dikirim.',
      data: {
        number: normalizePhoneDigits(to),
        length: message.length
      }
    });
  } catch (error) {
    logger.error(`[WA API] Gagal send-message: ${error.stack || error.message || error}`);
    return res.status(500).json({
      success: false,
      error: error.message || 'Gagal mengirim WhatsApp.'
    });
  }
});

function firstWebhookTextValue(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function findWebhookValue(source, keys = [], depth = 0) {
  if (!source || typeof source !== 'object' || depth > 4) return '';
  for (const key of keys) {
    const direct = source[key];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    if (typeof direct === 'number' && Number.isFinite(direct)) return String(direct);
  }
  for (const value of Object.values(source)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findWebhookValue(item, keys, depth + 1);
        if (found) return found;
      }
    } else if (value && typeof value === 'object') {
      const found = findWebhookValue(value, keys, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function extractIncomingWhatsappPayload(body = {}) {
  const source = body?.data && typeof body.data === 'object' ? body.data : body;
  const numberRaw = firstWebhookTextValue(
    source.number,
    source.phone,
    source.from,
    source.remoteJid,
    source.chatId,
    source.sender,
    source.participant,
    findWebhookValue(source, ['number', 'phone', 'from', 'remoteJid', 'chatId', 'sender', 'participant'])
  );
  const text = firstWebhookTextValue(
    source.message,
    source.text,
    source.body,
    source.caption,
    source.conversation,
    source.content,
    source.messageText,
    findWebhookValue(source, ['message', 'text', 'body', 'caption', 'conversation', 'content', 'messageText'])
  );
  return {
    number: normalizePhoneDigits(String(numberRaw || '').replace(/@.+$/, '')),
    text: String(text || '').trim(),
    rawNumber: numberRaw
  };
}

function formatRupiah(value) {
  return `Rp ${Number(value || 0).toLocaleString('id-ID')}`;
}

function buildIncomingWhatsappReply({ customer, text, settings, req }) {
  const normalized = String(text || '').trim().toLowerCase();
  const companyName = settings?.company_header || 'SICKAS';
  const wantsMenu = !normalized || ['menu', 'halo', 'hallo', 'hai', 'hi', 'hello', 'bantuan', 'help'].includes(normalized);
  if (wantsMenu) {
    return [
      `Halo${customer?.name ? ` Kak ${customer.name}` : ''}, selamat datang di ${companyName}.`,
      '',
      'Silakan balas dengan angka:',
      '1. Cek tagihan',
      '2. Cara bayar',
      '3. Lapor gangguan',
      '4. Hubungi admin'
    ].join('\n');
  }

  const wantsBill = normalized === '1'
    || normalized.includes('tagihan')
    || normalized.includes('cek bayar')
    || normalized.includes('cek pembayaran')
    || normalized.includes('invoice');
  if (wantsBill) {
    if (!customer) {
      return 'Nomor WhatsApp ini belum ditemukan di data pelanggan. Silakan kirim nama/ID pelanggan atau hubungi admin.';
    }
    const invoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id) || [];
    if (!invoices.length) {
      return `Halo Kak ${customer.name}, tagihan aktif belum ditemukan. Terima kasih.`;
    }
    const total = invoices.reduce((sum, inv) => sum + (Number(inv.amount || 0) || 0), 0);
    const rows = invoices.slice(0, 5).map((inv, index) => {
      const period = [inv.period_month, inv.period_year].filter(Boolean).join('/') || `INV-${inv.id}`;
      return `${index + 1}. ${period} - ${formatRupiah(inv.amount)}`;
    });
    return [
      `Tagihan Kak ${customer.name}:`,
      ...rows,
      '',
      `Total: ${formatRupiah(total)}`,
      `Link cek/bayar: ${buildCustomerCheckBillingLink(customer, { baseUrl: resolveRequestBaseUrl(req) })}`
    ].join('\n');
  }

  if (normalized === '2' || normalized.includes('cara bayar') || normalized.includes('bayar')) {
    return `Cara bayar dapat dibuka melalui link cek tagihan. Balas 1 atau ketik "cek tagihan" untuk melihat nominal dan link pembayaran.`;
  }

  if (normalized === '3' || normalized.includes('gangguan') || normalized.includes('lapor')) {
    return 'Laporan gangguan diterima. Mohon kirim detail kendala, nama pelanggan, dan alamat singkat agar teknisi/admin bisa mengecek.';
  }

  if (normalized === '4' || normalized.includes('admin')) {
    return 'Baik, pesan Kakak akan diteruskan ke admin. Mohon tunggu sebentar.';
  }

  return '';
}

app.post('/api/whatsapp/chatsmart-webhook', requireWhatsappApiKey, async (req, res) => {
  try {
    const payload = extractIncomingWhatsappPayload(req.body || {});
    const text = payload.text;
    const from = payload.number;
    const fromMe = Boolean(req.body?.fromMe || req.body?.from_me || req.body?.key?.fromMe || req.body?.data?.fromMe || req.body?.data?.from_me);

    logger.info(`[WA Webhook] incoming from=${from || payload.rawNumber || '-'} fromMe=${fromMe ? 1 : 0} text="${String(text || '').replace(/\r?\n/g, ' ').slice(0, 180)}"`);
    if (fromMe || !from || !text) {
      return res.json({ success: true, processed: false });
    }

    const settings = getSettingsWithCache();
    const customer = customerSvc.findCustomerByAny(from);
    const reply = buildIncomingWhatsappReply({ customer, text, settings, req });
    if (reply) {
      const sendDirect = ['1', 'true', 'yes'].includes(String(req.query?.send_direct || req.body?.send_direct || '').toLowerCase());
      if (sendDirect) {
        await whatsappGateway.sendText(from, reply);
      }
      const responseJson = ['1', 'true', 'yes'].includes(String(req.query?.response_json || req.body?.response_json || '').toLowerCase());
      if (responseJson || sendDirect) {
        return res.json({ success: true, processed: true, replied: true, text: reply, message: reply });
      }
      return res.type('text/plain').send(reply);
    }
    return res.json({ success: true, processed: true, replied: false });
  } catch (error) {
    logger.error(`[WA Webhook] Gagal proses ChatSmart webhook: ${error.stack || error.message || error}`);
    return res.status(500).json({ success: false, error: error.message || 'Gagal proses webhook WhatsApp.' });
  }
});

const insertWebhookPaymentNotif = db.prepare(`
  INSERT INTO webhook_payment_notifs (service, content, parsed_amount, parsed_ok, ip, user_agent)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const updateWebhookPaymentNotifMatch = db.prepare(`
  UPDATE webhook_payment_notifs
  SET matched_invoice_id = ?
  WHERE id = ?
`);

const updateWebhookPaymentNotifAgentTopupMatch = db.prepare(`
  UPDATE webhook_payment_notifs
  SET matched_agent_topup_id = ?
  WHERE id = ?
`);

const selectRecentDuplicateWebhookMatched = db.prepare(`
  SELECT id, matched_invoice_id, matched_agent_topup_id, matched_speed_boost_id, matched_voucher_order_id, created_at
  FROM webhook_payment_notifs
  WHERE service = ?
    AND content = ?
    AND parsed_amount = ?
    AND id != ?
    AND created_at >= datetime('now', '-2 day')
    AND (matched_invoice_id IS NOT NULL OR matched_agent_topup_id IS NOT NULL OR matched_speed_boost_id IS NOT NULL OR matched_voucher_order_id IS NOT NULL)
  ORDER BY id DESC
  LIMIT 1
`);

const selectInvoiceByUniqueAmount = db.prepare(`
  SELECT i.id, i.customer_id, i.status, i.amount, i.qris_amount_unique, i.qris_unique_code, i.notes,
         c.status as customer_status
  FROM invoices i
  JOIN customers c ON c.id = i.customer_id
  WHERE i.status = 'unpaid' AND i.qris_amount_unique = ?
  ORDER BY i.id DESC
  LIMIT 20
`);

const updateInvoiceQrisPaidNotif = db.prepare(`
  UPDATE invoices
  SET qris_paid_notif_id=?
  WHERE id=?
`);

const countUnpaidInvoicesForCustomer = db.prepare(`SELECT COUNT(1) as c FROM invoices WHERE customer_id=? AND status='unpaid'`);

const insertDigiflazzWebhookLog = db.prepare(`
  INSERT INTO digiflazz_webhook_logs (ref_id, status, signature, signature_ok, matched_agent_tx_id, ip, payload)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const selectAgentPulsaTxByRefId = db.prepare(`
  SELECT id, agent_id, amount_buy, amount_sell, digi_refunded, digi_status
  FROM agent_transactions
  WHERE type = 'pulsa' AND digi_ref_id = ?
  ORDER BY id DESC
  LIMIT 1
`);

const updateAgentPulsaTxFromWebhook = db.prepare(`
  UPDATE agent_transactions
  SET digi_status = ?,
      digi_trx_id = ?,
      digi_sn = ?,
      digi_message = ?,
      digi_price = ?
  WHERE id = ?
`);

const markAgentPulsaRefunded = db.prepare(`UPDATE agent_transactions SET digi_refunded = 1 WHERE id = ?`);

const getAgentByIdForWebhook = db.prepare(`SELECT id, balance FROM agents WHERE id = ?`);
const updateAgentBalanceForWebhook = db.prepare(`UPDATE agents SET balance = ? WHERE id = ?`);
const insertAgentTxRefund = db.prepare(`
  INSERT INTO agent_transactions (
    agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note
  ) VALUES (?, 'topup', ?, ?, 0, ?, ?, ?)
`);

function normalizeDigiflazzStatus(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'sukses' || s === 'success') return 'success';
  if (s === 'gagal' || s === 'failed') return 'failed';
  if (s === 'pending' || s === 'process' || s === 'processing') return 'pending';
  return 'pending';
}

function getIp(req) {
  return String((req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.ip || '');
}

function normalizeAmountCandidate(raw) {
  let text = String(raw || '').replace(/\s+/g, '').replace(/[^\d.,]/g, '');
  if (!text) return null;

  const lastDot = text.lastIndexOf('.');
  const lastComma = text.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalSep = lastDot > lastComma ? '.' : ',';
    const thousandsSep = decimalSep === '.' ? ',' : '.';
    const parts = text.split(decimalSep);
    const tail = parts[parts.length - 1] || '';
    text = text.replace(new RegExp(`\\${thousandsSep}`, 'g'), '');
    if (tail.length <= 2) text = text.split(decimalSep)[0];
    else text = text.replace(new RegExp(`\\${decimalSep}`, 'g'), '');
  } else if (lastComma >= 0) {
    const parts = text.split(',');
    const tail = parts[parts.length - 1] || '';
    text = tail.length === 2 ? parts.slice(0, -1).join('') : parts.join('');
  } else if (lastDot >= 0) {
    const parts = text.split('.');
    const tail = parts[parts.length - 1] || '';
    text = tail.length === 2 ? parts.slice(0, -1).join('') : parts.join('');
  }

  const digits = text.replace(/[^\d]/g, '');
  if (!digits) return null;
  const amount = Number.parseInt(digits, 10);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function pushAmountCandidate(target, raw) {
  const amount = normalizeAmountCandidate(raw);
  if (amount && !target.includes(amount)) target.push(amount);
}

function firstTextValue(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function buildPaymentNotificationInput(body = {}) {
  const payload = body && typeof body === 'object' ? body : {};
  const nestedNotification = payload.notification && typeof payload.notification === 'object' ? payload.notification : {};
  const nestedData = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const appName = firstTextValue(
    payload.service,
    payload.app,
    payload.app_name,
    payload.appName,
    payload.package,
    payload.package_name,
    payload.packageName,
    payload.source,
    nestedNotification.service,
    nestedNotification.app,
    nestedNotification.appName,
    nestedNotification.packageName,
    nestedData.service,
    nestedData.app,
    nestedData.appName
  );
  const title = firstTextValue(
    payload.title,
    payload.notification_title,
    payload.notificationTitle,
    payload.subject,
    nestedNotification.title,
    nestedData.title
  );
  const text = firstTextValue(
    payload.content,
    payload.text,
    payload.message,
    payload.body,
    payload.notification,
    payload.data,
    payload.notification_text,
    payload.notificationText,
    nestedNotification.content,
    nestedNotification.text,
    nestedNotification.message,
    nestedNotification.body,
    nestedData.content,
    nestedData.text,
    nestedData.message
  );
  const bigText = firstTextValue(
    payload.big_text,
    payload.bigText,
    payload.extra_text,
    payload.extraText,
    payload.sub_text,
    payload.subText,
    payload.summary,
    nestedNotification.big_text,
    nestedNotification.bigText,
    nestedNotification.extraText,
    nestedNotification.subText,
    nestedNotification.summary,
    nestedData.bigText,
    nestedData.summary
  );
  const amount = firstTextValue(
    payload.amount,
    payload.nominal,
    payload.value,
    payload.total,
    nestedNotification.amount,
    nestedData.amount,
    nestedData.nominal,
    nestedData.total
  );
  const parts = [title, text, bigText, amount].filter(Boolean);
  return {
    service: appName || 'NOTIFICATION',
    content: parts.length ? parts.join('\n') : firstTextValue(payload.raw, payload.raw_text, payload.rawText)
  };
}

function isLikelyOutgoingPaymentNotification(content) {
  const text = String(content || '').toLowerCase();
  if (!text) return false;

  const incomingHints = [
    'masuk',
    'menerima',
    'diterima',
    'terima uang',
    'uang masuk',
    'saldo bertambah',
    'dana masuk',
    'qris masuk',
    'pembayaran diterima',
    'kredit',
    'credit'
  ];
  if (incomingHints.some((hint) => text.includes(hint))) return false;

  const outgoingHints = [
    'mengirim',
    'kirim uang',
    'terkirim',
    'transfer keluar',
    'saldo berkurang',
    'top up',
    'topup',
    'isi saldo',
    'bayar ke',
    'pembayaran ke',
    'belanja',
    'pembelian',
    'tarik saldo',
    'withdraw'
  ];
  return outgoingHints.some((hint) => text.includes(hint));
}

function parseRupiahAmountsFromNotification(content) {
  const text = String(content || '').replace(/\u00A0/g, ' ').trim();
  if (!text) return [];

  const amounts = [];
  const patterns = [
    /(?:\+\s*)?(?:Rp\.?\s*|IDR\s*)([0-9][0-9.,]*)/gi,
    /(?:\bRp\.?\s*|IDR\s*)(?:\+|:|=)?\s*([0-9][0-9.,]*)/gi,
    /(?:sebesar|senilai|nominal|masuk|diterima|terima|menerima|saldo\s+masuk|payment|pembayaran|setoran|kredit|credit)\s*(?:saldo\s*)?(?:\bRp\.?\s*)?(?:\+|:|=)?\s*([0-9][0-9.,]*)/gi,
    /([0-9][0-9.,]*)\s*(?:telah\s+)?(?:masuk|diterima|ditambahkan|credited)/gi
  ];

  for (const re of patterns) {
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match[1]) pushAmountCandidate(amounts, match[1]);
    }
  }

  return amounts;
}

function resolvePaymentNotificationMatch(amounts = []) {
  const owners = new Map();
  const checked = [];
  const addCandidate = (ownerKey, candidate) => {
    const key = ownerKey || `${candidate.kind}:${candidate.id}`;
    if (!owners.has(key)) owners.set(key, { ownerKey: key, candidates: [] });
    const group = owners.get(key);
    if (!group.candidates.some((item) => item.kind === candidate.kind && item.id === candidate.id)) {
      group.candidates.push(candidate);
    }
  };

  for (const amount of Array.isArray(amounts) ? amounts : []) {
    const invoices = selectInvoiceByUniqueAmount.all(amount);
    const attempts = paymentAttemptSvc.findOpenExactAmountAttempts(amount);
    const topups = agentSvc.listPendingAgentTopupsByPayAmount(amount);
    const boosts = require('./services/customerSpeedBoostService').findPending(amount);
    const vouchers = require('./services/publicVoucherStaticPaymentService').findPending(amount);
    for (const voucher of vouchers) addCandidate(`public-voucher:${voucher.id}`, {kind:'public_voucher',id:Number(voucher.id),amount,row:voucher});
    for (const boost of boosts) addCandidate(`speed-boost:${boost.id}`, {kind:'speed_boost',id:Number(boost.id),amount,row:boost});
    checked.push({
      amount,
      invoices: invoices.map((row) => Number(row.id)),
      attempts: attempts.map((row) => Number(row.id)),
      topups: topups.map((row) => Number(row.id))
    });
    for (const invoice of invoices) {
      addCandidate(paymentAmountSvc.invoiceOwnerKey(invoice.customer_id, [invoice.id]), {
        kind: 'invoice', id: Number(invoice.id), amount, row: invoice
      });
    }
    for (const attempt of attempts) {
      addCandidate(paymentAmountSvc.invoiceOwnerKey(attempt.customer_id, attempt.invoiceIds), {
        kind: 'attempt', id: Number(attempt.id), amount, row: attempt
      });
    }
    for (const topup of topups) {
      addCandidate(paymentAmountSvc.agentTopupOwnerKey(topup.id), {
        kind: 'agent_topup', id: Number(topup.id), amount, row: topup
      });
    }
  }

  const groups = [...owners.values()];
  if (groups.length !== 1) {
    return {
      amount: null,
      attempt: null,
      invoice: null,
      agentTopup: null,
      checked,
      ambiguous: groups.length > 1 ? groups : []
    };
  }

  const candidates = groups[0].candidates;
  const selected = candidates.find((item) => item.kind === 'attempt')
    || candidates.find((item) => item.kind === 'invoice')
    || candidates.find((item) => item.kind === 'agent_topup')
    || candidates.find((item) => item.kind === 'speed_boost')
    || candidates.find((item) => item.kind === 'public_voucher');
  const conflictingClaims = paymentAmountSvc.getConflictingAmountClaims(selected?.amount, groups[0].ownerKey);
  if (conflictingClaims.length) {
    return {
      amount: null,
      attempt: null,
      invoice: null,
      agentTopup: null,
      checked,
      ambiguous: [groups[0], ...conflictingClaims.map((claim) => ({ ownerKey: claim.ownerKey || `${claim.source}:${claim.id}` }))]
    };
  }
  return {
    amount: Number(selected?.amount || 0) || null,
    attempt: selected?.kind === 'attempt' ? selected.row : null,
    invoice: selected?.kind === 'invoice' ? selected.row : null,
    agentTopup: selected?.kind === 'agent_topup' ? selected.row : null,
    speedBoost: selected?.kind === 'speed_boost' ? selected.row : null,
    publicVoucher: selected?.kind === 'public_voucher' ? selected.row : null,
    checked,
    ambiguous: []
  };
}

function appendInvoiceNote(existingNotes, noteLine) {
  const current = String(existingNotes || '').trim();
  const next = String(noteLine || '').trim();
  if (!next) return current;
  return current ? `${current}\n${next}` : next;
}

function buildWebhookPaidWhatsappMessage(customer, invoice, gateway, settings, baseUrl) {
  const template = String(
    settings?.whatsapp_paid_message ||
    defaultPaidWhatsappTemplate(settings?.company_header || 'ISP')
  ).trim();
  const billingLink = buildCustomerCheckBillingLink(customer, { baseUrl });
  const invoiceLink = buildPublicInvoicePrintLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl });
  const receiptLink = buildPublicInvoiceReceiptLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl });
  const paymentProofLink = receiptLink || invoiceLink || billingLink;
  const dueDateText = formatInvoiceDueDate(invoice, customer);
  return ensureDueDateLine(fillWhatsappTemplate(template, {
    nama: customer?.name || 'Pelanggan',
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
  }), dueDateText);
}

async function trySendWebhookPaidWhatsapp(req, customerId, invoiceId, gatewayLabel) {
  try {
    const settings = getSettingsWithCache();
    if (!settings?.whatsapp_enabled) return false;
    const customer = customerSvc.getCustomerById(customerId);
    const invoice = billingSvc.getInvoiceById(invoiceId);
    if (!customer || !invoice || !customer.phone) return false;
    const ready = await whatsappGateway.ensureReady(12000);
    if (!ready) throw new Error('WhatsApp belum siap');
    const ok = await whatsappGateway.sendText(
      customer.phone,
      buildWebhookPaidWhatsappMessage(customer, invoice, gatewayLabel, settings, resolveRequestBaseUrl(req))
    );
    if (!ok) throw new Error('Gateway WhatsApp mengembalikan gagal');
    return true;
  } catch (error) {
    logger.error(`[WEBHOOK][payment-notif] Gagal kirim notif lunas WA: ${error?.message || error}`);
    return false;
  }
}

app.post('/api/webhook/v1/payment-notif', async (req, res) => {
  const payload = req.body || {};
  const providedSecret = firstTextValue(
    payload.secret_key,
    payload.secret,
    payload.token,
    req.headers['x-webhook-secret'],
    req.headers['x-payment-secret'],
    req.headers['x-api-key']
  );
  const notificationInput = buildPaymentNotificationInput(payload);
  const service = notificationInput.service;
  const content = notificationInput.content;
  const expected = String(
    process.env.MY_WEBHOOK_SECRET ||
    getSetting('payment_notif_secret', '') ||
    ''
  ).trim();

  if (!isUsablePaymentNotifSecret(expected)) {
    logger.error('[WEBHOOK][payment-notif] payment_notif_secret / MY_WEBHOOK_SECRET belum valid. Request ditolak.');
    return res.status(403).send('Forbidden');
  }

  const providedSecretBuffer = Buffer.from(String(providedSecret || ''), 'utf8');
  const expectedSecretBuffer = Buffer.from(expected, 'utf8');
  const secretMatches = providedSecretBuffer.length === expectedSecretBuffer.length
    && crypto.timingSafeEqual(providedSecretBuffer, expectedSecretBuffer);
  if (!secretMatches) {
    logger.warn(`[WEBHOOK][payment-notif] Forbidden: secret_key mismatch. service=${String(service || '-')}`);
    return res.status(403).send('Forbidden');
  }

  const rawText = String(content || '');
  logger.info(`[WEBHOOK][payment-notif] IN service=${String(service || '-')} content="${rawText.replace(/\r?\n/g, ' ').slice(0, 500)}"`);

  try {
    const ignoredOutgoing = isLikelyOutgoingPaymentNotification(rawText);
    const amountCandidates = parseRupiahAmountsFromNotification(rawText);
    const paymentMatch = ignoredOutgoing
      ? { amount: null, attempt: null, invoice: null, agentTopup: null, checked: [], ambiguous: [] }
      : resolvePaymentNotificationMatch(amountCandidates);
    const paymentAttemptMatch = paymentMatch.attempt;
    const qrisInvoiceMatch = paymentMatch.invoice;
    const agentTopupOrderMatch = paymentMatch.agentTopup;
    const speedBoostMatch = paymentMatch.speedBoost;
    const publicVoucherMatch = paymentMatch.publicVoucher;
    const amount = paymentMatch.amount || amountCandidates[0] || null;
    const ip = String((req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.ip || '');
    const ua = String(req.get('user-agent') || '');
    let notifId = null;
    try {
      const r = insertWebhookPaymentNotif.run(
        String(service || ''),
        rawText,
        amount != null ? amount : null,
        amount != null ? 1 : 0,
        ip,
        ua
      );
      notifId = Number(r?.lastInsertRowid || 0) || null;
    } catch (e) {
      logger.error(`[WEBHOOK][payment-notif] DB log insert failed: ${e && e.message ? e.message : String(e)}`);
    }

    let matchedInvoiceId = null;
    let matchedAgentTopupId = null;
    let matchedSpeedBoostId = null;
    let matchedVoucherOrderId = null;
    if (amount != null) {
      try {
        const normalizedService = String(service || '');
        if (paymentMatch.ambiguous.length) {
          logger.error(`[WEBHOOK][payment-notif] AMBIGUOUS blocked amounts=${amountCandidates.join(',')} owners=${paymentMatch.ambiguous.map((item) => item.ownerKey).join(' | ')}`);
          return res.status(200).json({
            status: 'processed', parsed: true, amount, amounts: amountCandidates,
            matched_invoice_id: null, matched_agent_topup_id: null, ambiguous: true
          });
        }
        const duplicateCandidate = notifId
          ? amountCandidates
              .map((candidateAmount) => selectRecentDuplicateWebhookMatched.get(normalizedService, rawText, candidateAmount, notifId))
              .find(Boolean)
          : null;
        const duplicateMatched = paymentAmountSvc.shouldTreatNotificationAsDuplicate(
          duplicateCandidate,
          paymentMatch
        ) ? duplicateCandidate : null;

        if (duplicateCandidate && !duplicateMatched) {
          logger.warn(
            `[WEBHOOK][payment-notif] Repeated amount belongs to a new active owner; processing service=${normalizedService || '-'} amount=${amount} prior_notif=${duplicateCandidate.id || '-'}`
          );
        }

        const duplicateMatchedInvoiceId = duplicateMatched
          ? (Number(duplicateMatched.matched_invoice_id || 0) || null)
          : null;
        const duplicateMatchedAgentTopupId = duplicateMatched
          ? (Number(duplicateMatched.matched_agent_topup_id || 0) || null)
          : null;
        if (duplicateMatched) {
          matchedVoucherOrderId = Number(duplicateMatched.matched_voucher_order_id || 0) || null;
          if (notifId && matchedVoucherOrderId) db.prepare('UPDATE webhook_payment_notifs SET matched_voucher_order_id=? WHERE id=?').run(matchedVoucherOrderId,notifId);
          matchedSpeedBoostId = Number(duplicateMatched.matched_speed_boost_id || 0) || null;
          if (notifId && matchedSpeedBoostId) db.prepare('UPDATE webhook_payment_notifs SET matched_speed_boost_id=? WHERE id=?').run(matchedSpeedBoostId,notifId);
          matchedInvoiceId = duplicateMatchedInvoiceId;
          matchedAgentTopupId = duplicateMatchedAgentTopupId;
          if (notifId && matchedInvoiceId) {
            try { updateWebhookPaymentNotifMatch.run(matchedInvoiceId, notifId); } catch {}
          }
          if (notifId && matchedAgentTopupId) {
            try { updateWebhookPaymentNotifAgentTopupMatch.run(matchedAgentTopupId, notifId); } catch {}
          }
          logger.warn(
            `[WEBHOOK][payment-notif] DUPLICATE ignored service=${normalizedService || '-'} amount=${amount} prior_notif=${duplicateMatched.id || '-'} prior_invoice=${matchedInvoiceId || '-'} prior_agent_topup=${matchedAgentTopupId || '-'}`
          );
          return res.status(200).json({
            status: 'processed',
            parsed: true,
            amount,
            amounts: amountCandidates,
            matched_invoice_id: matchedInvoiceId,
            matched_agent_topup_id: matchedAgentTopupId,
            matched_voucher_order_id: matchedVoucherOrderId,
            duplicate: true
          });
        }
        if (ignoredOutgoing) {
          logger.warn(`[WEBHOOK][payment-notif] IGNORED outgoing/debit notification service=${normalizedService || '-'} amount=${amount || '-'} content="${rawText.replace(/\r?\n/g, ' ').slice(0, 240)}"`);
        } else if (paymentAttemptMatch) {
          const isDynamicQris = String(paymentAttemptMatch.gateway || '').toLowerCase() === 'static';
          const settled = await paymentAttemptSvc.settleAttempt(paymentAttemptMatch.id, {
            paidBy: isDynamicQris ? 'QRIS Dinamis' : String(service || 'Transfer Bank').toUpperCase(),
            note: `${isDynamicQris ? 'AUTO-QRIS DINAMIS' : 'AUTO-TRANSFER'}: cocok nominal unik Rp ${amount} (service=${String(service || '-')}, notif=${notifId || '-'})`,
            actor: {
              type: 'system', id: null, name: isDynamicQris ? 'Webhook QRIS Dinamis' : 'Webhook Transfer Manual', ip, userAgent: ua
            },
            message: isDynamicQris
              ? 'Pembayaran QRIS dinamis berhasil diverifikasi otomatis.'
              : 'Transfer berhasil terdeteksi dan diverifikasi otomatis.',
            payload: payload
          });
          matchedInvoiceId = Number(settled?.invoiceIds?.[0] || 0) || null;
          if (notifId && matchedInvoiceId) {
            try { updateWebhookPaymentNotifMatch.run(matchedInvoiceId, notifId); } catch {}
          }
          logger.info(`[WEBHOOK][payment-notif] MATCH payment_attempt=${paymentAttemptMatch.id} gateway=${paymentAttemptMatch.gateway} amount=${amount}`);
        } else if (qrisInvoiceMatch) {
          const inv = qrisInvoiceMatch;
          const invId = Number(inv.id || 0);
          const custId = Number(inv.customer_id || 0);
          if (invId > 0) {
            const noteLine = `AUTO-QRIS: cocok nominal unik Rp ${amount} (service=${String(service || '-')}, notif=${notifId || '-'})`;
            const nextNotes = appendInvoiceNote(inv.notes, noteLine);
            const paidOutcome = billingSvc.markAsPaid(invId, 'QRIS', nextNotes, {
              type: 'system',
              id: null,
              name: 'Webhook QRIS',
              ip,
              userAgent: ua
            });
            matchedInvoiceId = invId;

            if (notifId) {
              try { updateWebhookPaymentNotifMatch.run(invId, notifId); } catch {}
            }
            if (paidOutcome?.changes === 1) {
              if (notifId) updateInvoiceQrisPaidNotif.run(notifId, invId);
              await trySendWebhookPaidWhatsapp(req, custId, invId, String(service || 'QRIS').toUpperCase());

              if (custId > 0 && ['suspended', 'inactive'].includes(String(inv.customer_status || '').toLowerCase())) {
                const cnt = countUnpaidInvoicesForCustomer.get(custId);
                const unpaid = Number(cnt?.c || 0);
                if (unpaid === 0) {
                  try { await customerSvc.activateCustomer(custId); } catch (e) {
                    logger.error(`[WEBHOOK][payment-notif] Activate customer failed: ${e && e.message ? e.message : String(e)}`);
                  }
                }
              }
            } else {
              logger.warn(`[WEBHOOK][payment-notif] DUPLICATE invoice already paid invoice=${invId} amount=${amount}`);
            }

            logger.info(`[WEBHOOK][payment-notif] MATCH invoice=${invId} amount=${amount}`);
          }
        } else if (agentTopupOrderMatch) {
          const order = agentTopupOrderMatch;
          const orderId = Number(order.id || 0);
          if (orderId > 0) {
            const completed = agentSvc.completeAgentTopupOrder(orderId, notifId, String(service || 'QRIS').toUpperCase());
            matchedAgentTopupId = orderId;
            if (notifId) {
              try { updateWebhookPaymentNotifAgentTopupMatch.run(orderId, notifId); } catch {}
            }
            logger.info(
              `[WEBHOOK][payment-notif] MATCH agent_topup=${orderId} agent=${order.agent_id || '-'} amount=${amount} credited=${Number(completed?.creditedAmount || 0)}`
            );
          }
        } else if (speedBoostMatch) {
          require('./services/customerSpeedBoostService').settle(Number(speedBoostMatch.id),notifId);
          matchedSpeedBoostId = Number(speedBoostMatch.id);
        } else if (publicVoucherMatch) {
          await require('./services/publicVoucherStaticPaymentService').settle(publicVoucherMatch.id, notifId);
          matchedVoucherOrderId = Number(publicVoucherMatch.id);
        } else if (amountCandidates.length) {
          const reconciledPaid = paymentAmountSvc.findRecentlyPaidInvoiceByNotification(amountCandidates, rawText);
          if (reconciledPaid.invoice) {
            matchedInvoiceId = Number(reconciledPaid.invoice.id || 0) || null;
            if (notifId && matchedInvoiceId) {
              try { updateWebhookPaymentNotifMatch.run(matchedInvoiceId, notifId); } catch {}
            }
            logger.info(
              `[WEBHOOK][payment-notif] RECONCILED already-paid invoice=${matchedInvoiceId} customer=${reconciledPaid.invoice.customer_id || '-'} amount=${amount}`
            );
          } else {
            logger.warn(`[WEBHOOK][payment-notif] Tidak ada invoice/topup pending atau invoice lunas terverifikasi nama+nominal: ${amountCandidates.join(', ')}`);
          }
        }
      } catch (e) {
        logger.error(`[WEBHOOK][payment-notif] MATCH error: ${e && e.message ? e.message : String(e)}`);
      }
    }

    if (amount != null) {
      logger.info(`[WEBHOOK][payment-notif] PARSED service=${String(service || '-')} amount=${amount} candidates=${amountCandidates.join(',')}`);
      return res.status(200).json({
        status: 'processed',
        parsed: true,
        amount,
        amounts: amountCandidates,
        matched_invoice_id: matchedInvoiceId,
        matched_agent_topup_id: matchedAgentTopupId,
        matched_speed_boost_id: matchedSpeedBoostId,
        matched_voucher_order_id: matchedVoucherOrderId,
        ignored: ignoredOutgoing ? 'outgoing_payment' : false
      });
    }

    logger.error(`[WEBHOOK][payment-notif] FAILED parse: "${rawText.replace(/\r?\n/g, ' ').slice(0, 500)}"`);
    return res.status(200).json({ status: 'processed', parsed: false, amount: null });
  } catch (err) {
    logger.error(`[WEBHOOK][payment-notif] ERROR ${err && err.stack ? err.stack : String(err)}`);
    return res.status(200).json({ status: 'processed', parsed: false, amount: null });
  }
});

app.get('/webhook/digiflazz', (req, res) => {
  res.json({ success: true, message: 'OK. Use POST for Digiflazz webhook.' });
});
app.head('/webhook/digiflazz', (req, res) => res.status(200).end());
app.post('/webhook/digiflazz', async (req, res) => {
  const payload = req.body || {};
  const signature = req.headers['x-hub-signature'] || req.headers['x-digiflazz-delivery'];
  const eventName = String(req.headers['x-digiflazz-event'] || '').trim();
  const userAgent = String(req.headers['user-agent'] || '').trim();
  const secret = String(getSetting('digiflazz_webhook_secret', '') || '').trim();
  const expectedHookId = String(getSetting('digiflazz_webhook_id', '') || '').trim();

  if (!secret) return res.status(503).send('Webhook secret belum dikonfigurasi');
  if (!signature || typeof signature !== 'string') return res.status(401).send('Unauthorized');

  const raw = req.rawBody || JSON.stringify(payload);
  const selfSignature = 'sha1=' + crypto.createHmac('sha1', secret).update(raw).digest('hex');

  let sigOk = 0;
  try {
    const a = Buffer.from(String(signature));
    const b = Buffer.from(String(selfSignature));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) sigOk = 1;
  } catch (e) {
    sigOk = 0;
  }

  const data = payload?.data || {};
  const refId = String(data?.ref_id || '').trim();
  const vendorStatus = String(data?.status || '').trim();
  const vendorMessage = String(data?.message || '').trim();
  const vendorSn = String(data?.sn || '').trim();
  const vendorTrxId = String(data?.trx_id || '').trim();
  const vendorPrice = Math.max(0, Math.floor(Number(data?.price || 0) || 0));

  const ip = getIp(req);

  const pingHookId = String(payload?.hook_id || '').trim();
  if (!refId && payload && payload.sed && pingHookId) {
    try { insertDigiflazzWebhookLog.run('', eventName || 'ping', String(signature || ''), sigOk, null, ip, raw); } catch {}
    if (!sigOk) return res.status(401).send('Unauthorized');
    const hookIdOk = !expectedHookId || expectedHookId === pingHookId;
    logger.info(`[WEBHOOK][digiflazz] ping hook_id=${pingHookId} expected=${expectedHookId || '-'} ok=${hookIdOk ? 1 : 0} event=${eventName || '-'} ua=${userAgent || '-'} ip=${ip}`);
    return res.json({ success: true, type: 'ping', hook_id: pingHookId, hook_id_ok: hookIdOk });
  }

  if (!refId) {
    try { insertDigiflazzWebhookLog.run('', vendorStatus, String(signature || ''), sigOk, null, ip, raw); } catch {}
    return res.status(400).send('Invalid payload');
  }

  if (!sigOk) {
    try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, null, ip, raw); } catch {}
    return res.status(401).send('Unauthorized');
  }

  let matchedTxId = null;
  try {
    const tx = selectAgentPulsaTxByRefId.get(refId);
    matchedTxId = tx?.id || null;

    const nextStatus = normalizeDigiflazzStatus(vendorStatus);
    if (tx && tx.id) {
      updateAgentPulsaTxFromWebhook.run(
        nextStatus,
        vendorTrxId,
        vendorSn,
        vendorMessage,
        vendorPrice,
        tx.id
      );

      if (nextStatus === 'failed' && Number(tx.digi_refunded || 0) !== 1) {
        const runRefund = db.transaction(() => {
          const fresh = selectAgentPulsaTxByRefId.get(refId);
          if (!fresh || !fresh.id) return;
          if (Number(fresh.digi_refunded || 0) === 1) return;

          const agent = getAgentByIdForWebhook.get(fresh.agent_id);
          if (!agent) return;

          const amount = Math.max(0, Math.floor(Number(fresh.amount_sell || 0) || 0));
          const before = Number(agent.balance || 0);
          const after = before + amount;
          updateAgentBalanceForWebhook.run(after, fresh.agent_id);
          insertAgentTxRefund.run(
            fresh.agent_id,
            amount,
            amount,
            before,
            after,
            `REFUND Digiflazz webhook (tx#${fresh.id} ref=${refId})`
          );
          markAgentPulsaRefunded.run(fresh.id);
        });
        runRefund();
      }
    }
  } catch (e) {
    try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, matchedTxId, ip, raw); } catch {}
    return res.status(500).send('Internal Server Error');
  }

  try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, matchedTxId, ip, raw); } catch {}
  logger.info(`[WEBHOOK][digiflazz] event=${eventName || '-'} ua=${userAgent || '-'} ref=${refId} status=${vendorStatus} ok=${sigOk} match=${matchedTxId || '-'}`);
  return res.json({ success: true, ref_id: refId, matched_agent_tx_id: matchedTxId });
});

// Inisialisasi database billing
try {
  require('./config/database');
  logger.info('[DB] Billing database ready');
} catch (e) {
  logger.error('[DB] Database init failed:', e.message);
}

// Variabel global untuk modul lain yang masih membaca konfigurasi (mis. skrip utilitas)
global.appSettings = {
  port: getSetting('server_port', 4555),
  host: getSetting('server_host', 'localhost'),
  genieacsUrl: getSetting('genieacs_url', 'http://localhost:7557'),
  genieacsUsername: getSetting('genieacs_username', ''),
  genieacsPassword: getSetting('genieacs_password', ''),
  companyHeader: getSetting('company_header', 'SICKAS'),
  footerInfo: getSetting('footer_info', ''),
};

// Route untuk health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        version: VERSION
    });
});

// Redirect root ke portal pelanggan
app.get('/', (req, res) => {
  res.redirect('/customer/login');
});

// Alias singkat: /login → /customer/login
app.get('/login', (req, res) => {
  res.redirect('/customer/login');
});

// Halaman Isolir (Akses langsung dari redirect MikroTik)
app.get('/isolated', (req, res) => {
  const { getSettingsWithCache } = require('./config/settingsManager');
  const customerSvc = require('./services/customerService');
  const settings = getSettingsWithCache();
  const sessionCustomerId = Number(req.session?.customerId || 0);
  const sessionPhone = String(req.session?.phone || '').trim();
  const profile = sessionCustomerId > 0
    ? customerSvc.getCustomerById(sessionCustomerId)
    : (sessionPhone ? customerSvc.findCustomerByAny(sessionPhone) : null);
  const normalizedStatus = String(profile?.status || 'suspended').trim().toLowerCase();
  const isInactive = normalizedStatus === 'inactive';
  res.render('isolated', {
    company: settings.company_header || 'SICKAS',
    adminPhone: settings.company_phone || '',
    address: settings.company_address || '',
    accountState: isInactive ? 'inactive' : 'suspended',
    accountStateLabel: isInactive ? 'Nonaktif' : 'Terisolir',
    isolationNotice: String(
      isInactive
        ? 'Akun pelanggan Anda sedang nonaktif. Silakan hubungi admin untuk aktivasi atau informasi lanjutan.'
        : (settings.customer_isolation_notice ||
          'Layanan internet Anda sedang dinonaktifkan sementara karena masih ada tagihan yang belum lunas. Silakan cek tagihan atau hubungi admin bila membutuhkan bantuan.')
    ).trim()
  });
});

// Tambahkan view engine dan static
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

function getPublicAiKnowledge(req) {
  return buildAiKnowledge(getSettingsWithCache(), {
    baseUrl: resolveRequestBaseUrl(req),
    now: new Date()
  });
}

app.get(['/ai-knowledge', '/ai/knowledge'], (req, res, next) => {
  try {
    res.set('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=300');
    res.set('Content-Language', 'id');
    res.set('X-Robots-Tag', 'noindex, noarchive');
    return res.render('ai_knowledge', { knowledge: getPublicAiKnowledge(req) });
  } catch (error) {
    return next(error);
  }
});

app.get(['/ai-knowledge.txt', '/ai/knowledge.txt'], (req, res, next) => {
  try {
    res.set('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=300');
    res.set('Content-Language', 'id');
    res.set('X-Robots-Tag', 'noindex, noarchive');
    res.type('text/plain; charset=utf-8');
    return res.send(buildAiKnowledgeText(getPublicAiKnowledge(req)));
  } catch (error) {
    return next(error);
  }
});

app.use('/unduh', require('./routes/customerDownload').createRouter());
app.use(express.static(path.join(__dirname, 'public')));
// Mount customer portal
const customerPortal = require('./routes/customerPortal');
app.use('/customer', customerPortal);
app.get(/^\/inv(?:\/)?(\d+[a-f0-9]{8})(?:\/print)?$/i, (req, res) => {
  return res.redirect(`/customer${req.originalUrl}`);
});
app.get(/^\/i\/([A-Za-z0-9-]+)$/i, (req, res) => {
  return res.redirect(`/customer${req.originalUrl}`);
});

// Mount admin portal
app.use('/admin', require('./middleware/adminReportingPeriod').reportingPeriod);
const salesAdminPortal = require('./routes/salesAdminPortal');
app.use('/admin', salesAdminPortal);
const adminPortal = require('./routes/adminPortal');
app.use('/admin', adminPortal);

// Mount tech portal
const techPortal = require('./routes/techPortal');
app.use('/tech', techPortal);

// Mount agent portal
const agentPortal = require('./routes/agentPortal');
app.use('/agent', agentPortal);

// Mount collector portal
const collectorPortal = require('./routes/collectorPortal');
app.use('/collector', collectorPortal);

const salesPortal = require('./routes/salesPortal');
app.use('/sales', salesPortal);

// Fungsi untuk memulai server dengan penanganan port yang sudah digunakan
function startServer(portToUse) {
    logger.info(`Mencoba memulai server pada port ${portToUse}...`);
    const hostToUse = String(global.appSettings?.host || '').trim() || undefined;
    
    // Coba port alternatif jika port utama tidak tersedia
    try {
        const server = app.listen(portToUse, hostToUse, () => {
            logger.info(`Server berhasil berjalan pada port ${portToUse}`);
            logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
            // Update global.appSettings.port dengan port yang berhasil digunakan
            global.appSettings.port = portToUse.toString();
        }).on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                logger.warn(`PERINGATAN: Port ${portToUse} sudah digunakan, mencoba port alternatif...`);
                // Coba port alternatif (port + 1000)
                const alternativePort = portToUse + 1000;
                logger.info(`Mencoba port alternatif: ${alternativePort}`);
                
                // Buat server baru dengan port alternatif
                const alternativeServer = app.listen(alternativePort, hostToUse, () => {
                    logger.info(`Server berhasil berjalan pada port alternatif ${alternativePort}`);
                    logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
                    // Update global.appSettings.port dengan port yang berhasil digunakan
                    global.appSettings.port = alternativePort.toString();
                }).on('error', (altErr) => {
                    logger.error(`ERROR: Gagal memulai server pada port alternatif ${alternativePort}:`, altErr.message);
                    process.exit(1);
                });
            } else {
                logger.error('Error starting server:', err);
                process.exit(1);
            }
        });
    } catch (error) {
        logger.error(`Terjadi kesalahan saat memulai server:`, error);
        process.exit(1);
    }
}

// Mulai server dengan port dari konfigurasi aktif
const port = global.appSettings.port;
logger.info(`Attempting to start server on configured port: ${port}`);

// Mulai server dengan port dari konfigurasi
startServer(port);

function parseEnvFlag(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return null;
  if (['1', 'true', 'yes', 'y', 'on', 'enable', 'enabled'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off', 'disable', 'disabled'].includes(normalized)) return false;
  return null;
}

function shouldRunBackgroundWorkers() {
  const explicit =
    parseEnvFlag(process.env.BILLING_BACKGROUND_WORKER) ??
    parseEnvFlag(process.env.RUN_BACKGROUND_JOBS);
  if (explicit !== null) return explicit;

  const configuredPort = String(global.appSettings?.port || process.env.PORT || '').trim();
  if (configuredPort === '3001') return false;
  return true;
}

function shouldRunWhatsappWorker() {
  const explicit =
    parseEnvFlag(process.env.BILLING_WHATSAPP_WORKER) ??
    parseEnvFlag(process.env.RUN_WHATSAPP_BOT);
  if (explicit !== null) return explicit;
  return true;
}

function shouldRunNotificationWorkers() {
  const explicit =
    parseEnvFlag(process.env.BILLING_NOTIFICATION_WORKER) ??
    parseEnvFlag(process.env.RUN_NOTIFICATION_JOBS);
  // Antrean notifikasi dan rekonsiliasi status pembayaran tersimpan di database
  // masing-masing deployment. Keduanya harus tetap berjalan meskipun cron berat
  // (billing/monitoring) sengaja dimatikan pada sebuah instance.
  return explicit !== null ? explicit : true;
}

const backgroundWorkersEnabled = shouldRunBackgroundWorkers();
// Paid boost belongs to this database even when the heavy billing cron is disabled.
require('./services/customerSpeedBoostService').startWorker();
require('./services/publicVoucherFulfillmentService').startWorker();
const whatsappWorkerEnabled = shouldRunWhatsappWorker();
const notificationWorkersEnabled = shouldRunNotificationWorkers();
const configuredServicePort = Number(global.appSettings?.port || process.env.PORT || 0);
const isPort3001 = configuredServicePort === 3001;
if (!backgroundWorkersEnabled && isPort3001) {
  require('./services/cronService').startCronJobs({ billingOnly: true });
}
if (!backgroundWorkersEnabled && parseEnvFlag(process.env.BILLING_SERVICE_WORKER) !== false) {
  require('./services/serviceOrchestratorService').startWorker({ startDelayMs: 30000 });
}

function delayUntilSecondOfMinute(targetSecond, minimumDelayMs = 1000) {
  const targetMs = Math.max(0, Math.min(59, Number(targetSecond) || 0)) * 1000;
  const now = new Date();
  const elapsedMs = (now.getSeconds() * 1000) + now.getMilliseconds();
  let delayMs = targetMs - elapsedMs;
  if (delayMs < minimumDelayMs) delayMs += 60000;
  return delayMs;
}

// Penggunaan data harus dibaca oleh setiap instance billing. Collector ini
// terpisah dari cron tagihan agar port 3001 tidak menjalankan penagihan ganda.
// Kedua deployment dapat mengakses router yang sama. Fase berbeda mencegah
// polling lintas proses terjadi pada detik yang sama, termasuk jika hanya satu
// proses PM2 yang direstart. Usage menyusul sesudah monitoring dan memakai cache.
const usageCollectorStartDelayMs = delayUntilSecondOfMinute(isPort3001 ? 45 : 15);
require('./services/usageCollectorService').startCollectorService({
  startDelayMs: usageCollectorStartDelayMs
});

if (whatsappWorkerEnabled && getSetting('whatsapp_enabled', false) && whatsappGateway.getProvider() === 'local') {
  import('./services/whatsappBot.mjs')
    .then((mod) => mod.startWhatsAppBot())
    .catch((err) => logger.error('Gagal memulai WhatsApp bot:', err));
} else if (!whatsappWorkerEnabled) {
  logger.info(`[WA] Worker WhatsApp dinonaktifkan untuk port ${global.appSettings?.port || process.env.PORT || '-'}.`);
} else if (getSetting('whatsapp_enabled', false) && whatsappGateway.getProvider() === 'mpwa') {
  logger.info('[WA] Provider MPWA aktif, worker bot lokal tidak dijalankan.');
}

if (notificationWorkersEnabled) {
  const notificationQueueSvc = require('./services/notificationQueueService');
  notificationQueueSvc.startWorker();
  require('./services/dokuPaymentService').startWorker();
} else {
  logger.info(`[Notification] Worker antrean dan pembayaran dinonaktifkan untuk port ${global.appSettings?.port || process.env.PORT || '-'}.`);
}

// Rekonsiliasi voucher ringan berjalan pada setiap deployment karena database
// 3001 dan 3002 terpisah. Hanya voucher hilang/berbeda yang dikirim ulang.
require('./services/networkIntegrationService').startRadiusReconciliationWorker({
  startDelayMs: isPort3001 ? 90000 : 120000,
  intervalMs: 15 * 60 * 1000
});

// Each instance has its own login events and database, including secondary web instances.
require('./services/securityWatchdogWorker').start({startDelayMs: isPort3001 ? 75000 : 45000});
// Router observations belong to each deployment's own customer database.
// Keep them fresh even when that deployment's billing cron is disabled.
if (parseEnvFlag(process.env.BILLING_MONITORING_WORKER) !== false) {
  require('./services/monitoringCollectorService').startCollectorService({
    startDelayMs: delayUntilSecondOfMinute(isPort3001 ? 35 : 5)
  });
}
if (backgroundWorkersEnabled) {
  if (getSetting('telegram_enabled', false)) {
    const { initTelegram } = require('./services/telegramBot');
    initTelegram();
  }

  // Mulai cron jobs (generate tagihan otomatis, dll)
  const { startCronJobs } = require('./services/cronService');
  startCronJobs({
    startupDelayMs: delayUntilSecondOfMinute(isPort3001 ? 20 : 50),
    // Profil PPPoE menangani address-list secara native. Watchdog adalah
    // pengaman rekonsiliasi, jadi tiap 10 menit cukup dan jauh lebih ringan
    // bagi router yang dipakai bersama dua deployment.
    isolationWatchdogSchedule: isPort3001 ? '9-59/10 * * * *' : '2-59/10 * * * *'
  });

  // Pemantauan jalur ISP ringan: satu koneksi RouterOS per menit dan quorum
  // beberapa target. Hanya worker utama yang mencatat insiden agar tidak ganda.
  require('./services/ispMonitoringService').startService({
    startDelayMs: delayUntilSecondOfMinute(isPort3001 ? 25 : 55),
    intervalMs: 60 * 1000
  });

} else {
  logger.info(`[Background] Worker dinonaktifkan untuk port ${global.appSettings?.port || process.env.PORT || '-'}. Web tetap berjalan.`);
}

// Setiap deployment memiliki database sendiri, sehingga backup harus tetap
// berjalan meskipun worker penagihan instance tersebut sengaja dinonaktifkan.
scheduleAutoBackup();

// Error handling middleware (harus di akhir setelah semua routes)
app.use(notFoundHandler);
app.use(errorHandler);

// Export app untuk testing
module.exports = app;
