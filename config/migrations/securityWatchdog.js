module.exports = { id:'20261104_002_security_watchdog', description:'Pemantauan login, insiden keamanan, cursor router dan pengiriman peringatan', sql:`
CREATE TABLE IF NOT EXISTS security_watchdog_buckets (
 source TEXT NOT NULL, ip TEXT NOT NULL, minute INTEGER NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(source,ip,minute,kind)
);
CREATE TABLE IF NOT EXISTS security_watchdog_incidents (
 id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, ip TEXT NOT NULL, kind TEXT NOT NULL,
 count INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, limited_until INTEGER,
 acknowledged_at INTEGER, acknowledged_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_security_incident_recent ON security_watchdog_incidents(source,ip,kind,last_at);
CREATE TABLE IF NOT EXISTS security_watchdog_sources (
 source TEXT PRIMARY KEY, checked_at INTEGER, successful_at INTEGER, state TEXT NOT NULL, baseline_at INTEGER
);
CREATE TABLE IF NOT EXISTS security_watchdog_seen (
 source TEXT NOT NULL, fingerprint TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY(source,fingerprint)
);
CREATE TABLE IF NOT EXISTS security_watchdog_deliveries (
 id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER NOT NULL, channel TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
 job_ids TEXT NOT NULL DEFAULT '[]', updated_at INTEGER, UNIQUE(incident_id,channel)
);
` };
