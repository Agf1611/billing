const ticketSvc = require('./ticketService');
const massOutageSvc = require('./massOutageService');
const techSvc = require('./techService');

const CACHE_TTL_MS = Math.max(1000, Math.min(
  Number(process.env.ADMIN_DASHBOARD_OPERATIONS_CACHE_MS || 5000) || 5000,
  30000
));

let cachedSnapshot = null;
let cachedAt = 0;
let cachedCounts = null;
let countsCachedAt = 0;

function buildCounts() {
  const ticketStats = ticketSvc.getTicketStats();
  return {
    ticketStats,
    activeTicketCount: Number(ticketStats.open || 0)
      + Number(ticketStats.assigned || 0)
      + Number(ticketStats.enRoute || 0)
      + Number(ticketStats.inProgress || 0)
      + Number(ticketStats.waitingCustomer || 0),
    openOutageCount: massOutageSvc.countOpenIncidents(),
    activeTechTaskCount: Number(techSvc.getAdminTechnicianTaskStats()?.active || 0)
  };
}

function getOperationalCounts(options = {}) {
  const now = Date.now();
  const force = options.force === true;
  if (!force && cachedSnapshot && (now - cachedAt) < CACHE_TTL_MS) {
    return {
      ticketStats: cachedSnapshot.ticketStats,
      activeTicketCount: cachedSnapshot.activeTicketCount,
      openOutageCount: cachedSnapshot.openOutageCount,
      activeTechTaskCount: cachedSnapshot.activeTechTaskCount
    };
  }
  if (!force && cachedCounts && (now - countsCachedAt) < CACHE_TTL_MS) return cachedCounts;
  cachedCounts = buildCounts();
  countsCachedAt = now;
  return cachedCounts;
}

function buildSnapshot() {
  const counts = getOperationalCounts();

  return {
    ...counts,
    customerServiceHealth: require('./customerServiceHealth').getOverview(),
    recentActiveTickets: ticketSvc.getRecentActiveTickets(5),
    openOutages: massOutageSvc.listOpenIncidents(6),
    activeTechTasks: techSvc.listAdminTechnicianTasks({
      statuses: ['assigned', 'en_route', 'in_progress'],
      limit: 6
    }) || [],
    generatedAt: new Date().toISOString()
  };
}

function getOperationalSnapshot(options = {}) {
  const now = Date.now();
  const force = options.force === true;
  if (!force && cachedSnapshot && (now - cachedAt) < CACHE_TTL_MS) return cachedSnapshot;
  cachedSnapshot = buildSnapshot();
  cachedAt = now;
  return cachedSnapshot;
}

function clearOperationalSnapshotCache() {
  cachedSnapshot = null;
  cachedAt = 0;
  cachedCounts = null;
  countsCachedAt = 0;
}

module.exports = {
  getOperationalCounts,
  getOperationalSnapshot,
  clearOperationalSnapshotCache
};
