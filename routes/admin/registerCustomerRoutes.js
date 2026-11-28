const {
  DEFAULT_MAX_BYTES,
  persistCompressedImageUpload
} = require('../../services/imageUploadService');
const isolationWhatsappNotificationSvc = require('../../services/isolationWhatsappNotificationService');
const customerCommercialSvc = require('../../services/customerCommercialService');
const networkSyncQueueSvc = require('../../services/networkSyncQueueService');
const salesPortalSvc = require('../../services/salesPortalService');
const { listConnectedDevices } = require('../../services/connectedDeviceService');
const { customerImageUpload, registrationResponse } = require('../../middleware/customerImageUpload');

function shouldVerifyPppoeSecret(previousCustomer = {}, submittedCustomer = {}) {
  if (String(submittedCustomer.connection_type || '') !== 'pppoe') return false;
  const previousType = String(previousCustomer.connection_type || 'pppoe');
  const previousUsername = String(previousCustomer.pppoe_username || '').trim();
  const submittedUsername = String(submittedCustomer.pppoe_username || '').trim();
  const previousRouterId = Number(previousCustomer.router_id || 0) || 0;
  const submittedRouterId = Number(submittedCustomer.router_id || 0) || 0;
  return previousType !== 'pppoe'
    || previousUsername !== submittedUsername
    || previousRouterId !== submittedRouterId;
}

module.exports = function registerCustomerRoutes(router, deps = {}) {
  const {
    express,
    upload,
    requireAdminSession,
    restrictToAdmin,
    company,
    flashMsg,
    getSettings,
    customerSvc,
    customerDetailSvc,
    mikrotikService,
    oltSvc,
    odpSvc,
    billingSvc,
    db,
    logger,
    XLSX,
    isTruthyFormValue,
    getExistingPppoeSecretByUsername,
    resolveCustomerPppoeProfile,
    resolveAvailablePppoeProfile,
    buildWelcomeWhatsappMessage,
    buildIsolationWhatsappMessage,
    resolveRequestBaseUrl,
    trySendWhatsappPayment,
    redirectBack,
    resolvePaidByName,
    resolvePaymentActor,
    sendPaidWhatsappNotification,
    usageSvc,
    isPushConfigured,
    sendPushToCustomer,
    networkIntegrationSvc,
    customerDevice,
    auditSvc,
    verifyCustomerDeletePassword,
    financialAccountSvc
  } = deps;

  function manualPaymentData(body = {}, actor = null, paidBy = 'Admin') {
    if (!financialAccountSvc) throw new Error('Layanan tujuan pembayaran belum tersedia.');
    return {
      ...financialAccountSvc.resolvePaymentDestination({
        payment_channel: body.payment_channel,
        payment_provider: body.payment_provider,
        paid_by_name: paidBy,
        actor
      }),
      actor
    };
  }

  const CUSTOMER_IMAGE_FIELDS = [
    { name: 'house_photo_file', maxCount: 1 },
    { name: 'ktp_photo_file', maxCount: 1 }
  ];

  function getUploadedFile(req, fieldName) {
    const files = req?.files;
    if (!files || !fieldName) return null;
    const bucket = files[fieldName];
    if (Array.isArray(bucket) && bucket[0] && bucket[0].buffer && Number(bucket[0].size || 0) > 0) return bucket[0];
    return null;
  }

  function isNewInstallForPeriod(customer, month, year) {
    const targetMonth = Number(month || 0) || 0;
    const targetYear = Number(year || 0) || 0;
    if (!targetMonth || !targetYear) return false;
    const rawValue = String(customer?.install_date || customer?.created_at || customer?.createdAt || '').trim();
    if (!rawValue) return false;
    const date = new Date(rawValue);
    if (Number.isNaN(date.getTime())) return false;
    return (date.getMonth() + 1) === targetMonth && date.getFullYear() === targetYear;
  }

  function isEnabledSwitch(value) {
    return value === true || value === 'true' || value === 1 || value === '1' || value === 'on';
  }

  function getCurrentJakartaPeriod() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit'
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return { month: Number(values.month), year: Number(values.year) };
  }

  function initializeCustomerBilling(customer) {
    if (!customer || String(customer.customer_type || 'existing') !== 'existing') return null;
    if(customer.billing_type==='package')return require('../../services/prepaidPackageService').createOrder(customer.id);
  if (String(customer.billing_type || 'prepaid') !== 'prepaid' || !customer.package_id) return null;
    const period = getCurrentJakartaPeriod();
    return billingSvc.generateInvoiceForCustomer(customer.id, period.month, period.year);
  }

  function resolveAdminPathFromRequest(req, fallback = '/admin/customers') {
    const candidates = [
      req?.body?._admin_return_to,
      req?.body?.return_to,
      req?.query?._admin_return_to,
      req?.query?.return_to,
      req?.get ? req.get('referer') : '',
      fallback
    ];
    for (const candidate of candidates) {
      const raw = String(candidate || '').trim();
      if (!raw) continue;
      try {
        const parsed = new URL(raw, 'http://admin.local');
        if (!parsed.pathname.startsWith('/admin')) continue;
        return `${parsed.pathname}${parsed.search || ''}`;
      } catch (_error) {
        if (raw.startsWith('/admin')) return raw;
      }
    }
    return fallback;
  }

  function buildPostIsolationRedirect(req, fallback = '/admin/customers?status=suspended') {
    const current = resolveAdminPathFromRequest(req, fallback);
    try {
      const parsed = new URL(current, 'http://admin.local');
      if (parsed.pathname === '/admin/billing') {
        parsed.searchParams.set('status', 'isolated');
        parsed.searchParams.set('page', '1');
        return `${parsed.pathname}${parsed.search}`;
      }
      if (parsed.pathname === '/admin/customers') {
        parsed.searchParams.set('status', 'suspended');
        parsed.searchParams.set('page', '1');
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch (_error) {}
    return fallback;
  }

  function forceAdminRedirect(res, target) {
    res.statusCode = 302;
    res.setHeader('Location', target || '/admin');
    return res.end();
  }

  async function applySubmittedSpeedBoost(reqBody = {}, customer) {
    if (String(customer?.speed_boost_note || '').startsWith('paid-boost:')) return false;
    const profile = String(reqBody.speed_boost_profile || '').trim();
    if (!profile || !customer?.pppoe_username) return false;
    if (String(customer.connection_type || 'pppoe') !== 'pppoe') return false;
    const untilRaw = String(reqBody.speed_boost_until || customer.speed_boost_until || '').trim();
    const untilDate = untilRaw ? new Date(untilRaw) : null;
    if (untilDate && !Number.isNaN(untilDate.getTime()) && untilDate.getTime() <= Date.now()) return false;
    await mikrotikService.setPppoeProfile(customer.pppoe_username, profile, customer.router_id, { forceKick: true });
    return true;
  }

  function queueManualIsolationNotifications({ req, customer, unpaidInvoices = [] }) {
    if (!customer?.id) return;
    const requestBaseUrl = resolveRequestBaseUrl(req);
    const unpaidTotal = unpaidInvoices.reduce((sum, inv) => sum + (Number(inv.amount || 0) || 0), 0);
    const periodLine = unpaidInvoices.length
      ? unpaidInvoices.map((inv) => `${inv.period_month}/${inv.period_year}`).join(', ')
      : 'tagihan aktif';
    const body = unpaidTotal > 0
      ? `Layanan internet Anda sementara diisolir. Tagihan belum lunas: Rp ${unpaidTotal.toLocaleString('id-ID')} (${periodLine}). Buka aplikasi pelanggan untuk bayar dan aktif kembali.`
      : 'Layanan internet Anda sementara diisolir. Buka aplikasi pelanggan untuk melihat status tagihan atau hubungi admin.';

    customerSvc.addPortalNotification(customer.id, {
      kind: 'suspension',
      tab: 'billing',
      title: 'Layanan internet diisolir',
      body,
      payload: {
        source: 'admin-manual-isolate',
        unpaidInvoiceIds: unpaidInvoices.map((inv) => Number(inv.id || 0)).filter(Boolean)
      }
    }, { dedupeWindowMs: 15 * 60 * 1000 });

    setImmediate(async () => {
      const settings = getSettings ? getSettings() : null;
      try {
        if (typeof isPushConfigured === 'function' && typeof sendPushToCustomer === 'function' && isPushConfigured(settings)) {
          await sendPushToCustomer(customer, {
            settings,
            title: 'Layanan Internet Diisolir',
            message: body,
            targetUrl: `${requestBaseUrl}/customer/dashboard#billing`,
            data: {
              kind: 'suspension',
              source: 'admin-manual-isolate',
              customerId: Number(customer.id || 0) || null
            },
            timeoutMs: 7000
          });
        }
      } catch (error) {
        logger.warn(`[ManualIsolation] Gagal kirim push pelanggan ${customer.id}: ${error.message || String(error)}`);
      }

      try {
        if (customer.phone) {
          const waSent = await isolationWhatsappNotificationSvc.sendIsolationNotification(customer, unpaidInvoices, {
            baseUrl: requestBaseUrl,
            reason: 'Layanan dinonaktifkan sementara karena masih ada tagihan yang belum lunas.'
          });
          if (!waSent) logger.warn(`[ManualIsolation] WhatsApp isolir pelanggan ${customer.id} tidak terkirim.`);
        }
      } catch (error) {
        logger.warn(`[ManualIsolation] Gagal kirim WhatsApp pelanggan ${customer.id}: ${error.message || String(error)}`);
      }
    });
  }

  router.get('/customers', requireAdminSession, (req, res) => {
    let publicRequest = null;
    if (req.query.registration_request && req.session?.isAdmin) {
      try { publicRequest = require('../../services/publicCustomerRequestService').pending(req.query.registration_request); }
      catch (error) { req.session._msg={type:'error',text:error.message};return res.redirect('/admin/customer-requests'); }
    }
    const statusQueryProvided = Object.prototype.hasOwnProperty.call(req.query || {}, 'status');
    const {
      search = '',
      status: rawFilterStatus = '',
      segment: rawFilterSegment = '',
      billingDayStart = '',
      billingDayEnd = '',
      month: rawMonth = '',
      year: rawYear = '',
      page: rawPage = '1',
      sortBy: rawSortBy = 'name',
      sortDir: rawSortDir = 'asc',
      package_id: rawPackageId = '',
      connection_type: rawConnectionType = '',
      area_id: rawAreaId = '',
      customer_type: rawCustomerType = '',
      billing_type: rawBillingType = '',
      sales_id: rawSalesId = ''
    } = req.query;
    const now = new Date();
    const selectedMonth = Math.min(12, Math.max(1, parseInt(rawMonth, 10) || (now.getMonth() + 1)));
    const selectedYear = parseInt(rawYear, 10) || now.getFullYear();
    const pageSize = 25;
    const normalizedBillingDayStart = Math.max(0, parseInt(billingDayStart, 10) || 0);
    const normalizedBillingDayEnd = Math.max(0, parseInt(billingDayEnd, 10) || 0);
    const filterPackageId = Math.max(0, parseInt(rawPackageId, 10) || 0);
    const allowedSortBy = new Set(['name', 'address', 'package', 'status', 'billing', 'last_payment']);
    const sortBy = allowedSortBy.has(String(rawSortBy || '').trim()) ? String(rawSortBy).trim() : 'name';
    const sortDir = String(rawSortDir || '').trim().toLowerCase() === 'desc' ? 'desc' : 'asc';
    const monthKey = String(selectedMonth).padStart(2, '0');
    const yearKey = String(selectedYear);
    const normalizedFilterStatus = statusQueryProvided
      ? (String(rawFilterStatus || '').trim().toLowerCase() === 'all' ? '' : String(rawFilterStatus || '').trim().toLowerCase())
      : 'active';
    const normalizedFilterSegment = String(rawFilterSegment || '').trim().toLowerCase() === 'new' ? 'new' : '';
    const allowedConnectionTypes = new Set(['billing_only', 'pppoe', 'pppoe_radius', 'static', 'dhcp', 'hotspot_binding']);
    const normalizedConnectionType = allowedConnectionTypes.has(String(rawConnectionType || '').trim())
      ? String(rawConnectionType || '').trim()
      : '';
    const stats = customerSvc.getCustomerStats();
    const packages = customerSvc.getAllPackages();
    const routers = mikrotikService.getAllRouters();
    const olts = oltSvc.getAllOlts();
    const odps = odpSvc.getAllOdps();
    const areas = customerCommercialSvc.listAreas();
    const salesPeople = customerCommercialSvc.listSales();
    const filterAreaId = Math.max(0, Number(rawAreaId) || 0);
    const filterSalesId = Math.max(0, Number(rawSalesId) || 0);
    const filterCustomerType = customerCommercialSvc.CUSTOMER_TYPES.has(String(rawCustomerType)) ? String(rawCustomerType) : '';
    const filterBillingType = customerCommercialSvc.BILLING_TYPES.has(String(rawBillingType)) ? String(rawBillingType) : '';
    const customerPage = customerSvc.getCustomersPage({
      search,
      status: normalizedFilterStatus,
      segment: normalizedFilterSegment,
      billingDayStart: normalizedBillingDayStart,
      billingDayEnd: normalizedBillingDayEnd,
      month: selectedMonth,
      year: selectedYear,
      page: rawPage,
      pageSize,
      sortBy,
      sortDir,
      packageId: filterPackageId,
      connectionType: normalizedConnectionType,
      areaId: filterAreaId,
      salesId: filterSalesId,
      customerType: filterCustomerType,
      billingType: filterBillingType
    });

    const activeRevenue = db.prepare(`
      SELECT COALESCE(SUM(COALESCE(p.price, 0)), 0) AS total
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
      WHERE c.status = 'active'
    `).get();
    const newCustomers = db.prepare(`
      SELECT COUNT(*) AS c
      FROM customers
      WHERE strftime('%m', COALESCE(NULLIF(install_date, ''), created_at)) = ?
        AND strftime('%Y', COALESCE(NULLIF(install_date, ''), created_at)) = ?
    `).get(monthKey, yearKey);
    const unpaidInvoices = db.prepare(`
      SELECT COUNT(DISTINCT i.customer_id) AS count, COALESCE(SUM(i.amount), 0) AS total
      FROM invoices i
      JOIN customers c ON c.id = i.customer_id
      WHERE i.period_month = ? AND i.period_year = ? AND i.status = 'unpaid' AND i.billing_type_snapshot<>'package'
        AND COALESCE(c.status, 'active') <> 'suspended'
    `).get(selectedMonth, selectedYear);
    const paidInvoices = db.prepare(`
      SELECT COUNT(DISTINCT customer_id) AS count, COALESCE(SUM(amount), 0) AS total
      FROM invoices
      WHERE period_month = ? AND period_year = ? AND status = 'paid'
    `).get(selectedMonth, selectedYear);
    const cashPayments = db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
      FROM invoices
      WHERE status = 'paid'
        AND strftime('%m', paid_at, '+7 hours') = ?
        AND strftime('%Y', paid_at, '+7 hours') = ?
        AND (payment_gateway IS NULL OR TRIM(payment_gateway) = '')
    `).get(monthKey, yearKey);
    const onlinePayments = db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total
      FROM invoices
      WHERE status = 'paid'
        AND strftime('%m', paid_at, '+7 hours') = ?
        AND strftime('%Y', paid_at, '+7 hours') = ?
        AND payment_gateway IS NOT NULL
        AND TRIM(payment_gateway) <> ''
    `).get(monthKey, yearKey);

    const customerOverview = {
      month: selectedMonth,
      year: selectedYear,
      totalCustomers: Number(stats.total || 0),
      activeCustomers: Number(stats.active || 0),
      activeRevenue: Number(activeRevenue?.total || 0),
      newCustomers: Number(newCustomers?.c || 0),
      unpaidCustomers: Number(unpaidInvoices?.count || 0),
      unpaidAmount: Number(unpaidInvoices?.total || 0),
      paidCustomers: Number(paidInvoices?.count || 0),
      paidAmount: Number(paidInvoices?.total || 0),
      cashTransactions: Number(cashPayments?.count || 0),
      cashAmount: Number(cashPayments?.total || 0),
      onlineTransactions: Number(onlinePayments?.count || 0),
      onlineAmount: Number(onlinePayments?.total || 0),
      suspendedCustomers: Number(stats.suspended || 0),
      inactiveCustomers: Number(stats.inactive || 0)
    };

    const serviceCounts = customerSvc.getCustomerServiceCounts();
    const totalCustomersCount = customerPage.total;
    const totalPages = customerPage.totalPages;
    const safePage = customerPage.page;
    const serviceHealth = require('../../services/customerServiceHealth').snapshot();
    const paginatedCustomers = customerPage.rows.map(c => ({...c, service_health:serviceHealth.byId.get(c.id)}));

    res.render('admin/customers', {
      title: 'Data Pelanggan',
      company: company(),
      activePage: 'customers',
      customers: paginatedCustomers,
      stats,
      packages,
      routers,
      olts,
      odps,
      areas,
      salesPeople,
      installerTechnicians: db.prepare('SELECT id, name FROM technicians WHERE is_active=1 ORDER BY name').all(),
      publicRequest,
      salesProspect: req.query.prospect && req.session?.isAdmin
        ? (() => { const prospect = salesPortalSvc.getProspect(req.query.prospect); return prospect?.status === 'reviewed' ? prospect : null; })()
        : null,
      search,
      filterStatus: normalizedFilterStatus,
      filterSegment: normalizedFilterSegment,
      filterConnectionType: normalizedConnectionType,
      serviceCounts,
      statusQueryProvided,
      selectedMonth,
      selectedYear,
      customerOverview,
      billingDayStart: normalizedBillingDayStart || '',
      billingDayEnd: normalizedBillingDayEnd || '',
      filterPackageId,
      filterAreaId,
      filterSalesId,
      filterCustomerType,
      filterBillingType,
      sortBy,
      sortDir,
      currentPage: safePage,
      totalPages,
      totalCustomersCount,
      pageSize,
      msg: flashMsg(req),
      settings: getSettings(),
      financialAccounts: financialAccountSvc ? financialAccountSvc.listAccounts() : [],
      paymentChannels: financialAccountSvc ? financialAccountSvc.getChannels() : [],
      gatewayProviders: financialAccountSvc ? financialAccountSvc.getGatewayProviders() : []
    });
  });

  router.get('/customers/:id/form', requireAdminSession, restrictToAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(404);
    const customer = customerSvc.getCustomerById(id);
    if (!customer) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store');
    return res.render('customer_registration_form', { customer, settings: getSettings(), requestStatus: null, requestId: null });
  });

  router.get('/api/customers/:id/detail', requireAdminSession, async (req, res) => {
    try {
      const year = parseInt(req.query.year || new Date().getFullYear(), 10);
      const forceNetworkRefresh = String(req.query.refreshNetwork || '') === '1';
      const detail = await customerDetailSvc.buildCustomerDetail(req.params.id, {
        year,
        forceNetworkRefresh,
        includeDevice: false
      });
      res.json(detail);
    } catch (e) {
      logger.error(`[AdminCustomers] Gagal memuat detail pelanggan ${req.params.id}: ${e.stack || e.message || e}`);
      res.status(500).json({ error: e.message || String(e) });
    }
  });

  function adminApiActor(req) {
    return {
      type: req.session?.isCashier ? 'cashier' : 'admin',
      id: req.session?.adminId || req.session?.cashierId || null,
      name: req.session?.adminUsername || req.session?.username || req.session?.adminUser || (req.session?.isCashier ? 'Kasir' : 'Admin'),
      ip: req.ip,
      userAgent: req.headers['user-agent'] || ''
    };
  }

  function requireFullAdminJson(req, res, next) {
    if (req.session?.isAdmin) return next();
    return res.status(403).json({
      ok: false,
      message: 'Tindakan ini memerlukan akses Admin.',
      state: null,
      fieldErrors: {}
    });
  }

  router.get('/api/customers/:id/acs-device', requireAdminSession, async (req, res) => {
    try {
      const customer = customerSvc.getCustomerById(req.params.id);
      if (!customer) {
        return res.status(404).json({ ok: false, message: 'Pelanggan tidak ditemukan.', state: null, fieldErrors: {} });
      }

      const configuredTag = String(customer.genieacs_tag || '').trim();
      const fallbackTag = String(customer.pppoe_username || '').trim();
      const activeToken = configuredTag || fallbackTag;
      const source = configuredTag ? 'customer_tag' : (fallbackTag ? 'pppoe_fallback' : 'none');
      const health = await customerDevice.checkHealth({ timeoutMs: 3500 });
      let device = null;
      let fallbackDevice = null;
      let mappingStatus = 'not_configured';
      let mappingLabel = 'Belum Dikonfigurasi';
      let message = 'Isi Tag/Token ONU untuk menghubungkan pelanggan dengan perangkat GenieACS.';
      let syncResult = null;

      if (!activeToken) {
        mappingStatus = 'not_configured';
        mappingLabel = 'Belum Dikonfigurasi';
      } else if (health.status !== 'online') {
        mappingStatus = 'acs_unreachable';
        mappingLabel = 'ACS Tidak Terhubung';
        message = health.message || 'GenieACS tidak dapat dihubungi.';
      } else {
        const refreshRequested = String(req.query.refresh || '') === '1';
        const informRequested = String(req.query.inform || '') === '1';
        if ((refreshRequested || informRequested) && req.session?.isAdmin) {
          syncResult = refreshRequested
            ? await customerDevice.requestDeviceRefresh(activeToken, { timeoutMs: 8000 })
            : await customerDevice.requestDeviceInform(activeToken, { timeoutMs: 10000 });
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
          permissions: { canManage: Boolean(req.session?.isAdmin) },
          mapping: {
            configuredTag,
            fallbackTag,
            activeToken,
            source,
            status: mappingStatus,
            label: mappingLabel
          },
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
            totalUsers: Number(resolvedDevice.totalAssociations || 0) || 0,
            connectedDevices: listConnectedDevices(resolvedDevice.connectedUsers)
          } : null
        },
        fieldErrors: {}
      });
    } catch (error) {
      logger.error(`[AdminCustomers] Gagal memuat ACS pelanggan ${req.params.id}: ${error.stack || error.message || error}`);
      return res.status(500).json({ ok: false, message: 'Data ACS gagal dimuat. Silakan coba lagi.', state: null, fieldErrors: {} });
    }
  });

  router.post('/api/customers/:id/acs-device-access', requireAdminSession, requireFullAdminJson, (req, res) => {
    return res.status(410).json({ ok: false, message: 'Fitur blokir perangkat sudah dihapus. Daftar perangkat hanya untuk informasi.' });
  });

  router.post('/api/customers/:id/acs-config', requireAdminSession, requireFullAdminJson, express.json(), (req, res) => {
    try {
      const customer = customerSvc.getCustomerById(req.params.id);
      if (!customer) return res.status(404).json({ ok: false, message: 'Pelanggan tidak ditemukan.', state: null, fieldErrors: {} });

      const tag = String(req.body?.genieacs_tag || '').trim();
      const fieldErrors = {};
      if (tag.length > 128) fieldErrors.genieacs_tag = 'Tag/Token maksimal 128 karakter.';
      if (/[\u0000-\u001f\u007f]/.test(tag)) fieldErrors.genieacs_tag = 'Tag/Token tidak boleh mengandung karakter kontrol.';
      if (tag) {
        const duplicate = db.prepare(`
          SELECT id, name FROM customers
          WHERE id != ? AND LOWER(TRIM(COALESCE(genieacs_tag, ''))) = LOWER(?)
          LIMIT 1
        `).get(Number(customer.id), tag);
        if (duplicate) fieldErrors.genieacs_tag = `Tag/Token sudah digunakan oleh ${duplicate.name || `pelanggan #${duplicate.id}`}.`;
      }
      if (Object.keys(fieldErrors).length) {
        return res.status(422).json({ ok: false, message: 'Periksa kembali Tag/Token ONU.', state: null, fieldErrors });
      }

      const oldTag = String(customer.genieacs_tag || '').trim();
      customerSvc.updateCustomerGenieAcsTag(customer.id, tag);
      const actor = adminApiActor(req);
      auditSvc.logAuditTrail({
        action: 'UPDATE_ACS_MAPPING',
        entity_type: 'customer',
        entity_id: String(customer.id),
        actor_type: actor.type,
        actor_id: actor.id ? String(actor.id) : null,
        actor_name: actor.name,
        details: { oldTag, newTag: tag },
        ip_address: actor.ip,
        user_agent: actor.userAgent
      });
      return res.json({
        ok: true,
        message: tag ? 'Mapping Tag/Token ONU berhasil disimpan.' : 'Mapping ACS pelanggan berhasil dikosongkan.',
        state: { configuredTag: tag },
        fieldErrors: {}
      });
    } catch (error) {
      logger.error(`[AdminCustomers] Gagal menyimpan mapping ACS ${req.params.id}: ${error.stack || error.message || error}`);
      return res.status(500).json({ ok: false, message: 'Mapping ACS gagal disimpan.', state: null, fieldErrors: {} });
    }
  });

  function normalizeCustomerConnectionPayload(body = {}) {
    const allowed = new Set(['billing_only', 'pppoe', 'pppoe_radius', 'static', 'dhcp', 'hotspot_binding']);
    const rawType = String(body.connection_type || '').trim();
    const normalizedRawType = rawType.toLowerCase().replace(/[\s-]+/g, '_');
    const aliases = {
      billing: 'billing_only',
      billing_only: 'billing_only',
      billing_saja: 'billing_only',
      manual: 'billing_only',
      pppoe: 'pppoe',
      radius: 'pppoe_radius',
      freeradius: 'pppoe_radius',
      pppoe_radius: 'pppoe_radius',
      static: 'static',
      static_ip: 'static',
      dhcp: 'dhcp',
      dhcp_reservation: 'dhcp',
      hotspot: 'hotspot_binding',
      hotspot_binding: 'hotspot_binding'
    };
    const candidate = aliases[normalizedRawType] || normalizedRawType;
    const type = allowed.has(candidate)
      ? candidate
      : 'pppoe';
    body.connection_type = type;

    ['pppoe_username', 'normal_pppoe_profile', 'static_ip', 'mac_address', 'hotspot_username', 'hotspot_profile', 'hotspot_binding_id', 'dhcp_server'].forEach((key) => {
      body[key] = String(body[key] || '').trim();
    });

    if (type !== 'pppoe' && type !== 'pppoe_radius') {
      body.pppoe_username = '';
      body.normal_pppoe_profile = '';
      body.speed_boost_profile = '';
      body.speed_boost_until = '';
      body.speed_boost_days = '';
      body.speed_boost_note = '';
    }
    if (type !== 'static' && type !== 'dhcp' && type !== 'hotspot_binding') {
      body.static_ip = '';
      body.mac_address = '';
    }
    if (type !== 'hotspot_binding') {
      body.hotspot_username = '';
      body.hotspot_profile = '';
      body.hotspot_binding_id = '';
    }
    if (type === 'dhcp') {
      if (!body.router_id) throw new Error('Router wajib dipilih untuk koneksi DHCP.');
      if (!body.static_ip) throw new Error('IP reservasi wajib diisi untuk koneksi DHCP.');
      if (!body.mac_address) throw new Error('MAC address wajib diisi untuk koneksi DHCP.');
    }
    return body;
  }

  function assertHotspotBindingAvailable(body = {}, excludeCustomerId = 0) {
    if (String(body.connection_type || '') !== 'hotspot_binding') return;
    const routerId = body.router_id ? Number(body.router_id) : null;
    const customerId = Number(excludeCustomerId || 0) || 0;
    const hotspotUsername = String(body.hotspot_username || '').trim();
    const macAddress = String(body.mac_address || '').trim();
    const staticIp = String(body.static_ip || '').trim();

    if (!hotspotUsername && !macAddress && !staticIp) {
      throw new Error('Hotspot Binding perlu diisi minimal IP Address, MAC Address, atau User Hotspot/member.');
    }

    if (hotspotUsername) {
      const existing = db.prepare(`
        SELECT id, name FROM customers
        WHERE router_id IS ? AND hotspot_username = ? AND id != ?
        LIMIT 1
      `).get(routerId, hotspotUsername, customerId);
      if (existing) throw new Error(`Hotspot User sudah dipakai pelanggan lain: ${existing.name}`);
    }

    if (macAddress) {
      const existing = db.prepare(`
        SELECT id, name FROM customers
        WHERE router_id IS ? AND lower(mac_address) = lower(?) AND id != ?
        LIMIT 1
      `).get(routerId, macAddress, customerId);
      if (existing) throw new Error(`MAC Address sudah dipakai pelanggan lain: ${existing.name}`);
    }

    if (staticIp) {
      const existing = db.prepare(`
        SELECT id, name FROM customers
        WHERE router_id IS ? AND static_ip = ? AND id != ?
        LIMIT 1
      `).get(routerId, staticIp, customerId);
      if (existing) throw new Error(`IP Address sudah dipakai pelanggan lain: ${existing.name}`);
    }
  }

  router.post('/customers', requireAdminSession, customerImageUpload, async (req, res) => {
    const createdPhotos = [];
    let customerCreated = false;
    let registration = null;
    let registrationPassword = null;
    try {
      req.body = req.body || {};
      const publicRequestId = String(req.body.public_request_id || '').trim();
      if (publicRequestId) {
        if (!req.session?.isAdmin) throw new Error('Hanya admin yang dapat menyetujui pengajuan formulir.');
        if (req.body.prospect_id) throw new Error('Pilih satu sumber pengajuan.');
        const source = require('../../services/publicCustomerRequestService').pending(publicRequestId);
        req.body.registration_key = source.payload.registration_key;
      }
      require('../../services/customerRegistrationService').assignInstaller(req.body, req.body.installer_technician_id);
      require('../../services/customerRegistrationService').validateRegistration(req.body);
      const housePhotoFile = getUploadedFile(req, 'house_photo_file');
      const ktpPhotoFile = getUploadedFile(req, 'ktp_photo_file');
      const housePhotoResult = housePhotoFile
        ? await persistCompressedImageUpload(housePhotoFile, 'admin-house-photo', { maxBytes: DEFAULT_MAX_BYTES })
        : null;
      if (housePhotoResult) createdPhotos.push(housePhotoResult.filePath);
      const ktpPhotoResult = ktpPhotoFile
        ? await persistCompressedImageUpload(ktpPhotoFile, 'admin-ktp-photo', { maxBytes: DEFAULT_MAX_BYTES })
        : null;
      if (ktpPhotoResult) createdPhotos.push(ktpPhotoResult.filePath);
      const housePhotoUrl = housePhotoResult?.publicUrl || '';
      const ktpPhotoUrl = ktpPhotoResult?.publicUrl || '';
      req.body.nik = String(req.body.nik || '').trim();
      req.body.npwp = String(req.body.npwp || '').trim();
      req.body.house_photo_url = housePhotoUrl;
      req.body.ktp_photo_url = ktpPhotoUrl;
      normalizeCustomerConnectionPayload(req.body);
      const rawProspectId = String(req.body.prospect_id || '').trim();
      const prospectId = rawProspectId ? Number(rawProspectId) : 0;
      if (rawProspectId && (!Number.isSafeInteger(prospectId) || prospectId <= 0)) throw new Error('ID prospek tidak valid.');
      if (prospectId) {
        if (!req.session?.isAdmin) throw new Error('Hanya admin yang dapat mengonversi prospek.');
        const sourceProspect = salesPortalSvc.assertConversion(prospectId, req.body);
        const surveyPhotos = require('../../services/salesPhotoService').customerPhotos(sourceProspect);
        req.body.house_photo_url = housePhotoUrl || surveyPhotos.house_photo_url || '';
        req.body.ktp_photo_url = ktpPhotoUrl || surveyPhotos.ktp_photo_url || '';
      }
      for (const kind of ['ktp','house']) if (!req.body[kind+'_photo_url']) throw new Error('Foto '+(kind==='ktp'?'KTP pelanggan / penanggung jawab':'lokasi pemasangan')+' wajib dilampirkan.');
      assertHotspotBindingAvailable(req.body, 0);
      const syncWarnings = [];
      const isSurvey = String(req.body.customer_type || '').trim().toLowerCase() === 'survey';
      if (!isSurvey && req.body.connection_type === 'pppoe_radius' && req.body.pppoe_username) {
        const username = String(req.body.pppoe_username || '').trim();
        const existing = db.prepare('SELECT id, name FROM customers WHERE pppoe_username = ? LIMIT 1').get(username);
        if (existing) throw new Error(`Username FreeRADIUS sudah dipakai pelanggan lain: ${existing.name}`);
      }
      if (!isSurvey && req.body.connection_type === 'pppoe' && req.body.pppoe_username) {
        const routerId = req.body.router_id ? Number(req.body.router_id) : null;
        const username = String(req.body.pppoe_username || '').trim();
        const shouldCreateSecret = isTruthyFormValue(req.body.create_pppoe_secret);
        const pppoePassword = String(req.body.pppoe_password || '').trim();
        req.body.pppoe_username = username;
        if (!username) throw new Error('PPPoE Username tidak boleh kosong');
        const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(routerId, username);
        if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

        let existingSecret = null;
        let lookupFailed = false;
        try {
          existingSecret = await getExistingPppoeSecretByUsername(username, routerId);
        } catch (lookupErr) {
          lookupFailed = true;
          syncWarnings.push(`Secret PPPoE belum bisa dicek ke MikroTik: ${lookupErr.message}`);
        }
        if (existingSecret && typeof existingSecret.password === 'string') registrationPassword = existingSecret.password;

        if (!existingSecret && !lookupFailed) {
          if (!shouldCreateSecret) {
            syncWarnings.push('PPPoE Username belum ditemukan di MikroTik, tetapi data pelanggan tetap disimpan.');
          } else {
            const desiredProfile = resolveCustomerPppoeProfile(
              req.body.package_id,
              req.body.status,
              req.body.isolir_profile,
              req.body.normal_pppoe_profile
            );
            const targetProfile = desiredProfile;
            const secretPassword = pppoePassword || username;
            try {
              await mikrotikService.addPppoeSecret({
                name: username,
                password: secretPassword,
                service: 'pppoe',
                profile: targetProfile,
                comment: req.body.name ? `Customer: ${String(req.body.name).trim()}` : ''
              }, routerId);
              registrationPassword = secretPassword;
              if (targetProfile !== desiredProfile) {
                syncWarnings.push(`Secret PPPoE dibuat dengan profile "${targetProfile}" karena profile "${desiredProfile}" belum tersedia di router.`);
              }
            } catch (secretErr) {
              syncWarnings.push(`Secret PPPoE belum berhasil dibuat otomatis: ${secretErr.message}`);
            }
          }
        }
      }

      const createResult = publicRequestId
        ? db.transaction(() => {
            require('../../services/publicCustomerRequestService').pending(publicRequestId);
            const created = customerSvc.createCustomer(req.body);
            require('../../services/publicCustomerRequestService').approve(publicRequestId, Number(created.lastInsertRowid), req.session.adminUser || 'Admin');
            return created;
          })()
        : prospectId
        ? db.transaction(() => {
            salesPortalSvc.assertConversion(prospectId, req.body);
            const created = customerSvc.createCustomer(req.body);
            salesPortalSvc.linkConverted(prospectId, created.lastInsertRowid, req.session?.adminUser || 'Admin');
            return created;
          })()
        : customerSvc.createCustomer(req.body);
      customerCreated = true;
      const createdCustomer = customerSvc.getCustomerById(createResult.lastInsertRowid);
      registration = require('../../services/customerRegistrationService').registrationSummary(createdCustomer, {
        password: req.body.connection_type === 'pppoe_radius' ? (req.body.pppoe_password || req.body.pppoe_username) : registrationPassword,
        printUrl: `/admin/customers/${Number(createResult.lastInsertRowid)}/form`
      });
      initializeCustomerBilling(createdCustomer);

      if (!isSurvey && req.body.connection_type === 'pppoe' && req.body.pppoe_username) {
        const desiredProfile = resolveCustomerPppoeProfile(
          req.body.package_id,
          req.body.status,
          req.body.isolir_profile,
          req.body.normal_pppoe_profile
        );
        const targetProfile = desiredProfile;
        if (targetProfile) {
          try {
            await mikrotikService.setPppoeProfile(req.body.pppoe_username, targetProfile, req.body.router_id);
            if (targetProfile !== desiredProfile) {
              syncWarnings.push(`Profile PPPoE pelanggan disetel ke "${targetProfile}" karena profile "${desiredProfile}" belum tersedia di router.`);
            }
          } catch (mErr) {
            console.error('Mikrotik sync error (create):', mErr);
            syncWarnings.push(`Profil PPPoE belum berhasil disinkronkan: ${mErr.message}`);
          }
        }
      }

      if (!isSurvey) {
        try {
          if (await applySubmittedSpeedBoost(req.body, createdCustomer)) {
            syncWarnings.push(`Boost paket "${String(req.body.speed_boost_profile || '').trim()}" langsung diterapkan.`);
          }
        } catch (boostErr) {
          syncWarnings.push(`Boost paket belum berhasil diterapkan: ${boostErr.message}`);
        }
      }

      if (createdCustomer) {
        const verification = await require('../../services/customerActivationService').verify(createdCustomer.id, { password: String(req.body.pppoe_password || req.body.pppoe_username || '').trim() });
        if (!verification.ok) syncWarnings.push(verification.message);
      }
      if (createdCustomer && createdCustomer.phone && createdCustomer.customer_type !== 'survey') {
        const welcomeMessage = buildWelcomeWhatsappMessage(createdCustomer, { baseUrl: resolveRequestBaseUrl(req) });
        if (welcomeMessage) {
          await trySendWhatsappPayment(createdCustomer.phone, welcomeMessage, {
            templateKey: 'welcome',
            baseUrl: resolveRequestBaseUrl(req)
          });
        }
      }

      const warningText = syncWarnings.length ? ` Catatan: ${syncWarnings.join(' | ')}` : '';
      req.session._msg = { type: 'success', text: `Pelanggan "${req.body.name}" berhasil ditambahkan.${warningText}` };
    } catch (e) {
      if (!customerCreated) {
        for (const filePath of createdPhotos) {
          try { require('node:fs').unlinkSync(filePath); }
          catch (cleanupError) { if (cleanupError.code !== 'ENOENT') logger.error('[AdminCustomers] Foto gagal dibersihkan: ' + cleanupError.message); }
        }
      }
      logger.error(`[AdminCustomers] Gagal menambahkan pelanggan: ${e.stack || e.message || e}`);
      req.session._msg = customerCreated
        ? { type: 'success', text: 'Pelanggan sudah tersimpan. Proses lanjutan perlu diperiksa: ' + e.message }
        : { type: 'error', text: 'Gagal menambahkan pelanggan: ' + e.message, fieldErrors: e.fieldErrors || {} };
    }
    return registrationResponse(req, res, '/admin/customers', customerCreated, registration);
  });

  router.post('/customers/:id/update', requireAdminSession, upload.fields(CUSTOMER_IMAGE_FIELDS), async (req, res) => {
    try {
      req.body = req.body || {};
      const previousCustomer = customerSvc.getCustomerById(req.params.id);
      if (!previousCustomer) throw new Error('Pelanggan tidak ditemukan');
      const housePhotoFile = getUploadedFile(req, 'house_photo_file');
      const ktpPhotoFile = getUploadedFile(req, 'ktp_photo_file');
      req.body.nik = String(req.body.nik || '').trim();
      req.body.npwp = String(req.body.npwp || '').trim();
      if (housePhotoFile) {
        const housePhotoResult = await persistCompressedImageUpload(housePhotoFile, 'admin-house-photo', { maxBytes: DEFAULT_MAX_BYTES });
        req.body.house_photo_url = housePhotoResult.publicUrl;
      }
      if (ktpPhotoFile) {
        const ktpPhotoResult = await persistCompressedImageUpload(ktpPhotoFile, 'admin-ktp-photo', { maxBytes: DEFAULT_MAX_BYTES });
        req.body.ktp_photo_url = ktpPhotoResult.publicUrl;
      }
      normalizeCustomerConnectionPayload(req.body);
      assertHotspotBindingAvailable(req.body, Number(req.params.id));
      const syncWarnings = [];
      if (req.body.connection_type === 'pppoe_radius' && req.body.pppoe_username) {
        const username = String(req.body.pppoe_username || '').trim();
        const existing = db.prepare('SELECT id, name FROM customers WHERE pppoe_username = ? AND id != ? LIMIT 1').get(username, Number(req.params.id));
        if (existing) throw new Error(`Username FreeRADIUS sudah dipakai pelanggan lain: ${existing.name}`);
      }
      if (req.body.connection_type === 'pppoe' && req.body.pppoe_username && shouldVerifyPppoeSecret(previousCustomer, req.body)) {
        const customerId = Number(req.params.id);
        const routerId = req.body.router_id ? Number(req.body.router_id) : null;
        const username = String(req.body.pppoe_username || '').trim();
        req.body.pppoe_username = username;
        if (!username) throw new Error('PPPoE Username tidak boleh kosong');
        const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? AND id != ? LIMIT 1').get(routerId, username, customerId);
        if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

        let conn = null;
        try {
          conn = await mikrotikService.getConnection(routerId);
          const results = await conn.client.menu('/ppp/secret')
            .where('service', 'pppoe')
            .where('name', username)
            .get();
          if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
        } finally {
          if (conn && conn.api) await conn.api.close();
        }
      }

      customerSvc.updateCustomer(req.params.id, req.body);
      const updatedCustomer = customerSvc.getCustomerById(req.params.id);

      if (req.body.connection_type === 'pppoe' && req.body.pppoe_username) {
        const desiredProfile = resolveCustomerPppoeProfile(
          req.body.package_id,
          req.body.status,
          req.body.isolir_profile,
          req.body.normal_pppoe_profile
        );
        const targetProfile = await resolveAvailablePppoeProfile(
          desiredProfile,
          req.body.router_id ? Number(req.body.router_id) : null,
          'default'
        );
        if (targetProfile) {
          try {
            await mikrotikService.setPppoeProfile(req.body.pppoe_username, targetProfile, req.body.router_id);
          } catch (mErr) {
            console.error('Mikrotik sync error (update):', mErr);
            syncWarnings.push(`Profil PPPoE belum berhasil disinkronkan: ${mErr.message}`);
          }
        }
      }

      if (updatedCustomer && networkIntegrationSvc.isRadiusCustomer(updatedCustomer)) {
        try {
          const radiusResult = await networkIntegrationSvc.syncRadiusCustomer({
            ...updatedCustomer,
            pppoe_password: String(req.body.pppoe_password || '').trim()
          }, 'update');
          if (!radiusResult.ok) syncWarnings.push(radiusResult.message || 'FreeRADIUS belum tersinkron');
        } catch (radiusError) {
          syncWarnings.push(`FreeRADIUS belum berhasil disinkronkan: ${radiusError.message}`);
        }
      }

      try {
        if (await applySubmittedSpeedBoost(req.body, updatedCustomer)) {
          syncWarnings.push(`Boost paket "${String(req.body.speed_boost_profile || '').trim()}" langsung diterapkan.`);
        }
      } catch (boostErr) {
        syncWarnings.push(`Boost paket belum berhasil diterapkan: ${boostErr.message}`);
      }

      const warningText = syncWarnings.length ? ` Catatan: ${syncWarnings.join(' | ')}` : '';
      req.session._msg = { type: 'success', text: `Data pelanggan berhasil diperbarui.${warningText}` };
    } catch (e) {
      logger.error(`[AdminCustomers] Gagal memperbarui pelanggan ${req.params.id}: ${e.stack || e.message || e}`);
      req.session._msg = { type: 'error', text: 'Gagal memperbarui: ' + e.message };
    }
    res.redirect('/admin/customers');
  });

  router.post('/customers/:id/network-sync', requireAdminSession, restrictToAdmin, async (req, res) => {
    try {
      const customer = customerSvc.getCustomerById(req.params.id);
      if (!customer) throw new Error('Pelanggan tidak ditemukan');
      const provider = String(req.body.provider || 'auto').trim().toLowerCase();
      const messages = [];
      if (provider === 'auto' || provider === 'router' || provider === 'freeradius') {
        const result = await require('../../services/customerActivationService').verify(customer.id, { retry: true });
        if (!result.ok) throw new Error(result.message);
        messages.push(result.message);
      }
      if ((provider === 'auto' || provider === 'genieacs') && (customer.genieacs_tag || customer.pppoe_username)) {
        const genieResult = await networkIntegrationSvc.syncGenieAcsCustomer(customer, 'manual_refresh');
        messages.push(genieResult.message || 'GenieACS diperbarui');
      }
      if (!messages.length) throw new Error('Tidak ada integrasi jaringan yang sesuai untuk pelanggan ini');
      req.session._msg = { type: 'success', text: `${customer.name}: ${messages.join(' | ')}.` };
    } catch (error) {
      req.session._msg = { type: 'error', text: `Sinkron jaringan gagal: ${error.message}` };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/api/customers/:id/recover-service', requireAdminSession, requireFullAdminJson, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await require('../../services/customerActivationService').recoverService(req.params.id);
      try {
        require('../../services/operationsWorkspaceService').recordCustomerAction(req.params.id, 'Ulangi pemulihan layanan', result.message, {
          role:'admin', key:String(req.session.adminId || ''), name:req.session.adminUsername || 'Admin'
        });
      } catch (auditError) { logger.error(`[CustomerRecovery] Catatan tindakan ${req.params.id}: ${auditError.message}`); }
      res.status(result.ok ? 200 : 409).json(result);
    } catch (error) {
      res.status(409).json({ok:false,message:error.message || 'Pemulihan layanan belum berhasil.'});
    }
  });

  router.post('/customers/:id/delete', requireAdminSession, restrictToAdmin, async (req, res) => {
    try {
      const customer = customerSvc.getCustomerById(req.params.id);
      if (!customer) throw new Error('Pelanggan tidak ditemukan.');
      const verification = verifyCustomerDeletePassword(req, req.body?.confirm_password);
      if (!verification.ok) {
        auditSvc.logAuditTrail({
          action: 'DELETE_CUSTOMER_DENIED', entity_type: 'customer', entity_id: String(customer.id),
          actor_type: 'admin', actor_name: req.session?.adminUser || 'Admin',
          details: { customerCode: customer.customer_code, customerName: customer.name, reason: verification.code },
          ip_address: req.ip, user_agent: req.get('user-agent') || ''
        });
        throw new Error(verification.message);
      }
      const result = await customerSvc.deleteCustomer(customer.id);
      if (!result || Number(result.changes || 0) !== 1) throw new Error('Pelanggan tidak berhasil dihapus.');
      auditSvc.logAuditTrail({
        action: 'DELETE_CUSTOMER', entity_type: 'customer', entity_id: String(customer.id),
        actor_type: 'admin', actor_name: req.session?.adminUser || 'Admin',
        details: { customerCode: customer.customer_code, customerName: customer.name, phone: customer.phone || '' },
        ip_address: req.ip, user_agent: req.get('user-agent') || ''
      });
      req.session._msg = { type: 'success', text: 'Pelanggan berhasil dihapus.' };
    } catch (e) {
      logger.error(`[AdminCustomers] Gagal menghapus pelanggan ${req.params.id}: ${e.stack || e.message || e}`);
      req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    }
    res.redirect('/admin/customers');
  });

  function buildCustomerImportTemplateWorkbook() {
    const templateHeaders = [
      'ID Pelanggan',
      'Nama',
      'Telepon',
      'Email',
      'Alamat',
      'Area',
      'Jenis Pelanggan',
      'Jenis Billing',
      'Mulai Billing',
      'Paket',
      'Nama ONU',
      'Tag ONU',
      'SN Perangkat',
      'Metode Koneksi',
      'PPPoE Username',
      'PPPoE Profile',
      'Static IP',
      'MAC Address',
      'Hotspot User',
      'Hotspot Profile',
      'Hotspot Binding ID',
      'DHCP Server',
      'Sales',
      'Mode Insentif',
      'Nilai Insentif',
      'Isolir Profile',
      'Status',
      'Tanggal Pasang',
      'Auto Isolir',
      'Tgl Isolir',
      'ODP',
      'Latitude',
      'Longitude',
      'Catatan'
    ];

    const wsTemplate = XLSX.utils.aoa_to_sheet([
      templateHeaders,
      ['', '', '', '', '', '', 'existing', 'prepaid', '', '', '', '', '', 'billing_only', '', '', '', '', '', '', '', '', '', 'none', '0', 'BEATISOLIR', 'active', '', 'YA', '10', '', '', '', '']
    ]);
    wsTemplate['!cols'] = templateHeaders.map((header) => ({
      wch: Math.max(String(header).length + 4, 14)
    }));

    const wsGuide = XLSX.utils.aoa_to_sheet([
      ['Panduan Import Pelanggan'],
      ['1. Isi data mulai baris ke-2.'],
      ['2. Kolom wajib minimal: Nama. ID Pelanggan boleh dikosongkan agar dibuat otomatis.'],
      ['3. Kolom Paket harus sama persis dengan nama paket di aplikasi.'],
      ['4. Kolom ODP harus sama persis dengan nama ODP di aplikasi jika dipakai.'],
      ['5. Status yang disarankan: active, suspended, inactive.'],
      ['6. Auto Isolir isi YA atau TIDAK.'],
      ['7. Format tanggal pasang disarankan YYYY-MM-DD.'],
      ['8. Isolir Profile default yang dipakai sistem saat ini: BEATISOLIR.'],
      ['9. Jenis Pelanggan: new, existing, atau survey. Survey tidak membuat invoice dan tidak disinkronkan ke router.'],
      ['10. Jenis Billing: prepaid atau postpaid.'],
      ['11. Metode Koneksi: billing_only, pppoe, pppoe_radius, hotspot_binding, dhcp, atau static.'],
      ['12. DHCP membutuhkan router, Static IP sebagai IP reservasi, dan MAC Address.'],
      ['13. Mode Insentif: none, nominal, atau percentage. Sales harus sudah dibuat di Pengaturan.'],
      ['14. Hapus contoh kosong pada baris ke-2 jika tidak dipakai.']
    ]);
    wsGuide['!cols'] = [{ wch: 88 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, wsTemplate, 'Template Import');
    XLSX.utils.book_append_sheet(wb, wsGuide, 'Panduan');
    return wb;
  }

  router.get('/customers/import-template', requireAdminSession, (req, res) => {
    try {
      const wb = buildCustomerImportTemplateWorkbook();
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      res.setHeader('Content-Disposition', 'attachment; filename=template_import_pelanggan.xlsx');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(buf);
    } catch (e) {
      logger.error('Import template error:', e);
      res.status(500).send('Gagal membuat template import.');
    }
  });

  router.get('/customers/export', requireAdminSession, (req, res) => {
    try {
      const customers = customerSvc.getAllCustomers();
      const headers = [
        'ID Sistem',
        'ID Pelanggan',
        'Nama',
        'Telepon',
        'Email',
        'Alamat',
        'Area',
        'Jenis Pelanggan',
        'Jenis Billing',
        'Mulai Billing',
        'Paket',
        'Nama ONU',
        'Tag ONU',
        'SN Perangkat',
        'Metode Koneksi',
        'PPPoE Username',
        'PPPoE Profile',
        'Static IP',
        'MAC Address',
        'Hotspot User',
        'Hotspot Profile',
        'Hotspot Binding ID',
        'DHCP Server',
        'Sales',
        'Mode Insentif',
        'Nilai Insentif',
        'Isolir Profile',
        'Status',
        'Tanggal Pasang',
        'Auto Isolir',
        'Tgl Isolir',
        'ODP',
        'Latitude',
        'Longitude',
        'Catatan'
      ];
      const mapCustomerRow = (customer) => ([
        customer.id,
        customer.customer_code || '',
        customer.name,
        customer.phone,
        customer.email || '',
        customer.address,
        customer.area_name || '',
        customer.customer_type || 'existing',
        customer.billing_type || 'prepaid',
        customer.billing_started_at || '',
        customer.package_name || '-',
        customer.onu_name || '',
        customer.genieacs_tag,
        customer.device_serial_number || '',
        customer.connection_type || 'pppoe',
        customer.pppoe_username,
        customer.normal_pppoe_profile || customer.package_pppoe_profile || customer.package_name || '',
        customer.static_ip || '',
        customer.mac_address || '',
        customer.hotspot_username || '',
        customer.hotspot_profile || '',
        customer.hotspot_binding_id || '',
        customer.dhcp_server || '',
        customer.sales_name || '',
        customer.incentive_mode || 'none',
        customer.incentive_value || 0,
        customer.isolir_profile,
        customer.status,
        customer.install_date,
        customer.auto_isolate === 1 ? 'YA' : 'TIDAK',
        customer.isolate_day,
        customer.odp_name || '-',
        customer.lat || '',
        customer.lng || '',
        customer.notes
      ]);
      const buildCustomerSheet = (rows) => {
        const ws = XLSX.utils.aoa_to_sheet([headers, ...rows.map(mapCustomerRow)]);
        ws['!cols'] = headers.map((header) => ({ wch: Math.max(String(header).length + 4, 14) }));
        return ws;
      };
      const normalizeStatus = (value) => String(value || '').trim().toLowerCase();
      const activeCustomers = customers.filter((customer) => normalizeStatus(customer.status) === 'active');
      const inactiveCustomers = customers.filter((customer) => normalizeStatus(customer.status) === 'inactive');
      const suspendedCustomers = customers.filter((customer) => normalizeStatus(customer.status) === 'suspended');
      const wb = buildCustomerImportTemplateWorkbook();
      XLSX.utils.book_append_sheet(wb, buildCustomerSheet(activeCustomers), 'Pelanggan Aktif');
      XLSX.utils.book_append_sheet(wb, buildCustomerSheet(inactiveCustomers), 'Pelanggan Nonaktif');
      XLSX.utils.book_append_sheet(wb, buildCustomerSheet(suspendedCustomers), 'Pelanggan Isolir');

      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      res.setHeader('Content-Disposition', 'attachment; filename=daftar_pelanggan.xlsx');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.send(buf);
    } catch (e) {
      logger.error('Export error:', e);
      res.status(500).send('Gagal export data.');
    }
  });

  router.post('/customers/import', requireAdminSession, upload.single('file'), async (req, res) => {
    try {
      if (!req.file) throw new Error('File tidak ditemukan');
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws);
      logger.info(`[Import] Found ${rows.length} rows in Excel file.`);

      const packages = customerSvc.getAllPackages();
      const odps = odpSvc.getAllOdps();
      const areas = customerCommercialSvc.listAreas({ includeInactive: true });
      const salesPeople = customerCommercialSvc.listSales({ includeInactive: true });
      let count = 0;

      for (const row of rows) {
        const cleanRow = {};
        Object.keys(row).forEach((key) => {
          cleanRow[key.trim()] = row[key];
        });

        const name = cleanRow.Nama || cleanRow.name || cleanRow.Name;
        if (!name) {
          logger.debug('[Import] Skipping row - Name is empty.');
          continue;
        }

        const pkgName = cleanRow.Paket || cleanRow.package || cleanRow.Package;
        const pkg = packages.find((item) => item.name === pkgName);
        const odpName = cleanRow.ODP || cleanRow.odp || cleanRow['ODP Name'];
        const odp = odps.find((item) => item.name === odpName);
        const areaName = String(cleanRow.Area || cleanRow.area || '').trim();
        const area = areas.find((item) => String(item.name).toLowerCase() === areaName.toLowerCase());
        const salesName = String(cleanRow.Sales || cleanRow.sales || '').trim();
        const sales = salesPeople.find((item) => String(item.name).toLowerCase() === salesName.toLowerCase());
        const requestedCustomerType = String(cleanRow['Jenis Pelanggan'] || cleanRow.customer_type || 'existing').trim().toLowerCase();
        const requestedBillingType = String(cleanRow['Jenis Billing'] || cleanRow.billing_type || 'prepaid').trim().toLowerCase();
        const requestedIncentiveMode = String(cleanRow['Mode Insentif'] || cleanRow.incentive_mode || 'none').trim().toLowerCase();
        if (!customerCommercialSvc.CUSTOMER_TYPES.has(requestedCustomerType)) throw new Error(`Jenis pelanggan tidak valid untuk ${name}.`);
        if (!customerCommercialSvc.BILLING_TYPES.has(requestedBillingType)) throw new Error(`Jenis billing tidak valid untuk ${name}.`);
        if (!customerCommercialSvc.INCENTIVE_MODES.has(requestedIncentiveMode)) throw new Error(`Mode insentif tidak valid untuk ${name}.`);

        const data = {
          customer_code: cleanRow['ID Pelanggan'] || cleanRow.customer_code || cleanRow.kode_pelanggan || '',
          name,
          phone: cleanRow.Telepon || cleanRow.phone || cleanRow.Phone,
          email: cleanRow.Email || cleanRow.email || cleanRow.email_address,
          address: cleanRow.Alamat || cleanRow.address || cleanRow.Address,
          area_id: area ? area.id : null,
          customer_type: requestedCustomerType,
          billing_type: requestedBillingType,
          billing_started_at: cleanRow['Mulai Billing'] || cleanRow.billing_started_at || '',
          package_id: pkg ? pkg.id : null,
          odp_id: odp ? odp.id : null,
          lat: cleanRow.Latitude || cleanRow.latitude || cleanRow.Lat || '',
          lng: cleanRow.Longitude || cleanRow.longitude || cleanRow.Lng || '',
          genieacs_tag: cleanRow['Tag ONU'] || cleanRow.genieacs_tag,
          onu_name: cleanRow['Nama ONU'] || cleanRow.onu_name || '',
          device_serial_number: cleanRow['SN Perangkat'] || cleanRow.device_serial_number || '',
          connection_type: cleanRow['Metode Koneksi'] || cleanRow.connection_type || cleanRow.koneksi || cleanRow.layanan || 'pppoe',
          pppoe_username: cleanRow['PPPoE Username'] || cleanRow.pppoe_username,
          normal_pppoe_profile: cleanRow['PPPoE Profile'] || cleanRow.pppoe_profile || '',
          static_ip: cleanRow['Static IP'] || cleanRow.static_ip || cleanRow.ip || '',
          mac_address: cleanRow['MAC Address'] || cleanRow.mac_address || cleanRow.mac || '',
          hotspot_username: cleanRow['Hotspot User'] || cleanRow.hotspot_username || cleanRow.hotspot_user || '',
          hotspot_profile: cleanRow['Hotspot Profile'] || cleanRow.hotspot_profile || '',
          hotspot_binding_id: cleanRow['Hotspot Binding ID'] || cleanRow.hotspot_binding_id || '',
          dhcp_server: cleanRow['DHCP Server'] || cleanRow.dhcp_server || '',
          sales_id: sales ? sales.id : null,
          incentive_mode: requestedIncentiveMode,
          incentive_value: cleanRow['Nilai Insentif'] || cleanRow.incentive_value || 0,
          isolir_profile: cleanRow['Isolir Profile'] || cleanRow.isolir_profile || 'BEATISOLIR',
          status: (cleanRow.Status || cleanRow.status || 'active').toLowerCase(),
          install_date: cleanRow['Tanggal Pasang'] || cleanRow.install_date,
          auto_isolate: (cleanRow['Auto Isolir'] === 'TIDAK' || cleanRow.auto_isolate === 0) ? 0 : 1,
          isolate_day: parseInt(cleanRow['Tgl Isolir'] || cleanRow.isolate_day, 10) || 10,
          notes: cleanRow.Catatan || cleanRow.notes
        };
        normalizeCustomerConnectionPayload(data);

        const id = cleanRow['ID Sistem'] || cleanRow.ID || cleanRow.id;
        if (id && !Number.isNaN(Number(id)) && id !== '') {
          logger.info(`[Import] Updating customer ID: ${id}`);
          customerSvc.updateCustomer(id, data);
        } else {
          logger.info(`[Import] Creating new customer: ${name}`);
          const createResult = customerSvc.createCustomer(data);
          initializeCustomerBilling(customerSvc.getCustomerById(createResult.lastInsertRowid));
        }
        count += 1;
      }

      logger.info(`[Import] Finished. Total processed: ${count}`);
      req.session._msg = { type: 'success', text: `Berhasil mengimpor ${count} data pelanggan.` };
    } catch (e) {
      logger.error('Import error:', e);
      req.session._msg = { type: 'error', text: 'Gagal impor: ' + e.message };
    }
    res.redirect('/admin/customers');
  });

  router.post('/customers/:id/isolate', requireAdminSession, async (req, res) => {
    let redirectTarget = buildPostIsolationRedirect(req);
    try {
      await customerSvc.suspendCustomer(req.params.id);
      const customer = customerSvc.getCustomerById(req.params.id);
      const unpaidInvoices = customer ? billingSvc.getUnpaidInvoicesByCustomerId(customer.id) : [];
      if (customer) {
        queueManualIsolationNotifications({ req, customer, unpaidInvoices });
      }
      req.session._msg = { type: 'success', text: `Pelanggan "${customer?.name || req.params.id}" berhasil di-isolir manual. Info internet dimatikan sudah masuk inbox pelanggan, push/WhatsApp sedang dikirim.` };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal isolir: ' + e.message };
      redirectTarget = resolveAdminPathFromRequest(req, '/admin/customers');
    }
    return forceAdminRedirect(res, redirectTarget);
  });

  router.post('/customers/:id/unisolate', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), async (req, res) => {
    try {
      const actorName = String(req.session?.adminName || req.session?.adminUser || req.session?.username || 'Admin');
      const isolationHold = customerSvc.createIsolationHoldFromInput(req.body || {}, { createdBy: actorName });
      await customerSvc.activateCustomer(req.params.id, { isolationHold });
      const customer = customerSvc.getCustomerById(req.params.id);
      const holdText = isolationHold?.mode === 'grace'
        ? ` Kelonggaran aktif sampai ${new Date(isolationHold.until).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'long', year: 'numeric' })}; setelah itu isolir otomatis berlaku kembali bila tagihan belum lunas.`
        : isolationHold?.mode === 'manual'
          ? ' Isolir otomatis ditahan sampai admin mengisolir manual atau pembayaran diproses.'
          : ' Isolir otomatis tetap aktif sesuai status tagihan.';
      req.session._msg = { type: 'success', text: `Layanan pelanggan "${customer.name}" berhasil dibuka.${holdText}` };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal aktivasi: ' + e.message };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/customers/:id/package-order', requireAdminSession, (req,res) => {
    try {
      const customer=customerSvc.getCustomerById(req.params.id);
      if(!customer)return res.status(404).json({error:'Pelanggan tidak ditemukan.'});
      const result=require('../../services/prepaidPackageService').createOrder(customer.id);
      return res.json({...result,url:'/admin/billing?search='+encodeURIComponent(customer.customer_code||customer.name)});
    } catch(error) { return res.status(400).json({error:error.message}); }
  });

  router.post('/customers/:id/billing/generate', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
    try {
      const { month, year } = req.body;
      const result = billingSvc.generateInvoiceForCustomer(req.params.id, parseInt(month, 10), parseInt(year, 10));
      if (result.created) {
        req.session._msg = { type: 'success', text: `Tagihan berhasil dibuat untuk "${result.customerName}" periode ${month}/${year}.` };
      } else {
        req.session._msg = { type: 'success', text: `Tagihan sudah ada untuk "${result.customerName}" periode ${month}/${year}.` };
      }
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal generate tagihan: ' + e.message };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/customers/:id/billing/reset-promo-cycles', requireAdminSession, restrictToAdmin, (req, res) => {
    try {
      const result = customerSvc.resetPromoCyclesUsed(req.params.id);
      if (!result.changes) {
        req.session._msg = { type: 'error', text: 'Pelanggan tidak ditemukan.' };
      } else {
        const customer = customerSvc.getCustomerById(req.params.id);
        req.session._msg = { type: 'success', text: `Counter promo untuk "${customer ? customer.name : req.params.id}" di-reset (siklus promo dihitung ulang dari awal).` };
      }
    } catch (e) {
      req.session._msg = { type: 'error', text: e.message || String(e) };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/customers/:id/usage/reset', requireAdminSession, restrictToAdmin, async (req, res) => {
    try {
      const customer = customerSvc.getCustomerById(req.params.id);
      if (!customer) throw new Error('Pelanggan tidak ditemukan.');

      let baselineIn = 0;
      let baselineOut = 0;
      let sessionId = '';
      let uptime = '';
      let baselineNote = 'Usage reset by admin without live baseline';

      if (customer.router_id && customer.pppoe_username) {
        try {
          const liveTraffic = await customerDetailSvc.resolvePppoeTrafficLive(
            String(customer.pppoe_username || '').trim(),
            Number(customer.router_id || 0) || null
          );

          if (liveTraffic && liveTraffic.online) {
            baselineIn = Math.max(0, Number(liveTraffic.bytesIn || 0) || 0);
            baselineOut = Math.max(0, Number(liveTraffic.bytesOut || 0) || 0);
            sessionId = String(liveTraffic.sessionId || '').trim();
            uptime = String(liveTraffic.uptime || '').trim();
            baselineNote = `Usage reset by admin with live baseline (${String(liveTraffic.source || 'live')})`;
          } else {
            const activeSessions = await mikrotikService.getPppoeActive(Number(customer.router_id));
            const username = String(customer.pppoe_username || '').trim().toLowerCase();
            const active = (Array.isArray(activeSessions) ? activeSessions : []).find((row) => {
              return String(row?.name || '').trim().toLowerCase() === username;
            });
            if (active) {
              baselineIn = Math.max(
                0,
                Number(
                  active['bytes-in']
                  ?? active.bytesIn
                  ?? active.bytes_in
                  ?? active.rxBytes
                  ?? 0
                ) || 0
              );
              baselineOut = Math.max(
                0,
                Number(
                  active['bytes-out']
                  ?? active.bytesOut
                  ?? active.bytes_out
                  ?? active.txBytes
                  ?? 0
                ) || 0
              );
              sessionId = String(active['session-id'] ?? active.sessionId ?? active['.id'] ?? active.id ?? '').trim();
              uptime = String(active.uptime || active['uptime'] || '').trim();
              baselineNote = 'Usage reset by admin with PPP active baseline';
            }
          }
        } catch (mikrotikErr) {
          logger.warn(`[AdminCustomers] Reset usage baseline live gagal untuk customer ${customer.id}: ${mikrotikErr.message}`);
        }
      }

      usageSvc.resetUsageForCurrentPeriod(customer.id, baselineIn, baselineOut, new Date(), {
        sessionId,
        uptime,
        note: baselineNote
      });

      const liveNote = baselineIn > 0 || baselineOut > 0
        ? ' Baseline live MikroTik ikut disimpan agar akumulasi berikutnya lanjut dari posisi sekarang.'
        : ' Baseline live tidak ditemukan, jadi usage bulan ini direset ke nol.';
      req.session._msg = {
        type: 'success',
        text: `Penggunaan data bulan ini untuk "${customer.name}" berhasil direset.${liveNote}`
      };
    } catch (e) {
      logger.error(`[AdminCustomers] Gagal reset usage pelanggan ${req.params.id}: ${e.stack || e.message || e}`);
      req.session._msg = { type: 'error', text: `Gagal reset penggunaan data: ${e.message || String(e)}` };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/customers/:id/billing/install-prorata', requireAdminSession, restrictToAdmin, (req, res) => {
    try {
      const out = billingSvc.createInstallProrataCatchUpInvoice(req.params.id);
      req.session._msg = {
        type: 'success',
        text: `Tagihan susulan prorata untuk "${out.customerName}" periode ${String(out.periodMonth).padStart(2, '0')}/${out.periodYear} sebesar Rp ${Number(out.amount).toLocaleString('id-ID')} (${out.billableDays}/${out.daysInMonth} hari).`
      };
    } catch (e) {
      req.session._msg = { type: 'error', text: e.message || String(e) };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.post('/customers/:id/billing/pay', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
    try {
      const { month, months, year, paid_by_name, notes } = req.body;
      const y = parseInt(year, 10);
      const paidBy = resolvePaidByName(req, paid_by_name);
    const paymentData = manualPaymentData(req.body, resolvePaymentActor(req, paidBy), paidBy);
      const customer = customerSvc.getCustomerById(req.params.id);

      if (months != null) {
      const sum = billingSvc.payInvoicesForCustomerMonths(req.params.id, y, months, paidBy, notes, paymentData);
        const done = sum.paidMonths.length;
        const already = sum.alreadyPaidMonths.length;
        const created = sum.createdMonths.length;
        const voided = Number(sum.voidedMonths || 0);
        const total = Number(sum.totalAmount) || 0;
        req.session._msg = { type: 'success', text: `Pembayaran berhasil untuk "${sum.customerName}" tahun ${sum.year}. Total: Rp ${total.toLocaleString('id-ID')} (${sum.totalMonths || 0} bulan). Dibayar: ${done} bulan, dibuat: ${created}, sudah lunas: ${already}, hangus prabayar: ${voided}.` };

        if (customer && customer.phone && done > 0) {
          const paidInvoices = Array.isArray(sum.paidInvoices) ? sum.paidInvoices.filter(Boolean) : [];
          await sendPaidWhatsappNotification(customer, paidInvoices, paidInvoices[0] || null, {
            baseUrl: resolveRequestBaseUrl(req),
            paidBy,
            paidAt: new Date().toLocaleString('id-ID')
          });
        }
      } else {
        const m = parseInt(month, 10);
      const result = billingSvc.payInvoiceForCustomerPeriod(req.params.id, m, y, paidBy, notes, paymentData);
        if (result.alreadyPaid) {
          req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" sudah lunas.` };
        } else {
          const verb = result.created ? 'dibuat & dilunasi' : 'dilunasi';
          req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" berhasil ${verb}.` };

          if (customer && customer.phone) {
            const invoices = billingSvc.getInvoicesByAny(String(req.params.id)) || [];
            const inv = (Array.isArray(invoices) ? invoices : []).find((item) => Number(item?.period_month) === Number(m) && Number(item?.period_year) === Number(y)) || null;
            await sendPaidWhatsappNotification(customer, inv ? [inv] : [], inv, {
              baseUrl: resolveRequestBaseUrl(req),
              paidBy,
              paidAt: new Date().toLocaleString('id-ID')
            });
          }
        }
      }

      const freshCustomer = customerSvc.getAllCustomers().find((item) => String(item.id) === String(req.params.id));
      const prepaidCoverage = billingSvc.getPaymentCoverage(req.params.id);
      if (freshCustomer && ['suspended', 'inactive'].includes(String(freshCustomer.status || '').toLowerCase()) && prepaidCoverage.covered) {
        await customerSvc.activateCustomer(req.params.id);
      }
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal bayar: ' + e.message };
    }
    return redirectBack(res, '/admin/customers');
  });

  router.get('/packages', requireAdminSession, (req, res) => {
    res.render('admin/packages', {
      title: 'Paket Internet',
      company: company(),
      activePage: 'packages',
      packages: customerSvc.getAllPackages(),
      msg: flashMsg(req)
    });
  });

  router.post('/packages', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
    try {
      customerSvc.createPackage(req.body);
      req.session._msg = { type: 'success', text: `Paket "${req.body.name}" berhasil ditambahkan.` };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    }
    res.redirect('/admin/packages');
  });

  router.post('/packages/:id/update', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
    try {
      customerSvc.updatePackage(req.params.id, req.body);
      req.session._msg = { type: 'success', text: 'Paket berhasil diperbarui.' };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    }
    res.redirect('/admin/packages');
  });

  const lifecycleSvc = require('../../services/customerLifecycleService');
  lifecycleSvc.ensureSchema();
  router.get('/customer-lifecycle', requireAdminSession, restrictToAdmin, (req,res) => {
    res.render('admin/customer_lifecycle', { title:'Tindak Lanjut Pelanggan',company:company(),
      rows:lifecycleSvc.list(),msg:flashMsg(req) });
  });
  router.post('/customer-lifecycle/:id/review', requireAdminSession, restrictToAdmin, express.urlencoded({extended:true}), (req,res) => {
    try {
      lifecycleSvc.saveReview(Number(req.params.id),req.body,String(req.session.adminName || 'Admin'));
      req.session._msg={type:'success',text:'Tindak lanjut tersimpan. Layanan tidak langsung berubah. Isolir terverifikasi lebih dari 3 bulan dapat menjadi nonaktif pada pemeriksaan harian pukul 06.15 WIB, kecuali masih ditunda atau pembayaran sudah mencukupi.'};
    } catch(error) { req.session._msg={type:'error',text:error.message}; }
    res.redirect('/admin/customer-lifecycle');
  });

  router.post('/packages/:id/delete', requireAdminSession, (req, res) => {
    try {
      customerSvc.deletePackage(req.params.id);
      req.session._msg = { type: 'success', text: 'Paket berhasil dihapus.' };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    }
    res.redirect('/admin/packages');
  });
};

module.exports.shouldVerifyPppoeSecret = shouldVerifyPppoeSecret;
