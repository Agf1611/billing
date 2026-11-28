// Portal writes use a unique account identity and retain queued work across restarts.
// HTTP 202 is acceptance, not confirmation that the modem applied the change.
const { createHash, randomBytes, createCipheriv, createDecipheriv } = require('crypto');
const { getPppConnections, getDeviceSerial } = require('./acsDeviceIdentity');
const { discoverWifiNetworks, selectedWifiPaths, publicWifiNetworks } = require('./portalWifiNetworks');

const clean = value => String(value || '').trim();
const at = (object, path) => path.split('.').reduce((node, key) => node?.[key], object);
const digest = (salt, values) => createHash('sha256').update(salt + JSON.stringify(values)).digest('hex');

function selectOwnedDevice(customer, devices) {
  const ppp = clean(customer?.pppoe_username);
  const serial = clean(customer?.device_serial_number).toLowerCase();
  const tag = clean(customer?.genieacs_tag);
  const candidates = devices.filter(device =>
    (ppp && getPppConnections(device).some(item => item.username === ppp)) ||
    (serial && getDeviceSerial(device).toLowerCase() === serial) ||
    (tag && (device._id === tag || device._tags?.includes(tag))));
  const unique = [...new Map(candidates.map(device => [device._id, device])).values()];
  if (unique.length !== 1) {
    const error = new Error(unique.length ? 'Identitas modem belum unik. Hubungi admin untuk memeriksa pemetaan perangkat.' : 'Modem belum terhubung dengan akun ini. Hubungi admin.');
    if (!unique.length) error.code = 'ACS_NOT_REGISTERED';
    throw error;
  }
  const device = unique[0];
  const usernames = getPppConnections(device).map(item => item.username);
  if ((serial && getDeviceSerial(device).toLowerCase() !== serial) ||
      (ppp && usernames.length && !usernames.includes(ppp))) {
    throw new Error('Identitas modem berbeda dengan akun. Hubungi admin untuk memeriksa perangkat.');
  }
  return device;
}

function wifiPaths(device, kind, networkId) {
  const id = networkId || discoverWifiNetworks(device)[0]?.id;
  return id ? selectedWifiPaths(device, kind, id) : [];
}

// A WiFi connection probe must not depend on disappearing phone/host entries.
function refreshPaths(device) {
  const paths = ['InternetGatewayDevice.DeviceInfo.UpTime','Device.DeviceInfo.UpTime', ...discoverWifiNetworks(device).map(network => network.ssidPath)];
  return [...new Set(paths)].filter(path => {
    const node = at(device,path);
    return node && typeof node === 'object' && '_value' in node;
  });
}

function createPortalAcsService({ db, axios, getConfig, getCatalog, audit = () => {}, now = () => Date.now(), getPasswordKey }) {
  let initialized = false;
  let passwordKey;
  function key() {
    if (passwordKey) return passwordKey;
    if (getPasswordKey) return (passwordKey = getPasswordKey());
    const fs = require('fs'), path = require('path');
    if (!db.name || db.name === ':memory:') throw new Error('Password key unavailable');
    const file = path.join(path.dirname(path.resolve(db.name)), '.wifi-password.key');
    try { fs.writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    passwordKey = fs.readFileSync(file);
    if (passwordKey.length !== 32) { passwordKey = null; throw new Error('Invalid password key'); }
    return passwordKey;
  }
  function sealPassword(value, context) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(), iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }
  function openPassword(value, context) {
    const bytes = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0,12));
    cipher.setAAD(Buffer.from(context));cipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  }
  const passwordContext = row => JSON.stringify([Number(row.customer_id), row.device_id, row.network_id || '']);
  const busy = new Set();
  const discoveryAttempts = new Map();
  function ensure() {
    if (initialized) return;
    db.exec(`CREATE TABLE IF NOT EXISTS customer_portal_acs_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL,
      kind TEXT NOT NULL, device_id TEXT NOT NULL, task_id TEXT,
      status TEXT NOT NULL, paths TEXT NOT NULL, salt TEXT NOT NULL, expected_hash TEXT NOT NULL,
      requested_at TEXT NOT NULL, checked_at TEXT, message TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_acs_pending ON customer_portal_acs_operations(customer_id, kind) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS idx_portal_acs_customer ON customer_portal_acs_operations(customer_id, id);`);
    if (!db.prepare("PRAGMA table_info(customer_portal_acs_operations)").all().some(column=>column.name==='network_id')) db.exec("ALTER TABLE customer_portal_acs_operations ADD COLUMN network_id TEXT NOT NULL DEFAULT ''");
    if (!db.prepare("PRAGMA table_info(customer_portal_acs_operations)").all().some(column=>column.name==='password_ciphertext')) db.exec("ALTER TABLE customer_portal_acs_operations ADD COLUMN password_ciphertext TEXT NOT NULL DEFAULT ''");
    if (!db.prepare("PRAGMA table_info(customer_portal_acs_operations)").all().some(column=>column.name==='failure_code')) db.exec("ALTER TABLE customer_portal_acs_operations ADD COLUMN failure_code TEXT NOT NULL DEFAULT ''");
    initialized = true;
  }
  function config() {
    const cfg = getConfig();
    if (!cfg?.baseURL) throw new Error('Layanan pengaturan modem belum tersedia. Hubungi admin.');
    return { baseURL: cfg.baseURL.replace(/\/$/, ''), auth: cfg.username || cfg.password ? { username: cfg.username, password: cfg.password } : undefined, timeout: 12000 };
  }
  async function getDevice(id) {
    const cfg = config();
    const response = await axios.get(cfg.baseURL + '/devices', { auth: cfg.auth, timeout: cfg.timeout, params: { query: JSON.stringify({ _id: id }) } });
    const rows = response.data;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]._id !== id) throw new Error('Data modem belum dapat diperiksa.');
    return rows[0];
  }
  async function owned(customer) {
    if (!Number.isInteger(Number(customer?.id)) || Number(customer.id) <= 0) throw new Error('Akun pelanggan tidak ditemukan.');
    config();
    const match = selectOwnedDevice(customer, await getCatalog());
    let device = await getDevice(match._id);
    selectOwnedDevice(customer, [device]);
    if (!discoverWifiNetworks(device).length && now() - (discoveryAttempts.get(device._id) || 0) > 600000) {
      if (discoveryAttempts.size >= 500) discoveryAttempts.delete(discoveryAttempts.keys().next().value);
      discoveryAttempts.set(device._id,now());
      const objectName = device.InternetGatewayDevice ? 'InternetGatewayDevice.LANDevice' : device.Device ? 'Device.WiFi' : '';
      if (objectName) try {
        const cfg = config();
        const tasks = await axios.get(cfg.baseURL+'/tasks',{auth:cfg.auth,timeout:cfg.timeout,params:{query:JSON.stringify({device:device._id})}});
        if (!Array.isArray(tasks.data)) throw new Error('Invalid tasks response');
        if (!tasks.data.some(task=>task.device===device._id && task.name==='refreshObject' && task.objectName===objectName)) {
          await axios.post(cfg.baseURL+'/devices/'+encodeURIComponent(device._id)+'/tasks',{name:'refreshObject',objectName},{auth:cfg.auth,timeout:8000,params:{connection_request:'',timeout:5000},validateStatus:()=>true});
        }
        const refreshed = await getDevice(device._id);
        selectOwnedDevice(customer,[refreshed]);
        device = refreshed;
      } catch { /* Keep existing data; the bounded read can finish on the next inform. */ }
    }
    return device;
  }
  function pending(customerId, kind) {
    ensure();
    return db.prepare("SELECT * FROM customer_portal_acs_operations WHERE customer_id=? AND kind=? AND status='pending' ORDER BY id DESC LIMIT 1").get(customerId, kind);
  }
  function publicResult(row, duplicate = false) {
    return { ok: row.status !== 'failed', pending: row.status === 'pending', confirmed: row.status === 'confirmed', duplicate, message: row.message, operationId: row.id, networkId: row.network_id || '' };
  }
  function save(row, status, message) {
    db.prepare('UPDATE customer_portal_acs_operations SET status=?, message=?, checked_at=? WHERE id=?').run(status, message, new Date(now()).toISOString(), row.id);
    return publicResult({ ...row, status, message });
  }
  async function inspect(customer, kind) {
    const row = pending(customer.id, kind);
    if (!row) {
      // Another tab may have confirmed the same read between polling requests.
      if (kind === 'refresh') {
        const latest = db.prepare('SELECT * FROM customer_portal_acs_operations WHERE customer_id=? AND kind=? ORDER BY id DESC LIMIT 1').get(customer.id,kind);
        if (latest?.status === 'confirmed' && now() - Date.parse(latest.checked_at || latest.requested_at) < 60000) return publicResult(latest,true);
      }
      return null;
    }
    try {
      const device = await owned(customer);
      if (device._id !== row.device_id) return save(row, 'pending', 'Modem akun berubah. Hubungi admin untuk memeriksa permintaan sebelumnya.');
      const cfg = config();
      const tasks = await axios.get(cfg.baseURL + '/tasks', { auth: cfg.auth, timeout: cfg.timeout, params: { query: JSON.stringify({ device: row.device_id }) } });
      if (!Array.isArray(tasks.data)) throw new Error('Invalid tasks response');
      const taskName = kind === 'reboot' ? 'reboot' : kind === 'refresh' ? 'getParameterValues' : 'setParameterValues';
      // A timed-out request may have no task ID. Unrelated old tasks must not
      // block confirmation of fresh values returned for this operation.
      const stillQueued = row.task_id
        ? tasks.data.some(task => String(task._id) === row.task_id)
        : tasks.data.some(task => {
          if (task.name !== taskName) return false;
          const queuedAt = Date.parse(task.timestamp);
          return !Number.isFinite(queuedAt) || queuedAt >= Date.parse(row.requested_at) - 1000;
        });
      if (stillQueued && row.task_id && ['ssid', 'password'].includes(kind)) {
        const faults = await axios.get(cfg.baseURL + '/faults', {auth:cfg.auth,timeout:cfg.timeout,params:{query:JSON.stringify({device:row.device_id})}});
        const fault = Array.isArray(faults.data) && faults.data.find(item => item._id === row.device_id + ':task_' + row.task_id && ['cwmp.9003','cwmp.9005','cwmp.9007','cwmp.9008'].includes(item.code));
        const task = tasks.data.find(item => String(item._id) === row.task_id);
        if (fault && task?.device === row.device_id && task.name === 'setParameterValues') {
          // A permanent device rejection must not keep retrying an invalid write indefinitely.
          try { await axios.delete(cfg.baseURL + '/tasks/' + encodeURIComponent(row.task_id), {auth:cfg.auth,timeout:cfg.timeout}); }
          catch (error) { if (error.response?.status !== 404) throw error; }
          db.prepare('UPDATE customer_portal_acs_operations SET failure_code=? WHERE id=?').run(fault.code,row.id);
          return {...save(row, 'failed', fault.code === 'cwmp.9007' ? 'Nilai sandi atau nama WiFi ditolak modem. Periksa isian sebelum menyimpan kembali.' : 'Parameter perubahan ditolak modem. Aplikasi akan memilih parameter lain yang tersedia saat Anda menyimpan kembali.'), failureCode:fault.code};
        }
      }
      const recordedPaths = JSON.parse(row.paths);
      const paths = kind === 'refresh' ? recordedPaths.filter(path => refreshPaths(device).includes(path)) : recordedPaths;
      const fresh = paths.length > 0 && paths.every(path => {
        const node = at(device, path);
        return node && new Date(node._timestamp || 0).getTime() >= new Date(row.requested_at).getTime();
      });
      const values = paths.map(path => at(device, path)?._value);
      const bootAt = Math.max(...[device._lastBoot, device.Events?.Boot?._value, device.Events?.Boot].map(value => Date.parse(value) || 0));
      const completed = kind === 'reboot' ? bootAt > Date.parse(row.requested_at) : fresh && (kind === 'refresh' || digest(row.salt, values) === row.expected_hash);
      if (!stillQueued && completed) {
        return save(row, 'confirmed', kind === 'reboot' ? 'Modem melaporkan mulai ulang setelah permintaan Anda.' : kind === 'refresh' ? 'Data modem sudah diperbarui.' : kind === 'ssid' ? 'Nama WiFi utama sudah dikonfirmasi perangkat.' : 'Password WiFi utama sudah dikonfirmasi perangkat.');
      }
      // An absent known task plus a recent inform releases an old write without claiming success or replaying it.
      const lastInform = Date.parse(device._lastInform);
      if (['ssid', 'password'].includes(kind) && row.task_id && !stillQueued &&
          now() - Date.parse(row.requested_at) > 86400000 &&
          lastInform > Date.parse(row.requested_at) && now() - lastInform >= 0 && now() - lastInform < 900000) {
        return save(row, 'failed', 'Permintaan lama sudah tidak berada di antrean modem; hasilnya tidak dapat dipastikan. Silakan masukkan dan simpan sandi atau nama WiFi yang Anda inginkan kembali.');
      }
      return save(row, 'pending', now() - Date.parse(row.requested_at) > 86400000
        ? 'Perubahan belum terkonfirmasi lebih dari 24 jam. Hubungi admin; permintaan tidak dikirim ulang.'
        : 'Perintah masih menunggu konfirmasi modem. Tidak perlu menyimpan berulang kali.');
    } catch {
      return save(row, 'pending', 'Konfirmasi modem belum dapat diperiksa. Permintaan sebelumnya tetap disimpan tanpa dikirim ulang.');
    }
  }
  async function submit(customer, kind, value, actor) {
    ensure();
    if (!['ssid', 'password', 'reboot', 'refresh'].includes(kind)) return { ok: false, message: 'Tindakan modem tidak didukung.' };
    const key = Number(customer?.id) + ':' + kind;
    if (busy.has(key)) return { ok: false, pending: true, message: 'Permintaan sedang diproses. Tunggu sebentar.' };
    busy.add(key);
    try {
      const previous = pending(customer.id, kind);
      if (previous) {
        const inspected = await inspect(customer, kind);
        if (!inspected?.confirmed && inspected?.pending !== false) {
          // ponytail: only read-only probes expire; uncertain writes stay pending to avoid replaying a password change.
          if (kind === 'refresh' && now() - Date.parse(previous.requested_at) >= 90000) {
            if ((await owned(customer))._id !== previous.device_id) return {...inspected,duplicate:true};
            const cfg = config();
            if (previous.task_id) {
              const tasks = await axios.get(cfg.baseURL + '/tasks', {auth:cfg.auth, timeout:cfg.timeout, params:{query:JSON.stringify({device:previous.device_id})}});
              if (!Array.isArray(tasks.data)) throw new Error('Data modem belum dapat diperiksa.');
              const task = tasks.data.find(task => String(task._id) === previous.task_id);
              if (task) {
                if (task.device !== previous.device_id || task.name !== 'getParameterValues') throw new Error('Data modem: pemeriksaan sebelumnya perlu diperiksa admin.');
                try { await axios.delete(cfg.baseURL + '/tasks/' + encodeURIComponent(previous.task_id), {auth:cfg.auth,timeout:cfg.timeout}); }
                catch (error) { if (error.response?.status !== 404) throw error; }
              }
            }
            save(previous, 'failed', 'Pemeriksaan koneksi lama berakhir dan diganti pemeriksaan baru. Pengaturan WiFi tidak diubah.');
          } else {
            return { ...inspected, duplicate: true, ...(clean(actor?.wifiNetwork) && clean(previous.network_id) !== clean(actor.wifiNetwork) ? { ok: false, message: 'Masih ada perubahan WiFi yang menunggu modem. Periksa hasilnya sebelum mengubah jaringan lain.' } : {}) };
          }
        }
        // Previous work is complete. Continue with the value submitted now rather
        // than accidentally reporting the old change as success for a new value.
      }
      if (kind === 'reboot' || kind === 'refresh') {
        const latest = db.prepare('SELECT * FROM customer_portal_acs_operations WHERE customer_id=? AND kind=? ORDER BY id DESC LIMIT 1').get(customer.id, kind);
        const cooldownMs = kind === 'reboot' ? 300000 : 60000;
        if (latest?.status === 'confirmed' && now() - Date.parse(latest.requested_at) < cooldownMs) return { ...publicResult(latest, true), skipped: true };
      }
      const device = await owned(customer);
      const selectedNetwork = discoverWifiNetworks(device).find(network=>network.id === clean(actor?.wifiNetwork)) || (!clean(actor?.wifiNetwork) ? discoverWifiNetworks(device)[0] : null);
      let paths = kind === 'reboot' ? [] : kind === 'refresh' ? refreshPaths(device) : wifiPaths(device, kind, clean(actor?.wifiNetwork));
      if (kind === 'password' && selectedNetwork) {
        const history = db.prepare("SELECT paths,status,failure_code FROM customer_portal_acs_operations WHERE customer_id=? AND device_id=? AND network_id=? AND kind='password' ORDER BY id DESC LIMIT 30").all(customer.id,device._id,selectedNetwork.id);
        const latest = new Map();
        for (const row of history) for (const path of JSON.parse(row.paths)) if (!latest.has(path)) latest.set(path,row);
        const candidates = (selectedNetwork.passwordPaths || []).filter(path=>{const row=latest.get(path);return !(row?.status==='failed' && ['cwmp.9003','cwmp.9005','cwmp.9008'].includes(row.failure_code));});
        candidates.sort((a,b)=>Number(latest.get(b)?.status==='confirmed')-Number(latest.get(a)?.status==='confirmed'));
        paths = candidates.length ? [candidates[0]] : [];
      }
      if (kind !== 'reboot' && !paths.length) return { ok: false, message: 'Jaringan WiFi yang dipilih tidak tersedia atau tidak dapat diubah. Hubungi admin.' };
      const cfg = config();
      const salt = randomBytes(16).toString('hex');
      const networkId = clean(actor?.wifiNetwork) || discoverWifiNetworks(device)[0]?.id || '';
      const ciphertext = kind === 'password' ? sealPassword(value, passwordContext({customer_id:customer.id,device_id:device._id,network_id:networkId})) : '';
      const requestedAt = new Date(now()).toISOString();
      const id = db.prepare("INSERT INTO customer_portal_acs_operations(customer_id,kind,device_id,status,paths,salt,expected_hash,requested_at,message,network_id,password_ciphertext) VALUES(?,?,?,'pending',?,?,?,?,?,?,?)")
        .run(customer.id, kind, device._id, JSON.stringify(paths), salt, digest(salt, paths.map(() => value)), requestedAt, 'Permintaan sedang diproses.', networkId, ciphertext).lastInsertRowid;
      const row = { id, status: 'pending', network_id: networkId };
      // Persist before network I/O: timeout/disconnection must never trigger a blind retry.
      try {
        const response = await axios.post(cfg.baseURL + '/devices/' + encodeURIComponent(device._id) + '/tasks', kind === 'reboot'
          ? { name: 'reboot' }
          : kind === 'refresh' ? { name: 'getParameterValues', parameterNames: paths }
          : { name: 'setParameterValues', parameterValues: paths.map(path => [path, value, 'xsd:string']) },
        { auth: cfg.auth, timeout: 18000, params: { connection_request: '', timeout: 10000 }, validateStatus: () => true });
        const taskId = clean(response.data?._id);
        if (taskId) db.prepare('UPDATE customer_portal_acs_operations SET task_id=? WHERE id=?').run(taskId, id);
        const confirmed = response.status === 200;
        const queued = response.status === 202;
        // Non-2xx can follow successful enqueueing; keep uncertain outcomes pending.
        const rejected = [400, 401, 403, 404].includes(response.status) && !taskId;
        const message = confirmed
          ? (kind === 'reboot' ? 'Modem menerima perintah mulai ulang. Tunggu hingga tersambung kembali.' : kind === 'refresh' ? 'Data modem sudah diperbarui.' : 'Perangkat mengonfirmasi perubahan ' + (kind === 'ssid' ? 'nama' : 'sandi') + ' ' + (discoverWifiNetworks(device).find(network=>network.id===clean(actor?.wifiNetwork))?.label || 'WiFi utama') + '.')
          : rejected ? 'Perintah ditolak layanan modem. Hubungi admin.'
          : queued ? (kind === 'reboot' ? 'Permintaan mulai ulang masuk antrean modem. Tidak perlu menekan ulang.' : kind === 'refresh' ? 'Permintaan pembaruan data masuk antrean modem. Data terakhir tetap ditampilkan.' : 'Perubahan masuk antrean. Akan diterapkan saat modem terhubung; tidak perlu menyimpan ulang.')
          : 'Hasil perintah belum terkonfirmasi. Tekan Perbarui untuk memeriksa; jangan kirim ulang.';
        const result = save(row, confirmed ? 'confirmed' : rejected ? 'failed' : 'pending', message);
        // Audit failure must not turn a modem-confirmed result into an uncertain write.
        try { audit({ customerId: customer.id, deviceId: device._id, kind, status: confirmed ? 'confirmed' : rejected ? 'failed' : 'pending', actor }); } catch { /* transport result is authoritative */ }
        if (!confirmed && !rejected && taskId && ['ssid','password'].includes(kind)) {
          const checked = await inspect(customer,kind);
          if (checked && !checked.pending) {
            if (kind === 'password' && ['cwmp.9003','cwmp.9005','cwmp.9008'].includes(checked.failureCode) && !actor?._parameterFallback) {
              // Retry once, only after a definite rejection and removal of that exact queued task.
              busy.delete(key);
              return await submit(customer,kind,value,{...actor,_parameterFallback:true});
            }
            return checked;
          }
        }
        return result;
      } catch {
        return save(row, 'pending', 'Koneksi terputus saat memproses perintah. Status belum pasti; tekan Perbarui untuk memeriksa tanpa mengirim ulang.');
      }
    } catch (error) {
      const safe = /^(Identitas|Modem|Akun|Layanan|Data modem)/.test(error.message);
      return { ok: false, ...(error.code === 'ACS_NOT_REGISTERED' ? { unavailable: true } : {}), message: safe ? error.message : 'Pengaturan modem belum dapat diproses. Coba Perbarui atau hubungi admin.' };
    } finally { busy.delete(key); }
  }
  async function read(customer) {
    try { return { ok: true, device: await owned(customer) }; }
    catch { return { ok: false, device: null, message: 'Data modem belum dapat dipastikan untuk akun ini. Hubungi admin jika belum tampil.' }; }
  }
  async function lastPassword(customer, networkId) {
    ensure();
    const device = await owned(customer);
    if (!discoverWifiNetworks(device).some(network => network.id === networkId)) throw new Error('Jaringan WiFi tidak ditemukan.');
    const row = db.prepare("SELECT * FROM customer_portal_acs_operations WHERE customer_id=? AND device_id=? AND network_id=? AND kind='password' AND status='confirmed' ORDER BY id DESC LIMIT 1").get(customer.id,device._id,networkId);
    if (!row?.password_ciphertext) return { available: false, message: 'Belum ada sandi terkonfirmasi yang tersimpan untuk jaringan ini. Sandi akan tersimpan setelah perubahan berikutnya berhasil melalui aplikasi.' };
    return { available: true, password: openPassword(row.password_ciphertext, passwordContext(row)), changedAt: row.checked_at || row.requested_at, message: 'Sandi terakhir yang dikonfirmasi melalui aplikasi. Jika diubah langsung di modem, sandi ini mungkin sudah berbeda.' };
  }
  return { submit, inspect, read, lastPassword, networks: publicWifiNetworks };
}

module.exports = { createPortalAcsService, selectOwnedDevice, wifiPaths, refreshPaths };
