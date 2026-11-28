module.exports={id:'20261104_003_security_watchdog_protection',description:'Kebijakan dan bukti blokir pengelolaan router sementara',sql:`
CREATE TABLE IF NOT EXISTS security_watchdog_policies (
 router_id INTEGER PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'paused', owner TEXT NOT NULL,
 allowlist_json TEXT NOT NULL DEFAULT '[]', ports TEXT NOT NULL, configured_at INTEGER NOT NULL,
 verified_at INTEGER, last_state TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS security_watchdog_blocks (
 id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL, router_id INTEGER NOT NULL,
 ip TEXT NOT NULL, trigger_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
 created_at INTEGER NOT NULL, verified_at INTEGER, expires_at INTEGER, released_at INTEGER, released_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_blocks_router ON security_watchdog_blocks(router_id,ip,created_at);
`};
