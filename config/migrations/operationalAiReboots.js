module.exports={id:'20261103_003_operational_ai_reboots',description:'Pelacakan reboot ACS tanpa retry pengiriman otomatis',sql:`
CREATE TABLE operational_ai_reboot_jobs (
 action_id TEXT PRIMARY KEY REFERENCES operational_ai_actions(id),device_id TEXT NOT NULL,
 instance_key TEXT NOT NULL,state TEXT NOT NULL,task_id TEXT,baseline_json TEXT NOT NULL,
 sent_at INTEGER NOT NULL,checked_at INTEGER NOT NULL DEFAULT 0,evidence_json TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX idx_ai_reboot_one_device ON operational_ai_reboot_jobs(instance_key,device_id)
 WHERE state IN ('sending','waiting_verification','unknown');
`};
