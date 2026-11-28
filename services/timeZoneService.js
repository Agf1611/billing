const JAKARTA_TIME_ZONE = 'Asia/Jakarta';

function getCalendarParts(date = new Date(), timeZone = JAKARTA_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const pick = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
  return { year: pick('year'), month: pick('month'), day: pick('day') };
}

function calendarDayDiff(target, fromDate = new Date(), timeZone = JAKARTA_TIME_ZONE) {
  const from = getCalendarParts(fromDate, timeZone);
  const targetEpoch = Date.UTC(Number(target.year), Number(target.month) - 1, Number(target.day));
  const fromEpoch = Date.UTC(from.year, from.month - 1, from.day);
  return Math.round((targetEpoch - fromEpoch) / (24 * 60 * 60 * 1000));
}

function buildJakartaEndOfDay(year, month, day) {
  const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return new Date(`${date}T23:59:59.999+07:00`);
}

module.exports = {
  parseBillingTimestamp,
  formatBillingDateTime,
  daysSincePayment,
  JAKARTA_TIME_ZONE,
  getCalendarParts,
  calendarDayDiff,
  buildJakartaEndOfDay
};

// SQLite CURRENT_TIMESTAMP is UTC even when the server runs in Jakarta.
function parseBillingTimestamp(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  const raw = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z' : raw;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}
function formatBillingDateTime(value) {
  const date = parseBillingTimestamp(value);
  return date ? date.toLocaleString('id-ID', {
    timeZone: JAKARTA_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }) + ' WIB' : '-';
}
function daysSincePayment(value, now = new Date()) {
  const date = parseBillingTimestamp(value);
  return date ? Math.max(0, -calendarDayDiff(getCalendarParts(date), now)) : null;
}
