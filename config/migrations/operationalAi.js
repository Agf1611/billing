module.exports = {
  id: '20261103_001_operational_ai',
  description: 'Batas pemakaian dan audit metadata asisten operasional',
  sql: `CREATE TABLE IF NOT EXISTS operational_ai_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ai_usage_date ON operational_ai_usage(created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_usage_actor ON operational_ai_usage(actor,created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_one_running ON operational_ai_usage(actor) WHERE status='running';`
};
