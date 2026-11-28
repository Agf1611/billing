'use strict';
const crypto = require('crypto');
function identity(session = {}) {
  const role = session.isAdmin ? 'admin' : session.isCashier ? 'cashier' : '';
  if (!role) throw Error('Akses pemeriksaan tidak diizinkan.');
  const name = String(role === 'admin' ? session.adminUser || session.adminName || 'Admin' : session.cashierName || session.cashierUsername || 'Kasir');
  const id = role === 'admin' ? session.adminId || session.adminUser || session.adminName || name : session.cashierId || session.cashierUsername || name;
  return { role, name, key: `${role}:${id}` };
}
function createStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS payment_review_claims (
    verification_id INTEGER PRIMARY KEY REFERENCES customer_payment_verifications(id) ON DELETE CASCADE,
    owner_key TEXT NOT NULL, owner_name TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'reviewing',
    expires_at TEXT NOT NULL, token TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ); CREATE TABLE IF NOT EXISTS payment_review_events (
    id INTEGER PRIMARY KEY, verification_id INTEGER NOT NULL REFERENCES customer_payment_verifications(id) ON DELETE CASCADE,
    action TEXT NOT NULL, actor TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ); CREATE INDEX IF NOT EXISTS idx_payment_review_events_verification ON payment_review_events(verification_id,id);`);
  function event(id, action, actor, note = '') { db.prepare('INSERT INTO payment_review_events(verification_id,action,actor,note) VALUES(?,?,?,?)').run(id,action,actor.name,String(note).slice(0,500)); }
  function current(id) { return db.prepare("SELECT * FROM payment_review_claims WHERE verification_id=? AND datetime(expires_at)>datetime('now')").get(id) || null; }
  function claim(id, actor) {
    return db.transaction(() => {
      const item = db.prepare('SELECT status FROM customer_payment_verifications WHERE id=?').get(id);
      if (!item || item.status !== 'pending') throw Error('Permintaan sudah selesai atau tidak ditemukan.');
      const old = current(id);
      if (old && old.owner_key !== actor.key) throw Error(`Sedang diperiksa oleh ${old.owner_name}. Tunggu pemeriksaan selesai atau masa penanganan berakhir.`);
      if (old?.phase === 'processing') throw Error('Keputusan sedang disimpan. Jangan kirim ulang.');
      db.prepare(`INSERT INTO payment_review_claims(verification_id,owner_key,owner_name,phase,expires_at)
        VALUES(?,?,?,'reviewing',datetime('now','+20 minutes')) ON CONFLICT(verification_id) DO UPDATE SET
        owner_key=excluded.owner_key,owner_name=excluded.owner_name,phase='reviewing',expires_at=excluded.expires_at,token='',updated_at=CURRENT_TIMESTAMP`).run(id,actor.key,actor.name);
      if (!old) event(id,'claim',actor);
      return current(id);
    }).immediate();
  }
  function release(id, actor) {
    return db.transaction(() => {
      const row = current(id);
      if (!row || row.owner_key !== actor.key || row.phase === 'processing') throw Error('Hanya petugas yang menangani yang dapat melepas pemeriksaan sebelum keputusan disimpan.');
      db.prepare('DELETE FROM payment_review_claims WHERE verification_id=?').run(id); event(id,'release',actor);
    }).immediate();
  }
  function begin(id, actor) {
    return db.transaction(() => {
      claim(id,actor);
      const token = crypto.randomBytes(24).toString('hex');
      db.prepare("UPDATE payment_review_claims SET phase='processing',token=?,expires_at=datetime('now','+20 minutes'),updated_at=CURRENT_TIMESTAMP WHERE verification_id=? AND owner_key=?").run(token,id,actor.key);
      event(id,'processing',actor); return token;
    }).immediate();
  }
  function finish(id, actor, token, action, note = '') {
    return db.transaction(() => {
      const row = db.prepare('SELECT token FROM payment_review_claims WHERE verification_id=? AND owner_key=?').get(id,actor.key);
      if (!row || row.token !== token) throw Error('Pemeriksaan berubah; muat ulang halaman.');
      event(id,action,actor,note);
      if (action === 'retry') db.prepare("UPDATE payment_review_claims SET phase='reviewing',token='',expires_at=datetime('now','+20 minutes') WHERE verification_id=?").run(id);
      else db.prepare('DELETE FROM payment_review_claims WHERE verification_id=?').run(id);
    }).immediate();
  }
  return { current, claim, release, begin, finish };
}
let store;
function getStore() { return store || (store = createStore(require('../config/database'))); }
module.exports = { identity, createStore, getStore };
