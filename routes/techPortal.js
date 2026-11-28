const express = require('express');
const router = express.Router();
const techSvc = require('../services/techService');
const customerSvc = require('../services/customerService');
const customerCommercialSvc = require('../services/customerCommercialService');
const customerDetailSvc = require('../services/customerDetailService');
const odpSvc = require('../services/odpService');
const networkPlanningSvc = require('../services/networkPlanningService');
const { getSetting, getSettingsWithCache } = require('../config/settingsManager');
const mikrotikService = require('../services/mikrotikService');
const billingSvc = require('../services/billingService');
const bookkeepingSvc = require('../services/bookkeepingService');
const cashLedgerSvc = require('../services/cashLedgerService');
const technicianSettlementSvc = require('../services/technicianSettlementService');
const db = require('../config/database');
const oltSvc = require('../services/oltService');
const employeeLocationSvc = require('../services/employeeLocationService');
const massOutageSvc = require('../services/massOutageService');
const ticketSvc = require('../services/ticketService');
const technicianPayrollSvc = require('../services/technicianPayrollService');
const technicianPayrollPdfSvc = require('../services/technicianPayrollPdfService');
const auditTrail = require('../services/auditTrailService');
const path = require('path');
const multer = require('multer');
const { customerImageUpload, registrationResponse } = require('../middleware/customerImageUpload');
const { validateNewPassword } = require('../config/passwords');
const {
  DEFAULT_MAX_BYTES,
  persistCompressedImageUpload
} = require('../services/imageUploadService');
const {
  buildTechnicianPushExternalId
} = require('../services/pushNotificationService');
const { notifyApprovalRequired, notifyTicketAssigned } = require('../services/adminPaymentNotificationService');
const whatsappGateway = require('../services/whatsappGatewayService');
const paymentWhatsappNotificationSvc = require('../services/paymentWhatsappNotificationService');
const techUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});
const TECH_AVATAR_MAX_BYTES = 500 * 1024;
const TECH_AVATAR_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'tech-avatars');
const TECH_AVATAR_PUBLIC_PREFIX = '/uploads/tech-avatars';
const TECH_SETTLEMENT_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'settlement-proofs');
const TECH_SETTLEMENT_PUBLIC_PREFIX = '/uploads/settlement-proofs';

function taskEvidenceUpload(req, res, next) {
  techUpload.array('evidence', technicianPayrollSvc.MAX_EVIDENCE_FILES)(req, res, (error) => {
    if (!error) return next();
    let message = 'Foto bukti gagal dibaca. Pilih ulang foto lalu coba lagi.';
    if (error.code === 'LIMIT_FILE_SIZE') {
      message = 'Salah satu foto lebih dari 12 MB. Pilih foto yang lebih kecil.';
    } else if (error.code === 'LIMIT_UNEXPECTED_FILE' || error.code === 'LIMIT_FILE_COUNT') {
      message = `Maksimal ${technicianPayrollSvc.MAX_EVIDENCE_FILES} foto untuk satu pekerjaan.`;
    }
    if (wantsTechJson(req)) return res.status(422).json({ ok: false, message, state: null, fieldErrors: { evidence: message } });
    req.session._msg = { type: 'error', text: message };
    return res.redirect('/tech/tasks');
  });
}

function ticketImageUpload(req, res, next) {
  techUpload.single('image')(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Foto lebih dari 12 MB. Pilih foto yang lebih kecil.'
      : 'Foto gagal dibaca. Pilih ulang foto JPG, PNG, atau WebP.';
    req.session._msg = { type: 'error', text: message };
    return res.redirect(`/tech/tickets/${req.params.id}`);
  });
}

function uploadTechAvatar(req, res, next) {
  techUpload.single('avatar_file')(req, res, (error) => {
    if (!error) return next();
    req.session._msg = {
      type: 'error',
      text: error.code === 'LIMIT_FILE_SIZE'
        ? 'Foto sumber terlalu besar. Pilih foto di bawah 12 MB.'
        : 'Foto profil gagal dibaca.'
    };
    return res.redirect('/tech/profile');
  });
}

async function saveTechTicketImage(file) {
  if (!file) return null;
  const mime = String(file.mimetype || '').trim().toLowerCase();
  const extension = path.extname(String(file.originalname || '')).toLowerCase();
  const supported = /^image\/(jpe?g|png|webp)$/i.test(mime)
    || ((!mime || mime === 'application/octet-stream') && ['.jpg', '.jpeg', '.png', '.webp'].includes(extension));
  if (!supported) throw new Error('Format gambar harus JPG, PNG, atau WebP.');
  const saved = await persistCompressedImageUpload(file, 'ticket-chat', {
    maxBytes: DEFAULT_MAX_BYTES,
    maxDimension: 1600,
    uploadDir: path.join(__dirname, '..', 'public', 'uploads', 'ticket-chat'),
    publicUrlPrefix: '/uploads/ticket-chat'
  });
  return { image_url: saved.publicUrl, image_original_name: String(file.originalname || '').slice(0, 260) };
}

async function saveSettlementProof(file) {
  if (!file) return null;
  if (!/^image\/(jpe?g|png|webp)$/i.test(String(file.mimetype || ''))) {
    throw new Error('Bukti setoran harus berupa JPG, PNG, atau WebP.');
  }
  return persistCompressedImageUpload(file, 'setoran-teknisi', {
    maxBytes: DEFAULT_MAX_BYTES,
    maxDimension: 1600,
    uploadDir: TECH_SETTLEMENT_UPLOAD_DIR,
    publicUrlPrefix: TECH_SETTLEMENT_PUBLIC_PREFIX
  });
}

router.get('/manifest.webmanifest', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.type('application/manifest+json');
  return res.json({
    id: '/tech/',
    name: 'SICKAS Teknisi',
    short_name: 'Teknisi',
    description: 'Portal teknisi SICKAS',
    start_url: '/tech/login?source=pwa',
    scope: '/tech/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    orientation: 'portrait',
    background_color: '#f5f8ff',
    theme_color: '#073dcc',
    icons: [
      { src: String(getSetting('pwa_logo_url', '') || getSetting('company_logo_url', '/img/sickas-logo.png') || '/img/sickas-logo.png').trim() || '/img/sickas-logo.png', sizes: '192x192', purpose: 'any maskable' },
      { src: String(getSetting('pwa_logo_url', '') || getSetting('company_logo_url', '/img/sickas-logo.png') || '/img/sickas-logo.png').trim() || '/img/sickas-logo.png', sizes: '512x512', purpose: 'any maskable' },
      { src: '/img/pwa-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }
    ]
  });
});

function requireTechSession(req, res, next) {
  if (req.session && req.session.isTechnician && req.session.techId) {
    return next();
  }
  res.redirect('/tech/login');
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function wantsTechJson(req) {
  const accept = String(req.get('accept') || '').toLowerCase();
  return accept.includes('application/json')
    || String(req.get('x-requested-with') || '').toLowerCase() === 'xmlhttprequest'
    || req.body?.ajax === '1';
}

function respondTechPayroll(req, res, { ok, message, state = null, redirect = '/tech/payroll?view=submissions' }) {
  if (wantsTechJson(req)) return res.status(ok ? 200 : 422).json({ ok, message, state, fieldErrors: {} });
  req.session._msg = { type: ok ? 'success' : 'error', text: message };
  return res.redirect(redirect);
}

function company() { return getSetting('company_header', 'SICKAS'); }
function companyLogo() { return String(getSetting('company_logo_url', '/img/sickas-logo.png') || '/img/sickas-logo.png').trim() || '/img/sickas-logo.png'; }

router.use((req, res, next) => {
  res.locals.settings = getSettingsWithCache();
  res.locals.nativeTechApp = /SICKASTechnicianApp\//i.test(String(req.get('user-agent') || ''));
  next();
});

function isTruthyFormValue(value) {
  return value === true || value === 'true' || value === 1 || value === '1' || value === 'on';
}

function getTechNav(techId) {
  const stats = techSvc.getTechStats(techId);
  return {
    openTickets: Number(stats?.open || 0),
    myTickets: Number(stats?.total || 0),
    assignedTasks: Number((stats?.taskAssigned || 0) + (stats?.taskInProgress || 0)),
    inProgress: Number(stats?.inProgress || 0),
    resolved: Number(stats?.resolved || 0),
    unreadTickets: Number(ticketSvc.getUnreadTicketCount('technician', techId) || 0)
  };
}

function renderTechPage(req, res, view, payload = {}) {
  const techId = Number(req.session?.techId || 0) || 0;
  const tech = techId ? techSvc.getTechById(techId) : null;
  const oneSignalAppId = String(getSetting('onesignal_app_id', '') || '').trim();
  const oneSignalEnabled = getSetting('onesignal_enabled', false) === true && Boolean(oneSignalAppId);
  return res.render(view, {
    company: company(),
    techName: req.session?.techName || '',
    tech,
    techPushEnabled: oneSignalEnabled,
    techOneSignalAppId: oneSignalAppId,
    techPushExternalId: techId ? buildTechnicianPushExternalId({ id: techId }) : '',
    techNav: techId ? getTechNav(techId) : { openTickets: 0, myTickets: 0, assignedTasks: 0, inProgress: 0, resolved: 0, unreadTickets: 0 },
    operationalTasks: [],
    ...payload
  });
}

require('./tech/registerOperationalAiRoutes')(router, {
  express, db, diagnose:id=>require('../services/diagnosticsService').diagnoseCustomer(id), render:renderTechPage
});

// --- AUTH ---
router.get('/login', (req, res) => {
  if (req.session && req.session.isTechnician) return res.redirect('/tech');
  res.render('tech/login', { title: 'Teknisi Login', company: company(), logoUrl: companyLogo(), error: null, form: {} });
});

router.post('/login', express.urlencoded({ extended: true }), (req, res) => {
  const { username, password } = req.body;
  const tech = techSvc.authenticate(username, password);
  if (tech) {
    req.session.isTechnician = true;
    req.session.techId = tech.id;
    req.session.techName = tech.name;
    req.session.techUsername = tech.username;
    return res.redirect('/tech');
  }
  require('../services/securityWatchdogService').recordLogin(req);
  res.render('tech/login', { title: 'Teknisi Login', company: company(), logoUrl: companyLogo(), error: 'Username atau password salah!', form: { username } });
});

router.get('/logout', (req, res) => {
  const techId = Number(req.session?.techId || 0) || 0;
  if (techId) {
    try {
      employeeLocationSvc.clearEmployeeLocation('technician', techId, 'logout');
    } catch (_error) {}
  }
  req.session.destroy();
  res.redirect('/tech/login');
});

// --- DASHBOARD (My Tickets) ---
router.get('/', requireTechSession, (req, res) => {
  const techId = req.session.techId;
  const stats = techSvc.getTechStats(techId);
  const myTickets = ticketSvc.getAllTickets({ technicianId: techId })
    .filter((ticket) => ticketSvc.ACTIVE_TICKET_STATUSES.includes(ticket.status));
  const operationalTasks = (techSvc.getTechnicianTasks(techId, { status: 'all' }) || [])
    .filter((task) => !task.ticket_id && ['assigned', 'en_route', 'in_progress', 'waiting_customer'].includes(String(task.status || '')))
    .slice(0, 4);
  const recentCompletedWork = techSvc.getTechnicianWorkHistory(techId, 5);
  const payrollSummary = technicianPayrollSvc.getTechnicianPayrollPortal(techId).summary;
  const openOutages = massOutageSvc.listOpenIncidents().slice(0, 6);

  renderTechPage(req, res, 'tech/dashboard', {
    title: 'Beranda', 
    activePage: 'dashboard',
    stats,
    operationalTasks,
    recentCompletedWork,
    payrollSummary,
    openOutages,
    tickets: myTickets,
    msg: flashMsg(req)
  });
});

router.get('/api/outages', requireTechSession, (req, res) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 20, 100));
    const status = String(req.query.status || 'open').trim().toLowerCase();
    const outages = status === 'recent'
      ? massOutageSvc.listRecentIncidents(limit)
      : massOutageSvc.listOpenIncidents().slice(0, limit);
    res.json({
      success: true,
      status,
      count: outages.length,
      outages
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message || 'Gagal memuat data gangguan massal.' });
  }
});

router.get('/tasks', requireTechSession, (req, res) => {
  const techId = req.session.techId;
  const requestedStatus = String(req.query.status || 'active').trim();
  const status = ['active', 'all', 'assigned', 'en_route', 'in_progress', 'waiting_customer', 'done', 'cancelled'].includes(requestedStatus) ? requestedStatus : 'active';
  const stats = techSvc.getTechStats(techId);
  const tasks = techSvc.getTechnicianTasks(techId, { status }).map(task=>({...task,networkContext:require('../services/networkOperationsService').taskNetworkContext(task.id,techId)}));
  renderTechPage(req, res, 'tech/tasks', {
    title: 'Job Lapangan',
    activePage: 'tasks',
    stats,
    filterStatus: status,
    tasks,
    msg: flashMsg(req)
  });
});

// --- OPEN TICKETS (Pool) ---
router.get('/pool', requireTechSession, (req, res) => {
  const openTickets = techSvc.getOpenTickets();
  renderTechPage(req, res, 'tech/pool', {
    title: 'Tiket Baru', 
    activePage: 'pool',
    tickets: openTickets,
    msg: flashMsg(req)
  });
});

// --- HISTORY TICKETS ---
router.get('/history', requireTechSession, (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const techId = req.session.techId;
  const registrations = require('../services/technicianRegistrationHistoryService').list(techId, req.query);
  const historyItems = techSvc.getTechnicianWorkHistory(techId, 50);
  renderTechPage(req, res, 'tech/history', {
    title: 'Riwayat Pengerjaan',
    activePage: 'history',
    historyItems,
    registrations,
    historyView: req.query.view === 'registrations' ? 'registrations' : 'work',
    msg: flashMsg(req)
  });
});

router.get('/payroll', requireTechSession, (req, res) => {
  const payrollData = technicianPayrollSvc.getTechnicianPayrollPortal(req.session.techId);
  const selectedId = Number(req.query.payroll_id || 0) || 0;
  renderTechPage(req, res, 'tech/payroll', {
    title: 'Gaji Saya',
    activePage: 'payroll',
    payrollView: ['estimate', 'submissions', 'slips', 'archive'].includes(String(req.query.view || 'estimate')) ? String(req.query.view || 'estimate') : 'estimate',
    payrollData,
    selectedPayroll: selectedId ? technicianPayrollSvc.getPayrollById(selectedId, req.session.techId) : null,
    taskTypes: technicianPayrollSvc.TASK_TYPES,
    msg: flashMsg(req)
  });
});

router.get('/payroll/:id/print', requireTechSession, (req, res) => {
  const payroll = technicianPayrollSvc.getPayrollById(req.params.id, req.session.techId);
  if (!payroll || !['finalized', 'paid'].includes(payroll.status)) return res.status(404).send('Slip belum tersedia.');
  return technicianPayrollPdfSvc.streamPayrollPdf(res, payroll, getSettingsWithCache());
});

router.get('/payments', requireTechSession, (req, res) => {
  const techId = Number(req.session.techId || 0);
  const now = new Date();
  const activeTab = String(req.query.tab || 'payments') === 'deposits' ? 'deposits' : 'payments';
  const paymentMonth = Math.max(0, Math.min(12, parseInt(req.query.payment_month, 10) || (req.query.payment_month === '0' ? 0 : now.getMonth() + 1)));
  const paymentYear = Math.max(0, parseInt(req.query.payment_year, 10) || (req.query.payment_year === '0' ? 0 : now.getFullYear()));
  const depositMonth = Math.max(0, Math.min(12, parseInt(req.query.deposit_month, 10) || (req.query.deposit_month === '0' ? 0 : now.getMonth() + 1)));
  const depositYear = Math.max(0, parseInt(req.query.deposit_year, 10) || (req.query.deposit_year === '0' ? 0 : now.getFullYear()));
  let cashState = { heldAmount: 0, reservedAmount: 0, availableAmount: 0, selectableAmount: 0, openingAmount: 0, collections: [] };
  let paymentHistory = { payments: [], summary: {}, pagination: {}, filters: {} };
  let depositHistory = { deposits: [], summary: {}, pagination: {}, filters: {} };
  let loadError = '';
  try {
    bookkeepingSvc.syncPaidInvoiceIncomeEntries();
    cashLedgerSvc.backfillBookkeepingHolders();
    cashState = technicianSettlementSvc.buildTechnicianCashState(techId, { sync: false });
    paymentHistory = technicianSettlementSvc.getStaffPaymentHistory('technician', techId, {
      sync: false,
      month: paymentMonth,
      year: paymentYear,
      status: req.query.payment_status,
      search: req.query.payment_search,
      page: req.query.payment_page,
      limit: 25
    });
    depositHistory = technicianSettlementSvc.listDepositHistory('technician', techId, {
      month: depositMonth,
      year: depositYear,
      status: req.query.deposit_status,
      page: req.query.deposit_page,
      limit: 25
    });
  } catch (error) {
    loadError = error.message || 'Data kas teknisi gagal dimuat.';
  }
  renderTechPage(req, res, 'tech/payments', {
    title: 'Kas & Setoran',
    activePage: 'payments',
    activeTab,
    cashState,
    paymentHistory,
    depositHistory,
    settlementRequests: technicianSettlementSvc.listRequests({ technicianId: techId, limit: 80 }),
    loadError,
    msg: flashMsg(req)
  });
});

router.post('/payments/deposits', requireTechSession, (req, res) => {
  techUpload.single('proof')(req, res, async (uploadError) => {
    if (uploadError) {
      req.session._msg = { type: 'error', text: uploadError.code === 'LIMIT_FILE_SIZE' ? 'Bukti terlalu besar. Maksimal 12 MB.' : 'Bukti setoran gagal dibaca.' };
      return res.redirect('/tech/payments');
    }
    let savedProof = null;
    try {
      savedProof = await saveSettlementProof(req.file);
      technicianSettlementSvc.createRequest(req.session.techId, {
        method: req.body.method,
        entryIds: req.body.entry_ids,
        depositAll: req.body.deposit_all,
        includeOpening: req.body.include_opening,
        notes: req.body.notes,
        proofUrl: savedProof?.publicUrl || '',
        proofOriginalName: req.file?.originalname || '',
        ip: req.ip,
        userAgent: req.headers['user-agent'] || ''
      });
      req.session._msg = { type: 'success', text: 'Pengajuan setoran dikirim dan menunggu konfirmasi admin.' };
      return res.redirect('/tech/payments');
    } catch (error) {
      if (savedProof?.filePath) {
        try { fs.unlinkSync(savedProof.filePath); } catch (_cleanupError) {}
      }
      req.session._msg = { type: 'error', text: error.message || 'Pengajuan setoran gagal dibuat.' };
      return res.redirect('/tech/payments');
    }
  });
});

router.post('/payments/deposits/:id/cancel', requireTechSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    technicianSettlementSvc.cancelRequest(req.params.id, req.session.techId, {
      name: req.session.techName,
      ip: req.ip,
      userAgent: req.headers['user-agent'] || ''
    });
    req.session._msg = { type: 'success', text: 'Pengajuan setoran dibatalkan.' };
  } catch (error) {
    req.session._msg = { type: 'error', text: error.message || 'Pengajuan setoran gagal dibatalkan.' };
  }
  res.redirect('/tech/payments');
});

// --- NETWORK MAP ---
router.get('/map', requireTechSession, (req, res) => {
  let focusNetworkAsset=null;
  if(req.query.task_id){
    try {
      const context=require('../services/networkOperationsService').taskNetworkContext(req.query.task_id,req.session.techId);
      if(!context)return res.status(404).send('Tugas jaringan tidak ditemukan untuk akun Anda.');
      const asset=context.asset_id?networkPlanningSvc.getAsset(context.asset_id):null;
      focusNetworkAsset={...context,lat:asset?.lat??null,lng:asset?.lng??null};
    }catch(error){return res.status(400).send('Pilihan tugas tidak valid.');}
  }
  const customers = customerSvc.getAllCustomers();
  const odps = odpSvc.getAllOdps();
  const networkWorkspace = networkPlanningSvc.getWorkspaceSnapshot();

  renderTechPage(req, res, 'tech/map', { 
    title: 'Peta Jaringan', 
    activePage: 'map', 
    customers, 
    odps,
    networkWorkspace,
    focusNetworkAsset,
    msg: flashMsg(req),
    settings: getSetting('office_lat') ? { office_lat: getSetting('office_lat'), office_lng: getSetting('office_lng') } : {}
  });
});

router.get('/customers', requireTechSession, (req, res) => {
  const search = String(req.query.search || '').trim();
  const status = ['active','suspended','inactive'].includes(String(req.query.status || '')) ? String(req.query.status) : '';
  const pagination = customerSvc.getCustomersPage({ search, status, page:req.query.page, pageSize:25 });
  renderTechPage(req, res, 'tech/customers', {
    title: 'Pelanggan',
    activePage: 'customers',
    customers: pagination.rows,
    pagination,
    search,
    filterStatus: status,
    msg: flashMsg(req)
  });
});

router.post('/api/location', requireTechSession, express.json({ limit: '32kb' }), (req, res) => {
  try {
    const techId = Number(req.session?.techId || 0) || 0;
    if (!techId) return res.status(401).json({ ok: false, error: 'unauthorized' });

    if (req.body && req.body.enabled === false) {
      employeeLocationSvc.clearEmployeeLocation('technician', techId, String(req.body.reason || 'disabled'));
      return res.json({ ok: true, disabled: true });
    }

    const tech = techSvc.getTechById(techId);
    if (!tech) return res.status(404).json({ ok: false, error: 'technician_not_found' });

    const location = employeeLocationSvc.upsertEmployeeLocation({
      role: 'technician',
      employeeId: techId,
      username: tech.username,
      name: tech.name || req.session?.techName || 'Teknisi',
      phone: tech.phone || '',
      lat: req.body?.lat,
      lng: req.body?.lng,
      accuracy: req.body?.accuracy,
      source: 'portal-tech',
      userAgent: req.headers['user-agent'] || '',
      note: String(req.body?.note || '').trim()
    });

    return res.json({ ok: true, location });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message || 'Gagal menyimpan lokasi teknisi.' });
  }
});

// --- ACTIONS ---
router.post('/tickets/:id/take', requireTechSession, async (req, res) => {
  try {
    const ticket = techSvc.takeTicket(req.params.id, req.session.techId);
    customerSvc.addPortalNotification(ticket.customer_id, {
      kind: 'ticket',
      tab: 'ticketing',
      title: `Tiket #${ticket.id} ditangani`,
      body: `${req.session.techName || 'Teknisi'} telah menerima tiket Anda.`
    }, { dedupeWindowMs: 30 * 60 * 1000, push: true });
    await notifyTicketAssigned({ ticketId: ticket.id, baseUrl: `${req.protocol}://${req.get('host')}` });
    req.session._msg = { type: 'success', text: 'Tiket berhasil diambil. Silakan mulai kerjakan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengambil tiket: ' + e.message };
  }
  res.redirect('/tech');
});

router.get('/tickets/:id', requireTechSession, (req, res) => {
  const ticket = ticketSvc.getTicketById(req.params.id);
  if (!ticket || Number(ticket.technician_id || 0) !== Number(req.session.techId || 0)) {
    req.session._msg = { type: 'error', text: 'Tiket tidak ditemukan atau bukan tugas Anda.' };
    return res.redirect('/tech');
  }
  ticketSvc.markTicketRead(ticket.id, 'technician', req.session.techId);
  return renderTechPage(req, res, 'tech/ticket_detail', {
    title: `Tiket #${ticket.id}`,
    activePage: 'dashboard',
    ticket,
    messages: ticketSvc.getTicketMessages(ticket.id).map(ticketSvc.serializeMessage),
    msg: flashMsg(req)
  });
});

router.post('/tickets/:id/messages', requireTechSession, ticketImageUpload, async (req, res) => {
  try {
    const ticket = ticketSvc.getTicketById(req.params.id);
    if (!ticket || Number(ticket.technician_id || 0) !== Number(req.session.techId || 0)) throw new Error('Tiket bukan tugas Anda.');
    const message = String(req.body.message || '').trim();
    const image = await saveTechTicketImage(req.file);
    const row = ticketSvc.addTicketMessage(ticket.id, {
      sender_type: 'technician',
      sender_name: req.session.techName || 'Teknisi',
      sender_id: Number(req.session.techId || 0) || null,
      message,
      wait_for_customer: String(req.body.wait_for_customer || '') === '1',
      ...(image || {})
    });
    customerSvc.addPortalNotification(ticket.customer_id, {
      kind: 'ticket', tab: 'ticketing', title: String(req.body.wait_for_customer || '') === '1'
        ? `Tiket #${ticket.id} menunggu balasan Anda`
        : `Balasan teknisi untuk tiket #${ticket.id}`,
      body: String(row.message || 'Teknisi mengirim foto perkembangan.').slice(0, 160)
    }, { dedupeWindowMs: 30000, push: true });
    req.session._msg = { type: 'success', text: String(req.body.wait_for_customer || '') === '1'
      ? 'Pesan dikirim dan tiket menunggu pelanggan.'
      : 'Perkembangan berhasil dikirim.' };
  } catch (error) {
    req.session._msg = { type: 'error', text: `Gagal mengirim perkembangan: ${error.message}` };
  }
  return res.redirect(`/tech/tickets/${req.params.id}`);
});

router.post('/tickets/:id/start', requireTechSession, (req, res) => {
  try {
    const before = ticketSvc.getTicketById(req.params.id);
    const ticket = ticketSvc.startTicketWork(req.params.id, req.session.techId, req.session.techName || 'Teknisi');
    if (before?.status !== 'in_progress') {
      ticketSvc.addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: `${req.session.techName || 'Teknisi'} mulai mengerjakan tiket.` });
      customerSvc.addPortalNotification(ticket.customer_id, {
        kind: 'ticket', tab: 'ticketing', title: `Tiket #${ticket.id} mulai dikerjakan`,
        body: `${req.session.techName || 'Teknisi'} sedang menangani kendala Anda.`
      }, { dedupeWindowMs: 60000, push: true });
    }
    req.session._msg = { type: 'success', text: 'Pekerjaan dimulai.' };
  } catch (error) {
    req.session._msg = { type: 'error', text: `Gagal memulai tiket: ${error.message}` };
  }
  return res.redirect(`/tech/tickets/${req.params.id}`);
});

router.post('/tickets/:id/depart', requireTechSession, (req, res) => {
  try {
    const before = ticketSvc.getTicketById(req.params.id);
    const ticket = ticketSvc.departTicket(req.params.id, req.session.techId, req.session.techName || 'Teknisi');
    if (before?.status !== 'en_route') {
      ticketSvc.addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: `${req.session.techName || 'Teknisi'} sedang menuju lokasi pelanggan.` });
      customerSvc.addPortalNotification(ticket.customer_id, {
        kind: 'ticket', tab: 'ticketing', title: `Teknisi menuju lokasi untuk tiket #${ticket.id}`,
        body: `${req.session.techName || 'Teknisi'} sedang menuju lokasi Anda. Posisi dapat dipantau dari detail tiket.`
      }, { dedupeWindowMs: 60000, push: true });
    }
    req.session._msg = { type: 'success', text: 'Status menuju lokasi aktif. Lokasi Anda sekarang dapat dipantau pelanggan.' };
  } catch (error) {
    req.session._msg = { type: 'error', text: `Gagal memulai perjalanan: ${error.message}` };
  }
  return res.redirect(`/tech/tickets/${req.params.id}`);
});

router.post('/tickets/:id/update', requireTechSession, ticketImageUpload, async (req, res) => {
  try {
    const status = String(req.body.status || 'in_progress');
    const ticketId = req.params.id;
    const techId = req.session.techId;
    
    if (status === 'resolved') {
      const completionNote = String(req.body.completion_note || '').trim();
      if (!completionNote) throw new Error('Catatan hasil pekerjaan wajib diisi.');
      const activeTicket = ticketSvc.getTicketById(ticketId);
      if (!activeTicket || Number(activeTicket.technician_id || 0) !== Number(techId || 0)) throw new Error('Tiket bukan tugas Anda.');
      if (activeTicket.status === 'resolved') {
        req.session._msg = { type: 'success', text: 'Pekerjaan ini sudah selesai.' };
        return res.redirect(`/tech/tickets/${ticketId}`);
      }
      let payrollActor = null;
      if (activeTicket?.technician_task_id) {
        payrollActor = {
          type: 'technician', id: techId, name: req.session.techName || 'Teknisi',
          ip: req.ip, userAgent: req.headers['user-agent'] || ''
        };
        if (req.file) await technicianPayrollSvc.saveTaskEvidence(activeTicket.technician_task_id, techId, [req.file], payrollActor);
        technicianPayrollSvc.assertTaskSubmissionReady(activeTicket.technician_task_id, techId, completionNote);
      }
      const completionImage = await saveTechTicketImage(req.file);
      ticketSvc.addTicketMessage(ticketId, {
        sender_type: 'technician', sender_name: req.session.techName || 'Teknisi', message: completionNote,
        ...(completionImage || {})
      });
      ticketSvc.completeTicketWork(ticketId, techId, completionNote);
      const completedTicket = ticketSvc.getTicketById(ticketId);
      if (completedTicket?.technician_task_id) {
        technicianPayrollSvc.submitTaskForPayroll(completedTicket.technician_task_id, techId, payrollActor || {});
      }
    } else {
      ticketSvc.updateTicketStatus(ticketId, status, techId);
    }
    const ticket = ticketSvc.getTicketById(ticketId);
    if (ticket?.customer_id) {
      const statusLabel = String(ticket.status || status || 'open').replace(/_/g, ' ').toUpperCase();
      customerSvc.addPortalNotification(ticket.customer_id, {
        kind: 'ticket',
        tab: 'ticketing',
        title: `Update tiket #${ticket.id}`,
        body: `${ticket.subject || 'Keluhan pelanggan'} - Status ${statusLabel}`
      }, { dedupeWindowMs: 5 * 60 * 1000, push: true });
    }
    req.session._msg = { type: 'success', text: 'Status keluhan berhasil diperbarui.' };

    // --- WHATSAPP NOTIFICATION FOR RESOLVED TICKET ---
    if (status === 'resolved') {
      try {
        const { getSettingsWithCache } = require('../config/settingsManager');
        const settings = getSettingsWithCache();
        
        if (settings.whatsapp_enabled) {
          if (ticket) {
            const waMsg = `*TIKET SELESAI*\n\n` +
                         `*ID Tiket:* #${ticket.id}\n` +
                         `*Pelanggan:* ${ticket.customer_name}\n` +
                         `*Subjek:* ${ticket.subject}\n` +
                         `*Teknisi:* ${req.session.techName}\n\n` +
                         `Teknisi telah menyelesaikan pekerjaan. Detail hasil tersedia di portal pelanggan.`;

            // Kirim ke Pelanggan
            if (ticket.customer_phone) {
              await whatsappGateway.sendText(ticket.customer_phone, waMsg);
            }

            // Kirim ke Admin
            if (settings.whatsapp_admin_numbers && settings.whatsapp_admin_numbers.length > 0) {
              const adminMsg = `*LAPORAN TIKET SELESAI*\n\n` +
                               `*ID Tiket:* #${ticket.id}\n` +
                               `*Pelanggan:* ${ticket.customer_name}\n` +
                               `*Teknisi:* ${req.session.techName}\n` +
                               `*Subjek:* ${ticket.subject}\n` +
                               `*Pesan:* ${ticket.message}`;
              const seen = new Set();
              for (const adminPhone of settings.whatsapp_admin_numbers) {
                let digits = String(adminPhone || '').replace(/\D/g, '');
                if (!digits) continue;
                if (digits.startsWith('0')) digits = '62' + digits.slice(1);
                if (seen.has(digits)) continue;
                seen.add(digits);
                await whatsappGateway.sendText(digits, adminMsg);
              }
            }
          }
        }
      } catch (waErr) {
        console.error(`[TechPortal] WA Notification Error: ${waErr.message}`);
      }
    }
    // -------------------------------------------------

  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal update keluhan: ' + e.message };
  }
  res.redirect('/tech');
});

router.post('/tasks/:id/acknowledge', requireTechSession, (req, res) => {
  try {
    techSvc.acknowledgeTechnicianTask(req.params.id, req.session.techId);
    req.session._msg = { type: 'success', text: 'Tugas sudah diterima. Admin dapat melihat konfirmasi Anda.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menerima tugas: ' + e.message };
  }
  res.redirect('/tech/tasks');
});

router.post('/tasks/:id/start', requireTechSession, (req, res) => {
  try {
    const before = techSvc.getTechnicianTaskById(req.params.id, req.session.techId);
    techSvc.startTechnicianTask(req.params.id, req.session.techId);
    if (before?.ticket_id && before.status !== 'in_progress') {
      const ticket = ticketSvc.getTicketById(before.ticket_id);
      ticketSvc.addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: `${req.session.techName || 'Teknisi'} mulai melakukan perbaikan.` });
      customerSvc.addPortalNotification(ticket.customer_id, { kind: 'ticket', tab: 'ticketing', title: `Tiket #${ticket.id} sedang diperbaiki`, body: `${req.session.techName || 'Teknisi'} mulai menangani kendala Anda.` }, { dedupeWindowMs: 60000, push: true });
    }
    req.session._msg = { type: 'success', text: 'Job lapangan sudah dimulai.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memulai job: ' + e.message };
  }
  res.redirect('/tech/tasks');
});

router.post('/tasks/:id/depart', requireTechSession, (req, res) => {
  try {
    const before = techSvc.getTechnicianTaskById(req.params.id, req.session.techId);
    techSvc.departTechnicianTask(req.params.id, req.session.techId);
    if (before?.ticket_id && before.status !== 'en_route') {
      const ticket = ticketSvc.getTicketById(before.ticket_id);
      ticketSvc.addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: `${req.session.techName || 'Teknisi'} sedang menuju lokasi pelanggan.` });
      customerSvc.addPortalNotification(ticket.customer_id, { kind: 'ticket', tab: 'ticketing', title: `Teknisi menuju lokasi untuk tiket #${ticket.id}`, body: `${req.session.techName || 'Teknisi'} sedang menuju lokasi Anda.` }, { dedupeWindowMs: 60000, push: true });
    }
    req.session._msg = { type: 'success', text: 'Status menuju lokasi sudah aktif.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memulai perjalanan: ' + e.message };
  }
  res.redirect('/tech/tasks');
});

router.post('/tasks/:id/evidence', requireTechSession, taskEvidenceUpload, async (req, res) => {
  try {
    const files = Array.isArray(req.files)
      ? req.files.filter((file) => file && Number(file.size || 0) > 0)
      : [];
    if (!files.length) {
      return res.status(422).json({
        ok: false,
        message: 'File foto tidak terbaca dari perangkat. Pilih foto dari penyimpanan perangkat lalu coba lagi.',
        state: null,
        fieldErrors: { evidence: 'Tidak ada file foto yang diterima.' }
      });
    }
    const actor = {
      type: 'technician', id: req.session.techId, name: req.session.techName || 'Teknisi',
      ip: req.ip, userAgent: req.headers['user-agent'] || ''
    };
    const evidence = await technicianPayrollSvc.saveTaskEvidence(req.params.id, req.session.techId, files, actor);
    return res.json({
      ok: true,
      message: `${files.length} foto sudah diterima server.`,
      state: { evidenceCount: evidence.length }
    });
  } catch (error) {
    return res.status(422).json({
      ok: false,
      message: error.message || 'Foto bukti gagal disimpan.',
      state: null,
      fieldErrors: { evidence: error.message || 'Foto bukti gagal disimpan.' }
    });
  }
});

router.post('/tasks/:id/materials/:materialId/:action', requireTechSession, (req, res) => {
  try {
    techSvc.resolveTechnicianTaskMaterial(
      req.params.id,
      req.params.materialId,
      req.session.techId,
      req.params.action,
      req.session.techName || 'Teknisi'
    );
    req.session._msg = { type: 'success', text: req.params.action === 'use' ? 'Material dicatat terpakai.' : 'Material dikembalikan ke gudang.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui material: ' + e.message };
  }
  res.redirect('/tech/tasks');
});

router.post('/tasks/:id/complete', requireTechSession, taskEvidenceUpload, async (req, res) => {
  try {
    const actor = {
      type: 'technician', id: req.session.techId, name: req.session.techName || 'Teknisi',
      ip: req.ip, userAgent: req.headers['user-agent'] || ''
    };
    const before = techSvc.getTechnicianTaskById(req.params.id, req.session.techId);
    if (!before) throw new Error('Tugas teknisi tidak ditemukan.');
    if (before.status === 'done') {
      req.session._msg = { type: 'success', text: 'Job ini sudah selesai.' };
      return res.redirect('/tech/tasks');
    }
    await technicianPayrollSvc.saveTaskEvidence(req.params.id, req.session.techId, req.files || [], actor);
    technicianPayrollSvc.assertTaskSubmissionReady(req.params.id, req.session.techId, req.body.completion_note);
    techSvc.completeTechnicianTask(req.params.id, req.session.techId, String(req.body.completion_note || '').trim());
    technicianPayrollSvc.submitTaskForPayroll(req.params.id, req.session.techId, actor);
    if (before?.ticket_id) {
      const ticket = ticketSvc.getTicketById(before.ticket_id);
      ticketSvc.addTicketMessage(ticket.id, { sender_type: 'system', sender_name: 'Sistem', message: `${req.session.techName || 'Teknisi'} menyelesaikan perbaikan: ${String(req.body.completion_note || '').trim()}` });
      customerSvc.addPortalNotification(ticket.customer_id, { kind: 'ticket', tab: 'ticketing', title: `Tiket #${ticket.id} selesai`, body: String(req.body.completion_note || 'Perbaikan telah diselesaikan.').trim().slice(0, 180) }, { dedupeWindowMs: 60000, push: true });
    }
    req.session._msg = {
      type: 'success',
      text: before?.ticket_id
        ? 'Hasil pekerjaan dikirim. Tiket menunggu konfirmasi pelanggan dan upah sudah masuk antrean.'
        : 'Job selesai dan upah diajukan untuk persetujuan admin.'
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyelesaikan job: ' + e.message };
  }
  res.redirect('/tech/tasks');
});

router.post('/tasks/:id/payroll-submit', requireTechSession, taskEvidenceUpload, async (req, res) => {
  try {
    const actor = {
      type: 'technician', id: req.session.techId, name: req.session.techName || 'Teknisi',
      ip: req.ip, userAgent: req.headers['user-agent'] || ''
    };
    await technicianPayrollSvc.saveTaskEvidence(req.params.id, req.session.techId, req.files || [], actor);
    const state = technicianPayrollSvc.submitTaskForPayroll(req.params.id, req.session.techId, actor);
    return respondTechPayroll(req, res, { ok: true, message: 'Pengajuan upah berhasil dikirim ulang.', state });
  } catch (error) {
    return respondTechPayroll(req, res, { ok: false, message: error.message || 'Gagal mengajukan upah.' });
  }
});

router.post('/payroll/items/:id/dispute', requireTechSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = {
      type: 'technician', id: req.session.techId, name: req.session.techName || 'Teknisi',
      ip: req.ip, userAgent: req.headers['user-agent'] || ''
    };
    const state = technicianPayrollSvc.disputeCompensation(req.params.id, req.session.techId, req.body.reason, actor);
    return respondTechPayroll(req, res, { ok: true, message: 'Keberatan dikirim. Pengajuan dikembalikan ke admin untuk diperiksa.', state });
  } catch (error) {
    return respondTechPayroll(req, res, { ok: false, message: error.message || 'Gagal mengajukan keberatan.' });
  }
});

// --- MONITORING ONU ---
router.get('/monitoring', requireTechSession, (req, res) => {
  renderTechPage(req, res, 'tech/monitoring', {
    title: 'Monitoring ONU',
    activePage: 'monitoring',
    msg: flashMsg(req)
  });
});

// --- CREATE CUSTOMER (Technician) ---
router.get('/customers/new', requireTechSession, (req, res) => {
  const revision = req.query.revision ? require('../services/technicianRegistrationHistoryService').detail(req.query.revision,req.session.techId) : null;
  if(req.query.revision && (!revision || revision.request.status!=='rejected'))return res.sendStatus(404);
  if(revision)revision.photos=require('../services/technicianRegistrationHistoryService').reusablePhotos(revision.payload);
  res.set('Cache-Control','private, no-store');
  const packages = require('../services/techCustomerRegistrationService').visiblePackages();
  const odps = odpSvc.getAllOdps();
  const areas = customerCommercialSvc.listAreas();
  const salesPeople = customerCommercialSvc.listSales();
  const requests = db.prepare(`
    SELECT r.*, p.name as package_name
    FROM technician_customer_requests r
    LEFT JOIN packages p ON p.id = r.package_id
    WHERE r.technician_id = ?
    ORDER BY r.id DESC
    LIMIT 20
  `).all(req.session.techId);
  renderTechPage(req, res, 'tech/create_customer', {
    title: 'Tambah Pelanggan',
    activePage: 'create_customer',
    packages,
    odps,
    areas,
    salesPeople,
    requests,
    revision,
    msg: flashMsg(req)
  });
});

router.get('/customer-requests/:id/form', requireTechSession, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(404);
  const row = db.prepare('SELECT * FROM technician_customer_requests WHERE id=? AND technician_id=?').get(id, req.session.techId);
  if (!row) return res.sendStatus(404);
  const payload = JSON.parse(row.payload_json || '{}');
  const customer = row.approved_customer_id ? customerSvc.getCustomerById(row.approved_customer_id) : {
    ...payload,
    created_at: row.created_at,
    package_name: db.prepare('SELECT name FROM packages WHERE id=?').get(payload.package_id || null)?.name,
    package_price: db.prepare('SELECT price FROM packages WHERE id=?').get(payload.package_id || null)?.price
  };
  if (customer && !customer.installer_name) customer.installer_name = db.prepare('SELECT name FROM technicians WHERE id=?').get(row.technician_id)?.name || '';
  if (!customer) return res.sendStatus(404);
  res.set('Cache-Control', 'no-store');
  return res.render('customer_registration_form', { customer, settings: getSettingsWithCache(), requestStatus: row.status, requestId: row.id,
    pdfUrl:`/tech/customer-requests/${row.id}/download`, backUrl:`/tech/customer-requests/${row.id}`,
    terms:require('../config/customerRegistrationTerms.json') });
});

router.get('/customer-requests/:id/download', requireTechSession, (req, res, next) => {
  const data = require('../services/technicianRegistrationHistoryService').detail(req.params.id, req.session.techId);
  if (!data) return res.sendStatus(404);
  return require('../services/customerRegistrationPdfService').sendPdf(res, { customer:data.customer, settings:getSettingsWithCache(), requestStatus:data.request.status, requestId:data.request.id }, next);
});

router.get('/customer-requests/:id', requireTechSession, (req, res) => {
  const registration = require('../services/technicianRegistrationHistoryService').detail(req.params.id, req.session.techId);
  if (!registration) return res.sendStatus(404);
  res.set('Cache-Control', 'private, no-store');
  return renderTechPage(req, res, 'tech/customer_request', { title:'Hasil pendaftaran', activePage:'history', registration });
});

router.post('/customer-requests/:id/delete', requireTechSession, (req, res) => {
  const removed=require('../services/technicianRegistrationHistoryService').remove(req.params.id,req.session.techId);
  if(!removed)return res.sendStatus(409);
  auditTrail.logAuditTrail({action:'DELETE_REJECTED_REGISTRATION',entity_type:'technician_customer_request',entity_id:Number(req.params.id),actor_type:'technician',actor_id:req.session.techId,actor_name:req.session.techName,details:{reason:'Dibatalkan teknisi setelah ditolak admin'}});
  req.session._msg={type:'success',text:'Pengajuan yang ditolak telah dihapus.'};
  return res.redirect('/tech/history?view=registrations');
});

router.post('/customers', requireTechSession, customerImageUpload, async (req, res) => {
  const createdPhotos = [];
  let requestSaved = false;
  try {
    const revision = req.body.revision_request_id ? require('../services/technicianRegistrationHistoryService').detail(req.body.revision_request_id,req.session.techId) : null;
    if(req.body.revision_request_id && (!revision || revision.request.status!=='rejected'))throw new Error('Pengajuan tidak dapat diperbaiki. Buka kembali riwayat pendaftaran.');
    const previousPhotos=revision?require('../services/technicianRegistrationHistoryService').reusablePhotos(revision.payload):{};
    req.body = await require('../services/techCustomerRegistrationService').prepare(req.body, req.files, previousPhotos);
    if(revision){req.body.registration_key=revision.payload.registration_key;req.body._registrationRequestId=revision.request.id;}
    require('../services/customerRegistrationService').assignInstaller(req.body, req.session.techId);
    require('../services/customerRegistrationService').validateRegistration(req.body);
    const name = String(req.body.name || '').trim();
    if (!name) throw new Error('Nama pelanggan wajib diisi');
    const customerType = customerCommercialSvc.normalizeCustomerType(req.body.customer_type, 'new');
    const billingType = customerCommercialSvc.normalizeBillingType(req.body.billing_type, 'prepaid');
    const connectionType = String(req.body.connection_type || 'pppoe').trim().toLowerCase();
    const allowedConnectionTypes = new Set(['pppoe', 'pppoe_radius', 'hotspot_binding', 'dhcp', 'static', 'billing_only']);
    if (!allowedConnectionTypes.has(connectionType)) throw new Error('Jenis koneksi tidak valid');
    const isSurvey = customerType === 'survey';
    const installDate = String(req.body.install_date || '').trim();
    if (!isSurvey && !/^\d{4}-\d{2}-\d{2}$/.test(installDate)) {
      throw new Error('Tanggal pemasangan wajib diisi');
    }
    const parsedInstallDate = installDate ? new Date(`${installDate}T00:00:00Z`) : null;
    if (installDate && (Number.isNaN(parsedInstallDate.getTime()) || parsedInstallDate.toISOString().slice(0, 10) !== installDate)) {
      throw new Error('Tanggal pemasangan tidak valid');
    }
    const isolateDay = Number.parseInt(req.body.isolate_day, 10);
    if (!isSurvey && (!Number.isInteger(isolateDay) || isolateDay < 1 || isolateDay > 31)) {
      throw new Error('Tanggal jatuh tempo tagihan wajib diisi antara 1 sampai 31');
    }

    const housePhotoResult = req.files?.house_photo_file?.[0]
      ? await persistCompressedImageUpload(req.files.house_photo_file[0], 'tech-house-photo', { maxBytes: DEFAULT_MAX_BYTES })
      : null;
    if (housePhotoResult) createdPhotos.push(housePhotoResult.filePath);
    const ktpPhotoResult = req.files?.ktp_photo_file?.[0]
      ? await persistCompressedImageUpload(req.files.ktp_photo_file[0], 'tech-ktp-photo', { maxBytes: DEFAULT_MAX_BYTES })
      : null;
    if (ktpPhotoResult) createdPhotos.push(ktpPhotoResult.filePath);
    const housePhotoUrl = housePhotoResult?.publicUrl || previousPhotos.house_photo_file || '';
    const ktpPhotoUrl = ktpPhotoResult?.publicUrl || previousPhotos.ktp_photo_file || '';

    const customerData = {
      name,
      phone: String(req.body.phone || '').trim(),
      email: String(req.body.email || '').trim(),
      address: String(req.body.address || '').trim(),
      area_id: req.body.area_id ? Number(req.body.area_id) : null,
      customer_type: customerType,
      billing_type: billingType,
      billing_started_at: String(req.body.billing_started_at || installDate || '').trim(),
      registration_key: req.body.registration_key,
      customer_code: req.body.customer_code,
      installer_technician_id: req.body.installer_technician_id,
      installer_name: req.body.installer_name,
      shared_phone_confirmed: req.body.shared_phone_confirmed || '',
      nik: String(req.body.nik || '').trim(),
      npwp: String(req.body.npwp || '').trim(),
      house_photo_url: housePhotoUrl,
      ktp_photo_url: ktpPhotoUrl,
      package_id: req.body.package_id ? Number(req.body.package_id) : null,
      connection_type: connectionType,
      create_pppoe_secret: isTruthyFormValue(req.body.create_pppoe_secret) ? 1 : 0,
      pppoe_username: String(req.body.pppoe_username || '').trim(),
      pppoe_password: String(req.body.pppoe_password || '').trim(),
      normal_pppoe_profile: String(req.body.normal_pppoe_profile || '').trim(),
      static_ip: String(req.body.static_ip || '').trim(),
      mac_address: String(req.body.mac_address || '').trim(),
      hotspot_username: String(req.body.hotspot_username || '').trim(),
      hotspot_profile: String(req.body.hotspot_profile || '').trim(),
      hotspot_binding_id: String(req.body.hotspot_binding_id || '').trim(),
      dhcp_server: String(req.body.dhcp_server || '').trim(),
      router_id: req.body.router_id ? Number(req.body.router_id) : null,
      olt_id: req.body.olt_id ? Number(req.body.olt_id) : null,
      odp_id: req.body.odp_id ? Number(req.body.odp_id) : null,
      pon_port: String(req.body.pon_port || '').trim(),
      onu_name: String(req.body.onu_name || '').trim(),
      genieacs_tag: String(req.body.genieacs_tag || '').trim(),
      device_serial_number: String(req.body.device_serial_number || '').trim(),
      ...require('../services/customerRegistrationService').validateLocation(req.body),
      lat: String(req.body.lat || '').trim(),
      lng: String(req.body.lng || '').trim(),
      isolir_profile: String(req.body.isolir_profile || 'BEATISOLIR').trim() || 'BEATISOLIR',
      status: isSurvey ? 'inactive' : (String(req.body.status || 'active').trim() || 'active'),
      install_date: installDate || null,
      notes: String(req.body.notes || '').trim(),
      auto_isolate: isSurvey ? 0 : (req.body.auto_isolate !== undefined ? Number(req.body.auto_isolate) : 1),
      isolate_day: Number.isInteger(isolateDay) ? isolateDay : 10,
      sales_id: req.body.sales_id ? Number(req.body.sales_id) : null,
      incentive_mode: String(req.body.incentive_mode || 'none').trim().toLowerCase(),
      incentive_value: Math.max(0, Number(req.body.incentive_value || 0) || 0)
    };

    const commercial = customerCommercialSvc.normalizeCommercialPayload(customerData);
    customerCommercialSvc.assertReferences(commercial);
    if (!isSurvey && ['pppoe', 'pppoe_radius'].includes(connectionType) && !customerData.pppoe_username) {
      throw new Error('Username akun internet wajib diisi untuk koneksi PPP.');
    }
    if (!isSurvey && connectionType === 'dhcp' && (!customerData.router_id || !customerData.static_ip || !customerData.mac_address)) {
      throw new Error('Koneksi DHCP membutuhkan router, IP reservasi, dan MAC address.');
    }
    if (!isSurvey && connectionType === 'static' && (!customerData.router_id || !customerData.static_ip)) {
      throw new Error('Koneksi Static IP membutuhkan router dan IP pelanggan.');
    }

    if (!isSurvey && ['pppoe', 'pppoe_radius'].includes(connectionType) && customerData.pppoe_password && customerData.pppoe_password.length < 4) {
      throw new Error('Password akun internet minimal 4 karakter');
    }

    if (!isSurvey && connectionType === 'pppoe' && customerData.pppoe_username) {
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(customerData.router_id ?? null, customerData.pppoe_username);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);


    }

    if (!isSurvey && connectionType === 'pppoe' && customerData.create_pppoe_secret && !customerData.pppoe_username) {
      throw new Error('Username PPPoE wajib diisi jika ingin membuat secret baru');
    }

    const pendingDuplicate = db.prepare("SELECT id FROM technician_customer_requests WHERE technician_id=? AND status='pending' AND customer_name=? AND customer_phone=? AND pppoe_username=? LIMIT 1").get(Number(req.session.techId), customerData.name, customerData.phone, customerData.pppoe_username);
    if (pendingDuplicate) throw new Error('Pengajuan yang sama sudah menunggu pemeriksaan admin. Jangan kirim ulang.');
    let insertResult;
    if(revision){
      customerData.resubmitted_at=new Date().toISOString();
      const updated=db.prepare(`UPDATE technician_customer_requests SET customer_name=?,customer_phone=?,package_id=?,router_id=?,pppoe_username=?,payload_json=?,status='pending',review_note='',reviewed_by_name='',reviewed_at=NULL
        WHERE id=? AND technician_id=? AND status='rejected' AND approved_customer_id IS NULL`).run(customerData.name,customerData.phone,customerData.package_id,customerData.router_id,customerData.pppoe_username,JSON.stringify(customerData),revision.request.id,req.session.techId);
      if(updated.changes!==1)throw new Error('Pengajuan sudah berubah. Periksa riwayat sebelum mengirim ulang.');
      insertResult={lastInsertRowid:revision.request.id};
      auditTrail.logAuditTrail({action:'RESUBMIT_REGISTRATION',entity_type:'technician_customer_request',entity_id:revision.request.id,actor_type:'technician',actor_id:req.session.techId,actor_name:req.session.techName,details:{previousReviewNote:revision.request.review_note,previousReviewedAt:revision.request.reviewed_at}});
    }else insertResult = db.prepare(`
      INSERT INTO technician_customer_requests (
        technician_id, customer_name, customer_phone, package_id, router_id, pppoe_username, payload_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      Number(req.session.techId || 0),
      customerData.name,
      customerData.phone || '',
      customerData.package_id || null,
      customerData.router_id || null,
      customerData.pppoe_username || '',
      JSON.stringify(customerData)
    );
    requestSaved = true;

    setImmediate(() => {
      notifyApprovalRequired({
        type: 'technician_customer_request',
        title: 'Approval Pelanggan Teknisi',
        requester: req.session.techName || req.session.techUsername || `Teknisi #${req.session.techId}`,
        subject: `${customerData.name}${customerData.phone ? ` (${customerData.phone})` : ''}`,
        detail: `Request #${Number(insertResult.lastInsertRowid || 0)}${customerData.pppoe_username ? ` - PPPoE ${customerData.pppoe_username}` : ''}`,
        targetUrl: '/admin/customer-requests?status=pending'
      }).catch((error) => console.warn('[TechApproval] Gagal kirim notif admin:', error.message || String(error)));
    });

    req.session._msg = { type: 'success', text: `Pengajuan pelanggan "${name}" berhasil dikirim. Menunggu approval admin.` };
    return registrationResponse(req, res, `/tech/customer-requests/${Number(insertResult.lastInsertRowid)}`, true,
      require('../services/customerRegistrationService').registrationSummary({
        ...customerData,
        package_name: db.prepare('SELECT name FROM packages WHERE id=?').get(customerData.package_id || null)?.name,
        package_price: db.prepare('SELECT price FROM packages WHERE id=?').get(customerData.package_id || null)?.price
      }, {
        pending: true,
        password: customerData.create_pppoe_secret || connectionType === 'pppoe_radius' ? (customerData.pppoe_password || customerData.pppoe_username) : null,
        printUrl: `/tech/customer-requests/${Number(insertResult.lastInsertRowid)}/form`
      }));
  } catch (e) {
    if (!requestSaved) for (const file of createdPhotos) {
      try { require('fs').unlinkSync(file); } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') console.warn('[TechRegistration] Foto gagal dibersihkan:', cleanupError.code);
      }
    }
    req.session._msg = requestSaved
      ? { type: 'success', text: 'Pengajuan sudah tersimpan. Proses lanjutan perlu diperiksa: ' + e.message }
      : { type: 'error', text: 'Gagal membuat pelanggan: ' + e.message };
    return registrationResponse(req, res, '/tech/customers/new', requestSaved);
  }
});

// API Endpoints for Technician
const customerDevice = require('../services/customerDeviceService');

router.get('/api/mikrotik/pppoe-users', requireTechSession, async (req, res) => {
  try {
    const parsedRouterId = req.query.routerId ? Number(req.query.routerId) : null;
    const requestedRouterId = Number.isFinite(parsedRouterId) && parsedRouterId > 0 ? parsedRouterId : null;
    const routerId = requestedRouterId && mikrotikService.getRouterById(requestedRouterId) ? requestedRouterId : null;
    const users = await mikrotikService.getPppoeUsers(routerId);
    const usedRows = db.prepare("SELECT pppoe_username FROM customers WHERE router_id IS ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(routerId);
    const used = new Set(usedRows.map(r => String(r.pppoe_username).trim()).filter(Boolean));
    const filtered = (Array.isArray(users) ? users : []).filter(u => u && u.name && !used.has(String(u.name).trim()));
    res.json(filtered.map(user => ({ name: String(user.name) })));
  } catch (e) {
    res.status(500).json({ error: 'Gagal memuat akun PPPoE.' });
  }
});

router.get('/api/mikrotik/pppoe-profiles', requireTechSession, async (req, res) => {
  try {
    const requestedRouterId = req.query.routerId ? Number(req.query.routerId) : null;
    const routerId = requestedRouterId && mikrotikService.getRouterById(requestedRouterId) ? requestedRouterId : null;
    const profiles = await mikrotikService.getPppoeProfiles(routerId);
    res.json(profiles);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/odps/:id/ports', requireTechSession, (req, res) => {
  try {
    const odpId = Number(req.params.id);
    if (!odpId) return res.status(400).json({ error: 'ODP tidak valid' });
    const usage = odpSvc.getOdpPortUsage(odpId);
    if (!usage) return res.status(404).json({ error: 'ODP tidak ditemukan' });
    res.json(usage);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/customers/:id/detail', requireTechSession, async (req, res) => {
  try {
    const year = Number(req.query.year || new Date().getFullYear()) || new Date().getFullYear();
    const forceNetworkRefresh = String(req.query.refreshNetwork || '') === '1';
    const detail = await customerDetailSvc.buildCustomerDetail(req.params.id, {
      year,
      forceNetworkRefresh,
      includeDevice: false
    });
    detail.technicianHistory = (detail.technicianHistory || []).map((item) => ({
      ...item,
      canOpen: Number(item.technicianId || 0) === Number(req.session.techId || 0)
    }));
    res.json(detail);
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

function techDeviceActor(req) {
  return {
    type: 'technician',
    id: req.session?.techId || null,
    name: req.session?.techName || 'Teknisi',
    ip: req.ip,
    userAgent: req.headers['user-agent'] || ''
  };
}

router.get('/api/customers/:id/acs-device', requireTechSession, async (req, res) => {
  try {
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) return res.status(404).json({ ok: false, message: 'Pelanggan tidak ditemukan.', state: null, fieldErrors: {} });

    const configuredTag = String(customer.genieacs_tag || '').trim();
    const fallbackTag = String(customer.pppoe_username || '').trim();
    const activeToken = configuredTag || fallbackTag;
    const source = configuredTag ? 'customer_tag' : (fallbackTag ? 'pppoe_fallback' : 'none');
    const health = await customerDevice.checkHealth({ timeoutMs: 3500 });
    let device = null;
    let fallbackDevice = null;
    let syncResult = null;
    let mappingStatus = 'not_configured';
    let mappingLabel = 'Belum Dikonfigurasi';
    let message = 'Isi Tag/Token ONU untuk menghubungkan pelanggan dengan perangkat GenieACS.';

    if (!activeToken) {
      mappingStatus = 'not_configured';
      mappingLabel = 'Belum Dikonfigurasi';
    } else if (health.status !== 'online') {
      mappingStatus = 'acs_unreachable';
      mappingLabel = 'ACS Tidak Terhubung';
      message = health.message || 'GenieACS tidak dapat dihubungi.';
    } else {
      if (String(req.query.refresh || '') === '1') {
        syncResult = await customerDevice.requestDeviceRefresh(activeToken, { timeoutMs: 8000 });
      }
      device = await customerDevice.getCustomerDeviceData(activeToken, { timeoutMs: 4500 });
      if (device) {
        mappingStatus = 'connected';
        mappingLabel = 'Terhubung';
        message = configuredTag ? 'Tag pelanggan terhubung ke perangkat GenieACS.' : 'Perangkat ditemukan melalui fallback username PPPoE.';
      } else if (configuredTag && fallbackTag && configuredTag !== fallbackTag) {
        fallbackDevice = await customerDevice.getCustomerDeviceData(fallbackTag, { timeoutMs: 4500 });
        if (fallbackDevice) {
          mappingStatus = 'tag_mismatch';
          mappingLabel = 'Tag Tidak Cocok';
          message = 'Tag tersimpan tidak menemukan perangkat, tetapi perangkat ditemukan melalui username PPPoE.';
        } else {
          mappingStatus = 'not_found';
          mappingLabel = 'Perangkat Belum Ditemukan';
          message = 'Tidak ada perangkat GenieACS yang cocok dengan tag atau username PPPoE pelanggan.';
        }
      } else {
        mappingStatus = 'not_found';
        mappingLabel = 'Perangkat Belum Ditemukan';
        message = 'Perangkat GenieACS belum ditemukan untuk identitas pelanggan ini.';
      }
    }

    const resolvedDevice = device || fallbackDevice;
    return res.json({
      ok: true,
      message,
      state: {
        permissions: { canManage: true },
        mapping: { configuredTag, fallbackTag, activeToken, source, status: mappingStatus, label: mappingLabel },
        health: { status: health.status, message: health.message || '' },
        sync: syncResult ? { requested: true, ok: Boolean(syncResult.ok), message: syncResult.message || '' } : { requested: false, ok: null, message: '' },
        device: resolvedDevice ? {
          token: fallbackDevice ? fallbackTag : activeToken,
          ssid: resolvedDevice.ssid || '-',
          status: resolvedDevice.status || '-',
          uptime: resolvedDevice.uptime || '-',
          model: resolvedDevice.model || resolvedDevice.productClass || '-',
          serialNumber: resolvedDevice.serialNumber || '-',
          rxPower: resolvedDevice.rxPower || '-',
          lastInform: resolvedDevice.lastInform || '-',
          totalUsers: Number(resolvedDevice.totalAssociations || 0) || 0
        } : null
      },
      fieldErrors: {}
    });
  } catch (error) {
    return res.status(500).json({ ok: false, message: 'Data ACS gagal dimuat. Silakan coba lagi.', state: null, fieldErrors: {} });
  }
});

router.post('/api/customers/:id/acs-config', requireTechSession, express.json(), (req, res) => {
  try {
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) return res.status(404).json({ ok: false, message: 'Pelanggan tidak ditemukan.', state: null, fieldErrors: {} });
    const tag = String(req.body?.genieacs_tag || '').trim();
    const fieldErrors = {};
    if (tag.length > 128) fieldErrors.genieacs_tag = 'Tag/Token maksimal 128 karakter.';
    if (/[\u0000-\u001f\u007f]/.test(tag)) fieldErrors.genieacs_tag = 'Tag/Token tidak boleh mengandung karakter kontrol.';
    if (tag) {
      const duplicate = db.prepare(`SELECT id, name FROM customers WHERE id != ? AND LOWER(TRIM(COALESCE(genieacs_tag, ''))) = LOWER(?) LIMIT 1`).get(Number(customer.id), tag);
      if (duplicate) fieldErrors.genieacs_tag = `Tag/Token sudah digunakan oleh ${duplicate.name || `pelanggan #${duplicate.id}`}.`;
    }
    if (Object.keys(fieldErrors).length) return res.status(422).json({ ok: false, message: 'Periksa kembali Tag/Token ONU.', state: null, fieldErrors });

    const oldTag = String(customer.genieacs_tag || '').trim();
    customerSvc.updateCustomerGenieAcsTag(customer.id, tag);
    const actor = techDeviceActor(req);
    auditTrail.logAuditTrail({
      action: 'UPDATE_ACS_MAPPING', entity_type: 'customer', entity_id: String(customer.id),
      actor_type: actor.type, actor_id: actor.id ? String(actor.id) : null, actor_name: actor.name,
      details: { oldTag, newTag: tag }, ip_address: actor.ip, user_agent: actor.userAgent
    });
    return res.json({ ok: true, message: tag ? 'Mapping Tag/Token ONU berhasil disimpan.' : 'Mapping ACS pelanggan berhasil dikosongkan.', state: { configuredTag: tag }, fieldErrors: {} });
  } catch (error) {
    return res.status(500).json({ ok: false, message: 'Mapping ACS gagal disimpan.', state: null, fieldErrors: {} });
  }
});

async function activateCustomerWhenPrepaidCovered(customerId) {
  const freshCustomer = customerSvc.getCustomerById(customerId);
  const stillUnpaid = billingSvc.getUnpaidInvoicesByCustomerId(customerId);
  const prepaidCoverage = billingSvc.getPaymentCoverage(customerId);
  if (freshCustomer && ['suspended', 'inactive'].includes(String(freshCustomer.status || '').toLowerCase()) && prepaidCoverage.covered) {
    await customerSvc.activateCustomer(customerId);
  }
  return stillUnpaid;
}

async function notifyTechPaidInvoice(invoiceId, paidBy) {
  return paymentWhatsappNotificationSvc.sendPaidInvoiceNotification(invoiceId, {
    paidBy,
    paidAt: new Date()
  });
}

function technicianPaymentIdentity(req) {
  const technician = techSvc.getTechById(req.session?.techId) || {};
  const name = String(technician.name || req.session?.techName || '').trim() || 'Teknisi';
  const username = String(technician.username || req.session?.techUsername || '').trim();
  if (req.session) {
    req.session.techName = name;
    req.session.techUsername = username;
  }
  return {
    name,
    username,
    paidBy: `Teknisi ${name}${username ? ` (@${username})` : ''}`,
    actor: {
      type: 'technician',
      id: Number(req.session?.techId || 0) || null,
      name,
      ip: req.ip,
      userAgent: req.headers['user-agent'] || ''
    }
  };
}

router.post('/api/customers/:id/pay-unpaid-first', requireTechSession, express.json(), async (req, res) => {
  try {
    const customerId = Number(req.params.id || 0);
    if (!Number.isFinite(customerId) || customerId <= 0) throw new Error('ID pelanggan tidak valid');

    const customer = customerSvc.getCustomerById(customerId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');

    const paymentIdentity = technicianPaymentIdentity(req);
    const techName = paymentIdentity.name;
    const paidBy = paymentIdentity.paidBy;
    const rawNotes = String(req.body?.notes || '').trim();
    const notes = rawNotes || `Lunas oleh teknisi ${techName}`;
    const customerStatus = String(customer.status || '').trim().toLowerCase();
    const isPrepaidRecovery = ['suspended', 'inactive', 'isolir', 'isolated', 'nonaktif', 'nonactive'].includes(customerStatus);
    let invoice = null;

    if (isPrepaidRecovery) {
      const recoveryInvoice = billingSvc.ensurePortalReactivationInvoice(customerId, new Date(), {
        voidPrevious: false,
        actorName: paidBy
      });
      if (recoveryInvoice.skipped || !recoveryInvoice.invoiceId) {
        throw new Error('Tagihan bulan berjalan belum dapat disiapkan untuk pelanggan ini');
      }
      invoice = billingSvc.getInvoiceById(recoveryInvoice.invoiceId);
    } else {
      const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customerId);
      invoice = Array.isArray(unpaidInvoices) ? unpaidInvoices[0] : null;
    }

    if (!invoice) throw new Error('Tidak ada tagihan belum lunas untuk pelanggan ini');
    const wasPaid = String(invoice.status || '').trim().toLowerCase() === 'paid';

    billingSvc.markAsPaid(invoice.id, paidBy, notes, paymentIdentity.actor);

    if (wasPaid && isPrepaidRecovery) {
      billingSvc.reconcilePrepaidCoverage(customerId, new Date(), paidBy);
    }

    const paidInvoice = billingSvc.getInvoiceById(invoice.id);
    if (String(paidInvoice?.status || '').trim().toLowerCase() !== 'paid') {
      throw new Error('Tagihan belum tersimpan sebagai lunas. Silakan coba lagi.');
    }

    const stillUnpaid = await activateCustomerWhenPrepaidCovered(customerId);
    const whatsappSent = !wasPaid && await notifyTechPaidInvoice(paidInvoice.id || invoice.id, paidBy);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      whatsappSent,
      invoice: {
        id: Number(paidInvoice.id || invoice.id),
        status: String(paidInvoice.status || 'paid').trim().toLowerCase(),
        paidAt: paidInvoice.paid_at || null,
        paidBy: paidInvoice.paid_by_name || paidBy,
        periodMonth: Number(paidInvoice.period_month || invoice.period_month || 0) || 0,
        periodYear: Number(paidInvoice.period_year || invoice.period_year || 0) || 0,
        amount: Number(paidInvoice.amount || invoice.amount || 0) || 0,
        alreadyPaid: wasPaid,
        prepaidRecovery: isPrepaidRecovery
      },
      customer: {
        id: customerId,
        unpaidCount: stillUnpaid.length
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

router.post('/api/customers/:id/invoices/:invoiceId/pay', requireTechSession, express.json(), async (req, res) => {
  try {
    const customerId = Number(req.params.id || 0);
    const invoiceId = Number(req.params.invoiceId || 0);
    if (!Number.isFinite(customerId) || customerId <= 0) throw new Error('ID pelanggan tidak valid');
    if (!Number.isFinite(invoiceId) || invoiceId <= 0) throw new Error('ID tagihan tidak valid');

    const customer = customerSvc.getCustomerById(customerId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');
    const invoice = billingSvc.getInvoiceById(invoiceId);
    if (!invoice || Number(invoice.customer_id || 0) !== customerId) throw new Error('Tagihan tidak ditemukan untuk pelanggan ini');

    const paymentIdentity = technicianPaymentIdentity(req);
    const techName = paymentIdentity.name;
    const paidBy = paymentIdentity.paidBy;
    const rawNotes = String(req.body?.notes || '').trim();
    const notes = rawNotes || `Lunas oleh teknisi ${techName}`;
    const wasPaid = String(invoice.status || '').trim().toLowerCase() === 'paid';
    billingSvc.markAsPaid(invoiceId, paidBy, notes, paymentIdentity.actor);

    const paidInvoice = billingSvc.getInvoiceById(invoiceId);
    if (String(paidInvoice?.status || '').trim().toLowerCase() !== 'paid') {
      throw new Error('Tagihan belum tersimpan sebagai lunas. Silakan coba lagi.');
    }

    const stillUnpaid = await activateCustomerWhenPrepaidCovered(customerId);
    const whatsappSent = !wasPaid ? await notifyTechPaidInvoice(invoiceId, paidBy) : false;

    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      whatsappSent,
      invoice: {
        id: Number(paidInvoice.id || invoiceId),
        status: String(paidInvoice.status || 'paid').trim().toLowerCase(),
        paidAt: paidInvoice.paid_at || null,
        paidBy: paidInvoice.paid_by_name || paidBy,
        alreadyPaid: wasPaid
      },
      customer: {
        id: customerId,
        unpaidCount: stillUnpaid.length
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
});

router.get('/api/devices', requireTechSession, async (req, res) => {
  try {
    const { search, status } = req.query;
    const limit = Math.max(20, Math.min(parseInt(req.query.limit, 10) || 500, 500));
    const forceRefresh = String(req.query.refresh || '') === '1';
    const customers = db.prepare('SELECT id, name, phone, pppoe_username, genieacs_tag FROM customers').all();
    const byPppoe = new Map();
    const byTag = new Map();
    for (const c of customers) {
      const pu = String(c.pppoe_username || '').trim().toLowerCase();
      const tg = String(c.genieacs_tag || '').trim();
      if (pu) byPppoe.set(pu, c);
      if (tg) byTag.set(tg, c);
    }

    const result = await customerDevice.listAllDevices(limit, {
      profile: 'summary',
      timeoutMs: 15000,
      cacheTtlMs: 20000,
      staleTtlMs: 5 * 60 * 1000,
      forceRefresh
    });
    if (!result.ok) return res.status(502).json({ error: result.message });
    
    let devices = result.devices.map(d => {
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id);
      const pu = String(mapped.pppoeUsername || '').trim();
      const puKey = pu && pu !== 'N/A' ? pu.toLowerCase() : '';
      let customer = puKey ? byPppoe.get(puKey) : null;
      if (!customer && Array.isArray(d._tags)) {
        for (const t of d._tags) {
          const hit = byTag.get(String(t || '').trim());
          if (hit) { customer = hit; break; }
        }
      }
      return {
        id: d._id, 
        tags: d._tags || [],
        serialNumber: mapped.serialNumber,
        lastInform: d._lastInform,
        status: mapped.status.toLowerCase(),
        pppoeIP: mapped.pppoeIP,
        pppoeUsername: mapped.pppoeUsername,
        rxPower: mapped.rxPower,
        uptime: mapped.uptime,
        model: mapped.model,
        softwareVersion: mapped.softwareVersion,
        userConnected: mapped.totalAssociations,
        ssid: mapped.ssid,
        customerId: customer ? customer.id : null,
        customerName: customer ? customer.name : '',
        customerPhone: customer ? customer.phone : ''
      };
    });

    if (search) {
      const s = search.toLowerCase();
      devices = devices.filter(d => 
        d.id.toLowerCase().includes(s) ||
        d.tags.some(t => t.toLowerCase().includes(s)) || 
        d.serialNumber.toLowerCase().includes(s) || 
        (d.pppoeUsername && d.pppoeUsername !== 'N/A' && d.pppoeUsername.toLowerCase().includes(s)) ||
        (d.customerName && d.customerName.toLowerCase().includes(s)) ||
        (d.customerPhone && d.customerPhone.toLowerCase().includes(s))
      );
    }

    if (status && status !== 'all') devices = devices.filter(d => d.status === status);
    
    res.set('Cache-Control', 'private, no-store');
    res.json({
      devices,
      total: devices.length,
      cached: Boolean(result.cached),
      stale: Boolean(result.stale),
      fetchedAt: result.fetchedAt || null,
      warning: result.warning || ''
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/device/:tag', requireTechSession, async (req, res) => {
  try {
    const data = await customerDevice.getCustomerDeviceData(req.params.tag);
    if (!data || data.status === 'Tidak ditemukan') return res.status(404).json({ error: 'Device not found' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Failed to get device details' });
  }
});

router.post('/api/device/:tag/ssid', requireTechSession, express.json(), async (req, res) => {
  const ssid = String(req.body?.ssid || '').trim();
  const fieldErrors = {};
  if (!ssid) fieldErrors.ssid = 'Nama WiFi wajib diisi.';
  else if (Buffer.byteLength(ssid, 'utf8') > 32) fieldErrors.ssid = 'Nama WiFi maksimal 32 byte.';
  else if (/[\u0000-\u001f\u007f]/.test(ssid)) fieldErrors.ssid = 'Nama WiFi tidak boleh mengandung karakter kontrol.';
  if (Object.keys(fieldErrors).length) return res.status(422).json({ ok: false, success: false, message: 'Periksa kembali nama WiFi.', state: null, fieldErrors });
  const ok = await customerDevice.updateSSID(req.params.tag, ssid, techDeviceActor(req));
  return res.status(ok ? 200 : 502).json({ ok, success: ok, message: ok ? 'Perintah perubahan nama WiFi berhasil dikirim.' : 'GenieACS gagal mengirim perubahan nama WiFi.', state: { ssid }, fieldErrors: {} });
});

router.post('/api/device/:tag/password', requireTechSession, express.json(), async (req, res) => {
  const password = String(req.body?.password || '');
  const passwordConfirm = String(req.body?.passwordConfirm || '');
  const fieldErrors = {};
  if (password.length < 8 || password.length > 63) fieldErrors.password = 'Password WiFi wajib terdiri dari 8-63 karakter.';
  if (passwordConfirm && passwordConfirm !== password) fieldErrors.passwordConfirm = 'Konfirmasi password tidak sama.';
  if (Object.keys(fieldErrors).length) return res.status(422).json({ ok: false, success: false, message: 'Periksa kembali password WiFi.', state: null, fieldErrors });
  const ok = await customerDevice.updatePassword(req.params.tag, password, techDeviceActor(req));
  return res.status(ok ? 200 : 502).json({ ok, success: ok, message: ok ? 'Perintah perubahan password WiFi berhasil dikirim.' : 'GenieACS gagal mengirim perubahan password WiFi.', state: { passwordUpdated: ok }, fieldErrors: {} });
});

router.post('/api/device/:tag/reboot', requireTechSession, async (req, res) => {
  const result = await customerDevice.requestReboot(req.params.tag, techDeviceActor(req));
  return res.status(result?.ok ? 200 : 502).json({ ok: Boolean(result?.ok), success: Boolean(result?.ok), message: result?.message || (result?.ok ? 'Perintah reboot berhasil dikirim.' : 'Gagal mengirim perintah reboot.'), state: null, fieldErrors: {} });
});


// --- TECHNICIAN PROFILE ---
router.get('/profile', requireTechSession, (req, res) => {
  return renderTechPage(req, res, 'tech/profile', {
    title: 'Profil Saya',
    activePage: 'profile',
    msg: flashMsg(req)
  });
});

router.post('/profile', requireTechSession, uploadTechAvatar, async (req, res) => {
  try {
    const techId = Number(req.session.techId || 0);
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '');
    const passwordConfirm = String(req.body?.password_confirm || '');
    const currentTech = techSvc.getTechById(techId);

    if (!currentTech) throw new Error('Akun teknisi tidak ditemukan.');
    if (name.length < 2 || name.length > 100) throw new Error('Nama lengkap harus terdiri dari 2-100 karakter.');
    if (phone.length > 30) throw new Error('Nomor HP maksimal 30 karakter.');
    if (password.length > 128) throw new Error('Password teknisi maksimal 128 karakter.');
    if (password && password !== passwordConfirm) throw new Error('Konfirmasi password baru tidak sama.');
    if (password) validateNewPassword(password, 'Password teknisi', 4);

    let avatarUrl;
    if (req.file) {
      if (!/^image\/(jpeg|png|webp)$/i.test(String(req.file.mimetype || ''))) {
        throw new Error('Format avatar harus JPG, PNG, atau WebP.');
      }
      const saved = await persistCompressedImageUpload(req.file, `tech-${techId}`, {
        maxBytes: TECH_AVATAR_MAX_BYTES,
        maxDimension: 720,
        uploadDir: TECH_AVATAR_UPLOAD_DIR,
        publicUrlPrefix: TECH_AVATAR_PUBLIC_PREFIX
      });
      avatarUrl = saved.publicUrl;
    }

    const updatedTech = techSvc.updateTechnicianProfile(techId, { name, phone, password, avatar_url: avatarUrl });
    req.session.techName = updatedTech.name;
    req.session.techUsername = updatedTech.username;
    req.session._msg = { type: 'success', text: 'Profil berhasil diperbarui.' };
  } catch (err) {
    req.session._msg = { type: 'error', text: err.message || 'Gagal memperbarui profil.' };
  }
  return res.redirect('/tech/profile');
});

module.exports = router;
