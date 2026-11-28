module.exports = {
  id: '20261119_001_public_voucher_static_qris',
  description: 'Nominal unik dan pencocokan pembayaran QRIS cadangan voucher',
  sql: `
    ALTER TABLE public_voucher_orders ADD COLUMN qris_pay_amount INTEGER;
    ALTER TABLE public_voucher_orders ADD COLUMN qris_unique_code INTEGER;
    ALTER TABLE public_voucher_orders ADD COLUMN qris_payload TEXT;
    ALTER TABLE webhook_payment_notifs ADD COLUMN matched_voucher_order_id INTEGER;
    CREATE INDEX idx_public_voucher_qris_amount ON public_voucher_orders(qris_pay_amount,status);
  `
};
