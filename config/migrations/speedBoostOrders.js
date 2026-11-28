module.exports = {
  id: '20261102_001_speed_boost_orders',
  description: 'Pesanan boost pelanggan, pembayaran idempoten dan pemulihan profil',
  sql: `
    CREATE TABLE IF NOT EXISTS customer_speed_boost_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      package_id INTEGER NOT NULL,
      router_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      hours INTEGER NOT NULL CHECK(hours IN (24,48,72)),
      amount INTEGER NOT NULL,
      pay_amount INTEGER NOT NULL,
      unique_code INTEGER NOT NULL,
      qris_payload TEXT NOT NULL,
      financial_account_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TEXT NOT NULL,
      paid_at TEXT,
      paid_notif_id INTEGER UNIQUE,
      started_at TEXT,
      ends_at TEXT,
      snapshot_json TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_boost_one_open_customer
      ON customer_speed_boost_orders(customer_id)
      WHERE status IN ('pending','paid','provisioning','verifying','active','restoring','review');
    CREATE INDEX IF NOT EXISTS idx_boost_payment ON customer_speed_boost_orders(pay_amount,status);
    ALTER TABLE webhook_payment_notifs ADD COLUMN matched_speed_boost_id INTEGER;
  `
};
