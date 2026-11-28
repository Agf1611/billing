module.exports = {
  id: '20261105_001_public_voucher_fulfillment',
  description: 'Antrean penerbitan voucher berbayar dengan lease dan retry persisten',
  sql: `CREATE TABLE IF NOT EXISTS public_voucher_fulfillment_jobs (
    order_id INTEGER PRIMARY KEY REFERENCES public_voucher_orders(id),
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    lock_token TEXT,
    locked_at TEXT,
    last_error TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_public_voucher_fulfillment_due
    ON public_voucher_fulfillment_jobs(status, next_attempt_at);`
};
