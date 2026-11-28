module.exports={id:'20261104_001_operational_ai_conversations',description:'Histori asisten per akun/peran dengan retensi terbatas',sql:`
CREATE TABLE IF NOT EXISTS operational_ai_conversations (
 id TEXT PRIMARY KEY, actor TEXT NOT NULL, role TEXT NOT NULL,
 title TEXT NOT NULL, customer_id INTEGER, period TEXT, permission_stamp TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 hidden_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_conversations_owner ON operational_ai_conversations(actor,role,updated_at);
CREATE TABLE IF NOT EXISTS operational_ai_messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES operational_ai_conversations(id) ON DELETE CASCADE,
 role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL, evidence_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_thread ON operational_ai_messages(conversation_id,id);
`};
