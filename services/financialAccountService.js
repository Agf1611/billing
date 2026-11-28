'use strict';

const db = require('../config/database');

const CHANNELS = [
  { value: 'cash', label: 'Tunai' },
  { value: 'bank_transfer', label: 'Transfer Bank / QRIS Statis' },
  { value: 'payment_gateway', label: 'Payment Gateway' }
];

const GATEWAY_PROVIDERS = [
  { value: 'doku', label: 'DOKU' },
  { value: 'tripay', label: 'Tripay' }
];

function normalizeDate(value, fallback = '') {
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (fallback) return fallback;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function normalizePositiveAmount(value, field = 'Nominal') {
  const amount = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`${field} wajib lebih dari 0.`);
  return amount;
}

function getAccountById(id, { activeOnly = false } = {}) {
  const accountId = Number(id || 0);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return null;
  return db.prepare(`
    SELECT * FROM financial_accounts
    WHERE id = ? ${activeOnly ? 'AND is_active = 1' : ''}
    LIMIT 1
  `).get(accountId) || null;
}

function listAccounts({ activeOnly = true } = {}) {
  return db.prepare(`
    SELECT * FROM financial_accounts
    ${activeOnly ? 'WHERE is_active = 1' : ''}
    ORDER BY sort_order ASC, name COLLATE NOCASE ASC, id ASC
  `).all().map((row) => ({
    ...row,
    id: Number(row.id || 0),
    opening_balance: Number(row.opening_balance || 0),
    is_active: Number(row.is_active || 0)
  }));
}

function resolveAccountId(value, { required = false } = {}) {
  const id = Number(value || 0);
  if (!Number.isSafeInteger(id) || id <= 0) {
    if (required) throw new Error('Pilih sumber atau tujuan uang.');
    return null;
  }
  const row = getAccountById(id, { activeOnly: true });
  if (!row) throw new Error('Akun keuangan tidak ditemukan atau sudah nonaktif.');
  return Number(row.id);
}

function normalizeChannel(channel = '', provider = '') {
  const providerValue = String(provider || '').trim().toLowerCase();
  const raw = String(channel || '').trim().toLowerCase();
  if (['cash', 'bank_transfer', 'payment_gateway', 'other'].includes(raw)) return raw;
  if (['transfer', 'bank'].includes(raw)) return 'bank_transfer';
  if (providerValue) return 'payment_gateway';
  if (['qris', 'ewallet'].includes(raw)) return 'payment_gateway';
  return raw || 'cash';
}

function normalizeProvider(provider = '', paidByName = '') {
  const raw = `${provider || ''} ${paidByName || ''}`.trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('doku')) return 'doku';
  if (raw.includes('tripay')) return 'tripay';
  if (raw.includes('qris')) return 'qris';
  if (String(provider || '').trim()) return 'other';
  return '';
}

function getAccountByCode(code, { activeOnly = true } = {}) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!normalized) return null;
  return db.prepare(`
    SELECT * FROM financial_accounts
    WHERE UPPER(code) = ? ${activeOnly ? 'AND is_active = 1' : ''}
    LIMIT 1
  `).get(normalized) || null;
}

function requireAccountByCode(code, label) {
  const account = getAccountByCode(code, { activeOnly: true });
  if (!account) throw new Error(`${label || 'Akun tujuan'} belum tersedia atau tidak aktif.`);
  return account;
}

function channelForAccount(account) {
  const code = String(account?.code || '').toUpperCase();
  if (code === 'CASH_OFFICE') return 'cash';
  if (code.startsWith('BANK_')) return 'bank_transfer';
  if (code === 'PAYMENT_BALANCE' || code.startsWith('GATEWAY_')) return 'payment_gateway';
  throw new Error('Jenis sumber uang belum dikenali.');
}

function resolvePaymentDestination(data = {}) {
  let provider = normalizeProvider(data.payment_provider, data.paid_by_name);
  let channel = normalizeChannel(data.payment_channel, provider);
  const explicitChannel = String(data.payment_channel || '').trim().toLowerCase();
  const staffCash = !explicitChannel && !provider
    && ['technician', 'cashier', 'collector', 'sales'].includes(String(data.actor?.type || '').trim().toLowerCase());
  if (staffCash) channel = 'cash';

  // Kode unik yang pernah dibuat bukan bukti pembayaran transfer. Pelunasan
  // tunai eksplisit/petugas harus tetap menjadi pegangan petugas sampai disetor.
  const bankPaymentName = /^(transfer|bank|bri|brimo|qris)(\b|[\s/_-])/i.test(String(data.paid_by_name || '').trim());
  if (!staffCash && !explicitChannel && (provider === 'qris' || bankPaymentName) && !['doku', 'tripay'].includes(provider)) {
    channel = 'bank_transfer';
    provider = '';
  }

  let account;
  if (channel === 'cash') {
    account = requireAccountByCode('CASH_OFFICE', 'Kas Tunai');
    provider = '';
  } else if (channel === 'bank_transfer') {
    account = requireAccountByCode('BANK_MAIN', 'Saldo Bank');
    provider = '';
  } else if (channel === 'payment_gateway') {
    if (['doku', 'tripay'].includes(provider)) {
      account = requireAccountByCode('PAYMENT_BALANCE', 'Saldo Payment');
    }
    else throw new Error('Pilih provider payment gateway DOKU atau Tripay.');
  } else {
    throw new Error('Cara pembayaran tidak dikenali.');
  }

  return {
    financial_account_id: Number(account.id),
    financial_account_name: account.name,
    payment_channel: channel,
    payment_provider: provider
  };
}

function updateOpeningBalance(id, data = {}) {
  const account = getAccountById(id);
  if (!account) throw new Error('Akun keuangan tidak ditemukan.');
  const balance = Number.parseInt(data.opening_balance, 10);
  if (!Number.isSafeInteger(balance) || balance < 0) throw new Error('Saldo awal harus angka nol atau lebih.');
  const openingDate = normalizeDate(data.opening_date);
  const accountNumber = String(data.account_number || account.account_number || '').trim().slice(0, 80);
  return db.prepare(`
    UPDATE financial_accounts
    SET opening_balance = ?, opening_date = ?, account_number = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(balance, openingDate, accountNumber, account.id);
}

function createTransfer(data = {}, actor = {}) {
  const fromId = resolveAccountId(data.from_account_id, { required: true });
  const toId = resolveAccountId(data.to_account_id, { required: true });
  if (fromId === toId) throw new Error('Akun asal dan tujuan harus berbeda.');
  const amount = normalizePositiveAmount(data.amount);
  const transferDate = normalizeDate(data.transfer_date);
  const fromBalance = getAccountBalances().find((row) => row.id === fromId);
  if (!fromBalance || Number(fromBalance.currentBalance || 0) < amount) {
    throw new Error(`Saldo ${fromBalance?.name || 'akun asal'} tidak cukup.`);
  }
  return db.prepare(`
    INSERT INTO financial_account_transfers (
      transfer_date, from_account_id, to_account_id, amount, reference, notes,
      created_by_role, created_by_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    transferDate,
    fromId,
    toId,
    amount,
    String(data.reference || '').trim().slice(0, 120),
    String(data.notes || '').trim().slice(0, 500),
    String(actor.role || actor.type || 'admin').trim(),
    String(actor.name || 'Admin').trim()
  );
}

function getAccountBalances({ month = '', year = '', asOf = '' } = {}) {
  if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error('Tanggal saldo tidak valid.');
  const through = (column) => asOf ? ` AND date(${column}) <= date(?)` : '';
  const throughParams = asOf ? [asOf] : [];
  const accounts = listAccounts({ activeOnly: true });
  const rows = [];
  for (const account of accounts) {
    const periodParams = [account.id];
    let periodFilter = '';
    const yearNum = Number.parseInt(year, 10);
    const monthNum = Number.parseInt(month, 10);
    if (Number.isSafeInteger(yearNum) && yearNum > 2000) {
      periodFilter += " AND CAST(strftime('%Y', entry_date) AS INTEGER) = ?";
      periodParams.push(yearNum);
    }
    if (Number.isSafeInteger(monthNum) && monthNum >= 1 && monthNum <= 12) {
      periodFilter += " AND CAST(strftime('%m', entry_date) AS INTEGER) = ?";
      periodParams.push(monthNum);
    }
    const period = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END), 0) AS income,
        COALESCE(SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0) AS expense,
        COUNT(*) AS transaction_count
      FROM bookkeeping_entries
      WHERE financial_account_id = ?
        AND COALESCE(status, 'posted') = 'posted'
        AND (type='expense' OR LOWER(COALESCE(holder_role, '')) NOT IN ('cashier', 'technician', 'collector', 'sales', 'agent'))
        ${periodFilter}${through('entry_date')}
    `).get(...periodParams, ...throughParams);

    const cumulative = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END), 0) AS income,
        COALESCE(SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0) AS expense
      FROM bookkeeping_entries
      WHERE financial_account_id = ?
        AND COALESCE(status, 'posted') = 'posted'
        AND (type='expense' OR LOWER(COALESCE(holder_role, '')) NOT IN ('cashier', 'technician', 'collector', 'sales', 'agent'))
        AND date(entry_date) >= date(?)${through('entry_date')}
    `).get(account.id, account.opening_date, ...throughParams);
    const transfers = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN to_account_id=? THEN amount ELSE 0 END), 0) AS incoming,
        COALESCE(SUM(CASE WHEN from_account_id=? THEN amount ELSE 0 END), 0) AS outgoing
      FROM financial_account_transfers
      WHERE (to_account_id=? OR from_account_id=?)
        AND date(transfer_date) >= date(?)${through('transfer_date')}
    `).get(account.id, account.id, account.id, account.id, account.opening_date, ...throughParams);
    // Financial-account attribution records the intended destination. Staff-held
    // money reaches the office/bank only when a settlement is accepted. Keep
    // these movements outside income so internal deposits do not inflate profit.
    const settlementRole = account.code === 'CASH_OFFICE' ? 'admin' : account.code === 'BANK_MAIN' ? 'bank' : '';
    const settlements = settlementRole ? db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN to_role=? THEN amount ELSE 0 END), 0) AS incoming,
        COALESCE(SUM(CASE WHEN from_role=? THEN amount ELSE 0 END), 0) AS outgoing
      FROM cash_settlements
      WHERE (to_role=? OR from_role=?)
        AND COALESCE(reporting_scope, 'operational') = 'operational'
        AND date(settlement_date) >= date(?)${through('settlement_date')}
    `).get(settlementRole, settlementRole, settlementRole, settlementRole, account.opening_date, ...throughParams)
      : { incoming: 0, outgoing: 0 };
    const currentBalance = Number(account.opening_balance || 0)
      + Number(cumulative.income || 0)
      + Number(transfers.incoming || 0)
      + Number(settlements.incoming || 0)
      - Number(cumulative.expense || 0)
      - Number(transfers.outgoing || 0)
      - Number(settlements.outgoing || 0);
    rows.push({
      ...account,
      periodIncome: Number(period.income || 0),
      periodExpense: Number(period.expense || 0),
      periodTransactionCount: Number(period.transaction_count || 0),
      transferIn: Number(transfers.incoming || 0),
      transferOut: Number(transfers.outgoing || 0),
      settlementIn: Number(settlements.incoming || 0),
      settlementOut: Number(settlements.outgoing || 0),
      currentBalance,
      needsReconciliation: currentBalance < 0
    });
  }
  return rows;
}

function listTransfers({ month = '', year = '', limit = 100 } = {}) {
  const params = [];
  let where = 'WHERE 1=1';
  const yearNum = Number.parseInt(year, 10);
  const monthNum = Number.parseInt(month, 10);
  if (Number.isSafeInteger(yearNum) && yearNum > 2000) {
    where += " AND CAST(strftime('%Y', t.transfer_date) AS INTEGER) = ?";
    params.push(yearNum);
  }
  if (Number.isSafeInteger(monthNum) && monthNum >= 1 && monthNum <= 12) {
    where += " AND CAST(strftime('%m', t.transfer_date) AS INTEGER) = ?";
    params.push(monthNum);
  }
  const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 100, 1000));
  return db.prepare(`
    SELECT t.*, f.name AS from_account_name, a.name AS to_account_name
    FROM financial_account_transfers t
    JOIN financial_accounts f ON f.id=t.from_account_id
    JOIN financial_accounts a ON a.id=t.to_account_id
    ${where}
    ORDER BY date(t.transfer_date) DESC, t.id DESC
    LIMIT ${safeLimit}
  `).all(...params);
}

function listUnassignedEntries({ month = '', year = '', limit = 100 } = {}) {
  const params = [];
  let where = `WHERE COALESCE(b.status, 'posted')='posted'
    AND b.financial_account_id IS NULL
    AND COALESCE(b.holder_role, 'unassigned') NOT IN ('cashier', 'technician', 'collector', 'sales', 'agent')`;
  const yearNum = Number.parseInt(year, 10);
  const monthNum = Number.parseInt(month, 10);
  if (Number.isSafeInteger(yearNum) && yearNum > 2000) {
    where += " AND CAST(strftime('%Y', b.entry_date) AS INTEGER) = ?";
    params.push(yearNum);
  }
  if (Number.isSafeInteger(monthNum) && monthNum >= 1 && monthNum <= 12) {
    where += " AND CAST(strftime('%m', b.entry_date) AS INTEGER) = ?";
    params.push(monthNum);
  }
  const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 100, 1000));
  return db.prepare(`
    SELECT b.id, b.entry_date, b.type, b.category, b.description, b.amount,
           b.source_type, b.created_by_name, b.payment_channel, b.payment_provider
    FROM bookkeeping_entries b
    ${where}
    ORDER BY date(b.entry_date) DESC, b.id DESC
    LIMIT ${safeLimit}
  `).all(...params);
}

function assignEntryAccount(entryId, accountId) {
  const id = Number(entryId || 0);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Transaksi tidak valid.');
  const account = getAccountById(resolveAccountId(accountId, { required: true }), { activeOnly: true });
  const entry = db.prepare(`
    SELECT id, invoice_id, financial_account_id, type, entry_date, status, payment_channel, payment_provider
    FROM bookkeeping_entries
    WHERE id=?
  `).get(id);
  if (!entry || String(entry.status || 'posted') !== 'posted') throw new Error('Transaksi tidak ditemukan atau sudah dibatalkan.');
  if (String(entry.entry_date || '') < String(account.opening_date || '')) {
    throw new Error(`Transaksi sebelum tanggal saldo awal ${account.opening_date} tidak boleh mengubah saldo berjalan.`);
  }
  const channel = channelForAccount(account);
  const provider = channel === 'payment_gateway' ? normalizeProvider(entry.payment_provider) : '';
  if (channel === 'payment_gateway' && !['doku', 'tripay'].includes(provider)) {
    throw new Error('Provider gateway belum jelas. Periksa bukti pembayaran sebelum memilih Saldo Payment.');
  }
  const hasSettlement = db.prepare(`SELECT 1 FROM cash_settlement_request_items WHERE bookkeeping_entry_id=?
    UNION ALL SELECT 1 FROM cash_settlement_reconciliation_items WHERE bookkeeping_entry_id=? LIMIT 1`).get(id, id);
  if (hasSettlement) throw new Error('Transaksi sudah terkait setoran petugas. Koreksi melalui rekonsiliasi setoran agar riwayat uang tetap utuh.');
  const method = channel === 'cash' ? 'cash' : channel === 'bank_transfer' ? 'transfer' : 'qris';
  return db.transaction(() => {
    const result = db.prepare(`
      UPDATE bookkeeping_entries
      SET financial_account_id=?, holder_role='account', holder_entity_id=?, holder_label=?,
          payment_channel=?, payment_provider=?, payment_method=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=?
    `).run(account.id, account.id, account.name, channel, provider, method, id);

    const invoiceId = Number(entry.invoice_id || 0);
    if (Number.isSafeInteger(invoiceId) && invoiceId > 0) {
      db.prepare(`
        UPDATE invoices
        SET financial_account_id=?,
            payment_channel=?, payment_provider=?
        WHERE id=?
      `).run(
        account.id,
        channel,
        provider,
        invoiceId
      );
    }

    return result;
  })();
}

function getChannels() { return CHANNELS.map((row) => ({ ...row })); }
function getGatewayProviders() { return GATEWAY_PROVIDERS.map((row) => ({ ...row })); }

module.exports = {
  getChannels,
  getGatewayProviders,
  normalizeChannel,
  normalizeProvider,
  channelForAccount,
  resolvePaymentDestination,
  getAccountById,
  getAccountByCode,
  listAccounts,
  resolveAccountId,
  updateOpeningBalance,
  createTransfer,
  getAccountBalances,
  listTransfers,
  listUnassignedEntries,
  assignEntryAccount
};
