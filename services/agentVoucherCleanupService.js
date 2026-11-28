const db = require('../config/database');
const { logger } = require('../config/logger');
const mikrotikService = require('./mikrotikService');
const { usesMikhmonAutoRemove } = require('./mikhmonVoucherService');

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

function parseSqliteTimestampMs(value) {
  const raw = String(value || '').trim();
  if (!raw) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isManagedVoucherComment(comment = '') {
  const normalized = String(comment || '').trim().toLowerCase();
  return normalized.startsWith('ag-') ||
    normalized.startsWith('vc-') ||
    normalized.startsWith('vc ') ||
    normalized.startsWith('pub-');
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
    WHERE lower(COALESCE(v.status, '')) NOT IN ('expired_deleted', 'failed', 'pending')
      AND trim(COALESCE(v.code, '')) <> ''
      AND (lower(COALESCE(v.comment, '')) LIKE 'ag-%' OR lower(COALESCE(v.comment, '')) LIKE 'vc-%')
    ORDER BY
      CASE WHEN v.used_at IS NOT NULL THEN 0 ELSE 1 END,
      COALESCE(v.last_seen_at, '1970-01-01 00:00:00') ASC,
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

function markVoucherExpiredDeletedByCode(code, routerId, user) {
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
    WHERE lower(trim(code)) = lower(trim(?))
      AND (router_id IS ? OR (? IS NOT NULL AND router_id IS NULL))
      AND COALESCE(status, '') <> 'expired_deleted'
  `).run(
    comment,
    uptime,
    String(code || '').trim(),
    routerId == null ? null : Number(routerId),
    routerId == null ? null : Number(routerId)
  );
}

async function cleanupExpiredAgentVouchers(options = {}) {
  if (cleanupRunning) return { skipped: true, reason: 'already_running' };
  cleanupRunning = true;

  const limit = Math.max(1, Math.min(300, Number(options.limit || 120) || 120));
  const dryRun = Boolean(options.dryRun);
  const toleranceSeconds = Math.max(0, Math.min(300, Number(options.toleranceSeconds ?? 30) || 0));

  try {
    const candidates = getCleanupCandidates(limit);
    const configuredRouters = mikrotikService.getAllRouters()
      .filter((router) => Number(router?.is_active ?? 1) !== 0);
    const defaultRouterId = configuredRouters.length ? Number(configuredRouters[0].id) : null;

    const byRouter = new Map();
    for (const row of candidates) {
      const key = row.router_id == null
        ? (defaultRouterId ? String(defaultRouterId) : 'default')
        : String(row.router_id);
      if (!byRouter.has(key)) byRouter.set(key, []);
      byRouter.get(key).push(row);
    }
    for (const router of configuredRouters) {
      const key = String(router.id);
      if (!byRouter.has(key)) byRouter.set(key, []);
    }

    let checked = 0;
    let deleted = 0;
    let expired = 0;
    let usedMarked = 0;
    let missing = 0;
    let routerUsersChecked = 0;
    let mikhmonCommentsRepaired = 0;

    for (const [routerKey, rows] of byRouter.entries()) {
      const routerId = routerKey === 'default' ? null : Number(routerKey);
      const users = await mikrotikService.getHotspotUsers(routerId, {
        bypassCache: true,
        strict: true
      });
      let mikhmonProfiles = new Set();
      try {
        const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
        mikhmonProfiles = new Set((profiles || [])
          .filter((profile) => usesMikhmonAutoRemove(profile))
          .map((profile) => String(profile?.name || '').trim())
          .filter(Boolean));
      } catch (profileError) {
        logger.warn(`[AgentVoucherCleanup] Gagal membaca profile Mikhmon router ${routerKey}: ${profileError.message || profileError}`);
      }
      const targetNames = new Set(rows.map((row) => String(row.code || '').trim()).filter(Boolean));
      const byName = new Map();
      for (const user of Array.isArray(users) ? users : []) {
        const name = String(user?.name || '').trim();
        if (name && targetNames.has(name)) byName.set(name, user);
      }
      const processedNames = new Set();

      for (const voucher of rows) {
        checked += 1;
        processedNames.add(String(voucher.code || '').trim());
        const user = byName.get(String(voucher.code));
        if (!user) {
          missing += 1;
          continue;
        }

        let comment = String(user.comment || '').trim();
        // Native vouchers retain their expiry tombstone; deleting it could revive legacy fallback access.
        if (comment.startsWith('snv1:')) continue;
        const expectedComment = String(voucher.comment || '').trim();
        if (!isManagedVoucherComment(comment) && !isManagedVoucherComment(expectedComment)) continue;

        const uptimeSeconds = parseDurationToSeconds(user.uptime || voucher.last_seen_uptime);
        const hotspotId = normalizeHotspotId(user);
        const canRepairMikhmonComment = !voucher.used_at &&
          uptimeSeconds === 0 &&
          hotspotId &&
          comment === expectedComment &&
          isManagedVoucherComment(comment) &&
          mikhmonProfiles.has(String(user.profile || voucher.profile_name || '').trim());
        if (canRepairMikhmonComment) {
          if (dryRun) {
            mikhmonCommentsRepaired += 1;
          } else {
            try {
              await mikrotikService.updateHotspotUser(hotspotId, { comment: '' }, routerId);
              user.comment = '';
              comment = '';
              mikhmonCommentsRepaired += 1;
            } catch (repairError) {
              logger.warn(`[AgentVoucherCleanup] Gagal memperbaiki comment voucher ${voucher.code}: ${repairError.message || repairError}`);
            }
          }
        }

        const limitSeconds = parseDurationToSeconds(user.limitUptime || user['limit-uptime'] || voucher.validity);
        const usedNow = uptimeSeconds > 0 || (comment && comment !== expectedComment);
        if (!dryRun && usedNow && !voucher.used_at) {
          markVoucherSeen(voucher, user, true);
          usedMarked += 1;
        } else if (!dryRun) {
          markVoucherSeen(voucher, user, false);
        }

        const usedAtMs = parseSqliteTimestampMs(voucher.used_at);
        const validitySeconds = parseDurationToSeconds(voucher.validity);
        const reachedUptimeLimit = limitSeconds > 0 && uptimeSeconds >= Math.max(1, limitSeconds - toleranceSeconds);
        const reachedValidity = usedAtMs > 0 && validitySeconds > 0 &&
          (Date.now() - usedAtMs) >= Math.max(1000, (validitySeconds - toleranceSeconds) * 1000);
        if (!hotspotId || (!reachedUptimeLimit && !reachedValidity)) {
          continue;
        }

        expired += 1;
        if (!dryRun) {
          try {
            await mikrotikService.kickHotspotUser(voucher.code, routerId);
            await mikrotikService.deleteHotspotUser(hotspotId, routerId);
            markVoucherExpiredDeleted(voucher, user);
            deleted += 1;
          } catch (deleteError) {
            logger.warn(`[AgentVoucherCleanup] Gagal hapus voucher ${voucher.code}: ${deleteError.message || deleteError}`);
          }
        }
      }

      for (const user of Array.isArray(users) ? users : []) {
        const name = String(user?.name || '').trim();
        if (!name || processedNames.has(name)) continue;
        routerUsersChecked += 1;
        if (!isManagedVoucherComment(user?.comment)) continue;

        const uptimeSeconds = parseDurationToSeconds(user?.uptime);
        const hotspotId = normalizeHotspotId(user);
        const canRepairMikhmonComment = uptimeSeconds === 0 &&
          hotspotId &&
          mikhmonProfiles.has(String(user?.profile || '').trim());
        if (canRepairMikhmonComment) {
          if (dryRun) {
            mikhmonCommentsRepaired += 1;
          } else {
            try {
              await mikrotikService.updateHotspotUser(hotspotId, { comment: '' }, routerId);
              mikhmonCommentsRepaired += 1;
            } catch (repairError) {
              logger.warn(`[AgentVoucherCleanup] Gagal memperbaiki comment voucher ${name}: ${repairError.message || repairError}`);
            }
          }
          continue;
        }

        const limitSeconds = parseDurationToSeconds(user?.limitUptime || user?.['limit-uptime']);
        const reachedLimit = limitSeconds > 0 && uptimeSeconds >= Math.max(1, limitSeconds - toleranceSeconds);
        if (!hotspotId || !reachedLimit) continue;

        expired += 1;
        if (!dryRun) {
          try {
            await mikrotikService.kickHotspotUser(name, routerId);
            await mikrotikService.deleteHotspotUser(hotspotId, routerId);
            markVoucherExpiredDeletedByCode(name, routerId, user);
            deleted += 1;
          } catch (deleteError) {
            logger.warn(`[AgentVoucherCleanup] Gagal hapus voucher ${name}: ${deleteError.message || deleteError}`);
          }
        }
      }
    }

    return {
      success: true,
      checked,
      routerUsersChecked,
      deleted,
      expired,
      usedMarked,
      missing,
      mikhmonCommentsRepaired,
      dryRun
    };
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
