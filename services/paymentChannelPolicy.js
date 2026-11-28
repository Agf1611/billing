'use strict';

// Reports and detail rows must use the same, exclusive source classification.
// A generated unique code alone does not prove that an invoice was paid by bank.
const BANK_ACTORS = ['transfer', 'bank', 'bri', 'brimo', 'qris static', 'qris statis', 'qris'];
const GATEWAY_ACTORS = ['doku', 'tripay', 'midtrans', 'xendit', 'duitku', 'online', 'payment gateway'];
function classifyInvoice(row = {}) {
  const actor = String(row.paid_by_name || row.paidByName || '').trim().toLowerCase();
  if (actor.startsWith('agent ')) return 'partner';
  const channel = String(row.payment_channel || '').trim().toLowerCase();
  if (['cash', 'bank_transfer', 'payment_gateway'].includes(channel)) return channel;
  if (['bank', 'transfer'].includes(channel)) return 'bank_transfer';
  const code = String(row.financial_account_code || '').toUpperCase();
  if (code === 'CASH_OFFICE') return 'cash';
  if (code.startsWith('BANK_')) return 'bank_transfer';
  if (code === 'PAYMENT_BALANCE' || code.startsWith('GATEWAY_')) return 'payment_gateway';
  if (['doku', 'tripay'].includes(String(row.payment_provider || '').toLowerCase())) return 'payment_gateway';
  if (BANK_ACTORS.some((word) => actor.includes(word))) return 'bank_transfer';
  if (GATEWAY_ACTORS.some((word) => actor.includes(word)) || /webhook/i.test(row.notes || '')) return 'payment_gateway';
  return 'cash';
}
function invoiceChannelSql(alias = 'i') {
  if (!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new Error('Invalid invoice alias');
  const actor = `LOWER(TRIM(COALESCE(${alias}.paid_by_name,'')))`;
  const channel = `LOWER(TRIM(COALESCE(${alias}.payment_channel,'')))`;
  const account = `(SELECT UPPER(code) FROM financial_accounts WHERE id=${alias}.financial_account_id)`;
  const contains = (words) => words.map((word) => `INSTR(${actor}, '${word}') > 0`).join(' OR ');
  return `(CASE WHEN ${actor} LIKE 'agent %' THEN 'partner'
    WHEN ${channel} IN ('cash','bank_transfer','payment_gateway') THEN ${channel}
    WHEN ${channel} IN ('bank','transfer') THEN 'bank_transfer'
    WHEN ${account} = 'CASH_OFFICE' THEN 'cash'
    WHEN ${account} GLOB 'BANK_*' THEN 'bank_transfer'
    WHEN ${account} = 'PAYMENT_BALANCE' OR ${account} GLOB 'GATEWAY_*' THEN 'payment_gateway'
    WHEN LOWER(COALESCE(${alias}.payment_provider,'')) IN ('doku','tripay') THEN 'payment_gateway'
    WHEN ${contains(BANK_ACTORS)} THEN 'bank_transfer'
    WHEN ${contains(GATEWAY_ACTORS)} OR LOWER(COALESCE(${alias}.notes,'')) LIKE '%webhook%' THEN 'payment_gateway'
    ELSE 'cash' END)`;
}
module.exports = { classifyInvoice, invoiceChannelSql };
