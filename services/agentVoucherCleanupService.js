const db = require('../config/database');
const { logger } = require('../config/logger');
const mikrotikService = require('./mikrotikService');

let cleanupRunning = false;

function parseDurationToSeconds(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === '-' || raw === '0' || raw === '0s') return 0;

  const clock = raw.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (clock) {
    return (Number(clock[1]) * 3600) + (Number(clock[2]) * 60) + Number(clock[3]);
  }

  let total = 0;
  const re = /(\d+(?:[.,]\d+)?)\s*(w|d|h|m|s)/g;
  let matched = false;
  let m;
  while ((m = re.exec(raw)) !== null) {
    matched = true;
    const n = Number(String(m[1]).replace(',', '.')) || 0;
    const unit = m[2];
    if (unit === 'w') total += n * 7 * 24 * 3600;
    else if (unit === 'd') total += n * 24 * 3600;
    else if (unit === 'h') total += n * 3600;
    else if (unit === 'm') total += n * 60;
    else if (unit === 's') total += n;
  }
  return matched ? Math.round(total) : 0;
}

function normalizeHotspotId(user = {}) {
  return String(user.id || user['.id'] || '').trim();
}

function isAgentVoucherComment(comment = '') {
  return String(comment || '').trim().toLowerCase().startsWith('ag-');
}

function getCleanupCandidates(limit = 120) {
  const max = Math.max(1, Math.min(300, Number(limit) || 120));
  return db.prepare(`
    SELECT
      v.id,
      v.batch_id,
      v.router_id,
      v.code,
      v.comment,
      v.status,
      v.sold_at,
      v.printed_at,
      v.used_at,
      v.last_seen_uptime,
      b.validity,
      b.agent_id,
      b.profile_name,
      a.username AS agent_username
    FROM vouchers v
    JOIN voucher_batches b ON b.id = v.batch_id
    LEFT JOIN agents a ON a.id = b.agent_id
    WHERE b.agent_id IS NOT NULL
      AND COALESCE(v.status, '') <> 'expired_deleted'
      AND (
        v.used_at IS NOT NULL
        OR v.sold_at IS NOT NULL
        OR v.printed_at IS NOT NULL
        OR COALESCE(v.last_seen_uptime, '') NOT IN ('', '0', '0s', '00:00:00')
      )
    ORDER BY
      CASE WHEN v.used_at IS NOT NULL THEN 0 ELSE 1 END,
      v.id ASC
    LIMIT ?
  `).all(max);
}

function markVoucherSeen(voucher, user, usedNow = false) {
  const comment = String(user?.comment || '').trim();
  const uptime = String(user?.uptime || '').trim();
  if (usedNow) {
    db.prepare(`
      UPDATE vouchers
      SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
          sold_at = COALESCE(sold_at, CURRENT_TIMESTAMP),
          status = CASE WHEN status = 'expired_deleted' THEN status ELSE 'used' END,
          last_seen_comment = ?,
          last_seen_uptime = ?,
          last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(comment, uptime, voucher.id);
  } else {
    db.prepare(`
      UPDATE vouchers
      SET last_seen_comment = ?,
          last_seen_uptime = ?,
          last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(comment, uptime, voucher.id);
  }
}

function markVoucherExpiredDeleted(voucher, user) {
  const comment = String(user?.comment || '').trim();
  const uptime = String(user?.uptime || '').trim();
  db.prepare(`
    UPDATE vouchers
    SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
        sold_at = COALESCE(sold_at, CURRENT_TIMESTAMP),
        status = 'expired_deleted',
        last_seen_comment = ?,
        last_seen_uptime = ?,
        last_seen_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(comment, uptime, voucher.id);
}

async function cleanupExpiredAgentVouchers(options = {}) {
  if (cleanupRunning) return { skipped: true, reason: 'already_running' };
  cleanupRunning = true;

  const limit = Math.max(1, Math.min(300, Number(options.limit || 120) || 120));
  const dryRun = Boolean(options.dryRun);
  const toleranceSeconds = Math.max(0, Math.min(300, Number(options.toleranceSeconds ?? 30) || 0));

  try {
    const candidates = getCleanupCandidates(limit);
    if (!candidates.length) return { success: true, checked: 0, deleted: 0, expired: 0, usedMarked: 0, missing: 0 };

    const byRouter = new Map();
    for (const row of candidates) {
      const key = row.router_id == null ? 'default' : String(row.router_id);
      if (!byRouter.has(key)) byRouter.set(key, []);
      byRouter.get(key).push(row);
    }

    let checked = 0;
    let deleted = 0;
    let expired = 0;
    let usedMarked = 0;
    let missing = 0;

    for (const [routerKey, rows] of byRouter.entries()) {
      const routerId = routerKey === 'default' ? null : Number(routerKey);
      const users = await mikrotikService.getHotspotUsersByNames(rows.map((row) => row.code), routerId, {
        timeoutMs: Math.max(1000, Math.min(5000, Number(options.lookupTimeoutMs || 2500) || 2500))
      });
      const byName = new Map();
      for (const user of Array.isArray(users) ? users : []) {
        if (user?.name) byName.set(String(user.name), user);
      }

      for (const voucher of rows) {
        checked += 1;
        const user = byName.get(String(voucher.code));
        if (!user) {
          missing += 1;
          continue;
        }

        const comment = String(user.comment || '').trim();
        const expectedComment = String(voucher.comment || '').trim();
        if (!isAgentVoucherComment(comment) && !isAgentVoucherComment(expectedComment)) continue;

        const uptimeSeconds = parseDurationToSeconds(user.uptime || voucher.last_seen_uptime);
        const limitSeconds = parseDurationToSeconds(user.limitUptime || user['limit-uptime'] || voucher.validity);
        const usedNow = uptimeSeconds > 0 || (comment && comment !== expectedComment);
        if (!dryRun && usedNow && !voucher.used_at) {
          markVoucherSeen(voucher, user, true);
          usedMarked += 1;
        } else if (!dryRun) {
          markVoucherSeen(voucher, user, false);
        }

        const hotspotId = normalizeHotspotId(user);
        const reachedLimit = limitSeconds > 0 && uptimeSeconds >= Math.max(1, limitSeconds - toleranceSeconds);
        if (!hotspotId || !reachedLimit) {
          continue;
        }

        expired += 1;
        if (!dryRun) {
          try {
            await mikrotikService.deleteHotspotUser(hotspotId, routerId);
            markVoucherExpiredDeleted(voucher, user);
            deleted += 1;
          } catch (deleteError) {
            logger.warn(`[AgentVoucherCleanup] Gagal hapus voucher ${voucher.code}: ${deleteError.message || deleteError}`);
          }
        }
      }
    }

    return { success: true, checked, deleted, expired, usedMarked, missing, dryRun };
  } catch (error) {
    logger.error(`[AgentVoucherCleanup] Gagal cleanup voucher agent: ${error.message || error}`);
    return { success: false, error: error.message || String(error) };
  } finally {
    cleanupRunning = false;
  }
}

module.exports = {
  cleanupExpiredAgentVouchers,
  parseDurationToSeconds
};
