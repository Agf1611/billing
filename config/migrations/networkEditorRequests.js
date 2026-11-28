module.exports = {
  id: '20261128_001_network_editor_requests',
  description: 'Durable idempotency receipts for network asset and cable edits',
  sql: `
    CREATE TABLE network_editor_requests (
      request_key TEXT PRIMARY KEY,
      actor TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('asset:create','asset:update','cable:create','cable:update')),
      fingerprint TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `
};
