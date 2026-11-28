const crypto = require('crypto');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const diagnosticsService = require('./diagnosticsService');
const massOutageService = require('./massOutageService');
const ticketService = require('./ticketService');

const SESSION_STATUSES = new Set(['active', 'resolved', 'escalated', 'abandoned']);
const ACTION_TYPES = new Set(['diagnose', 'ticket', 'resolved', 'link', 'whatsapp', 'main_menu']);
const PRIORITIES = new Set(['urgent', 'high', 'normal', 'low']);

const DEFAULT_TOPICS = Object.freeze([
  {
    key: 'connection_down', title: 'Internet putus', description: 'Tidak ada koneksi di semua perangkat.', icon: 'bi-wifi-off', category: 'connection_down', priority: 'urgent', sortOrder: 10,
    keywords: ['internet putus', 'tidak ada internet', 'ga ada internet', 'gak ada internet', 'internet mati', 'offline', 'disconnect', 'tidak konek'],
    welcome: 'Mari periksa penyebab internet terputus. Jangan menekan tombol RESET pada modem karena konfigurasi dapat terhapus.',
    guidance: ['Pastikan modem dan router mendapat listrik.', 'Periksa lampu PON dan LOS pada modem.', 'Pastikan kabel daya dan kabel jaringan tidak longgar.'],
    escalation: 'Jika koneksi tetap putus, sistem akan menyiapkan tiket prioritas mendesak untuk diperiksa petugas.',
    actions: [
      { type: 'diagnose', label: 'Periksa koneksi saya', tone: 'primary' },
      { type: 'ticket', label: 'Masih putus, buat tiket', tone: 'danger' },
      { type: 'resolved', label: 'Sudah normal', tone: 'success' }
    ]
  },
  {
    key: 'slow_unstable', title: 'Internet lambat', description: 'Koneksi lemot, tersendat, atau tidak stabil.', icon: 'bi-speedometer2', category: 'slow_unstable', priority: 'high', sortOrder: 20,
    keywords: ['internet lambat', 'lemot', 'lelet', 'tidak stabil', 'putus nyambung', 'lag', 'buffering', 'ping tinggi', 'sering rto'],
    welcome: 'Koneksi lambat dapat dipengaruhi sinyal Wi‑Fi, jumlah perangkat, atau jalur internet. Kita periksa bertahap.',
    guidance: ['Coba dari satu perangkat di dekat router.', 'Hentikan unduhan atau streaming besar sementara.', 'Bandingkan hasil pada Wi‑Fi dan kabel LAN bila tersedia.'],
    escalation: 'Jika semua perangkat tetap lambat setelah pemeriksaan, kirim tiket agar kualitas jalur dapat dianalisis.',
    actions: [
      { type: 'diagnose', label: 'Periksa koneksi saya', tone: 'primary' },
      { type: 'link', label: 'Buka kontrol router', href: '/customer/dashboard#settings', tone: 'neutral' },
      { type: 'ticket', label: 'Masih lambat', tone: 'danger' },
      { type: 'resolved', label: 'Sudah normal', tone: 'success' }
    ]
  },
  {
    key: 'los_red', title: 'Lampu LOS merah', description: 'Lampu LOS merah atau berkedip.', icon: 'bi-exclamation-octagon', category: 'connection_down', priority: 'urgent', sortOrder: 30,
    keywords: ['los merah', 'lampu los', 'los kedip', 'los blinking', 'lampu merah modem', 'pon mati'],
    welcome: 'Lampu LOS merah biasanya menandakan gangguan sinyal fiber. Jangan menekan RESET, mencabut konektor fiber, atau menekuk kabel.',
    guidance: ['Pastikan kabel tidak tertarik atau terjepit.', 'Ambil foto lampu modem bila memungkinkan.', 'Siapkan akses petugas ke lokasi modem.'],
    escalation: 'Gangguan ini perlu pemeriksaan jaringan atau teknisi. Kirim tiket agar laporan segera masuk antrean.',
    actions: [
      { type: 'ticket', label: 'Buat tiket gangguan', tone: 'danger' },
      { type: 'whatsapp', label: 'WhatsApp bantuan', tone: 'neutral' }
    ]
  },
  {
    key: 'broken_cable', title: 'Kabel putus atau rusak', description: 'Kabel fiber/LAN terlihat putus atau tertarik.', icon: 'bi-bezier2', category: 'connection_down', priority: 'urgent', sortOrder: 40,
    keywords: ['kabel putus', 'kabel rusak', 'fiber putus', 'kabel ketarik', 'kabel terjepit', 'kabel jatuh'],
    welcome: 'Jangan menyambung atau memegang ujung kabel fiber sendiri. Hindari melihat langsung ke ujung kabel.',
    guidance: ['Jauhkan kabel dari jangkauan anak-anak.', 'Foto bagian yang rusak dari jarak aman.', 'Jangan menekan RESET pada modem.'],
    escalation: 'Kerusakan kabel perlu ditangani petugas. Foto dapat dilampirkan saat mengirim tiket.',
    actions: [
      { type: 'ticket', label: 'Panggil petugas', tone: 'danger' },
      { type: 'whatsapp', label: 'WhatsApp bantuan', tone: 'neutral' }
    ]
  },
  {
    key: 'wifi_missing', title: 'Wi‑Fi tidak muncul', description: 'Nama Wi‑Fi tidak terlihat di perangkat.', icon: 'bi-router', category: 'wifi_router', priority: 'normal', sortOrder: 50,
    keywords: ['wifi tidak muncul', 'wifi hilang', 'ssid hilang', 'nama wifi tidak ada', 'wifi ga ada', 'wifi gak muncul'],
    welcome: 'Kita periksa apakah pemancar Wi‑Fi pada router sedang aktif.',
    guidance: ['Pastikan router menyala dan lampu WLAN/Wi‑Fi aktif.', 'Matikan lalu hidupkan Wi‑Fi pada ponsel.', 'Periksa dari perangkat lain di dekat router.'],
    escalation: 'Jika nama Wi‑Fi tetap tidak muncul, petugas dapat memeriksa konfigurasi perangkat.',
    actions: [
      { type: 'diagnose', label: 'Periksa router', tone: 'primary' },
      { type: 'link', label: 'Buka kontrol router', href: '/customer/dashboard#settings', tone: 'neutral' },
      { type: 'ticket', label: 'Masih tidak muncul', tone: 'danger' },
      { type: 'resolved', label: 'Sudah muncul', tone: 'success' }
    ]
  },
  {
    key: 'wifi_connect', title: 'Tidak bisa tersambung', description: 'Wi‑Fi terlihat tetapi perangkat gagal masuk.', icon: 'bi-phone', category: 'wifi_router', priority: 'normal', sortOrder: 60,
    keywords: ['tidak bisa connect wifi', 'gagal tersambung wifi', 'password wifi salah', 'authentication problem', 'wifi menolak', 'tidak dapat terhubung'],
    welcome: 'Masalah ini sering selesai dengan menghapus jaringan tersimpan lalu menyambungkannya kembali.',
    guidance: ['Pilih Lupakan Jaringan pada perangkat.', 'Sambungkan kembali dengan password Wi‑Fi yang benar.', 'Jangan mengirim password melalui chat bantuan.'],
    escalation: 'Jika semua perangkat gagal tersambung, kirim tiket pemeriksaan router.',
    actions: [
      { type: 'link', label: 'Atur password Wi‑Fi', href: '/customer/dashboard#settings', tone: 'primary' },
      { type: 'ticket', label: 'Semua perangkat gagal', tone: 'danger' },
      { type: 'resolved', label: 'Sudah tersambung', tone: 'success' }
    ]
  },
  {
    key: 'wifi_password', title: 'Ganti password Wi‑Fi', description: 'Ubah sandi jaringan rumah.', icon: 'bi-shield-lock', category: 'wifi_router', priority: 'normal', sortOrder: 70,
    keywords: ['ganti password wifi', 'ubah sandi wifi', 'ganti sandi', 'password baru', 'ubah password'],
    welcome: 'Password Wi‑Fi dapat diubah langsung dari menu Router. Gunakan 8–63 karakter dan jangan menuliskannya di chat.',
    guidance: ['Setelah perubahan berhasil, semua perangkat lama akan terputus.', 'Sambungkan kembali setiap perangkat dengan password baru.', 'Jika modem sedang offline, perubahan disimpan dan disinkronkan saat perangkat kembali terhubung.'],
    escalation: 'Jika perubahan gagal tersinkron, kirim tiket pemeriksaan perangkat.',
    actions: [
      { type: 'link', label: 'Buka pengaturan password', href: '/customer/dashboard#settings', tone: 'primary' },
      { type: 'ticket', label: 'Perubahan gagal', tone: 'danger' },
      { type: 'resolved', label: 'Selesai', tone: 'success' }
    ]
  },
  {
    key: 'modem_power', title: 'Modem tidak menyala', description: 'Tidak ada lampu, terlalu panas, atau berbau.', icon: 'bi-power', category: 'wifi_router', priority: 'high', sortOrder: 80,
    keywords: ['modem mati', 'modem tidak menyala', 'router mati', 'tidak ada lampu', 'adaptor mati', 'modem panas', 'bau gosong'],
    welcome: 'Jika perangkat sangat panas, berasap, atau berbau gosong, cabut listrik dari sumber yang aman dan jangan digunakan kembali.',
    guidance: ['Periksa stopkontak dengan perangkat lain.', 'Pastikan adaptor terpasang tanpa kabel terkelupas.', 'Jangan membuka casing modem atau adaptor.'],
    escalation: 'Perangkat yang tetap mati atau tidak aman perlu diperiksa petugas.',
    actions: [
      { type: 'ticket', label: 'Buat tiket perangkat', tone: 'danger' },
      { type: 'whatsapp', label: 'Hubungi bantuan', tone: 'neutral' }
    ]
  },
  {
    key: 'billing', title: 'Tagihan & pembayaran', description: 'Cek tagihan atau pembayaran belum tercatat.', icon: 'bi-receipt', category: 'billing_account', priority: 'normal', sortOrder: 90,
    keywords: ['tagihan', 'pembayaran', 'sudah bayar', 'belum masuk', 'invoice', 'kwitansi', 'qris', 'transfer'],
    welcome: 'Status tagihan pada portal adalah acuan utama. Jangan membayar ulang jika pembayaran sebelumnya masih diperiksa.',
    guidance: ['Buka menu Tagihan dan pilih invoice.', 'Gunakan tombol Cek Lagi untuk memperbarui status.', 'Simpan bukti pembayaran sampai status menjadi Lunas.'],
    escalation: 'Jika pembayaran belum tercatat setelah diperiksa, kirim tiket Tagihan atau Akun.',
    actions: [
      { type: 'diagnose', label: 'Periksa tagihan saya', tone: 'primary' },
      { type: 'link', label: 'Buka tagihan', href: '/customer/dashboard#billing', tone: 'neutral' },
      { type: 'ticket', label: 'Pembayaran belum tercatat', tone: 'danger' },
      { type: 'resolved', label: 'Sudah jelas', tone: 'success' }
    ]
  },
  {
    key: 'portal_otp', title: 'OTP portal tidak masuk', description: 'Kode verifikasi WhatsApp tidak diterima.', icon: 'bi-chat-square-dots', category: 'billing_account', priority: 'normal', sortOrder: 100,
    keywords: ['otp tidak masuk', 'kode otp', 'tidak bisa login portal', 'kode verifikasi', 'wa otp', 'login gagal'],
    welcome: 'Portal pelanggan menggunakan OTP WhatsApp, bukan password akun.',
    guidance: ['Pastikan nomor WhatsApp sama dengan nomor yang terdaftar.', 'Tunggu beberapa menit sebelum meminta kode kembali.', 'Pastikan WhatsApp dapat menerima pesan dan tidak memblokir nomor layanan.'],
    escalation: 'Jika OTP tetap tidak diterima, admin perlu memeriksa nomor pelanggan dan layanan WhatsApp.',
    actions: [
      { type: 'ticket', label: 'Minta admin periksa', tone: 'danger' },
      { type: 'whatsapp', label: 'WhatsApp bantuan', tone: 'neutral' },
      { type: 'resolved', label: 'OTP sudah masuk', tone: 'success' }
    ]
  },
  {
    key: 'relocation', title: 'Pindah alamat', description: 'Permintaan relokasi atau pemasangan ulang.', icon: 'bi-geo-alt', category: 'installation_relocation', priority: 'normal', sortOrder: 110,
    keywords: ['pindah alamat', 'relokasi', 'pindah rumah', 'geser pemasangan', 'pasang ulang', 'pindah lokasi'],
    welcome: 'Relokasi perlu pemeriksaan jangkauan jaringan dan jadwal petugas.',
    guidance: ['Siapkan alamat baru dan patokan lokasi.', 'Pastikan ada nomor yang dapat dihubungi.', 'Biaya atau jadwal ditentukan setelah lokasi diperiksa.'],
    escalation: 'Kirim tiket relokasi dan tuliskan alamat baru pada catatan tiket.',
    actions: [
      { type: 'ticket', label: 'Ajukan relokasi', tone: 'primary' },
      { type: 'whatsapp', label: 'Tanya admin', tone: 'neutral' }
    ]
  },
  {
    key: 'human_help', title: 'Hubungi petugas', description: 'Butuh bantuan admin atau teknisi.', icon: 'bi-headset', category: 'other', priority: 'normal', sortOrder: 120,
    keywords: ['hubungi petugas', 'bicara admin', 'chat admin', 'butuh teknisi', 'panggil teknisi', 'bantuan manusia'],
    welcome: 'Agar penanganan dapat dipantau, bantuan personal dimulai melalui tiket. WhatsApp perusahaan tersedia sebagai jalur cadangan.',
    guidance: ['Jelaskan masalah secara singkat.', 'Lampirkan foto jika berkaitan dengan perangkat atau kabel.', 'Nomor teknisi akan muncul setelah tiket ditugaskan.'],
    escalation: 'Pilih Buat Tiket untuk membuka percakapan langsung dengan admin atau teknisi.',
    actions: [
      { type: 'ticket', label: 'Buat tiket bantuan', tone: 'primary' },
      { type: 'whatsapp', label: 'WhatsApp perusahaan', tone: 'neutral' }
    ]
  }
]);

function cleanText(value, max = 5000) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '')); } catch (_) { return fallback; }
}

function normalizeSearch(value) {
  return cleanText(value, 1000)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function editDistance(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(next[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = next;
  }
  return prev[b.length];
}

function normalizeActions(value) {
  const rows = Array.isArray(value) ? value : safeJson(value, []);
  return rows.slice(0, 8).map((row) => {
    const type = ACTION_TYPES.has(String(row?.type || '').trim()) ? String(row.type).trim() : '';
    if (!type) return null;
    const action = {
      type,
      label: cleanText(row.label, 80) || 'Lanjutkan',
      tone: ['primary', 'danger', 'success', 'neutral'].includes(row.tone) ? row.tone : 'neutral'
    };
    if (type === 'link') {
      const href = cleanText(row.href, 300);
      if (!href.startsWith('/customer/')) return null;
      action.href = href;
    }
    return action;
  }).filter(Boolean);
}

function defaultTopicByKey(key) {
  return DEFAULT_TOPICS.find((topic) => topic.key === key) || null;
}

function ensureDefaultTopics() {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO customer_support_topics
      (topic_key,title,description,icon,category,priority,keywords_json,welcome_text,guidance_json,escalation_text,actions_json,is_active,sort_order,is_system)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
  `);
  const tx = db.transaction(() => {
    DEFAULT_TOPICS.forEach((topic) => insert.run(
      topic.key, topic.title, topic.description, topic.icon, topic.category, topic.priority,
      JSON.stringify(topic.keywords), topic.welcome, JSON.stringify(topic.guidance), topic.escalation,
      JSON.stringify(topic.actions), 1, topic.sortOrder
    ));
  });
  tx();
}

function decorateTopic(row) {
  if (!row) return null;
  return {
    id: Number(row.id || 0),
    key: row.topic_key,
    title: row.title,
    description: row.description || '',
    icon: row.icon || 'bi-life-preserver',
    category: ticketService.normalizeCategory(row.category),
    priority: PRIORITIES.has(row.priority) ? row.priority : 'normal',
    keywords: safeJson(row.keywords_json, []),
    welcome: row.welcome_text || '',
    guidance: safeJson(row.guidance_json, []),
    escalation: row.escalation_text || '',
    actions: normalizeActions(row.actions_json),
    active: Number(row.is_active || 0) === 1,
    sortOrder: Number(row.sort_order || 0),
    system: Number(row.is_system || 0) === 1,
    updatedAt: row.updated_at || null
  };
}

function listTopics(options = {}) {
  ensureDefaultTopics();
  const where = options.includeInactive ? '' : 'WHERE is_active=1';
  return db.prepare(`SELECT * FROM customer_support_topics ${where} ORDER BY sort_order ASC,title ASC`).all().map(decorateTopic);
}

function getTopicByKey(key, options = {}) {
  ensureDefaultTopics();
  const row = db.prepare(`SELECT * FROM customer_support_topics WHERE topic_key=? ${options.includeInactive ? '' : 'AND is_active=1'} LIMIT 1`).get(cleanText(key, 80));
  return decorateTopic(row);
}

function getTopicById(id) {
  ensureDefaultTopics();
  return decorateTopic(db.prepare('SELECT * FROM customer_support_topics WHERE id=?').get(Number(id)));
}

function matchTopics(question, limit = 3) {
  const query = normalizeSearch(question);
  if (!query) return [];
  const tokens = query.split(' ').filter((token) => token.length >= 2);
  return listTopics().map((topic) => {
    let score = 0;
    const phrases = [topic.title, ...topic.keywords].map(normalizeSearch).filter(Boolean);
    phrases.forEach((phrase) => {
      if (query === phrase) score += 12;
      else if (query.includes(phrase) || phrase.includes(query)) score += 5 + Math.min(3, phrase.split(' ').length);
      const phraseTokens = phrase.split(' ');
      tokens.forEach((token) => {
        phraseTokens.forEach((candidate) => {
          if (token === candidate) score += 1.2;
          else if (token.length >= 4 && candidate.length >= 4 && editDistance(token, candidate) <= 1) score += 0.65;
        });
      });
    });
    return { topic, score: Number(score.toFixed(2)) };
  }).filter((item) => item.score >= 1.2).sort((a, b) => b.score - a.score || a.topic.sortOrder - b.topic.sortOrder).slice(0, Math.max(1, Math.min(5, Number(limit) || 3)));
}

function createMessage(sessionId, senderType, message, payload = {}) {
  const text = cleanText(message, 5000);
  const result = db.prepare(`INSERT INTO customer_support_messages(session_id,sender_type,message,payload_json) VALUES(?,?,?,?)`)
    .run(Number(sessionId), senderType, text, JSON.stringify(payload || {}));
  db.prepare('UPDATE customer_support_sessions SET last_activity_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(Number(sessionId));
  return getMessage(result.lastInsertRowid);
}

function getMessage(id) {
  const row = db.prepare('SELECT * FROM customer_support_messages WHERE id=?').get(Number(id));
  return row ? {
    id: Number(row.id), sessionId: Number(row.session_id), senderType: row.sender_type,
    message: row.message || '', payload: safeJson(row.payload_json, {}), createdAt: row.created_at
  } : null;
}

function getSessionRow(id, customerId = null) {
  const row = customerId
    ? db.prepare('SELECT * FROM customer_support_sessions WHERE id=? AND customer_id=?').get(Number(id), Number(customerId))
    : db.prepare('SELECT * FROM customer_support_sessions WHERE id=?').get(Number(id));
  return row || null;
}

function getLatestActiveSession(customerId) {
  return db.prepare(`SELECT * FROM customer_support_sessions WHERE customer_id=? AND status='active' ORDER BY last_activity_at DESC,id DESC LIMIT 1`).get(Number(customerId)) || null;
}

function serializeSession(row, options = {}) {
  if (!row) return null;
  const topic = row.topic_id ? getTopicById(row.topic_id) : null;
  const messages = options.includeMessages === false ? [] : db.prepare('SELECT * FROM customer_support_messages WHERE session_id=? ORDER BY id ASC').all(row.id).map((item) => ({
    id: Number(item.id), sessionId: Number(item.session_id), senderType: item.sender_type,
    message: item.message || '', payload: safeJson(item.payload_json, {}), createdAt: item.created_at
  }));
  return {
    id: Number(row.id), customerId: Number(row.customer_id), topic, status: row.status,
    currentStep: row.current_step || 'menu', diagnosis: safeJson(row.diagnostic_json, {}),
    ticketId: Number(row.ticket_id || 0) || null,
    escalationToken: String(row.escalation_token || ''), messages,
    createdAt: row.created_at, updatedAt: row.updated_at, lastActivityAt: row.last_activity_at
  };
}

function getSupportPhone() {
  let digits = String(getSetting('support_auto_reply_phone', '') || getSetting('company_phone', '') || '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  return digits;
}

function assertAssistantEnabled() {
  if (getSetting('support_auto_reply_enabled', true) === false) {
    throw new Error('Bantuan otomatis sedang dinonaktifkan oleh admin.');
  }
}

function whatsappAction() {
  const phone = getSupportPhone();
  if (!phone) return null;
  return {
    type: 'whatsapp', label: 'WhatsApp perusahaan', tone: 'neutral',
    href: `https://wa.me/${phone}?text=${encodeURIComponent('Halo, saya membutuhkan bantuan layanan internet.')}`
  };
}

function hydrateActions(actions = []) {
  return normalizeActions(actions).map((action) => {
    if (action.type === 'whatsapp') return whatsappAction();
    return action;
  }).filter(Boolean);
}

function buildTopicReply(topic) {
  const guidance = topic.guidance.length ? `\n\nYang dapat Anda lakukan:\n${topic.guidance.map((item, index) => `${index + 1}. ${item}`).join('\n')}` : '';
  const escalation = topic.escalation ? `\n\n${topic.escalation}` : '';
  return {
    message: `${topic.welcome}${guidance}${escalation}`.trim(),
    payload: { kind: 'topic', topicKey: topic.key, actions: hydrateActions(topic.actions) }
  };
}

function abandonOtherSessions(customerId, exceptId = 0) {
  db.prepare(`UPDATE customer_support_sessions SET status='abandoned',updated_at=CURRENT_TIMESTAMP WHERE customer_id=? AND status='active' AND id<>?`)
    .run(Number(customerId), Number(exceptId || 0));
}

function createSession(customerId, topic = null) {
  abandonOtherSessions(customerId);
  const token = crypto.randomBytes(18).toString('hex');
  const result = db.prepare(`INSERT INTO customer_support_sessions(customer_id,topic_id,status,current_step,escalation_token) VALUES(?,?,'active',?,?)`)
    .run(Number(customerId), topic?.id || null, topic ? 'guide' : 'menu', token);
  return getSessionRow(result.lastInsertRowid, customerId);
}

function startTopic(customerId, topicKey, options = {}) {
  assertAssistantEnabled();
  const topic = getTopicByKey(topicKey);
  if (!topic) throw new Error('Topik bantuan tidak tersedia.');
  let session = options.sessionId ? getSessionRow(options.sessionId, customerId) : getLatestActiveSession(customerId);
  if (!session || session.status !== 'active') session = createSession(customerId, topic);
  else {
    abandonOtherSessions(customerId, session.id);
    db.prepare(`UPDATE customer_support_sessions SET topic_id=?,current_step='guide',updated_at=CURRENT_TIMESTAMP,last_activity_at=CURRENT_TIMESTAMP WHERE id=?`).run(topic.id, session.id);
  }
  if (options.recordSelection !== false) createMessage(session.id, 'customer', topic.title, { kind: 'topic_selection', topicKey: topic.key });
  const reply = buildTopicReply(topic);
  createMessage(session.id, 'assistant', reply.message, reply.payload);
  return serializeSession(getSessionRow(session.id, customerId));
}

function getCustomerState(customerId) {
  const enabled = getSetting('support_auto_reply_enabled', true) !== false;
  const active = enabled ? getLatestActiveSession(customerId) : null;
  return {
    enabled,
    topics: enabled ? listTopics() : [],
    session: active ? serializeSession(active) : null,
    support: {
      phone: getSupportPhone(),
      whatsappUrl: whatsappAction()?.href || '',
      operationalHours: cleanText(getSetting('support_auto_reply_hours', '') || getSetting('operational_hours', ''), 180)
    }
  };
}

function sendQuestion(customerId, question, options = {}) {
  assertAssistantEnabled();
  const text = cleanText(question, 1000);
  if (text.length < 2) throw new Error('Tuliskan pertanyaan sedikit lebih lengkap.');
  const chosenTopic = options.topicKey ? getTopicByKey(cleanText(options.topicKey, 80)) : null;
  if (options.topicKey && !chosenTopic) throw new Error('Pilih jenis bantuan yang tersedia.');
  let session = getLatestActiveSession(customerId);
  if (!session) session = createSession(customerId);
  createMessage(session.id, 'customer', text, { kind: 'question' });
  if (chosenTopic) {
    db.prepare(`UPDATE customer_support_sessions SET topic_id=?,current_step='guide',last_user_text=?,updated_at=CURRENT_TIMESTAMP,last_activity_at=CURRENT_TIMESTAMP WHERE id=?`).run(chosenTopic.id, text, session.id);
    createMessage(session.id, 'assistant', 'Keluhan Anda sudah disiapkan untuk admin. Periksa ringkasan, lalu kirim untuk membuka chat. Balasan petugas akan muncul di Chat Admin.', { kind: 'intake', actions: [{ type: 'ticket', label: 'Periksa & kirim ke admin', tone: 'primary' }] });
    return serializeSession(getSessionRow(session.id, customerId));
  }
  const opening = normalizeSearch(text);
  if (/^(halo|hallo|hai|hi|pagi|siang|sore|malam|assalamualaikum|permisi|bantuan|tolong|menu|admin|chat admin|hubungi admin|mau chat admin|butuh bantuan)[.!?\s]*$/.test(opening)) {
    const keys = ['connection_down', 'slow_unstable', 'billing', 'wifi_password', 'human_help'];
    const actions = keys.map(key => getTopicByKey(key)).filter(Boolean).map(topic => ({ type: 'topic', topicKey: topic.key, label: topic.title, tone: topic.key === 'human_help' ? 'primary' : 'neutral' }));
    db.prepare(`UPDATE customer_support_sessions SET topic_id=NULL,current_step='menu',last_user_text=?,updated_at=CURRENT_TIMESTAMP,last_activity_at=CURRENT_TIMESTAMP WHERE id=?`).run(text, session.id);
    createMessage(session.id, 'assistant', 'Halo! Anda membutuhkan bantuan apa? Pilih kendala di bawah atau ceritakan dengan kata-kata sendiri. Untuk berbicara dengan petugas, pilih Chat dengan admin di atas.', { kind: 'menu', actions });
    return serializeSession(getSessionRow(session.id, customerId));
  }
  const matches = matchTopics(text, 3);
  const top = matches[0];
  const second = matches[1];
  if (top && top.score >= 5 && (!second || top.score - second.score >= 1.2)) {
    const topic = top.topic;
    db.prepare(`UPDATE customer_support_sessions SET topic_id=?,current_step='guide',last_user_text=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(topic.id, text, session.id);
    const reply = buildTopicReply(topic);
    createMessage(session.id, 'assistant', reply.message, { ...reply.payload, matched: true });
  } else if (matches.length) {
    const actions = matches.map((item) => ({ type: 'topic', topicKey: item.topic.key, label: item.topic.title, tone: 'neutral' }));
    createMessage(session.id, 'assistant', 'Saya menemukan beberapa bantuan yang mungkin sesuai. Pilih keluhan yang paling mendekati kondisi Anda.', { kind: 'suggestions', actions });
    db.prepare(`UPDATE customer_support_sessions SET current_step='suggestions',last_user_text=? WHERE id=?`).run(text, session.id);
  } else {
    createMessage(session.id, 'assistant', 'Saya belum menemukan jawaban yang tepat. Pilih salah satu topik bantuan atau buat tiket Lainnya agar admin dapat membantu.', {
      kind: 'unmatched', actions: [
        { type: 'main_menu', label: 'Lihat semua bantuan', tone: 'neutral' },
        { type: 'ticket', label: 'Buat tiket lainnya', tone: 'primary' }
      ]
    });
    db.prepare(`UPDATE customer_support_sessions SET current_step='unmatched',last_user_text=? WHERE id=?`).run(text, session.id);
  }
  return serializeSession(getSessionRow(session.id, customerId));
}

function summarizeDiagnosis(report = {}, outage = null) {
  const lines = [];
  if (outage) lines.push(`Gangguan umum terdeteksi di ${outage.zoneLabel || 'wilayah layanan'}.`);
  if (report.billing) lines.push(Number(report.billing.unpaidCount || 0) > 0 ? `Ada ${Number(report.billing.unpaidCount)} tagihan belum lunas.` : 'Tidak ada tagihan tertunggak yang terdeteksi.');
  if (report.mikrotik?.status === 'online') lines.push('Sesi internet terpantau online.');
  else if (report.mikrotik?.status === 'offline') lines.push('Sesi internet tidak terpantau aktif.');
  else lines.push('Status sesi internet belum dapat dipastikan.');
  if (report.genieacs?.status === 'online') lines.push(`Modem terhubung ke sistem${report.genieacs.signal ? `, sinyal ${report.genieacs.signal}` : ''}.`);
  else if (report.genieacs?.status === 'not_found') lines.push('Data modem belum ditemukan pada sistem perangkat.');
  else if (report.genieacs?.status === 'error') lines.push('Status modem sementara tidak dapat diperiksa.');
  if (report.genieacs?.connectedDevices !== null && report.genieacs?.connectedDevices !== undefined && Number.isFinite(Number(report.genieacs.connectedDevices))) {
    lines.push(`Perangkat yang terhubung terdeteksi: ${Number(report.genieacs.connectedDevices)}.`);
  }
  return lines;
}

function normalizeZone(value) {
  return normalizeSearch(value).split(' ').filter((token) => token && !['kp', 'kampung', 'desa', 'ds', 'jl', 'jalan', 'rt', 'rw', 'no'].includes(token) && !/^\d+$/.test(token)).slice(0, 3).join(' ');
}

function findCustomerOutage(customer) {
  const incidents = massOutageService.listOpenIncidents();
  const address = normalizeZone(customer?.address || '');
  return incidents.find((incident) => {
    if (incident.routerId && customer?.router_id && Number(incident.routerId) === Number(customer.router_id)) return true;
    const zone = normalizeZone(incident.zoneKey || incident.zoneLabel || '');
    return Boolean(zone && address && (address.includes(zone) || zone.includes(address)));
  }) || null;
}

async function diagnoseSession(customerId, sessionId) {
  assertAssistantEnabled();
  const session = getSessionRow(sessionId, customerId);
  if (!session || session.status !== 'active') throw new Error('Sesi bantuan tidak ditemukan atau sudah selesai.');
  const customer = db.prepare('SELECT id,name,status,address,router_id FROM customers WHERE id=?').get(Number(customerId));
  if (!customer) throw new Error('Data pelanggan tidak ditemukan.');
  let report;
  try {
    report = await diagnosticsService.diagnoseCustomer(customerId);
  } catch (error) {
    report = { billing: null, mikrotik: { status: 'unknown' }, genieacs: { status: 'error' }, error: cleanText(error.message, 300) };
  }
  const outage = findCustomerOutage(customer);
  const snapshot = {
    checkedAt: new Date().toISOString(), accountStatus: customer.status || 'unknown',
    billing: report.billing || null, internet: report.mikrotik || null, device: report.genieacs || null,
    outage: outage ? { id: outage.id, zoneLabel: outage.zoneLabel, detectedAt: outage.detectedAt } : null
  };
  db.prepare(`UPDATE customer_support_sessions SET diagnostic_json=?,current_step='diagnosed',updated_at=CURRENT_TIMESTAMP,last_activity_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(JSON.stringify(snapshot), session.id);
  const lines = summarizeDiagnosis(report, outage);
  const topic = session.topic_id ? getTopicById(session.topic_id) : null;
  const physicalFault = ['los_red', 'broken_cable', 'modem_power'].includes(topic?.key);
  const actions = [];
  if (!physicalFault && ['slow_unstable', 'wifi_missing', 'wifi_connect', 'connection_down'].includes(topic?.key)) {
    actions.push({ type: 'link', label: 'Buka kontrol router', href: '/customer/dashboard#settings', tone: 'neutral' });
  }
  if (!outage || topic?.key === 'human_help') actions.push({ type: 'ticket', label: 'Masih bermasalah, buat tiket', tone: 'danger' });
  else actions.push({ type: 'ticket', label: 'Masalah saya berbeda', tone: 'neutral' });
  actions.push({ type: 'resolved', label: 'Sudah normal', tone: 'success' });
  createMessage(session.id, 'assistant', `Hasil pemeriksaan:\n${lines.map((line) => `• ${line}`).join('\n')}`, {
    kind: 'diagnosis', diagnosis: snapshot, actions
  });
  return serializeSession(getSessionRow(session.id, customerId));
}

function ticketPreview(customerId, sessionId) {
  assertAssistantEnabled();
  const session = getSessionRow(sessionId, customerId);
  if (!session || session.status !== 'active') throw new Error('Sesi bantuan tidak ditemukan atau sudah selesai.');
  const topic = session.topic_id ? getTopicById(session.topic_id) : null;
  const customer = db.prepare('SELECT id,name,phone,address FROM customers WHERE id=?').get(Number(customerId));
  const category = topic?.category || 'other';
  const rule = ticketService.getCategoryRule(category);
  return {
    sessionId: Number(session.id), topic: topic?.title || 'Bantuan lainnya', category,
    categoryLabel: rule.label, priority: topic?.priority || rule.priority,
    priorityLabel: ticketService.priorityLabel(topic?.priority || rule.priority),
    responseMinutes: rule.responseMinutes, resolutionMinutes: rule.resolutionMinutes,
    customer: { name: customer?.name || '', phone: customer?.phone || '', address: customer?.address || '' },
    diagnosis: safeJson(session.diagnostic_json, {}),
    summary: buildTicketSummary(session, topic),
    operationalHours: cleanText(getSetting('support_auto_reply_hours', '') || getSetting('operational_hours', ''), 180)
  };
}

function buildTicketSummary(session, topic) {
  const messages = db.prepare(`SELECT sender_type,message FROM customer_support_messages WHERE session_id=? ORDER BY id ASC`).all(session.id);
  const customerLines = messages.filter((item) => item.sender_type === 'customer').map((item) => cleanText(item.message, 500)).filter(Boolean).slice(-6);
  const diagnosis = safeJson(session.diagnostic_json, {});
  const diagLines = [];
  if (diagnosis.checkedAt) diagLines.push(`Pemeriksaan otomatis: ${diagnosis.checkedAt}`);
  if (diagnosis.accountStatus) diagLines.push(`Status layanan: ${diagnosis.accountStatus}`);
  if (diagnosis.internet?.status) diagLines.push(`Sesi internet: ${diagnosis.internet.status}`);
  if (diagnosis.device?.status) diagLines.push(`Status modem: ${diagnosis.device.status}`);
  if (diagnosis.device?.connectedDevices !== null && diagnosis.device?.connectedDevices !== undefined && Number.isFinite(Number(diagnosis.device.connectedDevices))) {
    diagLines.push(`Perangkat terhubung: ${Number(diagnosis.device.connectedDevices)}`);
  }
  if (diagnosis.outage?.zoneLabel) diagLines.push(`Gangguan umum: ${diagnosis.outage.zoneLabel}`);
  return [
    `Laporan dari Asisten Bantuan: ${topic?.title || 'Keluhan lainnya'}`,
    customerLines.length ? `Jawaban pelanggan:\n- ${customerLines.join('\n- ')}` : '',
    diagLines.length ? `Diagnosis:\n- ${diagLines.join('\n- ')}` : '',
    'Pelanggan telah mengonfirmasi pengiriman tiket.'
  ].filter(Boolean).join('\n\n').slice(0, 5000);
}

function prepareTicket(customerId, sessionId) {
  const preview = ticketPreview(customerId, sessionId);
  createMessage(sessionId, 'assistant', 'Ringkasan laporan sudah siap. Periksa isinya, lalu tekan Kirim & Buka Chat untuk menghubungi admin.', {
    kind: 'ticket_preview', preview
  });
  db.prepare(`UPDATE customer_support_sessions SET current_step='ticket_preview',updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(Number(sessionId));
  return serializeSession(getSessionRow(sessionId, customerId));
}

function findDuplicateTicket(customerId, category) {
  return db.prepare(`
    SELECT id FROM tickets
    WHERE customer_id=? AND category=? AND archived_at IS NULL
      AND status IN ('open','assigned','en_route','in_progress','waiting_customer')
    ORDER BY id DESC LIMIT 1
  `).get(Number(customerId), ticketService.normalizeCategory(category)) || null;
}

function validateEscalationToken(customerId, sessionId, token) {
  const session = getSessionRow(sessionId, customerId);
  if (!session) throw new Error('Sesi bantuan tidak ditemukan.');
  const expected = Buffer.from(String(session.escalation_token || ''), 'utf8');
  const provided = Buffer.from(cleanText(token, 120), 'utf8');
  if (!expected.length || expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    throw new Error('Konfirmasi pengiriman tiket tidak valid. Muat ulang bantuan lalu coba lagi.');
  }
  return session;
}

function escalateSession(customerId, sessionId, image = null, idempotencyToken = '') {
  assertAssistantEnabled();
  const session = validateEscalationToken(customerId, sessionId, idempotencyToken);
  if (session.ticket_id) return { ticket: ticketService.getTicketById(session.ticket_id), duplicate: true, session: serializeSession(session) };
  if (session.status !== 'active') throw new Error('Sesi bantuan sudah selesai.');
  const topic = session.topic_id ? getTopicById(session.topic_id) : null;
  const category = topic?.category || 'other';
  const summary = buildTicketSummary(session, topic);
  const duplicate = findDuplicateTicket(customerId, category);
  let ticket;
  let duplicateUsed = false;
  if (duplicate) {
    ticketService.addTicketMessage(duplicate.id, {
      sender_type: 'system', sender_name: 'Asisten Bantuan', message: summary,
      image_url: image?.image_url || '', image_original_name: image?.image_original_name || ''
    });
    ticket = ticketService.getTicketById(duplicate.id);
    duplicateUsed = true;
  } else {
    const customer = db.prepare('SELECT name FROM customers WHERE id=?').get(Number(customerId));
    const created = ticketService.createTicket(customerId, topic?.title || 'Bantuan pelanggan', summary, {
      sender_name: customer?.name || 'Pelanggan', category, priority: topic?.priority,
      image_url: image?.image_url || '', image_original_name: image?.image_original_name || ''
    });
    ticket = ticketService.getTicketById(created.ticketId || created.lastInsertRowid);
  }
  db.prepare(`UPDATE customer_support_sessions SET status='escalated',ticket_id=?,current_step='ticket',escalated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,last_activity_at=CURRENT_TIMESTAMP WHERE id=? AND customer_id=?`)
    .run(ticket.id, session.id, Number(customerId));
  createMessage(session.id, 'assistant', duplicateUsed
    ? `Anda sudah memiliki tiket aktif #${ticket.id} untuk keluhan ini. Ringkasan pemeriksaan ditambahkan ke tiket tersebut.`
    : `Tiket #${ticket.id} berhasil dibuat. Lanjutkan percakapan di Chat Admin. Balasan petugas akan tampil di sana.`,
  { kind: 'ticket_created', ticketId: ticket.id, duplicate: duplicateUsed });
  return { ticket, duplicate: duplicateUsed, session: serializeSession(getSessionRow(session.id, customerId)) };
}

function resolveSession(customerId, sessionId) {
  assertAssistantEnabled();
  const session = getSessionRow(sessionId, customerId);
  if (!session || session.status !== 'active') throw new Error('Sesi bantuan tidak ditemukan atau sudah selesai.');
  createMessage(session.id, 'assistant', 'Syukurlah layanan sudah kembali normal. Sesi bantuan ini ditutup dan dapat dibuka kembali kapan saja jika diperlukan.', { kind: 'resolved' });
  db.prepare(`UPDATE customer_support_sessions SET status='resolved',current_step='done',resolved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(session.id);
  return serializeSession(getSessionRow(session.id, customerId));
}

function showMainMenu(customerId, sessionId) {
  assertAssistantEnabled();
  const session = getSessionRow(sessionId, customerId);
  if (!session || session.status !== 'active') throw new Error('Sesi bantuan tidak ditemukan atau sudah selesai.');
  db.prepare(`UPDATE customer_support_sessions SET topic_id=NULL,current_step='menu',updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(session.id);
  createMessage(session.id, 'assistant', 'Silakan pilih topik bantuan yang sesuai dengan kondisi Anda.', { kind: 'menu' });
  return serializeSession(getSessionRow(session.id, customerId));
}

function updateTopic(id, input = {}) {
  const current = getTopicById(id);
  if (!current) throw new Error('Topik bantuan tidak ditemukan.');
  const category = ticketService.normalizeCategory(input.category || current.category);
  const priority = PRIORITIES.has(input.priority) ? input.priority : current.priority;
  const keywords = Array.isArray(input.keywords) ? input.keywords : String(input.keywords || '').split(/[\n,]/);
  const guidance = Array.isArray(input.guidance) ? input.guidance : String(input.guidance || '').split(/\r?\n/);
  const actions = normalizeActions(input.actions || current.actions);
  if (!cleanText(input.title || current.title, 120)) throw new Error('Judul topik wajib diisi.');
  if (!cleanText(input.welcome || current.welcome, 2000)) throw new Error('Jawaban pembuka wajib diisi.');
  if (!actions.length) throw new Error('Minimal satu tombol tindakan harus tersedia.');
  db.prepare(`UPDATE customer_support_topics SET title=?,description=?,icon=?,category=?,priority=?,keywords_json=?,welcome_text=?,guidance_json=?,escalation_text=?,actions_json=?,is_active=?,sort_order=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(
      cleanText(input.title || current.title, 120), cleanText(input.description, 240), cleanText(input.icon || current.icon, 80), category, priority,
      JSON.stringify(keywords.map((item) => cleanText(item, 120)).filter(Boolean).slice(0, 40)),
      cleanText(input.welcome || current.welcome, 2000), JSON.stringify(guidance.map((item) => cleanText(item, 300)).filter(Boolean).slice(0, 12)),
      cleanText(input.escalation, 1000), JSON.stringify(actions), input.active === false || input.active === 0 || input.active === '0' ? 0 : 1,
      Math.max(0, Math.min(9999, Number(input.sortOrder ?? current.sortOrder) || 0)), current.id
    );
  return getTopicById(current.id);
}

function resetTopic(id) {
  const current = getTopicById(id);
  if (!current) throw new Error('Topik bantuan tidak ditemukan.');
  const original = defaultTopicByKey(current.key);
  if (!original) throw new Error('Topik ini tidak memiliki jawaban bawaan.');
  return updateTopic(id, {
    title: original.title, description: original.description, icon: original.icon,
    category: original.category, priority: original.priority, keywords: original.keywords,
    welcome: original.welcome, guidance: original.guidance, escalation: original.escalation,
    actions: original.actions, active: true, sortOrder: original.sortOrder
  });
}

function getStats() {
  ensureDefaultTopics();
  const totals = db.prepare(`
    SELECT COUNT(1) AS total,
      SUM(CASE WHEN status='resolved' THEN 1 ELSE 0 END) AS resolved,
      SUM(CASE WHEN status='escalated' THEN 1 ELSE 0 END) AS escalated,
      SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active
    FROM customer_support_sessions
  `).get();
  const unmatched = db.prepare(`SELECT COUNT(1) AS count FROM customer_support_messages WHERE sender_type='assistant' AND json_extract(payload_json,'$.kind')='unmatched'`).get();
  const topTopics = db.prepare(`
    SELECT topic.title,topic.topic_key,COUNT(1) AS count
    FROM customer_support_sessions session JOIN customer_support_topics topic ON topic.id=session.topic_id
    GROUP BY session.topic_id ORDER BY count DESC,topic.title ASC LIMIT 5
  `).all();
  const total = Number(totals.total || 0);
  const resolved = Number(totals.resolved || 0);
  return {
    total, resolved, escalated: Number(totals.escalated || 0), active: Number(totals.active || 0),
    unmatched: Number(unmatched.count || 0), selfServiceRate: total ? Math.round((resolved / total) * 100) : 0,
    topTopics: topTopics.map((row) => ({ key: row.topic_key, title: row.title, count: Number(row.count || 0) }))
  };
}

ensureDefaultTopics();

module.exports = {
  DEFAULT_TOPICS,
  SESSION_STATUSES,
  ACTION_TYPES,
  listTopics,
  getTopicByKey,
  getTopicById,
  matchTopics,
  getCustomerState,
  startTopic,
  sendQuestion,
  diagnoseSession,
  prepareTicket,
  ticketPreview,
  escalateSession,
  resolveSession,
  showMainMenu,
  updateTopic,
  resetTopic,
  getStats,
  serializeSession,
  getSessionRow,
  buildTicketSummary,
  validateEscalationToken,
  getSupportPhone
};
