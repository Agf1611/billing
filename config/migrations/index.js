module.exports = [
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
  }
];
