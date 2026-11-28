const crypto = require('crypto');

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_FIELD = '_csrf';
const CSRF_HEADER = 'x-csrf-token';

const EXEMPT_PATHS = new Set([
  '/api/webhook/v1/payment-notif',
  '/webhook/digiflazz',
  '/customer/payment/callback',
  '/customer/payment/doku/notification',
  '/api/whatsapp/send-message',
  '/api/whatsapp/chatsmart-webhook',
  '/api/ops/v1/uptime-webhook'
]);

function createToken() {
  return crypto.randomBytes(32).toString('hex');
}

function ensureCsrfToken(req, res, next) {
  if (!req.session) return next(new Error('Session belum tersedia untuk proteksi CSRF.'));
  if (!req.session.csrfToken) req.session.csrfToken = createToken();
  res.locals.csrfToken = req.session.csrfToken;
  return next();
}

function constantTimeMatch(expected, provided) {
  const left = Buffer.from(String(expected || ''), 'utf8');
  const right = Buffer.from(String(provided || ''), 'utf8');
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

function getRequestPath(req) {
  return String(req.path || '').replace(/\/$/, '') || '/';
}

function getHeaderHost(value) {
  return String(value || '').split(',')[0].trim().toLowerCase();
}

function isSameOriginRequest(req) {
  const expectedHosts = new Set([
    getHeaderHost(req.get('host')),
    getHeaderHost(req.get('x-forwarded-host'))
  ].filter(Boolean));
  const origin = String(req.get('origin') || '').trim();
  const referer = String(req.get('referer') || '').trim();

  for (const candidate of [origin, referer]) {
    if (!candidate) continue;
    try {
      return expectedHosts.has(new URL(candidate).host.toLowerCase());
    } catch (_error) {
      return false;
    }
  }

  const fetchSite = String(req.get('sec-fetch-site') || '').trim().toLowerCase();
  return fetchSite === 'same-origin';
}

function isTrustedNativeCustomerRequest(req) {
  const requestPath = getRequestPath(req);
  if (!requestPath.startsWith('/customer/')) return false;

  const hasCustomerSession = Boolean(
    Number(req.session?.customerId || 0) > 0 ||
    req.session?.phone ||
    req.session?.pending_login
  );
  const isNativeCustomerApp = /MSSCustomerApp\//i.test(String(req.get('user-agent') || ''));
  return hasCustomerSession && isNativeCustomerApp;
}

function isExemptRequest(req) {
  const requestPath = getRequestPath(req);
  return EXEMPT_PATHS.has(requestPath) || requestPath.startsWith('/customer/app/');
}

function wantsJson(req) {
  return Boolean(
    req.xhr ||
    req.is('application/json') ||
    String(req.get('accept') || '').includes('application/json')
  );
}

function getCsrfRecoveryPath(req) {
  const requestPath = String(req.path || '/');
  if (requestPath.startsWith('/customer/login')) return '/customer/login';
  if (requestPath.startsWith('/customer/')) return '/customer/dashboard';
  if (requestPath.startsWith('/admin/login')) return '/admin/login';
  if (requestPath.startsWith('/admin/')) return '/admin';
  if (requestPath.startsWith('/tech/login')) return '/tech/login';
  if (requestPath.startsWith('/tech/')) return '/tech';
  if (requestPath.startsWith('/agent/login')) return '/agent/login';
  if (requestPath.startsWith('/agent/')) return '/agent';
  if (requestPath.startsWith('/sales/login')) return '/sales/login';
  if (requestPath.startsWith('/sales/')) return '/sales';
  if (requestPath.startsWith('/collector/login')) return '/collector/login';
  if (requestPath.startsWith('/collector/')) return '/collector';
  return '/';
}

function csrfProtection(req, res, next) {
  if (!UNSAFE_METHODS.has(req.method) || isExemptRequest(req)) return next();

  const provided = String(
    req.get(CSRF_HEADER) ||
    req.body?.[CSRF_FIELD] ||
    req.query?.[CSRF_FIELD] ||
    ''
  );
  if (constantTimeMatch(req.session?.csrfToken, provided)) return next();

  // Halaman lama, PWA, atau submit programatik dapat membawa token sesi sebelumnya.
  // Origin/Fetch Metadata tetap membuktikan request berasal dari aplikasi sendiri.
  if (isSameOriginRequest(req) || isTrustedNativeCustomerRequest(req)) {
    res.set('X-CSRF-Recovered', 'same-origin-session');
    return next();
  }

  const message = 'Sesi keamanan formulir tidak valid atau sudah kedaluwarsa. Muat ulang halaman lalu coba lagi.';
  if (wantsJson(req)) {
    return res.status(403).json({
      success: false,
      error: 'csrf_invalid',
      message,
      refreshUrl: '/api/csrf-token'
    });
  }
  const recoveryPath = getCsrfRecoveryPath(req);
  return res.status(403).type('html').send(`<!doctype html>
    <html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Permintaan ditolak</title></head><body style="font-family:system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f8ff;color:#14213d">
    <main style="width:min(92vw,460px);padding:24px;border:1px solid #dbe4f3;background:#fff;border-radius:8px">
    <h1 style="font-size:20px;margin:0 0 10px">Permintaan tidak dapat diproses</h1><p style="line-height:1.55;margin:0 0 18px">${message}</p>
    <button type="button" onclick="location.replace(${JSON.stringify(recoveryPath)})" style="padding:10px 16px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-weight:700">Kembali dan muat ulang</button>
    </main></body></html>`);
}

function installCsrfHtmlInjector(req, res, next) {
  const originalSend = res.send.bind(res);
  res.send = function sendWithCsrf(body) {
    const contentType = String(res.get('content-type') || '').toLowerCase();
    const isHtml = contentType.includes('text/html') ||
      (typeof body === 'string' && /<html|<!doctype html/i.test(body));
    if (!isHtml || !req.session?.csrfToken) return originalSend(body);

    let html = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
    if (!html.includes('name="csrf-token"')) {
      const meta = `<meta name="csrf-token" content="${req.session.csrfToken}">`;
      html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${meta}</head>`) : `${meta}${html}`;
    }
    if (!html.includes('/js/csrf-protection.js')) {
      const script = '<script src="/js/csrf-protection.js?v=3" defer></script>';
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${script}</body>`) : `${html}${script}`;
    }
    return originalSend(html);
  };
  next();
}

module.exports = {
  CSRF_FIELD,
  CSRF_HEADER,
  EXEMPT_PATHS,
  csrfProtection,
  ensureCsrfToken,
  installCsrfHtmlInjector
};
