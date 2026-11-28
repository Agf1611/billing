const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

function wantsJson(req) {
  return Boolean(
    req.xhr ||
    req.is('application/json') ||
    String(req.get('accept') || '').includes('application/json')
  );
}

function loginKey(req) {
  const ip = ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
  return `${ip}:${String(req.path || '').toLowerCase()}`;
}

function agentLoginKey(req) {
  const ip = ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');
  const username = String(req.body?.username || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@+-]/g, '')
    .slice(0, 80) || 'unknown';
  return `${ip}:agent-login:${username}`;
}

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: loginKey,
  skip: (req) => req.method !== 'POST',
  handler: (req, res) => {
    require('../services/securityWatchdogService').recordLogin(req,'rate_limit');
    const message = 'Terlalu banyak percobaan login. Coba kembali dalam 15 menit.';
    if (wantsJson(req)) {
      return res.status(429).json({ success: false, error: 'login_rate_limited', message });
    }
    return res.status(429).type('html').send(`<!doctype html>
      <html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Login dibatasi</title></head><body style="font-family:system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f8ff;color:#14213d">
      <main style="width:min(92vw,420px);padding:24px;border:1px solid #dbe4f3;background:#fff;border-radius:8px">
      <h1 style="font-size:20px;margin:0 0 10px">Login dibatasi sementara</h1><p style="line-height:1.55;margin:0 0 18px">${message}</p>
      <button type="button" onclick="history.back()" style="padding:10px 16px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-weight:700">Kembali</button>
      </main></body></html>`);
  }
});

// Agen sering login dari satu jaringan/Wi-Fi yang sama. Pisahkan penghitung
// berdasarkan username agar kesalahan satu agen tidak mengunci agen lainnya.
// Respons gagal dari route login menggunakan status 401, sehingga login yang
// berhasil dapat langsung dihapus dari penghitung.
const agentLoginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: agentLoginKey,
  skip: (req) => req.method !== 'POST',
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    require('../services/securityWatchdogService').recordLogin(req,'rate_limit');
    const message = 'Terlalu banyak percobaan login untuk akun ini. Coba kembali dalam 15 menit atau hubungi admin untuk memeriksa password.';
    if (wantsJson(req)) {
      return res.status(429).json({ success: false, error: 'agent_login_rate_limited', message });
    }
    return res.status(429).type('html').send(`<!doctype html>
      <html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Login agen dibatasi</title></head><body style="font-family:system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f8ff;color:#14213d">
      <main style="width:min(92vw,420px);padding:24px;border:1px solid #dbe4f3;background:#fff;border-radius:8px">
      <h1 style="font-size:20px;margin:0 0 10px">Login akun dibatasi sementara</h1><p style="line-height:1.55;margin:0 0 18px">${message}</p>
      <button type="button" onclick="history.back()" style="padding:10px 16px;border:0;border-radius:6px;background:#2563eb;color:#fff;font-weight:700">Kembali</button>
      </main></body></html>`);
  }
});

module.exports = { loginRateLimiter, agentLoginRateLimiter };
