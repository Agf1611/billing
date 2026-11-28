const dns = require('dns');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const RosClient = require('ros-client');
const { RouterOSClient } = require('routeros-client');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const networkIntegration = require('./networkIntegrationService');

function envNumber(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const MIKROTIK_CONNECT_TIMEOUT_MS = envNumber('MIKROTIK_CONNECT_TIMEOUT_MS', 1800, 500);
const MIKROTIK_QUEUE_WAIT_TIMEOUT_MS = envNumber('MIKROTIK_QUEUE_WAIT_TIMEOUT_MS', 45000, 5000);
const MIKROTIK_CONNECTION_HOLD_TIMEOUT_MS = envNumber('MIKROTIK_CONNECTION_HOLD_TIMEOUT_MS', 45000, 10000);
const MIKROTIK_SUCCESS_LOG_TTL_MS = envNumber('MIKROTIK_SUCCESS_LOG_TTL_MS', 120000, 30000);
const MIKROTIK_WRITE_COMMAND_TIMEOUT_MS = envNumber('MIKROTIK_WRITE_COMMAND_TIMEOUT_MS', 7000, 1500);
const MIKROTIK_FAILURE_COOLDOWN_MS = envNumber('MIKROTIK_FAILURE_COOLDOWN_MS', 30000, 5000, 300000);
const MIKROTIK_FAILURE_LOG_TTL_MS = envNumber('MIKROTIK_FAILURE_LOG_TTL_MS', 120000, 10000, 900000);
const MIKROTIK_PROCESS_LOCK_STALE_MS = envNumber(
  'MIKROTIK_PROCESS_LOCK_STALE_MS',
  Math.max(90000, MIKROTIK_CONNECTION_HOLD_TIMEOUT_MS + 30000),
  60000,
  300000
);
const MIKROTIK_PROCESS_LOCK_ROOT = path.join(os.tmpdir(), 'sickas-mikrotik-locks');
// Collector monitoring berjalan tiap 60 detik. Cache sedikit lebih panjang
// membuat collector usage dan halaman admin memakai snapshot yang sama alih-alih
// membuka sesi API kedua ke router yang sedang lambat.
const MIKROTIK_PPPOE_ACTIVE_CACHE_TTL_MS = envNumber('MIKROTIK_PPPOE_ACTIVE_CACHE_TTL_MS', 75000, 5000, 120000);
const connectionProbeCache = new Map();
const connectionQueueByRouter = new Map();
const connectionSuccessLogCache = new Map();
const listCache = new Map();
const listReadInFlight = new Map();
const missingRouterNoticeCache = new Map();
const throttledWarnCache = new Map();

function cacheKey(routerId, name) {
  const rid = routerId == null || String(routerId).trim() === '' ? 'default' : String(routerId).trim();
  return `${name}:${rid}`;
}

function normalizeRouterId(routerId) {
  const normalized = Number(routerId);
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

function buildRouterNotFoundError(routerId) {
  const normalizedRouterId = normalizeRouterId(routerId);
  const error = new Error(`Router with ID ${normalizedRouterId ?? routerId} not found`);
  error.code = 'ROUTER_NOT_FOUND';
  error.routerId = normalizedRouterId;
  return error;
}

function isRouterNotFoundError(error) {
  return Boolean(error) && (error.code === 'ROUTER_NOT_FOUND' || String(error.message || '').includes('Router with ID'));
}

function isTransientMikrotikReadError(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error || '').toLowerCase();
  return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED'].includes(code)
    || message.includes('timeout')
    || message.includes('timed out')
    || message.includes('socket closed')
    || message.includes('connection closed')
    || message.includes('connection reset');
}

function logMissingRouterNotice(context, routerId) {
  const normalizedRouterId = normalizeRouterId(routerId);
  if (!normalizedRouterId) return;
  const key = `${context}:${normalizedRouterId}`;
  const now = Date.now();
  const lastLoggedAt = Number(missingRouterNoticeCache.get(key) || 0);
  if ((now - lastLoggedAt) < 60000) return;
  missingRouterNoticeCache.set(key, now);
  logger.warn(`[MikroTik] ${context}: router ${normalizedRouterId} sudah tidak ada. Referensi akan di-skip.`);
}

function logThrottledWarn(key, message, ttlMs = 120000) {
  const cacheKey = String(key || message || 'warning');
  const now = Date.now();
  const lastLoggedAt = Number(throttledWarnCache.get(cacheKey) || 0);
  if ((now - lastLoggedAt) < Math.max(1000, Number(ttlMs) || 0)) return;
  throttledWarnCache.set(cacheKey, now);
  logger.warn(message);
}

function logMikrotikFailure(context, routerId, error) {
  const rid = normalizeRouterId(routerId) || 'default';
  const code = String(error?.code || 'ERROR').trim();
  const message = String(error?.message || error || 'Koneksi MikroTik gagal').trim();
  logThrottledWarn(
    `failure:${context}:${rid}:${code}:${message}`,
    `[MikroTik] ${context} gagal untuk router ${rid}: ${message}`,
    MIKROTIK_FAILURE_LOG_TTL_MS
  );
}

function invalidateRouterCaches(routerId = null) {
  const normalizedRouterId = normalizeRouterId(routerId);
  const keyPart = normalizedRouterId == null ? 'default' : String(normalizedRouterId);
  for (const key of Array.from(listCache.keys())) {
    if (String(key).endsWith(`:${keyPart}`)) listCache.delete(key);
  }
  for (const key of Array.from(missingRouterNoticeCache.keys())) {
    if (String(key).endsWith(`:${keyPart}`)) missingRouterNoticeCache.delete(key);
  }
}

function getCachedList(key, ttlMs) {
  const hit = listCache.get(key);
  if (!hit) return null;
  const age = Date.now() - Number(hit.ts || 0);
  if (age >= Math.max(0, Number(ttlMs) || 0)) return null;
  return hit.data;
}

function setCachedList(key, data) {
  listCache.set(key, { ts: Date.now(), data });
}

function runListReadSingleFlight(key, readFn) {
  const existing = listReadInFlight.get(key);
  if (existing) return existing;

  const pending = Promise.resolve()
    .then(readFn)
    .finally(() => {
      if (listReadInFlight.get(key) === pending) listReadInFlight.delete(key);
    });
  listReadInFlight.set(key, pending);
  return pending;
}

function invalidateListCaches(routerId, names = []) {
  for (const name of Array.isArray(names) ? names : []) {
    listCache.delete(cacheKey(routerId, name));
  }
}

function withTimeout(promise, timeoutMs, label) {
  const ms = Math.max(200, Number(timeoutMs) || 0);
  if (!ms) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => {
        clearTimeout(t);
        reject(new Error(`Timeout ${ms}ms${label ? `: ${label}` : ''}`));
      }, ms);
    })
  ]);
}

function buildConnectionQueueKey(config = {}) {
  return [
    String(config.host || '').trim() || 'unknown-host',
    String(config.user || '').trim() || 'unknown-user',
    String(config.port || '').trim() || 'unknown-port'
  ].join(':');
}

function getProcessLockPath(key) {
  const safeKey = String(key || 'default')
    .replace(/[^a-zA-Z0-9_.-]+/g, '_')
    .slice(0, 160) || 'default';
  return path.join(MIKROTIK_PROCESS_LOCK_ROOT, `${safeKey}.lock`);
}

async function acquireMikrotikProcessLock(key) {
  fs.mkdirSync(MIKROTIK_PROCESS_LOCK_ROOT, { recursive: true });
  const lockPath = getProcessLockPath(key);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerPath = path.join(lockPath, 'owner');
  const deadline = Date.now() + MIKROTIK_QUEUE_WAIT_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      try {
        fs.writeFileSync(ownerPath, token, { encoding: 'utf8', flag: 'wx' });
      } catch (error) {
        try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
        throw error;
      }
      return () => {
        try {
          if (String(fs.readFileSync(ownerPath, 'utf8')).trim() !== token) return;
          fs.rmSync(lockPath, { recursive: true, force: true });
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            logThrottledWarn(
              `process-lock-release:${lockPath}`,
              `[MikroTik] Kunci antarproses tidak dapat dilepas: ${error.message || error}`,
              120000
            );
          }
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (ageMs > MIKROTIK_PROCESS_LOCK_STALE_MS) {
          const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}`;
          fs.renameSync(lockPath, stalePath);
          fs.rmSync(stalePath, { recursive: true, force: true });
          continue;
        }
      } catch (staleError) {
        if (!['ENOENT', 'EEXIST'].includes(String(staleError?.code || ''))) throw staleError;
      }
      await sleep(75);
    }
  }

  throw new Error(`Timeout ${MIKROTIK_QUEUE_WAIT_TIMEOUT_MS}ms: MikroTik process lock ${key}`);
}

async function acquireConnectionQueueSlot(key) {
  const queueKey = String(key || 'default');
  const previous = connectionQueueByRouter.get(queueKey) || Promise.resolve();
  let releaseNext = () => {};
  const next = new Promise((resolve) => {
    releaseNext = resolve;
  });
  const current = previous.catch(() => {}).then(() => next);
  connectionQueueByRouter.set(queueKey, current);

  let releaseProcessLock = () => {};
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseProcessLock();
    releaseNext();
    current.finally(() => {
      if (connectionQueueByRouter.get(queueKey) === current) connectionQueueByRouter.delete(queueKey);
    }).catch(() => {});
  };

  try {
    await withTimeout(previous.catch(() => {}), MIKROTIK_QUEUE_WAIT_TIMEOUT_MS, `MikroTik queue ${queueKey}`);
    releaseProcessLock = await acquireMikrotikProcessLock(queueKey);
  } catch (error) {
    release();
    throw error;
  }

  return release;
}

function logConnectionSuccess(config, driverName) {
  const key = `${buildConnectionQueueKey(config)}:${driverName}:${config.routerOsMode || 'auto'}`;
  const now = Date.now();
  const last = Number(connectionSuccessLogCache.get(key) || 0);
  if ((now - last) < MIKROTIK_SUCCESS_LOG_TTL_MS) return;
  connectionSuccessLogCache.set(key, now);
  logger.info(`[MikroTik] Connected to ${config.host}:${config.port} via ${driverName} (${config.routerOsMode})`);
}

function attachQueueRelease(connection, release) {
  if (!connection || !connection.api || typeof release !== 'function') return connection;
  const originalClose = typeof connection.api.close === 'function'
    ? connection.api.close.bind(connection.api)
    : null;
  const originalDisconnect = typeof connection.api.disconnect === 'function'
    ? connection.api.disconnect.bind(connection.api)
    : null;

  let closed = false;
  let holdTimer = null;
  connection.api.close = async () => {
    if (closed) return undefined;
    closed = true;
    if (holdTimer) clearTimeout(holdTimer);
    try {
      if (originalClose) return await originalClose();
      if (originalDisconnect) return await originalDisconnect();
      return undefined;
    } finally {
      release();
    }
  };
  connection.api.disconnect = connection.api.close;
  holdTimer = setTimeout(() => {
    logger.warn('[MikroTik] Koneksi API ditutup otomatis karena dipakai terlalu lama.');
    connection.api.close().catch((error) => {
      logThrottledWarn(
        'forced-close-timeout',
        `[MikroTik] Koneksi API yang melewati batas waktu gagal ditutup: ${error?.message || error}`,
        120000
      );
    });
  }, MIKROTIK_CONNECTION_HOLD_TIMEOUT_MS);
  if (typeof holdTimer.unref === 'function') holdTimer.unref();
  return connection;
}

async function canConnectTcp(host, port, timeoutMs = MIKROTIK_CONNECT_TIMEOUT_MS) {
  const h = String(host || '').trim();
  const p = Number(port) || 0;
  if (!h || !p) return false;
  return await new Promise((resolve) => {
    const socket = net.connect({ host: h, port: p });
    const done = (ok) => {
      try { socket.destroy(); } catch {}
      resolve(Boolean(ok));
    };
    socket.setTimeout(Math.max(200, Number(timeoutMs) || MIKROTIK_CONNECT_TIMEOUT_MS));
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function toKebabCase(key) {
  const s = String(key || '').trim();
  if (!s) return s;
  if (s.includes('-') || s.startsWith('.') || s.startsWith('=') || s.startsWith('?')) return s;
  return s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

function toCamelCaseKey(key) {
  return String(key || '').replace(/-([a-z0-9])/g, (_, c) => String(c).toUpperCase());
}

function augmentRow(row) {
  if (!row || typeof row !== 'object') return row;
  for (const [k, v] of Object.entries(row)) {
    if (!k || k.startsWith('.') || k.includes('-') === false) continue;
    const camel = toCamelCaseKey(k);
    if (camel && row[camel] === undefined) row[camel] = v;
  }
  return row;
}

function pickMonitoringCountKey(row, candidates = []) {
  for (const candidate of candidates) {
    if (typeof candidate === 'function') {
      const computed = String(candidate(row) || '').trim();
      if (computed) return computed;
      continue;
    }
    const value = String(row?.[candidate] || '').trim();
    if (value) return value;
  }
  return '';
}

function countUniqueMonitoringRows(rows = [], candidates = []) {
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = pickMonitoringCountKey(row, candidates);
    if (!key) continue;
    seen.add(key);
  }
  return seen.size;
}

function normalizeRouterOsMode(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'ros-client' || raw === 'ros_client' || raw === 'rosclient') return 'ros-client';
  if (raw === 'routeros_v6' || raw === 'v6' || raw === 'ros6') return 'routeros_v6';
  if (raw === 'routeros_v7' || raw === 'v7' || raw === 'ros7') return 'routeros_v7';
  return 'auto';
}

class MenuAdapter {
  constructor(api, basePath, filters = []) {
    this.api = api;
    this.basePath = basePath;
    this.filters = filters;
  }

  where(keyOrObj, value) {
    const next = [...this.filters];
    if (keyOrObj && typeof keyOrObj === 'object') {
      for (const [k, v] of Object.entries(keyOrObj)) next.push(this.#toQueryWord(k, v));
    } else {
      next.push(this.#toQueryWord(keyOrObj, value));
    }
    return new MenuAdapter(this.api, this.basePath, next);
  }

  async get(options = {}) {
    const proplist = Array.isArray(options?.proplist)
      ? options.proplist.map((item) => String(item || '').trim()).filter(Boolean)
      : [];
    const words = [`${this.basePath}/print`];
    if (proplist.length) {
      words.push(`=.proplist=${proplist.join(',')}`);
    }
    words.push(...this.filters);
    const res = await this.api.send(words);
    return Array.isArray(res) ? res.map(augmentRow) : [];
  }

  async getOnly() {
    const rows = await this.get();
    return rows && rows.length ? rows[0] : null;
  }

  async add(data) {
    const words = [`${this.basePath}/add`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async set(data, id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/set`, `=.id=${rid}`, ...this.#toSetWords(data)];
    const res = await this.api.send(words);
    return res;
  }

  async remove(id) {
    const rid = String(id || '').trim();
    const words = [`${this.basePath}/remove`, `=.id=${rid}`];
    const res = await this.api.send(words);
    return res;
  }

  async update(data) {
    const rows = await this.get();
    for (const r of rows) {
      const rid = String(r?.['.id'] || '').trim();
      if (!rid) continue;
      await this.set(data, rid);
    }
    return [];
  }

  async exec(command, params) {
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('Command is required');
    const path = this.basePath === '/' ? `/${cmd}` : `${this.basePath}/${cmd}`;
    const words = [path, ...this.#toSetWords(params)];
    return await this.api.send(words);
  }

  #toQueryWord(key, value) {
    const k = String(key || '').trim();
    const v = value === undefined || value === null ? '' : String(value);
    const kk = k === 'id' ? '.id' : toKebabCase(k);
    return `?${kk}=${v}`;
  }

  #toSetWords(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    for (const [kRaw, vRaw] of Object.entries(data)) {
      if (vRaw === undefined) continue;
      const k = String(kRaw || '').trim();
      if (!k) continue;
      const kk = k === 'id' ? '.id' : toKebabCase(k);
      const v = vRaw === null ? '' : String(vRaw);
      out.push(`=${kk}=${v}`);
    }
    return out;
  }
}

class ClientAdapter {
  constructor(api) {
    this.api = api;
  }

  menu(path) {
    const raw = String(path || '').trim();
    const normalized = raw
      ? ('/' + raw.replace(/^\/+/, '').replace(/\s+/g, '/').replace(/\/+$/g, ''))
      : '/';
    return new MenuAdapter(this.api, normalized);
  }
}

function resolveRouterConfig(routerId = null) {
  let host, port, user, password, routerOsMode;
  const settings = getSettingsWithCache();
  const globalRouterOsMode = normalizeRouterOsMode(settings.mikrotik_os_mode || '');
  const normalizedRouterId = normalizeRouterId(routerId);
  const preferredRouter = db.prepare(`
    SELECT *
    FROM routers
    ORDER BY
      CASE WHEN COALESCE(is_active, 0) = 1 THEN 0 ELSE 1 END,
      name ASC,
      id ASC
    LIMIT 1
  `).get();

  if (normalizedRouterId) {
    const router = db.prepare('SELECT * FROM routers WHERE id = ?').get(normalizedRouterId);
    if (!router) throw buildRouterNotFoundError(normalizedRouterId);
    host = router.host;
    port = router.port || 8728;
    user = router.user;
    password = router.password;
    routerOsMode = normalizeRouterOsMode(router.os_mode || globalRouterOsMode);
  } else {
    if (preferredRouter) {
      host = preferredRouter.host;
      port = preferredRouter.port || 8728;
      user = preferredRouter.user;
      password = preferredRouter.password;
      routerOsMode = normalizeRouterOsMode(preferredRouter.os_mode || globalRouterOsMode);
    } else {
      host = settings.mikrotik_host;
      port = settings.mikrotik_port || 8728;
      user = settings.mikrotik_user;
      password = settings.mikrotik_password;
      routerOsMode = globalRouterOsMode;
    }
  }

  if (!host || !user) {
    throw new Error('MikroTik settings not configured');
  }

  const useTls = Number(port) === 8729 || settings.mikrotik_tls === true;
  return {
    host,
    port: Number(port) || 8728,
    user,
    password,
    routerOsMode,
    useTls: Boolean(useTls)
  };
}

function protectRosClientPartialWords(api) {
  // RouterOS uses prefix lengths, not the LEB128 encoding in ros-client 1.1.2.
  // Long .proplist words otherwise produce malformed commands and timeouts.
  api._writeLength = function (length) {
    if (!Number.isInteger(length) || length < 0 || length > 0xffffffff) throw new Error('Invalid RouterOS word length');
    if (length < 0x80) return Buffer.from([length]);
    if (length < 0x4000) return Buffer.from([(length >>> 8) | 0x80, length & 0xff]);
    if (length < 0x200000) return Buffer.from([(length >>> 16) | 0xc0, (length >>> 8) & 0xff, length & 0xff]);
    if (length < 0x10000000) return Buffer.from([(length >>> 24) | 0xe0, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff]);
    const result = Buffer.alloc(5);
    result[0] = 0xf0;
    result.writeUInt32BE(length, 1);
    return result;
  };
  // ros-client consumes the length prefix before checking whether the complete
  // word has arrived. Restore it when TCP splits a word across data events.
  const readLength = api._readLength.bind(api);
  api._readLength = function () {
    const before = this.buffer;
    const rawLength = readLength();
    const length = rawLength === null ? null : rawLength >>> 0;
    if (length !== null && length > 0 && this.buffer.length < length) {
      this.buffer = before;
      return null;
    }
    return length;
  };
  return api;
}

async function getRosClientConnection(config) {
  const api = new RosClient({
    host: config.host,
    username: config.user,
    password: config.password,
    port: Number(config.port) || 8728,
    tls: Boolean(config.useTls),
    timeout: Math.max(MIKROTIK_CONNECT_TIMEOUT_MS, 5000)
  });
  protectRosClientPartialWords(api);
  if (typeof api.on === 'function') {
    api.on('error', (err) => {
      logger.error(`[MikroTik] ros-client error (${config.host}:${config.port}): ${err?.message || err}`);
    });
  }
  await withTimeout(api.connect(), Math.max(MIKROTIK_CONNECT_TIMEOUT_MS, 5000), `ros-client ${config.host}:${config.port}`);
  const originalClose = typeof api.close === 'function' ? api.close.bind(api) : null;
  const originalDisconnect = typeof api.disconnect === 'function' ? api.disconnect.bind(api) : null;
  let closed = false;
  api.close = async () => {
    if (closed) return undefined;
    closed = true;
    try {
      const gracefulClose = originalClose
        ? originalClose()
        : (originalDisconnect ? originalDisconnect() : Promise.resolve());
      await Promise.race([
        Promise.resolve(gracefulClose).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 750))
      ]);
    } finally {
      // ros-client menunggu FIN dari router saat close(). Jika router hanya
      // melakukan half-close, promise dapat menggantung dan sesi API tertinggal.
      // destroy() memastikan sesi benar-benar dilepas setelah masa graceful.
      try { api.socket?.destroy(); } catch {}
      api.socket = null;
      api.connected = false;
    }
    return undefined;
  };
  if (typeof api.disconnect !== 'function') api.disconnect = api.close;
  return { client: new ClientAdapter(api), api, driver: 'ros-client' };
}

async function getRouterOsClientConnection(config) {
  const api = new RouterOSClient({
    host: config.host,
    port: Number(config.port) || 8728,
    user: config.user,
    password: config.password
  });
  const client = await withTimeout(
    api.connect(),
    Math.max(MIKROTIK_CONNECT_TIMEOUT_MS, 5000),
    `routeros-client ${config.host}:${config.port}`
  ).catch(async (error) => {
    try { await api.close(); } catch {}
    throw error;
  });
  return {
    client,
    api: {
      close: async () => {
        try {
          await api.close();
        } catch {}
      }
    },
    driver: 'routeros-client'
  };
}

async function resolveConnectableConfig(baseConfig) {
  const configuredPort = Number(baseConfig?.port) || 8728;
  const fallbackPort = configuredPort === 8728 ? 8729 : 8728;
  const probeKey = `${String(baseConfig?.host || '').trim()}:${String(baseConfig?.user || '').trim()}:${configuredPort}`;
  const now = Date.now();
  const cached = connectionProbeCache.get(probeKey);

  if (cached && cached.failUntil && now < cached.failUntil) {
    const e = new Error(cached.failMessage || `Tidak bisa konek ke MikroTik ${baseConfig.host}:${configuredPort}.`);
    e.code = 'MIKROTIK_CIRCUIT_OPEN';
    e.retryAfterMs = Math.max(0, Number(cached.failUntil) - now);
    throw e;
  }

  let selectedPort = (cached && cached.okUntil && now < cached.okUntil && cached.port)
    ? Number(cached.port)
    : 0;

  if (!selectedPort) {
    const candidates = configuredPort === fallbackPort ? [configuredPort] : [configuredPort, fallbackPort];
    for (const port of candidates) {
      const ok = await canConnectTcp(baseConfig.host, port, MIKROTIK_CONNECT_TIMEOUT_MS);
      if (ok) {
        selectedPort = port;
        break;
      }
    }
  }

  if (!selectedPort) {
    const failMessage = `Tidak bisa konek ke MikroTik ${baseConfig.host}:${configuredPort} (juga sudah coba ${fallbackPort}). Pastikan API 8728 atau API-SSL 8729 aktif.`;
    connectionProbeCache.set(probeKey, {
      port: 0,
      okUntil: 0,
      failUntil: now + MIKROTIK_FAILURE_COOLDOWN_MS,
      failMessage
    });
    const e = new Error(failMessage);
    e.code = 'ECONNREFUSED';
    throw e;
  }

  connectionProbeCache.set(probeKey, {
    port: selectedPort,
    okUntil: now + 30000,
    failUntil: 0,
    failMessage: ''
  });

  return {
    ...baseConfig,
    port: selectedPort,
    useTls: selectedPort === 8729 || Boolean(baseConfig?.useTls)
  };
}

async function getConnection(routerId = null) {
  const config = await resolveConnectableConfig(resolveRouterConfig(routerId));
  const queueKey = buildConnectionQueueKey(config);
  const releaseQueueSlot = await acquireConnectionQueueSlot(queueKey);
  let releaseOnFailure = true;
  const attempts = [];
  if (config.routerOsMode === 'ros-client') {
    attempts.push(['ros-client', () => getRosClientConnection(config)]);
  } else if (config.routerOsMode === 'routeros_v6') {
    attempts.push(['routeros-client', () => getRouterOsClientConnection(config)]);
    attempts.push(['ros-client', () => getRosClientConnection(config)]);
  } else if (config.routerOsMode === 'routeros_v7') {
    attempts.push(['ros-client', () => getRosClientConnection(config)]);
  } else {
    // ros-client safely handles current RouterOS responses. The legacy
    // routeros-client can throw an uncaught UNKNOWNREPLY on RouterOS v7
    // (`!empty`), so only use it when the router is explicitly marked v6.
    attempts.push(['ros-client', () => getRosClientConnection(config)]);
  }

  let lastError = null;
  try {
    for (const [driverName, connectFn] of attempts) {
      try {
        const connection = await connectFn();
        logConnectionSuccess(config, driverName);
        releaseOnFailure = false;
        return attachQueueRelease(connection, releaseQueueSlot);
      } catch (err) {
        lastError = err;
        const probeKey = `${String(config.host || '').trim()}:${String(config.user || '').trim()}:${String(config.port || '').trim()}`;
        const msg = String(err?.message || err || '');
        if (msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT') || msg.includes('EHOSTUNREACH') || msg.includes('Timeout')) {
          connectionProbeCache.set(probeKey, {
            port: 0,
            okUntil: 0,
            failUntil: Date.now() + MIKROTIK_FAILURE_COOLDOWN_MS,
            failMessage: `Tidak bisa konek ke MikroTik ${config.host}:${config.port}. ${msg}`
          });
        }
        logMikrotikFailure(`koneksi ${driverName}`, routerId, err);
      }
    }

    logMikrotikFailure('semua driver koneksi', routerId, lastError);
    throw lastError || new Error('Gagal terhubung ke MikroTik');
  } finally {
    if (releaseOnFailure) releaseQueueSlot();
  }
}

async function getPppoeProfilesViaRouterOsClient(routerId = null) {
  return await getMenuRowsViaRouterOsClient(routerId, '/ppp/profile');
}

async function getForcedRouterOsConnection(routerId = null) {
  const config = await resolveConnectableConfig(resolveRouterConfig(routerId));
  return await getRouterOsClientConnection(config);
}

async function getForcedRosConnection(routerId = null) {
  const config = await resolveConnectableConfig(resolveRouterConfig(routerId));
  return await getRosClientConnection(config);
}

async function getWriteConnection(routerId = null) {
  const config = await resolveConnectableConfig(resolveRouterConfig(routerId));
  const queueKey = buildConnectionQueueKey(config);
  const releaseQueueSlot = await acquireConnectionQueueSlot(queueKey);
  try {
    const connection = await getRosClientConnection(config);
    logConnectionSuccess(config, 'ros-client-write');
    return attachQueueRelease(connection, releaseQueueSlot);
  } catch (error) {
    releaseQueueSlot();
    throw error;
  }
}

async function getMenuRowsViaRouterOsClient(routerId = null, menuPath, proplist = []) {
  const options = Array.isArray(proplist) && proplist.length
    ? { proplist: proplist.map((item) => String(item || '').trim()).filter(Boolean) }
    : {};

  let routerOsError = null;
  let conn = null;
  try {
    conn = await getForcedRouterOsConnection(routerId);
    const results = await conn.client.menu(menuPath).get(options);
    return Array.isArray(results) ? results.map(augmentRow) : [];
  } catch (error) {
    routerOsError = error;
    logger.warn(`[MikroTik] RouterOS client read failed for ${menuPath}, fallback to ros-client: ${error.message}`);
  } finally {
    try {
      if (conn && conn.api) await conn.api.close();
    } catch {}
  }

  let fallbackConn = null;
  try {
    fallbackConn = await getForcedRosConnection(routerId);
    const results = await fallbackConn.client.menu(menuPath).get(options);
    return Array.isArray(results) ? results.map(augmentRow) : [];
  } catch (fallbackError) {
    if (routerOsError) fallbackError.cause = routerOsError;
    throw fallbackError;
  } finally {
    try {
      if (fallbackConn && fallbackConn.api) await fallbackConn.api.close();
    } catch {}
  }
}

async function getMenuRowsViaStableConnection(routerId = null, menuPath, proplist = [], optionsOverride = {}) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    return await getMenuRowsFromOpenConnection(conn, menuPath, proplist, optionsOverride);
  } finally {
    try {
      if (conn && conn.api) await conn.api.close();
    } catch {}
  }
}

async function getMenuRowsFromOpenConnection(conn, menuPath, proplist = [], optionsOverride = {}) {
  const options = Array.isArray(proplist) && proplist.length
    ? { proplist: proplist.map((item) => String(item || '').trim()).filter(Boolean) }
    : {};
  if (optionsOverride?.printParams && typeof optionsOverride.printParams === 'object') {
    const params = { ...optionsOverride.printParams };
    if (options.proplist?.length) params['.proplist'] = options.proplist.join(',');
    const request = conn.client.menu(menuPath).exec('print', params);
    const timeoutMs = Number(optionsOverride?.timeoutMs || 0) || 0;
    const results = timeoutMs > 0
      ? await withTimeout(request, timeoutMs, optionsOverride?.label || menuPath)
      : await request;
    return Array.isArray(results) ? results.map(augmentRow) : [];
  }
  let menu = conn.client.menu(menuPath);
  for (const filter of Array.isArray(optionsOverride?.where) ? optionsOverride.where : []) {
    if (!Array.isArray(filter) || filter.length < 2) continue;
    const field = String(filter[0] || '').trim();
    if (!field) continue;
    menu = menu.where(field, String(filter[1] ?? ''));
  }
  const request = menu.get(options);
  const timeoutMs = Number(optionsOverride?.timeoutMs || 0) || 0;
  const results = timeoutMs > 0
    ? await withTimeout(request, timeoutMs, optionsOverride?.label || menuPath)
    : await request;
  return Array.isArray(results) ? results.map(augmentRow) : [];
}

async function checkConnection(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const identity = await conn.client.menu('/system/identity').getOnly();
    return Boolean(identity && (identity.name || identity['name']));
  } catch (e) {
    const msg = String(e?.message || '');
    if (msg.includes('not found')) throw e;
    return false;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getPppoeProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'pppoeProfiles');
  const cached = getCachedList(ck, 15000);
  if (cached) return cached;
  try {
    const results = await getMenuRowsViaStableConnection(
      routerId,
      '/ppp/profile',
      ['.id', 'name', 'local-address', 'remote-address', 'rate-limit', 'only-one']
    );
    const mapped = results.map(r => ({
      id: r['.id'],
      name: r.name,
      localAddress: r.localAddress || r['local-address'] || '-',
      remoteAddress: r.remoteAddress || r['remote-address'] || '-',
      rateLimit: r.rateLimit || r['rate-limit'] || '-',
      onlyOne: r.onlyOne || r['only-one'] || '-'
    }));
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getPppoeProfiles', routerId);
      return [];
    }
    logMikrotikFailure('membaca profil PPPoE', routerId, e);
    return [];
  }
}

async function getPppoeUsers(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    // Only get secrets for pppoe service
    const results = await conn.client.menu('/ppp/secret').where('service', 'pppoe').get();
    return results.map(r => ({
      id: r['.id'],
      name: r.name,
      profile: r.profile,
      service: r.service || 'pppoe',
      callerId: r.callerId || r['caller-id'] || '',
      remoteAddress: r.remoteAddress || r['remote-address'] || '',
      localAddress: r.localAddress || r['local-address'] || '',
      comment: r.comment || '',
      disabled: r.disabled === 'true'
    }));
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getPppoeUsers', routerId);
      return [];
    }
    logMikrotikFailure('membaca pengguna PPPoE', routerId, e);
    return [];
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

// Function to isolate a user
async function setPppoeProfile(username, profileName, routerId = null, options = {}) {
  let conn = null;
  let shouldKick = false;
  try {
    conn = await getWriteConnection(routerId);
    const secretMenu = conn.client.menu('/ppp/secret');
    const secrets = await withTimeout(
      secretMenu.where('name', username).get(),
      MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
      `find PPPoE secret ${username}`
    );
    
    if (!secrets || secrets.length === 0) {
      throw new Error(`PPPoE User ${username} not found in MikroTik`);
    }

    const secret = secrets[0];
    const secretId = secret['.id'] || secret.id;
    if (!secretId) {
      throw new Error(`PPPoE secret ID not found for user ${username}`);
    }
    const currentProfile = secret.profile;
      const comment = typeof options.comment === 'string' ? require('./customerService').preservePppoeCommentNotes(options.comment, secret.comment) : secret.comment;
      const changes = comment !== secret.comment ? { comment } : {};
    let normalProfileExists = false;
    if (options.capturePreviousProfile && options.normalProfile) {
      const profiles = await withTimeout(
        conn.client.menu('/ppp/profile').where('name', options.normalProfile).get(),
        MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
        `validate normal PPPoE profile ${options.normalProfile}`
      );
      normalProfileExists = Boolean(profiles?.length);
    }

    // Hanya update dan kick jika profil berubah
    if (currentProfile !== profileName) {
      logger.info(`[MikroTik] Changing profile for ${username}: ${currentProfile} -> ${profileName}`);
        changes.profile = profileName;
      shouldKick = true;
    } else {
      shouldKick = Boolean(options && options.forceKick);
      logger.info(`[MikroTik] Profile for ${username} is already ${profileName}.${shouldKick ? ' Reconnect tetap dijalankan.' : ' Skipping update and kick.'}`);
    }

      if (Object.keys(changes).length) {
        await withTimeout(secretMenu.set(changes, secretId), MIKROTIK_WRITE_COMMAND_TIMEOUT_MS, `set PPPoE profile/comment ${username}`);
      }

    if (conn && conn.api) {
      await conn.api.close();
      conn = null;
    }

    // Buka koneksi baru untuk kick supaya tidak menunggu queue koneksi yang sedang dipakai.
    if (shouldKick) {
      try {
        await withTimeout(
          kickPppoeUser(username, routerId, { throwOnError: true }),
          MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
          `kick PPPoE ${username}`
        );
      } catch (kickError) {
        logger.warn(`[MikroTik] Profile ${username} sudah diset ke ${profileName}, tetapi gagal kick sesi aktif: ${kickError.message || String(kickError)}`);
        if (options.forceKick) throw kickError;
      }
    }

    return options.capturePreviousProfile
      ? { previousProfile: currentProfile, profile: profileName, normalProfileExists }
      : true;
  } catch (e) {
    logger.error(`Error setting PPPoE profile for ${username}:`, e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function kickPppoeUser(username, routerId = null, options = {}) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) {
    logger.warn('[MikroTik] kickPppoeUser called without username. Skipping.');
    return false;
  }
  let conn = null;
  try {
    conn = await getWriteConnection(routerId);
    const sessions = await withTimeout(
      conn.client.menu('/ppp/active').where('name', normalizedUsername).get(),
      MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
      `find active PPPoE ${normalizedUsername}`
    );
    
    if (sessions.length > 0) {
      logger.info(`[MikroTik] Kicking ${sessions.length} active session(s) for user: ${normalizedUsername}`);
      for (const s of sessions) {
        const sessionId = s['.id'] || s.id;
        if (!sessionId) {
          if (options.throwOnError) throw new Error(`PPPoE active ID missing: ${normalizedUsername}`);
          logger.warn(`[MikroTik] Skipping PPPoE active remove because session id missing for user: ${normalizedUsername}`);
          continue;
        }
        await withTimeout(
          conn.client.menu('/ppp/active').remove(sessionId),
          MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
          `remove active PPPoE ${normalizedUsername}`
        );
      }
      return true;
    }
    
    logger.info(`[MikroTik] No active PPPoE session found for user: ${normalizedUsername}`);
    return false;
  } catch (e) {
    logger.error(`Error kicking PPPoE user ${normalizedUsername}:`, e);
    if (options.throwOnError) throw e;
    return false;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function kickHotspotUser(username, routerId = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return false;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const sessions = await conn.client.menu('/ip/hotspot/active').where('user', normalizedUsername).get();
    
    if (sessions.length > 0) {
      logger.info(`[MikroTik] Kicking ${sessions.length} active hotspot session(s) for user: ${normalizedUsername}`);
      for (const s of sessions) {
        const sessionId = s['.id'] || s.id;
        if (!sessionId) {
          logger.warn(`[MikroTik] Skipping Hotspot active remove because session id missing for user: ${normalizedUsername}`);
          continue;
        }
        await conn.client.menu('/ip/hotspot/active').remove(sessionId);
      }
      return true;
    }
    return false;
  } catch (e) {
    logger.warn(`Could not kick active hotspot connection for ${normalizedUsername}: ${e.message}`);
    return false;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getPppoeSecrets(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const strict = Boolean(options && options.strict);
  const ck = cacheKey(routerId, 'pppoeSecrets');
  const cached = bypassCache ? null : getCachedList(ck, 8000);
  if (cached) return cached;
  try {
    return await runListReadSingleFlight(ck, async () => {
      const refreshed = bypassCache ? null : getCachedList(ck, 8000);
      if (refreshed) return refreshed;
      const rows = await getMenuRowsViaStableConnection(routerId, '/ppp/secret');
      setCachedList(ck, rows);
      return rows;
    });
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getPppoeSecrets', routerId);
      return [];
    }
    logMikrotikFailure('membaca secret PPPoE', routerId, e);
    if (strict) throw e;
    return [];
  }
}

async function addPppoeSecret(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').add(data);
    invalidateListCaches(routerId, ['pppoeSecrets', 'pppoeActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function updatePppoeSecret(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').set(data, id);
    invalidateListCaches(routerId, ['pppoeSecrets', 'pppoeActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function deletePppoeSecret(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/secret').remove(id);
    invalidateListCaches(routerId, ['pppoeSecrets', 'pppoeActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getPppoeActive(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const strict = Boolean(options && options.strict);
  const requireCounters = Boolean(options && options.requireCounters);
  const validCounter = value => value !== undefined && value !== null && String(value).trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
  const missingCounters = row => ![row?.['bytes-in'], row?.bytesIn, row?.bytes_in].some(validCounter)
    || ![row?.['bytes-out'], row?.bytesOut, row?.bytes_out].some(validCounter);
  const ck = cacheKey(routerId, 'pppoeActive');
  const cached = bypassCache ? null : getCachedList(ck, MIKROTIK_PPPOE_ACTIVE_CACHE_TTL_MS);
  if (cached && (!requireCounters || !cached.some(missingCounters))) return cached;
  try {
    return await runListReadSingleFlight(ck, async () => {
      const refreshed = bypassCache ? null : getCachedList(ck, MIKROTIK_PPPOE_ACTIVE_CACHE_TTL_MS);
      if (refreshed && (!requireCounters || !refreshed.some(missingCounters))) return refreshed;
    const readActiveRows = () => getMenuRowsViaStableConnection(
      routerId,
      '/ppp/active',
      ['.id', 'session-id', 'name', 'service', 'address', 'uptime', 'caller-id', 'interface', 'bytes-in', 'bytes-out'],
      { timeoutMs: 15000, label: 'getPppoeActive' }
    );
    let activeRows;
    try {
      activeRows = refreshed || cached || await readActiveRows();
    } catch (error) {
      if (!isTransientMikrotikReadError(error)) throw error;
      logThrottledWarn(
        `pppoe-active-retry:${cacheKey(routerId, 'pppoeActive')}`,
        `[MikroTik] Pembacaan sesi PPPoE router ${normalizeRouterId(routerId) || 'default'} timeout sesaat; mencoba sekali lagi.`,
        120000
      );
      await sleep(250);
      activeRows = await readActiveRows();
    }
    const sessions = Array.isArray(activeRows) ? activeRows.map(augmentRow) : [];
    const needsInterfaceStats = sessions.some(missingCounters);

    if (sessions.length) {
      if (needsInterfaceStats) {
        try {
          const interfaceRows = await getMenuRowsViaStableConnection(
            routerId,
            '/interface',
            ['.id', 'name', 'type', 'rx-byte', 'tx-byte', 'running', 'dynamic'],
            {
              timeoutMs: 12000,
              label: 'getPppoeInterfaceStats',
              // Counter interface RouterOS hanya aman/cepat dibaca melalui
              // `print stats`. Meminta rx-byte lewat print biasa dapat menunggu
              // sampai timeout dan meninggalkan sesi API lama.
              printParams: { stats: '' }
            }
          );
          const interfaceMap = new Map();
          for (const rawRow of Array.isArray(interfaceRows) ? interfaceRows : []) {
            const row = augmentRow(rawRow);
            if (String(row?.type || '').trim() !== 'pppoe-in') continue;
            const interfaceName = String(row?.name || '').trim();
            const match = interfaceName.match(/^<pppoe-(.+)>$/i);
            const username = String(match?.[1] || '').trim();
            if (!username) continue;
            interfaceMap.set(username, row);
          }

          for (const row of sessions) {
            const iface = interfaceMap.get(String(row?.name || '').trim());
            if (!iface) continue;
            const bytesIn = iface['rx-byte'] ?? iface.rxByte;
            const bytesOut = iface['tx-byte'] ?? iface.txByte;
            if (![row['bytes-in'], row.bytesIn, row.bytes_in].some(validCounter) && validCounter(bytesIn)) row['bytes-in'] = row.bytesIn = bytesIn;
            if (![row['bytes-out'], row.bytesOut, row.bytes_out].some(validCounter) && validCounter(bytesOut)) row['bytes-out'] = row.bytesOut = bytesOut;
            if (row.interface === undefined || row.interface === null || row.interface === '') row.interface = iface.name;
          }
        } catch (ifaceErr) {
          logThrottledWarn(
            `pppoe-interface-stats:${cacheKey(routerId, 'pppoeActive')}`,
            `[MikroTik] Failed to enrich PPPoE interface byte counters: ${ifaceErr.message}`,
            120000
          );
        }
      }
      setCachedList(ck, sessions);
      return sessions;
    }

    let interfaceRows = [];
    try {
      interfaceRows = await getMenuRowsViaStableConnection(
        routerId,
        '/interface',
        ['.id', 'name', 'type', 'running', 'dynamic', 'rx-byte', 'tx-byte', 'uptime', 'last-link-up-time', 'last-link-down-time'],
        { timeoutMs: 12000, label: 'getPppoeInterfaceFallback', printParams: { stats: '' } }
      );
    } catch (ifaceErr) {
      logThrottledWarn(
        `pppoe-interface-fallback:${cacheKey(routerId, 'pppoeActive')}`,
        `[MikroTik] Fallback interface PPPoE tidak terbaca setelah /ppp/active kosong: ${ifaceErr.message || String(ifaceErr)}`,
        120000
      );
    }
    const fallbackSessions = [];
    for (const rawRow of Array.isArray(interfaceRows) ? interfaceRows : []) {
      const row = augmentRow(rawRow);
      if (String(row?.type || '').trim() !== 'pppoe-in') continue;
      if (String(row?.running || '').trim() !== 'true' && row?.running !== true) continue;
      const interfaceName = String(row?.name || '').trim();
      const match = interfaceName.match(/^<pppoe-(.+)>$/i);
      const username = String(match?.[1] || '').trim();
      if (!username) continue;
      const bytesIn = row['rx-byte'] ?? row.rxByte;
      const bytesOut = row['tx-byte'] ?? row.txByte;
      fallbackSessions.push(augmentRow({
        '.id': row['.id'] || row.id || interfaceName,
        name: username,
        service: 'pppoe',
        interface: interfaceName,
        uptime: row.uptime || row['uptime'] || row['last-link-up-time'] || '',
        'bytes-in': bytesIn,
        bytesIn,
        'bytes-out': bytesOut,
        bytesOut,
        address: row.address || row['address'] || '',
        callerId: row.callerId || row['caller-id'] || ''
      }));
    }

    setCachedList(ck, fallbackSessions);
    return fallbackSessions;
    });
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getPppoeActive', routerId);
      return [];
    }
    logMikrotikFailure('membaca sesi PPPoE aktif', routerId, e);
    if (strict) throw e;
    return [];
  }
}

function getPppoeMonitoringRouterKey(routerId = null) {
  const normalizedRouterId = Number(routerId);
  return Number.isFinite(normalizedRouterId) && normalizedRouterId > 0
    ? `router:${normalizedRouterId}`
    : 'default';
}

function normalizePppoeTrackingName(value) {
  return String(value || '').trim();
}

function syncPppoeMonitoringState(routerId = null, secrets = [], activeSessions = []) {
  const routerKey = getPppoeMonitoringRouterKey(routerId);
  const normalizedRouterId = Number(routerId);
  const routerIdValue = Number.isFinite(normalizedRouterId) && normalizedRouterId > 0 ? normalizedRouterId : null;
  const nowIso = new Date().toISOString();
  const trackedNames = new Set();
  const activeNames = new Set();
  const activeByName = new Map();

  for (const secret of Array.isArray(secrets) ? secrets : []) {
    const username = normalizePppoeTrackingName(secret?.name);
    if (username) trackedNames.add(username);
  }
  for (const session of Array.isArray(activeSessions) ? activeSessions : []) {
    const username = normalizePppoeTrackingName(session?.name);
    if (!username) continue;
    trackedNames.add(username);
    activeNames.add(username);
    activeByName.set(username, augmentRow(session));
  }

  if (!trackedNames.size) return new Map();

  const usernames = Array.from(trackedNames);
  const placeholders = usernames.map(() => '?').join(', ');
  const existingRows = db.prepare(
    `SELECT router_key, router_id, username, is_online, profile_name, remote_address, session_uptime, last_online_at, offline_since, last_logout_at, updated_at
     FROM pppoe_monitoring_state
     WHERE router_key = ? AND username IN (${placeholders})`
  ).all(routerKey, ...usernames);
  const existingMap = new Map(existingRows.map((row) => [String(row.username || '').trim(), row]));

  const upsert = db.prepare(`
    INSERT INTO pppoe_monitoring_state (
      router_key, router_id, username, is_online, profile_name, remote_address, session_uptime, last_online_at, offline_since, last_logout_at, updated_at
    ) VALUES (
      @router_key, @router_id, @username, @is_online, @profile_name, @remote_address, @session_uptime, @last_online_at, @offline_since, @last_logout_at, @updated_at
    )
    ON CONFLICT(router_key, username) DO UPDATE SET
      router_id = excluded.router_id,
      is_online = excluded.is_online,
      profile_name = excluded.profile_name,
      remote_address = excluded.remote_address,
      session_uptime = excluded.session_uptime,
      last_online_at = excluded.last_online_at,
      offline_since = excluded.offline_since,
      last_logout_at = excluded.last_logout_at,
      updated_at = excluded.updated_at
  `);

  const transaction = db.transaction((rows) => {
    for (const username of rows) {
      const existing = existingMap.get(username) || null;
      const active = activeByName.get(username) || null;
      const isOnline = activeNames.has(username);
      const wasOnline = Number(existing?.is_online || 0) === 1;
      const profileName = pickPppoeSnapshotText(active?.profile, existing?.profile_name) || null;
      const remoteAddress = pickPppoeSnapshotText(active?.address, existing?.remote_address) || null;
      const sessionUptime = pickPppoeSnapshotText(active?.uptime, existing?.session_uptime) || null;
      let lastOnlineAt = existing?.last_online_at || null;
      let offlineSince = existing?.offline_since || null;
      let lastLogoutAt = existing?.last_logout_at || null;

      if (isOnline) {
        lastOnlineAt = nowIso;
        offlineSince = null;
      } else {
        if (wasOnline) {
          offlineSince = nowIso;
          lastLogoutAt = nowIso;
        } else if (!offlineSince) {
          offlineSince = nowIso;
        }
      }

      upsert.run({
        router_key: routerKey,
        router_id: routerIdValue,
        username,
        is_online: isOnline ? 1 : 0,
        profile_name: profileName,
        remote_address: remoteAddress,
        session_uptime: sessionUptime,
        last_online_at: lastOnlineAt,
        offline_since: offlineSince,
        last_logout_at: lastLogoutAt,
        updated_at: nowIso
      });
    }
  });

  transaction(usernames);

  const stateRows = db.prepare(
    `SELECT router_key, router_id, username, is_online, profile_name, remote_address, session_uptime, last_online_at, offline_since, last_logout_at, updated_at
     FROM pppoe_monitoring_state
     WHERE router_key = ? AND username IN (${placeholders})`
  ).all(routerKey, ...usernames);

  return new Map(stateRows.map((row) => [String(row.username || '').trim(), row]));
}

function normalizePppoeSnapshotValue(value, fallback = '-') {
  const raw = String(value ?? '').trim();
  return raw ? raw : fallback;
}

function pickPppoeSnapshotText(...values) {
  for (const value of values) {
    const raw = String(value ?? '').trim();
    if (raw && raw !== '-') return raw;
  }
  return '';
}

function pickPppoeSnapshotNumber(...values) {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function toBooleanLike(value) {
  if (value === true || value === 1) return true;
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'true' || raw === 'yes' || raw === '1';
}

function withMikrotikTimeout(promise, timeoutMs, fallbackValue = null) {
  const waitMs = Math.max(250, Number(timeoutMs) || 0);
  if (!waitMs) return Promise.resolve(promise).catch(() => fallbackValue);
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), waitMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function readNumberValue(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const normalized = String(value).replace(/[^\d.-]/g, '');
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function normalizeInterfaceRow(row = {}) {
  const r = augmentRow(row && typeof row === 'object' ? row : {});
  return {
    id: String(r['.id'] || r.id || '').trim(),
    name: String(r.name || '').trim(),
    type: String(r.type || '').trim(),
    running: toBooleanLike(r.running),
    disabled: toBooleanLike(r.disabled),
    dynamic: toBooleanLike(r.dynamic),
    comment: String(r.comment || '').trim(),
    macAddress: String(r.macAddress || r['mac-address'] || '').trim(),
    mtu: String(r.mtu || '').trim(),
    rxByte: readNumberValue(r.rxByte, r['rx-byte']),
    txByte: readNumberValue(r.txByte, r['tx-byte']),
    rxPacket: readNumberValue(r.rxPacket, r['rx-packet']),
    txPacket: readNumberValue(r.txPacket, r['tx-packet'])
  };
}

async function getInterfaces(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const ck = cacheKey(routerId, 'interfaces');
  const cached = bypassCache ? null : getCachedList(ck, 5000);
  if (cached) return cached;
  try {
    const rows = await getMenuRowsViaStableConnection(
      routerId,
      '/interface',
      ['.id', 'name', 'type', 'running', 'disabled', 'dynamic', 'comment', 'mac-address', 'mtu', 'rx-byte', 'tx-byte', 'rx-packet', 'tx-packet'],
      { timeoutMs: 12000, label: 'getInterfaces', printParams: { stats: '' } }
    );
    const mapped = (Array.isArray(rows) ? rows : [])
      .map(normalizeInterfaceRow)
      .filter((row) => row.name && !String(row.name).startsWith('<pppoe-'));
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getInterfaces', routerId);
      return [];
    }
    logger.error('Error getting MikroTik interfaces:', e);
    return [];
  }
}

async function readInterfaceCounter(routerId = null, interfaceName = '') {
  const target = String(interfaceName || '').trim();
  if (!target) return null;
  const rows = await getMenuRowsViaStableConnection(
    routerId,
    '/interface',
    ['.id', 'name', 'type', 'running', 'disabled', 'rx-byte', 'tx-byte', 'rx-packet', 'tx-packet'],
    { timeoutMs: 12000, label: `readInterfaceCounter ${target}`, printParams: { stats: '' } }
  );
  const match = (Array.isArray(rows) ? rows : []).find((row) => String(row?.name || '').trim() === target);
  return match ? normalizeInterfaceRow(match) : null;
}

function normalizeTrafficMonitorRow(row = {}, iface = {}) {
  const r = augmentRow(row && typeof row === 'object' ? row : {});
  const rxBps = readNumberValue(
    r.rxBitsPerSecond,
    r['rx-bits-per-second'],
    r.rxBps,
    r['rx-bps']
  );
  const txBps = readNumberValue(
    r.txBitsPerSecond,
    r['tx-bits-per-second'],
    r.txBps,
    r['tx-bps']
  );
  return {
    interface: String(r.name || r.interface || iface.name || '').trim(),
    type: String(iface.type || r.type || '').trim(),
    running: iface.running === true || toBooleanLike(r.running),
    disabled: iface.disabled === true || toBooleanLike(r.disabled),
    rxBps,
    txBps,
    rxMbps: rxBps / 1000000,
    txMbps: txBps / 1000000,
    rxByte: readNumberValue(iface.rxByte, r.rxByte, r['rx-byte']),
    txByte: readNumberValue(iface.txByte, r.txByte, r['tx-byte']),
    sampledAt: new Date().toISOString(),
    source: 'monitor-traffic',
    raw: r
  };
}

async function getInterfaceTraffic(routerId = null, interfaceName = '') {
  const target = String(interfaceName || '').trim();
  if (!target) throw new Error('Interface wajib dipilih');
  const ck = cacheKey(routerId, `interfaceTraffic:${target}`);
  const cached = getCachedList(ck, 5000);
  if (cached) return cached[0];
  return runListReadSingleFlight(ck, async () => {
    const recent = getCachedList(ck, 5000);
    if (recent) return recent[0];
    const sample = await readInterfaceTrafficSample(routerId, target);
    setCachedList(ck, [sample]);
    return sample;
  });
}

async function readInterfaceTrafficSample(routerId, target) {
  let conn = null;
  try {
    const iface = (getCachedList(cacheKey(routerId, 'interfaces'), 300000) || [])
      .find((row) => row.name === target) || { name: target };

    try {
      conn = await getConnection(routerId);
      const rows = await withTimeout(
        conn.client.menu('/interface').exec('monitor-traffic', { interface: target, once: '' }),
        6500,
        `monitor traffic ${target}`
      );
      const row = Array.isArray(rows) && rows.length ? rows[0] : rows;
      const normalized = normalizeTrafficMonitorRow(row, iface);
      if (row && ['rx-bits-per-second', 'rxBitsPerSecond', 'rx-bps', 'rxBps']
          .some((key) => row[key] !== undefined)) return normalized;
    } catch (monitorErr) {
      logger.warn(`[MikroTik] monitor-traffic ${target} gagal, fallback counter delta: ${monitorErr.message}`);
    } finally {
      try {
        if (conn && conn.api) await conn.api.close();
      } catch {}
      conn = null;
    }

    const before = await readInterfaceCounter(routerId, target);
    if (!before) throw new Error(`Interface ${target} tidak ditemukan`);
    const beforeAt = Date.now();
    await sleep(1200);
    const after = await readInterfaceCounter(routerId, target);
    if (!after) throw new Error(`Interface ${target} tidak ditemukan`);
    const elapsed = Math.max(0.001, (Date.now() - beforeAt) / 1000);
    const rxBps = Math.max(0, ((Number(after.rxByte || 0) - Number(before.rxByte || 0)) * 8) / elapsed);
    const txBps = Math.max(0, ((Number(after.txByte || 0) - Number(before.txByte || 0)) * 8) / elapsed);
    return {
      interface: target,
      type: after.type || before.type || '',
      running: after.running,
      disabled: after.disabled,
      rxBps,
      txBps,
      rxMbps: rxBps / 1000000,
      txMbps: txBps / 1000000,
      rxByte: after.rxByte,
      txByte: after.txByte,
      sampledAt: new Date().toISOString(),
      source: 'counter-delta'
    };
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getInterfaceTraffic', routerId);
    }
    throw e;
  } finally {
    try {
      if (conn && conn.api) await conn.api.close();
    } catch {}
  }
}

async function getPppoeCustomerSync(routerId = null, options = {}) {
  const secrets = await getPppoeUsers(routerId, { bypassCache: Boolean(options?.bypassCache) });
  const rows = db.prepare(`
    SELECT id, name, phone, status, router_id, pppoe_username, genieacs_tag
    FROM customers
    WHERE pppoe_username IS NOT NULL
      AND TRIM(pppoe_username) != ''
      AND (? IS NULL OR router_id IS ?)
    ORDER BY name ASC
  `).all(routerId, routerId);

  const normalizeKey = (value) => String(value || '').trim().toLowerCase();
  const customersByPppoe = new Map();
  for (const customer of rows) {
    const key = normalizeKey(customer.pppoe_username);
    if (!key || customersByPppoe.has(key)) continue;
    customersByPppoe.set(key, customer);
  }

  const secretsByName = new Map();
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    const key = normalizeKey(secret?.name);
    if (!key || secretsByName.has(key)) continue;
    secretsByName.set(key, secret);
  }

  const matched = [];
  const routerOnly = [];
  const customerOnly = [];

  for (const [key, secret] of secretsByName.entries()) {
    const customer = customersByPppoe.get(key);
    if (customer) {
      matched.push({
        username: secret.name,
        profile: secret.profile || '',
        disabled: Boolean(secret.disabled),
        customer
      });
    } else {
      routerOnly.push({
        username: secret.name,
        profile: secret.profile || '',
        disabled: Boolean(secret.disabled),
        remoteAddress: secret.remoteAddress || ''
      });
    }
  }

  for (const [key, customer] of customersByPppoe.entries()) {
    if (secretsByName.has(key)) continue;
    customerOnly.push({
      username: customer.pppoe_username,
      customer
    });
  }

  return {
    summary: {
      matched: matched.length,
      routerOnly: routerOnly.length,
      customerOnly: customerOnly.length,
      totalSecrets: secretsByName.size,
      totalCustomersWithPppoe: customersByPppoe.size
    },
    matched,
    routerOnly,
    customerOnly,
    checkedAt: new Date().toISOString()
  };
}

function buildPppoeCustomerSnapshot({ username, secret, active, profile } = {}) {
  const secretProfile = pickPppoeSnapshotText(secret?.profile);
  const activeAddress = pickPppoeSnapshotText(active?.address, active?.['address']);
  const remoteAddress = pickPppoeSnapshotText(
    secret?.remoteAddress,
    secret?.['remote-address'],
    profile?.remoteAddress,
    profile?.['remote-address'],
    activeAddress
  );
  const localAddress = pickPppoeSnapshotText(
    secret?.localAddress,
    secret?.['local-address'],
    profile?.localAddress,
    profile?.['local-address']
  );
  const profileName = pickPppoeSnapshotText(profile?.name, secretProfile, active?.profile);
  const callerId = pickPppoeSnapshotText(active?.callerId, active?.['caller-id'], secret?.callerId, secret?.['caller-id']);
  const service = pickPppoeSnapshotText(secret?.service, active?.service, 'pppoe');
  const comment = pickPppoeSnapshotText(secret?.comment);
  const rateLimit = pickPppoeSnapshotText(profile?.rateLimit, profile?.['rate-limit']);
  const iface = pickPppoeSnapshotText(active?.interface, active?.['interface-name'], active?.name);
  const uptime = pickPppoeSnapshotText(active?.uptime);
  const sessionId = pickPppoeSnapshotText(active?.['session-id'], active?.sessionId, active?.['.id'], active?.id);
  const bytesIn = pickPppoeSnapshotNumber(active?.bytesIn, active?.['bytes-in'], active?.bytes_in);
  const bytesOut = pickPppoeSnapshotNumber(active?.bytesOut, active?.['bytes-out'], active?.bytes_out);
  const online = Boolean(active);
  const disabled = toBooleanLike(secret?.disabled);
  const resolvedUsername = pickPppoeSnapshotText(
    username ||
    secret?.name ||
    active?.name ||
    ''
  );

  return {
    username: resolvedUsername,
    secretId: String(secret?.['.id'] || secret?.id || '').trim(),
    profile: profileName,
    service,
    comment: comment || '-',
    disabled,
    online,
    callerId: callerId || '-',
    uptime: uptime || '-',
    interface: iface || '-',
    sessionId: sessionId || '-',
    activeAddress: activeAddress || '-',
    localAddress: localAddress || '-',
    remoteAddress: remoteAddress || '-',
    rateLimit: rateLimit || '-',
    bytesIn,
    bytesOut,
    pppoeIp: activeAddress || remoteAddress || '-',
    statusText: online ? 'Online' : (disabled ? 'Disabled' : 'Offline')
  };
}

async function getPppoeCustomerSnapshot(username, routerId = null, reuseConn = null) {
  const normalizedUsername = String(username || '').trim();
  if (!normalizedUsername) return null;

  if (reuseConn) {
    try {
      const [secretRows, activeRows] = await Promise.all([
        reuseConn.client.menu('/ppp/secret').where('name', normalizedUsername).get().catch(() => []),
        reuseConn.client.menu('/ppp/active').where('name', normalizedUsername).get().catch(() => [])
      ]);
      const secret = Array.isArray(secretRows) && secretRows.length > 0 ? augmentRow(secretRows[0]) : null;
      const activeBase = Array.isArray(activeRows) && activeRows.length > 0 ? augmentRow(activeRows[0]) : null;
      const active = activeBase ? {
        ...activeBase,
        address: pickPppoeSnapshotText(activeBase?.address, activeBase?.['address']),
        uptime: pickPppoeSnapshotText(activeBase?.uptime, activeBase?.['uptime']),
        interface: pickPppoeSnapshotText(activeBase?.interface, activeBase?.['interface-name']),
        callerId: pickPppoeSnapshotText(activeBase?.callerId, activeBase?.['caller-id']),
        bytesIn: pickPppoeSnapshotNumber(activeBase?.bytesIn, activeBase?.['bytes-in'], activeBase?.bytes_in),
        bytesOut: pickPppoeSnapshotNumber(activeBase?.bytesOut, activeBase?.['bytes-out'], activeBase?.bytes_out)
      } : null;
      if (!secret && !active) return null;
      return buildPppoeCustomerSnapshot({ username: normalizedUsername, secret, active, profile: null });
    } catch (e) {
      logger.warn(`[MikroTik] getPppoeCustomerSnapshot(reuse:${normalizedUsername}) gagal: ${e.message}`);
    }
  }

  const config = resolveRouterConfig(routerId);
  const attempts = [];
  if (config.routerOsMode === 'ros-client') {
    attempts.push('ros-client');
  } else if (config.routerOsMode === 'routeros_v6') {
    attempts.push('routeros-client', 'ros-client');
  } else if (config.routerOsMode === 'routeros_v7') {
    attempts.push('ros-client');
  } else {
    attempts.push('ros-client');
  }

  for (const driverName of attempts) {
    if (driverName === 'ros-client') {
      const api = new RosClient({
        host: config.host,
        username: config.user,
        password: config.password,
        port: Number(config.port) || 8728,
        tls: Boolean(config.useTls),
        timeout: MIKROTIK_CONNECT_TIMEOUT_MS
      });
      try {
        await api.connect();
        const [secretRows, activeRows] = await Promise.all([
          api.send(['/ppp/secret/print', `?name=${normalizedUsername}`]).catch(() => []),
          api.send(['/ppp/active/print', `?name=${normalizedUsername}`]).catch(() => [])
        ]);
        const secret = Array.isArray(secretRows) && secretRows.length > 0 ? augmentRow(secretRows[0]) : null;
        const activeBase = Array.isArray(activeRows) && activeRows.length > 0 ? augmentRow(activeRows[0]) : null;
        const active = activeBase ? {
          ...activeBase,
          address: pickPppoeSnapshotText(activeBase?.address, activeBase?.['address']),
          uptime: pickPppoeSnapshotText(activeBase?.uptime, activeBase?.['uptime']),
          interface: pickPppoeSnapshotText(activeBase?.interface, activeBase?.['interface-name']),
          callerId: pickPppoeSnapshotText(activeBase?.callerId, activeBase?.['caller-id']),
          bytesIn: pickPppoeSnapshotNumber(activeBase?.bytesIn, activeBase?.['bytes-in'], activeBase?.bytes_in),
          bytesOut: pickPppoeSnapshotNumber(activeBase?.bytesOut, activeBase?.['bytes-out'], activeBase?.bytes_out)
        } : null;
        if (secret || active) {
          return buildPppoeCustomerSnapshot({ username: normalizedUsername, secret, active, profile: null });
        }
      } catch (e) {
        logger.warn(`[MikroTik] ros-client snapshot ${normalizedUsername} gagal: ${e.message}`);
      } finally {
        try { await api.close(); } catch {
          try { await api.disconnect(); } catch {}
        }
      }
      continue;
    }

    let conn = null;
    try {
      conn = await getRouterOsClientConnection(config);
      const [secretRows, activeRows] = await Promise.all([
        conn.client.menu('/ppp/secret').where('name', normalizedUsername).get().catch(() => []),
        conn.client.menu('/ppp/active').where('name', normalizedUsername).get().catch(() => [])
      ]);
      const secret = Array.isArray(secretRows) && secretRows.length > 0 ? augmentRow(secretRows[0]) : null;
      const activeBase = Array.isArray(activeRows) && activeRows.length > 0 ? augmentRow(activeRows[0]) : null;
      const active = activeBase ? {
        ...activeBase,
        address: pickPppoeSnapshotText(activeBase?.address, activeBase?.['address']),
        uptime: pickPppoeSnapshotText(activeBase?.uptime, activeBase?.['uptime']),
        interface: pickPppoeSnapshotText(activeBase?.interface, activeBase?.['interface-name']),
        callerId: pickPppoeSnapshotText(activeBase?.callerId, activeBase?.['caller-id']),
        bytesIn: pickPppoeSnapshotNumber(activeBase?.bytesIn, activeBase?.['bytes-in'], activeBase?.bytes_in),
        bytesOut: pickPppoeSnapshotNumber(activeBase?.bytesOut, activeBase?.['bytes-out'], activeBase?.bytes_out)
      } : null;
      if (secret || active) {
        return buildPppoeCustomerSnapshot({ username: normalizedUsername, secret, active, profile: null });
      }
    } catch (e) {
      logger.warn(`[MikroTik] routeros-client snapshot ${normalizedUsername} gagal: ${e.message}`);
    } finally {
      if (conn?.api) {
        try { await conn.api.close(); } catch {}
      }
    }
  }

  return null;
}

async function getHotspotActive(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const strict = Boolean(options && options.strict);
  const ck = cacheKey(routerId, 'hotspotActive');
  const cached = bypassCache ? null : getCachedList(ck, 10000);
  if (cached) return cached;
  try {
    return await runListReadSingleFlight(ck, async () => {
      const refreshed = bypassCache ? null : getCachedList(ck, 10000);
      if (refreshed) return refreshed;
      const rows = await getMenuRowsViaStableConnection(
        routerId,
        '/ip/hotspot/active',
        ['.id', 'user', 'address', 'mac-address', 'uptime', 'login-by', 'server'],
        { timeoutMs: 8000, label: 'getHotspotActive' }
      );
      setCachedList(ck, rows);
      return rows;
    });
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotActive', routerId);
      return [];
    }
    logThrottledWarn(
      `hotspot-active:${ck}`,
      `[MikroTik] Active Hotspot sessions tidak terbaca: ${e.message || String(e)}`,
      180000
    );
    if (strict) throw e;
    return [];
  }
}

async function getMonitoringSnapshot(routerId = null, options = {}) {
  const strict = Boolean(options?.strict);
  const liveOnly = Boolean(options?.liveOnly);
  const reuseActiveCache = Boolean(options?.reuseActiveCache);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const sectionErrors = {};
    const readSection = async (section, menuPath, proplist, readOptions) => {
      try {
        return await getMenuRowsFromOpenConnection(conn, menuPath, proplist, readOptions);
      } catch (sectionError) {
        sectionErrors[section] = sectionError;
        logThrottledWarn(
          `monitoring-snapshot-section:${cacheKey(routerId, section)}`,
          `[MikroTik] Snapshot section ${section} gagal dibaca: ${sectionError.message || String(sectionError)}`,
          120000
        );
        return [];
      }
    };

    const secrets = liveOnly ? [] : await readSection(
      'pppoeSecretsRaw',
      '/ppp/secret',
      ['.id', 'name', 'service', 'disabled', 'profile', 'local-address', 'remote-address', 'comment'],
      { timeoutMs: 15000, label: 'monitoringSnapshotSecrets' }
    );
    const cachedPppoeActive = reuseActiveCache
      ? getCachedList(cacheKey(routerId, 'pppoeActive'), MIKROTIK_PPPOE_ACTIVE_CACHE_TTL_MS)
      : null;
    const activeRows = cachedPppoeActive || await readSection(
      'pppoeActiveRaw',
      '/ppp/active',
      ['.id', 'session-id', 'name', 'service', 'address', 'uptime', 'caller-id', 'interface', 'bytes-in', 'bytes-out'],
      { timeoutMs: 15000, label: 'monitoringSnapshotPppoeActive' }
    );
    let activePppoe = Array.isArray(activeRows) ? activeRows.map(augmentRow) : [];

    if (!activePppoe.length && sectionErrors.pppoeActiveRaw) {
      try {
        const interfaceRows = await getMenuRowsFromOpenConnection(
          conn,
          '/interface',
          ['.id', 'name', 'type', 'running', 'dynamic', 'rx-byte', 'tx-byte', 'uptime', 'last-link-up-time', 'last-link-down-time'],
          { timeoutMs: 12000, label: 'monitoringSnapshotPppoeInterfaceFallback', printParams: { stats: '' } }
        );
        const fallbackSessions = [];
        for (const rawRow of Array.isArray(interfaceRows) ? interfaceRows : []) {
          const row = augmentRow(rawRow);
          if (String(row?.type || '').trim() !== 'pppoe-in') continue;
          if (String(row?.running || '').trim() !== 'true' && row?.running !== true) continue;
          const interfaceName = String(row?.name || '').trim();
          const match = interfaceName.match(/^<pppoe-(.+)>$/i);
          const username = String(match?.[1] || '').trim();
          if (!username) continue;
          const bytesIn = row['rx-byte'] ?? row.rxByte;
          const bytesOut = row['tx-byte'] ?? row.txByte;
          fallbackSessions.push(augmentRow({
            '.id': row['.id'] || row.id || interfaceName,
            name: username,
            service: 'pppoe',
            interface: interfaceName,
            uptime: row.uptime || row['uptime'] || row['last-link-up-time'] || '',
            'bytes-in': bytesIn,
            bytesIn,
            'bytes-out': bytesOut,
            bytesOut,
            address: row.address || row['address'] || '',
            callerId: row.callerId || row['caller-id'] || ''
          }));
        }
        activePppoe = fallbackSessions;
        if (fallbackSessions.length) delete sectionErrors.pppoeActiveRaw;
      } catch (ifaceErr) {
        logThrottledWarn(
          `monitoring-snapshot-pppoe-interface:${cacheKey(routerId, 'pppoeActive')}`,
          `[MikroTik] Snapshot fallback interface PPPoE tidak terbaca setelah /ppp/active kosong: ${ifaceErr.message || String(ifaceErr)}`,
          120000
        );
      }
    }

    const hotspotUsers = liveOnly ? [] : await readSection(
      'hotspotUsersRaw',
      '/ip/hotspot/user',
      ['.id', 'name', 'disabled', 'profile', 'server', 'address', 'mac-address', 'comment', 'uptime', 'limit-uptime', 'bytes-in', 'bytes-out', 'limit-bytes-in', 'limit-bytes-out', 'limit-bytes-total'],
      { timeoutMs: 15000, label: 'monitoringSnapshotHotspotUsers' }
    );
    const cachedHotspotActive = reuseActiveCache
      ? getCachedList(cacheKey(routerId, 'hotspotActive'), 15000)
      : null;
    const hotspotActive = cachedHotspotActive || await readSection(
      'hotspotActiveRaw',
      '/ip/hotspot/active',
      ['.id', 'user', 'address', 'mac-address', 'uptime', 'login-by', 'server'],
      { timeoutMs: 10000, label: 'monitoringSnapshotHotspotActive' }
    );

    if (!liveOnly && !sectionErrors.pppoeSecretsRaw) setCachedList(cacheKey(routerId, 'pppoeSecrets'), secrets);
    if (!cachedPppoeActive && !sectionErrors.pppoeActiveRaw) setCachedList(cacheKey(routerId, 'pppoeActive'), activePppoe);
    if (!liveOnly && !sectionErrors.hotspotUsersRaw) setCachedList(cacheKey(routerId, 'hotspotUsers'), hotspotUsers);
    if (!cachedHotspotActive && !sectionErrors.hotspotActiveRaw) setCachedList(cacheKey(routerId, 'hotspotActive'), hotspotActive);

    return {
      secrets: Array.isArray(secrets) ? secrets : [],
      activePppoe: Array.isArray(activePppoe) ? activePppoe : [],
      hotspotUsers: Array.isArray(hotspotUsers) ? hotspotUsers : [],
      hotspotActive: Array.isArray(hotspotActive) ? hotspotActive : [],
      sectionErrors,
      source: 'single-connection-live'
    };
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getMonitoringSnapshot', routerId);
      return { secrets: [], activePppoe: [], hotspotUsers: [], hotspotActive: [], source: 'router-missing' };
    }
    logger.error('Error getting MikroTik monitoring snapshot:', e);
    if (strict) throw e;
    return { secrets: [], activePppoe: [], hotspotUsers: [], hotspotActive: [], source: 'snapshot-failed' };
  } finally {
    try {
      if (conn && conn.api) await conn.api.close();
    } catch {}
  }
}

async function getMonitoringSummary(routerId = null) {
    try {
      const secrets = await withMikrotikTimeout(getPppoeSecrets(routerId, { bypassCache: true }), 10000, []);
      const activePppoe = await withMikrotikTimeout(getPppoeActive(routerId, { bypassCache: true }), 12000, []);
      const hotspotUsers = await withMikrotikTimeout(getHotspotUsers(routerId, { bypassCache: true }), 10000, []);
      const activeHotspot = await withMikrotikTimeout(getHotspotActive(routerId, { bypassCache: true }), 12000, []);
      const snapshotSource = 'direct-live-services';

      return {
        pppoeOnline: Array.isArray(activePppoe) ? activePppoe.length : 0,
        hotspotOnline: Array.isArray(activeHotspot) ? activeHotspot.length : 0,
        totalSecrets: Array.isArray(secrets) ? secrets.length : 0,
        totalHotspot: Array.isArray(hotspotUsers) ? hotspotUsers.length : 0,
        source: snapshotSource
      };
    } catch (e) {
      logger.error('Error getting MikroTik monitoring summary:', e);
      throw e;
    }
}

// PPPoE Profiles CRUD
async function addPppoeProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').add(data);
    invalidateListCaches(routerId, ['pppoeProfiles']);
    return res;
  } catch (e) {
    logger.error('Error adding PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function updatePppoeProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').set(data, id);
    invalidateListCaches(routerId, ['pppoeProfiles']);
    return res;
  } catch (e) {
    logger.error('Error updating PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function deletePppoeProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ppp/profile').remove(id);
    invalidateListCaches(routerId, ['pppoeProfiles']);
    return res;
  } catch (e) {
    logger.error('Error deleting PPPoE profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

// Hotspot Profiles CRUD (User Profiles)
async function getHotspotUserProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotUserProfiles');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const results = await conn.client.menu('/ip/hotspot/user/profile').get({
      proplist: ['.id', 'name', 'rate-limit', 'shared-users', 'session-timeout', 'on-login']
    });
    const mapped = Array.isArray(results) ? results.map(augmentRow) : [];
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotUserProfiles', routerId);
      return [];
    }
    logger.error('Error getting Hotspot user profiles:', e);
    return [];
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function addHotspotUserProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user/profile').add(data);
    invalidateListCaches(routerId, ['hotspotUserProfiles']);
    return res;
  } catch (e) {
    logger.error('Error adding Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function updateHotspotUserProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user/profile').set(data, id);
    invalidateListCaches(routerId, ['hotspotUserProfiles']);
    return res;
  } catch (e) {
    logger.error('Error updating Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function deleteHotspotUserProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user/profile').remove(id);
    invalidateListCaches(routerId, ['hotspotUserProfiles']);
    return res;
  } catch (e) {
    logger.error('Error deleting Hotspot user profile:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getHotspotUsers(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const strict = Boolean(options && options.strict);
  const ck = cacheKey(routerId, 'hotspotUsers');
  const cached = bypassCache ? null : getCachedList(ck, 15000);
  if (cached) return cached;
  try {
    return await runListReadSingleFlight(ck, async () => {
      const refreshed = bypassCache ? null : getCachedList(ck, 15000);
      if (refreshed) return refreshed;
      const rows = await getMenuRowsViaStableConnection(routerId, '/ip/hotspot/user', [], { timeoutMs: 15000, label: 'getHotspotUsers' });
      setCachedList(ck, rows);
      return rows;
    });
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotUsers', routerId);
      return [];
    }
    logThrottledWarn(
      `hotspot-users:${ck}`,
      `[MikroTik] Hotspot users tidak terbaca: ${e.message || String(e)}`,
      180000
    );
    if (strict) throw e;
    return [];
  }
}

async function getHotspotUsersByNames(names = [], routerId = null, options = {}) {
  const uniqueNames = Array.from(new Set(
    (Array.isArray(names) ? names : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean)
  )).slice(0, 300);
  if (!uniqueNames.length) return [];

  const strict = Boolean(options && options.strict);
  const timeoutMs = Math.max(1000, Number(options?.timeoutMs || 3000) || 3000);
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = [];
    for (const name of uniqueNames) {
      try {
        const found = await withTimeout(
          conn.client.menu('/ip/hotspot/user').where('name', name).get({
            proplist: ['.id', 'name', 'profile', 'comment', 'uptime', 'limit-uptime', 'bytes-in', 'bytes-out', 'packets-in', 'packets-out', 'disabled']
          }),
          timeoutMs,
          `find hotspot user ${name}`
        );
        for (const row of Array.isArray(found) ? found : []) {
          rows.push(augmentRow(row));
        }
      } catch (lookupError) {
        logThrottledWarn(
          `hotspot-user-name:${routerId || 'default'}:${name}`,
          `[MikroTik] Hotspot user ${name} tidak terbaca: ${lookupError.message || String(lookupError)}`,
          180000
        );
        if (strict) throw lookupError;
      }
    }
    return rows;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotUsersByNames', routerId);
      return [];
    }
    logThrottledWarn(
      `hotspot-users-by-name:${routerId || 'default'}`,
      `[MikroTik] Hotspot users by name tidak terbaca: ${e.message || String(e)}`,
      180000
    );
    if (strict) throw e;
    return [];
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function addHotspotUser(data, routerId = null) {
  if (data?.__radiusVoucher === true) {
    const native = require('./nativeHotspotVoucherService');
    const voucher = { requestId: `admin-native:${String(data.name || '').trim()}`, username: data.name,
      password: data.password, profile: data.profile, validity: data['limit-uptime'],
      enabled: !['yes', 'true', '1'].includes(String(data.disabled || '').toLowerCase()) };
    if (native.shouldProvision(voucher)) {
      const result = await native.provision(voucher);
      invalidateListCaches(result.routerId, ['hotspotUsers', 'hotspotActive']);
      return result;
    }
  }
  let conn = null;
  const routerData = { ...(data || {}) };
  const syncRadius = routerData.__radiusVoucher === true;
  delete routerData.__radiusVoucher;
  try {
    conn = await getConnection(routerId);
    const userMenu = conn.client.menu('/ip/hotspot/user');
    if (syncRadius) {
      const existing = await userMenu.where('name', String(routerData.name || '').trim()).get({
        proplist: ['.id', 'name', 'password', 'profile', 'comment', 'limit-uptime', 'disabled']
      });
      if (Array.isArray(existing) && existing.length) {
        const duplicateError = new Error(`Hotspot user ${routerData.name} already exists`);
        duplicateError.code = 'HOTSPOT_USER_EXISTS';
        duplicateError.existingUser = existing[0];
        throw duplicateError;
      }
      await networkIntegration.syncRadiusVoucher({
        username: routerData.name,
        password: routerData.password,
        profile: routerData.profile,
        validity: routerData['limit-uptime'],
        enabled: String(routerData.disabled || 'false') !== 'true'
      });
    }
    let res;
    try {
      res = await userMenu.add(routerData);
    } catch (error) {
      let verificationCompleted = false;
      let recoveredUser = null;
      try {
        const found = await userMenu.where('name', String(routerData.name || '').trim()).get({
          proplist: ['.id', 'name', 'profile', 'comment', 'limit-uptime', 'disabled']
        });
        verificationCompleted = true;
        recoveredUser = Array.isArray(found) && found.length ? found[0] : null;
      } catch (verificationError) {
        logger.warn(`[MikroTik] Status voucher ${routerData.name} belum dapat diverifikasi setelah add gagal: ${verificationError.message}`);
      }

      // RouterOS dapat berhasil menambah user tetapi respons API putus/timeout.
      // Anggap sukses jika user sudah terbaca agar kode tidak menjadi orphan dan
      // RADIUS yang baru disinkronkan tidak dihapus secara keliru.
      if (recoveredUser) {
        logger.warn(`[MikroTik] Voucher ${routerData.name} ditemukan setelah respons add gagal; hasil dipulihkan tanpa duplikasi.`);
        res = recoveredUser;
      } else if (verificationCompleted) {
        if (syncRadius) {
          await networkIntegration.syncRadiusVoucher({ username: routerData.name }, 'delete').catch((rollbackError) => {
            logger.error(`[RADIUS] Gagal rollback voucher ${routerData.name}: ${rollbackError.message}`);
          });
        }
        throw error;
      } else {
        // Jika router tidak dapat dihubungi untuk verifikasi, pertahankan data
        // RADIUS. Retry/recovery batch akan memeriksa kode yang sama setelah
        // koneksi pulih, sehingga akses valid tidak terhapus karena timeout.
        const uncertainError = new Error(`Pembuatan voucher ${routerData.name} belum dapat dipastikan: ${error.message || error}`);
        uncertainError.code = 'MIKROTIK_ADD_UNCERTAIN';
        throw uncertainError;
      }
    }
    invalidateListCaches(routerId, ['hotspotUsers', 'hotspotActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function updateHotspotUser(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user').set(data, id);
    invalidateListCaches(routerId, ['hotspotUsers', 'hotspotActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function deleteHotspotUser(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/user').remove(id);
    invalidateListCaches(routerId, ['hotspotUsers', 'hotspotActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

function normalizeHotspotBindingRow(row = {}) {
  const r = augmentRow(row && typeof row === 'object' ? row : {});
  return {
    id: String(r.id || r['.id'] || '').trim(),
    macAddress: String(r.macAddress || r['mac-address'] || '').trim(),
    address: String(r.address || '').trim(),
    toAddress: String(r.toAddress || r['to-address'] || '').trim(),
    server: String(r.server || '').trim(),
    type: String(r.type || '').trim(),
    comment: String(r.comment || '').trim(),
    disabled: toBooleanLike(r.disabled),
    dynamic: toBooleanLike(r.dynamic)
  };
}

async function getHotspotIpBindings(routerId = null, options = {}) {
  const bypassCache = Boolean(options && options.bypassCache);
  const ck = cacheKey(routerId, 'hotspotIpBindings');
  const cached = bypassCache ? null : getCachedList(ck, 15000);
  if (cached) return cached;
  try {
    const rows = await getMenuRowsViaStableConnection(routerId, '/ip/hotspot/ip-binding', [], { timeoutMs: 15000, label: 'getHotspotIpBindings' });
    const mapped = (Array.isArray(rows) ? rows : []).map(normalizeHotspotBindingRow);
    setCachedList(ck, mapped);
    return mapped;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotIpBindings', routerId);
      return [];
    }
    logThrottledWarn(
      `hotspot-ip-binding:${ck}`,
      `[MikroTik] Hotspot IP binding tidak terbaca: ${e.message || String(e)}`,
      180000
    );
    return [];
  }
}

async function updateHotspotIpBinding(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/ip-binding').set(data, id);
    invalidateListCaches(routerId, ['hotspotIpBindings', 'hotspotActive']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

function normalizeMacText(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-f0-9]/g, '');
}

function normalizeIpText(value) {
  return String(value || '').trim();
}

function normalizeHotspotUserRow(row = {}) {
  const r = augmentRow(row && typeof row === 'object' ? row : {});
  return {
    id: String(r.id || r['.id'] || '').trim(),
    name: String(r.name || '').trim(),
    profile: String(r.profile || '').trim(),
    comment: String(r.comment || '').trim(),
    disabled: toBooleanLike(r.disabled)
  };
}

async function setHotspotBindingCustomerAccess(customer = {}, enabled = true) {
  const routerId = customer.router_id || null;
  const username = String(customer.hotspot_username || '').trim();
  const bindingId = String(customer.hotspot_binding_id || '').trim();
  const targetMac = normalizeMacText(customer.mac_address);
  const targetIp = normalizeIpText(customer.static_ip);
  const desiredDisabled = enabled ? 'false' : 'true';
  const touched = { users: 0, bindings: 0 };

  if (username) {
    const users = await getHotspotUsers(routerId, { bypassCache: true });
    const hit = (Array.isArray(users) ? users : [])
      .map(normalizeHotspotUserRow)
      .find((row) => String(row.name || '').trim().toLowerCase() === username.toLowerCase());
    if (hit?.id) {
      await updateHotspotUser(hit.id, { disabled: desiredDisabled }, routerId);
      touched.users += 1;
    }
  }

  const bindings = await getHotspotIpBindings(routerId, { bypassCache: true });
  const match = (Array.isArray(bindings) ? bindings : []).find((row) => {
    if (bindingId && String(row.id || '') === bindingId) return true;
    if (targetMac && normalizeMacText(row.macAddress) === targetMac) return true;
    if (targetIp && (row.address === targetIp || row.toAddress === targetIp)) return true;
    if (username && String(row.comment || '').toLowerCase().includes(username.toLowerCase())) return true;
    return false;
  });
  if (match?.id) {
    await updateHotspotIpBinding(match.id, { disabled: desiredDisabled }, routerId);
    touched.bindings += 1;
  }

  return touched;
}

async function ensureHotspotBindingCustomer(customer = {}) {
  const routerId = customer.router_id || null;
  const targetMac = String(customer.mac_address || '').trim();
  const targetIp = String(customer.static_ip || '').trim();
  if (!targetMac) throw new Error('MAC address wajib untuk Hotspot IP Binding.');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const menu = conn.client.menu('/ip/hotspot/ip-binding');
    const rows = await menu.get();
    const match = (Array.isArray(rows) ? rows : []).find((row) => {
      const normalized = augmentRow(row);
      return normalizeMacText(normalized.macAddress || normalized['mac-address']) === normalizeMacText(targetMac);
    });
    const payload = {
      'mac-address': targetMac,
      type: 'bypassed',
      disabled: customer.status === 'active' ? 'false' : 'true',
      comment: `Billing CUST-${customer.customer_code || customer.id} ${customer.name || ''}`.trim()
    };
    if (targetIp) payload.address = targetIp;
    if (match) {
      await menu.set(payload, match['.id'] || match.id);
      return { created: false, id: match['.id'] || match.id };
    }
    const created = await menu.add(payload);
    return { created: true, id: created?.['.id'] || created?.id || '' };
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function ensureDhcpLeaseCustomer(customer = {}) {
  const routerId = customer.router_id || null;
  const ip = String(customer.static_ip || '').trim();
  const mac = String(customer.mac_address || '').trim();
  if (!routerId) throw new Error('Router wajib untuk DHCP reservation.');
  if (!ip) throw new Error('IP reservasi wajib untuk DHCP.');
  if (!mac) throw new Error('MAC address wajib untuk DHCP.');
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const menu = conn.client.menu('/ip/dhcp-server/lease');
    const rows = await menu.get();
    const match = (Array.isArray(rows) ? rows : []).find((row) => {
      const normalized = augmentRow(row);
      return normalizeMacText(normalized.macAddress || normalized['mac-address']) === normalizeMacText(mac)
        || normalizeIpText(normalized.address) === ip;
    });
    const payload = {
      address: ip,
      'mac-address': mac,
      disabled: 'false',
      comment: `Billing CUST-${customer.customer_code || customer.id} ${customer.name || ''}`.trim()
    };
    if (String(customer.dhcp_server || '').trim()) payload.server = String(customer.dhcp_server).trim();
    if (match) {
      await menu.set(payload, match['.id'] || match.id);
    } else {
      await menu.add(payload);
    }
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
  await manageStaticIp({
    ip,
    name: customer.customer_code || customer.name || customer.id,
    limit: customer.queue_limit || '5M/5M',
    isolate: customer.status !== 'active'
  }, routerId);
  return true;
}

async function getBackup(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/').exec('export');
    return result;
  } catch (e) {
    logger.error('Error exporting MikroTik config:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getSystemScripts(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    return await conn.client.menu('/system/script').get();
  } catch (e) {
    logger.error('Error getting MikroTik system scripts:', e);
    return [];
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getSystemResource(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const result = await conn.client.menu('/system/resource').get();
    return result[0];
  } catch (e) {
    logger.error('Error getting MikroTik system resource:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function getHotspotProfiles(routerId = null) {
  const ck = cacheKey(routerId, 'hotspotProfiles');
  const cached = getCachedList(ck, 30000);
  if (cached) return cached;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const rows = await conn.client.menu('/ip/hotspot/profile').get();
    setCachedList(ck, rows);
    return rows;
  } catch (e) {
    if (isRouterNotFoundError(e)) {
      logMissingRouterNotice('getHotspotProfiles', routerId);
      return [];
    }
    logger.error('Error getting Hotspot profiles:', e);
    return [];
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function addHotspotProfile(data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').add(data);
    invalidateListCaches(routerId, ['hotspotProfiles']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function updateHotspotProfile(id, data, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').set(data, id);
    invalidateListCaches(routerId, ['hotspotProfiles']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function deleteHotspotProfile(id, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const res = await conn.client.menu('/ip/hotspot/profile').remove(id);
    invalidateListCaches(routerId, ['hotspotProfiles']);
    return res;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

// Router CRUD Services
function getAllRouters() {
  return db.prepare('SELECT * FROM routers ORDER BY name ASC').all();
}

function getRouterById(id) {
  return db.prepare('SELECT * FROM routers WHERE id = ?').get(id);
}

function createRouter(data) {
  const osMode = normalizeRouterOsMode(data.os_mode || data.router_os_mode || data.mikrotik_os_mode || '');
  return db.prepare(`
    INSERT INTO routers (name, host, port, user, password, os_mode, description, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(data.name, data.host, data.port || 8728, data.user, data.password, osMode, data.description || '', data.is_active || 1);
}

function updateRouter(id, data) {
  const osMode = normalizeRouterOsMode(data.os_mode || data.router_os_mode || data.mikrotik_os_mode || '');
  const existing = getRouterById(id);
  if (!existing) {
    throw new Error(`Router with ID ${id} not found`);
  }
  const nextPassword = String(data.password || '').trim() ? data.password : existing.password;
  return db.prepare(`
    UPDATE routers SET name=?, host=?, port=?, user=?, password=?, os_mode=?, description=?, is_active=?
    WHERE id=?
  `).run(data.name, data.host, data.port || 8728, data.user, nextPassword, osMode, data.description || '', data.is_active || 1, id);
}

function deleteRouter(id) {
  const routerId = normalizeRouterId(id);
  if (!routerId) throw buildRouterNotFoundError(id);
  const existing = getRouterById(routerId);
  if (!existing) throw buildRouterNotFoundError(routerId);

  const nullableRouterTables = [
    'customers',
    'voucher_batches',
    'vouchers',
    'public_voucher_orders',
    'agent_hotspot_prices',
    'agent_transactions',
    'mass_outage_incidents',
    'technician_customer_requests'
  ];

  const cleanupTransaction = db.transaction(() => {
    for (const tableName of nullableRouterTables) {
      db.prepare(`UPDATE ${tableName} SET router_id = NULL WHERE router_id = ?`).run(routerId);
    }
    db.prepare('DELETE FROM pppoe_monitoring_state WHERE router_id = ? OR router_key = ?').run(routerId, `router:${routerId}`);
    db.prepare('DELETE FROM hotspot_monitoring_state WHERE router_id = ? OR router_key = ?').run(routerId, `router:${routerId}`);
    db.prepare('DELETE FROM routers WHERE id = ?').run(routerId);
  });

  cleanupTransaction();
  invalidateRouterCaches(routerId);
  return { changes: 1 };
}

/**
 * RouterOS (.rsc) untuk mengarahkan pelanggan di address-list LIST_ISOLIR ke portal billing
 * (HTTP/HTTPS ke IP server sesuai Pengaturan → app_url). Salin ke Terminal / Import.
 * PPPoE: set profil isolir on-up agar IP masuk LIST_ISOLIR (sama seperti tombol Setup Firewall di panel).
 */
function generateIsolirPortalScript() {
  const settings = getSettingsWithCache();
  const raw = String(settings.app_url || '').trim();
  const normalized = raw && /^https?:\/\//i.test(raw) ? raw : (raw ? `https://${raw}` : '');
  let hostname = '';
  let port = 443;
  let isHttps = true;
  try {
    const u = new URL(normalized || 'http://127.0.0.1:4555');
    hostname = u.hostname;
    port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
    isHttps = u.protocol === 'https:';
  } catch {
    hostname = 'GANTI-host-portal-billing';
    port = 4555;
    isHttps = false;
  }

  let billingIp = hostname;
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
    try {
      billingIp = dns.lookupSync(hostname, { family: 4 });
    } catch {
      billingIp = 'GANTI_IP_SERVER_PORTAL';
    }
  }

  const httpServicePort = isHttps ? 80 : port;
  const httpsServicePort = isHttps ? port : 443;

  const lines = [
    '# ============================================================',
    '# Script halaman isolir / portal penagihan (generate Billing)',
    `# Sumber URL: ${normalized || '(atur app_url di Pengaturan)'}`,
    `# Host: ${hostname}  →  IP NAT: ${billingIp}`,
    '# Address-list: LIST_ISOLIR — profil PPPoE isolir memakai properti address-list bawaan RouterOS.',
    '# Hapus rule lama dengan comment=BILLING_ISOLIR_* sebelum import ulang.',
    '# ============================================================',
    '',
    '# --- DNS ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR protocol=udp dst-port=53 action=accept comment="BILLING_ISOLIR_DNS"',
    '',
    '# --- Izinkan akses ke server portal ---',
    `/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR dst-address=${billingIp} action=accept comment="BILLING_ISOLIR_ALLOW"`,
    '',
    '# --- NAT: HTTP menuju portal (untuk redirect ke /isolated, dll.) ---',
    `/ip firewall nat add chain=dstnat protocol=tcp dst-port=80 src-address-list=LIST_ISOLIR action=dst-nat to-addresses=${billingIp} to-ports=${httpServicePort} comment="BILLING_ISOLIR_HTTP"`,
    '',
    '# --- NAT: HTTPS ke portal (jika portal pakai TLS) ---',
    `/ip firewall nat add chain=dstnat protocol=tcp dst-port=443 src-address-list=LIST_ISOLIR action=dst-nat to-addresses=${billingIp} to-ports=${httpsServicePort} comment="BILLING_ISOLIR_HTTPS"`,
    '',
    '# --- Blokir sisa traffic forward dari pelanggan terisolir (opsional; sesuaikan urutan) ---',
    '/ip firewall filter add chain=forward src-address-list=LIST_ISOLIR action=drop comment="BILLING_ISOLIR_BLOCK_REST" disabled=yes',
    '',
    '# --- PPPoE: masukkan IP ke LIST_ISOLIR melalui properti profil bawaan RouterOS ---',
    '# Jalankan sekali untuk setiap profil isolir yang tidak memiliki address-list khusus:',
    '# /ppp profile set [find name=isolir] address-list=LIST_ISOLIR',
    '',
  ];

  return {
    script: lines.join('\n'),
    appUrl: normalized || raw,
    billingHost: hostname,
    billingIp,
    httpNatPort: httpServicePort,
    httpsNatPort: httpsServicePort,
  };
}

const ISOLIR_ADDR_LIST = 'LIST_ISOLIR';

/** Nama profil PPPoE isolir yang dipakai pelanggan di router ini (distinct dari DB). */
function getDistinctIsolirProfilesForRouter(routerId) {
  const rid = Number(routerId);
  if (!Number.isFinite(rid) || rid <= 0) return ['BEATISOLIR'];
  const rows = db.prepare(`
    SELECT DISTINCT TRIM(COALESCE(isolir_profile, '')) AS n
    FROM customers
    WHERE router_id = ? AND TRIM(COALESCE(pppoe_username, '')) != ''
  `).all(rid);
  const names = new Set();
  for (const r of rows || []) {
    const n = String(r.n || '').trim();
    names.add(n || 'BEATISOLIR');
  }
  if (names.size === 0) names.add('BEATISOLIR');
  return [...names];
}

/**
 * Pastikan profil PPPoE isolir memakai properti address-list bawaan RouterOS.
 * Metode ini mengikuti siklus sesi PPP secara otomatis dan tidak berisiko
 * menghapus seluruh LIST_ISOLIR saat satu pelanggan terputus.
 * @param {object|null} reuseConn - hasil getConnection() jika sudah terbuka (mis. dari setupIsolirFirewall).
 */
async function ensurePppProfileIsolirAddressListHook(profileName, routerId = null, reuseConn = null) {
  const name = String(profileName || 'BEATISOLIR').trim() || 'BEATISOLIR';
  let conn = reuseConn;
  let ownConn = false;
  try {
    if (!conn) {
      conn = await getConnection(routerId);
      ownConn = true;
    }
    const menu = conn.client.menu('/ppp/profile');
    const rows = await withTimeout(
      menu.where('name', name).get(),
      MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
      `baca profil isolir ${name}`
    );
    const list = Array.isArray(rows) ? rows : [];
    const prof = list.find((r) => String(r.name || '') === name);
    if (!prof) {
      const msg = `Profil PPPoE "${name}" tidak ada di router (buat profil isolir di MikroTik atau samakan nama dengan isolir_profile pelanggan).`;
      logger.warn(`[MikroTik] ${msg}`);
      return { ok: false, profile: name, message: msg };
    }
    const id = prof['.id'] || prof.id;
    if (!id) {
      return { ok: false, profile: name, message: 'ID profil tidak ditemukan' };
    }

    let onUp = prof['on-up'] != null ? String(prof['on-up']) : (prof.onUp != null ? String(prof.onUp) : '');
    let onDown = prof['on-down'] != null ? String(prof['on-down']) : (prof.onDown != null ? String(prof.onDown) : '');
    onUp = onUp.trim();
    onDown = onDown.trim();
    const originalOnUp = onUp;
    const originalOnDown = onDown;

    const stripLegacyHook = (script) => String(script || '')
      .replace(/\/?ip firewall address-list remove \[find list=LIST_ISOLIR[^\]]*\]\s*;?/gi, '')
      .replace(/\/?ip firewall address-list add list=LIST_ISOLIR[^;]*(?:;|$)/gi, '')
      .replace(/^\s*;+|;+\s*$/g, '')
      .trim();
    onUp = stripLegacyHook(onUp);
    onDown = stripLegacyHook(onDown);
    const currentAddressList = String(prof['address-list'] || prof.addressList || '').trim();
    // Pertahankan daftar khusus seperti BEATISOLIR. Profil tanpa daftar memakai
    // LIST_ISOLIR yang dikelola billing.
    const targetAddressList = currentAddressList || ISOLIR_ADDR_LIST;
    const changed = onUp !== originalOnUp
      || onDown !== originalOnDown
      || currentAddressList !== targetAddressList;
    if (changed) {
      await withTimeout(
        menu.set({ 'address-list': targetAddressList, 'on-up': onUp, 'on-down': onDown }, id),
        MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
        `simpan address-list profil isolir ${name}`
      );
      logger.info(`[MikroTik] Profil PPPoE "${name}": address-list diset ke ${targetAddressList}; hook lama dibersihkan.`);
    }
    return {
      ok: true,
      changed,
      profile: name,
      addressList: targetAddressList,
      message: `Profil "${name}" memakai address-list ${targetAddressList} selama sesi PPP aktif.`
    };
  } catch (e) {
    logger.error(`[MikroTik] ensurePppProfileIsolirAddressListHook(${name}):`, e);
    return { ok: false, profile: name, message: e.message || String(e) };
  } finally {
    if (ownConn && conn && conn.api) await conn.api.close();
  }
}

/**
 * Selaraskan pelanggan yang sudah berstatus suspended dengan kondisi nyata di
 * MikroTik. Pembacaan dilakukan secara massal per router supaya cron tetap
 * ringan walau jumlah pelanggan bertambah.
 */
async function reconcilePppoeIsolationCustomers(customers = []) {
  const eligible = (Array.isArray(customers) ? customers : []).filter((customer) => (
    String(customer?.status || '').toLowerCase() === 'suspended'
    && String(customer?.connection_type || 'pppoe').toLowerCase() === 'pppoe'
    && String(customer?.pppoe_username || '').trim()
  ));
  const groups = new Map();
  for (const customer of eligible) {
    const routerId = normalizeRouterId(customer.router_id);
    const key = routerId == null ? 'default' : String(routerId);
    if (!groups.has(key)) groups.set(key, { routerId, customers: [] });
    groups.get(key).customers.push(customer);
  }

  const summary = {
    checked: 0,
    profileFixed: 0,
    addressListFixed: 0,
    hooksFixed: 0,
    kicked: 0,
    missingSecrets: [],
    errors: []
  };

  for (const group of groups.values()) {
    let conn = null;
    const kickUsers = [];
    try {
      conn = await getWriteConnection(group.routerId);
      const secretMenu = conn.client.menu('/ppp/secret');
      const activeMenu = conn.client.menu('/ppp/active');
      const addressMenu = conn.client.menu('/ip/firewall/address-list');
      const activeRows = await withTimeout(
        activeMenu.get(),
        15000,
        'baca sesi PPPoE untuk rekonsiliasi isolir'
      );
      const listIsolirRows = await withTimeout(
        addressMenu.where('list', ISOLIR_ADDR_LIST).get(),
        10000,
        `baca ${ISOLIR_ADDR_LIST}`
      );
      const beatIsolirRows = await withTimeout(
        addressMenu.where('list', 'BEATISOLIR').get(),
        10000,
        'baca BEATISOLIR'
      );
      const isolationRows = [...(listIsolirRows || []), ...(beatIsolirRows || [])];
      const activeByName = new Map((activeRows || []).map((row) => [String(row.name || '').trim().toLowerCase(), row]));
      const isolatedAddresses = new Set((isolationRows || [])
        .filter((row) => ['LIST_ISOLIR', 'BEATISOLIR'].includes(String(row.list || '').trim()))
        .map((row) => String(row.address || '').trim())
        .filter(Boolean));

      for (const customer of group.customers) {
        summary.checked++;
        const username = String(customer.pppoe_username || '').trim();
        const key = username.toLowerCase();
        const expectedProfile = String(customer.isolir_profile || 'BEATISOLIR').trim() || 'BEATISOLIR';
        const secretRows = await withTimeout(
          secretMenu.where('name', username).get(),
          MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
          `baca PPPoE secret ${username}`
        );
        const secret = (secretRows || [])[0];
        if (!secret) {
          summary.missingSecrets.push(username);
          continue;
        }

        if (String(secret.profile || '').trim().toLowerCase() !== expectedProfile.toLowerCase()) {
          const secretId = secret['.id'] || secret.id;
          await withTimeout(
            secretMenu.set({ profile: expectedProfile }, secretId),
            MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
            `perbaiki profil isolir ${username}`
          );
          summary.profileFixed++;
          kickUsers.push(username);
        }

        const active = activeByName.get(key);
        const activeAddress = String(active?.address || '').trim();
        const activeListRows = (listIsolirRows || []).filter((row) => String(row.address || '').trim() === activeAddress);
        const hasPersistentListEntry = activeListRows.some((row) => (
          !String(row.timeout || '').trim()
          && String(row.dynamic || 'false') !== 'true'
        ));
        const isBeatIsolated = (beatIsolirRows || []).some((row) => String(row.address || '').trim() === activeAddress);
        if (activeAddress && !isBeatIsolated && !hasPersistentListEntry) {
          for (const row of activeListRows) {
            const rowId = row['.id'] || row.id;
            if (rowId) {
              await withTimeout(
                addressMenu.remove(rowId),
                MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
                `hapus entri isolir sementara ${username}`
              );
            }
          }
          await withTimeout(
            addressMenu.add({
              list: ISOLIR_ADDR_LIST,
              address: activeAddress,
              comment: `Billing isolir - ${username}`
            }),
            MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
            `tambahkan IP isolir ${username}`
          );
          isolatedAddresses.add(activeAddress);
          summary.addressListFixed++;
        }
      }
    } catch (error) {
      summary.errors.push(`Router ${group.routerId || 'default'}: ${error.message || String(error)}`);
    } finally {
      try {
        if (conn && conn.api) await conn.api.close();
      } catch {}
    }

    for (const username of kickUsers) {
      try {
        if (await kickPppoeUser(username, group.routerId)) summary.kicked++;
      } catch (error) {
        summary.errors.push(`Reconnect ${username}: ${error.message || String(error)}`);
      }
    }

    // Sesi dengan profil yang baru diperbaiki dapat memperoleh IP baru. Tunggu
    // reconnect singkat lalu pastikan IP barunya langsung masuk daftar isolir.
    if (kickUsers.length) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      let followUpConn = null;
      try {
        followUpConn = await getWriteConnection(group.routerId);
        const activeMenu = followUpConn.client.menu('/ppp/active');
        const addressMenu = followUpConn.client.menu('/ip/firewall/address-list');
        const beatRows = await withTimeout(addressMenu.where('list', 'BEATISOLIR').get(), 10000, 'baca BEATISOLIR setelah reconnect');
        const listRows = await withTimeout(addressMenu.where('list', ISOLIR_ADDR_LIST).get(), 10000, `baca ${ISOLIR_ADDR_LIST} setelah reconnect`);
        const isolated = new Set([...beatRows, ...listRows].map((row) => String(row.address || '').trim()));
        for (const username of kickUsers) {
          const rows = await withTimeout(activeMenu.where('name', username).get(), 10000, `baca sesi baru ${username}`);
          const address = String(rows?.[0]?.address || '').trim();
          if (address && !isolated.has(address)) {
            await withTimeout(
              addressMenu.add({ list: ISOLIR_ADDR_LIST, address, comment: `Billing isolir - ${username}` }),
              MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
              `isolir IP baru ${username}`
            );
            isolated.add(address);
            summary.addressListFixed++;
          }
        }
      } catch (error) {
        summary.errors.push(`Pemeriksaan setelah reconnect: ${error.message || String(error)}`);
      } finally {
        try { if (followUpConn && followUpConn.api) await followUpConn.api.close(); } catch {}
      }
    }
  }

  return summary;
}

/**
 * Watchdog ringan untuk sesi suspended yang sedang online. Tidak membaca atau
 * mengubah PPP secret; hanya memastikan setiap IP aktif masih berada pada
 * address-list isolir. Aman dijalankan berkala tanpa memutus pelanggan.
 */
async function reconcileActivePppoeIsolationAddresses(customers = []) {
  const eligible = (Array.isArray(customers) ? customers : []).filter((customer) => (
    String(customer?.status || '').toLowerCase() === 'suspended'
    && String(customer?.connection_type || 'pppoe').toLowerCase() === 'pppoe'
    && String(customer?.pppoe_username || '').trim()
  ));
  const defaultRouterId = getAllRouters()
    .filter((router) => Number(router?.is_active ?? 1) === 1)
    .map((router) => normalizeRouterId(router?.id))
    .find(Boolean) || null;
  const groups = new Map();
  for (const customer of eligible) {
    // Konfigurasi "default" berasal dari router aktif utama. Gabungkan customer
    // tanpa router_id ke ID tersebut supaya perangkat fisik yang sama tidak
    // dibaca dua kali dalam satu siklus watchdog.
    const routerId = normalizeRouterId(customer.router_id) || defaultRouterId;
    const key = routerId == null ? 'default' : String(routerId);
    if (!groups.has(key)) groups.set(key, { routerId, customers: [] });
    groups.get(key).customers.push(customer);
  }

  const summary = { checkedSessions: 0, fixed: 0, errors: [] };
  for (const group of groups.values()) {
    let conn = null;
    try {
      // Collector monitoring memperbarui cache ini setiap menit. Memakainya di
      // watchdog menghindari pembacaan /ppp/active kedua pada router yang sama,
      // tetapi tetap melakukan pembacaan address-list dan perbaikan secara live.
      const activeRows = await getPppoeActive(group.routerId, { bypassCache: false, strict: true });
      conn = await getWriteConnection(group.routerId);
      const addressMenu = conn.client.menu('/ip/firewall/address-list');
      // Satu pembacaan ber-proplist lebih stabil daripada dua query `where`
      // berurutan pada RouterOS yang sedang sibuk, dan payload tetap kecil.
      const addressRows = await withTimeout(
        addressMenu.get({ proplist: ['.id', 'list', 'address'] }),
        12000,
        'watchdog address-list isolir'
      );
      const allowedNames = new Set(group.customers.map((customer) => String(customer.pppoe_username || '').trim().toLowerCase()));
      const protectedAddresses = new Set((addressRows || [])
        .filter((row) => [ISOLIR_ADDR_LIST, 'BEATISOLIR'].includes(String(row.list || '').trim()))
        .map((row) => String(row.address || '').trim())
        .filter(Boolean));

      for (const active of activeRows || []) {
        const username = String(active.name || '').trim();
        if (!allowedNames.has(username.toLowerCase())) continue;
        const address = String(active.address || '').trim();
        if (!address) continue;
        summary.checkedSessions++;
        if (protectedAddresses.has(address)) continue;
        try {
          await withTimeout(
            addressMenu.add({ list: ISOLIR_ADDR_LIST, address, comment: `Billing isolir - ${username}` }),
            MIKROTIK_WRITE_COMMAND_TIMEOUT_MS,
            `watchdog tambah IP ${username}`
          );
        } catch (error) {
          // Sesi dapat masuk ke address-list otomatis melalui profil tepat di
          // antara pembacaan dan add. Kondisi race ini berarti target sudah
          // benar, bukan kegagalan watchdog.
          if (!/already\s+have\s+such\s+entry/i.test(String(error?.message || error || ''))) {
            throw error;
          }
          protectedAddresses.add(address);
          continue;
        }
        protectedAddresses.add(address);
        summary.fixed++;
      }
    } catch (error) {
      summary.errors.push(`Router ${group.routerId || 'default'}: ${error.message || String(error)}`);
    } finally {
      try { if (conn && conn.api) await conn.api.close(); } catch {}
    }
  }
  return summary;
}

// --- FIREWALL & ISOLIR STATIC IP ---
async function setupIsolirFirewall(routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    const redirectAddress = String(process.env.ISOLIR_REDIRECT_ADDRESS || '10.77.77.1').trim();
    const redirectPort = String(process.env.ISOLIR_REDIRECT_PORT || '8090').trim();
    const sourceLists = ['BEATISOLIR', ISOLIR_ADDR_LIST];
    const natMenu = conn.client.menu('/ip/firewall/nat');
    const filterMenu = conn.client.menu('/ip/firewall/filter');
    const addressMenu = conn.client.menu('/ip/firewall/address-list');
    const idOf = (row) => String(row?.['.id'] || row?.id || '').trim();
    const commentsFor = (sourceList) => {
      const prefix = sourceList === 'BEATISOLIR' ? 'SICKAS ISOLIR' : 'SICKAS LIST_ISOLIR';
      return {
        dnsUdp: `${prefix} DNS UDP`, dnsTcp: `${prefix} DNS TCP`, portal: `${prefix} PORTAL`,
        redirectAllow: `${prefix} REDIRECT`, redirectNat: `${prefix} REDIRECT HTTP`,
        redirectSnat: `${prefix} REDIRECT SNAT`, block: `${prefix} BLOCK`,
      };
    };
    const ensureRule = async (menu, comment, fields, placeBefore = '') => {
      let rows = await withTimeout(menu.where('comment', comment).get(), 10000, `baca rule ${comment}`);
      let row = rows[0] || null;
      if (row) {
        await withTimeout(menu.set({ ...fields, comment }, idOf(row)), 10000, `ubah rule ${comment}`);
        for (const duplicate of rows.slice(1)) {
          await withTimeout(menu.set({ disabled: 'yes' }, idOf(duplicate)), 10000, `nonaktifkan duplikat ${comment}`);
        }
      } else {
        await withTimeout(menu.add({ ...fields, comment, ...(placeBefore ? { 'place-before': placeBefore } : {}) }), 10000, `buat rule ${comment}`);
        rows = await withTimeout(menu.where('comment', comment).get(), 10000, `baca ulang rule ${comment}`);
        row = rows[0] || null;
      }
      const ruleId = idOf(row);
      if (!ruleId) throw new Error(`ID rule tidak ditemukan: ${comment}`);
      if (placeBefore && ruleId !== placeBefore) {
        await withTimeout(menu.exec('move', { numbers: ruleId, destination: placeBefore }), 10000, `urutkan rule ${comment}`);
      }
      return ruleId;
    };
    const disableByComment = async (menu, comment) => {
      const rows = await withTimeout(menu.where('comment', comment).get(), 10000, `baca legacy ${comment}`);
      for (const row of rows) {
        await withTimeout(menu.set({ disabled: 'yes' }, idOf(row)), 10000, `nonaktifkan ${comment}`);
      }
    };

    const portalAddresses = ['billing.sickas.web.id', 'pay.sickas.web.id', 'sickas.web.id', '43.157.203.218'];
    const portalRows = await withTimeout(addressMenu.where('list', 'SICKAS-ISOLIR-PORTAL').get(), 10000, 'baca portal isolir');
    const knownPortalAddresses = new Set(portalRows.map((row) => String(row.address || '').trim().toLowerCase()));
    for (const address of portalAddresses) {
      if (!knownPortalAddresses.has(address.toLowerCase())) {
        await withTimeout(addressMenu.add({ list: 'SICKAS-ISOLIR-PORTAL', address, comment: 'Portal pembayaran SICKAS' }), 10000, `tambahkan portal ${address}`);
      }
    }

    const desiredNatComments = new Set(sourceLists.map((sourceList) => commentsFor(sourceList).redirectNat));
    const allNatRows = await withTimeout(natMenu.get(), 10000, 'baca semua NAT isolir');
    const firstHttpDstNat = allNatRows.find((row) => String(row.chain || '') === 'dstnat'
      && String(row.protocol || '') === 'tcp'
      && String(row['dst-port'] || '').split(',').map((value) => value.trim()).includes('80'));
    const natAnchorId = idOf(firstHttpDstNat);
    for (const row of allNatRows) {
      const sourceList = String(row['src-address-list'] || '').trim();
      const dstPorts = String(row['dst-port'] || '').split(',').map((value) => value.trim());
      if (String(row.chain || '') === 'dstnat' && String(row.protocol || '') === 'tcp'
        && sourceLists.includes(sourceList) && dstPorts.includes('80')
        && !desiredNatComments.has(String(row.comment || '').trim())
        && String(row.disabled || 'false') !== 'true') {
        await withTimeout(natMenu.set({ disabled: 'yes' }, idOf(row)), 10000, `nonaktifkan NAT isolir lama ${idOf(row)}`);
      }
    }
    let anchorBlockRows = await withTimeout(filterMenu.where('comment', 'BLOCK_ISOLIR').get(), 10000, 'baca block isolir lama');
    if (!anchorBlockRows.length) {
      anchorBlockRows = await withTimeout(filterMenu.where('comment', 'SICKAS ISOLIR BLOCK').get(), 10000, 'baca block isolir');
    }
    const oldBlockId = idOf(anchorBlockRows[0]);
    const installedRules = [];
    for (const sourceList of sourceLists) {
      const comments = commentsFor(sourceList);
      await ensureRule(filterMenu, comments.dnsUdp, {
        chain: 'forward', action: 'accept', protocol: 'udp', 'src-address-list': sourceList, 'dst-port': '53', disabled: 'no',
      }, oldBlockId);
      await ensureRule(filterMenu, comments.dnsTcp, {
        chain: 'forward', action: 'accept', protocol: 'tcp', 'src-address-list': sourceList, 'dst-port': '53', disabled: 'no',
      }, oldBlockId);
      await ensureRule(filterMenu, comments.redirectAllow, {
        chain: 'forward', action: 'accept', protocol: 'tcp', 'src-address-list': sourceList,
        'dst-address': redirectAddress, 'dst-port': redirectPort, disabled: 'no',
      }, oldBlockId);
      await ensureRule(filterMenu, comments.portal, {
        chain: 'forward', action: 'accept', protocol: 'tcp', 'src-address-list': sourceList,
        'dst-address-list': 'SICKAS-ISOLIR-PORTAL', 'dst-port': '80,443', disabled: 'no',
      }, oldBlockId);
      await ensureRule(natMenu, comments.redirectNat, {
        chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', 'src-address-list': sourceList,
        'dst-port': '80', 'to-addresses': redirectAddress, 'to-ports': redirectPort, disabled: 'no',
      }, natAnchorId);
      await ensureRule(natMenu, comments.redirectSnat, {
        chain: 'srcnat', action: 'masquerade', protocol: 'tcp', 'src-address-list': sourceList,
        'dst-address': redirectAddress, 'dst-port': redirectPort, disabled: 'no',
      });
      await ensureRule(filterMenu, comments.block, {
        chain: 'forward', action: 'drop', 'src-address-list': sourceList, disabled: 'no',
      }, oldBlockId);
      installedRules.push(comments);
    }

    await disableByComment(natMenu, 'ISOLIR_REDIRECT');
    await disableByComment(natMenu, 'Isolir By betacom');
    await disableByComment(filterMenu, 'BLOCK_ISOLIR');
    await disableByComment(filterMenu, 'BILLING_API_ISOLIR_DNS');
    await disableByComment(filterMenu, 'BILLING_API_ISOLIR_ALLOW');

    const hookResults = [];
    for (const pname of getDistinctIsolirProfilesForRouter(routerId)) {
      hookResults.push(await ensurePppProfileIsolirAddressListHook(pname, routerId, conn));
    }
    const okNames = hookResults.filter((h) => h.ok).map((h) => h.profile).join(', ');
    const bad = hookResults.filter((h) => !h.ok);
    const warn = bad.length
      ? ` Perhatian: ${bad.map((h) => `${h.profile} (${h.message})`).join('; ')}`
      : '';

    return {
      success: true,
      message: `Firewall isolir siap ke ${redirectAddress}:${redirectPort}. Profil PPPoE di-hook ke ${ISOLIR_ADDR_LIST}: ${okNames || '-'}.${warn}`,
      hooks: hookResults,
      rules: installedRules,
    };
  } catch (e) {
    logger.error('Error setupIsolirFirewall:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function manageStaticIp(data, routerId = null) {
  const { ip, name, limit, isolate } = data;
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // 1. Manage Simple Queue for Bandwidth
    const queueMenu = conn.client.menu('/queue/simple');
    const existingQueue = await queueMenu.where('target', `${ip}/32`).get();
    
    const queueData = {
      name: `CUST-${name}`,
      target: `${ip}/32`,
      'max-limit': limit || '5M/5M',
      comment: `Managed by Billing - ${name}`
    };

    if (existingQueue.length > 0) {
      await queueMenu.set(queueData, existingQueue[0]['.id']);
    } else {
      await queueMenu.add(queueData);
    }

    // 2. Manage Address List for Isolation
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const existingEntry = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();

    if (isolate) {
      if (existingEntry.length === 0) {
        await addrListMenu.add({ list: 'LIST_ISOLIR', address: ip, comment: name });
      }
    } else {
      if (existingEntry.length > 0) {
        await addrListMenu.remove(existingEntry[0]['.id']);
      }
    }

    return true;
  } catch (e) {
    logger.error('Error manageStaticIp:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

async function removeStaticIp(ip, routerId = null) {
  let conn = null;
  try {
    conn = await getConnection(routerId);
    
    // Remove Queue
    const queueMenu = conn.client.menu('/queue/simple');
    const queues = await queueMenu.where('target', `${ip}/32`).get();
    for (const q of queues) await queueMenu.remove(q['.id']);

    // Remove from Address List
    const addrListMenu = conn.client.menu('/ip/firewall/address-list');
    const entries = await addrListMenu.where('address', ip).where('list', 'LIST_ISOLIR').get();
    for (const e of entries) await addrListMenu.remove(e['.id']);

    return true;
  } catch (e) {
    logger.error('Error removeStaticIp:', e);
    throw e;
  } finally {
    if (conn && conn.api) await conn.api.close();
  }
}

module.exports = {
  // Fixed, read-only path and server-side query: never accept a menu from chat/log text.
  // RouterOS API equality on topics misses multi-topic rows. Read the bounded memory log;
  // the watchdog filters account/management failures and stores only fingerprints.
  getSecurityLoginLogs: (routerId) => getMenuRowsViaStableConnection(routerId, '/log', ['.id','time','topics','message'], { timeoutMs:7000, label:'security-login-logs' }),
  normalizeRouterId,
  isRouterNotFoundError,
  checkConnection,
  getConnection,
  getPppoeProfiles,
  getPppoeUsers,
  syncPppoeMonitoringState,
  getPppoeCustomerSnapshot,
  buildPppoeCustomerSnapshot,
  setPppoeProfile,
  getPppoeSecrets,
  getInterfaces,
  getInterfaceTraffic,
  getPppoeCustomerSync,
  addPppoeSecret,
  updatePppoeSecret,
  deletePppoeSecret,
  getHotspotUsers,
  addHotspotUser,
  updateHotspotUser,
  deleteHotspotUser,
  getHotspotUsersByNames,
  getHotspotIpBindings,
  updateHotspotIpBinding,
  setHotspotBindingCustomerAccess,
  ensureHotspotBindingCustomer,
  ensureDhcpLeaseCustomer,
    getHotspotProfiles,
    getPppoeActive,
    getHotspotActive,
    getMonitoringSnapshot,
    getMonitoringSummary,
  addPppoeProfile,
  updatePppoeProfile,
  deletePppoeProfile,
  getHotspotUserProfiles,
  addHotspotUserProfile,
  updateHotspotUserProfile,
  deleteHotspotUserProfile,
  getBackup,
  kickPppoeUser,
  kickHotspotUser,
  getSystemResource,
  getSystemScripts,
  getAllRouters,
  getRouterById,
  createRouter,
  updateRouter,
  deleteRouter,
  setupIsolirFirewall,
  ensurePppProfileIsolirAddressListHook,
  reconcilePppoeIsolationCustomers,
  reconcileActivePppoeIsolationAddresses,
  generateIsolirPortalScript,
  manageStaticIp,
  removeStaticIp
};
