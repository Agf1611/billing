const rateLimit = require('express-rate-limit');

const publicBillingLookupLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.redirect('/customer/check-billing?err=' + encodeURIComponent('Terlalu banyak percobaan. Silakan tunggu beberapa menit lalu coba lagi.'))
});

function registerPublicPortalRoutes(router, deps) {
  const {
    getSettingsWithCache,
    customerSvc,
    billingSvc,
    getCustomerPaymentChannels,
    signPublicToken,
    verifyPublicToken,
    paymentAttemptSvc
  } = deps;

  function maskName(value = '') {
    const words = String(value || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return 'Pelanggan';
    return words.map((word) => word.length <= 2 ? `${word[0] || ''}*` : `${word.slice(0, 2)}${'*'.repeat(Math.min(5, word.length - 2))}`).join(' ');
  }

  function maskPhone(value = '') {
    const digits = String(value || '').replace(/\D/g, '');
    if (digits.length < 7) return digits ? `${digits.slice(0, 2)}***` : '-';
    return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
  }

  function resolveLoggedInCustomer(req) {
    const customerId = Number(req.session?.customerId || 0);
    if (Number.isFinite(customerId) && customerId > 0) {
      const byId = customerSvc.getCustomerById(customerId);
      if (byId) return byId;
    }

    const loginId = String(req.session?.phone || '').trim();
    if (!loginId) return null;
    return customerSvc.findCustomerByAny(loginId) || null;
  }

  function resolveCustomerLookup(customer, fallback = '') {
    return String(
      customer?.customer_code ||
      customer?.pppoe_username ||
      customer?.genieacs_tag ||
      customer?.phone ||
      customer?.id ||
      fallback ||
      ''
    ).trim();
  }

  function findCustomerForPublicBilling(query = '') {
    const raw = String(query || '').trim();
    if (!raw) return null;
    if (typeof customerSvc.findCustomerByPublicBillingLookup === 'function') {
      return customerSvc.findCustomerByPublicBillingLookup(raw);
    }
    return customerSvc.findCustomerByAny(raw);
  }

  function isUnpaidInvoice(invoice) {
    return String(invoice?.status || '').trim().toLowerCase() === 'unpaid';
  }

  function buildPublicInvoiceFlags(invoice, customer, now = new Date()) {
    const periodMonth = Number(invoice?.period_month || 0);
    const periodYear = Number(invoice?.period_year || 0);
    const periodKey = (periodYear * 100) + periodMonth;
    const currentKey = (now.getFullYear() * 100) + (now.getMonth() + 1);
    const status = String(invoice?.customer_status || customer?.status || '').trim().toLowerCase();
    const isCustomerIsolated = ['suspended', 'inactive', 'isolir', 'isolated', 'nonaktif', 'nonactive'].includes(status);
    const autoIsolate = Number(customer?.auto_isolate ?? invoice?.auto_isolate ?? 0) !== 0;
    const dueAt = typeof billingSvc.getInvoiceDueDate === 'function'
      ? billingSvc.getInvoiceDueDate(invoice, invoice?.due_day_snapshot || invoice?.isolate_day || customer?.isolate_day || 10)
      : null;
    const duePassed = dueAt instanceof Date && !Number.isNaN(dueAt.getTime()) && now.getTime() > dueAt.getTime();
    const pastPeriod = periodMonth > 0 && periodYear > 0 && periodKey < currentKey;
    const unpaid = isUnpaidInvoice(invoice);
    const isolated = unpaid && (isCustomerIsolated || (autoIsolate && duePassed));

    return {
      pastPeriod,
      duePassed: unpaid && duePassed,
      isolated,
      status
    };
  }

  function decorateInvoicesForPublic(invoices = [], customer = null) {
    const now = new Date();
    return (Array.isArray(invoices) ? invoices : []).map((invoice) => ({
      ...invoice,
      public_flags: buildPublicInvoiceFlags(invoice, customer, now)
    }));
  }

  function buildInvoicePaymentTokens(unpaidInvoices, customer, lookup, secret) {
    const settings = getSettingsWithCache();
    const qrisExpiryMinutes = Math.max(5, Math.min(1440, Number.parseInt(settings.qris_dynamic_expiry_minutes, 10) || 30));
    const exp = Date.now() + Math.max(15, qrisExpiryMinutes + 5) * 60 * 1000;
    const invoiceTokens = (Array.isArray(unpaidInvoices) ? unpaidInvoices : []).reduce((acc, inv) => {
      acc[String(inv.id)] = signPublicToken(
        { invoiceId: Number(inv.id), customerId: Number(inv.customer_id), lookup, exp },
        secret
      );
      return acc;
    }, {});
    const invoiceIds = (Array.isArray(unpaidInvoices) ? unpaidInvoices : [])
      .map((inv) => Number(inv.id))
      .filter(Boolean);
    const bulkToken = invoiceIds.length > 1
      ? signPublicToken({ customerId: Number(customer?.id || 0), invoiceIds, lookup, exp }, secret)
      : '';
    return { invoiceTokens, bulkToken };
  }

  router.get('/tos', (req, res) => {
    const settings = getSettingsWithCache();
    res.render('tos', {
      settings,
      company: settings.company_header || 'ISP Kami',
      isLoggedIn: !!req.session.phone
    });
  });

  router.get('/privacy', (req, res) => {
    const settings = getSettingsWithCache();
    res.render('privacy', {
      settings,
      company: settings.company_header || 'ISP Kami',
      isLoggedIn: !!req.session.phone
    });
  });

  router.get('/about', (req, res) => {
    const settings = getSettingsWithCache();
    res.render('about', {
      settings,
      company: settings.company_header || 'ISP Kami',
      isLoggedIn: !!req.session.phone
    });
  });

  router.get('/contact', (req, res) => {
    const settings = getSettingsWithCache();
    res.render('contact', {
      settings,
      company: settings.company_header || 'ISP Kami',
      isLoggedIn: !!req.session.phone
    });
  });

  router.get('/login', (req, res) => {
    if (resolveLoggedInCustomer(req)) {
      return res.redirect('/customer/dashboard');
    }
    const settings = getSettingsWithCache();
    res.render('login', { error: null, settings, form: { rememberMe: true } });
  });

  router.post('/check-billing', publicBillingLookupLimiter, (req, res) => {
    const settings = getSettingsWithCache();
    const lookup = String(req.body.lookup || req.body.q || '').trim();
    const customer = findCustomerForPublicBilling(lookup);
    if (!customer) {
      return res.redirect('/customer/check-billing?err=' + encodeURIComponent('Data tidak cocok. Periksa kembali ID pelanggan atau nomor HP.'));
    }
    const token = signPublicToken({
      scope: 'billing_lookup',
      customerId: Number(customer.id),
      lookup: resolveCustomerLookup(customer, lookup),
      exp: Date.now() + 15 * 60 * 1000
    }, settings.session_secret || '');
    return res.redirect(`/customer/check-billing?t=${encodeURIComponent(token)}`);
  });

  router.get('/check-billing', async (req, res) => {
    const settings = getSettingsWithCache();
    const query = String(req.query.q || '').trim();
    const publicToken = String(req.query.t || req.query.token || '').trim();
    const error = String(req.query.err || '').trim() || null;
    const info = String(req.query.info || '').trim() || null;

    let customer = null;
    let invoices = [];
    let unpaidInvoices = [];
    let invoiceTokens = {};
    let bulkToken = '';
    let matches = [];
    let tokenError = '';
    const paymentChannels = await getCustomerPaymentChannels(settings);
    const secret = settings.session_secret || '';

    if (publicToken && verifyPublicToken) {
      const payload = verifyPublicToken(publicToken, secret);
      const invoiceId = Number(payload?.invoiceId || 0);
      const customerId = Number(payload?.customerId || 0);
      const invoiceIds = Array.isArray(payload?.invoiceIds)
        ? payload.invoiceIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
        : [];
      if (payload && customerId > 0 && (invoiceId > 0 || invoiceIds.length > 0 || payload.scope === 'billing_lookup')) {
        const tokenInvoiceIds = invoiceId > 0 ? [invoiceId] : invoiceIds;
        const tokenInvoices = tokenInvoiceIds
          .map((id) => billingSvc.getInvoiceById(id))
          .filter(Boolean)
          .filter((invoice) => Number(invoice.customer_id || 0) === customerId);
        if (tokenInvoices.length === tokenInvoiceIds.length) {
          customer = customerSvc.getCustomerById(customerId);
          if (customer) {
            const lookup = resolveCustomerLookup(customer, payload.lookup);
            invoices = billingSvc.getInvoicesByAny(lookup) || [];
            tokenInvoices.forEach((invoice) => {
              if (!invoices.some((item) => Number(item?.id || 0) === Number(invoice.id))) {
                invoices.unshift(invoice);
              }
            });
            const rawUnpaidInvoices = invoices.filter(isUnpaidInvoice);
            const recoveryTarget = typeof billingSvc.resolvePrepaidRecoveryPaymentTarget === 'function'
              ? billingSvc.resolvePrepaidRecoveryPaymentTarget(
                  customer.id,
                  rawUnpaidInvoices.map((invoice) => invoice.id),
                  new Date(),
                  { actorName: 'Portal Cek Tagihan' }
                )
              : { applies: false, invoices: rawUnpaidInvoices };
            if (recoveryTarget.applies && recoveryTarget.invoices.length) {
              recoveryTarget.invoices.forEach((invoice) => {
                if (!invoices.some((item) => Number(item?.id || 0) === Number(invoice.id))) {
                  invoices.unshift(invoice);
                }
              });
            }
            invoices = decorateInvoicesForPublic(invoices, customer);
            unpaidInvoices = recoveryTarget.applies
              ? decorateInvoicesForPublic(recoveryTarget.invoices, customer)
              : invoices.filter(isUnpaidInvoice);
            const paymentTokens = buildInvoicePaymentTokens(unpaidInvoices, customer, lookup, secret);
            invoiceTokens = paymentTokens.invoiceTokens;
            bulkToken = paymentTokens.bulkToken;
          }
        }
      }
      if (!customer && !error) {
        matches = [];
        tokenError = 'Link tagihan tidak valid atau sudah kadaluarsa.';
      }
    }

    if (!customer && query) {
      customer = findCustomerForPublicBilling(query);
      if (customer) {
        const lookup = resolveCustomerLookup(customer, query);
        const token = signPublicToken({
          scope: 'billing_lookup',
          customerId: Number(customer.id),
          lookup,
          exp: Date.now() + 15 * 60 * 1000
        }, secret);
        return res.redirect(`/customer/check-billing?t=${encodeURIComponent(token)}`);
      } else {
        matches = [];
      }
    }

    const paidInvoices = invoices
      .filter((invoice) => String(invoice?.status || '').toLowerCase() === 'paid')
      .sort((a, b) => new Date(b.paid_at || 0).getTime() - new Date(a.paid_at || 0).getTime())
      .slice(0, 6);
    const paidReceiptTokens = paidInvoices.reduce((acc, invoice) => {
      acc[String(invoice.id)] = signPublicToken({
        invoiceId: Number(invoice.id),
        customerId: Number(invoice.customer_id),
        lookup: resolveCustomerLookup(customer || {}, ''),
        exp: Date.now() + 15 * 60 * 1000
      }, secret);
      return acc;
    }, {});
    const latestAttempt = customer && paymentAttemptSvc
      ? paymentAttemptSvc.getLatestAttemptForCustomer(customer.id)
      : null;

    res.render('public_check_billing', {
      settings,
      query,
      customer,
      invoices,
      unpaidInvoices,
      paidInvoices,
      paidReceiptTokens,
      invoiceTokens,
      bulkToken,
      matches,
      paymentChannels,
      accessToken: publicToken,
      latestAttempt: paymentAttemptSvc ? paymentAttemptSvc.getPublicState(latestAttempt) : null,
      publicCustomer: customer ? {
        id: Number(customer.id),
        code: String(customer.customer_code || customer.id || ''),
        name: maskName(customer.name),
        phone: maskPhone(customer.phone),
        packageName: String(customer.package_name || '-'),
        status: String(customer.status || 'active').toLowerCase()
      } : null,
      error: error || tokenError || null,
      info
    });
  });
}

module.exports = { registerPublicPortalRoutes };
