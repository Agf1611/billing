module.exports={id:'20261103_002_operational_ai_actions',description:'Konfirmasi tindak lanjut asisten terikat sesi dan idempotensi',sql:`
CREATE TABLE operational_ai_actions (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, client_key TEXT NOT NULL, actor_type TEXT NOT NULL,
 customer_id INTEGER NOT NULL, kind TEXT NOT NULL, task_id INTEGER, payload_json TEXT NOT NULL,
 fingerprint TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', result_json TEXT,
 expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT,
 UNIQUE(owner,client_key)
);
CREATE INDEX idx_ai_actions_owner ON operational_ai_actions(owner,created_at);
CREATE TABLE operational_ai_action_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, action_id TEXT NOT NULL, event TEXT NOT NULL,
 actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_ai_action_events_action ON operational_ai_action_events(action_id,id);
`};
