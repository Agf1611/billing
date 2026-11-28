'use strict';
const db = require('../config/database');
const accounts = require('./financialAccountService');
const crypto = require('crypto');

function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
function date(value) {
  const s = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s || s > today()) throw Error('Tanggal harus valid dan tidak melewati hari ini (WIB).');
  return s;
}
function init() {
  db.exec(`CREATE TABLE IF NOT EXISTS cash_daily_closings (
    id INTEGER PRIMARY KEY, closing_date TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL CHECK(status IN ('pending','approved','reopened')),
    snapshot TEXT NOT NULL, fingerprint TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    submitted_by TEXT NOT NULL, submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_by TEXT, reviewed_at TEXT, review_note TEXT
  );
  CREATE TABLE IF NOT EXISTS cash_daily_closing_events (
    id INTEGER PRIMARY KEY, closing_id INTEGER NOT NULL REFERENCES cash_daily_closings(id),
    revision INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
    payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`);
}
function actorName(actor) {
  if (!actor || !['admin','cashier'].includes(actor.role) || !actor.name) throw Error('Akses tutup kas tidak diizinkan.');
  return `${actor.role}: ${String(actor.name).slice(0, 160)}`;
}
function event(row, action, actor, payload) {
  db.prepare('INSERT INTO cash_daily_closing_events(closing_id,revision,action,actor,payload) VALUES(?,?,?,?,?)').run(row.id, row.revision, action, actorName(actor), JSON.stringify(payload));
}
function position(day) {
  date(day);
  return db.transaction(() => {
  const rows = accounts.getAccountBalances({ asOf: day });
  // Include source rows, not just a net total: equal-value corrections must also require review.
  const sources = [
    db.prepare('SELECT id,code,opening_date,opening_balance,is_active FROM financial_accounts ORDER BY id').all(),
    db.prepare('SELECT id,type,amount,entry_date,status,holder_role,holder_entity_id,financial_account_id,payment_channel FROM bookkeeping_entries WHERE date(entry_date)<=date(?) ORDER BY id').all(day),
    db.prepare('SELECT id,from_account_id,to_account_id,amount,transfer_date FROM financial_account_transfers WHERE date(transfer_date)<=date(?) ORDER BY id').all(day),
    db.prepare('SELECT id,from_role,to_role,from_entity_id,to_entity_id,amount,settlement_date,reporting_scope FROM cash_settlements WHERE date(settlement_date)<=date(?) ORDER BY id').all(day)
  ];
  return { rows, fingerprint: crypto.createHash('sha256').update(JSON.stringify(sources)).digest('hex') };
  })();
}
function submit(data, actor) {
  init(); actorName(actor);
  return db.transaction(() => {
    const day = date(data.closing_date), current = position(day);
    if (data.fingerprint !== current.fingerprint) throw Error('Transaksi berubah ketika formulir diisi. Muat ulang dan periksa saldo terbaru.');
    const existing = db.prepare('SELECT * FROM cash_daily_closings WHERE closing_date=?').get(day);
    if (existing && existing.status !== 'reopened') throw Error('Tanggal ini sudah diajukan. Admin harus membuka pemeriksaan ulang terlebih dahulu.');
    const counted = data.counted || {};
    const snapshot = current.rows.map(a => {
      if (a.opening_date > day) throw Error('Tanggal lebih awal dari saldo awal akun. Pilih tanggal yang sesuai.');
      const raw = String(counted[a.id] ?? '').trim();
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error('Isi saldo nyata setiap akun dalam rupiah bulat, termasuk 0 jika kosong.');
      return { id: a.id, code: a.code, name: a.name, expected: a.currentBalance, counted: Number(raw), difference: Number(raw) - a.currentBalance };
    });
    if (!snapshot.length) throw Error('Belum ada akun keuangan aktif.');
    const note = String(data.note || '').trim().slice(0, 2000);
    if (snapshot.some(a => a.difference !== 0) && note.length < 5) throw Error('Jelaskan selisih saldo sebelum mengajukan pemeriksaan.');
    let id;
    if (existing) {
      id = existing.id;
      db.prepare("UPDATE cash_daily_closings SET revision=revision+1,status='pending',snapshot=?,fingerprint=?,note=?,submitted_by=?,submitted_at=CURRENT_TIMESTAMP,reviewed_by=NULL,reviewed_at=NULL,review_note=NULL WHERE id=?").run(JSON.stringify(snapshot), current.fingerprint, note, actorName(actor), id);
    } else id = db.prepare("INSERT INTO cash_daily_closings(closing_date,status,snapshot,fingerprint,note,submitted_by) VALUES(?,'pending',?,?,?,?)").run(day, JSON.stringify(snapshot), current.fingerprint, note, actorName(actor)).lastInsertRowid;
    const row = db.prepare('SELECT * FROM cash_daily_closings WHERE id=?').get(id);
    event(row, 'submit', actor, { snapshot, note });
    return row;
  }).immediate();
}
function review(id, revision, action, reason, actor) {
  init(); actorName(actor);
  if (actor.role !== 'admin') throw Error('Hanya admin yang boleh memeriksa atau membuka kembali tutup kas.');
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM cash_daily_closings WHERE id=?').get(Number(id));
    if (!row || Number(revision) !== row.revision) throw Error('Data telah berubah. Muat ulang sebelum melanjutkan.');
    const note = String(reason || '').trim().slice(0, 2000);
    if (action === 'approve') {
      if (row.status !== 'pending') throw Error('Tutup kas ini tidak sedang menunggu pemeriksaan.');
      if (position(row.closing_date).fingerprint !== row.fingerprint) throw Error('Transaksi telah berubah sejak pengajuan. Buka pemeriksaan ulang dan hitung kembali.');
      if (JSON.parse(row.snapshot).some(a => a.difference !== 0) && note.length < 5) throw Error('Admin wajib mencatat tindak lanjut selisih.');
    } else if (action === 'reopen') {
      if (row.status === 'reopened' || note.length < 5) throw Error('Isi alasan membuka pemeriksaan ulang (minimal 5 karakter).');
    } else throw Error('Tindakan tidak valid.');
    db.prepare('UPDATE cash_daily_closings SET status=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP,review_note=? WHERE id=?').run(action === 'approve' ? 'approved' : 'reopened', actorName(actor), note, row.id);
    event(row, action, actor, { previousStatus: row.status, note });
    return { ...row, status: action === 'approve' ? 'approved' : 'reopened' };
  }).immediate();
}
function dashboard(day = today(), page = 1) {
  init(); day = date(day);
  const current = position(day);
  const selected = db.prepare('SELECT * FROM cash_daily_closings WHERE closing_date=?').get(day);
  const selectedRow = selected ? { ...selected, accounts: JSON.parse(selected.snapshot), changed: selected.fingerprint !== current.fingerprint } : null;
  const count = db.prepare('SELECT COUNT(*) n FROM cash_daily_closings').get().n;
  const pages = Math.max(1, Math.ceil(count / 10));
  page = Math.max(1, Math.min(pages, Number.parseInt(page, 10) || 1));
  const history = db.prepare('SELECT * FROM cash_daily_closings ORDER BY closing_date DESC LIMIT 10 OFFSET ?').all((page - 1) * 10).map(r => ({ ...r, accounts: JSON.parse(r.snapshot) }));
  const events = selected ? db.prepare('SELECT * FROM cash_daily_closing_events WHERE closing_id=? ORDER BY id DESC LIMIT 30').all(selected.id) : [];
  const pending = db.prepare("SELECT id,closing_date FROM cash_daily_closings WHERE status='pending' ORDER BY closing_date LIMIT 10").all();
  const unassigned = accounts.listUnassignedEntries({ limit: 10 });
  const settlements = db.prepare("SELECT id,request_code,from_label AS staff_name,amount AS total_amount FROM cash_settlement_requests WHERE status='pending' ORDER BY id LIMIT 10").all();
  return { day, current: current.rows, fingerprint: current.fingerprint, selected: selectedRow, history, events, pending, unassigned, settlements, page, pages, count };
}
module.exports = { init, today, position, submit, review, dashboard };
