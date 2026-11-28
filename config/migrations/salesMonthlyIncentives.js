module.exports = {
  id: '20261114_001_sales_monthly_incentives',
  description: 'Komisi sales per pelanggan per periode tagihan lunas',
  sql: `
    ALTER TABLE customers ADD COLUMN incentive_cycle TEXT NOT NULL DEFAULT 'once'
      CHECK(incentive_cycle IN ('once','monthly'));
    ALTER TABLE customers ADD COLUMN incentive_start_period TEXT NOT NULL DEFAULT '';

    CREATE TABLE sales_incentives_monthly_upgrade (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
      sales_name_snapshot TEXT NOT NULL DEFAULT '',
      incentive_mode TEXT NOT NULL,
      incentive_value REAL NOT NULL DEFAULT 0,
      package_price_snapshot INTEGER NOT NULL DEFAULT 0,
      amount INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'waiting_first_payment',
      earned_invoice_id INTEGER UNIQUE REFERENCES invoices(id) ON DELETE SET NULL,
      earned_at DATETIME,
      paid_at DATETIME,
      payment_method TEXT NOT NULL DEFAULT '',
      payment_reference TEXT NOT NULL DEFAULT '',
      payment_note TEXT NOT NULL DEFAULT '',
      payment_proof_url TEXT NOT NULL DEFAULT '',
      bookkeeping_entry_id INTEGER REFERENCES bookkeeping_entries(id) ON DELETE SET NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME,
      commission_period TEXT NOT NULL DEFAULT '',
      UNIQUE(customer_id, commission_period)
    );
    INSERT INTO sales_incentives_monthly_upgrade
      (id,customer_id,sales_id,sales_name_snapshot,incentive_mode,incentive_value,
       package_price_snapshot,amount,status,earned_invoice_id,earned_at,paid_at,
       payment_method,payment_reference,payment_note,payment_proof_url,bookkeeping_entry_id,created_at,updated_at)
    SELECT id,customer_id,sales_id,sales_name_snapshot,incentive_mode,incentive_value,
       package_price_snapshot,amount,status,earned_invoice_id,earned_at,paid_at,
       payment_method,payment_reference,payment_note,payment_proof_url,bookkeeping_entry_id,created_at,updated_at
    FROM sales_incentives;
    DROP TABLE sales_incentives;
    ALTER TABLE sales_incentives_monthly_upgrade RENAME TO sales_incentives;
    CREATE INDEX idx_sales_incentives_status ON sales_incentives(status,sales_id,created_at);
  `
};
