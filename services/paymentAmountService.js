const db = require('../config/database');
const { resolveQrisUniqueCodeRange } = require('./qrisService');

const DEFAULT_QUARANTINE_HOURS = 48;
const OPEN_ATTEMPT_STATUSES = new Set(['pending', 'unknown', 'verifying']);

function normalizeId(value) {
  const id = Number(value || 0);
  return Number.isFinite(id) && id > 0 ? Math.floor(id) : 0;
}

function normalizeInvoiceIds(value) {
  let source = value;
  if (!Array.isArray(source)) {
    try {
      source = JSON.parse(String(value || '[]'));
    } catch (_) {
      source = String(value || '').split(',');
    }
  }
  return [...new Set(source.map(normalizeId).filter(Boolean))].sort((a, b) => a - b);
}

function invoiceOwnerKey(customerId, invoiceIds) {
  const cid = normalizeId(customerId);
  const ids = normalizeInvoiceIds(invoiceIds);
  return cid && ids.length ? `customer:${cid}:invoices:${ids.join(',')}` : '';
}

function agentTopupOwnerKey(orderId) {
  const id = normalizeId(orderId);
  return id ? `agent-topup:${id}` : '';
}

function normalizeExactAmount(value) {
  const amount = Math.round(Number(value || 0) || 0);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function listAmountClaims(exactAmount, { quarantineHours = DEFAULT_QUARANTINE_HOURS } = {}) {
  const exact = normalizeExactAmount(exactAmount);
  if (!exact) return [];
  const hours = Math.max(1, Math.min(168, Number(quarantineHours || DEFAULT_QUARANTINE_HOURS) || DEFAULT_QUARANTINE_HOURS));
  const cutoff = `-${hours} hours`;
  const claims = [];

  const attempts = db.prepare(`
    SELECT id, customer_id, invoice_ids, gateway, status,
           CASE WHEN status IN ('pending','unknown','verifying')
                  AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
                THEN 1 ELSE 0 END AS is_active
    FROM payment_attempts
    WHERE exact_amount = ?
      AND (
        (status IN ('pending','unknown','verifying')
          AND (expires_at IS NULL OR datetime(expires_at) > datetime('now')))
        OR datetime(COALESCE(paid_at, updated_at, created_at)) >= datetime('now', ?)
        OR (expires_at IS NOT NULL AND datetime(expires_at) >= datetime('now', ?))
      )
  `).all(exact, cutoff, cutoff);
  for (const row of attempts) {
    claims.push({
      source: 'attempt',
      id: normalizeId(row.id),
      exactAmount: exact,
      active: Boolean(row.is_active),
      ownerKey: invoiceOwnerKey(row.customer_id, row.invoice_ids),
      row
    });
  }

  const invoices = db.prepare(`
    SELECT id, customer_id, status,
           CASE WHEN lower(status) = 'unpaid' THEN 1 ELSE 0 END AS is_active
    FROM invoices
    WHERE qris_amount_unique = ?
      AND (
        lower(status) = 'unpaid'
        OR datetime(COALESCE(paid_at, qris_assigned_at, created_at)) >= datetime('now', ?)
      )
  `).all(exact, cutoff);
  for (const row of invoices) {
    claims.push({
      source: 'invoice',
      id: normalizeId(row.id),
      exactAmount: exact,
      active: Boolean(row.is_active),
      ownerKey: invoiceOwnerKey(row.customer_id, [row.id]),
      row
    });
  }

  const topups = db.prepare(`
    SELECT id, agent_id, status,
           CASE WHEN status = 'pending'
                  AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
                THEN 1 ELSE 0 END AS is_active
    FROM agent_topup_orders
    WHERE pay_amount = ?
      AND (
        (status = 'pending' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now')))
        OR datetime(COALESCE(paid_at, updated_at, created_at)) >= datetime('now', ?)
        OR (expires_at IS NOT NULL AND datetime(expires_at) >= datetime('now', ?))
      )
  `).all(exact, cutoff, cutoff);
  for (const row of topups) {
    claims.push({
      source: 'agent_topup',
      id: normalizeId(row.id),
      exactAmount: exact,
      active: Boolean(row.is_active),
      ownerKey: agentTopupOwnerKey(row.id),
      row
    });
  }

  const vouchers = db.prepare(`SELECT id,status,
    CASE WHEN status='pending' AND datetime(payment_expires_at)>datetime('now') THEN 1 ELSE 0 END AS is_active
    FROM public_voucher_orders WHERE qris_pay_amount=? AND (
      (status='pending' AND datetime(payment_expires_at)>datetime('now'))
      OR datetime(COALESCE(paid_at,updated_at,created_at))>=datetime('now',?)
      OR datetime(payment_expires_at)>=datetime('now',?))`).all(exact,cutoff,cutoff);
  for (const row of vouchers) claims.push({source:'public_voucher',id:Number(row.id),exactAmount:exact,
    active:Boolean(row.is_active),ownerKey:`public-voucher:${row.id}`,row});

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='customer_speed_boost_orders'").get()) {
    const boosts = db.prepare(`SELECT id,status,
      CASE WHEN status='pending' AND datetime(expires_at)>datetime('now') THEN 1 ELSE 0 END AS is_active
      FROM customer_speed_boost_orders WHERE pay_amount=? AND (
        (status='pending' AND datetime(expires_at)>datetime('now'))
        OR datetime(COALESCE(paid_at,updated_at,created_at))>=datetime('now',?)
        OR datetime(expires_at)>=datetime('now',?))`).all(exact,cutoff,cutoff);
    for (const row of boosts) claims.push({source:'speed_boost',id:Number(row.id),exactAmount:exact,active:Boolean(row.is_active),ownerKey:`speed-boost:${row.id}`,row});
  }
  return claims;
}

function isIgnoredClaim(claim, context = {}) {
  if (!claim) return true;
  if (context.ownerKey && claim.ownerKey && claim.ownerKey === context.ownerKey) return true;
  if (claim.source === 'attempt' && normalizeId(context.excludeAttemptId) === claim.id) return true;
  if (claim.source === 'invoice' && normalizeId(context.excludeInvoiceId) === claim.id) return true;
  if (claim.source === 'agent_topup' && normalizeId(context.excludeAgentTopupId) === claim.id) return true;
  return false;
}

function isAmountAvailable(exactAmount, context = {}) {
  return !listAmountClaims(exactAmount, context).some((claim) => !isIgnoredClaim(claim, context));
}

function allocateUniqueAmount(baseAmount, settings = {}, context = {}) {
  const amount = normalizeExactAmount(baseAmount);
  if (!amount) throw new Error('Nominal dasar pembayaran tidak valid.');
  const range = resolveQrisUniqueCodeRange(settings);
  const minCode = Math.max(1, Number(range.min || 1) || 1);
  const maxCode = Math.max(minCode, Number(range.max || minCode) || minCode);
  const previousCode = Math.max(0, Number(context.excludeCode || 0) || 0);
  const tried = new Set();

  for (let i = 0; i < Math.min(80, (maxCode - minCode + 1) * 2); i += 1) {
    const code = minCode + Math.floor(Math.random() * ((maxCode - minCode) + 1));
    if (tried.has(code) || (code === previousCode && maxCode > minCode)) continue;
    tried.add(code);
    const exactAmount = amount + code;
    if (isAmountAvailable(exactAmount, context)) return { amount, uniqueCode: code, exactAmount };
  }

  for (let code = minCode; code <= maxCode; code += 1) {
    if (code === previousCode && maxCode > minCode) continue;
    const exactAmount = amount + code;
    if (isAmountAvailable(exactAmount, context)) return { amount, uniqueCode: code, exactAmount };
  }
  throw new Error('Nominal unik sedang penuh. Silakan coba kembali beberapa saat lagi.');
}

function groupActiveClaimsByOwner(amounts = []) {
  const groups = new Map();
  for (const rawAmount of Array.isArray(amounts) ? amounts : []) {
    const amount = normalizeExactAmount(rawAmount);
    if (!amount) continue;
    for (const claim of listAmountClaims(amount).filter((item) => item.active)) {
      const key = claim.ownerKey || `${claim.source}:${claim.id}`;
      if (!groups.has(key)) groups.set(key, { ownerKey: key, amounts: new Set(), claims: [] });
      const group = groups.get(key);
      group.amounts.add(amount);
      group.claims.push(claim);
    }
  }
  return [...groups.values()].map((group) => ({
    ...group,
    amounts: [...group.amounts]
  }));
}

function getConflictingAmountClaims(exactAmount, ownerKey) {
  const owner = String(ownerKey || '').trim();
  return listAmountClaims(exactAmount).filter((claim) => !owner || claim.ownerKey !== owner);
}

function shouldTreatNotificationAsDuplicate(duplicateMatch, resolvedMatch = {}) {
  if (!duplicateMatch) return false;

  const priorInvoiceId = normalizeId(duplicateMatch.matched_invoice_id);
  const priorAgentTopupId = normalizeId(duplicateMatch.matched_agent_topup_id);
  const currentAttempt = resolvedMatch && resolvedMatch.attempt;
  const currentInvoice = resolvedMatch && resolvedMatch.invoice;
  const currentAgentTopup = resolvedMatch && resolvedMatch.agentTopup;
  const currentBoost = resolvedMatch && resolvedMatch.speedBoost;
  const currentVoucher = resolvedMatch && resolvedMatch.publicVoucher;
  if (currentVoucher) return normalizeId(duplicateMatch.matched_voucher_order_id) === normalizeId(currentVoucher.id);
  if (currentBoost) return normalizeId(duplicateMatch.matched_speed_boost_id) === normalizeId(currentBoost.id);

  // Without a new active owner, an identical recent callback remains a retry.
  if (!currentAttempt && !currentInvoice && !currentAgentTopup) return true;

  if (currentAttempt) {
    return Boolean(
      priorInvoiceId
      && normalizeInvoiceIds(currentAttempt.invoice_ids).includes(priorInvoiceId)
    );
  }
  if (currentInvoice) {
    return Boolean(priorInvoiceId && normalizeId(currentInvoice.id) === priorInvoiceId);
  }
  if (currentAgentTopup) {
    return Boolean(priorAgentTopupId && normalizeId(currentAgentTopup.id) === priorAgentTopupId);
  }
  return true;
}

function normalizeNotificationIdentity(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function notificationContainsCustomerName(content, customerName) {
  const haystack = normalizeNotificationIdentity(content);
  const needle = normalizeNotificationIdentity(customerName);
  if (!haystack || needle.length < 4) return false;
  const hasSafeBoundaryMatch = (candidate) => {
    let offset = haystack.indexOf(candidate);
    while (offset >= 0) {
      const before = offset > 0 ? haystack[offset - 1] : '';
      const after = offset + candidate.length < haystack.length ? haystack[offset + candidate.length] : '';
      // Mutasi bank sering menempelkan nama tepat setelah nomor rekening, jadi
      // angka boleh menjadi batas nama; huruf tidak boleh agar nama parsial aman.
      if (!/[A-Z]/.test(before) && !/[A-Z]/.test(after)) return true;
      offset = haystack.indexOf(candidate, offset + 1);
    }
    return false;
  };
  if (hasSafeBoundaryMatch(needle)) return true;

  // BRImo dapat memotong nama panjang menjadi dua kata + inisial, misalnya
  // "PIPIH PUJI L" untuk "PIPIH PUJI LESTARI". Hanya izinkan bentuk ini
  // jika dua kata awal cukup khas; hasil akhir tetap harus unik di query invoice.
  const tokens = needle.split(' ').filter(Boolean);
  if (tokens.length >= 3 && `${tokens[0]}${tokens[1]}`.length >= 8) {
    const truncated = `${tokens[0]} ${tokens[1]} ${tokens[2][0]}`;
    if (hasSafeBoundaryMatch(truncated)) return true;
  }
  return false;
}

function findRecentlyPaidInvoiceByNotification(amounts, content, { hours = 48 } = {}) {
  const normalizedAmounts = [...new Set(
    (Array.isArray(amounts) ? amounts : [amounts])
      .map(normalizeExactAmount)
      .filter(Boolean)
  )];
  if (!normalizedAmounts.length || !normalizeNotificationIdentity(content)) {
    return { invoice: null, matches: [] };
  }

  const lookbackHours = Math.max(1, Math.min(168, Number(hours || 48) || 48));
  const placeholders = normalizedAmounts.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT i.id, i.customer_id, i.status, i.amount, i.paid_at,
           i.period_month, i.period_year, c.name AS customer_name,
           c.status AS customer_status
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    WHERE lower(i.status) = 'paid'
      AND i.amount IN (${placeholders})
      AND datetime(i.paid_at) >= datetime('now', ?)
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT 50
  `).all(...normalizedAmounts, `-${lookbackHours} hours`);

  const matches = rows.filter((row) => notificationContainsCustomerName(content, row.customer_name));
  const owners = new Set(matches.map((row) => normalizeId(row.customer_id)).filter(Boolean));
  if (matches.length !== 1 || owners.size !== 1) return { invoice: null, matches };
  return { invoice: matches[0], matches };
}

module.exports = {
  DEFAULT_QUARANTINE_HOURS,
  OPEN_ATTEMPT_STATUSES,
  normalizeInvoiceIds,
  invoiceOwnerKey,
  agentTopupOwnerKey,
  listAmountClaims,
  isAmountAvailable,
  allocateUniqueAmount,
  groupActiveClaimsByOwner,
  getConflictingAmountClaims,
  shouldTreatNotificationAsDuplicate,
  normalizeNotificationIdentity,
  notificationContainsCustomerName,
  findRecentlyPaidInvoiceByNotification
};
