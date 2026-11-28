const db = require('../config/database');
const { logger } = require('../config/logger');
const customerMessageSvc = require('./customerMessageService');

let workerTimer = null;
let workerRunning = false;

function serializePayload(payload) {
  try {
    return JSON.stringify(payload && typeof payload === 'object' ? payload : {});
  } catch (_) {
    throw new Error('Payload notifikasi tidak dapat disimpan');
  }
}

function parsePayload(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function enqueueJob({
  channel,
  jobType,
  recipient = '',
  payload = {},
  dedupeKey = null,
  priority = 5,
  maxAttempts = 5,
  messageLogId = null,
  recipientCount = 1
} = {}) {
  const normalizedChannel = String(channel || '').trim().toLowerCase();
  const normalizedType = String(jobType || '').trim().toLowerCase();
  if (!['whatsapp', 'push'].includes(normalizedChannel)) throw new Error('Channel notifikasi tidak valid');
  if (!normalizedType) throw new Error('Tipe job notifikasi kosong');
  const safePriority = Math.max(1, Math.min(10, Number(priority || 5) || 5));
  const safeMaxAttempts = Math.max(1, Math.min(10, Number(maxAttempts || 5) || 5));
  const normalizedDedupe = String(dedupeKey || '').trim().slice(0, 240) || null;
  const safeMessageLogId = Number(messageLogId || payload?.messageLogId || payload?.options?.data?.messageLogId || 0) || null;
  const safeRecipientCount = Math.max(1, Number(recipientCount || 1) || 1);
  const result = db.prepare(`
    INSERT OR IGNORE INTO notification_jobs (
      channel, job_type, recipient, payload_json, dedupe_key, priority, max_attempts,
      message_log_id, recipient_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalizedChannel,
    normalizedType,
    String(recipient || '').trim().slice(0, 240),
    serializePayload(payload),
    normalizedDedupe,
    safePriority,
    safeMaxAttempts,
    safeMessageLogId,
    safeRecipientCount
  );
  if (result.changes === 1) {
    const row = db.prepare('SELECT * FROM notification_jobs WHERE id=?').get(result.lastInsertRowid);
    if (safeMessageLogId) customerMessageSvc.recordChannel(safeMessageLogId, normalizedChannel, 'queued', safeRecipientCount);
    return row;
  }
  return normalizedDedupe
    ? db.prepare('SELECT * FROM notification_jobs WHERE dedupe_key=?').get(normalizedDedupe)
    : null;
}

function enqueueWhatsappText(phone, text, options = {}) {
  return enqueueJob({
    channel: 'whatsapp',
    jobType: 'text',
    recipient: String(phone || ''),
    payload: { phone: String(phone || ''), text: String(text || ''), messageLogId: options.messageLogId || null },
    recipientCount: 1,
    ...options
  });
}

function enqueueWhatsappTemplate(phone, message, templateKey = '', templateOptions = {}, options = {}) {
  return enqueueJob({
    channel: 'whatsapp',
    jobType: 'template',
    recipient: String(phone || ''),
    payload: {
      phone: String(phone || ''),
      message: String(message || ''),
      templateKey: String(templateKey || ''),
      options: {
        baseUrl: String(templateOptions?.baseUrl || ''),
        imageUrl: String(templateOptions?.imageUrl || ''),
        reminderGuard: templateOptions?.reminderGuard || null
      },
      messageLogId: options.messageLogId || null
    },
    recipientCount: 1,
    ...options
  });
}

function enqueuePushExternalIds(externalIds = [], pushOptions = {}, options = {}) {
  const pushService = require('./pushNotificationService');
  if (!pushService.isPushAvailable(pushOptions.settings)) return null;
  const ids = [...new Set((Array.isArray(externalIds) ? externalIds : [externalIds])
    .map((value) => String(value || '').trim())
    .filter(Boolean))];
  if (!ids.length) return null;
  return enqueueJob({
    channel: 'push',
    jobType: 'external_ids',
    recipient: ids.join(','),
    payload: {
      externalIds: ids,
      options: {
        title: String(pushOptions.title || ''),
        message: String(pushOptions.message || ''),
        targetUrl: String(pushOptions.targetUrl || ''),
        imageUrl: String(pushOptions.imageUrl || pushOptions.image_url || ''),
        data: pushOptions.data && typeof pushOptions.data === 'object' ? pushOptions.data : {},
        audience: String(pushOptions.audience || ''),
        priority: Number(pushOptions.priority || 10) || 10,
        requireInteraction: pushOptions.requireInteraction !== false,
        timeoutMs: Number(pushOptions.timeoutMs || 15000) || 15000,
        existingAndroidChannelId: String(
          pushOptions.existingAndroidChannelId || pushOptions.existing_android_channel_id || ''
        )
      }
    },
    messageLogId: options.messageLogId || pushOptions?.data?.messageLogId || null,
    recipientCount: ids.length,
    ...options
  });
}

function recoverStaleJobs() {
  return db.prepare(`
    UPDATE notification_jobs
    SET status='pending', locked_at=NULL, last_error='Worker restart: job dikembalikan ke antrean', updated_at=CURRENT_TIMESTAMP
    WHERE status='processing' AND datetime(COALESCE(locked_at, updated_at)) <= datetime('now', '-15 minutes')
  `).run();
}

function claimJobs(limit = 5) {
  const safeLimit = Math.max(1, Math.min(20, Number(limit || 5) || 5));
  const claim = db.transaction(() => {
    const rows = db.prepare(`
      SELECT * FROM notification_jobs
      WHERE status='pending' AND datetime(run_at) <= CURRENT_TIMESTAMP
      ORDER BY priority DESC, datetime(run_at) ASC, id ASC
      LIMIT ?
    `).all(safeLimit);
    const claimed = [];
    const update = db.prepare(`
      UPDATE notification_jobs
      SET status='processing', attempts=attempts+1, locked_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='pending'
    `);
    for (const row of rows) {
      if (update.run(row.id).changes === 1) {
        claimed.push(db.prepare('SELECT * FROM notification_jobs WHERE id=?').get(row.id));
      }
    }
    return claimed;
  });
  return claim();
}

async function executeJob(job) {
  const payload = parsePayload(job.payload_json);
  if (job.message_log_id) {
    const announcement=db.prepare('SELECT status,expires_at FROM customer_announcements WHERE message_log_id=?').get(job.message_log_id);
    if (announcement && (announcement.status!=='published' || announcement.expires_at<=new Date().toISOString().slice(0,19).replace('T',' '))) {
      return {discarded:true,reason:'Pengumuman ditarik atau masa tayang berakhir'};
    }
  }
  if (job.channel === 'whatsapp' && job.job_type === 'app_invitation') {
    return require('./customerAppInvitationService').getService().deliver(payload.invitationId,
      (phone, message) => require('./whatsappGatewayService').sendText(phone, message));
  }
  if (job.channel === 'whatsapp' && job.job_type === 'text') {
    const gateway = require('./whatsappGatewayService');
    const ok = await gateway.sendText(payload.phone || job.recipient, payload.text || '');
    if (!ok) throw new Error('Gateway WhatsApp mengembalikan gagal');
    return;
  }
  if (job.channel === 'whatsapp' && job.job_type === 'template') {
    const guard = payload.options?.reminderGuard;
    if (guard && ['billing', 'due_reminder'].includes(payload.templateKey)) {
      const reason = require('./billingReminderEligibilityService').getSkipReason(guard.customerId, guard.invoiceIds);
      if (reason) return { discarded: true, reason };
    }
    const templateMedia = require('./whatsappTemplateMediaService');
    const ok = await templateMedia.sendTemplateMessage(
      payload.phone || job.recipient,
      payload.message || '',
      payload.templateKey || '',
      payload.options || {}
    );
    if (!ok) throw new Error('Template WhatsApp gagal dikirim');
    return;
  }
  if (job.channel === 'push' && job.job_type === 'external_ids') {
    const push = require('./pushNotificationService');
    const result = await push.sendPushToExternalIds(payload.externalIds || [], payload.options || {});
    if (String(payload.options?.audience || '').toLowerCase() === 'admin') {
      push.logAdminNotification(payload.options || {}, result || {});
    }
    if (!result?.success && result?.skipped) {
      return { discarded: true, reason: result?.reason || 'push-skipped' };
    }
    if (!result?.success) {
      const error = new Error(result?.reason || result?.error || 'Push gagal dikirim');
      error.code = result?.reason || 'PUSH_FAILED';
      error.retryable = result?.retryable !== false;
      throw error;
    }
    return;
  }
  throw new Error(`Handler job tidak tersedia: ${job.channel}/${job.job_type}`);
}

function markJobDiscarded(job, reason = 'Pengiriman dilewati') {
  const jobId = Number(job?.id || job || 0);
  db.prepare(`
    UPDATE notification_jobs
    SET status='discarded', completed_at=CURRENT_TIMESTAMP, locked_at=NULL,
        last_error=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(String(reason || 'Pengiriman dilewati').slice(0, 1000), jobId);
}

function markJobSent(job) {
  const jobId = Number(job?.id || job || 0);
  db.prepare(`
    UPDATE notification_jobs
    SET status='sent', completed_at=CURRENT_TIMESTAMP, locked_at=NULL, last_error='', updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(jobId);
  if (job?.message_log_id) {
    customerMessageSvc.recordChannel(job.message_log_id, job.channel, 'sent', Number(job.recipient_count || 1));
  }
}

function markJobFailed(job, error) {
  const attempts = Number(job.attempts || 0);
  const maxAttempts = Number(job.max_attempts || 5);
  const terminal = error?.retryable === false || attempts >= maxAttempts;
  const retrySeconds = Math.min(3600, 30 * Math.pow(2, Math.max(0, attempts - 1)));
  db.prepare(`
    UPDATE notification_jobs
    SET status=?, locked_at=NULL, last_error=?,
        run_at=CASE WHEN ?='pending' THEN datetime('now', ?) ELSE run_at END,
        updated_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(
    terminal ? 'failed' : 'pending',
    String(error?.message || error || 'Pengiriman gagal').slice(0, 1000),
    terminal ? 'failed' : 'pending',
    `+${retrySeconds} seconds`,
    job.id
  );
  if (terminal && job.message_log_id) {
    customerMessageSvc.recordChannel(job.message_log_id, job.channel, 'failed', Number(job.recipient_count || 1));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processPendingJobs({ limit = 5, delayMs = 1200 } = {}) {
  if (workerRunning) return { skipped: true, reason: 'worker-busy' };
  workerRunning = true;
  let sent = 0;
  let failed = 0;
  try {
    recoverStaleJobs();
    const jobs = claimJobs(limit);
    for (let index = 0; index < jobs.length; index += 1) {
      const job = jobs[index];
      try {
        const result = await executeJob(job);
        if (result?.deferredUntil) {
          db.prepare("UPDATE notification_jobs SET status='pending',attempts=MAX(0,attempts-1),locked_at=NULL,run_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .run(result.deferredUntil, job.id);
        } else if (result?.discarded) {
          markJobDiscarded(job, result.reason);
        } else {
          markJobSent(job);
          sent += 1;
        }
      } catch (error) {
        markJobFailed(job, error);
        failed += 1;
        logger.warn(`[NotificationQueue] Job #${job.id} gagal: ${error.message || String(error)}`);
      }
      if (index < jobs.length - 1 && delayMs > 0) await sleep(delayMs);
    }
    return { claimed: jobs.length, sent, failed };
  } finally {
    workerRunning = false;
  }
}

function startWorker(options = {}) {
  if (workerTimer) return workerTimer;
  const intervalMs = Math.max(3000, Number(options.intervalMs || process.env.NOTIFICATION_QUEUE_INTERVAL_MS || 5000) || 5000);
  const run = () => processPendingJobs(options).catch((error) => {
    logger.error(`[NotificationQueue] Worker gagal: ${error.stack || error.message || error}`);
  });
  recoverStaleJobs();
  workerTimer = setInterval(run, intervalMs);
  if (typeof workerTimer.unref === 'function') workerTimer.unref();
  setImmediate(run);
  logger.info(`[NotificationQueue] Worker aktif setiap ${intervalMs} ms.`);
  return workerTimer;
}

function stopWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

function getQueueStats() {
  const rows = db.prepare(`
    SELECT status, COUNT(*) AS total FROM notification_jobs GROUP BY status
  `).all();
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.total || 0)]));
}

function retryJob(jobId) {
  const id = Number(jobId || 0);
  if (!Number.isFinite(id) || id <= 0) throw new Error('ID job tidak valid');
  const job = db.prepare('SELECT * FROM notification_jobs WHERE id=?').get(id);
  const result = db.prepare(`
    UPDATE notification_jobs
    SET status='pending', attempts=0, run_at=CURRENT_TIMESTAMP, locked_at=NULL,
        completed_at=NULL, last_error='', updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND status='failed'
  `).run(id);
  if (result.changes && job?.message_log_id) {
    customerMessageSvc.recordChannel(job.message_log_id, job.channel, 'failed', -Number(job.recipient_count || 1));
  }
  return result;
}

function dismissFailedJobs() {
  return db.prepare(`
    UPDATE notification_jobs
    SET status='discarded', locked_at=NULL,
        completed_at=COALESCE(completed_at, CURRENT_TIMESTAMP),
        updated_at=CURRENT_TIMESTAMP
    WHERE status='failed'
  `).run();
}

module.exports = {
  enqueueJob,
  enqueueWhatsappText,
  enqueueWhatsappTemplate,
  enqueuePushExternalIds,
  recoverStaleJobs,
  processPendingJobs,
  startWorker,
  stopWorker,
  getQueueStats,
  retryJob,
  dismissFailedJobs
};
