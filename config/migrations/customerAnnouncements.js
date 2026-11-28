module.exports={
  id:'20261114_002_customer_announcements',
  description:'Draf pengumuman dengan prioritas, penerima, dan masa tayang',
  sql:`
    CREATE TABLE customer_announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,body TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0 CHECK(priority BETWEEN 0 AND 2),
      target_type TEXT NOT NULL CHECK(target_type IN ('all','active','suspended','area','customer')),
      target_id INTEGER,
      send_push INTEGER NOT NULL DEFAULT 0,send_whatsapp INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','withdrawn')),
      message_log_id INTEGER REFERENCES customer_message_logs(id) ON DELETE SET NULL,
      created_by TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      published_at TEXT,withdrawn_at TEXT
    );
    ALTER TABLE customer_portal_notifications ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE customer_portal_notifications ADD COLUMN expires_at TEXT;
    CREATE INDEX idx_portal_notifications_priority ON customer_portal_notifications(customer_id,priority DESC,id DESC);
  `
};
