/**
 * Pengumpul counter PPPoE yang berdiri sendiri dari cron penagihan.
 * Setiap instance billing hanya membaca router yang dipakai pelanggan pada DB-nya.
 */
const db = require('../config/database');
const { logger } = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const mikrotikService = require('./mikrotikService');
const usageService = require('./usageService');

const DEFAULT_INTERVAL_MS = 60 * 1000;
const START_DELAY_MS = 8 * 1000;

let timer = null;
let startTimer = null;
let running = false;
let lastRun = null;

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function isSqliteBusyError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('database is locked') || message.includes('sqlite_busy');
}

async function syncWithRetry(customerId, totalIn, totalOut, at, meta, retries = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return usageService.syncUsageTotals(customerId, totalIn, totalOut, at, meta);
    } catch (error) {
      lastError = error;
      if (!isSqliteBusyError(error) || attempt >= retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 125 * attempt));
    }
  }
  throw lastError || new Error('Sinkronisasi usage gagal');
}

function getTrackedCustomers() {
  return db.prepare(`
    SELECT id, name, pppoe_username, router_id, status
    FROM customers
    WHERE TRIM(COALESCE(pppoe_username, '')) <> ''
      AND COALESCE(customer_type, 'existing') <> 'survey'
  `).all();
}

function buildCustomerIndexes(customers = []) {
  const byRouterAndUsername = new Map();
  const unassignedByUsername = new Map();

  for (const customer of customers) {
    const username = normalizeUsername(customer.pppoe_username);
    if (!username) continue;
    const routerId = Number(customer.router_id || 0);
    if (routerId > 0) {
      byRouterAndUsername.set(`${routerId}:${username}`, customer);
      continue;
    }
    if (!unassignedByUsername.has(username)) unassignedByUsername.set(username, []);
    unassignedByUsername.get(username).push(customer);
  }

  return { byRouterAndUsername, unassignedByUsername };
}

function matchCustomer(indexes, routerId, username) {
  const normalized = normalizeUsername(username);
  if (!normalized) return null;
  const exact = indexes.byRouterAndUsername.get(`${Number(routerId)}:${normalized}`);
  if (exact) return exact;
  const unassigned = indexes.unassignedByUsername.get(normalized) || [];
  return unassigned.length === 1 ? unassigned[0] : null;
}

function readCounter(session, dashedKey, camelKey, snakeKey) {
  const candidates = [session?.[dashedKey], session?.[camelKey], session?.[snakeKey]];
  const found = candidates.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
  if (found === undefined) return null;
  const value = Number(found);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function collectRouter(router, indexes) {
  const summary = { routerId: Number(router.id), sessions: 0, matched: 0, written: 0, skipped: 0, missingCounters: 0, errors: 0 };
  // Reuse a recent monitoring snapshot when available. This prevents the usage
  // and monitoring collectors from opening duplicate API sessions to the same
  // router within a few seconds of each other.
  const sessions = await mikrotikService.getPppoeActive(router.id, { bypassCache: false, strict: true, requireCounters: true });
  summary.sessions = Array.isArray(sessions) ? sessions.length : 0;

  for (const session of Array.isArray(sessions) ? sessions : []) {
    const customer = matchCustomer(indexes, router.id, session?.name);
    if (!customer) {
      summary.skipped += 1;
      continue;
    }
    summary.matched += 1;

    const totalIn = readCounter(session, 'bytes-in', 'bytesIn', 'bytes_in');
    const totalOut = readCounter(session, 'bytes-out', 'bytesOut', 'bytes_out');
    if (totalIn === null || totalOut === null) {
      summary.missingCounters += 1;
      summary.skipped += 1;
      continue;
    }

    try {
      await syncWithRetry(customer.id, totalIn, totalOut, new Date(), {
        sessionId: String(session?.['session-id'] ?? session?.sessionId ?? session?.['.id'] ?? session?.id ?? '').trim(),
        uptime: String(session?.uptime || '').trim(),
        source: `collector-router-${router.id}`
      });
      summary.written += 1;
    } catch (error) {
      summary.errors += 1;
      logger.warn(`[UsageCollector] ${router.name || router.id}/${customer.pppoe_username}: ${error.message || error}`);
    }
  }
  if (summary.missingCounters) logger.warn(`[UsageCollector] Router ${router.name || router.id}: counter pemakaian belum tersedia untuk ${summary.missingCounters} dari ${summary.matched} pelanggan yang cocok.`);
  return summary;
}

async function runOnce() {
  if (running) return { skipped: true, reason: 'already-running', lastRun };
  if (!getSetting('usage_tracking_enabled', true)) return { skipped: true, reason: 'disabled', lastRun };

  running = true;
  const startedAt = Date.now();
  const result = { startedAt: new Date(startedAt).toISOString(), routers: [], customers: 0, written: 0, errors: [] };
  try {
    const customers = getTrackedCustomers();
    result.customers = customers.length;
    const indexes = buildCustomerIndexes(customers);
    const assignedRouterIds = new Set(customers.map((row) => Number(row.router_id || 0)).filter((id) => id > 0));
    const hasUnassigned = customers.some((row) => !Number(row.router_id || 0));
    const routers = mikrotikService.getAllRouters().filter((router) =>
      Number(router.is_active ?? 1) === 1 && (hasUnassigned || assignedRouterIds.has(Number(router.id)))
    );

    for (const router of routers) {
      try {
        const routerResult = await collectRouter(router, indexes);
        result.routers.push(routerResult);
        result.written += routerResult.written;
      } catch (error) {
        result.errors.push({ routerId: Number(router.id), message: String(error.message || error) });
        logger.warn(`[UsageCollector] Router ${router.name || router.id} tidak dapat dibaca: ${error.message || error}`);
      }
    }
  } catch (error) {
    result.errors.push({ routerId: null, message: String(error.message || error) });
    logger.error(`[UsageCollector] Siklus pengumpulan gagal: ${error.message || error}`);
  } finally {
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - startedAt;
    lastRun = result;
    running = false;
  }
  return result;
}

function startCollectorService(options = {}) {
  if (timer || startTimer) return false;
  const intervalMs = Math.max(30 * 1000, Number(options.intervalMs || DEFAULT_INTERVAL_MS));
  const startDelayMs = Math.max(0, Number(options.startDelayMs ?? START_DELAY_MS));
  startTimer = setTimeout(() => {
    startTimer = null;
    runOnce().catch((error) => logger.error(`[UsageCollector] Startup gagal: ${error.message || error}`));
    timer = setInterval(() => {
      runOnce().catch((error) => logger.error(`[UsageCollector] Interval gagal: ${error.message || error}`));
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }, startDelayMs);
  if (typeof startTimer.unref === 'function') startTimer.unref();
  logger.info(`[UsageCollector] Aktif setiap ${Math.round(intervalMs / 1000)} detik.`);
  return true;
}

function stopCollectorService() {
  if (startTimer) clearTimeout(startTimer);
  if (timer) clearInterval(timer);
  startTimer = null;
  timer = null;
}

function getStatus() {
  return { active: Boolean(timer || startTimer), running, lastRun };
}

module.exports = {
  normalizeUsername,
  buildCustomerIndexes,
  matchCustomer,
  runOnce,
  startCollectorService,
  stopCollectorService,
  getStatus
};
