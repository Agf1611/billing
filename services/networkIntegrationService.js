const axios = require('axios');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const customerDevice = require('./customerDeviceService');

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

function getRadiusConfig() {
  const settings = getSettingsWithCache();
  return {
    enabled: isEnabled(settings.freeradius_enabled),
    baseUrl: String(settings.freeradius_bridge_url || '').trim(),
    apiKey: String(settings.freeradius_api_key || '').trim(),
    healthPath: normalizePath(settings.freeradius_health_path, '/health'),
    syncPath: normalizePath(settings.freeradius_sync_path, '/api/customers/sync'),
    timeoutMs: Math.max(1500, Math.min(30000, Number(settings.freeradius_timeout_ms || 7000) || 7000))
  };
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
    customer: {
      id: Number(customer.id),
      code: String(customer.customer_code || ''),
      name: String(customer.name || ''),
      username: String(customer.pppoe_username || '').trim(),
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

function getRecentFailures(limit = 10) {
  try {
    return db.prepare(`
      SELECT n.*, c.name AS customer_name, c.customer_code
      FROM network_sync_events n
      LEFT JOIN customers c ON c.id = n.customer_id
      WHERE n.status = 'failed'
        AND datetime(n.created_at) >= datetime('now', '-7 days')
      ORDER BY datetime(n.created_at) DESC, n.id DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(50, Number(limit || 10) || 10)));
  } catch (_) {
    return [];
  }
}

module.exports = {
  getRadiusConfig,
  isRadiusCustomer,
  checkRadiusHealth,
  syncRadiusCustomer,
  syncGenieAcsCustomer,
  recordSyncEvent,
  getRecentFailures
};
