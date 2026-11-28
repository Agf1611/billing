module.exports = [
  require('./publicVoucherStaticQris'),
  require('./publicVoucherFulfillment'),
  require('./securityWatchdog'),
  require('./securityWatchdogProtection'),
  require('./operationalAiReboots'),
  require('./operationalAiActions'),
  require('./operationalAi'),
  require('./speedBoostOrders'),
  {
    id: '20260827_001_reliability_core',
    description: 'Jurnal idempotensi pembayaran dan antrean notifikasi persisten',
    sql: `
      CREATE TABLE IF NOT EXISTS payment_webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        event_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'processing',
        entity_type TEXT DEFAULT '',
        entity_id INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT DEFAULT '',
        processed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(provider, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_status ON payment_webhook_events(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_entity ON payment_webhook_events(entity_type, entity_id);

      CREATE TABLE IF NOT EXISTS notification_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        job_type TEXT NOT NULL,
        recipient TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        dedupe_key TEXT UNIQUE,
        priority INTEGER NOT NULL DEFAULT 5,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        locked_at DATETIME,
        completed_at DATETIME,
        last_error TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_notification_jobs_pending ON notification_jobs(status, run_at, priority, id);
      CREATE INDEX IF NOT EXISTS idx_notification_jobs_created ON notification_jobs(created_at);
    `
  },
  {
    id: '20260827_002_network_integrations',
    description: 'Jurnal sinkron jaringan untuk FreeRADIUS, GenieACS, dan provider akses pelanggan',
    sql: `
      CREATE TABLE IF NOT EXISTS network_sync_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER,
        provider TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        external_key TEXT DEFAULT '',
        message TEXT DEFAULT '',
        payload_json TEXT DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_network_sync_events_customer ON network_sync_events(customer_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_network_sync_events_status ON network_sync_events(status, provider, created_at);
    `
  },
  {
    id: '20260827_003_customer_mobile_app',
    description: 'Token perangkat dan OTP untuk aplikasi Android pelanggan',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_mobile_auth_challenges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        login_id TEXT NOT NULL DEFAULT '',
        otp_hash TEXT NOT NULL,
        device_id TEXT NOT NULL DEFAULT '',
        requested_ip TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at DATETIME NOT NULL,
        consumed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_auth_challenges_customer
        ON customer_mobile_auth_challenges(customer_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_auth_challenges_expiry
        ON customer_mobile_auth_challenges(expires_at, consumed_at);

      CREATE TABLE IF NOT EXISTS customer_mobile_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL DEFAULT '',
        device_name TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT 'android',
        last_seen_at DATETIME,
        expires_at DATETIME NOT NULL,
        revoked_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_tokens_customer
        ON customer_mobile_tokens(customer_id, revoked_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_tokens_device
        ON customer_mobile_tokens(customer_id, device_id, revoked_at);
    `
  },
  {
    id: '20260827_004_customer_mobile_web_bridge',
    description: 'Jembatan sesi sekali pakai untuk WebView aplikasi pelanggan',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_mobile_web_bridges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        mobile_token_id INTEGER NOT NULL REFERENCES customer_mobile_tokens(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL UNIQUE,
        requested_ip TEXT NOT NULL DEFAULT '',
        expires_at DATETIME NOT NULL,
        consumed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_web_bridges_customer
        ON customer_mobile_web_bridges(customer_id, consumed_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_customer_mobile_web_bridges_expiry
        ON customer_mobile_web_bridges(expires_at, consumed_at);
    `
  },
  {
    id: '20260831_001_customer_message_center',
    description: 'Inbox pelanggan per pesan dan jurnal pengiriman Pusat Pesan admin',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_message_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_key TEXT UNIQUE,
        source_type TEXT NOT NULL DEFAULT 'portal',
        source_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'system',
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        target_label TEXT NOT NULL DEFAULT '',
        target_count INTEGER NOT NULL DEFAULT 1,
        action_tab TEXT NOT NULL DEFAULT 'home',
        image_url TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'Sistem',
        status TEXT NOT NULL DEFAULT 'sent',
        inbox_count INTEGER NOT NULL DEFAULT 0,
        push_queued_count INTEGER NOT NULL DEFAULT 0,
        push_sent_count INTEGER NOT NULL DEFAULT 0,
        push_failed_count INTEGER NOT NULL DEFAULT 0,
        whatsapp_queued_count INTEGER NOT NULL DEFAULT 0,
        whatsapp_sent_count INTEGER NOT NULL DEFAULT 0,
        whatsapp_failed_count INTEGER NOT NULL DEFAULT 0,
        withdrawn_at DATETIME,
        withdrawn_by TEXT NOT NULL DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_message_logs_created
        ON customer_message_logs(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_message_logs_status
        ON customer_message_logs(status, kind, created_at DESC);

      ALTER TABLE customer_portal_notifications ADD COLUMN message_log_id INTEGER;
      ALTER TABLE customer_portal_notifications ADD COLUMN read_at DATETIME;
      ALTER TABLE customer_portal_notifications ADD COLUMN deleted_at DATETIME;
      ALTER TABLE customer_portal_notifications ADD COLUMN withdrawn_at DATETIME;
      CREATE INDEX IF NOT EXISTS idx_customer_portal_notifications_inbox
        ON customer_portal_notifications(customer_id, deleted_at, withdrawn_at, read_at, id DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_portal_notifications_message_log
        ON customer_portal_notifications(message_log_id);

      UPDATE customer_portal_notifications
      SET read_at = created_at
      WHERE EXISTS (
        SELECT 1 FROM customers c
        WHERE c.id = customer_portal_notifications.customer_id
          AND c.portal_notifications_seen_at IS NOT NULL
          AND datetime(customer_portal_notifications.created_at) <= datetime(c.portal_notifications_seen_at)
      );

      ALTER TABLE notification_jobs ADD COLUMN message_log_id INTEGER;
      ALTER TABLE notification_jobs ADD COLUMN recipient_count INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX IF NOT EXISTS idx_notification_jobs_message_log
        ON notification_jobs(message_log_id, channel, status);
    `
  },
  {
    id: '20260903_001_customer_payment_attempts',
    description: 'Jurnal percobaan pembayaran pelanggan dan antrean verifikasi transfer manual',
    sql: `
      CREATE TABLE IF NOT EXISTS payment_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        invoice_ids TEXT NOT NULL DEFAULT '[]',
        gateway TEXT NOT NULL DEFAULT '',
        method TEXT NOT NULL DEFAULT '',
        amount INTEGER NOT NULL DEFAULT 0,
        exact_amount INTEGER NOT NULL DEFAULT 0,
        unique_code INTEGER NOT NULL DEFAULT 0,
        order_id TEXT NOT NULL DEFAULT '',
        reference TEXT NOT NULL DEFAULT '',
        payment_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        status_message TEXT NOT NULL DEFAULT '',
        provider_payload TEXT,
        expires_at DATETIME,
        last_checked_at DATETIME,
        paid_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_customer
        ON payment_attempts(customer_id, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_order
        ON payment_attempts(order_id, reference);
      CREATE INDEX IF NOT EXISTS idx_payment_attempts_exact_amount
        ON payment_attempts(exact_amount, status, expires_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_gateway_order
        ON payment_attempts(gateway, order_id)
        WHERE TRIM(order_id) <> '';

      CREATE TABLE IF NOT EXISTS customer_payment_verifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_attempt_id INTEGER NOT NULL REFERENCES payment_attempts(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        request_note TEXT NOT NULL DEFAULT '',
        decided_by_role TEXT NOT NULL DEFAULT '',
        decided_by_name TEXT NOT NULL DEFAULT '',
        decided_note TEXT NOT NULL DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        decided_at DATETIME
      );
      CREATE INDEX IF NOT EXISTS idx_customer_payment_verifications_queue
        ON customer_payment_verifications(status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_payment_verifications_pending
        ON customer_payment_verifications(payment_attempt_id)
        WHERE status = 'pending';
    `
  },
  {
    id: '20260905_001_branding_snapshots',
    description: 'Snapshot identitas operator SICKAS dan penyelenggara ISP pada dokumen pembayaran',
    sql: `
      ALTER TABLE invoices ADD COLUMN branding_snapshot_json TEXT DEFAULT '';
      ALTER TABLE payment_attempts ADD COLUMN branding_snapshot_json TEXT DEFAULT '';
    `
  },
  {
    id: '20260907_001_doku_checkout',
    description: 'DOKU Checkout context, durable callback inbox and settlement exceptions',
    sql: `
      ALTER TABLE payment_attempts ADD COLUMN gateway_context_json TEXT DEFAULT '{}';
      CREATE TABLE payment_callback_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id INTEGER NOT NULL REFERENCES payment_attempts(id),
        event_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        leased_at DATETIME,
        last_error TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME
      );
      CREATE INDEX idx_payment_callback_jobs_queue ON payment_callback_jobs(status, run_at);
      CREATE TABLE payment_settlement_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id INTEGER NOT NULL UNIQUE REFERENCES payment_attempts(id),
        reason TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `
  },
  {
    id: '20260908_001_staff_cash_tracking',
    description: 'Tanggal mulai pelacakan setoran kas petugas per invoice',
    sql: `
      CREATE TABLE IF NOT EXISTS cash_settlement_tracking_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tracking_start_date DATE NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO cash_settlement_tracking_config (id, tracking_start_date)
      VALUES (1, date('now', 'localtime'));
    `
  },
  {
    id: '20260908_002_staff_cash_reconciliation',
    description: 'Pemetaan pembayaran pelanggan terhadap setoran historis petugas tanpa mengubah jurnal kas',
    sql: `
      CREATE TABLE IF NOT EXISTS cash_settlement_reconciliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reconciliation_code TEXT NOT NULL UNIQUE,
        from_role TEXT NOT NULL,
        from_entity_id INTEGER NOT NULL,
        from_label TEXT NOT NULL DEFAULT '',
        total_amount INTEGER NOT NULL DEFAULT 0,
        reconciled_through DATETIME,
        is_complete INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        created_by_role TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS cash_settlement_reconciliation_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reconciliation_id INTEGER NOT NULL REFERENCES cash_settlement_reconciliations(id) ON DELETE CASCADE,
        bookkeeping_entry_id INTEGER NOT NULL REFERENCES bookkeeping_entries(id) ON DELETE RESTRICT,
        invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
        customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
        customer_name_snapshot TEXT NOT NULL DEFAULT '',
        period_month INTEGER,
        period_year INTEGER,
        amount INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(bookkeeping_entry_id)
      );

      CREATE INDEX IF NOT EXISTS idx_cash_reconciliations_source
        ON cash_settlement_reconciliations(from_role, from_entity_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_cash_reconciliation_items_batch
        ON cash_settlement_reconciliation_items(reconciliation_id);
    `
  },
  {
    id: '20260909_001_settlement_reporting_scope',
    description: 'Pisahkan koreksi rekonsiliasi historis dari laporan setoran operasional bulanan',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_cash_settlements_reporting_scope
        ON cash_settlements(reporting_scope, settlement_date);
    `
  },
  {
    id: '20260909_002_technician_monthly_payroll',
    description: 'Gaji pokok bulanan, snapshot slip, dan periode efektif payroll teknisi',
    sql: `
      CREATE TABLE IF NOT EXISTS technician_base_salary_rates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0),
        effective_month TEXT NOT NULL,
        created_by_role TEXT NOT NULL DEFAULT '',
        created_by_id INTEGER,
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(technician_id, effective_month)
      );
      CREATE INDEX IF NOT EXISTS idx_tech_base_salary_effective
        ON technician_base_salary_rates(technician_id, effective_month DESC);

      CREATE TABLE IF NOT EXISTS technician_payroll_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        monthly_start_month TEXT NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO technician_payroll_config (id, monthly_start_month)
      VALUES (1, strftime('%Y-%m', 'now', 'localtime', 'start of month', '+1 month'));

      ALTER TABLE technician_payrolls ADD COLUMN period_type TEXT NOT NULL DEFAULT 'weekly';
      ALTER TABLE technician_payrolls ADD COLUMN base_salary_snapshot INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_tech_payroll_period_type
        ON technician_payrolls(period_type, period_start, period_end);
    `
  },
  {
    id: '20260915_001_customer_commercial_profile',
    description: 'Area layanan, klasifikasi pelanggan, billing pascabayar, perangkat, sales, insentif dan antrean sinkron jaringan',
    sql: `
      CREATE TABLE IF NOT EXISTS service_areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        code TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
      );

      CREATE TABLE IF NOT EXISTS sales_people (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE,
        phone TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
      );
      CREATE INDEX IF NOT EXISTS idx_sales_people_active_name ON sales_people(is_active, name);

      ALTER TABLE customers ADD COLUMN area_id INTEGER REFERENCES service_areas(id) ON DELETE SET NULL;
      ALTER TABLE customers ADD COLUMN customer_type TEXT NOT NULL DEFAULT 'existing';
      ALTER TABLE customers ADD COLUMN billing_type TEXT NOT NULL DEFAULT 'prepaid';
      ALTER TABLE customers ADD COLUMN billing_started_at DATE;
      ALTER TABLE customers ADD COLUMN onu_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN device_serial_number TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN sales_id INTEGER REFERENCES sales_people(id) ON DELETE SET NULL;
      ALTER TABLE customers ADD COLUMN incentive_mode TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE customers ADD COLUMN incentive_value REAL NOT NULL DEFAULT 0;
      ALTER TABLE customers ADD COLUMN dhcp_server TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN network_sync_status TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN network_sync_message TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN network_synced_at DATETIME;
      CREATE INDEX IF NOT EXISTS idx_customers_area ON customers(area_id, status);
      CREATE INDEX IF NOT EXISTS idx_customers_commercial ON customers(customer_type, billing_type, sales_id);

      ALTER TABLE invoices ADD COLUMN billing_type_snapshot TEXT NOT NULL DEFAULT 'prepaid';
      ALTER TABLE invoices ADD COLUMN due_date DATE;
      UPDATE invoices
      SET due_date = printf(
        '%04d-%02d-%02d',
        period_year,
        period_month,
        min(
          max(COALESCE(due_day_snapshot, 10), 1),
          CAST(strftime('%d', date(printf('%04d-%02d-01', period_year, period_month), '+1 month', '-1 day')) AS INTEGER)
        )
      )
      WHERE due_date IS NULL OR TRIM(due_date) = '';
      CREATE INDEX IF NOT EXISTS idx_invoices_due_date ON invoices(status, due_date);
      CREATE INDEX IF NOT EXISTS idx_invoices_billing_snapshot ON invoices(billing_type_snapshot, period_year, period_month);
      CREATE TRIGGER IF NOT EXISTS trg_invoice_billing_snapshot_after_insert
      AFTER INSERT ON invoices
      BEGIN
        UPDATE invoices
        SET billing_type_snapshot = CASE
              WHEN lower(COALESCE((SELECT billing_type FROM customers WHERE id=NEW.customer_id), 'prepaid'))='postpaid'
              THEN 'postpaid' ELSE 'prepaid' END,
            due_date = CASE
              WHEN lower(COALESCE((SELECT billing_type FROM customers WHERE id=NEW.customer_id), 'prepaid'))='postpaid'
              THEN date(
                printf('%04d-%02d-01', NEW.period_year, NEW.period_month),
                '+1 month',
                '+' || (
                  min(
                    max(COALESCE(NEW.due_day_snapshot, (SELECT isolate_day FROM customers WHERE id=NEW.customer_id), 10), 1),
                    CAST(strftime('%d', date(printf('%04d-%02d-01', NEW.period_year, NEW.period_month), '+2 month', '-1 day')) AS INTEGER)
                  ) - 1
                ) || ' day'
              )
              ELSE date(
                printf('%04d-%02d-01', NEW.period_year, NEW.period_month),
                '+' || (
                  min(
                    max(COALESCE(NEW.due_day_snapshot, (SELECT isolate_day FROM customers WHERE id=NEW.customer_id), 10), 1),
                    CAST(strftime('%d', date(printf('%04d-%02d-01', NEW.period_year, NEW.period_month), '+1 month', '-1 day')) AS INTEGER)
                  ) - 1
                ) || ' day'
              )
            END
        WHERE id=NEW.id;
      END;

      CREATE TABLE IF NOT EXISTS sales_incentives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE RESTRICT,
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
        updated_at DATETIME
      );
      CREATE INDEX IF NOT EXISTS idx_sales_incentives_status ON sales_incentives(status, sales_id, created_at);

      CREATE TABLE IF NOT EXISTS network_sync_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        action TEXT NOT NULL DEFAULT 'provision',
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 8,
        run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        locked_at DATETIME,
        last_error TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME,
        completed_at DATETIME,
        UNIQUE(customer_id, action)
      );
      CREATE INDEX IF NOT EXISTS idx_network_sync_jobs_queue ON network_sync_jobs(status, run_at, id);
    `
  },
  {
    id: '20260917_001_sales_portal',
    description: 'Akun, area kerja, prospek, dan notifikasi portal sales',
    sql: `
      CREATE TABLE IF NOT EXISTS sales_accounts (
        sales_id INTEGER PRIMARY KEY REFERENCES sales_people(id) ON DELETE CASCADE,
        phone_normalized TEXT NOT NULL UNIQUE,
        pin_hash TEXT NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until DATETIME,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
      );
      CREATE TABLE IF NOT EXISTS sales_area_assignments (
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE CASCADE,
        area_id INTEGER NOT NULL REFERENCES service_areas(id) ON DELETE CASCADE,
        PRIMARY KEY (sales_id, area_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sales_area_assignments_area ON sales_area_assignments(area_id, sales_id);
      CREATE TABLE IF NOT EXISTS sales_prospects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
        area_id INTEGER NOT NULL REFERENCES service_areas(id) ON DELETE RESTRICT,
        package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        phone_normalized TEXT NOT NULL,
        address TEXT NOT NULL,
        latitude REAL,
        longitude REAL,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','reviewed','rejected','converted')),
        review_note TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT NOT NULL DEFAULT '',
        reviewed_at DATETIME,
        customer_id INTEGER UNIQUE REFERENCES customers(id) ON DELETE SET NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
      );
      CREATE INDEX IF NOT EXISTS idx_sales_prospects_owner ON sales_prospects(sales_id, status, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_prospects_active_phone ON sales_prospects(phone_normalized) WHERE status IN ('pending','reviewed');
      CREATE TABLE IF NOT EXISTS sales_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        target_url TEXT NOT NULL DEFAULT '/sales',
        read_at DATETIME,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sales_notifications_owner ON sales_notifications(sales_id, created_at DESC);
    `
  },
  {
    id: '20260920_001_sales_workspace',
    description: 'Draft pendaftaran sales, data survei, dan metadata lokasi',
    // Server produksi sempat menerapkan revisi yang menambahkan sales_prospect_events
    // ke migration ini. Checksum tersebut diterima secara eksplisit; definisi kanonik
    // tetap versi awal dan penambahan tabel dipindahkan ke migration terpisah.
    acceptedChecksums: ['456edc8d2d9f594788e25dca84279e50c11bea3e8caf22c4568dbbf7d5328fa9'],
    sql: `
      DROP INDEX IF EXISTS idx_sales_prospects_owner;
      DROP INDEX IF EXISTS idx_sales_prospects_active_phone;

      CREATE TABLE sales_prospects_next (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
        area_id INTEGER REFERENCES service_areas(id) ON DELETE RESTRICT,
        package_id INTEGER REFERENCES packages(id) ON DELETE SET NULL,
        name TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        phone_normalized TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        nik TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '',
        address_landmark TEXT NOT NULL DEFAULT '',
        latitude REAL,
        longitude REAL,
        location_source TEXT NOT NULL DEFAULT '',
        location_accuracy_m REAL,
        preferred_install_date DATE,
        ktp_photo_url TEXT NOT NULL DEFAULT '',
        house_photo_url TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        submission_state TEXT NOT NULL DEFAULT 'submitted' CHECK(submission_state IN ('draft','submitted')),
        draft_step INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','reviewed','rejected','converted')),
        review_note TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT NOT NULL DEFAULT '',
        reviewed_at DATETIME,
        submitted_at DATETIME,
        customer_id INTEGER UNIQUE REFERENCES customers(id) ON DELETE SET NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME
      );

      INSERT INTO sales_prospects_next (
        id, sales_id, area_id, package_id, name, phone, phone_normalized, address,
        latitude, longitude, note, submission_state, draft_step, status, review_note,
        reviewed_by, reviewed_at, submitted_at, customer_id, created_at, updated_at
      )
      SELECT
        id, sales_id, area_id, package_id, name, phone, phone_normalized, address,
        latitude, longitude, note, 'submitted', 4, status, review_note,
        reviewed_by, reviewed_at, COALESCE(updated_at, created_at), customer_id, created_at, updated_at
      FROM sales_prospects;

      DROP TABLE sales_prospects;
      ALTER TABLE sales_prospects_next RENAME TO sales_prospects;
      CREATE INDEX idx_sales_prospects_owner ON sales_prospects(sales_id, submission_state, status, created_at);
      CREATE UNIQUE INDEX idx_sales_prospects_active_phone
        ON sales_prospects(phone_normalized)
        WHERE submission_state='submitted' AND status IN ('pending','reviewed');
    `
  },
  {
    id: '20260921_001_sales_collection',
    description: 'Peran penagihan sales, penugasan pelanggan, kunjungan, pembayaran, dan insentif penagihan',
    sql: `
      ALTER TABLE sales_people ADD COLUMN can_collect INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sales_people ADD COLUMN collection_cash_limit INTEGER NOT NULL DEFAULT 2000000;
      ALTER TABLE sales_people ADD COLUMN collection_incentive_mode TEXT NOT NULL DEFAULT 'fixed';
      ALTER TABLE sales_people ADD COLUMN collection_incentive_value REAL NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS sales_collection_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        assigned_by TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME,
        UNIQUE(customer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sales_collection_assignments_owner
        ON sales_collection_assignments(sales_id, is_active, customer_id);

      CREATE TABLE IF NOT EXISTS sales_collection_visits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
        result TEXT NOT NULL CHECK(result IN ('promise','not_met','address_not_found','problem','paid')),
        promise_date DATE,
        note TEXT NOT NULL DEFAULT '',
        latitude REAL,
        longitude REAL,
        accuracy_m REAL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sales_collection_visits_owner
        ON sales_collection_visits(sales_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sales_collection_visits_customer
        ON sales_collection_visits(customer_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS sales_collection_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_code TEXT NOT NULL UNIQUE,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
        invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        amount INTEGER NOT NULL,
        payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','transfer')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        note TEXT NOT NULL DEFAULT '',
        latitude REAL,
        longitude REAL,
        accuracy_m REAL,
        decided_by TEXT NOT NULL DEFAULT '',
        decided_note TEXT NOT NULL DEFAULT '',
        decided_at DATETIME,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_collection_payment_pending_invoice
        ON sales_collection_payments(invoice_id) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS idx_sales_collection_payment_owner
        ON sales_collection_payments(sales_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS sales_collection_incentives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_id INTEGER NOT NULL UNIQUE REFERENCES sales_collection_payments(id) ON DELETE RESTRICT,
        sales_id INTEGER NOT NULL REFERENCES sales_people(id) ON DELETE RESTRICT,
        amount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'earned' CHECK(status IN ('earned','paid','cancelled')),
        earned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at DATETIME,
        note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sales_collection_incentives_owner
        ON sales_collection_incentives(sales_id, status, created_at DESC);
    `
  },
  {
    id: '20260921_002_ticket_workflow_tracking',
    description: 'Event pekerjaan dan sesi tracking tiket teknisi',
    sql: `
      CREATE TABLE IF NOT EXISTS ticket_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        task_id INTEGER REFERENCES technician_tasks(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        actor_type TEXT NOT NULL DEFAULT 'system',
        actor_id INTEGER,
        actor_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        idempotency_key TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket ON ticket_events(ticket_id, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_events_idempotency
        ON ticket_events(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

      CREATE TABLE IF NOT EXISTS ticket_tracking_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
        started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ended_at DATETIME,
        ended_reason TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_tracking_ticket ON ticket_tracking_sessions(ticket_id, ended_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_tracking_active_technician
        ON ticket_tracking_sessions(technician_id) WHERE ended_at IS NULL;
    `
  },
  {
    id: '20260921_003_sales_collection_proof',
    description: 'Bukti pembayaran lapangan untuk verifikasi admin',
    sql: `
      ALTER TABLE sales_collection_payments ADD COLUMN proof_url TEXT NOT NULL DEFAULT '';
    `
  },
  {
    id: '20260921_004_sales_prospect_events',
    description: 'Riwayat status prospek Sales tanpa mengubah migrasi workspace yang telah diterapkan',
    acceptedChecksums: ['b607d53f0c6f3d739f76b65bd0b0b0f74354aec4ec5681db6654bac0baaea4d4'],
    sql: `
      CREATE TABLE IF NOT EXISTS sales_prospect_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL REFERENCES sales_prospects(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_sales_prospect_events ON sales_prospect_events(prospect_id,id);
      INSERT INTO sales_prospect_events(prospect_id,status,actor,created_at)
        SELECT id,'submitted','Sales',COALESCE(submitted_at,updated_at,created_at,CURRENT_TIMESTAMP)
        FROM sales_prospects
        WHERE submission_state='submitted' AND NOT EXISTS (
          SELECT 1 FROM sales_prospect_events e
          WHERE e.prospect_id=sales_prospects.id AND e.status='submitted'
        );
      INSERT INTO sales_prospect_events(prospect_id,status,actor,note,created_at)
        SELECT id,status,reviewed_by,review_note,COALESCE(reviewed_at,updated_at,created_at)
        FROM sales_prospects
        WHERE submission_state='submitted' AND status<>'pending' AND NOT EXISTS (
          SELECT 1 FROM sales_prospect_events e
          WHERE e.prospect_id=sales_prospects.id AND e.status=sales_prospects.status
        );
    `
  },
  {
    id: '20260921_005_sales_collection_incentive_payment',
    description: 'Jurnal dan metadata pembayaran insentif penagihan Sales',
    sql: `
      ALTER TABLE sales_collection_incentives ADD COLUMN payment_method TEXT NOT NULL DEFAULT '';
      ALTER TABLE sales_collection_incentives ADD COLUMN payment_reference TEXT NOT NULL DEFAULT '';
      ALTER TABLE sales_collection_incentives ADD COLUMN bookkeeping_entry_id INTEGER REFERENCES bookkeeping_entries(id) ON DELETE SET NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_collection_incentive_bookkeeping
        ON sales_collection_incentives(bookkeeping_entry_id)
        WHERE bookkeeping_entry_id IS NOT NULL;
    `
  },
  {
    id: '20260921_006_customer_support_assistant',
    description: 'Asisten bantuan pelanggan berbasis aturan, sesi percakapan, dan eskalasi tiket',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_support_topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'bi-life-preserver',
        category TEXT NOT NULL DEFAULT 'other',
        priority TEXT NOT NULL DEFAULT 'normal',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        welcome_text TEXT NOT NULL DEFAULT '',
        guidance_json TEXT NOT NULL DEFAULT '[]',
        escalation_text TEXT NOT NULL DEFAULT '',
        actions_json TEXT NOT NULL DEFAULT '[]',
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_system INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_support_topics_active
        ON customer_support_topics(is_active, sort_order, title);

      CREATE TABLE IF NOT EXISTS customer_support_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        topic_id INTEGER REFERENCES customer_support_topics(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','resolved','escalated','abandoned')),
        current_step TEXT NOT NULL DEFAULT 'menu',
        diagnostic_json TEXT NOT NULL DEFAULT '{}',
        last_user_text TEXT NOT NULL DEFAULT '',
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        escalation_token TEXT NOT NULL UNIQUE,
        last_activity_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at DATETIME,
        escalated_at DATETIME,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_support_sessions_customer
        ON customer_support_sessions(customer_id, status, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_customer_support_sessions_ticket
        ON customer_support_sessions(ticket_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_support_one_active
        ON customer_support_sessions(customer_id) WHERE status='active';

      CREATE TABLE IF NOT EXISTS customer_support_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES customer_support_sessions(id) ON DELETE CASCADE,
        sender_type TEXT NOT NULL CHECK(sender_type IN ('customer','assistant','system')),
        message TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_support_messages_session
        ON customer_support_messages(session_id, id);
    `
  },
  {
    id: '20260922_001_ticket_customer_wait_automation',
    description: 'Jadwal pengingat dan penutupan otomatis saat tiket menunggu balasan pelanggan',
    sql: `
      ALTER TABLE tickets ADD COLUMN followup_due_at DATETIME;
      ALTER TABLE tickets ADD COLUMN followup_sent_at DATETIME;
      ALTER TABLE tickets ADD COLUMN auto_close_due_at DATETIME;
      ALTER TABLE tickets ADD COLUMN auto_closed_at DATETIME;

      CREATE INDEX IF NOT EXISTS idx_tickets_customer_followup_due
        ON tickets(status, followup_sent_at, followup_due_at)
        WHERE archived_at IS NULL AND status='waiting_customer';
      CREATE INDEX IF NOT EXISTS idx_tickets_customer_auto_close_due
        ON tickets(status, auto_close_due_at)
        WHERE archived_at IS NULL AND status='waiting_customer';
    `
  },
  {
    id: '20260924_001_network_planning_workspace',
    description: 'Aset, kabel, port, splitter, perencanaan, reservasi material, dan kalkulasi optik jaringan',
    sql: `
      CREATE TABLE IF NOT EXISTS network_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK(status IN ('draft','validated','active','cancelled')),
        cable_slack_percent REAL NOT NULL DEFAULT 10,
        validation_json TEXT NOT NULL DEFAULT '{}',
        created_by TEXT NOT NULL DEFAULT '',
        activated_by TEXT NOT NULL DEFAULT '',
        activated_at DATETIME,
        cancelled_at DATETIME,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS network_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_type TEXT NOT NULL
          CHECK(asset_type IN ('server','olt','odc','splitter','odp','closure','pole')),
        name TEXT NOT NULL,
        code TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('planned','building','active','inactive')),
        lat REAL,
        lng REAL,
        address TEXT NOT NULL DEFAULT '',
        photo_url TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        capacity INTEGER NOT NULL DEFAULT 0,
        parent_asset_id INTEGER REFERENCES network_assets(id) ON DELETE SET NULL,
        plan_id INTEGER REFERENCES network_plans(id) ON DELETE SET NULL,
        legacy_odp_id INTEGER UNIQUE REFERENCES odps(id) ON DELETE SET NULL,
        legacy_olt_id INTEGER REFERENCES olts(id) ON DELETE SET NULL,
        inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_network_assets_type_status
        ON network_assets(asset_type, status, name);
      CREATE INDEX IF NOT EXISTS idx_network_assets_parent
        ON network_assets(parent_asset_id);
      CREATE INDEX IF NOT EXISTS idx_network_assets_plan
        ON network_assets(plan_id, status);
      CREATE INDEX IF NOT EXISTS idx_network_assets_bounds
        ON network_assets(lat, lng);

      CREATE TABLE IF NOT EXISTS network_cables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        cable_type TEXT NOT NULL DEFAULT 'distribution'
          CHECK(cable_type IN ('feeder','backbone','distribution','drop')),
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('planned','building','active','inactive')),
        from_asset_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE RESTRICT,
        to_asset_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE RESTRICT,
        core_count INTEGER NOT NULL DEFAULT 1 CHECK(core_count > 0),
        path_json TEXT NOT NULL DEFAULT '[]',
        length_m REAL NOT NULL DEFAULT 0,
        slack_percent REAL NOT NULL DEFAULT 10,
        color TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        plan_id INTEGER REFERENCES network_plans(id) ON DELETE SET NULL,
        legacy_link_id INTEGER UNIQUE REFERENCES network_map_links(id) ON DELETE SET NULL,
        inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK(from_asset_id <> to_asset_id)
      );
      CREATE INDEX IF NOT EXISTS idx_network_cables_endpoints
        ON network_cables(from_asset_id, to_asset_id);
      CREATE INDEX IF NOT EXISTS idx_network_cables_plan
        ON network_cables(plan_id, status);

      CREATE TABLE IF NOT EXISTS network_splitters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER NOT NULL UNIQUE REFERENCES network_assets(id) ON DELETE CASCADE,
        ratio INTEGER NOT NULL CHECK(ratio IN (2,4,8,16,32,64)),
        insertion_loss_db REAL NOT NULL DEFAULT 0,
        input_port_label TEXT NOT NULL DEFAULT 'IN',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS network_ports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER NOT NULL REFERENCES network_assets(id) ON DELETE CASCADE,
        port_type TEXT NOT NULL
          CHECK(port_type IN ('server_uplink','olt_pon','odc_output','splitter_input','splitter_output','odp_output')),
        port_number TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'available'
          CHECK(status IN ('available','used','reserved','damaged','unmapped')),
        connected_asset_id INTEGER REFERENCES network_assets(id) ON DELETE SET NULL,
        customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
        plan_id INTEGER REFERENCES network_plans(id) ON DELETE SET NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(asset_id, port_type, port_number)
      );
      CREATE INDEX IF NOT EXISTS idx_network_ports_status
        ON network_ports(asset_id, status, port_type);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_network_ports_customer
        ON network_ports(customer_id) WHERE customer_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS network_cable_cores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cable_id INTEGER NOT NULL REFERENCES network_cables(id) ON DELETE CASCADE,
        core_number INTEGER NOT NULL CHECK(core_number > 0),
        color_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'available'
          CHECK(status IN ('available','used','reserved','damaged')),
        from_port_id INTEGER REFERENCES network_ports(id) ON DELETE SET NULL,
        to_port_id INTEGER REFERENCES network_ports(id) ON DELETE SET NULL,
        plan_id INTEGER REFERENCES network_plans(id) ON DELETE SET NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(cable_id, core_number)
      );
      CREATE INDEX IF NOT EXISTS idx_network_cable_cores_status
        ON network_cable_cores(cable_id, status);

      CREATE TABLE IF NOT EXISTS network_material_reservations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id INTEGER NOT NULL REFERENCES network_plans(id) ON DELETE CASCADE,
        inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
        quantity REAL NOT NULL CHECK(quantity > 0),
        unit TEXT NOT NULL DEFAULT 'pcs',
        status TEXT NOT NULL DEFAULT 'reserved'
          CHECK(status IN ('reserved','consumed','released')),
        note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(plan_id, inventory_item_id, status)
      );
      CREATE INDEX IF NOT EXISTS idx_network_material_reservations_plan
        ON network_material_reservations(plan_id, status);

      CREATE TABLE IF NOT EXISTS network_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL,
        entity_id INTEGER,
        action TEXT NOT NULL,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        actor TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_network_revisions_entity
        ON network_revisions(entity_type, entity_id, id DESC);

      CREATE TABLE IF NOT EXISTS network_optical_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        fiber_loss_db_km REAL NOT NULL DEFAULT 0.35,
        connector_loss_db REAL NOT NULL DEFAULT 0.5,
        splice_loss_db REAL NOT NULL DEFAULT 0.1,
        safety_margin_db REAL NOT NULL DEFAULT 3,
        default_tx_power_dbm REAL NOT NULL DEFAULT 3,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO network_optical_settings(id) VALUES (1);

      INSERT OR IGNORE INTO network_assets (
        asset_type, name, code, status, lat, lng, description, capacity,
        legacy_odp_id, legacy_olt_id, metadata_json
      )
      SELECT
        'odp', o.name, o.name, 'active',
        CASE WHEN TRIM(COALESCE(o.lat,'')) <> '' THEN CAST(o.lat AS REAL) END,
        CASE WHEN TRIM(COALESCE(o.lng,'')) <> '' THEN CAST(o.lng AS REAL) END,
        COALESCE(o.description,''), COALESCE(o.port_capacity,16), o.id, o.olt_id,
        json_object('legacyPonPort', COALESCE(o.pon_port,''), 'portMappingState', 'unmapped')
      FROM odps o;

      WITH RECURSIVE seq(n) AS (
        SELECT 1
        UNION ALL
        SELECT n + 1 FROM seq WHERE n < 128
      )
      INSERT OR IGNORE INTO network_ports(asset_id, port_type, port_number, status)
      SELECT a.id, 'odp_output', printf('%02d', seq.n), 'unmapped'
      FROM network_assets a
      JOIN seq ON seq.n <= MAX(1, MIN(COALESCE(a.capacity, 1), 128))
      WHERE a.asset_type='odp' AND a.legacy_odp_id IS NOT NULL;

      INSERT OR IGNORE INTO network_cables (
        name, cable_type, status, from_asset_id, to_asset_id, core_count,
        path_json, color, description, legacy_link_id
      )
      SELECT
        'Jalur lama #' || l.id,
        CASE WHEN l.link_kind IN ('feeder','backbone','distribution','drop') THEN l.link_kind ELSE 'backbone' END,
        'active', af.id, at.id,
        CASE
          WHEN CAST(substr(TRIM(COALESCE(l.cable_size,'')), 1, instr(TRIM(COALESCE(l.cable_size,'')) || ' ', ' ') - 1) AS INTEGER) > 0
          THEN CAST(substr(TRIM(COALESCE(l.cable_size,'')), 1, instr(TRIM(COALESCE(l.cable_size,'')) || ' ', ' ') - 1) AS INTEGER)
          ELSE 1
        END,
        CASE WHEN json_valid(l.path_json) THEN l.path_json ELSE '[]' END,
        COALESCE(l.color,''), COALESCE(l.cable_size,''), l.id
      FROM network_map_links l
      JOIN network_assets af ON af.legacy_odp_id=l.from_odp_id
      JOIN network_assets at ON at.legacy_odp_id=l.to_odp_id;
    `
  },
  {
    id: '20260924_002_network_planning_guards',
    description: 'Kunci port core aktif agar satu port tidak dipakai oleh lebih dari satu sambungan',
    sql: `
      ALTER TABLE network_assets ADD COLUMN area TEXT NOT NULL DEFAULT '';
      ALTER TABLE network_cables ADD COLUMN connector_count INTEGER NOT NULL DEFAULT 2 CHECK(connector_count >= 0);
      ALTER TABLE network_cables ADD COLUMN splice_count INTEGER NOT NULL DEFAULT 0 CHECK(splice_count >= 0);
      CREATE INDEX IF NOT EXISTS idx_network_assets_area_status
        ON network_assets(area, status, asset_type);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_network_cores_from_port_active
        ON network_cable_cores(from_port_id)
        WHERE from_port_id IS NOT NULL AND status IN ('used','reserved');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_network_cores_to_port_active
        ON network_cable_cores(to_port_id)
        WHERE to_port_id IS NOT NULL AND status IN ('used','reserved');
    `
  },
  {
    id: '20261003_001_customer_usage_daily',
    description: 'Simpan agregasi pemakaian PPPoE harian untuk grafik dan audit pelanggan',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_usage_daily (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        usage_date TEXT NOT NULL,
        bytes_in INTEGER NOT NULL DEFAULT 0,
        bytes_out INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(customer_id, usage_date)
      );
      CREATE INDEX IF NOT EXISTS idx_usage_daily_customer_date
        ON customer_usage_daily(customer_id, usage_date DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_daily_date
        ON customer_usage_daily(usage_date);
    `
  },
  {
    id: '20261004_001_operational_query_indexes',
    description: 'Indeks komposit untuk daftar pelanggan dan ringkasan operasional dashboard',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_customers_status_name
        ON customers(status, name COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS idx_customers_package_status
        ON customers(package_id, status, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_customers_connection_status
        ON customers(connection_type, status, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_customers_isolate_status
        ON customers(isolate_day, status);
      CREATE INDEX IF NOT EXISTS idx_customers_install_date
        ON customers(install_date, created_at);
      CREATE INDEX IF NOT EXISTS idx_invoices_customer_unpaid_period
        ON invoices(customer_id, status, period_year, period_month);
      CREATE INDEX IF NOT EXISTS idx_technician_tasks_status_schedule
        ON technician_tasks(status, due_date, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_mass_outage_status_detected
        ON mass_outage_incidents(status, detected_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_admin_notifications_audience_created
        ON admin_notifications(audience, created_at DESC, id DESC);
    `
  },
  {
    id: '20261016_001_customer_wifi_devices',
    description: 'Simpan perangkat WiFi pelanggan dan keputusan izin atau blokir melalui ACS',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_wifi_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        mac_address TEXT NOT NULL,
        hostname TEXT NOT NULL DEFAULT '',
        connection TEXT NOT NULL DEFAULT '',
        access_status TEXT NOT NULL DEFAULT 'unknown' CHECK(access_status IN ('allowed','unknown','blocked')),
        first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        decided_at DATETIME,
        decided_by_type TEXT DEFAULT '',
        decided_by_id TEXT DEFAULT '',
        decided_by_name TEXT DEFAULT '',
        last_apply_status TEXT DEFAULT '',
        last_apply_message TEXT DEFAULT '',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(customer_id, mac_address)
      );
      CREATE INDEX IF NOT EXISTS idx_customer_wifi_devices_customer_status
        ON customer_wifi_devices(customer_id, access_status, last_seen_at DESC);
    `
  },
  {
    id: '20261016_002_technician_task_operations',
    description: 'Tambahkan penerimaan tugas dan histori operasional teknisi yang dapat diaudit',
    sql: `
      ALTER TABLE technician_tasks ADD COLUMN acknowledged_at DATETIME;

      CREATE TABLE IF NOT EXISTS technician_task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES technician_tasks(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        previous_status TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        actor_type TEXT NOT NULL DEFAULT 'system',
        actor_id INTEGER,
        actor_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_technician_task_events_task
        ON technician_task_events(task_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_technician_tasks_ack_status
        ON technician_tasks(status, acknowledged_at, technician_id);
    `
  },
  {
    id: '20261016_003_technician_task_schedule_windows',
    description: 'Tambahkan jam kunjungan dan deteksi jadwal teknisi yang bertabrakan',
    sql: `
      ALTER TABLE technician_tasks ADD COLUMN scheduled_start_at DATETIME;
      ALTER TABLE technician_tasks ADD COLUMN scheduled_end_at DATETIME;
      CREATE INDEX IF NOT EXISTS idx_technician_tasks_technician_schedule
        ON technician_tasks(technician_id, scheduled_start_at, scheduled_end_at, status);
    `
  },
  {
    id: '20261016_004_technician_task_materials',
    description: 'Hubungkan material gudang dengan tugas teknisi dan konfirmasi pemakaiannya',
    sql: `
      CREATE TABLE IF NOT EXISTS technician_task_materials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL REFERENCES technician_tasks(id) ON DELETE CASCADE,
        inventory_stock_id INTEGER NOT NULL REFERENCES inventory_stock(id) ON DELETE RESTRICT,
        quantity INTEGER NOT NULL CHECK(quantity > 0),
        status TEXT NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','used','returned')),
        note TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        confirmed_by_name TEXT NOT NULL DEFAULT '',
        confirmed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_technician_task_materials_task
        ON technician_task_materials(task_id, status, id);
    `
  },
  {
    id: '20261017_001_financial_accounts_and_stock_journal',
    description: 'Pisahkan pencatat dari sumber dana, simpan akun Kas BRI BJB, transfer internal, kanal pembayaran, dan tujuan pergerakan stok',
    sql: `
      CREATE TABLE IF NOT EXISTS financial_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        account_type TEXT NOT NULL DEFAULT 'cash' CHECK(account_type IN ('cash','bank')),
        bank_name TEXT NOT NULL DEFAULT '',
        account_number TEXT NOT NULL DEFAULT '',
        opening_balance INTEGER NOT NULL DEFAULT 0,
        opening_date DATE NOT NULL DEFAULT (date('now', '+7 hours')),
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      INSERT OR IGNORE INTO financial_accounts (code, name, account_type, bank_name, sort_order)
      VALUES ('CASH_OFFICE', 'Kas Kantor', 'cash', '', 10);
      INSERT OR IGNORE INTO financial_accounts (code, name, account_type, bank_name, sort_order)
      VALUES ('BANK_BRI', 'Bank BRI', 'bank', 'BRI', 20);
      INSERT OR IGNORE INTO financial_accounts (code, name, account_type, bank_name, sort_order)
      VALUES ('BANK_BJB', 'Bank BJB', 'bank', 'BJB', 30);

      CREATE TABLE IF NOT EXISTS financial_account_transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transfer_date DATE NOT NULL,
        from_account_id INTEGER NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
        to_account_id INTEGER NOT NULL REFERENCES financial_accounts(id) ON DELETE RESTRICT,
        amount INTEGER NOT NULL CHECK(amount > 0),
        reference TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_by_role TEXT NOT NULL DEFAULT '',
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        CHECK(from_account_id != to_account_id)
      );
      CREATE INDEX IF NOT EXISTS idx_financial_account_transfers_date
        ON financial_account_transfers(transfer_date, id);
      CREATE INDEX IF NOT EXISTS idx_financial_account_transfers_from
        ON financial_account_transfers(from_account_id, transfer_date);
      CREATE INDEX IF NOT EXISTS idx_financial_account_transfers_to
        ON financial_account_transfers(to_account_id, transfer_date);

      ALTER TABLE bookkeeping_entries ADD COLUMN financial_account_id INTEGER REFERENCES financial_accounts(id) ON DELETE SET NULL;
      ALTER TABLE bookkeeping_entries ADD COLUMN payment_channel TEXT NOT NULL DEFAULT '';
      ALTER TABLE bookkeeping_entries ADD COLUMN payment_provider TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_bookkeeping_financial_account_date
        ON bookkeeping_entries(financial_account_id, entry_date, status);

      ALTER TABLE invoices ADD COLUMN financial_account_id INTEGER REFERENCES financial_accounts(id) ON DELETE SET NULL;
      ALTER TABLE invoices ADD COLUMN payment_channel TEXT NOT NULL DEFAULT '';
      ALTER TABLE invoices ADD COLUMN payment_provider TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_invoices_financial_account_paid
        ON invoices(financial_account_id, paid_at, status);

      ALTER TABLE inventory_logs ADD COLUMN destination_type TEXT NOT NULL DEFAULT '';
      ALTER TABLE inventory_logs ADD COLUMN destination_label TEXT NOT NULL DEFAULT '';
      ALTER TABLE inventory_logs ADD COLUMN unit_cost INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE inventory_logs ADD COLUMN amount INTEGER NOT NULL DEFAULT 0;

      UPDATE bookkeeping_entries
      SET holder_role='unassigned', holder_entity_id=NULL, holder_label='Belum ditentukan'
      WHERE type='expense'
        AND COALESCE(source_type, 'manual') IN ('', 'manual')
        AND created_by_role='cashier'
        AND holder_role='cashier'
        AND financial_account_id IS NULL;
    `
  },
  {
    id: '20261017_002_backfill_payment_channels',
    description: 'Kelompokkan pembayaran lama sebagai tunai, transfer bank, atau payment gateway tanpa menebak rekening tujuan',
    sql: `
      UPDATE invoices
      SET payment_provider = CASE
        WHEN lower(COALESCE(paid_by_name, '')) LIKE '%doku%' THEN 'doku'
        WHEN lower(COALESCE(paid_by_name, '')) LIKE '%tripay%' THEN 'tripay'
        WHEN lower(COALESCE(paid_by_name, '')) LIKE '%qris%' THEN 'qris'
        ELSE payment_provider
      END
      WHERE status='paid' AND COALESCE(payment_provider, '')='';

      UPDATE invoices
      SET payment_channel = CASE
        WHEN COALESCE(payment_provider, '') != '' THEN 'payment_gateway'
        WHEN lower(COALESCE(paid_by_name, '')) LIKE '%doku%'
          OR lower(COALESCE(paid_by_name, '')) LIKE '%tripay%'
          OR lower(COALESCE(paid_by_name, '')) LIKE '%qris%'
          OR lower(COALESCE(paid_by_name, '')) LIKE '%payment gateway%'
          THEN 'payment_gateway'
        WHEN lower(COALESCE(paid_by_name, '')) LIKE '%transfer%'
          OR lower(COALESCE(paid_by_name, '')) LIKE '%bank%'
          THEN 'bank_transfer'
        ELSE 'cash'
      END
      WHERE status='paid' AND COALESCE(payment_channel, '')='';

      UPDATE bookkeeping_entries
      SET payment_provider = CASE
        WHEN lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%doku%' THEN 'doku'
        WHEN lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%tripay%' THEN 'tripay'
        WHEN lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%qris%' THEN 'qris'
        ELSE payment_provider
      END
      WHERE COALESCE(payment_provider, '')='';

      UPDATE bookkeeping_entries
      SET payment_channel = CASE
        WHEN COALESCE(payment_provider, '') != '' THEN 'payment_gateway'
        WHEN lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%doku%'
          OR lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%tripay%'
          OR lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%qris%'
          OR lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%payment gateway%'
          THEN 'payment_gateway'
        WHEN lower(COALESCE(payment_method, '')) IN ('transfer', 'bank')
          OR lower(COALESCE(created_by_name, '') || ' ' || COALESCE(description, '')) LIKE '%transfer%'
          THEN 'bank_transfer'
        WHEN lower(COALESCE(payment_method, '')) IN ('qris', 'ewallet') THEN 'payment_gateway'
        ELSE 'cash'
      END
      WHERE COALESCE(payment_channel, '')='';
    `
  },
  {
    id: '20261021_001_automatic_payment_destinations',
    description: 'Tetapkan Kas Tunai, Kas Bank BRI, Saldo DOKU, dan Saldo Tripay sebagai tujuan pembayaran operasional',
    sql: `
      UPDATE financial_accounts SET name='Kas Tunai', sort_order=10 WHERE code='CASH_OFFICE';
      UPDATE financial_accounts SET name='Kas Bank BRI', sort_order=20 WHERE code='BANK_BRI';
      INSERT OR IGNORE INTO financial_accounts (code, name, account_type, bank_name, sort_order)
      VALUES ('GATEWAY_DOKU', 'Saldo DOKU', 'bank', 'DOKU', 40);
      INSERT OR IGNORE INTO financial_accounts (code, name, account_type, bank_name, sort_order)
      VALUES ('GATEWAY_TRIPAY', 'Saldo Tripay', 'bank', 'TRIPAY', 50);

      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU')
      WHERE status='paid' AND lower(COALESCE(payment_provider, ''))='doku';
      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_TRIPAY')
      WHERE status='paid' AND lower(COALESCE(payment_provider, ''))='tripay';
      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BRI'),
          payment_channel='bank_transfer', payment_provider=''
      WHERE status='paid' AND (
        lower(COALESCE(payment_channel, ''))='bank_transfer'
        OR lower(COALESCE(payment_provider, ''))='qris'
        OR COALESCE(qris_unique_code, 0) > 0
      ) AND lower(COALESCE(payment_provider, '')) NOT IN ('doku','tripay');
      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='CASH_OFFICE')
      WHERE status='paid' AND lower(COALESCE(payment_channel, ''))='cash';

      UPDATE bookkeeping_entries
      SET financial_account_id=(
            SELECT i.financial_account_id FROM invoices i WHERE i.id=bookkeeping_entries.invoice_id
          ),
          payment_channel=COALESCE((SELECT i.payment_channel FROM invoices i WHERE i.id=bookkeeping_entries.invoice_id), payment_channel),
          payment_provider=COALESCE((SELECT i.payment_provider FROM invoices i WHERE i.id=bookkeeping_entries.invoice_id), payment_provider),
          holder_role='account',
          holder_entity_id=(SELECT i.financial_account_id FROM invoices i WHERE i.id=bookkeeping_entries.invoice_id),
          holder_label=COALESCE((
            SELECT fa.name FROM invoices i JOIN financial_accounts fa ON fa.id=i.financial_account_id
            WHERE i.id=bookkeeping_entries.invoice_id
          ), holder_label)
      WHERE source_type='invoice' AND invoice_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM invoices i WHERE i.id=bookkeeping_entries.invoice_id AND i.financial_account_id IS NOT NULL);
    `
  },
  {
    id: '20261022_001_merge_financial_balances',
    description: 'Satukan BRI dan BJB sebagai Saldo Bank serta DOKU dan Tripay sebagai Saldo Payment',
    sql: `
      UPDATE financial_accounts
      SET opening_balance = COALESCE(opening_balance, 0) + COALESCE((
            SELECT opening_balance FROM financial_accounts WHERE code='BANK_BJB'
          ), 0),
          opening_date = CASE
            WHEN (SELECT opening_date FROM financial_accounts WHERE code='BANK_BJB') < opening_date
              THEN (SELECT opening_date FROM financial_accounts WHERE code='BANK_BJB')
            ELSE opening_date
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE code='BANK_BRI';

      UPDATE financial_accounts
      SET opening_balance = COALESCE(opening_balance, 0) + COALESCE((
            SELECT opening_balance FROM financial_accounts WHERE code='GATEWAY_TRIPAY'
          ), 0),
          opening_date = CASE
            WHEN (SELECT opening_date FROM financial_accounts WHERE code='GATEWAY_TRIPAY') < opening_date
              THEN (SELECT opening_date FROM financial_accounts WHERE code='GATEWAY_TRIPAY')
            ELSE opening_date
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE code='GATEWAY_DOKU';

      DELETE FROM financial_account_transfers
      WHERE (from_account_id IN (
               SELECT id FROM financial_accounts WHERE code IN ('BANK_BRI','BANK_BJB')
             ) AND to_account_id IN (
               SELECT id FROM financial_accounts WHERE code IN ('BANK_BRI','BANK_BJB')
             ))
         OR (from_account_id IN (
               SELECT id FROM financial_accounts WHERE code IN ('GATEWAY_DOKU','GATEWAY_TRIPAY')
             ) AND to_account_id IN (
               SELECT id FROM financial_accounts WHERE code IN ('GATEWAY_DOKU','GATEWAY_TRIPAY')
             ));

      UPDATE financial_account_transfers
      SET from_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BRI')
      WHERE from_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BJB');
      UPDATE financial_account_transfers
      SET to_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BRI')
      WHERE to_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BJB');
      UPDATE financial_account_transfers
      SET from_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU')
      WHERE from_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_TRIPAY');
      UPDATE financial_account_transfers
      SET to_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU')
      WHERE to_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_TRIPAY');

      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BRI')
      WHERE financial_account_id IN (
        SELECT id FROM financial_accounts WHERE code IN ('BANK_BRI','BANK_BJB')
      );
      UPDATE invoices
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU')
      WHERE financial_account_id IN (
        SELECT id FROM financial_accounts WHERE code IN ('GATEWAY_DOKU','GATEWAY_TRIPAY')
      );

      UPDATE bookkeeping_entries
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='BANK_BRI'),
          holder_entity_id=CASE WHEN holder_role='account' THEN (SELECT id FROM financial_accounts WHERE code='BANK_BRI') ELSE holder_entity_id END,
          holder_label=CASE WHEN holder_role='account' THEN 'Saldo Bank' ELSE holder_label END
      WHERE financial_account_id IN (
        SELECT id FROM financial_accounts WHERE code IN ('BANK_BRI','BANK_BJB')
      );
      UPDATE bookkeeping_entries
      SET financial_account_id=(SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU'),
          holder_entity_id=CASE WHEN holder_role='account' THEN (SELECT id FROM financial_accounts WHERE code='GATEWAY_DOKU') ELSE holder_entity_id END,
          holder_label=CASE WHEN holder_role='account' THEN 'Saldo Payment' ELSE holder_label END
      WHERE financial_account_id IN (
        SELECT id FROM financial_accounts WHERE code IN ('GATEWAY_DOKU','GATEWAY_TRIPAY')
      );

      UPDATE financial_accounts
      SET code='BANK_MAIN', name='Saldo Bank', bank_name='BANK', sort_order=20,
          is_active=1, updated_at=CURRENT_TIMESTAMP
      WHERE code='BANK_BRI';
      UPDATE financial_accounts
      SET name='Bank BJB (Arsip)', opening_balance=0, is_active=0, sort_order=90,
          updated_at=CURRENT_TIMESTAMP
      WHERE code='BANK_BJB';
      UPDATE financial_accounts
      SET code='PAYMENT_BALANCE', name='Saldo Payment', bank_name='PAYMENT', sort_order=30,
          is_active=1, updated_at=CURRENT_TIMESTAMP
      WHERE code='GATEWAY_DOKU';
      UPDATE financial_accounts
      SET name='Tripay (Arsip)', opening_balance=0, is_active=0, sort_order=100,
          updated_at=CURRENT_TIMESTAMP
      WHERE code='GATEWAY_TRIPAY';
    `
  },
  {
    id: '20261022_002_service_orchestrator',
    description: 'Orkestrasi status layanan, alur pascapembayaran, retry idempoten, dan pusat pengecualian operasional',
    sql: `
      CREATE TABLE IF NOT EXISTS customer_service_states (
        customer_id INTEGER PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
        desired_status TEXT NOT NULL DEFAULT 'unknown',
        actual_status TEXT NOT NULL DEFAULT 'unknown',
        billing_status TEXT NOT NULL DEFAULT 'unknown',
        network_status TEXT NOT NULL DEFAULT 'unknown',
        status_reason TEXT NOT NULL DEFAULT '',
        observed_at DATETIME,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_customer_service_states_mismatch
        ON customer_service_states(desired_status, actual_status, updated_at);

      CREATE TABLE IF NOT EXISTS service_workflows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_key TEXT NOT NULL UNIQUE,
        workflow_type TEXT NOT NULL,
        customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
        invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
        trigger_type TEXT NOT NULL DEFAULT 'system',
        status TEXT NOT NULL DEFAULT 'pending',
        current_step TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 8,
        run_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        locked_at DATETIME,
        last_error TEXT NOT NULL DEFAULT '',
        context_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME
      );
      CREATE INDEX IF NOT EXISTS idx_service_workflows_queue
        ON service_workflows(status, run_at, id);
      CREATE INDEX IF NOT EXISTS idx_service_workflows_customer
        ON service_workflows(customer_id, status, updated_at);

      CREATE TABLE IF NOT EXISTS service_workflow_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id INTEGER NOT NULL REFERENCES service_workflows(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        started_at DATETIME,
        completed_at DATETIME,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(workflow_id, step_key)
      );
      CREATE INDEX IF NOT EXISTS idx_service_workflow_steps_status
        ON service_workflow_steps(workflow_id, status, id);

      CREATE TABLE IF NOT EXISTS operational_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedupe_key TEXT NOT NULL UNIQUE,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '',
        customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        status TEXT NOT NULL DEFAULT 'open',
        title TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        action_url TEXT NOT NULL DEFAULT '',
        occurrences INTEGER NOT NULL DEFAULT 1,
        first_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        acknowledged_at DATETIME,
        acknowledged_by TEXT NOT NULL DEFAULT '',
        resolved_at DATETIME,
        resolved_by TEXT NOT NULL DEFAULT '',
        resolution_note TEXT NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_operational_exceptions_queue
        ON operational_exceptions(status, severity, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_operational_exceptions_customer
        ON operational_exceptions(customer_id, status, last_seen_at DESC);
    `
  },
  {
    id: '20261022_003_restore_staff_cash_holders',
    description: 'Pulihkan pemegang uang tunai teknisi dan kasir yang terpisah dari tujuan akun keuangan',
    sql: `
      CREATE TABLE IF NOT EXISTS audit_trail (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        actor_type TEXT NOT NULL,
        actor_id TEXT,
        actor_name TEXT,
        details TEXT,
        ip_address TEXT,
        user_agent TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_trail(actor_type, actor_id);
      CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_trail(entity_type, entity_id);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_trail(action);
      CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_trail(created_at);

      UPDATE bookkeeping_entries
      SET holder_role=(
            SELECT LOWER(a.actor_type)
            FROM audit_trail a
            WHERE a.action='MARK_INVOICE_PAID'
              AND a.entity_type='invoice'
              AND CAST(a.entity_id AS INTEGER)=COALESCE(bookkeeping_entries.invoice_id, bookkeeping_entries.source_id)
              AND LOWER(COALESCE(a.actor_type,'')) IN ('cashier','collector','technician','sales','admin')
            ORDER BY a.id DESC LIMIT 1
          ),
          holder_entity_id=CASE
            WHEN COALESCE((
              SELECT LOWER(a.actor_type) FROM audit_trail a
              WHERE a.action='MARK_INVOICE_PAID' AND a.entity_type='invoice'
                AND CAST(a.entity_id AS INTEGER)=COALESCE(bookkeeping_entries.invoice_id, bookkeeping_entries.source_id)
                AND LOWER(COALESCE(a.actor_type,'')) IN ('cashier','collector','technician','sales','admin')
              ORDER BY a.id DESC LIMIT 1
            ), 'admin')='admin' THEN 0
            ELSE CAST((
              SELECT a.actor_id FROM audit_trail a
              WHERE a.action='MARK_INVOICE_PAID' AND a.entity_type='invoice'
                AND CAST(a.entity_id AS INTEGER)=COALESCE(bookkeeping_entries.invoice_id, bookkeeping_entries.source_id)
                AND LOWER(COALESCE(a.actor_type,'')) IN ('cashier','collector','technician','sales','admin')
              ORDER BY a.id DESC LIMIT 1
            ) AS INTEGER)
          END,
          holder_label=COALESCE(NULLIF((
            SELECT a.actor_name FROM audit_trail a
            WHERE a.action='MARK_INVOICE_PAID' AND a.entity_type='invoice'
              AND CAST(a.entity_id AS INTEGER)=COALESCE(bookkeeping_entries.invoice_id, bookkeeping_entries.source_id)
              AND LOWER(COALESCE(a.actor_type,'')) IN ('cashier','collector','technician','sales','admin')
            ORDER BY a.id DESC LIMIT 1
          ),''), created_by_name, holder_label),
          updated_at=CURRENT_TIMESTAMP
      WHERE source_type='invoice'
        AND LOWER(COALESCE(payment_channel,''))='cash'
        AND EXISTS (
          SELECT 1 FROM audit_trail a
          WHERE a.action='MARK_INVOICE_PAID' AND a.entity_type='invoice'
            AND CAST(a.entity_id AS INTEGER)=COALESCE(bookkeeping_entries.invoice_id, bookkeeping_entries.source_id)
            AND LOWER(COALESCE(a.actor_type,'')) IN ('cashier','collector','technician','sales','admin')
        );
    `
  },
  {
    id: '20261022_004_rebuild_staff_cash_ownership',
    description: 'Rekonstruksi pemegang kas dari riwayat pengajuan setoran yang sudah terverifikasi',
    sql: `
      UPDATE bookkeeping_entries
      SET holder_role=(
            SELECT LOWER(r.from_role)
            FROM cash_settlement_reconciliation_items ri
            JOIN cash_settlement_reconciliations r ON r.id=ri.reconciliation_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
            ORDER BY r.id DESC LIMIT 1
          ),
          holder_entity_id=(
            SELECT r.from_entity_id
            FROM cash_settlement_reconciliation_items ri
            JOIN cash_settlement_reconciliations r ON r.id=ri.reconciliation_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
            ORDER BY r.id DESC LIMIT 1
          ),
          holder_label=COALESCE(NULLIF((
            SELECT r.from_label
            FROM cash_settlement_reconciliation_items ri
            JOIN cash_settlement_reconciliations r ON r.id=ri.reconciliation_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
            ORDER BY r.id DESC LIMIT 1
          ),''), holder_label),
          updated_at=CURRENT_TIMESTAMP
      WHERE EXISTS (
        SELECT 1 FROM cash_settlement_reconciliation_items ri
        JOIN cash_settlement_reconciliations r ON r.id=ri.reconciliation_id
        WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
          AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
      );

      UPDATE bookkeeping_entries
      SET holder_role=(
            SELECT LOWER(r.from_role)
            FROM cash_settlement_request_items ri
            JOIN cash_settlement_requests r ON r.id=ri.request_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
              AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
            ORDER BY CASE r.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, r.id DESC
            LIMIT 1
          ),
          holder_entity_id=(
            SELECT r.from_entity_id
            FROM cash_settlement_request_items ri
            JOIN cash_settlement_requests r ON r.id=ri.request_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
              AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
            ORDER BY CASE r.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, r.id DESC
            LIMIT 1
          ),
          holder_label=COALESCE(NULLIF((
            SELECT r.from_label
            FROM cash_settlement_request_items ri
            JOIN cash_settlement_requests r ON r.id=ri.request_id
            WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
              AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
            ORDER BY CASE r.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, r.id DESC
            LIMIT 1
          ),''), holder_label),
          updated_at=CURRENT_TIMESTAMP
      WHERE EXISTS (
        SELECT 1 FROM cash_settlement_request_items ri
        JOIN cash_settlement_requests r ON r.id=ri.request_id
        WHERE ri.bookkeeping_entry_id=bookkeeping_entries.id
          AND LOWER(COALESCE(r.from_role,'')) IN ('cashier','collector','technician','sales')
      );
    `
  },
  {
    id: '20261022_005_restore_legacy_cash_channels',
    description: 'Pulihkan transaksi tunai lama yang keliru dianggap transfer hanya karena memiliki kode unik',
    sql: `
      UPDATE invoices
      SET payment_channel='cash', payment_provider='',
          financial_account_id=(SELECT id FROM financial_accounts WHERE code='CASH_OFFICE')
      WHERE status='paid'
        AND datetime(COALESCE(paid_at, created_at)) < datetime('2026-10-21 12:00:00')
        AND LOWER(COALESCE(payment_channel,''))='bank_transfer'
        AND COALESCE(payment_provider,'')=''
        AND COALESCE(qris_unique_code,0)>0
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%transfer%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%bank%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%bri%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%brimo%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%online%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%payment gateway%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%tripay%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%doku%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%qris%'
        AND LOWER(COALESCE(paid_by_name,'')) NOT LIKE '%dana%'
        AND (
          LOWER(COALESCE(paid_by_name,'')) LIKE 'admin%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE '%tunai%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE '%cash%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE 'kasir%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE 'kolektor%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE 'teknisi%'
          OR LOWER(COALESCE(paid_by_name,'')) LIKE 'sales%'
          OR EXISTS (
            SELECT 1 FROM cashiers s
            WHERE LOWER(TRIM(COALESCE(s.name,'')))=LOWER(TRIM(invoices.paid_by_name))
               OR LOWER(TRIM(COALESCE(s.username,'')))=LOWER(TRIM(invoices.paid_by_name))
          )
          OR EXISTS (
            SELECT 1 FROM technicians s
            WHERE LOWER(TRIM(COALESCE(s.name,'')))=LOWER(TRIM(invoices.paid_by_name))
               OR LOWER(TRIM(COALESCE(s.username,'')))=LOWER(TRIM(invoices.paid_by_name))
          )
          OR EXISTS (
            SELECT 1 FROM collectors s
            WHERE LOWER(TRIM(COALESCE(s.name,'')))=LOWER(TRIM(invoices.paid_by_name))
               OR LOWER(TRIM(COALESCE(s.username,'')))=LOWER(TRIM(invoices.paid_by_name))
          )
        );

      UPDATE bookkeeping_entries
      SET payment_channel='cash', payment_provider='', payment_method='cash',
          financial_account_id=(SELECT id FROM financial_accounts WHERE code='CASH_OFFICE'),
          holder_role='unassigned', holder_entity_id=NULL, holder_label='Belum ditentukan',
          updated_at=CURRENT_TIMESTAMP
      WHERE source_type='invoice' AND invoice_id IN (
        SELECT id FROM invoices
        WHERE status='paid' AND LOWER(COALESCE(payment_channel,''))='cash'
          AND financial_account_id=(SELECT id FROM financial_accounts WHERE code='CASH_OFFICE')
      )
        AND LOWER(COALESCE(payment_channel,''))='bank_transfer'
        AND COALESCE(payment_provider,'')='';
    `
  },
  {
    id: '20261029_001_customer_registration_location',
    description: 'Verified house location and GPS accuracy for interactive registrations',
    sql: `
      ALTER TABLE customers ADD COLUMN location_landmark TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN location_source TEXT NOT NULL DEFAULT '';
      ALTER TABLE customers ADD COLUMN location_accuracy_m REAL;
      ALTER TABLE customers ADD COLUMN location_confirmed_at TEXT;
    `
  },
  {
    id: '20261029_002_customer_registration_safety',
    description: 'Idempotent interactive customer registration',
    sql: `
      ALTER TABLE customers ADD COLUMN registration_key TEXT;
      CREATE UNIQUE INDEX idx_customers_registration_key ON customers(registration_key)
        WHERE registration_key IS NOT NULL AND registration_key<>'';
    `
  }
];

module.exports.push(require('./operationalExceptionObservations'));
module.exports.push(require('./operationalAiConversations'));
module.exports.push(require('./salesMonthlyIncentives'));
module.exports.push(require('./customerAnnouncements'));
module.exports.push({
  id: '20261118_001_customer_installer',
  description: 'Installation technician and recorded name on customer registration forms',
  sql: `
    ALTER TABLE customers ADD COLUMN installer_technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL;
    ALTER TABLE customers ADD COLUMN installer_name TEXT NOT NULL DEFAULT '';
  `
});
module.exports.push({
  id: '20261118_002_customer_code_aliases',
  description: 'Preserve old customer codes after a billing prefix change',
  sql: `
    CREATE TABLE customer_code_aliases (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `
});

module.exports.push(require('./networkEditorRequests'));

module.exports.push(require('./networkIncidentTasks'));
