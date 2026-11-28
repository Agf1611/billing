const axios = require('axios');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const customerDevice = require('./customerDeviceService');
const { parseRouterDurationSeconds } = require('./mikhmonVoucherService');

function isEnabled(value) {
  if (value === true || value === 1) return true;
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function normalizePath(value, fallback) {
  const raw = String(value || fallback || '').trim();
  if (!raw) return '';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

function joinUrl(baseUrl, endpointPath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  return `${base}${normalizePath(endpointPath, '')}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientRadiusFailure(error) {
  const status = Number(error?.response?.status || error?.status || 0);
  if (status) return status === 408 || status === 425 || status === 429 || status >= 500;
  const code = String(error?.code || '').toUpperCase();
  return !error?.response || [
    'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH',
    'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT'
  ].includes(code);
}

async function postRadiusWithRetry(url, payload, config, operationLabel) {
  const maxAttempts = 3;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await axios.post(url, payload, {
        timeout: config.timeoutMs,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {})
        },
        validateStatus: () => true
      });
      if (response.status < 200 || response.status >= 300 || response.data?.success === false) {
        const error = new Error(`${operationLabel} gagal HTTP ${response.status}: ${String(response.data?.message || '').slice(0, 200)}`);
        error.status = response.status;
        error.response = response;
        throw error;
      }
      return { response, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientRadiusFailure(error)) {
        lastError.radiusAttempts = attempt;
        break;
      }
      // Jeda pendek menjaga operasi tetap responsif, tetapi memberi bridge waktu
      // pulih dari restart, koneksi putus sesaat, atau antrean HTTP sementara.
      await sleep(250 * (2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

function getRadiusConfig() {
  const settings = getSettingsWithCache();
  return {
    enabled: isEnabled(settings.freeradius_enabled),
    baseUrl: String(settings.freeradius_bridge_url || '').trim(),
    standbyBaseUrl: String(settings.freeradius_standby_url || process.env.FREERADIUS_STANDBY_URL || '').trim(),
    apiKey: String(settings.freeradius_api_key || '').trim(),
    healthPath: normalizePath(settings.freeradius_health_path, '/health'),
    syncPath: normalizePath(settings.freeradius_sync_path, '/api/customers/sync'),
    voucherSyncPath: normalizePath(settings.freeradius_voucher_sync_path, '/api/vouchers/sync'),
    voucherListPath: normalizePath(settings.freeradius_voucher_list_path, '/api/vouchers'),
    workspacePath: normalizePath(settings.freeradius_workspace_path, '/api/workspace'),
    inventoryPath: '/api/inventory/snapshot',
    timeoutMs: Math.max(1500, Math.min(30000, Number(settings.freeradius_timeout_ms || 7000) || 7000))
  };
}

async function publishRadiusInventorySnapshot(rows = []) {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) return { skipped: true };
  const settings = getSettingsWithCache();
  const source = `sickas-${String(process.env.PORT || settings.server_port || 'app')}`;
  const payload = {
    scope: `billing:${source}`,
    items: (Array.isArray(rows) ? rows : []).map((row) => ({ username: String(row?.username || '').trim() })).filter((row) => row.username)
  };
  const { response } = await postRadiusWithRetry(
    joinUrl(config.baseUrl, config.inventoryPath), payload, config, 'Publikasi stok billing'
  );
  return response.data;
}

function isRadiusCustomer(customer) {
  return ['pppoe_radius', 'radius'].includes(String(customer?.connection_type || '').trim().toLowerCase());
}

function recordSyncEvent({ customerId = null, provider, action, status, externalKey = '', message = '', payload = {} }) {
  try {
    return db.prepare(`
      INSERT INTO network_sync_events (customer_id, provider, action, status, external_key, message, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(customerId || 0) || null,
      String(provider || 'unknown'),
      String(action || 'sync'),
      String(status || 'unknown'),
      String(externalKey || ''),
      String(message || '').slice(0, 1000),
      JSON.stringify(payload && typeof payload === 'object' ? payload : {})
    );
  } catch (error) {
    logger.warn(`[NetworkIntegration] Gagal menulis jurnal: ${error.message}`);
    return null;
  }
}

function buildRadiusPayload(customer, action) {
  const settings = getSettingsWithCache();
  const profile = String(
    customer.speed_boost_profile ||
    customer.normal_pppoe_profile ||
    customer.package_pppoe_profile ||
    customer.package_name ||
    'default'
  ).trim();
  const active = String(customer.status || 'active').toLowerCase() === 'active';
  return {
    action,
    source: `sickas-${String(process.env.PORT || settings.server_port || 'app')}`,
    customer: {
      id: Number(customer.id),
      code: String(customer.customer_code || ''),
      name: String(customer.name || ''),
      username: String(customer.pppoe_username || '').trim(),
      password: String(customer.pppoe_password || '').trim(),
      phone: String(customer.phone || ''),
      status: String(customer.status || ''),
      enabled: active,
      profile,
      package: String(customer.package_name || ''),
      router_id: Number(customer.router_id || 0) || null
    }
  };
}

async function checkRadiusHealth() {
  const config = getRadiusConfig();
  if (!config.enabled) return { status: 'disabled', message: 'FreeRADIUS bridge nonaktif' };
  if (!config.baseUrl) return { status: 'not_configured', message: 'URL FreeRADIUS bridge belum diisi' };
  try {
    const response = await axios.get(joinUrl(config.baseUrl, config.healthPath), {
      timeout: config.timeoutMs,
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {},
      validateStatus: () => true
    });
    const ok = response.status >= 200 && response.status < 300;
    return {
      status: ok ? 'online' : 'offline',
      message: ok ? `FreeRADIUS bridge merespons (${response.status})` : `FreeRADIUS bridge HTTP ${response.status}`
    };
  } catch (error) {
    return { status: 'offline', message: `FreeRADIUS bridge tidak terhubung: ${error.message}` };
  }
}

async function syncRadiusCustomer(customer, action = 'sync') {
  if (!customer || !Number(customer.id)) throw new Error('Data pelanggan tidak valid');
  if (!isRadiusCustomer(customer)) return { ok: true, skipped: true, message: 'not-radius-customer' };
  const config = getRadiusConfig();
  const username = String(customer.pppoe_username || '').trim();
  if (!username) throw new Error('Username RADIUS/PPPoE pelanggan belum diisi');
  if (!config.enabled || !config.baseUrl) {
    const message = !config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi';
    recordSyncEvent({ customerId: customer.id, provider: 'freeradius', action, status: 'skipped', externalKey: username, message });
    return { ok: false, skipped: true, message };
  }

  const payload = buildRadiusPayload(customer, action);
  try {
    const response = await axios.post(joinUrl(config.baseUrl, config.syncPath), payload, {
      timeout: config.timeoutMs,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {})
      },
      validateStatus: () => true
    });
    if (response.status < 200 || response.status >= 300 || response.data?.success === false) {
      throw new Error(`HTTP ${response.status}: ${JSON.stringify(response.data || {}).slice(0, 300)}`);
    }
    recordSyncEvent({ customerId: customer.id, provider: 'freeradius', action, status: 'success', externalKey: username, message: `HTTP ${response.status}` });
    return { ok: true, status: response.status, data: response.data };
  } catch (error) {
    recordSyncEvent({ customerId: customer.id, provider: 'freeradius', action, status: 'failed', externalKey: username, message: error.message });
    throw error;
  }
}

async function syncRadiusVoucher(voucher, action = 'sync') {
  const native = require('./nativeHotspotVoucherService');
  if (native.shouldProvision(voucher, action)) {
    const result = await native.provision(voucher);
    recordSyncEvent({ provider: 'mikrotik-native', action: 'voucher_sync', status: 'success',
      externalKey: String(voucher.username || voucher.name), message: `x86 router ${result.routerId}` });
    return result;
  }
  if (await native.findManaged(String(voucher?.username || voucher?.name || '').trim())) {
    if (action === 'delete' || voucher.enabled === false) await native.setEnabled(String(voucher.username || voucher.name), false);
    return { ok: true, provider: 'mikrotik-native', alreadyExists: true, routerId: native.nativeRouterId() };
  }
  const config = getRadiusConfig();
  const username = String(voucher?.username || voucher?.name || '').trim();
  const password = String(voucher?.password || '').trim();
  const profile = String(voucher?.profile || 'default').trim();
  if (!username) throw new Error('Kode voucher RADIUS wajib diisi');
  if (action !== 'delete' && !password) throw new Error('Password voucher RADIUS wajib diisi');
  if (!config.enabled || !config.baseUrl) {
    return { ok: false, skipped: true, message: !config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi' };
  }

  const settings = getSettingsWithCache();
  const source = `sickas-${String(process.env.PORT || settings.server_port || 'app')}`;
  const requestId = String(voucher?.requestId || voucher?.request_id || '').trim().slice(0, 128);
  const payload = {
    ...(requestId ? { request_id: requestId } : {}),
    action,
    source,
    voucher: {
      username,
      password,
      profile,
      validity: String(voucher?.validity || '').trim(),
      validity_seconds: parseRouterDurationSeconds(voucher?.validity),
      unlimited: voucher?.unlimited === true,
      simultaneous_use: Math.max(1, Math.min(50, Number(voucher?.simultaneousUse || voucher?.simultaneous_use || 1) || 1)),
      origin: String(voucher?.origin || 'billing').trim().slice(0, 32) || 'billing',
      enabled: voucher?.enabled !== false
    }
  };
  try {
    const { response, attempts } = await postRadiusWithRetry(
      joinUrl(config.baseUrl, config.voucherSyncPath),
      payload,
      config,
      'Sinkron voucher RADIUS'
    );
    recordSyncEvent({
      provider: 'freeradius',
      action: `voucher_${action}`,
      status: 'success',
      externalKey: username,
      message: `HTTP ${response.status}; percobaan ${attempts}`,
      payload: { profile, validity: payload.voucher.validity, origin: payload.voucher.origin, requestId }
    });
    return { ok: true, status: response.status, data: response.data, attempts };
  } catch (error) {
    recordSyncEvent({
      provider: 'freeradius',
      action: `voucher_${action}`,
      status: 'failed',
      externalKey: username,
      message: `${error.message}; percobaan ${Number(error.radiusAttempts || 1)}`,
      payload: { profile, validity: payload.voucher.validity, origin: payload.voucher.origin, requestId }
    });
    throw error;
  }
}

async function listRadiusVouchers(params = {}) {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) {
    throw new Error(!config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi');
  }
  const response = await axios.get(joinUrl(config.baseUrl, config.voucherListPath), {
    timeout: config.timeoutMs,
    params: {
      search: String(params.search || '').trim(),
      status: String(params.status || '').trim(),
      profile: String(params.profile || '').trim(),
      source: String(params.source || '').trim(),
      limit: Math.max(1, Math.min(200, Number(params.limit || 100) || 100)),
      offset: Math.max(0, Number(params.offset || 0) || 0)
    },
    headers: {
      Accept: 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {})
    },
    validateStatus: () => true
  });
  if (response.status < 200 || response.status >= 300 || response.data?.success === false) {
    throw new Error(`Daftar voucher RADIUS gagal HTTP ${response.status}: ${String(response.data?.message || '').slice(0, 200)}`);
  }
  return response.data;
}

async function getRadiusVoucherUsage(after = '') {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) return { success:true, items:[], next:null, skipped:true };
  const source = `sickas-${String(process.env.PORT || getSettingsWithCache().server_port || 'app')}`;
  const response = await axios.get(joinUrl(config.baseUrl, '/api/vouchers/usage'), {
    timeout:config.timeoutMs, params:{source,after},
    headers:{Accept:'application/json',...(config.apiKey?{Authorization:`Bearer ${config.apiKey}`,'x-api-key':config.apiKey}:{})}
  });
  if (response.data?.success !== true || !Array.isArray(response.data.items)) throw Error('Data pemakaian RADIUS tidak valid');
  return response.data;
}

async function getRadiusWorkspace(params = {}) {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) {
    throw new Error(!config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi');
  }
  const endpoint = params.cleanup ? '/api/vouchers/cleanup' : config.workspacePath;
  const response = await axios.get(joinUrl(config.baseUrl, endpoint), {
    timeout: config.timeoutMs,
    params: {
      days: params.days,
      profile: params.profile
    },
    headers: {
      Accept: 'application/json',
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {})
    },
    validateStatus: () => true
  });
  if (response.status < 200 || response.status >= 300 || response.data?.success === false) {
    throw new Error(`Koneksi RADIUS gagal HTTP ${response.status}: ${String(response.data?.message || '').slice(0, 200)}`);
  }
  return response.data;
}

async function radiusOperationRequest(method, endpoint, payload = null, baseUrlOverride = '') {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) {
    throw new Error(!config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi');
  }
  const response = await axios({
    method,
    url: joinUrl(baseUrlOverride || config.baseUrl, endpoint),
    timeout: Math.max(config.timeoutMs, 15000),
    data: payload,
    headers: {
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}`, 'x-api-key': config.apiKey } : {})
    },
    validateStatus: () => true
  });
  if (response.status < 200 || response.status >= 300 || response.data?.success === false) {
    throw new Error(`Operasi RADIUS gagal HTTP ${response.status}: ${String(response.data?.message || '').slice(0, 240)}`);
  }
  return response.data;
}

async function getRadiusOperations() {
  const config = getRadiusConfig();
  const primary = await radiusOperationRequest('get', '/api/operations/status');
  let standby = null;
  if (config.standbyBaseUrl && config.standbyBaseUrl.replace(/\/+$/, '') !== config.baseUrl.replace(/\/+$/, '')) {
    try {
      standby = await radiusOperationRequest('get', '/api/operations/status', null, config.standbyBaseUrl);
    } catch (error) {
      standby = { success: false, error: error.message, writable: false, replication: { status: 'offline' } };
    }
  }
  return { ...primary, primary, standby };
}

function createRadiusBackup({ label = 'manual', actor = 'billing-admin' } = {}) {
  return radiusOperationRequest('post', '/api/operations/backup', { label, actor });
}

function restoreRadiusBackup({ filename, confirmation, actor = 'billing-admin' } = {}) {
  return radiusOperationRequest('post', '/api/operations/restore', { filename, confirmation, actor });
}

async function setRadiusVoucherEnabled(username, enabled, actor = 'billing-admin') {
  const native = require('./nativeHotspotVoucherService');
  if (native.nativeRouterId()) {
    const result = await native.setEnabled(String(username || '').trim(), Boolean(enabled));
    if (result) return result;
  }
  return radiusOperationRequest('post', '/api/vouchers/state', {
    username: String(username || '').trim(), enabled: Boolean(enabled), actor
  });
}

function getLocalRadiusVouchers(username = '') {
  const requestedUsername = String(username || '').trim();
  const where = requestedUsername ? 'AND v.code = ?' : '';
  return db.prepare(`
    SELECT v.code AS username, v.password, v.profile_name AS profile, b.validity
    FROM vouchers v
    JOIN voucher_batches b ON b.id = v.batch_id
    WHERE v.status IN ('created', 'printed', 'sold') ${where}
    ORDER BY v.id
  `).all(...(requestedUsername ? [requestedUsername] : []));
}

function planRadiusVoucherReconciliation(localRows = [], remoteRows = [], source = '') {
  const expectedSource = String(source || '').trim();
  const remoteByUsername = new Map((Array.isArray(remoteRows) ? remoteRows : []).map((row) => [
    String(row?.username || '').trim().toLowerCase(),
    row
  ]));
  const candidates = [];
  const conflicts = [];
  let matched = 0;
  for (const local of Array.isArray(localRows) ? localRows : []) {
    const username = String(local?.username || '').trim();
    if (!username) continue;
    const remote = remoteByUsername.get(username.toLowerCase());
    if (!remote) {
      candidates.push({ ...local, reconcileReason: 'missing' });
      continue;
    }
    const remoteSource = String(remote.source || '').trim();
    if (expectedSource && remoteSource && remoteSource !== expectedSource) {
      conflicts.push({ username, source: remoteSource });
      continue;
    }
    const expectedSeconds = parseRouterDurationSeconds(local.validity);
    const sameProfile = String(remote.profile || '').trim().toLowerCase() === String(local.profile || '').trim().toLowerCase();
    const sameValidity = Number(remote.validity_seconds || 0) === expectedSeconds;
    const enabled = remote.enabled === true || Number(remote.enabled) === 1 || String(remote.enabled).toLowerCase() === 'true';
    if (!sameProfile || !sameValidity || !enabled) {
      candidates.push({ ...local, reconcileReason: 'mismatch' });
    } else {
      matched += 1;
    }
  }
  return { candidates, conflicts, matched };
}

async function reconcileLocalRadiusVouchers({ concurrency = 4 } = {}) {
  const config = getRadiusConfig();
  if (!config.enabled || !config.baseUrl) {
    return { skipped: true, message: !config.enabled ? 'FreeRADIUS bridge nonaktif' : 'URL FreeRADIUS bridge belum diisi' };
  }
  const settings = getSettingsWithCache();
  const source = `sickas-${String(process.env.PORT || settings.server_port || 'app')}`;
  const localRows = getLocalRadiusVouchers();
  await publishRadiusInventorySnapshot(localRows);
  const remoteRows = [];
  let offset = 0;
  let page;
  do {
    page = await listRadiusVouchers({ limit: 200, offset });
    remoteRows.push(...(Array.isArray(page?.items) ? page.items : []));
    offset += 200;
  } while (offset < Math.min(100000, Number(page?.total_filtered || 0)));

  const plan = planRadiusVoucherReconciliation(localRows, remoteRows, source);
  let cursor = 0;
  let synced = 0;
  const failures = [];
  async function worker() {
    while (cursor < plan.candidates.length) {
      const voucher = plan.candidates[cursor++];
      try {
        await syncRadiusVoucher(voucher);
        synced += 1;
      } catch (error) {
        failures.push({ username: voucher.username, message: error.message });
      }
    }
  }
  await Promise.all(Array.from({
    length: Math.min(Math.max(1, Number(concurrency) || 1), plan.candidates.length || 1)
  }, worker));
  return {
    totalLocal: localRows.length,
    totalRemote: remoteRows.length,
    matched: plan.matched,
    missingOrMismatched: plan.candidates.length,
    conflicts: plan.conflicts,
    synced,
    failed: failures.length,
    failures
  };
}

let radiusReconciliationTimer = null;
let radiusReconciliationRunning = false;

function startRadiusReconciliationWorker({ startDelayMs = 90000, intervalMs = 15 * 60 * 1000 } = {}) {
  if (radiusReconciliationTimer) return false;
  const run = async () => {
    if (radiusReconciliationRunning) return;
    radiusReconciliationRunning = true;
    try {
      const result = await reconcileLocalRadiusVouchers({ concurrency: 4 });
      if (!result?.skipped && (result.synced || result.failed || result.conflicts?.length)) {
        logger.info(`[RADIUS] Rekonsiliasi voucher: synced=${result.synced}, failed=${result.failed}, conflicts=${result.conflicts.length}`);
      }
    } catch (error) {
      logger.warn(`[RADIUS] Rekonsiliasi voucher tertunda: ${error.message}`);
    } finally {
      radiusReconciliationRunning = false;
    }
  };
  const initialTimer = setTimeout(() => {
    run();
    radiusReconciliationTimer = setInterval(run, Math.max(5 * 60 * 1000, Number(intervalMs) || 0));
    radiusReconciliationTimer.unref?.();
  }, Math.max(5000, Number(startDelayMs) || 0));
  initialTimer.unref?.();
  radiusReconciliationTimer = initialTimer;
  return true;
}

function inferMikrotikVoucherValidity(user, profile = {}) {
  const direct = String(user?.['limit-uptime'] || '').trim();
  if (parseRouterDurationSeconds(direct) > 0) return direct;
  const sessionTimeout = String(profile?.['session-timeout'] || profile?.sessionTimeout || '').trim();
  if (parseRouterDurationSeconds(sessionTimeout) > 0) return sessionTimeout;
  const onLogin = String(profile?.['on-login'] || profile?.onLogin || '');
  const metadata = onLogin.match(/",rem,.*?,(.*?),(.*?),.*?"/);
  const metadataValidity = String(metadata?.[1] || '').trim();
  if (parseRouterDurationSeconds(metadataValidity) > 0) return metadataValidity;
  const profileName = String(user?.profile || profile?.name || '').trim().toLowerCase().replace(/\s+/g, '');
  const namedDuration = profileName.match(/^(\d+)(jam|hari|bulan)$/);
  if (!namedDuration) return '';
  const amount = Number(namedDuration[1]);
  if (namedDuration[2] === 'jam') return `${amount}h`;
  if (namedDuration[2] === 'hari') return `${amount}d`;
  return `${amount * 30}d`;
}

function normalizeMikrotikVoucher(user, router, profile = {}, options = {}) {
  const username = String(user?.name || '').trim();
  const password = String(user?.password || '').trim();
  if (!username || !password) return null;
  const validity = inferMikrotikVoucherValidity(user, profile);
  const unlimited = !validity && options.allowUnlimited === true;
  if (!validity && !unlimited) return null;
  const disabled = ['true', 'yes', '1'].includes(String(user?.disabled || '').trim().toLowerCase());
  return {
    username,
    password,
    profile: String(user?.profile || 'default').trim() || 'default',
    validity: unlimited ? 'unlimited' : validity,
    unlimited,
    simultaneousUse: Math.max(1, Math.min(50, Number(profile?.['shared-users'] || 1) || 1)),
    origin: 'mikrotik-profile-import',
    enabled: !disabled,
    routerId: Number(router?.id || 0) || null,
    routerName: String(router?.name || router?.host || `Router ${router?.id || ''}`).trim(),
    routerHost: String(router?.host || '').trim()
  };
}

function buildMikrotikVoucherImportPlan(routerSnapshots = [], options = {}) {
  const selectedProfiles = new Set((Array.isArray(options.profileNames) ? options.profileNames : [])
    .map((name) => String(name || '').trim().toLowerCase()).filter(Boolean));
  const unique = new Map();
  const conflicts = new Map();
  const skipped = [];
  let usersFound = 0;

  for (const snapshot of routerSnapshots) {
    const router = snapshot?.router || {};
    const profiles = new Map((Array.isArray(snapshot?.profiles) ? snapshot.profiles : [])
      .map((profile) => [String(profile?.name || '').trim().toLowerCase(), profile]));
    for (const user of Array.isArray(snapshot?.users) ? snapshot.users : []) {
      const profileKey = String(user?.profile || '').trim().toLowerCase();
      if (selectedProfiles.size && !selectedProfiles.has(profileKey)) continue;
      usersFound += 1;
      const voucher = normalizeMikrotikVoucher(user, router, profiles.get(profileKey) || {}, {
        allowUnlimited: selectedProfiles.has(profileKey)
      });
      if (!voucher) {
        const missingCredential = !String(user?.name || '').trim() || !String(user?.password || '').trim();
        skipped.push({
          username: String(user?.name || '').trim() || '-',
          router: String(router?.name || router?.host || router?.id || '-'),
          reason: missingCredential ? 'Kode atau password kosong' : 'Durasi voucher tidak ditemukan'
        });
        continue;
      }
      const key = voucher.username.toLowerCase();
      const existing = unique.get(key);
      if (!existing) {
        unique.set(key, { ...voucher, routers: [voucher.routerName] });
        continue;
      }
      const sameCredential = existing.password === voucher.password
        && existing.profile === voucher.profile
        && existing.validity === voucher.validity
        && existing.simultaneousUse === voucher.simultaneousUse
        && existing.enabled === voucher.enabled;
      if (sameCredential) {
        if (!existing.routers.includes(voucher.routerName)) existing.routers.push(voucher.routerName);
        continue;
      }
      const conflict = conflicts.get(key) || {
        username: voucher.username,
        routers: Array.from(new Set([...(existing.routers || []), voucher.routerName])),
        fields: []
      };
      if (existing.password !== voucher.password) conflict.fields.push('password');
      if (existing.profile !== voucher.profile) conflict.fields.push('profile');
      if (existing.validity !== voucher.validity) conflict.fields.push('validity');
      if (existing.simultaneousUse !== voucher.simultaneousUse) conflict.fields.push('shared-users');
      if (existing.enabled !== voucher.enabled) conflict.fields.push('status');
      conflict.routers = Array.from(new Set([...conflict.routers, voucher.routerName]));
      conflict.fields = Array.from(new Set(conflict.fields));
      conflicts.set(key, conflict);
    }
  }

  for (const key of conflicts.keys()) unique.delete(key);
  return {
    usersFound,
    vouchers: Array.from(unique.values()),
    conflicts: Array.from(conflicts.values()),
    skipped
  };
}

async function previewMikrotikRadiusVouchers({ profileNames = [] } = {}) {
  const mikrotikService = require('./mikrotikService');
  const routers = mikrotikService.getAllRouters()
    .filter((router) => Number(router?.is_active ?? 1) !== 0);
  const snapshots = await Promise.all(routers.map(async (router) => {
    try {
      const [users, profiles] = await Promise.all([
        mikrotikService.getHotspotUsers(router.id, { bypassCache: true, strict: true }),
        mikrotikService.getHotspotUserProfiles(router.id)
      ]);
      return { router, users, profiles, error: '' };
    } catch (error) {
      return { router, users: [], profiles: [], error: error.message };
    }
  }));
  const plan = buildMikrotikVoucherImportPlan(snapshots, { profileNames });
  return {
    ...plan,
    routersScanned: snapshots.filter((snapshot) => !snapshot.error).length,
    routersTotal: routers.length,
    routerResults: snapshots.map((snapshot) => ({
      id: snapshot.router.id,
      name: snapshot.router.name,
      host: snapshot.router.host,
      users: snapshot.users.length,
      error: snapshot.error
    }))
  };
}

async function syncMikrotikRadiusVouchers({ concurrency = 6, profileNames = [] } = {}) {
  const preview = await previewMikrotikRadiusVouchers({ profileNames });
  const existingUsernames = new Set();
  let offset = 0;
  let page;
  do {
    page = await listRadiusVouchers({ limit: 200, offset });
    for (const item of Array.isArray(page?.items) ? page.items : []) {
      existingUsernames.add(String(item?.username || '').trim().toLowerCase());
    }
    offset += 200;
  } while (offset < Number(page?.total_filtered || 0));
  const candidates = preview.vouchers.filter((voucher) => !existingUsernames.has(voucher.username.toLowerCase()));
  const alreadyPresent = preview.vouchers.length - candidates.length;
  let cursor = 0;
  let synced = 0;
  let skipped = 0;
  const failures = [];
  async function worker() {
    while (cursor < candidates.length) {
      const voucher = candidates[cursor++];
      try {
        const result = await syncRadiusVoucher(voucher);
        if (result?.skipped) skipped += 1;
        else synced += 1;
      } catch (error) {
        failures.push({ username: voucher.username, message: error.message });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, Number(concurrency) || 1), candidates.length || 1) }, worker));
  return {
    ...preview,
    discovered: preview.vouchers.length,
    alreadyPresent,
    total: candidates.length,
    synced,
    syncSkipped: skipped,
    failed: failures.length,
    failures
  };
}

async function syncLocalRadiusVouchers({ username = '', concurrency = 8 } = {}) {
  const rows = getLocalRadiusVouchers(username);
  let cursor = 0;
  let synced = 0;
  const failures = [];
  async function worker() {
    while (cursor < rows.length) {
      const row = rows[cursor++];
      try {
        await syncRadiusVoucher(row);
        synced += 1;
      } catch (error) {
        failures.push({ username: row.username, message: error.message });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, Number(concurrency) || 1), rows.length || 1) }, worker));
  return { total: rows.length, synced, failed: failures.length, failures };
}

async function syncGenieAcsCustomer(customer, action = 'refresh') {
  if (!customer || !Number(customer.id)) throw new Error('Data pelanggan tidak valid');
  const token = String(customer.genieacs_tag || customer.pppoe_username || '').trim();
  if (!token) return { ok: false, skipped: true, message: 'Tag ONU/PPPoE belum diisi' };
  try {
    const refresh = await customerDevice.requestDeviceRefresh(token, { timeoutMs: 7000 });
    if (!refresh.ok) throw new Error(refresh.message || 'Perangkat GenieACS tidak ditemukan');
    const data = await customerDevice.getCustomerDeviceData(token, { timeoutMs: 7000 });
    const meaningful = customerDevice.hasMeaningfulDeviceData(data);
    const message = meaningful ? 'Perangkat ditemukan dan refresh dikirim' : 'Refresh dikirim, data perangkat belum lengkap';
    recordSyncEvent({ customerId: customer.id, provider: 'genieacs', action, status: meaningful ? 'success' : 'warning', externalKey: refresh.deviceId || token, message });
    return { ok: true, deviceId: refresh.deviceId, data, message };
  } catch (error) {
    recordSyncEvent({ customerId: customer.id, provider: 'genieacs', action, status: 'failed', externalKey: token, message: error.message });
    throw error;
  }
}

let acsRecoveryPending = null;
let acsRecoveryCheckedAt = 0;
function reconcileAcsRecovery() {
  if (acsRecoveryPending) return acsRecoveryPending;
  if (Date.now() - acsRecoveryCheckedAt < 60000) return Promise.resolve({ skipped: true });
  acsRecoveryPending = (async () => {
    const pending = db.prepare(`SELECT DISTINCT n.customer_id FROM network_sync_events n
      WHERE n.provider='genieacs' AND n.status='failed' AND n.customer_id IS NOT NULL
        AND datetime(n.created_at)>=datetime('now','-7 days')
        AND NOT EXISTS (SELECT 1 FROM network_sync_events s WHERE s.customer_id=n.customer_id
          AND s.provider='genieacs' AND s.status='success' AND s.id>n.id)
      UNION SELECT customer_id FROM operational_exceptions
      WHERE source_type='genieacs' AND status IN ('open','acknowledged') AND customer_id IS NOT NULL`).all();
    if (!pending.length) return { checked: 0, recovered: 0 };
    const catalog = await customerDevice.listAllDevices(2000, { profile: 'summary', forceRefresh: true, timeoutMs: 10000 });
    if (!catalog.ok || catalog.stale) return { skipped: true, message: 'ACS belum dapat diverifikasi.' };
    const customers = db.prepare("SELECT * FROM customers WHERE COALESCE(customer_type,'existing')<>'survey'").all();
    const report = require('./acsReconciliationService').buildReconciliationReport(customers, catalog.devices);
    const devices = new Map(catalog.devices.map(d => [d._id, d]));
    const ids = new Set(pending.map(row => Number(row.customer_id)));
    let recovered = 0;
    for (const match of report.rows) {
      if (!ids.has(match.customerId) || match.status !== 'unique') continue;
      const device = devices.get(match.deviceId);
      const informedAt = Date.parse(device?._lastInform || '');
      if (!Number.isFinite(informedAt) || Date.now()-informedAt > 30*60*1000 || informedAt > Date.now()+60000) continue;
      const failure = db.prepare("SELECT * FROM network_sync_events WHERE customer_id=? AND provider='genieacs' AND status='failed' ORDER BY datetime(created_at) DESC,id DESC LIMIT 1").get(match.customerId);
      const issue = db.prepare("SELECT * FROM operational_exceptions WHERE dedupe_key=? AND status IN ('open','acknowledged')").get(`acs-refresh:${match.customerId}`);
      const failedAt = Math.max(Date.parse((failure?.created_at || '1970-01-01').replace(' ','T')+'Z') || 0, Date.parse((issue?.last_seen_at || '1970-01-01').replace(' ','T')+'Z') || 0);
      if (informedAt <= failedAt) continue;
      const success = db.prepare("SELECT id FROM network_sync_events WHERE customer_id=? AND provider='genieacs' AND status='success' AND id>? LIMIT 1").get(match.customerId, failure?.id || 0);
      const message = 'Identitas modem cocok secara unik dan ACS menerima inform baru setelah kegagalan. Status pemantauan pulih; bukan bukti perintah lama dijalankan ulang.';
      db.transaction(() => {
        if (failure && !success) recordSyncEvent({customerId:match.customerId,provider:'genieacs',action:'acs_recovery',status:'success',externalKey:match.deviceId,message,payload:{lastInform:device._lastInform,failedEventId:failure.id}});
        if (issue) db.prepare("UPDATE operational_exceptions SET status='resolved',resolved_at=CURRENT_TIMESTAMP,resolved_by='Verifikasi ACS',resolution_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('open','acknowledged')").run(message,issue.id);
      })();
      if ((failure && !success) || issue) recovered++;
    }
    return { checked: pending.length, recovered };
  })().catch(error => { logger.warn(`[ACSRecovery] ${error.message}`); return { skipped: true }; })
    .finally(() => { acsRecoveryCheckedAt = Date.now(); acsRecoveryPending = null; });
  return acsRecoveryPending;
}

function getRecentFailures(limit = 10) {
  try {
    return db.prepare(`
      SELECT n.*, c.name AS customer_name, c.customer_code
      FROM network_sync_events n
      LEFT JOIN customers c ON c.id = n.customer_id
      WHERE n.status = 'failed'
        AND datetime(n.created_at) >= datetime('now', '-7 days')
        AND NOT EXISTS (
          SELECT 1 FROM network_sync_events newer
          WHERE newer.provider=n.provider
            AND COALESCE(newer.customer_id,0)=COALESCE(n.customer_id,0)
            AND (n.customer_id IS NOT NULL OR newer.external_key=n.external_key)
            AND (n.provider='genieacs' OR (newer.action=n.action AND newer.external_key=n.external_key))
            AND newer.status IN ('success','failed')
            AND (datetime(newer.created_at)>datetime(n.created_at)
              OR (datetime(newer.created_at)=datetime(n.created_at) AND newer.id>n.id))
        )
      ORDER BY datetime(n.created_at) DESC, n.id DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(50, Number(limit || 10) || 10)));
  } catch (_) {
    return [];
  }
}

module.exports = {
  reconcileAcsRecovery,
  getRadiusConfig,
  parseRouterDurationSeconds,
  isRadiusCustomer,
  checkRadiusHealth,
  syncRadiusCustomer,
  syncRadiusVoucher,
  listRadiusVouchers,
  getRadiusVoucherUsage,
  getRadiusWorkspace,
  getRadiusOperations,
  createRadiusBackup,
  restoreRadiusBackup,
  setRadiusVoucherEnabled,
  getLocalRadiusVouchers,
  publishRadiusInventorySnapshot,
  syncLocalRadiusVouchers,
  planRadiusVoucherReconciliation,
  reconcileLocalRadiusVouchers,
  startRadiusReconciliationWorker,
  inferMikrotikVoucherValidity,
  normalizeMikrotikVoucher,
  buildMikrotikVoucherImportPlan,
  previewMikrotikRadiusVouchers,
  syncMikrotikRadiusVouchers,
  syncGenieAcsCustomer,
  recordSyncEvent,
  isTransientRadiusFailure,
  getRecentFailures
};
