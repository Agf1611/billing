'use strict';
const {randomUUID, createHash} = require('node:crypto');
const db = require('../config/database');
// Public applicants are kept outside customers until an admin completes registration.
db.exec(`CREATE TABLE IF NOT EXISTS public_customer_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'pending',
  fingerprint TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT, reviewed_by_name TEXT, review_note TEXT, approved_customer_id INTEGER REFERENCES customers(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_public_request_pending ON public_customer_requests(fingerprint) WHERE status='pending';`);
function submit(data) {
  const fingerprint = createHash('sha256').update(JSON.stringify([data.name.trim().toLowerCase(),data.phone.replace(/^0/,'62'),data.address.trim().toLowerCase(),String(data.package_id)])).digest('hex');
  return db.transaction(() => {
    const existing = db.prepare("SELECT id FROM public_customer_requests WHERE fingerprint=? AND status='pending'").get(fingerprint);
    if (existing) return {id:existing.id,duplicate:true};
    return {id:Number(db.prepare('INSERT INTO public_customer_requests(fingerprint,payload_json) VALUES(?,?)').run(fingerprint,JSON.stringify({...data,registration_key:randomUUID()})).lastInsertRowid),duplicate:false};
  })();
}
function list(status='pending') {
  return db.prepare('SELECT * FROM public_customer_requests WHERE status=? ORDER BY id DESC LIMIT 300').all(status).map(row=>({...row,payload:JSON.parse(row.payload_json)}));
}
function pending(id) {
  if (!/^[1-9]\d*$/.test(String(id))) throw new Error('ID pengajuan tidak valid.');
  const row = db.prepare("SELECT * FROM public_customer_requests WHERE id=? AND status='pending'").get(Number(id));
  if (!row) throw new Error('Pengajuan formulir sudah diproses atau tidak ditemukan. Buka kembali menu persetujuan.');
  return {...row,payload:JSON.parse(row.payload_json)};
}
function approve(id,customerId,actor) {
  const updated=db.prepare("UPDATE public_customer_requests SET status='approved',approved_customer_id=?,reviewed_by_name=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").run(customerId,actor,Number(id));
  if(updated.changes!==1)throw new Error('Pengajuan sudah diproses. Muat ulang daftar persetujuan.');
}
function reject(id,note,actor) {
  pending(id);
  const review=String(note||'').trim();
  if(!review||review.length>500)throw new Error('Isi alasan penolakan (maksimal 500 karakter).');
  const result=db.prepare("UPDATE public_customer_requests SET status='rejected',review_note=?,reviewed_by_name=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").run(review,actor,Number(id));
  if(result.changes!==1)throw new Error('Pengajuan sudah diproses.');
}
function count(){return Number(db.prepare("SELECT count(*) n FROM public_customer_requests WHERE status='pending'").get().n);}
module.exports={submit,list,pending,approve,reject,count};
