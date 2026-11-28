const crypto = require('crypto');
const db = require('../config/database');
const customerService = require('./customerService');
const billingService = require('./billingService');
const ticketService = require('./ticketService');
const whatsappGateway = require('./whatsappGatewayService');
const { getSettingsWithCache } = require('../config/settingsManager');
const { normalizePhoneDigits } = require('./phoneService');
const {
  buildCustomerInvoiceCheckBillingLink,
  buildCustomerPortalLoginLink,
  buildPublicInvoicePrintLink,
  buildPublicInvoiceReceiptLink,
  formatInvoiceDueDate,
  resolveRequestBaseUrl
} = require('./publicLinkService');

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const TOKEN_TTL_DAYS = 365;
const TOKEN_MAX_PER_CUSTOMER = 5;
const WEB_BRIDGE_TTL_MS = 90 * 1000;

function text(value, max = 240) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function parseSqliteTime(value) {
  const raw = text(value, 80);
  if (!raw) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const time = new Date(normalized).getTime();
  return Number.isFinite(time) ? time : 0;
}

function hash(value) {
  const secret = text(getSettingsWithCache().session_secret, 512);
  return crypto.createHmac('sha256', secret || 'customer-mobile-app').update(String(value || '')).digest('hex');
}

function makeToken() {
  return crypto.randomBytes(48).toString('base64url');
}

function normalizeDeviceId(value) {
  return text(value, 120).replace(/[^a-zA-Z0-9._:-]/g, '');
}

function normalizeLoginId(value) {
  return text(value, 160);
}

function normalizeAppStatus(value) {
  const status = text(value, 32).toLowerCase();
  if (status === 'suspended') return 'suspended';
  if (status === 'inactive') return 'inactive';
  return 'active';
}

function findCustomer(loginId) {
  const customer = customerService.findCustomerByAny(normalizeLoginId(loginId));
  if (!customer?.id) throw new Error('ID pelanggan tidak ditemukan.');
  return customerService.getCustomerById(customer.id) || customer;
}

function getOtpPhone(customer) {
  return normalizePhoneDigits(customer?.phone || '');
}

function getClientIp(req) {
  const forwarded = text(req?.headers?.['x-forwarded-for'], 160).split(',')[0].trim();
  return text(forwarded || req?.ip || req?.socket?.remoteAddress || '', 80);
}

function safeJson(value, fallback = null) {
  if (!value) return fallback;
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch (_) { return fallback; }
}

function issueOtp(loginId, options = {}) {
  const customer = findCustomer(loginId);
  const phone = getOtpPhone(customer);
  if (!phone) throw new Error('Nomor WhatsApp pelanggan belum tersedia.');

  const latest = db.prepare(`
    SELECT created_at
    FROM customer_mobile_auth_challenges
    WHERE customer_id = ? AND consumed_at IS NULL
    ORDER BY id DESC
    LIMIT 1
  `).get(customer.id);
  const latestTime = parseSqliteTime(latest?.created_at);
  const remaining = OTP_RESEND_COOLDOWN_MS - (Date.now() - latestTime);
  if (latestTime && remaining > 0) {
    throw new Error(`Tunggu ${Math.max(1, Math.ceil(remaining / 1000))} detik sebelum meminta kode baru.`);
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();
  const deviceId = normalizeDeviceId(options.deviceId);
  const login = normalizeLoginId(loginId);
  db.transaction(() => {
    db.prepare(`
      UPDATE customer_mobile_auth_challenges
      SET consumed_at = CURRENT_TIMESTAMP
      WHERE customer_id = ? AND consumed_at IS NULL
    `).run(customer.id);
    db.prepare(`
      INSERT INTO customer_mobile_auth_challenges
        (customer_id, login_id, otp_hash, device_id, requested_ip, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(customer.id, login, hash(`${customer.id}:${otp}`), deviceId, text(options.ip, 80), expiresAt);
  })();

  require('./customerAppInvitationService').recordAccess(customer.id, 'mobile-otp');
  return { customer, phone, otp, expiresAt };
}

async function requestOtp(loginId, options = {}) {
  const challenge = issueOtp(loginId, options);
  const settings = getSettingsWithCache();
  if (!settings.whatsapp_enabled) throw new Error('WhatsApp OTP belum aktif.');
  const ready = await whatsappGateway.ensureReady(15000);
  if (!ready) throw new Error('WhatsApp belum terhubung. Silakan coba lagi.');
  const company = text(settings.company_header, 120) || 'Layanan Pelanggan';
  const message = [
    `*KODE MASUK APLIKASI ${company.toUpperCase()}*`,
    '',
    `Kode verifikasi Anda: *${challenge.otp}*`,
    'Kode berlaku 5 menit. Jangan berikan kode ini kepada siapa pun.'
  ].join('\n');
  const sent = await whatsappGateway.sendText(challenge.phone, message);
  if (!sent) throw new Error('Kode OTP tidak terkirim ke WhatsApp.');
  return {
    customerId: Number(challenge.customer.id),
    expiresAt: challenge.expiresAt,
    phoneHint: maskPhone(challenge.phone)
  };
}

function maskPhone(value) {
  const phone = text(value, 32);
  if (phone.length <= 5) return phone;
  return `${phone.slice(0, 4)}${'*'.repeat(Math.max(2, phone.length - 7))}${phone.slice(-3)}`;
}

function createMobileToken(customer, options = {}) {
  const rawToken = makeToken();
  const tokenHash = hash(rawToken);
  const deviceId = normalizeDeviceId(options.deviceId) || `device-${crypto.randomUUID()}`;
  const deviceName = text(options.deviceName, 120) || 'Android';
  const platform = text(options.platform, 32) || 'android';
  const expiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.transaction(() => {
    db.prepare(`
      UPDATE customer_mobile_tokens
      SET revoked_at = CURRENT_TIMESTAMP
      WHERE customer_id = ? AND device_id = ? AND revoked_at IS NULL
    `).run(customer.id, deviceId);
    db.prepare(`
      INSERT INTO customer_mobile_tokens
        (customer_id, token_hash, device_id, device_name, platform, last_seen_at, expires_at)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
    `).run(customer.id, tokenHash, deviceId, deviceName, platform, expiresAt);
    const extra = db.prepare(`
      SELECT id FROM customer_mobile_tokens
      WHERE customer_id = ? AND revoked_at IS NULL
      ORDER BY datetime(created_at) DESC, id DESC
      LIMIT -1 OFFSET ?
    `).all(customer.id, TOKEN_MAX_PER_CUSTOMER);
    extra.forEach((row) => db.prepare('UPDATE customer_mobile_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id));
  })();
  require('./customerAppInvitationService').recordAccess(customer.id, 'mobile-login');
  return { token: rawToken, expiresAt, deviceId };
}

function verifyOtp(loginId, otp, options = {}) {
  const customer = findCustomer(loginId);
  const code = text(otp, 12);
  if (!/^\d{6}$/.test(code)) throw new Error('Kode OTP harus terdiri dari 6 angka.');
  const row = db.prepare(`
    SELECT * FROM customer_mobile_auth_challenges
    WHERE customer_id = ? AND consumed_at IS NULL
    ORDER BY id DESC
    LIMIT 1
  `).get(customer.id);
  if (!row || parseSqliteTime(row.expires_at) <= Date.now()) throw new Error('Kode OTP sudah kedaluwarsa. Minta kode baru.');
  if (Number(row.attempts || 0) >= 5) throw new Error('Terlalu banyak percobaan. Minta kode OTP baru.');

  const valid = crypto.timingSafeEqual(Buffer.from(row.otp_hash), Buffer.from(hash(`${customer.id}:${code}`)));
  if (!valid) {
    db.prepare('UPDATE customer_mobile_auth_challenges SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    throw new Error('Kode OTP tidak sesuai.');
  }
  db.prepare('UPDATE customer_mobile_auth_challenges SET consumed_at = CURRENT_TIMESTAMP WHERE id = ?').run(row.id);
  const token = createMobileToken(customer, options);
  return { customer, ...token };
}

function extractToken(req) {
  const auth = text(req?.headers?.authorization, 4096);
  if (!/^Bearer\s+/i.test(auth)) return '';
  return auth.replace(/^Bearer\s+/i, '').trim();
}

function authenticate(req) {
  const rawToken = extractToken(req);
  if (!rawToken || rawToken.length < 40) throw new Error('Sesi aplikasi tidak valid.');
  const row = db.prepare(`
    SELECT t.*, c.id AS customer_id
    FROM customer_mobile_tokens t
    JOIN customers c ON c.id = t.customer_id
    WHERE t.token_hash = ? AND t.revoked_at IS NULL AND datetime(t.expires_at) > datetime('now')
    LIMIT 1
  `).get(hash(rawToken));
  if (!row) throw new Error('Sesi aplikasi berakhir. Silakan masuk kembali.');
  db.prepare(`
    UPDATE customer_mobile_tokens SET last_seen_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (last_seen_at IS NULL OR datetime(last_seen_at) < datetime('now', '-5 minutes'))
  `).run(row.id);
  const customer = customerService.getCustomerById(row.customer_id);
  if (!customer) throw new Error('Akun pelanggan tidak ditemukan.');
  return { token: row, customer };
}

function logout(req) {
  const rawToken = extractToken(req);
  if (!rawToken) return;
  db.prepare('UPDATE customer_mobile_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND revoked_at IS NULL').run(hash(rawToken));
}

function createWebBridge(auth, options = {}) {
  const customer = auth?.customer;
  const mobileTokenId = Number(auth?.token?.id || 0);
  if (!customer?.id || !mobileTokenId) throw new Error('Sesi aplikasi tidak valid.');

  const code = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + WEB_BRIDGE_TTL_MS).toISOString();
  db.transaction(() => {
    db.prepare(`
      DELETE FROM customer_mobile_web_bridges
      WHERE datetime(expires_at) <= datetime('now')
         OR (consumed_at IS NOT NULL AND datetime(created_at) < datetime('now', '-1 day'))
    `).run();
    db.prepare(`
      INSERT INTO customer_mobile_web_bridges
        (customer_id, mobile_token_id, code_hash, requested_ip, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      customer.id,
      mobileTokenId,
      hash(`web:${code}`),
      text(options.ip, 80),
      expiresAt
    );
  })();

  const baseUrl = text(options.baseUrl, 500).replace(/\/$/, '');
  return {
    url: `${baseUrl}/customer/app/web-session/${encodeURIComponent(code)}`,
    expiresAt,
    customer: serializeCustomer(customer)
  };
}

function consumeWebBridge(code) {
  const cleanCode = text(code, 160);
  if (!/^[a-zA-Z0-9_-]{40,120}$/.test(cleanCode)) throw new Error('Tautan aplikasi tidak valid.');
  const row = db.prepare(`
    SELECT *
    FROM customer_mobile_web_bridges
    WHERE code_hash = ? AND consumed_at IS NULL
    LIMIT 1
  `).get(hash(`web:${cleanCode}`));
  if (!row || parseSqliteTime(row.expires_at) <= Date.now()) {
    throw new Error('Tautan aplikasi sudah kedaluwarsa.');
  }

  const consumed = db.prepare(`
    UPDATE customer_mobile_web_bridges
    SET consumed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND consumed_at IS NULL
  `).run(row.id);
  if (Number(consumed.changes || 0) !== 1) throw new Error('Tautan aplikasi sudah digunakan.');

  const customer = customerService.getCustomerById(row.customer_id);
  if (!customer?.id) throw new Error('Akun pelanggan tidak ditemukan.');
  return customer;
}

function serializeCustomer(customer = {}) {
  return {
    id: Number(customer.id || 0),
    customerCode: text(customer.customer_code, 40),
    name: text(customer.name, 160),
    phone: text(customer.phone, 32),
    nik: text(customer.nik, 64),
    address: text(customer.address, 500),
    status: normalizeAppStatus(customer.status),
    packageName: text(customer.package_name, 160),
    packagePrice: Number(customer.package_price || 0),
    speedDown: Number(customer.speed_down || 0),
    speedUp: Number(customer.speed_up || 0),
    pppoeUsername: text(customer.pppoe_username, 160),
    connectionType: text(customer.connection_type, 40) || 'pppoe',
    installDate: customer.install_date || null,
    isolateDay: Number(customer.isolate_day || 0) || null,
    portalLoginId: text(customer.customer_code || customer.pppoe_username || customer.genieacs_tag || customer.phone, 160)
  };
}

function serializeInvoice(invoice = {}, customer = {}, baseUrl = '') {
  const periodMonth = Number(invoice.period_month || 0);
  const periodYear = Number(invoice.period_year || 0);
  const isPaid = text(invoice.status, 32).toLowerCase() === 'paid';
  const invoiceLink = buildCustomerInvoiceCheckBillingLink(invoice, customer, 7 * 24 * 60 * 60 * 1000, { baseUrl });
  const printUrl = buildPublicInvoicePrintLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl });
  const receiptUrl = isPaid ? buildPublicInvoiceReceiptLink(invoice, customer, 48 * 60 * 60 * 1000, { baseUrl }) : '';
  return {
    id: Number(invoice.id || 0),
    periodMonth,
    periodYear,
    periodLabel: periodMonth && periodYear
      ? new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric' }).format(new Date(periodYear, periodMonth - 1, 1))
      : '-',
    amount: Number(invoice.amount || 0),
    status: isPaid ? 'paid' : 'unpaid',
    paidAt: invoice.paid_at || null,
    paidByName: text(invoice.paid_by_name, 160),
    dueDate: formatInvoiceDueDate(invoice, customer),
    packageName: text(invoice.package_name || customer.package_name, 160),
    paymentUrl: invoiceLink,
    printUrl,
    receiptUrl
  };
}

function serializeNotification(row = {}) {
  const payload = row.payload && typeof row.payload === 'object'
    ? row.payload
    : safeJson(row.payload_json, {});
  return {
    id: Number(row.id || 0),
    kind: text(row.kind, 48) || 'system',
    tab: text(row.tab, 48) || 'home',
    title: text(row.title, 240),
    body: text(row.body, 5000),
    payload,
    unread: typeof row.unread === 'boolean' ? row.unread : !row.read_at,
    readAt: row.read_at || null,
    createdAt: row.created_at || null
  };
}

function serializeTicket(ticket = {}) {
  const isActive = ticketService.ACTIVE_TICKET_STATUSES.includes(String(ticket.status || '').toLowerCase());
  return {
    id: Number(ticket.id || 0),
    subject: text(ticket.subject, 240),
    message: text(ticket.message, 5000),
    status: text(ticket.status, 32) || 'open',
    statusLabel: text(ticket.status_label, 64),
    category: text(ticket.category, 48) || 'other',
    categoryLabel: text(ticket.category_label, 120),
    priority: text(ticket.priority, 24) || 'normal',
    priorityLabel: text(ticket.priority_label, 64),
    technicianName: text(ticket.technician_name, 160),
    technicianPhone: isActive ? text(ticket.technician_phone, 40) : '',
    technicianTaskStatus: text(ticket.technician_task_status, 32),
    technicianStartedAt: ticket.technician_task_started_at || null,
    technicianCompletedAt: ticket.technician_task_completed_at || null,
    resolutionNote: text(ticket.technician_task_completion_note || ticket.resolution_note, 2000),
    assignedAt: ticket.assigned_at || null,
    lastMessage: text(ticket.last_message, 5000),
    messageCount: Number(ticket.message_count || 0),
    createdAt: ticket.created_at || null,
    updatedAt: ticket.updated_at || null,
    responseDueAt: ticket.response_due_at || null,
    resolutionDueAt: ticket.resolution_due_at || null,
    waitingCustomerAt: ticket.waiting_customer_at || null,
    closedAt: ticket.closed_at || null,
    responseOverdue: Boolean(ticket.response_overdue),
    resolutionOverdue: Boolean(ticket.resolution_overdue),
    customerRating: Number(ticket.customer_rating || 0) || null,
    timeline: ticket.id ? ticketService.getTicketTimeline(ticket.id) : []
  };
}

function getInvoices(customer, baseUrl = '') {
  return billingService.getInvoicesByAny(customer.customer_code || customer.id)
    .filter((invoice) => Number(invoice.customer_id) === Number(customer.id))
    .map((invoice) => serializeInvoice(invoice, customer, baseUrl));
}

function getDashboard(customer, options = {}) {
  const baseUrl = text(options.baseUrl, 500) || '';
  const invoices = getInvoices(customer, baseUrl);
  const notifications = customerService.getPortalNotifications(customer.id, 30).map(serializeNotification);
  const tickets = ticketService.getTicketsByCustomerId(customer.id).map(serializeTicket);
  const unpaid = invoices.filter((invoice) => invoice.status !== 'paid');
  return {
    customer: serializeCustomer(customer),
    invoices,
    tickets,
    notifications,
    summary: {
      unpaidCount: unpaid.length,
      unpaidTotal: unpaid.reduce((total, invoice) => total + Number(invoice.amount || 0), 0),
      unreadNotifications: notifications.length,
      openTickets: tickets.filter((ticket) => ticket.status !== 'resolved').length
    },
    portalUrl: buildCustomerPortalLoginLink({ baseUrl })
  };
}

function createTicket(customer, data = {}) {
  const subject = text(data.subject, 240);
  const message = text(data.message, 5000);
  if (!subject || !message) throw new Error('Judul dan detail keluhan wajib diisi.');
  const result = ticketService.createTicket(customer.id, subject, message, {
    sender_name: customer.name || 'Pelanggan',
    category: data.category
  });
  const ticketId = Number(result.ticketId || result.lastInsertRowid || 0);
  customerService.addPortalNotification(customer.id, {
    kind: 'ticket',
    tab: 'ticketing',
    title: `Tiket #${ticketId} berhasil dikirim`,
    body: 'Keluhan Anda sudah kami terima. Tim kami akan segera menindaklanjutinya.'
  }, { dedupeWindowMs: 60 * 1000, push: true });
  return ticketService.getTicketById(ticketId);
}

function getAppConfig(req) {
  const settings = getSettingsWithCache();
  const baseUrl = resolveRequestBaseUrl(req);
  return {
    companyName: text(settings.company_header, 160) || 'Portal Pelanggan',
    companyPhone: text(settings.company_phone, 32),
    companyAddress: text(settings.company_address, 500),
    logoUrl: new URL(text(settings.pwa_logo_url || settings.company_logo_url || '/img/sickas-pwa-512.png', 500), `${baseUrl}/`).toString(),
    portalUrl: buildCustomerPortalLoginLink({ baseUrl }),
    oneSignalAppId: text(settings.onesignal_app_id, 64),
    pushEnabled: Boolean(settings.onesignal_enabled && settings.onesignal_app_id)
  };
}

module.exports = {
  requestOtp,
  verifyOtp,
  authenticate,
  logout,
  createWebBridge,
  consumeWebBridge,
  getDashboard,
  getInvoices,
  createTicket,
  serializeTicket,
  serializeNotification,
  getAppConfig,
  getClientIp
};
