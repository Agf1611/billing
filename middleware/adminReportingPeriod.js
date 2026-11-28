// Periode laporan hanya mengatur pembacaan data; tanggal transaksi tetap milik transaksi.
function validPeriod(month, year) {
  return /^(?:[1-9]|1[0-2])$/.test(String(month)) && /^20\d{2}$/.test(String(year));
}

function currentPeriod(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: 'numeric' }).formatToParts(now);
  return { month: Number(parts.find(p => p.type === 'month').value), year: Number(parts.find(p => p.type === 'year').value) };
}

function periodFormat(path) {
  // ponytail: rute laporan dipetakan eksplisit; tambahkan pemetaan saat ada laporan baru.
  if (/^\/(?:agents\/reports|api\/vouchers\/monthly-report|vouchers)\/?$/.test(path)) return 'month';
  if (/^\/technician-payroll(?:\/export\.csv)?\/?$/.test(path)) return 'period_month';
  if (/^\/(?:sales|sales-incentives)\/?$/.test(path)) return 'range';
  if (/^\/api\/customers\/[^/]+\/(?:paid-months|billing-year|detail)\/?$/.test(path)) return 'year';
  if (/^\/(?:billing|customers|reports(?:\/export-paid)?|bookkeeping(?:\/new|\/export|\/[^/]+\/edit)?|inventory\/export|cashiers\/reports)\/?$/.test(path) || path === '/') return 'numeric';
  return '';
}

function safeReturn(value) {
  if (typeof value !== 'string' || !/^\/admin(?:[/?#]|$)/.test(value) || /[\\\x00-\x20]/.test(value)) return new URL('https://period.invalid/admin');
  const url = new URL(value, 'https://period.invalid');
  return url.origin === 'https://period.invalid' && /^\/admin(?:\/|$)/.test(url.pathname)
    ? url : new URL('https://period.invalid/admin');
}

function reportingPeriod(req, res, next) {
  if (!req.session?.isAdmin && !req.session?.isCashier) {
    if (req.path === '/reporting-period') return res.status(401).send('Silakan masuk kembali.');
    return next();
  }
  const today = currentPeriod();
  let period = validPeriod(req.session.reportingPeriod?.month, req.session.reportingPeriod?.year)
    ? req.session.reportingPeriod : today;
  if (req.path === '/reporting-period' && req.method === 'POST') {
    const input = req.body?.reset === 'current' ? today : req.body || {};
    if (!validPeriod(input.month, input.year)) return res.status(400).send('Bulan atau tahun tidak valid.');
    req.session.reportingPeriod = { month: Number(input.month), year: Number(input.year) };
    const target = safeReturn(req.body?.return_to);
    for (const key of ['month', 'year', 'period_month', 'page']) target.searchParams.delete(key);
    if (/^\/admin\/sales(?:\/|$)/.test(target.pathname)) target.searchParams.delete('range');
    const location = target.pathname + target.search + target.hash;
    return req.session.save(error => error ? next(error) : res.redirect(303, location));
  }
  const format = periodFormat(req.path);
  if (req.method === 'GET' && format) {
    const query = req.query;
    // Only an explicit page filter changes the shared preference. Background APIs/exports do not.
    if (!req.path.startsWith('/api/') && !/\/export/.test(req.path)) {
      let month = query.month, year = query.year ?? period.year;
      if (format !== 'numeric' && format !== 'year') {
        const value = query[format];
        if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(String(value))) [year, month] = String(value).split('-').map(Number);
        else month = undefined;
      }
      if (validPeriod(month, year)) {
        period = { month: Number(month), year: Number(year) };
        req.session.reportingPeriod = period;
      } else if ((query.month === '' || query.month === '0' || month === undefined) && /^20\d{2}$/.test(String(query.year))) {
        period = { ...period, year: Number(query.year) };
        req.session.reportingPeriod = period;
      }
    }
    const ym = `${period.year}-${String(period.month).padStart(2, '0')}`;
    if (format === 'numeric') {
      if (query.month === undefined) query.month = String(period.month);
      if (query.year === undefined) query.year = String(period.year);
    } else if (format === 'year') {
      if (query.year === undefined) query.year = String(period.year);
    } else if (query[format] === undefined) query[format] = ym;
  }
  res.locals.adminReportingPeriod = { ...period, ym: `${period.year}-${String(period.month).padStart(2, '0')}`, current: today };
  res.locals.adminReportingReturn = req.originalUrl;
  next();
}

module.exports = { reportingPeriod, currentPeriod, periodFormat, safeReturn };
