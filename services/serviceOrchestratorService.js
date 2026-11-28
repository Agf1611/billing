'use strict';

const db = require('../config/database');
const customerSvc = require('./customerService');
const networkSyncQueueSvc = require('./networkSyncQueueService');
const networkIntegrationSvc = require('./networkIntegrationService');
const { logger } = require('../config/logger');

const ACTIVE_WORKFLOW_STATUSES = ['pending', 'retry', 'processing'];

function safeJson(value, fallback = {}) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function normalizeId(value) {
  const id = Number(value || 0);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

function exceptionFingerprint(row) {
  return require('crypto').createHash('sha256').update(JSON.stringify([row.source_type,row.source_id,row.customer_id,row.severity,row.title,row.message,row.action_url])).digest('hex');
}

function observeException(input = {}) {
  const key=String(input.dedupeKey||'').trim().slice(0,240);
  if(!key)throw new Error('Kunci pengecualian operasional wajib diisi.');
  const data={source_type:String(input.sourceType||'system').slice(0,80),source_id:String(input.sourceId||'').slice(0,120),customer_id:normalizeId(input.customerId)||null,severity:['info','warning','critical'].includes(input.severity)?input.severity:'warning',title:String(input.title||'Perlu tindakan').slice(0,200),message:String(input.message||'').slice(0,1200),action_url:String(input.actionUrl||'').slice(0,500)};
  const fingerprint=exceptionFingerprint(data);
  return db.transaction(()=>{
    const previous=db.prepare('SELECT * FROM operational_exceptions WHERE dedupe_key=?').get(key);
    const state=previous?db.prepare('SELECT * FROM operational_exception_observations WHERE exception_id=?').get(previous.id):null;
    const suppressed=previous?.status==='resolved'&&state?.condition_present===1&&state.dismissed_fingerprint===fingerprint;
    const reopened=previous?.status==='resolved'&&!suppressed;
    const status=suppressed?'resolved':previous?.status==='acknowledged'?'acknowledged':'open';
    db.prepare("INSERT INTO operational_exceptions(dedupe_key,source_type,source_id,customer_id,severity,title,message,action_url,status) VALUES(@key,@source_type,@source_id,@customer_id,@severity,@title,@message,@action_url,@status) ON CONFLICT(dedupe_key) DO UPDATE SET source_type=excluded.source_type,source_id=excluded.source_id,customer_id=excluded.customer_id,severity=excluded.severity,title=excluded.title,message=excluded.message,action_url=excluded.action_url,status=excluded.status,last_seen_at=CURRENT_TIMESTAMP,occurrences=operational_exceptions.occurrences+@increment,resolved_at=CASE WHEN @reopened=1 THEN NULL ELSE operational_exceptions.resolved_at END,resolved_by=CASE WHEN @reopened=1 THEN '' ELSE operational_exceptions.resolved_by END,resolution_note=CASE WHEN @reopened=1 THEN '' ELSE operational_exceptions.resolution_note END,acknowledged_at=CASE WHEN @reopened=1 THEN NULL ELSE operational_exceptions.acknowledged_at END,acknowledged_by=CASE WHEN @reopened=1 THEN '' ELSE operational_exceptions.acknowledged_by END,updated_at=CURRENT_TIMESTAMP").run({...data,key,status,increment:reopened?1:0,reopened:reopened?1:0});
    const row=db.prepare('SELECT * FROM operational_exceptions WHERE dedupe_key=?').get(key);
    db.prepare("INSERT INTO operational_exception_observations(exception_id,observed_fingerprint,dismissed_fingerprint,condition_present) VALUES(?,?,?,1) ON CONFLICT(exception_id) DO UPDATE SET observed_fingerprint=excluded.observed_fingerprint,dismissed_fingerprint=excluded.dismissed_fingerprint,condition_present=1,updated_at=CURRENT_TIMESTAMP").run(row.id,fingerprint,suppressed?fingerprint:'');
    return row;
  }).immediate();
}

function openException(input = {}) { return observeException(input); }

function resolveExceptionByKey(dedupeKey, actor = 'Sistem', note = 'Kondisi kembali normal.') {
  return db.transaction(()=>{
    const key=String(dedupeKey||'');
    db.prepare("UPDATE operational_exception_observations SET condition_present=0,dismissed_fingerprint='',updated_at=CURRENT_TIMESTAMP WHERE exception_id=(SELECT id FROM operational_exceptions WHERE dedupe_key=?)").run(key);
    return db.prepare("UPDATE operational_exceptions SET status='resolved',resolved_at=CURRENT_TIMESTAMP,resolved_by=?,resolution_note=?,updated_at=CURRENT_TIMESTAMP WHERE dedupe_key=? AND status!='resolved'").run(String(actor||'Sistem').slice(0,120),String(note||'').slice(0,500),key);
  }).immediate();
}

function refreshHealthExceptions() {
  function identity(table,where){const hash=require('crypto').createHash('sha256');for(const row of db.prepare('SELECT id FROM '+table+' WHERE '+where+' ORDER BY id').iterate())hash.update(String(row.id)+',');return hash.digest('hex').slice(0,32);}
  const stalePayments = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM payment_attempts
    WHERE status IN ('pending','unknown','verifying')
      AND (expires_at IS NULL OR datetime(expires_at) <= datetime('now'))
      AND datetime(created_at) <= datetime('now', '-24 hours')
  `).get()?.count || 0);
  if (stalePayments > 0) {
    observeException({
      dedupeKey: 'health:stale-payments', sourceType: 'payment', sourceId: 'stale:'+identity('payment_attempts',"status IN ('pending','unknown','verifying') AND (expires_at IS NULL OR datetime(expires_at)<=datetime('now')) AND datetime(created_at)<=datetime('now','-24 hours')"), severity: 'warning',
      title: `${stalePayments} pembayaran tertahan`,
      message: 'Percobaan pembayaran berusia lebih dari 24 jam masih berstatus pending, unknown, atau verifying.',
      actionUrl: '/admin/payments/doku-review'
    });
  } else resolveExceptionByKey('health:stale-payments');

  const failedNotifications = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM notification_jobs
    WHERE status='failed' AND datetime(updated_at) >= datetime('now', '-24 hours')
  `).get()?.count || 0);
  if (failedNotifications > 0) {
    observeException({
      dedupeKey: 'health:failed-notifications', sourceType: 'notification', sourceId: '24h:'+identity('notification_jobs',"status='failed' AND datetime(updated_at)>=datetime('now','-24 hours')"), severity: 'warning',
      title: `${failedNotifications} notifikasi gagal dalam 24 jam`,
      message: 'Periksa koneksi WhatsApp, Push, tujuan penerima, dan antrean pesan sebelum mengirim ulang.',
      actionUrl: '/admin/customer-messages?status=failed'
    });
  } else resolveExceptionByKey('health:failed-notifications');

  const failedNetworkSyncs = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM network_sync_jobs
    WHERE status='failed'
  `).get()?.count || 0);
  if (failedNetworkSyncs > 0) {
    observeException({
      dedupeKey: 'health:failed-network-sync', sourceType: 'network_sync', sourceId: 'failed:'+identity('network_sync_jobs',"status='failed'"), severity: 'critical',
      title: `${failedNetworkSyncs} sinkronisasi jaringan gagal`,
      message: 'Periksa koneksi router, konfigurasi pelanggan, dan pesan kegagalan sebelum menjalankan sinkronisasi ulang.',
      actionUrl: '/admin/monitoring'
    });
  } else resolveExceptionByKey('health:failed-network-sync');

  const overdueTickets = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM tickets
    WHERE archived_at IS NULL
      AND status IN ('open','assigned','en_route','in_progress','waiting_customer')
      AND (
        (first_response_at IS NULL AND response_due_at IS NOT NULL AND datetime(response_due_at) < CURRENT_TIMESTAMP)
        OR (resolution_due_at IS NOT NULL AND datetime(resolution_due_at) < CURRENT_TIMESTAMP)
      )
  `).get()?.count || 0);
  if (overdueTickets > 0) {
    observeException({
      dedupeKey: 'health:overdue-tickets', sourceType: 'ticket', sourceId: 'sla:'+identity('tickets',"archived_at IS NULL AND status IN ('open','assigned','en_route','in_progress','waiting_customer') AND ((first_response_at IS NULL AND response_due_at IS NOT NULL AND datetime(response_due_at)<CURRENT_TIMESTAMP) OR (resolution_due_at IS NOT NULL AND datetime(resolution_due_at)<CURRENT_TIMESTAMP))"), severity: 'critical',
      title: `${overdueTickets} tiket melewati SLA`,
      message: 'Tinjau tiket yang belum mendapat respons atau belum selesai melewati batas waktu layanan.',
      actionUrl: '/admin/tickets?status=late'
    });
  } else resolveExceptionByKey('health:overdue-tickets');

  const overdueTechnicianTasks = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM technician_tasks
    WHERE status IN ('assigned','en_route','in_progress','waiting_customer')
      AND due_date IS NOT NULL
      AND date(due_date) < date('now','localtime')
  `).get()?.count || 0);
  if (overdueTechnicianTasks > 0) {
    observeException({
      dedupeKey: 'health:overdue-technician-tasks', sourceType: 'technician_task', sourceId: 'due_date:'+identity('technician_tasks',"status IN ('assigned','en_route','in_progress','waiting_customer') AND due_date IS NOT NULL AND date(due_date)<date('now','localtime')"), severity: 'warning',
      title: `${overdueTechnicianTasks} tugas teknisi lewat deadline`,
      message: 'Periksa penugasan teknisi, progres lapangan, dan jadwal kunjungan yang belum diselesaikan.',
      actionUrl: '/admin/technician-tasks'
    });
  } else resolveExceptionByKey('health:overdue-technician-tasks');

  return { stalePayments, failedNotifications, failedNetworkSyncs, overdueTickets, overdueTechnicianTasks };
}

function enqueuePaymentActivation(invoiceId, options = {}) {
  const id = normalizeId(invoiceId);
  if (!id) throw new Error('Invoice untuk orkestrasi tidak valid.');
  const invoice = db.prepare('SELECT id, customer_id, status FROM invoices WHERE id=?').get(id);
  if (!invoice) throw new Error('Invoice untuk orkestrasi tidak ditemukan.');
  const workflowKey = `payment-activation:${id}`;
  const context = JSON.stringify({
    paidBy: String(options.paidBy || '').slice(0, 120),
    paymentChannel: String(options.paymentChannel || '').slice(0, 50),
    paymentProvider: String(options.paymentProvider || '').slice(0, 50)
  });
  db.prepare(`
    INSERT INTO service_workflows (
      workflow_key, workflow_type, customer_id, invoice_id, trigger_type,
      status, current_step, attempts, run_at, last_error, context_json
    ) VALUES (?, 'payment_activation', ?, ?, ?, 'pending', 'validate_payment', 0, CURRENT_TIMESTAMP, '', ?)
    ON CONFLICT(workflow_key) DO UPDATE SET
      customer_id=excluded.customer_id,
      trigger_type=excluded.trigger_type,
      status=CASE WHEN service_workflows.status='processing' THEN service_workflows.status ELSE 'pending' END,
      current_step=CASE WHEN service_workflows.status='processing' THEN service_workflows.current_step ELSE 'validate_payment' END,
      attempts=CASE WHEN service_workflows.status='processing' THEN service_workflows.attempts ELSE 0 END,
      run_at=CURRENT_TIMESTAMP,
      locked_at=CASE WHEN service_workflows.status='processing' THEN service_workflows.locked_at ELSE NULL END,
      last_error=CASE WHEN service_workflows.status='processing' THEN service_workflows.last_error ELSE '' END,
      context_json=excluded.context_json,
      completed_at=CASE WHEN service_workflows.status='processing' THEN service_workflows.completed_at ELSE NULL END,
      updated_at=CURRENT_TIMESTAMP
  `).run(workflowKey, invoice.customer_id, id, String(options.triggerType || 'payment').slice(0, 50), context);
  return db.prepare('SELECT * FROM service_workflows WHERE workflow_key=?').get(workflowKey);
}

function beginStep(workflowId, stepKey) {
  db.prepare(`
    INSERT INTO service_workflow_steps (workflow_id, step_key, status, attempts, started_at)
    VALUES (?, ?, 'processing', 1, CURRENT_TIMESTAMP)
    ON CONFLICT(workflow_id, step_key) DO UPDATE SET
      status='processing', attempts=service_workflow_steps.attempts+1,
      message='', started_at=CURRENT_TIMESTAMP, completed_at=NULL, updated_at=CURRENT_TIMESTAMP
  `).run(workflowId, stepKey);
  db.prepare("UPDATE service_workflows SET current_step=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(stepKey, workflowId);
}

function finishStep(workflowId, stepKey, message = '') {
  db.prepare(`
    UPDATE service_workflow_steps
    SET status='completed', message=?, completed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
    WHERE workflow_id=? AND step_key=?
  `).run(String(message || '').slice(0, 500), workflowId, stepKey);
}

async function runStep(workflow, stepKey, handler) {
  beginStep(workflow.id, stepKey);
  try {
    const result = await handler();
    finishStep(workflow.id, stepKey, result?.message || 'Selesai');
    return result || {};
  } catch (error) {
    db.prepare(`
      UPDATE service_workflow_steps SET status='failed', message=?, updated_at=CURRENT_TIMESTAMP
      WHERE workflow_id=? AND step_key=?
    `).run(String(error?.message || error || 'Langkah gagal').slice(0, 500), workflow.id, stepKey);
    throw error;
  }
}

function getCustomerPaymentState(customerId) {
  const customer = db.prepare(`
    SELECT id, name, status, customer_type, connection_type, network_sync_status,
           isolate_day, auto_isolate, isolation_hold_mode, isolation_hold_until,billing_type
    FROM customers WHERE id=?
  `).get(customerId);
  if (!customer) throw new Error('Pelanggan tidak ditemukan.');
  const overdue = require('./customerServiceHealth').countDueInvoices(customer,
    db.prepare("SELECT * FROM invoices WHERE customer_id=? AND status='unpaid'").all(customerId));
  const holdMode = String(customer.isolation_hold_mode || '').toLowerCase();
  const holdActive = holdMode === 'manual' || (holdMode === 'grace' && Boolean(db.prepare(`
    SELECT 1 AS active WHERE datetime(?) > datetime('now')
  `).get(customer.isolation_hold_until)?.active));
  const billingStatus = overdue > 0 ? (holdActive ? 'grace' : 'overdue') : 'clear';
  let desiredStatus = String(customer.status || 'unknown').toLowerCase();
  if (String(customer.customer_type || '').toLowerCase() === 'survey') desiredStatus = 'inactive';
  else if (desiredStatus !== 'inactive') desiredStatus = overdue > 0 && !holdActive && Number(customer.auto_isolate || 0) === 1
    ? 'suspended'
    : 'active';
  if(customer.billing_type==='package' && desiredStatus!=='inactive') {
    const pack=require('./prepaidPackageService').state(customer);
    desiredStatus=pack.active || pack.pending || holdActive || Number(customer.auto_isolate)===0 ? customer.status : 'suspended';
  }
  return { customer, overdue, holdActive, billingStatus, desiredStatus };
}

function projectCustomerState(customerId, reason = '') {
  const state = getCustomerPaymentState(customerId);
  const actualStatus = String(state.customer.status || 'unknown').toLowerCase();
  const networkStatus = String(state.customer.network_sync_status || 'unknown').toLowerCase() || 'unknown';
  db.prepare(`
    INSERT INTO customer_service_states (
      customer_id, desired_status, actual_status, billing_status, network_status,
      status_reason, observed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(customer_id) DO UPDATE SET
      desired_status=excluded.desired_status,
      actual_status=excluded.actual_status,
      billing_status=excluded.billing_status,
      network_status=excluded.network_status,
      status_reason=excluded.status_reason,
      observed_at=CURRENT_TIMESTAMP,
      updated_at=CURRENT_TIMESTAMP
  `).run(customerId, state.desiredStatus, actualStatus, state.billingStatus, networkStatus, String(reason || '').slice(0, 500));
  const mismatchKey = `service-state-mismatch:${customerId}`;
  if (state.desiredStatus !== actualStatus) {
    openException({
      dedupeKey: mismatchKey,
      sourceType: 'service_state',
      sourceId: String(customerId),
      customerId,
      severity: 'warning',
      title: `Status layanan ${state.customer.name} tidak sinkron`,
      message: `Seharusnya ${state.desiredStatus}, tetapi billing mencatat ${actualStatus}. ${reason || ''}`.trim(),
      actionUrl: `/admin/customers?search=${encodeURIComponent(state.customer.name || customerId)}`
    });
  } else {
    resolveExceptionByKey(mismatchKey);
  }
  return { ...state, actualStatus, networkStatus };
}

async function processPaymentActivation(workflow) {
  const validation = await runStep(workflow, 'validate_payment', async () => {
    const invoice = db.prepare(`
      SELECT i.*, c.name AS customer_name
      FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE i.id=?
    `).get(workflow.invoice_id);
    if (!invoice) throw new Error('Tagihan tidak ditemukan.');
    if (String(invoice.status || '').toLowerCase() !== 'paid') throw new Error('Tagihan belum berstatus lunas.');
    if (!Number(invoice.financial_account_id || 0)) throw new Error('Pembayaran belum memiliki tujuan saldo.');
    const journal = db.prepare(`
      SELECT id FROM bookkeeping_entries
      WHERE invoice_id=? AND source_type='invoice' AND COALESCE(status,'posted')='posted'
      LIMIT 1
    `).get(invoice.id);
    if (!journal) throw new Error('Jurnal pembayaran belum terbentuk.');
    return { invoice, message: 'Pembayaran dan jurnal valid.' };
  });

  const serviceState = getCustomerPaymentState(workflow.customer_id);
  await runStep(workflow, 'restore_service', async () => {
    if (serviceState.overdue > 0 && !serviceState.holdActive) {
      openException({
        dedupeKey: `payment-still-overdue:${workflow.customer_id}`,
        sourceType: 'billing',
        sourceId: String(workflow.invoice_id || ''),
        customerId: workflow.customer_id,
        severity: 'info',
        title: `${serviceState.customer.name} masih memiliki tagihan jatuh tempo`,
        message: `Pembayaran INV-${workflow.invoice_id} diterima, tetapi masih ada ${serviceState.overdue} tagihan jatuh tempo. Layanan tidak dibuka otomatis.`,
        actionUrl: `/admin/billing?search=${encodeURIComponent(serviceState.customer.name)}`
      });
      return { message: `Tetap isolir: ${serviceState.overdue} tagihan jatuh tempo.` };
    }
    resolveExceptionByKey(`payment-still-overdue:${workflow.customer_id}`);
    const currentStatus = String(serviceState.customer.status || '').toLowerCase();
    if (currentStatus === 'inactive') {
      openException({
        dedupeKey: `payment-inactive-customer:${workflow.customer_id}`,
        sourceType: 'customer', sourceId: String(workflow.customer_id), customerId: workflow.customer_id,
        severity: 'warning', title: `Pembayaran diterima untuk pelanggan nonaktif`,
        message: `${serviceState.customer.name} tidak dibuka otomatis karena status pelanggan nonaktif.`,
        actionUrl: `/admin/customers?search=${encodeURIComponent(serviceState.customer.name || workflow.customer_id)}`
      });
      return { message: 'Pelanggan nonaktif memerlukan keputusan admin.' };
    }
    if (currentStatus === 'suspended') {
      await customerSvc.activateCustomer(workflow.customer_id);
      return { message: 'Layanan berhasil diaktifkan dan disinkronkan.' };
    }
    require('./prepaidPackageService').activated(workflow.customer_id,false);
    return { message: 'Layanan sudah aktif.' };
  });

  await runStep(workflow, 'queue_network_sync', async () => {
    const queued = networkSyncQueueSvc.enqueue(workflow.customer_id, 'provision');
    return { message: queued ? 'Sinkronisasi lanjutan masuk antrean.' : 'Jenis layanan dikelola oleh alur aktivasi utama.' };
  });

  await runStep(workflow, 'verify_network', async () => {
    const current = db.prepare('SELECT status FROM customers WHERE id=?').get(workflow.customer_id);
    if (current?.status !== 'active') return { message: 'Layanan belum dibuka; ikuti keputusan status pelanggan dan tagihannya.' };
    const result = await require('./customerActivationService').verify(workflow.customer_id, { retry: true, repairIsolationOnly:true });
    if (!result.ok) throw new Error(`Pembayaran sudah lunas; pemulihan jaringan belum berhasil: ${result.message}`);
    return result;
  });

  await runStep(workflow, 'refresh_acs', async () => {
    const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(workflow.customer_id);
    const acsIdentity = String(customer?.genieacs_tag || customer?.pppoe_username || '').trim();
    if (!acsIdentity) return { message: 'Pelanggan tidak memiliki identitas ACS.' };
    const exceptionKey = `acs-refresh:${workflow.customer_id}`;
    try {
      const result = await networkIntegrationSvc.syncGenieAcsCustomer(customer, 'payment_activation');
      if (result?.skipped) return { message: result.message || 'Refresh ACS dilewati.' };
      resolveExceptionByKey(exceptionKey, 'Service Orchestrator', 'ACS kembali terhubung.');
      return { message: result?.message || 'Perangkat ACS berhasil diperbarui.' };
    } catch (error) {
      // ACS dipakai untuk observabilitas perangkat, bukan syarat pelanggan memperoleh internet.
      // Kegagalan tetap terlihat di pusat tindakan tanpa membatalkan aktivasi layanan.
      openException({
        dedupeKey: exceptionKey,
        sourceType: 'genieacs', sourceId: acsIdentity, customerId: workflow.customer_id,
        severity: 'warning', title: `ACS ${customer?.name || acsIdentity} belum tersinkron`,
        message: String(error?.message || error || 'Refresh ACS gagal'),
        actionUrl: `/admin/customers?search=${encodeURIComponent(customer?.name || acsIdentity)}`
      });
      return { message: 'Layanan aktif; refresh ACS perlu ditindaklanjuti.' };
    }
  });

  await runStep(workflow, 'project_service_state', async () => {
    const projected = projectCustomerState(workflow.customer_id, `Pembayaran INV-${validation.invoice.id} diproses.`);
    return { message: `Status aktual ${projected.actualStatus}; target ${projected.desiredStatus}.` };
  });
}

async function executeWorkflow(workflow) {
  if (workflow.workflow_type === 'payment_activation') return processPaymentActivation(workflow);
  throw new Error(`Jenis workflow ${workflow.workflow_type} belum didukung.`);
}

async function processDue(limit = 10) {
  db.prepare(`
    UPDATE service_workflows SET status='retry', locked_at=NULL, run_at=CURRENT_TIMESTAMP,
      last_error='Workflow dilanjutkan setelah worker terhenti.', updated_at=CURRENT_TIMESTAMP
    WHERE status='processing' AND (locked_at IS NULL OR datetime(locked_at) <= datetime('now', '-15 minutes'))
  `).run();
  const jobs = db.prepare(`
    SELECT * FROM service_workflows
    WHERE status IN ('pending','retry') AND datetime(run_at) <= datetime('now')
    ORDER BY datetime(run_at), id LIMIT ?
  `).all(Math.max(1, Math.min(50, Number(limit) || 10)));
  const summary = { scanned: jobs.length, completed: 0, retried: 0, failed: 0 };
  for (const job of jobs) {
    const lockToken = new Date().toISOString();
    const claim = db.prepare(`
      UPDATE service_workflows SET status='processing', locked_at=?, updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND status IN ('pending','retry') AND datetime(run_at) <= datetime('now')
    `).run(lockToken, job.id);
    if (!claim.changes) continue;
    try {
      await executeWorkflow({ ...job, context: safeJson(job.context_json) });
      db.prepare(`
        UPDATE service_workflows SET status='completed', current_step='completed', locked_at=NULL,
          last_error='', completed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='processing' AND locked_at=?
      `).run(job.id, lockToken);
      resolveExceptionByKey(`workflow:${job.workflow_key}`);
      summary.completed += 1;
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const exhausted = attempts >= Number(job.max_attempts || 8);
      const delayMinutes = Math.min(360, Math.max(1, 2 ** Math.min(attempts, 8)));
      const message = String(error?.message || error || 'Workflow gagal').slice(0, 1000);
      db.prepare(`
        UPDATE service_workflows SET status=?, attempts=?, run_at=datetime('now', ?), locked_at=NULL,
          last_error=?, updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND status='processing' AND locked_at=?
      `).run(exhausted ? 'failed' : 'retry', attempts, `+${delayMinutes} minutes`, message, job.id, lockToken);
      // Surface a failed activation on its first retry, not hours later after all retries.
      openException({
        dedupeKey: `workflow:${job.workflow_key}`,
        sourceType: 'workflow', sourceId: String(job.id), customerId: job.customer_id,
        severity: exhausted ? 'critical' : 'warning', title: exhausted ? 'Otomatisasi layanan gagal' : 'Aktivasi layanan perlu ditindaklanjuti',
        message: `${job.workflow_type}: ${message}`,
        actionUrl: '/admin/service-operations'
      });
      if (exhausted) {
        summary.failed += 1;
      } else {
        summary.retried += 1;
      }
      logger.warn(`[ServiceOrchestrator] Workflow ${job.workflow_key} gagal (${attempts}/${job.max_attempts}): ${message}`);
    }
  }
  return summary;
}

function getOverview() {
  const workflowCounts = Object.fromEntries(db.prepare(`
    SELECT status, COUNT(*) AS count FROM service_workflows GROUP BY status
  `).all().map((row) => [row.status, Number(row.count || 0)]));
  const openExceptions = Number(db.prepare("SELECT COUNT(*) AS count FROM operational_exceptions WHERE status IN ('open','acknowledged')").get()?.count || 0);
  const criticalExceptions = Number(db.prepare("SELECT COUNT(*) AS count FROM operational_exceptions WHERE status IN ('open','acknowledged') AND severity='critical'").get()?.count || 0);
  const stateMismatches = Number(db.prepare('SELECT COUNT(*) AS count FROM customer_service_states WHERE desired_status!=actual_status').get()?.count || 0);
  const stalePayments = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM payment_attempts
    WHERE status IN ('pending','unknown','verifying')
      AND (expires_at IS NULL OR datetime(expires_at) <= datetime('now'))
      AND datetime(created_at) <= datetime('now', '-24 hours')
  `).get()?.count || 0);
  const failedNotifications = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM notification_jobs
    WHERE status='failed' AND datetime(updated_at) >= datetime('now', '-24 hours')
  `).get()?.count || 0);
  return {
    workflowCounts,
    activeWorkflows: ACTIVE_WORKFLOW_STATUSES.reduce((sum, key) => sum + Number(workflowCounts[key] || 0), 0),
    failedWorkflows: Number(workflowCounts.failed || 0),
    openExceptions,
    criticalExceptions,
    stateMismatches,
    stalePayments,
    failedNotifications
  };
}

function listActionItems(limit = 100) {
  return db.prepare(`
    SELECT e.*, c.name AS customer_name
    FROM operational_exceptions e
    LEFT JOIN customers c ON c.id=e.customer_id
    WHERE e.status IN ('open','acknowledged')
    ORDER BY CASE e.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
             datetime(e.last_seen_at) DESC, e.id DESC
    LIMIT ?
  `).all(Math.max(1, Math.min(500, Number(limit) || 100)));
}

function listWorkflows(limit = 100) {
  return db.prepare(`
    SELECT w.*, c.name AS customer_name, i.amount AS invoice_amount
    FROM service_workflows w
    LEFT JOIN customers c ON c.id=w.customer_id
    LEFT JOIN invoices i ON i.id=w.invoice_id
    ORDER BY datetime(w.updated_at) DESC, w.id DESC LIMIT ?
  `).all(Math.max(1, Math.min(500, Number(limit) || 100)));
}

function listResolvedItems(limit = 30) {
  return db.prepare(`SELECT e.*, c.name AS customer_name, o.condition_present FROM operational_exceptions e
    LEFT JOIN customers c ON c.id=e.customer_id LEFT JOIN operational_exception_observations o ON o.exception_id=e.id WHERE e.status='resolved'
    ORDER BY datetime(e.resolved_at) DESC, e.id DESC LIMIT ?`)
    .all(Math.max(1, Math.min(100, Number(limit) || 30)));
}

function retryWorkflow(id) {
  return db.prepare(`
    UPDATE service_workflows SET status='pending', attempts=0, run_at=CURRENT_TIMESTAMP,
      locked_at=NULL, last_error='', completed_at=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND status IN ('failed','retry')
  `).run(normalizeId(id));
}

function previewWorkflowRetries(input) {
  const values = Array.isArray(input) ? input : input == null ? [] : [input];
  if (!values.length || values.length > 25 || values.some(v => !['string','number'].includes(typeof v) || !/^[1-9]\d*$/.test(String(v)) || !normalizeId(v))) {
    throw new Error('Pilih 1 sampai 25 proses dengan ID yang valid.');
  }
  const ids = [...new Set(values.map(Number))].sort((a,b) => a-b);
  const states = [];
  const items = ids.map(id => {
    const job = db.prepare('SELECT * FROM service_workflows WHERE id=?').get(id);
    const customer = job && db.prepare(`SELECT c.id,c.name,c.customer_code,c.status,c.connection_type,c.router_id,c.pppoe_username,
      c.normal_pppoe_profile,c.speed_boost_profile,c.speed_boost_until,c.isolate_day,c.isolation_hold_mode,c.isolation_hold_until,
      p.pppoe_profile AS package_profile,r.name AS router_name,r.is_active AS router_active
      FROM customers c LEFT JOIN packages p ON p.id=c.package_id LEFT JOIN routers r ON r.id=c.router_id WHERE c.id=?`).get(job.customer_id);
    const invoice = job && db.prepare('SELECT id,status,financial_account_id FROM invoices WHERE id=? AND customer_id=?').get(job.invoice_id,job.customer_id);
    const journal = invoice && db.prepare("SELECT id FROM bookkeeping_entries WHERE invoice_id=? AND source_type='invoice' AND COALESCE(status,'posted')='posted'").get(invoice.id);
    const unpaid = customer ? db.prepare("SELECT id,due_date,due_day_snapshot,period_month,period_year FROM invoices WHERE customer_id=? AND status='unpaid' ORDER BY id").all(customer.id) : [];
    const overdue = customer ? require('./customerServiceHealth').countDueInvoices(customer,unpaid) : 0;
    const boostActive = Boolean(customer?.speed_boost_profile && Date.parse(customer.speed_boost_until)>Date.now());
    const profile = customer && (boostActive ? customer.speed_boost_profile : customer.normal_pppoe_profile || customer.package_profile);
    let blocked = '';
    if (!job || !customer) blocked = 'Proses atau pelanggan tidak ditemukan.';
    else if (!['failed','retry'].includes(job.status)) blocked = 'Proses sudah selesai, sedang berjalan, atau sudah masuk antrean.';
    else if (job.workflow_type !== 'payment_activation' || (customer.connection_type || 'pppoe') !== 'pppoe') blocked = 'Ulangi satu per satu: tindakan massal ini khusus pemulihan PPPoE setelah pembayaran.';
    else if (!invoice || invoice.status !== 'paid' || !invoice.financial_account_id || !journal) blocked = 'Pembayaran lunas dan jurnal yang valid belum lengkap.';
    else if (!['active','suspended'].includes(customer.status)) blocked = 'Status pelanggan memerlukan keputusan admin terlebih dahulu.';
    else if (!customer.router_id || customer.router_active !== 1 || !customer.pppoe_username || !profile) blocked = 'Router, akun PPPoE, atau profil tujuan belum lengkap.';
    else if (customerSvc.getIsolationHoldState(customer).active) blocked = 'Ada kebijakan kelonggaran; periksa pelanggan satu per satu.';
    else if (overdue) blocked = 'Masih ada tagihan jatuh tempo atau tanggal tagihan belum valid.';
    states.push({job,customer,invoice,journal,unpaid,overdue,boostActive,profile});
    return {id,customerId:customer?.id,customerName:customer?.name || `Proses #${id}`,customerCode:customer?.customer_code || '',
      invoiceId:job?.invoice_id,routerId:customer?.router_id,routerName:customer?.router_name || 'Belum dipilih',
      username:customer?.pppoe_username || '',profile:profile || '',status:job?.status || '',blocked,
      action:'Antrekan pemulihan dan verifikasi profil PPPoE'};
  });
  const eligible = items.filter(item => !item.blocked).length;
  return {ids,items,eligible,blocked:items.length-eligible,
    fingerprint:require('crypto').createHash('sha256').update(JSON.stringify(states)).digest('hex')};
}

function retryWorkflows(input, expectedFingerprint) {
  // ponytail: queue at most 25 existing PPPoE workflows; the worker owns network changes.
  return db.transaction(() => {
    const preview = previewWorkflowRetries(input);
    if (!expectedFingerprint || preview.fingerprint !== expectedFingerprint) throw new Error('Data berubah sejak pratinjau. Periksa kembali sebelum mengantrekan.');
    if (!preview.eligible) throw new Error('Tidak ada proses yang aman untuk diantrekan ulang.');
    const queued = [];
    for (const item of preview.items.filter(item => !item.blocked)) {
      if (retryWorkflow(item.id).changes !== 1) throw new Error('Status proses berubah. Buat pratinjau baru.');
      queued.push(item.id);
    }
    return {queued,blocked:preview.blocked};
  }).immediate();
}

function acknowledgeException(id, actor = 'Admin') {
  return db.prepare(`
    UPDATE operational_exceptions SET status='acknowledged', acknowledged_at=CURRENT_TIMESTAMP,
      acknowledged_by=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='open'
  `).run(String(actor || 'Admin').slice(0, 120), normalizeId(id));
}

function resolveException(id, actor = 'Admin', note = '') {
  const resolutionNote = String(note || '').trim().slice(0, 500);
  if (!resolutionNote) throw new Error('Catatan hasil penanganan wajib diisi sebelum menutup masalah.');
  return db.transaction(()=>{
    const row=db.prepare("SELECT * FROM operational_exceptions WHERE id=? AND status IN ('open','acknowledged')").get(normalizeId(id));
    if(!row)return {changes:0};
    const state=db.prepare('SELECT observed_fingerprint FROM operational_exception_observations WHERE exception_id=?').get(row.id);
    const fingerprint=state?.observed_fingerprint||exceptionFingerprint(row);
    db.prepare("INSERT INTO operational_exception_observations(exception_id,observed_fingerprint,dismissed_fingerprint,condition_present) VALUES(?,?,?,1) ON CONFLICT(exception_id) DO UPDATE SET dismissed_fingerprint=excluded.dismissed_fingerprint,updated_at=CURRENT_TIMESTAMP").run(row.id,fingerprint,fingerprint);
    return db.prepare("UPDATE operational_exceptions SET status='resolved',resolved_at=CURRENT_TIMESTAMP,resolved_by=?,resolution_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(String(actor||'Admin').slice(0,120),resolutionNote,row.id);
  }).immediate();
}

let workerStarted = false;
function startWorker({ startDelayMs = 30000 } = {}) {
  if (workerStarted) return false;
  workerStarted = true;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await networkSyncQueueSvc.processDue(10);
      await processDue(15);
    } catch (error) { logger.warn(`[ServiceOrchestrator] Worker: ${error.message}`); }
    finally { busy = false; }
  };
  const start = setTimeout(() => {
    tick();
    const interval = setInterval(tick, 60000);
    interval.unref?.();
  }, startDelayMs);
  start.unref?.();
  return true;
}

module.exports = {
  startWorker,
  enqueuePaymentActivation,
  processDue,
  projectCustomerState,
  getOverview,
  listActionItems,
  listResolvedItems,
  listWorkflows,
  retryWorkflow,
  previewWorkflowRetries,
  retryWorkflows,
  acknowledgeException,
  resolveException,
  openException,
  observeException,
  refreshHealthExceptions,
  resolveExceptionByKey
};
