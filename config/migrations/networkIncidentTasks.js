module.exports = {
  id: '20261129_001_network_incident_tasks',
  description: 'Link monitoring incidents to existing field tasks and explicit NOC recovery verification',
  sql: `CREATE TABLE network_incident_tasks (
    incident_id INTEGER PRIMARY KEY REFERENCES mass_outage_incidents(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL UNIQUE REFERENCES technician_tasks(id) ON DELETE RESTRICT,
    asset_id INTEGER REFERENCES network_assets(id) ON DELETE SET NULL,
    assigned_by TEXT NOT NULL,
    assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    verified_by TEXT,
    verified_at TEXT,
    recovery_note TEXT NOT NULL DEFAULT ''
  );`
};
