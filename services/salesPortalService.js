const db = require('../config/database');
const { hashPassword, verifyPassword } = require('../config/passwords');
const { normalizePhoneDigits } = require('./phoneService');

const PIN_PATTERN = /^\d{6}$/;
const PROSPECT_STATUSES = ['pending', 'reviewed', 'rejected', 'converted'];
const ADMIN_RANGES = ['7', '30', '90', 'all'];

function text(value, max = 500) {
  return String(value || '').trim().slice(0, max);
}

function normalizeAdminRange(value) {
  const selected = String(value || '30').trim().toLowerCase();
  return ADMIN_RANGES.includes(selected) || /^20\d{2}-(0[1-9]|1[0-2])$/.test(selected) ? selected : '30';
}

function periodPredicate(column, range) {
  const selected = normalizeAdminRange(range);
  if (selected === 'all') return '1=1';
  if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(selected)) return `strftime('%Y-%m', ${column}, '+7 hours') = '${selected}'`;
  const days = Math.max(0, Number(selected) - 1);
  return `datetime(${column},'localtime') >= datetime('now','localtime','start of day','-${days} days')`;
}

function phone(value) {
  const normalized = normalizePhoneDigits(value);
  if (!/^62\d{9,13}$/.test(normalized)) throw new Error('Nomor HP tidak valid.');
  return normalized;
}

function getSales(id) {
  return db.prepare(`SELECT s.id,s.name,s.phone,s.notes,s.is_active,s.can_collect,s.collection_cash_limit,
    s.collection_incentive_mode,s.collection_incentive_value,a.phone_normalized,a.failed_attempts,a.locked_until,a.created_at AS account_created_at
    FROM sales_people s LEFT JOIN sales_accounts a ON a.sales_id=s.id WHERE s.id=?`).get(Number(id));
}

function assignedAreas(salesId) {
  return db.prepare(`SELECT a.id,a.name,a.code FROM service_areas a
    JOIN sales_area_assignments sa ON sa.area_id=a.id
    WHERE sa.sales_id=? AND a.is_active=1 ORDER BY a.sort_order,a.name`).all(Number(salesId));
}

function visiblePackages() {
  return db.prepare(`SELECT id,name,price,promo_price,promo_cycles,speed_down,speed_up,description,use_fup,fup_limit_gb
    FROM packages WHERE is_active=1 AND show_in_portal=1 ORDER BY price ASC,name COLLATE NOCASE ASC`).all();
}

function validateAreaIds(rawAreaIds) {
  const values = Array.isArray(rawAreaIds) ? rawAreaIds : [rawAreaIds];
  const areaIds = [...new Set(values.filter(Boolean).map(Number))];
  if (!areaIds.length) throw new Error('Pilih minimal satu wilayah kerja.');
  if (areaIds.some((value) => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Area tidak valid.');
  const placeholders = areaIds.map(() => '?').join(',');
  const count = db.prepare(`SELECT COUNT(*) AS total FROM service_areas WHERE is_active=1 AND id IN (${placeholders})`).get(...areaIds).total;
  if (Number(count) !== areaIds.length) throw new Error('Pilih hanya area aktif.');
  return areaIds;
}

function saveSalesProfile(data = {}, salesId = 0) {
  const id = Number(salesId || 0);
  const current = id ? db.prepare('SELECT * FROM sales_people WHERE id=?').get(id) : null;
  if (id && !current) throw new Error('Sales tidak ditemukan.');
  const name = text(data.name ?? current?.name, 140);
  if (!name) throw new Error('Nama sales wajib diisi.');
  const normalized = phone(data.phone ?? current?.phone);
  const pin = String(data.pin || '').trim();
  const previousAccount = id ? db.prepare('SELECT * FROM sales_accounts WHERE sales_id=?').get(id) : null;
  if ((!previousAccount || !id) && !PIN_PATTERN.test(pin)) throw new Error('PIN baru harus tepat 6 angka.');
  if (pin && !PIN_PATTERN.test(pin)) throw new Error('PIN harus tepat 6 angka.');
  const areaIds = validateAreaIds(data.area_ids);
  const notes = text(data.notes ?? current?.notes, 500);
  const isActive = String(data.is_active ?? current?.is_active ?? '1') === '0' ? 0 : 1;
  const rawCanCollect = Array.isArray(data.can_collect) ? data.can_collect[data.can_collect.length - 1] : (data.can_collect ?? current?.can_collect ?? '0');
  const canCollect = String(rawCanCollect) === '1' ? 1 : 0;
  const cashLimit = Math.max(0, Math.min(50000000, Math.round(Number(data.collection_cash_limit ?? current?.collection_cash_limit ?? 2000000) || 0)));
  const requestedIncentiveMode = String(data.collection_incentive_mode ?? current?.collection_incentive_mode ?? 'fixed');
  const incentiveMode = ['none','fixed','percentage'].includes(requestedIncentiveMode) ? requestedIncentiveMode : 'fixed';
  const incentiveValue = Math.max(0, Number(data.collection_incentive_value ?? current?.collection_incentive_value ?? 0) || 0);
  if (incentiveMode === 'percentage' && incentiveValue > 100) throw new Error('Persentase insentif penagihan maksimal 100%.');
  const duplicate = db.prepare('SELECT sales_id FROM sales_accounts WHERE phone_normalized=? AND sales_id<>?').get(normalized, id || 0);
  if (duplicate) throw new Error('Nomor HP sudah dipakai akun sales lain.');
  if (db.prepare('SELECT phone FROM sales_people WHERE id<>?').all(id || 0).some(row=>normalizePhoneDigits(row.phone)===normalized)) throw new Error('Nomor HP sudah dipakai sales lain.');

  return db.transaction(() => {
    let targetId = id;
    if (current) {
      db.prepare(`UPDATE sales_people SET name=?,phone=?,notes=?,is_active=?,can_collect=?,collection_cash_limit=?,
        collection_incentive_mode=?,collection_incentive_value=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(name, normalized, notes, isActive, canCollect, cashLimit, incentiveMode, incentiveValue, targetId);
    } else {
      targetId = Number(db.prepare(`INSERT INTO sales_people(name,phone,notes,is_active,can_collect,collection_cash_limit,
        collection_incentive_mode,collection_incentive_value) VALUES(?,?,?,?,?,?,?,?)`)
        .run(name, normalized, notes, isActive, canCollect, cashLimit, incentiveMode, incentiveValue).lastInsertRowid);
    }
    const account = db.prepare('SELECT pin_hash FROM sales_accounts WHERE sales_id=?').get(targetId);
    const pinHash = pin ? hashPassword(pin) : account?.pin_hash;
    if (!pinHash) throw new Error('PIN enam angka wajib diisi untuk akun baru.');
    db.prepare(`INSERT INTO sales_accounts(sales_id,phone_normalized,pin_hash)
      VALUES(?,?,?) ON CONFLICT(sales_id) DO UPDATE SET phone_normalized=excluded.phone_normalized,
      pin_hash=excluded.pin_hash,updated_at=CURRENT_TIMESTAMP`)
      .run(targetId, normalized, pinHash);
    if (pin) db.prepare('UPDATE sales_accounts SET failed_attempts=0,locked_until=NULL WHERE sales_id=?').run(targetId);
    db.prepare('DELETE FROM sales_area_assignments WHERE sales_id=?').run(targetId);
    const addArea = db.prepare('INSERT INTO sales_area_assignments(sales_id,area_id) VALUES(?,?)');
    areaIds.forEach((areaId) => addArea.run(targetId, areaId));
    return { salesId: targetId, areas: areaIds.length, created: !current };
  })();
}

function saveAccount(salesId, data = {}) {
  const current = db.prepare('SELECT * FROM sales_people WHERE id=?').get(Number(salesId));
  if (!current) throw new Error('Sales tidak ditemukan.');
  return saveSalesProfile({ ...data, name: current.name, notes: current.notes, is_active: current.is_active,
    can_collect: current.can_collect, collection_cash_limit: current.collection_cash_limit,
    collection_incentive_mode: current.collection_incentive_mode, collection_incentive_value: current.collection_incentive_value }, salesId);
}

function unlockAccount(salesId) {
  const result = db.prepare('UPDATE sales_accounts SET failed_attempts=0,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE sales_id=?').run(Number(salesId));
  if (!result.changes) throw new Error('Akun sales tidak ditemukan.');
  return getSales(salesId);
}

function listSalesProfiles(filters = {}) {
  const search = text(filters.search, 80);
  const status = String(filters.status || '').trim();
  const account = ['locked', 'missing_login', 'missing_area'].includes(String(filters.account || '').trim()) ? String(filters.account).trim() : '';
  const rows = db.prepare(`SELECT s.*,a.phone_normalized,a.failed_attempts,a.locked_until,
    CASE WHEN a.sales_id IS NULL THEN 0 ELSE 1 END AS has_account,
    GROUP_CONCAT(sa.area_id) AS area_ids,GROUP_CONCAT(ar.name, ' • ') AS area_names
    FROM sales_people s LEFT JOIN sales_accounts a ON a.sales_id=s.id
    LEFT JOIN sales_area_assignments sa ON sa.sales_id=s.id LEFT JOIN service_areas ar ON ar.id=sa.area_id
    WHERE (?='' OR s.name LIKE ? OR s.phone LIKE ?)
      AND (?='' OR (?='active' AND s.is_active=1) OR (?='inactive' AND s.is_active=0))
      AND (?='' OR (?='locked' AND a.locked_until IS NOT NULL AND datetime(a.locked_until)>datetime('now'))
        OR (?='missing_login' AND a.sales_id IS NULL)
        OR (?='missing_area' AND NOT EXISTS(SELECT 1 FROM sales_area_assignments mx WHERE mx.sales_id=s.id)))
    GROUP BY s.id ORDER BY s.is_active DESC,s.name COLLATE NOCASE ASC`)
    .all(search, `%${search}%`, `%${search}%`, status, status, status, account, account, account, account);
  return rows.map((row) => ({ ...row,
    areaIds: String(row.area_ids || '').split(',').filter(Boolean).map(Number),
    locked: Boolean(row.locked_until && Date.parse(`${String(row.locked_until).replace(' ', 'T')}Z`) > Date.now())
  }));
}

function authenticate(rawPhone, pin) {
  let normalized;
  try { normalized = phone(rawPhone); } catch (_) { return null; }
  const row = db.prepare(`SELECT a.*,s.name,s.is_active FROM sales_accounts a
    JOIN sales_people s ON s.id=a.sales_id WHERE a.phone_normalized=?`).get(normalized);
  if (!row || !row.is_active) return null;
  if (row.locked_until && Date.parse(`${row.locked_until.replace(' ', 'T')}Z`) > Date.now()) return null;
  if (!PIN_PATTERN.test(String(pin || '')) || !verifyPassword(pin, row.pin_hash)) {
    const attempts = Number(row.failed_attempts || 0) + 1;
    db.prepare(`UPDATE sales_accounts SET failed_attempts=?,locked_until=?,updated_at=CURRENT_TIMESTAMP WHERE sales_id=?`)
      .run(attempts >= 5 ? 0 : attempts, attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ') : null, row.sales_id);
    return null;
  }
  db.prepare('UPDATE sales_accounts SET failed_attempts=0,locked_until=NULL WHERE sales_id=?').run(row.sales_id);
  return { id: row.sales_id, name: row.name };
}

function getProspect(id) {
  return db.prepare(`SELECT p.*,s.name AS sales_name,a.name AS area_name,k.name AS package_name,
    k.price AS package_price,k.promo_price,k.speed_down,k.speed_up
    FROM sales_prospects p JOIN sales_people s ON s.id=p.sales_id
    LEFT JOIN service_areas a ON a.id=p.area_id LEFT JOIN packages k ON k.id=p.package_id WHERE p.id=?`).get(Number(id));
}

function getOwnedProspect(salesId, prospectId) {
  return db.prepare(`SELECT p.*,s.name AS sales_name,a.name AS area_name,k.name AS package_name,
    k.price AS package_price,k.promo_price,k.speed_down,k.speed_up
    FROM sales_prospects p JOIN sales_people s ON s.id=p.sales_id
    LEFT JOIN service_areas a ON a.id=p.area_id LEFT JOIN packages k ON k.id=p.package_id
    WHERE p.id=? AND p.sales_id=? AND p.submission_state='submitted'`).get(Number(prospectId), Number(salesId));
}

function prospectHistory(salesId, prospectId) {
  if (!getOwnedProspect(salesId, prospectId)) return [];
  return db.prepare('SELECT * FROM sales_prospect_events WHERE prospect_id=? ORDER BY id DESC').all(Number(prospectId));
}

function getOwnedDraft(salesId, prospectId) {
  return db.prepare("SELECT * FROM sales_prospects WHERE id=? AND sales_id=? AND submission_state='draft'")
    .get(Number(prospectId), Number(salesId));
}

function createDraft(salesId) {
  return Number(db.prepare(`INSERT INTO sales_prospects(sales_id,submission_state,status,draft_step,updated_at)
    VALUES(?,'draft','pending',1,CURRENT_TIMESTAMP)`).run(Number(salesId)).lastInsertRowid);
}

function parseOptionalDate(value) {
  const raw = text(value, 10);
  if (!raw) return '';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) throw new Error('Tanggal rencana pemasangan tidak valid.');
  return raw;
}

function saveDraft(salesId, prospectId, data = {}) {
  const draft = getOwnedDraft(salesId, prospectId);
  if (!draft) throw new Error('Draft tidak ditemukan atau bukan milik Anda.');
  const areaId = data.area_id === undefined ? draft.area_id : (Number(data.area_id || 0) || null);
  const packageId = data.package_id === undefined ? draft.package_id : (Number(data.package_id || 0) || null);
  if (areaId && !db.prepare(`SELECT 1 FROM sales_area_assignments sa JOIN service_areas a ON a.id=sa.area_id
    WHERE sa.sales_id=? AND sa.area_id=? AND a.is_active=1`).get(Number(salesId), areaId)) throw new Error('Area bukan wilayah kerja Anda.');
  if (packageId && !db.prepare('SELECT id FROM packages WHERE id=? AND is_active=1 AND show_in_portal=1').get(packageId)) throw new Error('Paket tidak tersedia untuk pendaftaran.');
  const latRaw = data.latitude === undefined ? draft.latitude : data.latitude;
  const lngRaw = data.longitude === undefined ? draft.longitude : data.longitude;
  const latitude = latRaw === '' || latRaw == null ? null : Number(latRaw);
  const longitude = lngRaw === '' || lngRaw == null ? null : Number(lngRaw);
  if ((latitude === null) !== (longitude === null)) throw new Error('Koordinat lokasi belum lengkap.');
  if ((latitude !== null && (!Number.isFinite(latitude) || Math.abs(latitude) > 90)) || (longitude !== null && (!Number.isFinite(longitude) || Math.abs(longitude) > 180))) throw new Error('Titik lokasi tidak valid.');
  const accuracyRaw = data.location_accuracy_m === undefined ? draft.location_accuracy_m : data.location_accuracy_m;
  const accuracy = accuracyRaw === '' || accuracyRaw == null ? null : Math.max(0, Number(accuracyRaw) || 0);
  const step = Math.max(1, Math.min(4, Number(data.draft_step ?? draft.draft_step ?? 1) || 1));
  const rawPhone = text(data.phone === undefined ? draft.phone : data.phone, 24);
  let normalized = draft.phone_normalized || '';
  if (rawPhone) { try { normalized = phone(rawPhone); } catch (_) { normalized = ''; } }
  const installDate = data.preferred_install_date === undefined ? text(draft.preferred_install_date, 10) : parseOptionalDate(data.preferred_install_date);
  const next = {
    name: text(data.name === undefined ? draft.name : data.name, 140), phone: rawPhone, phone_normalized: normalized,
    email: text(data.email === undefined ? draft.email : data.email, 180), nik: text(data.nik === undefined ? draft.nik : data.nik, 32),
    address: text(data.address === undefined ? draft.address : data.address, 500),
    address_landmark: text(data.address_landmark === undefined ? draft.address_landmark : data.address_landmark, 240),
    location_source: text(data.location_source === undefined ? draft.location_source : data.location_source, 20),
    ktp_photo_url: text(data.ktp_photo_url === undefined ? draft.ktp_photo_url : data.ktp_photo_url, 500),
    house_photo_url: text(data.house_photo_url === undefined ? draft.house_photo_url : data.house_photo_url, 500),
    note: text(data.note === undefined ? draft.note : data.note, 1000)
  };
  db.prepare(`UPDATE sales_prospects SET area_id=?,package_id=?,name=?,phone=?,phone_normalized=?,email=?,nik=?,address=?,
    address_landmark=?,latitude=?,longitude=?,location_source=?,location_accuracy_m=?,preferred_install_date=?,
    ktp_photo_url=?,house_photo_url=?,note=?,draft_step=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND sales_id=? AND submission_state='draft'`)
    .run(areaId, packageId, next.name, next.phone, next.phone_normalized, next.email, next.nik, next.address,
      next.address_landmark, latitude, longitude, next.location_source, accuracy, installDate || null,
      next.ktp_photo_url, next.house_photo_url, next.note, step, Number(prospectId), Number(salesId));
  return getProspect(prospectId);
}

function customerPhoneExists(normalized) {
  for (const customer of db.prepare("SELECT phone FROM customers WHERE phone IS NOT NULL AND phone<>''").iterate()) {
    if (normalizePhoneDigits(customer.phone) === normalized) return true;
  }
  return false;
}

function submitDraft(salesId, prospectId) {
  return db.transaction(() => {
    const draft = getOwnedDraft(salesId, prospectId);
    if (!draft) throw new Error('Draft tidak ditemukan atau sudah dikirim.');
    const name = text(draft.name, 140); const address = text(draft.address, 500); const normalized = phone(draft.phone);
    const areaId = Number(draft.area_id || 0); const packageId = Number(draft.package_id || 0);
    if (!name || !address) throw new Error('Nama dan alamat wajib diisi.');
    if (draft.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email)) throw new Error('Email tidak valid.');
    if (draft.nik && !/^\d{16}$/.test(draft.nik)) throw new Error('NIK harus berisi 16 angka.');
    if (!db.prepare(`SELECT 1 FROM sales_area_assignments sa JOIN service_areas a ON a.id=sa.area_id
      WHERE sa.sales_id=? AND sa.area_id=? AND a.is_active=1`).get(Number(salesId), areaId)) throw new Error('Pilih wilayah kerja yang aktif.');
    if (!db.prepare('SELECT 1 FROM packages WHERE id=? AND is_active=1 AND show_in_portal=1').get(packageId)) throw new Error('Pilih paket yang masih tersedia.');
    if (customerPhoneExists(normalized) || db.prepare(`SELECT id FROM sales_prospects WHERE id<>? AND phone_normalized=?
      AND submission_state='submitted' AND status IN ('pending','reviewed') LIMIT 1`).get(Number(prospectId), normalized)) throw new Error('Nomor tersebut sudah terdaftar atau sedang diproses.');
    db.prepare(`UPDATE sales_prospects SET phone_normalized=?,submission_state='submitted',draft_step=4,
      submitted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND sales_id=? AND submission_state='draft'`)
      .run(normalized, Number(prospectId), Number(salesId));
    db.prepare("INSERT INTO sales_prospect_events(prospect_id,status,actor) VALUES(?,'submitted',?)").run(Number(prospectId),getSales(salesId)?.name||'Sales');
    return getProspect(prospectId);
  })();
}

function discardDraft(salesId, prospectId) {
  return db.prepare("DELETE FROM sales_prospects WHERE id=? AND sales_id=? AND submission_state='draft'").run(Number(prospectId), Number(salesId)).changes;
}

function listProspects(salesId, filters = {}) {
  const requestedStatus = String(filters.status || '').trim();
  const isDraft = requestedStatus === 'draft';
  const status = PROSPECT_STATUSES.includes(requestedStatus) ? requestedStatus : '';
  const areaId = Number(filters.area_id || 0); const search = text(filters.search, 80);
  return db.prepare(`SELECT p.*,a.name AS area_name,k.name AS package_name,k.price AS package_price,k.speed_down,k.speed_up
    FROM sales_prospects p LEFT JOIN service_areas a ON a.id=p.area_id LEFT JOIN packages k ON k.id=p.package_id
    WHERE p.sales_id=? AND p.submission_state=? AND (?='' OR p.status=?) AND (?=0 OR p.area_id=?)
      AND (?='' OR p.name LIKE ? OR p.address LIKE ? OR p.phone LIKE ?)
    ORDER BY COALESCE(p.updated_at,p.created_at) DESC,p.id DESC LIMIT 200`)
    .all(Number(salesId), isDraft ? 'draft' : 'submitted', status, status, areaId, areaId, search, `%${search}%`, `%${search}%`, `%${search}%`);
}

function adminProspects(status = 'pending', search = '') {
  const selected = PROSPECT_STATUSES.includes(status) ? status : 'pending'; const term = text(search, 80);
  return db.prepare(`SELECT p.*,s.name AS sales_name,a.name AS area_name,k.name AS package_name,k.price AS package_price,k.speed_down,k.speed_up,
    CAST(julianday('now','localtime')-julianday(COALESCE(p.submitted_at,p.created_at),'localtime') AS INTEGER) AS queue_age_days
    FROM sales_prospects p JOIN sales_people s ON s.id=p.sales_id LEFT JOIN service_areas a ON a.id=p.area_id LEFT JOIN packages k ON k.id=p.package_id
    WHERE p.submission_state='submitted' AND p.status=? AND (?='' OR p.name LIKE ? OR p.phone LIKE ? OR s.name LIKE ? OR p.address LIKE ?)
    ORDER BY COALESCE(p.submitted_at,p.created_at) DESC,p.id DESC LIMIT 300`)
    .all(selected, term, `%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
}

function adminProspectCounts() {
  const rows = db.prepare(`SELECT status,COUNT(*) AS total FROM sales_prospects
    WHERE submission_state='submitted' GROUP BY status`).all();
  const result = { draft: Number(db.prepare("SELECT COUNT(*) AS total FROM sales_prospects WHERE submission_state='draft'").get().total || 0), pending: 0, reviewed: 0, rejected: 0, converted: 0 };
  rows.forEach((row) => { if (Object.prototype.hasOwnProperty.call(result, row.status)) result[row.status] = Number(row.total || 0); });
  return result;
}

function adminTeamPerformance(range = '30', filters = {}) {
  const selectedRange = normalizeAdminRange(range);
  const search = text(filters.search, 80);
  const status = String(filters.status || '').trim();
  const account = ['locked', 'missing_login', 'missing_area'].includes(String(filters.account || '').trim()) ? String(filters.account).trim() : '';
  const submittedPeriod = periodPredicate('p.submitted_at', selectedRange);
  const reviewedPeriod = periodPredicate('p.reviewed_at', selectedRange);
  const rows = db.prepare(`SELECT s.*,a.phone_normalized,a.failed_attempts,a.locked_until,
    CASE WHEN a.sales_id IS NULL THEN 0 ELSE 1 END AS has_account,
    GROUP_CONCAT(DISTINCT sa.area_id) AS area_ids,GROUP_CONCAT(DISTINCT ar.name) AS area_names,
    COUNT(DISTINCT sa.area_id) AS area_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.sales_id=s.id AND p.submission_state='submitted' AND ${submittedPeriod}) AS submitted_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.sales_id=s.id AND p.submission_state='submitted' AND p.status='pending' AND ${submittedPeriod}) AS pending_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.sales_id=s.id AND p.submission_state='submitted' AND p.status='reviewed' AND ${reviewedPeriod}) AS reviewed_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.sales_id=s.id AND p.submission_state='submitted' AND p.status='converted' AND ${reviewedPeriod}) AS converted_count,
    (SELECT MAX(COALESCE(p.updated_at,p.submitted_at,p.created_at)) FROM sales_prospects p WHERE p.sales_id=s.id) AS last_activity
    FROM sales_people s LEFT JOIN sales_accounts a ON a.sales_id=s.id
    LEFT JOIN sales_area_assignments sa ON sa.sales_id=s.id LEFT JOIN service_areas ar ON ar.id=sa.area_id
    WHERE (?='' OR s.name LIKE ? OR s.phone LIKE ?)
      AND (?='' OR (?='active' AND s.is_active=1) OR (?='inactive' AND s.is_active=0))
      AND (?='' OR (?='locked' AND a.locked_until IS NOT NULL AND datetime(a.locked_until)>datetime('now'))
        OR (?='missing_login' AND a.sales_id IS NULL)
        OR (?='missing_area' AND NOT EXISTS(SELECT 1 FROM sales_area_assignments mx WHERE mx.sales_id=s.id)))
    GROUP BY s.id
    ORDER BY converted_count DESC,submitted_count DESC,s.is_active DESC,s.name COLLATE NOCASE ASC`)
    .all(search, `%${search}%`, `%${search}%`, status, status, status, account, account, account, account);
  return rows.map((row) => ({ ...row,
    areaIds: String(row.area_ids || '').split(',').filter(Boolean).map(Number),
    area_names: String(row.area_names || '').split(',').filter(Boolean).join(' • '),
    locked: Boolean(row.locked_until && Date.parse(`${String(row.locked_until).replace(' ', 'T')}Z`) > Date.now()),
    conversion_rate: Number(row.submitted_count || 0) ? Math.round(Number(row.converted_count || 0) * 100 / Number(row.submitted_count)) : 0
  }));
}

function adminAreaCoverage(range = '30') {
  const selectedRange = normalizeAdminRange(range);
  const createdPeriod = periodPredicate('p.created_at', selectedRange);
  const convertedPeriod = periodPredicate('p.reviewed_at', selectedRange);
  return db.prepare(`SELECT ar.*,
    (SELECT COUNT(DISTINCT sa.sales_id) FROM sales_area_assignments sa JOIN sales_people s ON s.id=sa.sales_id WHERE sa.area_id=ar.id AND s.is_active=1) AS sales_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.area_id=ar.id AND p.submission_state='submitted' AND ${createdPeriod}) AS prospect_count,
    (SELECT COUNT(*) FROM sales_prospects p WHERE p.area_id=ar.id AND p.submission_state='submitted' AND p.status='converted' AND ${convertedPeriod}) AS converted_count,
    (SELECT COUNT(*) FROM customers c WHERE c.area_id=ar.id AND lower(COALESCE(c.status,'active'))='active') AS active_customer_count,
    (SELECT MAX(COALESCE(p.updated_at,p.created_at)) FROM sales_prospects p WHERE p.area_id=ar.id) AS last_activity
    FROM service_areas ar ORDER BY ar.is_active DESC,ar.sort_order,ar.name COLLATE NOCASE`).all();
}

function adminRecentActivity(limit = 12) {
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 12));
  return db.prepare(`SELECT * FROM (
    SELECT 'prospect' AS kind,e.status,e.actor,e.note,e.created_at AS happened_at,p.id AS prospect_id,p.name AS subject,s.name AS sales_name
    FROM sales_prospect_events e JOIN sales_prospects p ON p.id=e.prospect_id JOIN sales_people s ON s.id=p.sales_id
    UNION ALL
    SELECT 'incentive' AS kind,si.status,'Admin' AS actor,si.payment_note AS note,COALESCE(si.paid_at,si.earned_at,si.updated_at,si.created_at) AS happened_at,
      NULL AS prospect_id,c.name AS subject,si.sales_name_snapshot AS sales_name
    FROM sales_incentives si JOIN customers c ON c.id=si.customer_id WHERE si.status IN ('earned','paid')
  ) ORDER BY datetime(happened_at) DESC LIMIT ?`).all(safeLimit);
}

function adminCommandCenter(range = '30') {
  const selectedRange = normalizeAdminRange(range);
  const createdPeriod = periodPredicate('p.created_at', selectedRange);
  const convertedPeriod = periodPredicate('p.reviewed_at', selectedRange);
  const stats = db.prepare(`SELECT
    (SELECT COUNT(*) FROM sales_people WHERE is_active=1) AS active_sales,
    (SELECT COUNT(*) FROM sales_prospects WHERE submission_state='draft') AS drafts,
    (SELECT COUNT(*) FROM sales_prospects WHERE submission_state='submitted' AND status='pending') AS pending,
    (SELECT COUNT(*) FROM sales_prospects WHERE submission_state='submitted' AND status='reviewed') AS reviewed,
    (SELECT COUNT(*) FROM sales_prospects p WHERE submission_state='submitted' AND status='converted' AND ${convertedPeriod}) AS converted_period,
    (SELECT COUNT(*) FROM sales_prospects WHERE submission_state='submitted' AND status='converted') AS converted,
    (SELECT COUNT(*) FROM sales_incentives WHERE status='earned') AS ready_count,
    (SELECT COUNT(DISTINCT sales_id) FROM sales_incentives WHERE status='earned') AS ready_sales,
    (SELECT COALESCE(SUM(amount),0) FROM sales_incentives WHERE status='earned') AS ready_amount`).get();
  const attention = db.prepare(`SELECT
    (SELECT COUNT(*) FROM sales_accounts WHERE locked_until IS NOT NULL AND datetime(locked_until)>datetime('now')) AS locked_accounts,
    (SELECT COUNT(*) FROM sales_people s LEFT JOIN sales_accounts a ON a.sales_id=s.id WHERE s.is_active=1 AND a.sales_id IS NULL) AS missing_login,
    (SELECT COUNT(*) FROM sales_people s WHERE s.is_active=1 AND NOT EXISTS(SELECT 1 FROM sales_area_assignments sa WHERE sa.sales_id=s.id)) AS missing_area`).get();
  const funnel = db.prepare(`SELECT
    COUNT(*) AS created,
    COUNT(CASE WHEN p.submission_state='submitted' THEN 1 END) AS submitted,
    COUNT(CASE WHEN p.submission_state='submitted' AND p.status IN ('reviewed','converted') THEN 1 END) AS reviewed,
    COUNT(CASE WHEN p.submission_state='submitted' AND p.status='converted' THEN 1 END) AS converted,
    COUNT(CASE WHEN p.submission_state='submitted' AND p.status='rejected' THEN 1 END) AS rejected
    FROM sales_prospects p WHERE ${createdPeriod}`).get();
  const bucket = selectedRange === 'all' ? "strftime('%Y-%m',datetime(occurred_at,'localtime'))" : "strftime('%Y-%m-%d',datetime(occurred_at,'localtime'))";
  const trendPeriod = periodPredicate('occurred_at', selectedRange);
  const trend = db.prepare(`SELECT ${bucket} AS bucket,SUM(submitted) AS submitted,SUM(converted) AS converted FROM (
    SELECT submitted_at AS occurred_at,1 AS submitted,0 AS converted FROM sales_prospects WHERE submission_state='submitted' AND submitted_at IS NOT NULL
    UNION ALL
    SELECT reviewed_at AS occurred_at,0 AS submitted,1 AS converted FROM sales_prospects WHERE status='converted' AND reviewed_at IS NOT NULL
  ) WHERE ${trendPeriod} GROUP BY bucket ORDER BY bucket`).all();
  return {
    range: selectedRange,
    stats: { ...stats, ...attention },
    funnel,
    trend,
    team: adminTeamPerformance(selectedRange),
    areas: adminAreaCoverage(selectedRange),
    activity: adminRecentActivity(12)
  };
}

function reviewProspect(id, action, note = '', actor = 'Admin') {
  if (!['reviewed', 'rejected'].includes(action)) throw new Error('Keputusan tidak valid.');
  const message = text(note, 500);
  if (action === 'rejected' && message.length < 5) throw new Error('Alasan penolakan minimal 5 karakter.');
  const row = getProspect(id);
  if (!row || row.submission_state !== 'submitted' || row.status !== 'pending') throw new Error('Prospek tidak ditemukan atau sudah diproses.');
  const result = db.prepare(`UPDATE sales_prospects SET status=?,review_note=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP,
    updated_at=CURRENT_TIMESTAMP WHERE id=? AND submission_state='submitted' AND status='pending'`)
    .run(action, message, text(actor, 120), Number(id));
  if (!result.changes) throw new Error('Prospek sudah diproses.');
  db.prepare('INSERT INTO sales_prospect_events(prospect_id,status,actor,note) VALUES(?,?,?,?)').run(Number(id),action,text(actor,120),message);
  notify(row.sales_id, `prospect:${id}:${action}`, action === 'reviewed' ? 'Prospek diterima' : 'Prospek ditolak',
    action === 'reviewed' ? `${row.name} telah ditinjau admin dan menunggu pendaftaran pelanggan.` : `${row.name} ditolak. ${message}`,
    `/sales/prospects?status=${action}`);
  return getProspect(id);
}

function assertConversion(prospectId, payload) {
  const row = getProspect(prospectId);
  if (!row || row.submission_state !== 'submitted' || row.status !== 'reviewed') throw new Error('Prospek belum siap dikonversi.');
  if (Number(payload.sales_id) !== Number(row.sales_id) || Number(payload.area_id) !== Number(row.area_id)) {
    throw new Error('Sales atau area prospek berubah. Muat ulang formulir.');
  }
  if (phone(payload.phone) !== row.phone_normalized) throw new Error('Nomor HP prospek berubah. Muat ulang formulir.');
  if (!String(payload.package_id||'').trim()) throw new Error('Paket pelanggan wajib dipilih.');
  if (String(payload.customer_type||'') === 'survey') throw new Error('Lengkapi data pemasangan sebelum mengonversi prospek.');
  const installDate = String(payload.install_date||'');
  const parsedInstallDate = /^\d{4}-\d{2}-\d{2}$/.test(installDate) ? new Date(`${installDate}T00:00:00Z`) : null;
  if (!parsedInstallDate || Number.isNaN(parsedInstallDate.getTime()) || parsedInstallDate.toISOString().slice(0,10) !== installDate) {
    throw new Error('Tanggal pemasangan wajib diisi sebelum konversi.');
  }
  const connectionType = String(payload.connection_type||'').trim();
  if (!['billing_only','pppoe','pppoe_radius','static','dhcp','hotspot_binding'].includes(connectionType)) {
    throw new Error('Metode koneksi pelanggan belum lengkap.');
  }
  if (['pppoe','pppoe_radius'].includes(connectionType) && !String(payload.pppoe_username||'').trim()) {
    throw new Error('Username PPPoE wajib diisi sebelum konversi.');
  }
  if (connectionType === 'static' && (!payload.router_id || !String(payload.static_ip||'').trim())) {
    throw new Error('Router dan IP statis wajib diisi sebelum konversi.');
  }
  if (connectionType === 'hotspot_binding' && !payload.router_id) throw new Error('Router Hotspot wajib dipilih sebelum konversi.');
  if (!['nominal','percentage'].includes(String(payload.incentive_mode||'')) || Number(payload.incentive_value||0) <= 0) {
    throw new Error('Lengkapi jenis dan nilai komisi pelanggan sebelum konversi.');
  }
  return row;
}

function linkConverted(prospectId, customerId, actor = 'Admin') {
  const row = getProspect(prospectId);
  if (!row || row.submission_state !== 'submitted' || row.status !== 'reviewed') throw new Error('Prospek sudah diproses.');
  const updated = db.prepare(`UPDATE sales_prospects SET status='converted',customer_id=?,reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP,
    updated_at=CURRENT_TIMESTAMP WHERE id=? AND submission_state='submitted' AND status='reviewed'`)
    .run(Number(customerId), text(actor, 120), Number(prospectId));
  if (!updated.changes) throw new Error('Prospek sudah diproses.');
  db.prepare("INSERT INTO sales_prospect_events(prospect_id,status,actor) VALUES(?,'converted',?)").run(Number(prospectId),text(actor,120));
  notify(row.sales_id, `prospect:${prospectId}:converted`, 'Prospek menjadi pelanggan', `${row.name} telah didaftarkan sebagai pelanggan.`, '/sales/prospects?status=converted');
  return getProspect(prospectId);
}

function createProspect(salesId, data) {
  const draftId = createDraft(salesId);
  try { saveDraft(salesId, draftId, { ...data, draft_step: 4 }); submitDraft(salesId, draftId); return draftId; }
  catch (error) { discardDraft(salesId, draftId); throw error; }
}

function notify(salesId, eventKey, title, body, targetUrl = '/sales') {
  const result = db.prepare(`INSERT OR IGNORE INTO sales_notifications(sales_id,event_key,title,body,target_url) VALUES(?,?,?,?,?)`)
    .run(Number(salesId), String(eventKey), String(title), String(body), String(targetUrl));
  if (!result.changes) return false;
  try {
    const { isPushConfigured } = require('./pushNotificationService');
    if (isPushConfigured()) require('./notificationQueueService').enqueuePushExternalIds([`sales-${salesId}`],
      { title, message: body, targetUrl, audience: 'sales' }, { dedupeKey: `sales:${eventKey}` });
  } catch (_) { /* Kotak masuk tetap menjadi sumber notifikasi. */ }
  return true;
}

function listNotifications(salesId) { return db.prepare('SELECT * FROM sales_notifications WHERE sales_id=? ORDER BY id DESC LIMIT 100').all(Number(salesId)); }
function markRead(salesId, notificationId) { return db.prepare('UPDATE sales_notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE sales_id=? AND id=?').run(Number(salesId), Number(notificationId)).changes; }

function listCustomers(salesId, filters = {}) {
  const search = String(filters.search || '').trim().slice(0, 120);
  return db.prepare(`SELECT c.id,c.customer_code,c.name,c.address,c.status,p.name AS package_name
    FROM customers c LEFT JOIN packages p ON p.id=c.package_id
    WHERE c.sales_id=? AND (?='' OR instr(lower(COALESCE(c.name,'') || ' ' || COALESCE(c.customer_code,'') || ' ' || COALESCE(c.address,'')),lower(?))>0)
    ORDER BY c.name COLLATE NOCASE,c.id`).all(Number(salesId), search, search);
}

function summary(salesId) {
  const prospect = db.prepare(`SELECT
    COUNT(CASE WHEN submission_state='submitted' AND status IN ('pending','reviewed') THEN 1 END) AS active,
    COUNT(CASE WHEN submission_state='submitted' AND status='pending' THEN 1 END) AS pending,
    COUNT(CASE WHEN submission_state='submitted' AND status='reviewed' THEN 1 END) AS ready_install,
    COUNT(CASE WHEN submission_state='submitted' AND status='converted' THEN 1 END) AS installed,
    COUNT(CASE WHEN submission_state='draft' THEN 1 END) AS drafts
    FROM sales_prospects WHERE sales_id=?`).get(Number(salesId));
  const commission = db.prepare(`SELECT COUNT(CASE WHEN status='waiting_first_payment' THEN 1 END) AS waiting,
    COUNT(CASE WHEN status='earned' THEN 1 END) AS ready_count,COALESCE(SUM(CASE WHEN status='earned' THEN amount ELSE 0 END),0) AS ready_amount,
    COALESCE(SUM(CASE WHEN status='paid' AND strftime('%Y-%m',paid_at)=strftime('%Y-%m','now','localtime') THEN amount ELSE 0 END),0) AS paid_month
    FROM sales_incentives WHERE sales_id=?`).get(Number(salesId));
  return { ...prospect, ...commission, customer_count: db.prepare('SELECT COUNT(*) AS total FROM customers WHERE sales_id=?').get(Number(salesId)).total };
}

function adminSummary() {
  return adminCommandCenter('all').stats;
}

function countAdminPending() { return Number(db.prepare("SELECT COUNT(*) AS total FROM sales_prospects WHERE submission_state='submitted' AND status='pending'").get().total || 0); }

function commissions(salesId, status = '') {
  const selected = ['waiting_first_payment', 'earned', 'paid'].includes(status) ? status : '';
  return db.prepare(`SELECT si.id,si.amount,si.status,si.incentive_mode,si.incentive_value,si.package_price_snapshot,si.commission_period,
    si.earned_at,si.paid_at,si.payment_method,si.payment_reference,si.payment_proof_url,c.name AS customer_name,c.customer_code,k.name AS package_name
    FROM sales_incentives si JOIN customers c ON c.id=si.customer_id LEFT JOIN packages k ON k.id=c.package_id
    WHERE si.sales_id=? AND (?='' OR si.status=?) ORDER BY si.id DESC LIMIT 200`).all(Number(salesId), selected, selected);
}

module.exports = { phone, getSales, assignedAreas, visiblePackages, saveAccount, saveSalesProfile, unlockAccount, listSalesProfiles,
  authenticate, createDraft, saveDraft, submitDraft, discardDraft, getOwnedDraft, getOwnedProspect, prospectHistory, listProspects, getProspect, adminProspects,
  reviewProspect, assertConversion, linkConverted, createProspect, notify, listNotifications, markRead, summary, adminSummary,
  normalizeAdminRange, adminProspectCounts, adminTeamPerformance, adminAreaCoverage, adminRecentActivity, adminCommandCenter,
  countAdminPending, commissions, listCustomers };
