'use strict';
const Database = require('better-sqlite3');
const path = require('path');
const { normalizePhoneDigits } = require('./phoneService');
const GAP = 30 * 60 * 1000;
const DAY = 86400000;
const wibDay = ms => new Date(ms + 7 * 3600000).toISOString().slice(0, 10);
const iso = ms => new Date(ms).toISOString();
const validPhone = value => /^628\d{8,11}$/.test(value);
function windowStart(ms) {
  const day = wibDay(ms), start = Date.parse(day + 'T09:00:00+07:00'), end = Date.parse(day + 'T17:00:00+07:00');
  return ms < start ? start : ms >= end ? start + DAY : ms;
}
function localSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS customer_app_access (
    customer_id INTEGER PRIMARY KEY, first_access_at TEXT NOT NULL, source TEXT NOT NULL
  )`);
}
function createService({ database, ledger, tenant, sources, settings, enqueue, now = Date.now }) {
  localSchema(database);
  ledger.exec(`CREATE TABLE IF NOT EXISTS app_invitation_access (
    identity TEXT PRIMARY KEY, phone TEXT, first_access_at TEXT NOT NULL, source TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_app_invitation_access_phone ON app_invitation_access(phone);
  CREATE TABLE IF NOT EXISTS app_invitation_exclusions (
    phone TEXT PRIMARY KEY, actor TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_invitations (
    id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, tenant TEXT NOT NULL, customer_id INTEGER NOT NULL,
    customer_name TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    scheduled_at TEXT NOT NULL, scheduled_day TEXT NOT NULL, created_at TEXT NOT NULL,
    actor TEXT NOT NULL, attempted_at TEXT, finished_at TEXT, reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_app_invitations_schedule ON app_invitations(scheduled_day, scheduled_at)`);
  const has = (db, table) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  function recordAccess(customerId, source = 'otp-request') {
    database.prepare('INSERT OR IGNORE INTO customer_app_access(customer_id,first_access_at,source) VALUES(?,?,?)')
      .run(Number(customerId), iso(now()), source);
  }
  function scan() {
    const all = [], recent = new Set(), phoneCounts = new Map();
    const access = ledger.prepare('INSERT OR IGNORE INTO app_invitation_access(identity,phone,first_access_at,source) VALUES(?,?,?,?)');
    // Peer failures propagate: incomplete evidence must never turn into a recipient list.
    for (const src of sources()) {
      const db = src.db, customers = db.prepare('SELECT id,name,phone,status,customer_code FROM customers ORDER BY id').all();
      const seen = new Map();
      for (const table of ['customer_mobile_auth_challenges', 'customer_mobile_tokens', 'customer_app_access']) {
        if (has(db, table)) for (const row of db.prepare('SELECT DISTINCT customer_id FROM ' + table).all()) seen.set(Number(row.customer_id), table);
      }
      if (has(db, 'customer_sessions')) {
        for (const row of db.prepare('SELECT sess FROM customer_sessions').all()) {
          try { const s = JSON.parse(row.sess); const id = Number(s.customerId || s.pending_login?.customerId); if (id) seen.set(id, 'portal-session'); } catch (_) { /* malformed sessions are not evidence */ }
        }
      }
      for (const c of customers) {
        const phone = normalizePhoneDigits(c.phone), identity = src.tenant + ':' + c.id;
        if (seen.has(c.id)) access.run(identity, phone, iso(now()), seen.get(c.id));
        // Retain evidence on a customer even after their registered phone changes.
        if (ledger.prepare('SELECT 1 FROM app_invitation_access WHERE identity=?').get(identity)) {
          access.run('phone:' + identity + ':' + phone, phone, iso(now()), 'known-customer');
        }
        if (validPhone(phone) && c.status === 'active') phoneCounts.set(phone, (phoneCounts.get(phone) || 0) + 1);
        all.push({ ...c, phone, identity, tenant: src.tenant });
      }
      if (has(db, 'notification_jobs')) for (const row of db.prepare(`SELECT recipient FROM notification_jobs
        WHERE channel='whatsapp' AND job_type<>'app_invitation' AND
        (status IN ('pending','processing') OR (status='sent' AND datetime(COALESCE(completed_at,updated_at))>=datetime(?)))`).all(iso(now() - 3 * DAY))) {
        recent.add(normalizePhoneDigits(row.recipient));
      }
    }
    const used = new Set(ledger.prepare('SELECT phone FROM app_invitation_access').all().map(r => r.phone));
    const excluded = new Set(ledger.prepare('SELECT phone FROM app_invitation_exclusions').all().map(r => r.phone));
    const invitations = new Map(ledger.prepare('SELECT * FROM app_invitations').all().map(r => [r.phone, r]));
    const rows = all.filter(c => c.tenant === tenant).map(c => {
      const invitation = invitations.get(c.phone);
      const state = used.has(c.phone) ? 'used' : excluded.has(c.phone) ? 'excluded' : invitation ? invitation.status :
        c.status !== 'active' ? 'inactive' : !validPhone(c.phone) ? 'invalid' : phoneCounts.get(c.phone) > 1 ? 'shared' : recent.has(c.phone) ? 'recent' : 'eligible';
      return { ...c, state, invitation, sharedPhone: phoneCounts.get(c.phone) > 1 };
    });
    return { rows, recent, used, excluded };
  }
  function message(customer) {
    const s = settings(), base = String(s.app_invitation_portal_url || '').replace(/\/$/, '');
    const url = new URL(base + '/customer/login');
    if (url.protocol !== 'https:') throw Error('Tautan aplikasi harus HTTPS.');
    return `Halo Bapak/Ibu ${String(customer.name).replace(/[\r\n*]/g, ' ').slice(0, 80)},\n\nKini cek dan bayar tagihan, chat bantuan, serta lihat info layanan bisa lewat aplikasi ${String(s.company_header || 'SICKAS').replace(/[\r\n*]/g, ' ').slice(0, 60)}.\n\nUnduh melalui tombol *Instal Aplikasi Pelanggan* di sini:\n${url.href}\n\nMasuk dengan ID pelanggan *${customer.customer_code || customer.id}*, lalu minta kode OTP. Aplikasi ini opsional; pembayaran tetap bisa seperti biasa.\n\nAjakan ini dikirim satu kali. Jika tidak ingin menerima ajakan, beri tahu admin.`;
  }
  function snapshot({ page = 1, filter = 'all', q = '' } = {}) {
    const scanned = scan(), query = String(q).toLowerCase().trim().slice(0, 80);
    const counts = {};
    for (const c of scanned.rows) counts[c.state] = (counts[c.state] || 0) + 1;
    const filtered = scanned.rows.filter(c => (filter === 'all' || c.state === filter) && (!query || [c.name, c.phone, c.customer_code].some(v => String(v || '').toLowerCase().includes(query))));
    const pages = Math.max(1, Math.ceil(filtered.length / 20)), current = Math.max(1, Math.min(pages, Number.parseInt(page, 10) || 1));
    return { rows: filtered.slice((current - 1) * 20, current * 20), counts, page: current, pages, count: filtered.length,
      q: String(q).slice(0, 80), filter, preview: message({ name: 'Nama Pelanggan', customer_code: 'ID-PELANGGAN' }),
      today: ledger.prepare('SELECT COUNT(*) n FROM app_invitations WHERE scheduled_day=?').get(wibDay(now())).n,
      history: ledger.prepare('SELECT * FROM app_invitations WHERE tenant=? ORDER BY id DESC LIMIT 20').all(tenant) };
  }
  function schedule(ids, actor, consent) {
    if (!consent) throw Error('Pastikan pelanggan terpilih bersedia dihubungi melalui WhatsApp.');
    const selected = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))];
    if (!selected.length || selected.length > 5 || selected.some(id => !Number.isSafeInteger(id) || id <= 0)) throw Error('Pilih 1 sampai 5 pelanggan.');
    if (!settings().whatsapp_enabled) throw Error('WhatsApp belum diaktifkan.');
    const rows = scan().rows;
    const reserved = ledger.transaction(() => {
      const customers = selected.map(id => rows.find(c => c.id === id));
      for (const c of customers) {
        if (!c || c.state !== 'eligible' || ledger.prepare('SELECT 1 FROM app_invitations WHERE phone=?').get(c.phone) || ledger.prepare('SELECT 1 FROM app_invitation_access WHERE phone=?').get(c.phone)) throw Error('Pilihan sudah berubah atau tidak memenuhi syarat. Perbarui daftar.');
      }
      let slot = windowStart(now());
      const last = ledger.prepare('SELECT MAX(scheduled_at) last FROM app_invitations').get().last;
      if (last) slot = windowStart(Math.max(slot, Date.parse(last) + GAP));
      const day = wibDay(slot);
      const count = ledger.prepare('SELECT COUNT(*) n FROM app_invitations WHERE scheduled_day=?').get(day).n;
      if (count + customers.length > 5) throw Error('Batas gabungan 5 nomor per hari tercapai. Pilih lebih sedikit atau lanjutkan besok.');
      if (wibDay(slot + (customers.length - 1) * GAP) !== day || windowStart(slot + (customers.length - 1) * GAP) !== slot + (customers.length - 1) * GAP) throw Error('Waktu pengiriman hari ini tidak cukup. Lanjutkan besok.');
      return customers.map(c => {
        const scheduled = iso(slot); slot += GAP;
        const result = ledger.prepare(`INSERT INTO app_invitations(phone,tenant,customer_id,customer_name,message,scheduled_at,scheduled_day,created_at,actor)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(c.phone, tenant, c.id, c.name, message(c), scheduled, day, iso(now()), String(actor).slice(0, 120));
        return ledger.prepare('SELECT * FROM app_invitations WHERE id=?').get(result.lastInsertRowid);
      });
    }).immediate();
    for (const r of reserved) {
      try { enqueue(r); }
      catch (e) { ledger.prepare("UPDATE app_invitations SET status='failed',reason=? WHERE id=?").run('Gagal mengantre: ' + e.message, r.id); }
    }
    return reserved.map(r => ledger.prepare('SELECT * FROM app_invitations WHERE id=?').get(r.id));
  }
  function exclude(customerId, actor) {
    const c = database.prepare('SELECT phone FROM customers WHERE id=?').get(Number(customerId));
    const phone = normalizePhoneDigits(c?.phone);
    if (!validPhone(phone)) throw Error('Nomor WhatsApp tidak valid.');
    ledger.prepare('INSERT OR IGNORE INTO app_invitation_exclusions(phone,actor,created_at) VALUES(?,?,?)').run(phone, String(actor).slice(0, 120), iso(now()));
    ledger.prepare("UPDATE app_invitations SET status='cancelled',reason='Dikecualikan admin' WHERE phone=? AND status='queued'").run(phone);
  }
  function cancel() {
    return ledger.prepare("UPDATE app_invitations SET status='cancelled',reason='Dihentikan admin',finished_at=? WHERE status='queued'").run(iso(now())).changes;
  }
  async function deliver(id, send) {
    const r = ledger.prepare('SELECT * FROM app_invitations WHERE id=? AND tenant=?').get(Number(id), tenant);
    if (!r || r.status !== 'queued' || r.attempted_at) return { discarded: true, reason: 'Ajakan sudah diproses atau dibatalkan' };
    let scanned;
    try { scanned = scan(); }
    catch (e) {
      ledger.prepare("UPDATE app_invitations SET status='failed',reason=?,finished_at=? WHERE id=? AND status='queued'").run('Bukti penggunaan tidak lengkap: ' + e.message, iso(now()), r.id);
      e.retryable = false; throw e;
    }
    const c = scanned.rows.find(c => c.id === r.customer_id);
    let reason = !settings().whatsapp_enabled ? 'WhatsApp dinonaktifkan' :
      !c || c.status !== 'active' ? 'Pelanggan tidak aktif' : c.phone !== r.phone ? 'Nomor berubah' :
      scanned.used.has(r.phone) ? 'Sudah meminta OTP atau masuk aplikasi' : scanned.excluded.has(r.phone) ? 'Dikecualikan admin' :
      c.sharedPhone ? 'Nomor terhubung ke beberapa akun aktif' : scanned.recent.has(r.phone) ? 'Ada pesan WhatsApp lain dalam 72 jam' : '';
    if (reason) { ledger.prepare("UPDATE app_invitations SET status='skipped',reason=?,finished_at=? WHERE id=? AND status='queued'").run(reason, iso(now()), r.id); return { discarded: true, reason }; }
    const claim = ledger.transaction(() => {
      const recent = ledger.prepare('SELECT MAX(attempted_at) last FROM app_invitations').get().last;
      let next = windowStart(Math.max(now(), Date.parse(r.scheduled_at), recent ? Date.parse(recent) + GAP : 0));
      // Daily attempt quota uses WIB, including delayed jobs after a worker restart.
      const attemptedToday = ledger.prepare('SELECT attempted_at FROM app_invitations WHERE attempted_at>=?').all(iso(Date.parse(wibDay(now()) + 'T00:00:00+07:00'))).length;
      if (attemptedToday >= 5) next = windowStart(Date.parse(wibDay(now()) + 'T09:00:00+07:00') + DAY);
      if (next > now()) return { deferredUntil: iso(next) };
      return ledger.prepare("UPDATE app_invitations SET status='sending',attempted_at=? WHERE id=? AND status='queued' AND attempted_at IS NULL").run(iso(now()), r.id).changes === 1 ? null : { discarded: true, reason: 'Ajakan sudah diambil worker lain' };
    }).immediate();
    if (claim) return claim;
    try {
      // Reserve before gateway I/O. A crash or ambiguous delivery is never retried automatically.
      const ok = await send(r.phone, r.message);
      if (!ok) throw Error('Gateway tidak mengonfirmasi pengiriman');
      ledger.prepare("UPDATE app_invitations SET status='sent',finished_at=? WHERE id=?").run(iso(now()), r.id);
    } catch (e) {
      ledger.prepare("UPDATE app_invitations SET status='failed',reason=?,finished_at=? WHERE id=?").run(String(e.message).slice(0, 500), iso(now()), r.id);
      e.retryable = false; throw e;
    }
  }
  return { recordAccess, snapshot, schedule, exclude, cancel, deliver };
}
let cached;
function getService() {
  if (cached) return cached;
  const db = require('../config/database'), settings = () => require('../config/settingsManager').getSettingsWithCache();
  const s = settings(), tenant = String(s.port || process.env.PORT || path.basename(path.resolve(__dirname, '..')));
  const ledger = new Database(path.resolve(s.app_invitation_ledger_path || path.join(path.dirname(db.name), 'app-invitations.db')));
  ledger.pragma('journal_mode=WAL'); ledger.pragma('busy_timeout=5000');
  let peer;
  cached = createService({ database: db, ledger, tenant, settings,
    sources: () => {
      const sources = [{ db, tenant }];
      if (s.app_invitation_peer_db) {
        if (!peer) peer = new Database(s.app_invitation_peer_db, { readonly: true, fileMustExist: true });
        sources.push({ db: peer, tenant: String(s.app_invitation_peer_tenant) });
      }
      return sources;
    },
    enqueue: r => {
      const job = require('./notificationQueueService').enqueueJob({ channel: 'whatsapp', jobType: 'app_invitation', recipient: r.phone,
        payload: { invitationId: r.id }, dedupeKey: 'app-invitation:' + r.phone, maxAttempts: 1, priority: 1 });
      db.prepare("UPDATE notification_jobs SET run_at=? WHERE id=? AND status='pending'").run(r.scheduled_at, job.id);
    }
  });
  return cached;
}
function recordAccess(customerId, source) {
  // Store locally even when the shared invitation ledger is unavailable. OTP login must keep working.
  try { const db = require('../config/database'); localSchema(db); db.prepare('INSERT OR IGNORE INTO customer_app_access VALUES(?,?,?)').run(Number(customerId), iso(Date.now()), source); }
  catch (e) { require('../config/logger').logger.error('[AppInvitation] Gagal mencatat akses: ' + e.message); }
}
module.exports = { createService, getService, recordAccess, windowStart, wibDay };
