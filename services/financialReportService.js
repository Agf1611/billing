const db = require('../config/database');

function normalizeYear(value) {
  const year = parseInt(value, 10);
  return Number.isFinite(year) && year >= 2000 && year <= 2200
    ? year
    : new Date().getFullYear();
}

function normalizeMonth(value) {
  const month = parseInt(value, 10);
  return Number.isFinite(month) && month >= 1 && month <= 12 ? month : 0;
}

function emptyMonth(month) {
  return {
    month,
    customer_payment_count: 0,
    customer_payment_amount: 0,
    direct_payment_count: 0,
    direct_payment_amount: 0,
    agent_invoice_count: 0,
    agent_invoice_amount: 0,
    current_period_count: 0,
    current_period_amount: 0,
    arrears_count: 0,
    arrears_amount: 0,
    advance_count: 0,
    advance_amount: 0,
    other_income_count: 0,
    other_income_amount: 0,
    expense_count: 0,
    expense_amount: 0,
    agent_deposit_count: 0,
    agent_deposit_amount: 0,
    operating_income_amount: 0,
    cash_in_amount: 0,
    operating_net_amount: 0,
    cash_net_amount: 0
  };
}

function numberValue(value) {
  return Number(value || 0) || 0;
}

function mergeRows(monthMap, rows, mapper) {
  for (const row of rows || []) {
    const month = normalizeMonth(row.month);
    if (!month || !monthMap.has(month)) continue;
    Object.assign(monthMap.get(month), mapper(row));
  }
}

function getMonthlyRealization(yearInput) {
  const year = normalizeYear(yearInput);
  const yearText = String(year);
  const monthMap = new Map();
  for (let month = 1; month <= 12; month += 1) monthMap.set(month, emptyMonth(month));

  const paymentRows = db.prepare(`
    SELECT
      CAST(strftime('%m', i.paid_at, '+7 hours') AS INTEGER) AS month,
      COUNT(*) AS customer_payment_count,
      COALESCE(SUM(i.amount), 0) AS customer_payment_amount,
      SUM(CASE WHEN COALESCE(i.paid_by_name, '') NOT LIKE 'Agent %' THEN 1 ELSE 0 END) AS direct_payment_count,
      COALESCE(SUM(CASE WHEN COALESCE(i.paid_by_name, '') NOT LIKE 'Agent %' THEN i.amount ELSE 0 END), 0) AS direct_payment_amount,
      SUM(CASE WHEN COALESCE(i.paid_by_name, '') LIKE 'Agent %' THEN 1 ELSE 0 END) AS agent_invoice_count,
      COALESCE(SUM(CASE WHEN COALESCE(i.paid_by_name, '') LIKE 'Agent %' THEN i.amount ELSE 0 END), 0) AS agent_invoice_amount,
      SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) = CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN 1 ELSE 0 END) AS current_period_count,
      COALESCE(SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) = CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN i.amount ELSE 0 END), 0) AS current_period_amount,
      SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) < CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN 1 ELSE 0 END) AS arrears_count,
      COALESCE(SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) < CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN i.amount ELSE 0 END), 0) AS arrears_amount,
      SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) > CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN 1 ELSE 0 END) AS advance_count,
      COALESCE(SUM(CASE
        WHEN ((i.period_year * 100) + i.period_month) > CAST(strftime('%Y%m', i.paid_at, '+7 hours') AS INTEGER)
        THEN i.amount ELSE 0 END), 0) AS advance_amount
    FROM invoices i
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      AND i.paid_at IS NOT NULL
      AND strftime('%Y', i.paid_at, '+7 hours') = ?
    GROUP BY CAST(strftime('%m', i.paid_at, '+7 hours') AS INTEGER)
  `).all(yearText);

  mergeRows(monthMap, paymentRows, (row) => ({
    customer_payment_count: numberValue(row.customer_payment_count),
    customer_payment_amount: numberValue(row.customer_payment_amount),
    direct_payment_count: numberValue(row.direct_payment_count),
    direct_payment_amount: numberValue(row.direct_payment_amount),
    agent_invoice_count: numberValue(row.agent_invoice_count),
    agent_invoice_amount: numberValue(row.agent_invoice_amount),
    current_period_count: numberValue(row.current_period_count),
    current_period_amount: numberValue(row.current_period_amount),
    arrears_count: numberValue(row.arrears_count),
    arrears_amount: numberValue(row.arrears_amount),
    advance_count: numberValue(row.advance_count),
    advance_amount: numberValue(row.advance_amount)
  }));

  const otherIncomeRows = db.prepare(`
    SELECT
      CAST(strftime('%m', b.entry_date) AS INTEGER) AS month,
      COUNT(*) AS other_income_count,
      COALESCE(SUM(b.amount), 0) AS other_income_amount
    FROM bookkeeping_entries b
    WHERE b.type = 'income'
      AND COALESCE(b.status, 'posted') = 'posted'
      AND COALESCE(b.source_type, '') NOT IN ('invoice', 'agent_topup', 'agent_voucher')
      AND strftime('%Y', b.entry_date) = ?
    GROUP BY CAST(strftime('%m', b.entry_date) AS INTEGER)
  `).all(yearText);

  mergeRows(monthMap, otherIncomeRows, (row) => ({
    other_income_count: numberValue(row.other_income_count),
    other_income_amount: numberValue(row.other_income_amount)
  }));

  const expenseRows = db.prepare(`
    SELECT
      CAST(strftime('%m', b.entry_date) AS INTEGER) AS month,
      COUNT(*) AS expense_count,
      COALESCE(SUM(b.amount), 0) AS expense_amount
    FROM bookkeeping_entries b
    WHERE b.type = 'expense'
      AND COALESCE(b.status, 'posted') = 'posted'
      AND strftime('%Y', b.entry_date) = ?
    GROUP BY CAST(strftime('%m', b.entry_date) AS INTEGER)
  `).all(yearText);

  mergeRows(monthMap, expenseRows, (row) => ({
    expense_count: numberValue(row.expense_count),
    expense_amount: numberValue(row.expense_amount)
  }));

  const agentDepositRows = db.prepare(`
    SELECT
      CAST(strftime('%m', a.created_at, '+7 hours') AS INTEGER) AS month,
      COUNT(*) AS agent_deposit_count,
      COALESCE(SUM(a.amount_buy), 0) AS agent_deposit_amount
    FROM agent_transactions a
    WHERE a.type = 'topup'
      AND strftime('%Y', a.created_at, '+7 hours') = ?
    GROUP BY CAST(strftime('%m', a.created_at, '+7 hours') AS INTEGER)
  `).all(yearText);

  mergeRows(monthMap, agentDepositRows, (row) => ({
    agent_deposit_count: numberValue(row.agent_deposit_count),
    agent_deposit_amount: numberValue(row.agent_deposit_amount)
  }));

  return Array.from(monthMap.values()).map((row) => {
    const operatingIncome = row.customer_payment_amount + row.other_income_amount;
    const cashIn = row.direct_payment_amount + row.agent_deposit_amount + row.other_income_amount;
    return {
      ...row,
      operating_income_amount: operatingIncome,
      cash_in_amount: cashIn,
      operating_net_amount: operatingIncome - row.expense_amount,
      cash_net_amount: cashIn - row.expense_amount
    };
  });
}

function sumRealization(rows) {
  const total = emptyMonth(0);
  for (const row of rows || []) {
    for (const key of Object.keys(total)) {
      if (key === 'month') continue;
      total[key] += numberValue(row[key]);
    }
  }
  return total;
}

function getRecentPayments(yearInput, monthInput, limitInput = 10) {
  const year = normalizeYear(yearInput);
  const month = normalizeMonth(monthInput);
  const limit = Math.max(1, Math.min(parseInt(limitInput, 10) || 10, 50));
  const params = [String(year)];
  let monthSql = '';
  if (month) {
    monthSql = "AND strftime('%m', i.paid_at, '+7 hours') = ?";
    params.push(String(month).padStart(2, '0'));
  }
  return db.prepare(`
    SELECT
      i.id,
      i.customer_id,
      i.period_month,
      i.period_year,
      i.amount,
      i.paid_at,
      i.paid_by_name,
      i.payment_gateway,
      c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      AND i.paid_at IS NOT NULL
      AND strftime('%Y', i.paid_at, '+7 hours') = ?
      ${monthSql}
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT ${limit}
  `).all(...params);
}

function getReconciliation(yearInput, monthInput) {
  const year = normalizeYear(yearInput);
  const month = normalizeMonth(monthInput);
  const params = [String(year)];
  let periodSql = '';
  if (month) {
    periodSql = "AND strftime('%m', i.paid_at, '+7 hours') = ?";
    params.push(String(month).padStart(2, '0'));
  }

  const result = db.prepare(`
    SELECT
      COUNT(*) AS paid_count,
      COALESCE(SUM(i.amount), 0) AS paid_amount,
      SUM(CASE WHEN NOT EXISTS (
        SELECT 1 FROM bookkeeping_entries b
        WHERE b.source_type = 'invoice'
          AND b.source_id = i.id
          AND COALESCE(b.status, 'posted') = 'posted'
      ) THEN 1 ELSE 0 END) AS missing_entry_count,
      SUM(CASE WHEN EXISTS (
        SELECT 1 FROM bookkeeping_entries b
        WHERE b.source_type = 'invoice'
          AND b.source_id = i.id
          AND COALESCE(b.status, 'posted') = 'posted'
          AND CAST(b.amount AS INTEGER) != CAST(i.amount AS INTEGER)
      ) THEN 1 ELSE 0 END) AS amount_mismatch_count,
      SUM(CASE WHEN (
        SELECT COUNT(*) FROM bookkeeping_entries b
        WHERE b.source_type = 'invoice'
          AND b.source_id = i.id
          AND COALESCE(b.status, 'posted') = 'posted'
      ) > 1 THEN 1 ELSE 0 END) AS duplicate_entry_count
    FROM invoices i
    WHERE LOWER(COALESCE(i.status, '')) = 'paid'
      AND i.paid_at IS NOT NULL
      AND strftime('%Y', i.paid_at, '+7 hours') = ?
      ${periodSql}
  `).get(...params) || {};

  const reconciliation = {
    paidCount: numberValue(result.paid_count),
    paidAmount: numberValue(result.paid_amount),
    missingEntryCount: numberValue(result.missing_entry_count),
    amountMismatchCount: numberValue(result.amount_mismatch_count),
    duplicateEntryCount: numberValue(result.duplicate_entry_count)
  };
  reconciliation.issueCount = reconciliation.missingEntryCount
    + reconciliation.amountMismatchCount
    + reconciliation.duplicateEntryCount;
  reconciliation.ok = reconciliation.issueCount === 0;
  return reconciliation;
}

function getReport({ year: yearInput, month: monthInput } = {}) {
  const year = normalizeYear(yearInput);
  const month = normalizeMonth(monthInput);
  const monthly = getMonthlyRealization(year);
  const selectedRows = month ? monthly.filter((row) => row.month === month) : monthly;
  return {
    year,
    month,
    monthly,
    realization: sumRealization(selectedRows),
    recentPayments: getRecentPayments(year, month, 10),
    reconciliation: getReconciliation(year, month)
  };
}

module.exports = {
  getMonthlyRealization,
  getRecentPayments,
  getReconciliation,
  getReport
};
