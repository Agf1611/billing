const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const instance = crypto.createHash('sha256').update(root + ':' + (process.env.PORT || 'default')).digest('hex').slice(0, 16);
const defaultPath = path.join(os.homedir(), '.sickas', 'ai', instance, 'gemini.json');
const defaults = { enabled: false, techEnabled: false, cashierEnabled:false, model: 'gemini-3.5-flash-lite', dailyLimit: 100, apiKey: '', testedAt: null, testedFingerprint: '' };
function fail(message) { throw Object.assign(new Error(message), { status: 400 }); }

function createConfigStore(file = process.env.BILLING_AI_CONFIG_PATH || defaultPath) {
  file = path.resolve(file);
  const relative = path.relative(root, file);
  if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
    throw new Error('BILLING_AI_CONFIG_PATH harus berada di luar direktori aplikasi.');
  }
  function read() {
    try { return { ...defaults, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) { if (e.code === 'ENOENT') return { ...defaults }; throw new Error('Konfigurasi AI tidak dapat dibaca.'); }
  }
  function write(value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
      if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  function fingerprint(c) { return crypto.createHash('sha256').update(c.model + ':' + c.apiKey).digest('hex'); }
  function publicConfig(c = read()) {
    return { enabled: c.enabled === true, techEnabled:c.techEnabled === true, cashierEnabled:c.cashierEnabled===true, model: c.model, dailyLimit: c.dailyLimit,
      hasKey: Boolean(c.apiKey), testedAt: c.testedFingerprint === fingerprint(c) ? c.testedAt : null };
  }
  function save(input) {
    const c = read();
    if (typeof input.enabled !== 'boolean') fail('Status aktif tidak valid.');
    if (input.techEnabled !== undefined && typeof input.techEnabled !== 'boolean') fail('Status akses teknisi tidak valid.');
    if (input.cashierEnabled !== undefined && typeof input.cashierEnabled !== 'boolean') fail('Status akses kasir tidak valid.');
    if (!/^gemini-[a-z0-9][a-z0-9.-]{1,79}$/.test(input.model || '')) fail('Kode model Gemini tidak valid.');
    if (!Number.isInteger(input.dailyLimit) || input.dailyLimit < 1 || input.dailyLimit > 1000) fail('Batas harian harus 1–1000 permintaan.');
    // Google authorization keys can contain dots (AQ.*); reject whitespace and header control characters.
    if (input.apiKey !== undefined && input.apiKey !== '' && (typeof input.apiKey !== 'string' || !/^[A-Za-z0-9_.-]{20,200}$/.test(input.apiKey))) fail('Format API key tidak valid.');
    if (input.deleteKey && input.apiKey) fail('Pilih simpan atau hapus API key.');
    const next = { ...c, enabled: input.enabled, techEnabled:input.techEnabled ?? c.techEnabled,cashierEnabled:input.cashierEnabled??c.cashierEnabled, model: input.model, dailyLimit: input.dailyLimit,
      apiKey: input.deleteKey ? '' : (input.apiKey || c.apiKey) };
    if (fingerprint(next) !== fingerprint(c)) { next.testedAt = null; next.testedFingerprint = ''; next.enabled = false; }
    if (next.enabled && (!next.apiKey || next.testedFingerprint !== fingerprint(next))) fail('Uji koneksi berhasil diperlukan sebelum mengaktifkan AI.');
    write(next);
    return publicConfig(next);
  }
  function markTested(snapshot) {
    const current = read();
    if (fingerprint(current) !== fingerprint(snapshot)) return;
    current.testedAt = new Date().toISOString(); current.testedFingerprint = fingerprint(current);
    write(current);
  }
  return { read, save, publicConfig, markTested };
}
module.exports = { createConfigStore };
