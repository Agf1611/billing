module.exports={id:'20261103_004_operational_exception_observations',description:'Simpan kondisi masalah yang diamati dan sudah ditutup admin',sql:`CREATE TABLE IF NOT EXISTS operational_exception_observations (
 exception_id INTEGER PRIMARY KEY REFERENCES operational_exceptions(id) ON DELETE CASCADE,
 observed_fingerprint TEXT NOT NULL DEFAULT '',
 dismissed_fingerprint TEXT NOT NULL DEFAULT '',
 condition_present INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`};
