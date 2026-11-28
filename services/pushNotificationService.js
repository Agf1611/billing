const axios = require('axios');
const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const { resolveAppBaseUrl } = require('./publicLinkService');

// Must match the channel embedded in SICKAS-Pelanggan-v1.5-RELEASE.apk.
const CUSTOMER_ANDROID_CHANNEL_ID = 'sickas_customer_alerts_v5';
const ADMIN_ANDROID_CHANNEL_ID = 'sickas_admin_alerts_v2';
const TECHNICIAN_ANDROID_CHANNEL_ID = 'sickas_technician_alerts_v2';
const AUTH_FAILURE_COOLDOWN_MS = Math.max(60000, Number(process.env.ONESIGNAL_AUTH_FAILURE_COOLDOWN_MS || 600000) || 600000);

let authFailureCircuit = { key: '', until: 0 };
const warningLogCache = new Map();

function normalizeText(value) {
  return String(value == null ? '' : value).trim();
}

function normalizeRestApiKey(value) {
  return normalizeText(value).replace(/^(?:key|basic)\s+/i, '').trim();
}

function logPushWarningOnce(key, message, ttlMs = 300000) {
  const now = Date.now();
  const cacheKey = String(key || 'push-warning');
  const last = Number(warningLogCache.get(cacheKey) || 0);
  if ((now - last) < Math.max(1000, Number(ttlMs) || 0)) return;
  warningLogCache.set(cacheKey, now);
  logger.warn(message);
}

function isTruthy(value) {
  return value === true || value === 'true' || value === 1 || value === '1' || value === 'on';
}

function getPushSettings(settings = null) {
  const source = settings || getSettingsWithCache();
  return {
    enabled: isTruthy(source.onesignal_enabled),
    appId: normalizeText(source.onesignal_app_id),
    restApiKey: normalizeRestApiKey(source.onesignal_rest_api_key),
    invoiceEnabled: source.onesignal_push_invoice_enabled == null ? true : isTruthy(source.onesignal_push_invoice_enabled),
    announcementEnabled: source.onesignal_push_announcement_enabled == null ? true : isTruthy(source.onesignal_push_announcement_enabled)
  };
}

function isPushConfigured(settings = null) {
  const config = getPushSettings(settings);
  return Boolean(config.enabled && config.appId && config.restApiKey);
}

function getAuthCircuitKey(config) {
  return `${config.appId}:${config.restApiKey}`;
}

function isPushAvailable(settings = null) {
  const config = getPushSettings(settings);
  if (!config.enabled || !config.appId || !config.restApiKey) return false;
  const circuitKey = getAuthCircuitKey(config);
  return !(authFailureCircuit.key === circuitKey && Date.now() < authFailureCircuit.until);
}

function buildCustomerPushExternalId(customer) {
  const id = Number(customer && customer.id);
  if (!Number.isFinite(id) || id <= 0) return '';
  return `customer-${id}`;
}

function buildTechnicianPushExternalId(technician) {
  const id = Number(technician && technician.id);
  if (!Number.isFinite(id) || id <= 0) return '';
  return `technician-${id}`;
}

function buildAdminPushExternalId(admin) {
  const username = normalizeText(admin && admin.username);
  if (username) return `admin-${username.toLowerCase()}`;

  const id = normalizeText(admin && admin.id);
  if (id) return `admin-${id.toLowerCase()}`;

  return '';
}

function uniqueExternalIds(items = []) {
  return [...new Set((Array.isArray(items) ? items : []).map((item) => normalizeText(item)).filter(Boolean))];
}

function resolveTargetUrl(targetUrl = '', baseUrl = '') {
  const trimmed = normalizeText(targetUrl);
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const root = normalizeText(baseUrl) || resolveAppBaseUrl();
  return `${root.replace(/\/+$/, '')}/${trimmed.replace(/^\/+/, '')}`;
}

function resolveNotificationIcon(settings = {}, baseUrl = '') {
  const icon = normalizeText(settings.pwa_logo_url || settings.company_logo_url || '/img/sickas-pwa-512.png') || '/img/sickas-pwa-512.png';
  return resolveTargetUrl(icon, baseUrl);
}

function resolvePushPriority() {
  return 10;
}

function buildWebButtons(targetUrl = '', options = {}) {
  if (options.webButtons === false || options.buttons === false) return undefined;
  if (Array.isArray(options.webButtons)) return options.webButtons;
  if (!targetUrl) return undefined;
  return [{
    id: 'open',
    text: normalizeText(options.openButtonText) || 'Buka',
    url: targetUrl
  }];
}

function resolveExistingAndroidChannelId(options = {}) {
  return normalizeText(options.existingAndroidChannelId || options.existing_android_channel_id);
}

function resolveAndroidChannelForRecipients(externalIds = [], options = {}) {
  const ids = uniqueExternalIds(externalIds);
  if (ids.length && ids.every((id) => id.startsWith('customer-'))) {
    return CUSTOMER_ANDROID_CHANNEL_ID;
  }
  if (ids.length && ids.every((id) => id.startsWith('admin-'))) {
    return ADMIN_ANDROID_CHANNEL_ID;
  }
  if (ids.length && ids.every((id) => id.startsWith('technician-'))) {
    return TECHNICIAN_ANDROID_CHANNEL_ID;
  }
  return resolveExistingAndroidChannelId(options);
}

function resolveCollapseIdForRecipients(externalIds = [], options = {}) {
  if (options.collapseId === false || options.collapse_id === false) return '';

  const customCollapseId = normalizeText(options.collapseId || options.collapse_id);
  if (customCollapseId) return customCollapseId.slice(0, 64);

  const ids = uniqueExternalIds(externalIds);
  if (ids.length && ids.every((id) => id.startsWith('customer-'))) return 'sickas-customer-latest';
  if (ids.length && ids.every((id) => id.startsWith('technician-'))) return 'sickas-technician-latest';
  if (ids.length && ids.every((id) => id.startsWith('admin-'))) return 'sickas-admin-latest';
  return 'sickas-app-latest';
}

function logAdminNotification(options = {}, result = {}) {
  try {
    const title = normalizeText(options.title) || 'Notifikasi Admin';
    const body = normalizeText(options.message);
    if (!title) return;
    const baseUrl = normalizeText(options.baseUrl) || resolveAppBaseUrl();
    const targetUrl = resolveTargetUrl(options.targetUrl || '/admin', baseUrl) || '/admin';
    const data = options.data && typeof options.data === 'object' ? options.data : {};
    const kind = normalizeText(data.kind || options.kind || 'admin_push') || 'admin_push';
    db.prepare(`
      INSERT INTO admin_notifications (audience, kind, title, body, target_url, payload_json, delivery_status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'admin',
      kind,
      title,
      body,
      targetUrl,
      JSON.stringify({
        ...data,
        pushResult: {
          success: Boolean(result?.success),
          skipped: Boolean(result?.skipped),
          reason: result?.reason || '',
          status: result?.status || null
        }
      }),
      result?.success ? 'sent' : (result?.skipped ? 'skipped' : 'failed')
    );
  } catch (error) {
    logger.warn(`[PushNotification] Gagal menyimpan log notifikasi admin: ${error.message || String(error)}`);
  }
}

async function sendPushToExternalIds(externalIds, options = {}) {
  const ids = uniqueExternalIds(externalIds);
  if (!ids.length) return { success: false, skipped: true, reason: 'no-external-ids' };

  const config = getPushSettings(options.settings);
  if (!config.enabled) return { success: false, skipped: true, retryable: false, reason: 'disabled' };
  if (!config.appId || !config.restApiKey) return { success: false, skipped: true, retryable: false, reason: 'not-configured' };
  const circuitKey = getAuthCircuitKey(config);
  if (authFailureCircuit.key === circuitKey && Date.now() < authFailureCircuit.until) {
    return { success: false, skipped: true, retryable: false, reason: 'onesignal-auth-circuit-open' };
  }

  const title = normalizeText(options.title) || 'Notifikasi Pelanggan';
  const message = normalizeText(options.message);
  if (!message) return { success: false, skipped: true, reason: 'empty-message' };

  const baseUrl = normalizeText(options.baseUrl) || resolveAppBaseUrl();
  const targetUrl = resolveTargetUrl(options.targetUrl || '/customer/dashboard', baseUrl);
  const imageUrl = normalizeText(options.imageUrl || options.image_url || '');
  const resolvedImageUrl = imageUrl ? resolveTargetUrl(imageUrl, baseUrl) : '';
  const iconUrl = resolveNotificationIcon(options.settings || {}, baseUrl);
  const ttlSeconds = Number(options.ttl || options.timeToLive || 259200);
  const priority = resolvePushPriority();
  const webButtons = buildWebButtons(targetUrl, options);
  const existingAndroidChannelId = resolveAndroidChannelForRecipients(ids, options);
  const collapseId = resolveCollapseIdForRecipients(ids, options);
  const payload = {
    app_id: config.appId,
    target_channel: 'push',
    include_aliases: { external_id: ids },
    headings: { en: title },
    contents: { en: message },
    web_url: targetUrl,
    priority,
    android_visibility: 1,
    android_accent_color: 'FF0B70D8',
    small_icon: 'ic_stat_sickas',
    large_icon: iconUrl,
    chrome_web_icon: iconUrl,
    chrome_web_badge: iconUrl,
    data: {
      ...(options.data && typeof options.data === 'object' ? options.data : {}),
      targetUrl,
      priority,
      requireInteraction: options.requireInteraction !== false,
      ...(resolvedImageUrl ? { imageUrl: resolvedImageUrl, image_url: resolvedImageUrl } : {})
    },
    ttl: Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 259200
  };

  if (webButtons) payload.web_buttons = webButtons;
  if (existingAndroidChannelId) payload.existing_android_channel_id = existingAndroidChannelId;
  if (collapseId) payload.collapse_id = collapseId;

  if (resolvedImageUrl) {
    payload.chrome_web_image = resolvedImageUrl;
    payload.big_picture = resolvedImageUrl;
    payload.ios_attachments = { image: resolvedImageUrl };
  }

  try {
    const response = await axios.post('https://api.onesignal.com/notifications', payload, {
      timeout: Number(options.timeoutMs || 15000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Key ${config.restApiKey}`
      }
    });
    if (authFailureCircuit.key === circuitKey) authFailureCircuit = { key: '', until: 0 };
    const invalidExternalIds = uniqueExternalIds(
      response.data?.errors?.invalid_aliases?.external_id || []
    );
    // OneSignal's message ID confirms creation; alias warnings can coexist with it.
    const notificationId = normalizeText(response.data?.id);
    if (!notificationId) {
      const errors = response.data?.errors;
      const noSubscribers = invalidExternalIds.length === ids.length ||
        /not subscribed|no subscribed|no recipients/i.test(JSON.stringify(errors || '')) ||
        response.data?.recipients === 0;
      return {
        success: false,
        skipped: noSubscribers,
        retryable: false,
        reason: noSubscribers ? 'no-subscribed-recipients' : 'onesignal-message-not-created',
        status: response.status,
        data: response.data || null,
        total: ids.length,
        invalidExternalIds
      };
    }
    return {
      success: true,
      notificationId,
      status: response.status,
      data: response.data || null,
      total: ids.length,
      invalidExternalIds
    };
  } catch (error) {
    const status = error && error.response ? error.response.status : 0;
    const detail = error && error.response ? error.response.data : null;
    const authFailure = status === 401 || status === 403;
    const retryable = !authFailure && (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500);
    if (authFailure) {
      authFailureCircuit = { key: circuitKey, until: Date.now() + AUTH_FAILURE_COOLDOWN_MS };
    }
    logPushWarningOnce(
      `push:${status || 'network'}:${config.appId}`,
      authFailure
        ? `[PushNotification] OneSignal menolak kredensial (${status}). Pengiriman dihentikan sementara sampai konfigurasi diperbaiki.`
        : `[PushNotification] Gagal kirim push (${status || 'network'}): ${error.message}`,
      authFailure ? AUTH_FAILURE_COOLDOWN_MS : 120000
    );
    return {
      success: false,
      status,
      retryable,
      reason: authFailure ? 'onesignal-auth-invalid' : 'onesignal-request-failed',
      error: error.message || 'request-failed',
      detail,
      total: ids.length
    };
  }
}

async function sendPushToCustomer(customer, options = {}) {
  const externalId = buildCustomerPushExternalId(customer);
  if (!externalId) return { success: false, skipped: true, reason: 'invalid-customer' };
  return sendPushToExternalIds([externalId], {
    existingAndroidChannelId: CUSTOMER_ANDROID_CHANNEL_ID,
    ...options
  });
}

async function sendPushToCustomers(customers = [], options = {}) {
  const externalIds = uniqueExternalIds((Array.isArray(customers) ? customers : []).map(buildCustomerPushExternalId));
  return sendPushToExternalIds(externalIds, {
    existingAndroidChannelId: CUSTOMER_ANDROID_CHANNEL_ID,
    ...options
  });
}

async function sendPushToTechnician(technician, options = {}) {
  const externalId = buildTechnicianPushExternalId(technician);
  if (!externalId) return { success: false, skipped: true, reason: 'invalid-technician' };
  return sendPushToExternalIds([externalId], {
    targetUrl: '/tech',
    title: 'Notifikasi Teknisi',
    ...options
  });
}

async function sendPushToTechnicians(technicians = [], options = {}) {
  const externalIds = uniqueExternalIds((Array.isArray(technicians) ? technicians : []).map(buildTechnicianPushExternalId));
  return sendPushToExternalIds(externalIds, {
    targetUrl: '/tech',
    title: 'Notifikasi Teknisi',
    ...options
  });
}

async function sendPushToAdmins(admins = [], options = {}) {
  const externalIds = uniqueExternalIds((Array.isArray(admins) ? admins : []).map(buildAdminPushExternalId));
  const result = await sendPushToExternalIds(externalIds, {
    targetUrl: '/admin',
    title: 'Notifikasi Admin',
    ...options
  });
  logAdminNotification({ targetUrl: '/admin', title: 'Notifikasi Admin', ...options }, result);
  return result;
}

module.exports = {
  getPushSettings,
  isPushConfigured,
  isPushAvailable,
  buildCustomerPushExternalId,
  buildTechnicianPushExternalId,
  buildAdminPushExternalId,
  logAdminNotification,
  sendPushToExternalIds,
  sendPushToCustomer,
  sendPushToCustomers,
  sendPushToTechnician,
  sendPushToTechnicians,
  sendPushToAdmins
};
