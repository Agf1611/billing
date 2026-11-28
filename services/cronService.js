/**
 * Service: Penjadwalan Tugas Otomatis (Cron)
 */
const cron = require('node-cron');
const billingSvc = require('./billingService');
const { logger } = require('../config/logger');

const customerSvc = require('./customerService');
const packageChangeSvc = require('./packageChangeService');
const mikrotikService = require('./mikrotikService');
const usageSvc = require('./usageService');
const databaseMaintenanceSvc = require('./databaseMaintenanceService');
const agentVoucherCleanupSvc = require('./agentVoucherCleanupService');
const whatsappTemplateMedia = require('./whatsappTemplateMediaService');
const notificationQueue = require('./notificationQueueService');
const reminderEligibility = require('./billingReminderEligibilityService');
const nocMonitoringSvc = require('./nocMonitoringService');
const ticketSvc = require('./ticketService');
const { notifyTicketSlaBreach } = require('./adminPaymentNotificationService');
const isolationWhatsappNotificationSvc = require('./isolationWhatsappNotificationService');
const networkSyncQueueSvc = require('./networkSyncQueueService');
const serviceOrchestratorSvc = require('./serviceOrchestratorService');
const networkIntegrationSvc = require('./networkIntegrationService');
const { getSetting } = require('../config/settingsManager');
const { hasStaticQrisEnabled } = require('./qrisService');
const {
  buildCustomerCheckBillingLink,
  buildCustomerInvoiceCheckBillingLink,
  buildCustomerPortalLoginLink,
  buildPublicInvoicePrintLink,
  formatInvoiceDueDate,
  defaultBillingWhatsappTemplate,
  defaultDueReminderWhatsappTemplate,
  defaultIsolationWhatsappTemplate,
  fillWhatsappTemplate,
  ensureDueDateLine
} = require('./publicLinkService');

let fupCheckRunning = false;
let agentVoucherCleanupRunning = false;
let ticketMaintenanceRunning = false;
let ticketCustomerWaitRunning = false;
let isolationWatchdogRunning = false;
let serviceOrchestratorRunning = false;

function getEffectiveCustomerBillingDay(rawDay, month, year) {
  const day = Number(rawDay || 0) || Number(getSetting('isolir_day', 10) || 10) || 10;
  return billingSvc.getEffectiveBillingDay(day, month, year);
}

function isCustomerInInstallationMonth(customer, month, year) {
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(String(customer?.install_date || '').trim());
  if (!match) return false;
  return Number(match[1]) === Number(year) && Number(match[2]) === Number(month);
}

function startOfLocalDay(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function getDaysUntilInvoiceDue(invoice, customer, today = new Date()) {
  const dueAt = billingSvc.getInvoiceDueDate(invoice, customer?.isolate_day);
  if (!dueAt) return null;
  const current = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(today);
  const parts = Object.fromEntries(current.map(part => [part.type, part.value]));
  // Invoice due dates are calendar dates; compare them with the WIB calendar.
  return Math.round((Date.UTC(dueAt.getFullYear(), dueAt.getMonth(), dueAt.getDate())
    - Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))) / 86400000);
}

function normalizeReminderDays(value, fallback = [3]) {
  const values = Array.isArray(value) ? value : String(value ?? '').split(',');
  const days = [...new Set(values
    .map((item) => Number(String(item).trim()))
    .filter((day) => [7, 3, 2, 1].includes(day)))]
    .sort((a, b) => b - a);
  return days.length ? days : [...fallback];
}

function isCustomerSpeedBoostActive(customer, now = new Date()) {
  const profile = String(customer?.speed_boost_profile || '').trim();
  if (!profile) return false;
  const untilRaw = String(customer?.speed_boost_until || '').trim();
  if (!untilRaw) return false;
  const until = new Date(untilRaw);
  return !Number.isNaN(until.getTime()) && until.getTime() > now.getTime();
}

// Helper: Random delay generator untuk smart rate limiting
function getRandomDelay(baseDelayMs, varianceMs = 3000) {
  const minDelay = Math.max(baseDelayMs - varianceMs, 2000);
  const maxDelay = baseDelayMs + varianceMs;
  return Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
}

// Helper: Exponential backoff untuk error handling
function getBackoffDelay(attemptCount, baseDelayMs = 2000) {
  const maxDelay = 30000;
  const delay = Math.min(baseDelayMs * Math.pow(2, attemptCount), maxDelay);
  return delay + Math.floor(Math.random() * 1000);
}

// Helper: Cek apakah error adalah permanent (tidak perlu retry)
function isPermanentError(errorMessage) {
  const permanentErrorPatterns = [
    /invalid.*number/i,
    /number.*not.*found/i,
    /phone.*not.*exist/i,
    /blocked/i,
    /banned/i,
    /not.*registered/i,
    /user.*not.*found/i,
    /404/i,
    /400/i
  ];
  return permanentErrorPatterns.some(pattern => pattern.test(errorMessage));
}

async function sendCustomerWhatsapp(phone, message, templateKey = '', options = {}) {
  if (!getSetting('whatsapp_enabled', false)) return false;
  if (options.immediate === true) return Boolean(await whatsappTemplateMedia.sendTemplateMessage(
    phone,
    String(message || '').trim(),
    templateKey,
    options
  ));
  return Boolean(notificationQueue.enqueueWhatsappTemplate(
    phone,
    String(message || '').trim(),
    templateKey,
    { baseUrl: options.baseUrl || '', reminderGuard: options.reminderGuard },
    options.queue || {}
  )?.id);
}

function buildInvoicePeriods(invoices = []) {
  const periods = (Array.isArray(invoices) ? invoices : [])
    .map((inv) => `${inv.period_month}/${inv.period_year}`)
    .filter(Boolean);
  return periods.length ? periods.join(', ') : '-';
}

function formatRupiahValue(value) {
  return Number(Math.max(0, Number(value || 0) || 0)).toLocaleString('id-ID');
}

function buildPaymentGuideMessage() {
  return "Pilih metode pembayaran dan ikuti nominal yang tertera di halaman Cek & Bayar.";
}

function buildWhatsappMessageContext(customer, invoices = []) {
  const invoiceList = Array.isArray(invoices) ? invoices.filter(Boolean) : [];
  const primaryInvoice = invoiceList[0] || null;
  const totalTagihan = invoiceList.reduce((sum, inv) => sum + (Number(inv.amount || 0) || 0), 0);
  const groupLink = String(getSetting('whatsapp_group_invite_link', '') || '').trim();
  return {
    nama: customer?.name || 'Pelanggan',
    id_pelanggan: require('./publicLinkService').customerMessageCode(customer),
    paket: String(customer?.package_name || primaryInvoice?.package_name || '-').trim() || '-',
    tagihan: Number(totalTagihan || 0).toLocaleString('id-ID'),
    rincian: buildInvoicePeriods(invoiceList),
    jatuh_tempo: primaryInvoice ? formatInvoiceDueDate(primaryInvoice, customer) : '-',
    link: buildCustomerCheckBillingLink(customer),
    portal_link: buildCustomerPortalLoginLink(),
    invoice_link: primaryInvoice ? buildPublicInvoicePrintLink(primaryInvoice, customer) : buildCustomerCheckBillingLink(customer),
    invoice_no: primaryInvoice?.id ? `INV-${primaryInvoice.id}` : '-',
    login_id: String(customer?.pppoe_username || customer?.genieacs_tag || customer?.phone || customer?.id || '').trim(),
    group_link: groupLink,
    group_line: groupLink ? `Grup pelanggan: ${groupLink}` : '',
    payment_guide: [require('./invoiceAmountPresentationService').invoiceMessageBreakdown(invoiceList, customer), buildPaymentGuideMessage(customer, invoiceList)].filter(Boolean).join('\n'),
    company: getSetting('company_header', 'ISP')
  };
}

async function repairPrepaidCoverageOnStartup() {
  const now = new Date();
  const customers = customerSvc.getAllCustomers();
  let reactivatedCount = 0;
  let voidedCount = 0;

  for (const customer of customers) {
    try {
      const coverage = billingSvc.reconcilePrepaidCoverage(customer.id, now, 'Pemulihan prabayar');
      voidedCount += Number(coverage.voided || 0);
      const status = String(customer.status || '').trim().toLowerCase();
      if (coverage.covered && status === 'suspended') {
        await customerSvc.activateCustomer(customer.id);
        reactivatedCount++;
      }
    } catch (error) {
      logger.error(`[CRON] Pemulihan prabayar ${customer.name} gagal: ${error.message}`);
    }
  }

  if (reactivatedCount > 0 || voidedCount > 0) {
    logger.info(
      `[CRON] Pemulihan prabayar selesai. Aktif kembali: ${reactivatedCount}, tagihan lama ditutup: ${voidedCount}.`
    );
  }
}

function runMissingDueInvoiceCatchUp(now = new Date()) {
  try {
    const result = billingSvc.ensureBillingCycleInvoices(now);
    if (result.count > 0) logger.info(
      '[CRON] Tagihan bulanan dan awal bulan berikutnya dilengkapi: dibuat=' + result.count
    );
    return result;
  } catch (error) {
    logger.error('[CRON] Gagal melengkapi tagihan bulanan: ' + error.message);
    return null;
  }
}

function runPostpaidInvoiceCatchUp() {
  try {
    const result = billingSvc.generatePostpaidInvoices();
    if (result.count > 0) {
      logger.info(`[CRON] Tagihan pascabayar ${result.periodMonth}/${result.periodYear}: dibuat=${result.count}.`);
    }
    return result;
  } catch (error) {
    logger.error(`[CRON] Gagal generate tagihan pascabayar: ${error.message}`);
    return null;
  }
}

async function runVoucherExpiryCleanup(source = 'cron') {
  if (!getSetting('agent_voucher_cleanup_enabled', true)) return null;
  if (agentVoucherCleanupRunning) return { skipped: true, reason: 'already_running' };

  agentVoucherCleanupRunning = true;
  try {
    const result = await agentVoucherCleanupSvc.cleanupExpiredAgentVouchers({
      limit: Number(getSetting('agent_voucher_cleanup_limit', 300) || 300)
    });
    if (result?.deleted || result?.usedMarked || result?.expired || result?.mikhmonCommentsRepaired) {
      logger.info(
        `[CRON] Cleanup voucher (${source}): checked=${result.checked || 0}, expired=${result.expired || 0}, ` +
        `deleted=${result.deleted || 0}, usedMarked=${result.usedMarked || 0}, ` +
        `mikhmonRepaired=${result.mikhmonCommentsRepaired || 0}, missing=${result.missing || 0}`
      );
    }
    return result;
  } catch (error) {
    logger.error(`[CRON] Error cleanup voucher (${source}): ${error.message || error}`);
    return { success: false, error: error.message || String(error) };
  } finally {
    agentVoucherCleanupRunning = false;
  }
}

let billingReminderRunning = false;
async function runBillingReminders(now = new Date()) {
  if (billingReminderRunning) return { skipped: true };
  billingReminderRunning = true;
  try {
    const enabled = getSetting('whatsapp_auto_billing_enabled', false);
    const waEnabled = getSetting('whatsapp_enabled', false);
    if (!enabled) return;

    const ready = Boolean(waEnabled);

    const baseDelayMs = (Number(getSetting('whatsapp_broadcast_delay', 5) || 5) * 1000); // Default 5 detik
    const batchSize = Math.max(1, Math.min(20, Number(getSetting('whatsapp_auto_billing_batch_size', 12) || 12) || 12));
    const batchPauseMs = 120000; // Pause 2 menit setelah batch (dari 1 menit)
    const dailyLimit = Math.max(0, Number(getSetting('whatsapp_auto_billing_daily_limit', 0) || 0) || 0);
    const whatsappReminderDays = normalizeReminderDays(getSetting('whatsapp_auto_billing_days', [3]));
    const portalReminderDays = [7, 3, 1];
    const reminderCheckDays = [...new Set([...portalReminderDays, ...whatsappReminderDays])];

    const today = now;
    runMissingDueInvoiceCatchUp(today);

    const customers = customerSvc.getAllCustomers();
    let targetCount = 0;
    let sent = 0;
    let failed = 0;
    let batchCount = 0;

    const defaultTemplate =
      `Yth. Pelanggan {{nama}},\n\n` +
      `Ini adalah pengingat tagihan internet Anda sebelum jatuh tempo pembayaran.\n\n` +
      `📦 *Paket:* {{paket}}\n` +
      `💰 *Total Tagihan:* Rp {{tagihan}}\n` +
      `📅 *Periode:* {{rincian}}\n\n` +
      `Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\n` +
      `Terima kasih atas kerja samanya.\n` +
      `Salam,\nAdmin ${getSetting('company_header', 'ISP')}`;
    const template = String(getSetting('whatsapp_auto_billing_message', defaultTemplate) || defaultTemplate);
    const billingTemplate = String(
      getSetting('whatsapp_billing_message', defaultBillingWhatsappTemplate(getSetting('company_header', 'ISP'))) ||
      defaultBillingWhatsappTemplate(getSetting('company_header', 'ISP'))
    ).trim();
    const reminderTemplate = String(
      getSetting('whatsapp_due_reminder_message', getSetting('whatsapp_billing_message', template)) ||
      template
    ).trim();

    // Filter pelanggan yang perlu diingatkan
    const targetCustomers = [];
    const previousToday = reminderEligibility.getRemindedPhonesToday(today);
    const seenPhones = new Set(previousToday.phones);
    const remainingLimit = dailyLimit > 0 ? Math.max(0, dailyLimit - previousToday.count) : Infinity;
    for (const c of customers) {
      if (String(c.status || 'active').toLowerCase() !== 'active') continue;
      const digits = reminderEligibility.normalizePhone(c.phone);
      let candidates = [];
      try {
        candidates = billingSvc.getUnpaidInvoicesByCustomerId(c.id).map(invoice => ({
          invoice, daysLeft: getDaysUntilInvoiceDue(invoice, c, today)
        })).filter(item => reminderEligibility.getReminderMilestone(item.daysLeft, reminderCheckDays) != null
          && !reminderEligibility.getSkipReason(c.id, [item.invoice.id]));
      } catch (error) {
        logger.warn('[CRON] Gagal cek tagihan customer ' + c.id + ': ' + error.message);
        continue;
      }
      for (const { invoice, daysLeft } of candidates) {
        const milestone = reminderEligibility.getReminderMilestone(daysLeft, portalReminderDays);
        if (milestone == null) continue;
        try {
          const dueText = formatInvoiceDueDate(invoice, c);
          customerSvc.addPortalNotification(c.id, {
            kind: 'due-reminder', tab: 'billing',
            title: 'Tagihan INV-' + invoice.id + ': pengingat H-' + milestone,
            body: 'Tagihan internet Anda jatuh tempo ' + dueText + '. Silakan cek tagihan agar layanan tetap aktif.',
            payload: { invoiceId: Number(invoice.id) }
          }, { dedupeWindowMs: 35 * 24 * 60 * 60 * 1000, push: true });
        } catch (error) {
          logger.warn('[CRON] Gagal simpan pengingat aplikasi ' + c.id + ': ' + error.message);
        }
      }
      if (!ready || !digits || digits.length < 9 || seenPhones.has(digits) || targetCustomers.length >= remainingLimit) continue;
      const target = candidates.find(item => {
        const stage = reminderEligibility.getReminderMilestone(item.daysLeft, whatsappReminderDays);
        return stage != null && !reminderEligibility.hasReminderStage(item.invoice.id, stage);
      });
      if (!target) continue;
      const milestone = reminderEligibility.getReminderMilestone(target.daysLeft, whatsappReminderDays);
      seenPhones.add(digits);
      targetCustomers.push({
        customer: c, daysLeft: target.daysLeft, milestone,
        invoiceId: Number(target.invoice.id),
        template: milestone === 7 ? billingTemplate : reminderTemplate
      });
    }

    if (targetCustomers.length === 0) {
      logger.info('[CRON] Tidak ada pelanggan yang perlu diingatkan hari ini.');
      return;
    }

    logger.info(
      `[CRON] Memulai pengingat tagihan otomatis untuk ${targetCustomers.length} pelanggan dengan smart rate limit. ` +
      `Jadwal WhatsApp=${whatsappReminderDays.map((day) => `H-${day}`).join(', ')}, ` +
      `batas harian=${dailyLimit > 0 ? dailyLimit : 'tanpa batas khusus'}.`
    );

    // Kirim pesan dengan smart rate limit
    for (let i = 0; i < targetCustomers.length; i++) {
      const target = targetCustomers[i];
      const c = target.customer;
      let attemptCount = 0;
      const maxAttempts = 3;

      while (attemptCount < maxAttempts) {
        try {
          // Smart Random Delay
          const randomDelay = getRandomDelay(baseDelayMs, 2000);
          await new Promise(r => setTimeout(r, randomDelay));

          const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(c.id).filter((invoice) => Number(invoice.id) === target.invoiceId);
          if (!unpaidInvoices.some(invoice => Number(invoice.id) === target.invoiceId) ||
              reminderEligibility.getSkipReason(c.id, [target.invoiceId])) break;
          const messageContext = buildWhatsappMessageContext(c, unpaidInvoices);

          let formattedMsg = ensureDueDateLine(fillWhatsappTemplate(
            target.template,
            messageContext
          ), messageContext.jatuh_tempo);
          if (!/\{\{\s*payment_guide\s*\}\}/i.test(target.template) && messageContext.payment_guide) {
            formattedMsg += `\n\n${messageContext.payment_guide}`;
          }

          formattedMsg = formattedMsg.trim();

          const ok = ready
            ? await sendCustomerWhatsapp(c.phone, formattedMsg, target.milestone === 7 ? 'billing' : 'due_reminder', {
                reminderGuard: { customerId: c.id, invoiceIds: [target.invoiceId] },
                queue: {
                  dedupeKey: `billing-reminder:${target.invoiceId || c.id}:h${target.milestone}`,
                  priority: target.daysLeft <= 1 ? 10 : 8,
                  maxAttempts: 5
                }
              })
            : false;
          if (ok) {
            sent++;
            targetCount++;
            batchCount++;
          } else if (!ready) {
            targetCount++;
            break;
          } else {
            throw new Error('Gagal kirim pesan');
          }

          // Batch Processing: Pause setelah N pesan
          if (batchCount >= batchSize && i < targetCustomers.length - 1) {
            logger.info(`[CRON] Selesai batch ${Math.floor(i / batchSize) + 1} (${batchSize} pesan). Pause ${Math.floor(batchPauseMs / 1000)} detik...`);
            await new Promise(r => setTimeout(r, batchPauseMs));
            batchCount = 0;
          }

          break; // Sukses, keluar dari retry loop
        } catch (e) {
          attemptCount++;
          const errorMsg = e.message || e.toString();

          // Cek apakah error permanent (tidak perlu retry)
          if (isPermanentError(errorMsg)) {
            logger.warn(`[CRON] SKIP: Error permanent untuk ${c.phone} - ${errorMsg}`);
            failed++;
            break; // Skip retry langsung ke pelanggan berikutnya
          }

          // Error temporary, bisa retry
          logger.error(`[CRON] Gagal kirim ke ${c.phone} (attempt ${attemptCount}/${maxAttempts}): ${errorMsg}`);

          if (attemptCount >= maxAttempts) {
            logger.warn(`[CRON] Max attempts tercapai untuk ${c.phone}`);
            failed++;
          } else {
            // Exponential backoff untuk retry
            const backoffDelay = getBackoffDelay(attemptCount);
            logger.info(`[CRON] Retry ke ${c.phone} dalam ${Math.floor(backoffDelay / 1000)} detik...`);
            await new Promise(r => setTimeout(r, backoffDelay));
          }
        }
      }
    }

    logger.info(`[CRON] Pengingat tagihan otomatis selesai: target=${targetCount}, terkirim=${sent}, gagal=${failed}`);
    return { targetCount, queued: sent, failed };

  } finally { billingReminderRunning = false; }
}

async function runAutomaticIsolation(now = new Date()) {
  const today = now.getDate();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();
  // Kita cek semua pelanggan setiap hari untuk isolir otomatis
  logger.info(`[CRON] Menjalankan pengecekan isolir otomatis harian (Tanggal ${today})`);
  
  const customers = customerSvc.getAllCustomers();
  let isolatedCount = 0;
  let reactivatedCount = 0;
  let voidedCount = 0;

  for (const c of customers) {
    if (String(c.customer_type || 'existing') === 'survey') continue;
    if(c.billing_type==='package') {
      try { await require('./prepaidPackageService').enforceCustomer(c,now); }
      catch(error) { logger.warn('[Paket] Isolir tertunda: '+error.message); }
      continue;
    }
    try {
      const prepaidCoverage = billingSvc.reconcilePrepaidCoverage(c.id, now, 'Cron prabayar');
      voidedCount += Number(prepaidCoverage.voided || 0);

      if (prepaidCoverage.covered) {
        const customerStatus = String(c.status || '').trim().toLowerCase();
        if (customerStatus === 'suspended') {
          await customerSvc.activateCustomer(c.id);
          reactivatedCount++;
          logger.info(
            `[CRON] Mengaktifkan kembali ${c.name}: periode ${prepaidCoverage.currentMonth}/${prepaidCoverage.currentYear} sudah terbayar.`
          );
        }
        continue;
      }
    } catch (coverageError) {
      logger.error(`[CRON] Gagal memeriksa cakupan prabayar ${c.name}: ${coverageError.message}`);
      continue;
    }

    // Pelanggan baru mendapat masa aktif sampai bulan pemasangan selesai.
    // Tagihan tetap boleh dibuat, tetapi auto-isolir baru berlaku mulai siklus bulan berikutnya.
    if (isCustomerInInstallationMonth(c, month, year)) continue;

    // Cek apakah isolir otomatis aktif untuk user ini dan hari ini adalah tanggal isolirnya
    const customerIsolirDay = getEffectiveCustomerBillingDay(c.isolate_day, month, year);
    const isAutoIsolateEnabled = c.auto_isolate !== 0; // default aktif jika null/1

    if (isAutoIsolateEnabled && today >= customerIsolirDay) {
      const isolationHold = customerSvc.getIsolationHoldState(c, now);
      if (isolationHold.active) {
        logger.info(`[CRON] Menunda isolir ${c.name}: masih dalam kelonggaran ${isolationHold.mode}.`);
        continue;
      }
      if (isolationHold.expired) {
        customerSvc.clearIsolationHold(c.id);
      }
      const dueUnpaidInvoices = billingSvc.getDueUnpaidInvoicesByCustomerId(c.id, now);
      // Jika pelanggan aktif dan punya tagihan yang benar-benar sudah jatuh tempo
      if (c.status === 'active' && dueUnpaidInvoices.length > 0) {
        try {
          logger.info(`[CRON] Isolir otomatis pelanggan: ${c.name} (${c.pppoe_username}) - Tanggal Tagihan: ${customerIsolirDay}`);
          
          const verificationHold = reminderEligibility.getSkipReason(c.id, dueUnpaidInvoices.map(invoice => invoice.id));
          const requireReminder = Boolean(getSetting('whatsapp_auto_billing_enabled', false) && getSetting('whatsapp_enabled', false) && String(c.phone || '').replace(/\D/g, '').length >= 9);
          const reminderHold = verificationHold || reminderEligibility.getIsolationReminderHold(dueUnpaidInvoices, now, requireReminder);
          const exceptionKey = 'isolation-reminder:' + c.id;
          if (reminderHold) {
            logger.warn('[CRON] Isolir ditunda ' + c.name + ': ' + reminderHold);
            serviceOrchestratorSvc.openException({
              dedupeKey: exceptionKey, sourceType: 'billing', sourceId: String(c.id), customerId: c.id, severity: 'warning',
              title: 'Isolir ditunda: pengingat atau pembayaran perlu diperiksa',
              message: c.name + ': ' + reminderHold,
              actionUrl: '/admin/billing?status=unpaid&search=' + encodeURIComponent(c.name || '')
            });
            continue;
          }
          serviceOrchestratorSvc.resolveExceptionByKey(exceptionKey, 'Sistem', 'Pengingat sudah terkirim dan masa tunggu selesai.');
          // Gunakan fungsi terpusat untuk isolir setelah pengingat mendapat waktu cukup.
          await customerSvc.suspendCustomer(c.id);
          if (c.phone) {
            const waSent = await isolationWhatsappNotificationSvc.sendIsolationNotification(c, dueUnpaidInvoices, {
              reason: 'Layanan dinonaktifkan sementara karena masih ada tagihan yang belum lunas.',
              now
            });
            if (!waSent) {
              logger.warn(`[CRON] Notifikasi WhatsApp isolir pelanggan ${c.name} tidak terkirim.`);
            }
          }
          
          isolatedCount++;
        } catch (err) {
          logger.error(`[CRON] Gagal isolir ${c.name}: ${err.message}`);
        }
      }
    }
  }

  // Periksa juga pelanggan yang sudah suspended. Ini menutup celah ketika
  // profil diubah manual atau address-list hilang saat sesi masih aktif.
  try {
    const isolationSync = await mikrotikService.reconcilePppoeIsolationCustomers(
      customerSvc.getAllCustomers().filter((customer) => String(customer.status || '').toLowerCase() === 'suspended')
    );
    logger.info(
      `[CRON] Rekonsiliasi isolir: diperiksa=${isolationSync.checked}, ` +
      `profil=${isolationSync.profileFixed}, daftar=${isolationSync.addressListFixed}, ` +
      `hook=${isolationSync.hooksFixed}, reconnect=${isolationSync.kicked}, ` +
      `error=${isolationSync.errors.length}.`
    );
    if (isolationSync.errors.length) {
      logger.warn(`[CRON] Detail rekonsiliasi isolir: ${isolationSync.errors.join('; ')}`);
    }
  } catch (error) {
    logger.error(`[CRON] Rekonsiliasi isolir gagal: ${error.message}`);
  }
  logger.info(
    `[CRON] Selesai pengecekan isolir. Isolir baru: ${isolatedCount}, aktif kembali: ${reactivatedCount}, tagihan lama ditutup: ${voidedCount}.`
  );
}

function startCronJobs(options = {}) {
  cron.schedule('0 7,10,13,16,19,22 * * *', () => runAutomaticIsolation().catch(error => {
    logger.error('[CRON] Isolir otomatis gagal: ' + error.message);
  }), { timezone: 'Asia/Jakarta' });
  cron.schedule('0 9,12,15 * * *', () => runBillingReminders().catch(error => {
    logger.error('[CRON] Pengingat tagihan gagal: ' + error.message);
  }), { timezone: 'Asia/Jakarta' });
  if (options.billingOnly) {
    logger.info('[CRON] Jadwal pengingat dan isolir aktif; worker pemantauan tetap terpisah.');
    return;
  }

  const startupDelayMs = Math.max(0, Number(options.startupDelayMs || 0));
  const runStartupTasks = () => {
    repairPrepaidCoverageOnStartup().catch((error) => {
      logger.error(`[CRON] Pemulihan prabayar saat startup gagal: ${error.message}`);
    });
    runVoucherExpiryCleanup('startup').catch((error) => {
      logger.error(`[CRON] Cleanup voucher saat startup gagal: ${error.message}`);
    });
    runMissingDueInvoiceCatchUp();
    runPostpaidInvoiceCatchUp();
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    if (hour >= 9 && hour < 17) runBillingReminders().catch(error => logger.error('[CRON] Catch-up pengingat gagal: ' + error.message));
  };
  if (startupDelayMs > 0) {
    const startupTimer = setTimeout(runStartupTasks, startupDelayMs);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();
  } else {
    setImmediate(runStartupTasks);
  }

  try {
    const pruned = customerSvc.pruneOldPortalNotifications(30);
    if (Number(pruned?.changes || 0) > 0) {
      logger.info(`[CRON] Membersihkan ${pruned.changes} pesan inbox pelanggan lama.`);
    }
  } catch (error) {
    logger.warn(`[CRON] Gagal membersihkan inbox pelanggan saat startup: ${error.message}`);
  }

  try {
    const retained = databaseMaintenanceSvc.runNotificationJobRetention();
    if (Number(retained?.changes || 0) > 0) {
      logger.info(`[CRON] Retensi startup menghapus ${retained.changes} job notifikasi terkirim lebih dari ${retained.days} hari.`);
    }
  } catch (error) {
    logger.warn(`[CRON] Gagal menjalankan retensi job notifikasi saat startup: ${error.message}`);
  }

  const lifecycleSvc = require('./customerLifecycleService');
  lifecycleSvc.ensureSchema();
  cron.schedule('15 6 * * *', () => {
    try { lifecycleSvc.processDue(); }
    catch (error) { logger.error(`[CRON] Tindak lanjut isolir lama gagal: ${error.message}`); }
  }, { timezone: 'Asia/Jakarta' });

  cron.schedule('10,40 * * * *', async () => {
    try {
      const processed = await packageChangeSvc.processDueScheduledRequests(50);
      if (processed > 0) {
        logger.info(`[CRON] Berhasil memproses ${processed} request perubahan paket terjadwal.`);
      }
    } catch (error) {
      logger.error(`[CRON] Gagal memproses request perubahan paket terjadwal: ${error.message}`);
    }
  });

  cron.schedule('20 3 * * *', () => {
    try {
      const pruned = customerSvc.pruneOldPortalNotifications(30);
      if (Number(pruned?.changes || 0) > 0) {
        logger.info(`[CRON] Membersihkan ${pruned.changes} pesan inbox pelanggan lebih dari 30 hari.`);
      }
    } catch (error) {
      logger.warn(`[CRON] Gagal membersihkan inbox pelanggan lama: ${error.message}`);
    }
  });

  cron.schedule('35 3 * * *', () => {
    try {
      const result = databaseMaintenanceSvc.runDatabaseLogRetention();
      if (Number(result?.deleted || 0) > 0) {
        logger.info(`[CRON] Retensi log database menghapus ${result.deleted} baris lama.`);
      }
    } catch (error) {
      logger.warn(`[CRON] Gagal menjalankan retensi log database: ${error.message}`);
    }
  });

  cron.schedule('*/10 * * * *', () => {
    try {
      nocMonitoringSvc.runOperationalAlert();
    } catch (error) {
      logger.warn(`[CRON] Pemeriksaan NOC gagal: ${error.message || error}`);
    }
  });

  cron.schedule('*/5 * * * *', () => {
    networkSyncQueueSvc.processDue(10).catch((error) => {
      logger.warn(`[CRON] Retry sinkron jaringan gagal: ${error.message || error}`);
    });
  });

  // Orkestrasi pascapembayaran ringan dan idempoten. Kegagalan jaringan
  // di-retry dengan backoff tanpa menggagalkan transaksi pembayaran.
  cron.schedule('* * * * *', async () => {
    if (serviceOrchestratorRunning) return;
    serviceOrchestratorRunning = true;
    try {
      const result = await serviceOrchestratorSvc.processDue(15);
      if (result.completed || result.retried || result.failed) {
        logger.info(`[CRON] Service orchestrator: selesai=${result.completed}, retry=${result.retried}, gagal=${result.failed}.`);
      }
    } catch (error) {
      logger.error(`[CRON] Service orchestrator gagal: ${error.message || error}`);
    } finally {
      serviceOrchestratorRunning = false;
    }
  });

  cron.schedule('*/5 * * * *', async () => {
    try {
      await networkIntegrationSvc.reconcileAcsRecovery();
      serviceOrchestratorSvc.refreshHealthExceptions();
    } catch (error) {
      logger.warn(`[CRON] Ringkasan kesehatan operasional gagal: ${error.message || error}`);
    }
  });

  // Jadwal dapat dibedakan per deployment agar watchdog yang mengakses router
  // yang sama tidak berjalan serentak lintas proses.
  const isolationWatchdogSchedule = String(options.isolationWatchdogSchedule || '2-59/5 * * * *');
  cron.schedule(isolationWatchdogSchedule, async () => {
    if (isolationWatchdogRunning) return;
    isolationWatchdogRunning = true;
    try {
      const suspended = customerSvc.getAllCustomers().filter((customer) => String(customer.status || '').toLowerCase() === 'suspended');
      const result = await mikrotikService.reconcileActivePppoeIsolationAddresses(suspended);
      if (result.fixed > 0) {
        logger.warn(`[CRON] Watchdog isolir memperbaiki ${result.fixed} IP dari ${result.checkedSessions} sesi aktif.`);
      }
      if (result.errors.length) {
        logger.warn(`[CRON] Watchdog isolir: ${result.errors.join('; ')}`);
      }
    } catch (error) {
      logger.error(`[CRON] Watchdog isolir gagal: ${error.message || error}`);
    } finally {
      isolationWatchdogRunning = false;
    }
  });

  // Awal bulan pukul 00.05 WIB; pengulangan per jam aman karena invoice idempoten.
  cron.schedule('5 * * * *', () => runMissingDueInvoiceCatchUp(), { timezone: 'Asia/Jakarta' });

  // 1. Generate tagihan otomatis harian H-7 sebelum tanggal isolir/jatuh tempo pelanggan.
  cron.schedule('30 6 * * *', () => {
    const leadDays = Math.max(0, Number(getSetting('auto_invoice_lead_days', 7) || 7) || 7);
    logger.info(`[CRON] Menjalankan generate tagihan otomatis H-${leadDays} sebelum jatuh tempo.`);
    runMissingDueInvoiceCatchUp();
    runPostpaidInvoiceCatchUp();
    try {
      const result = billingSvc.generateInvoicesDueInDays(leadDays);
      logger.info(
        `[CRON] Generate tagihan H-${leadDays} selesai: periode=${result.periodMonth}/${result.periodYear}, ` +
        `jatuh_tempo_tgl=${result.dueDay}, eligible=${result.eligible}, dibuat=${result.count}.`
      );
    } catch (error) {
      logger.error(`[CRON] Gagal generate tagihan otomatis: ${error.message}`);
    }
  });

  // Retry ringan beberapa kali sehari jika jadwal pagi terlewat karena proses MikroTik sedang sibuk.
  cron.schedule('25 9,12,15,18,21 * * *', () => {
    logger.info('[CRON] Menjalankan retry catch-up tagihan yang terlewat.');
    runMissingDueInvoiceCatchUp();
  });





  // 4. Jam Kalong (Night Speed) Start - Jam 00:00
  cron.schedule('0 0 * * *', async () => {
    logger.info('[CRON] Memulai Jam Kalong (Night Speed) - Ganti Profile...');
    try {
      const customers = customerSvc.getAllCustomers();
      let count = 0;
      const now = new Date();

      for (const c of customers) {
        if (c.status !== 'active') continue;
        if (!c.package_id || !c.pppoe_username) continue;
        if (isCustomerSpeedBoostActive(c, now)) continue;
        
        const pkg = customerSvc.getPackageById(c.package_id);
        if (pkg && pkg.use_night_speed === 1 && pkg.night_profile_name) {
          try {
            logger.info(`[CRON] Switching ${c.name} to Night Profile: ${pkg.night_profile_name}`);
            await mikrotikService.setPppoeProfile(c.pppoe_username, pkg.night_profile_name, c.router_id);
            count++;
          } catch (err) {
            logger.error(`[CRON] Gagal switch Jam Kalong untuk ${c.name}: ${err.message}`);
          }
        }
      }
      logger.info(`[CRON] Jam Kalong aktif untuk ${count} pelanggan.`);
    } catch (e) {
      logger.error(`[CRON] Error Jam Kalong Start: ${e.message}`);
    }
  });

  // 5. Jam Kalong (Night Speed) End - Jam 06:00
  cron.schedule('0 6 * * *', async () => {
    logger.info('[CRON] Mengakhiri Jam Kalong (Night Speed) - Kembali ke Profile Normal...');
    try {
      const customers = customerSvc.getAllCustomers();
      let count = 0;
      const now = new Date();

      for (const c of customers) {
        if (c.status !== 'active') continue;
        if (!c.package_id || !c.pppoe_username) continue;
        if (isCustomerSpeedBoostActive(c, now)) continue;

        const pkg = customerSvc.getPackageById(c.package_id);
        if (pkg && pkg.use_night_speed === 1) {
          try {
            // Kembali ke profile normal pelanggan atau default paket
            const normalProfile = c.normal_pppoe_profile || pkg.pppoe_profile || pkg.name;
            logger.info(`[CRON] Restoring ${c.name} to Normal Profile: ${normalProfile}`);
            await mikrotikService.setPppoeProfile(c.pppoe_username, normalProfile, c.router_id);
            count++;
          } catch (err) {
            logger.error(`[CRON] Gagal restore profil normal untuk ${c.name}: ${err.message}`);
          }
        }
      }
      logger.info(`[CRON] Profil normal dikembalikan untuk ${count} pelanggan.`);
    } catch (e) {
      logger.error(`[CRON] Error Jam Kalong End: ${e.message}`);
    }
  });

  // 6. Boost Paket Sementara - kembali otomatis ke profil normal
  cron.schedule('*/5 * * * *', async () => {
    try {
      const expired = customerSvc.getExpiredSpeedBoostCustomers(new Date());
      if (!expired.length) return;
      let restored = 0;
      for (const c of expired) {
        if (String(c.speed_boost_note || '').startsWith('paid-boost:')) continue;
        if (c.status !== 'active') continue;
        const targetProfile = String(c.normal_pppoe_profile || c.package_pppoe_profile || c.package_name || 'default').trim();
        try {
          await mikrotikService.setPppoeProfile(c.pppoe_username, targetProfile, c.router_id, { forceKick: true });
          customerSvc.clearSpeedBoost(c.id);
          restored++;
          logger.info(`[CRON] Boost paket selesai untuk ${c.name}, kembali ke profil ${targetProfile}`);
        } catch (err) {
          logger.error(`[CRON] Gagal restore boost paket ${c.name}: ${err.message}`);
        }
      }
      if (restored) logger.info(`[CRON] Boost paket dikembalikan untuk ${restored} pelanggan.`);
    } catch (e) {
      logger.error(`[CRON] Error restore boost paket: ${e.message}`);
    }
  });

  // 8. FUP (Fair Usage Policy) Check - Setiap Jam
  cron.schedule('0 * * * *', async () => {
    if (fupCheckRunning) {
      logger.warn('[CRON] FUP check dilewati karena proses sebelumnya belum selesai.');
      return;
    }
    fupCheckRunning = true;
    logger.info('[CRON] Mengecek FUP Pelanggan...');
    try {
      const customers = customerSvc.getAllCustomers();
      const now = new Date();
      const month = now.getMonth() + 1;
      const year = now.getFullYear();

      for (const c of customers) {
        if (!c.package_id || !c.pppoe_username) continue;
        if (isCustomerSpeedBoostActive(c, now)) continue;
        
        const pkg = customerSvc.getPackageById(c.package_id);
        if (!pkg || pkg.use_fup !== 1 || !pkg.fup_limit_gb || pkg.fup_limit_gb <= 0 || !pkg.fup_profile_name) continue;

        const usage = usageSvc.getUsage(c.id, month, year);
        if (!usage) continue;

        const totalGB = (usage.bytes_in + usage.bytes_out) / (1024 * 1024 * 1024);
        
        if (totalGB >= pkg.fup_limit_gb) {
          logger.warn(`[CRON] Pelanggan ${c.name} melewati FUP (${totalGB.toFixed(2)} GB / ${pkg.fup_limit_gb} GB). Menurunkan kecepatan (Ganti Profile)...`);
          
          try {
            // Ganti ke profile FUP yang sudah ditentukan di paket
            logger.info(`[CRON] Switching ${c.name} to FUP Profile: ${pkg.fup_profile_name}`);
            await mikrotikService.setPppoeProfile(c.pppoe_username, pkg.fup_profile_name, c.router_id);
          } catch (err) {
            logger.error(`[CRON] Gagal apply FUP untuk ${c.name}: ${err.message}`);
          }
        }
      }
    } catch (e) {
      logger.error(`[CRON] Error FUP Check: ${e.message}`);
    } finally {
      fupCheckRunning = false;
    }
  });

  cron.schedule('*/5 * * * *', () => {
    require('./prepaidPackageService').enforceExpired().catch(error=>logger.warn('[Paket] '+error.message));
  });

  // 9. Cleanup voucher expired - audit cadangan setiap 12 jam
  cron.schedule('*/5 * * * *', () => {
    require('./voucherReportService').syncRadiusVoucherUsage().catch(error => {
      logger.warn(`[VoucherUsage] Sinkronisasi gagal: ${error.message}`);
    });
  });
  cron.schedule('0 */12 * * *', async () => {
    await runVoucherExpiryCleanup('terjadwal');
  });

  // 10. Pengingat pelanggan dan penutupan chat berjalan tiap menit.
  cron.schedule('* * * * *', async () => {
    if (ticketCustomerWaitRunning) return;
    ticketCustomerWaitRunning = true;
    try {
      const result = ticketSvc.processCustomerWaitAutomation();
      const waitSettings = ticketSvc.getCustomerWaitSettings();
      for (const ticketId of result.remindedIds) {
        const ticket = ticketSvc.getTicketById(ticketId);
        if (!ticket?.customer_id) continue;
        customerSvc.addPortalNotification(ticket.customer_id, {
          kind: 'ticket', tab: 'ticketing', title: `Masih membutuhkan bantuan di tiket #${ticket.id}?`,
          body: `Balas chat dalam ${waitSettings.closeMinutes} menit agar tiket tetap aktif.`
        }, { dedupeWindowMs: 10 * 60 * 1000, push: true });
      }
      for (const ticketId of result.closedIds) {
        const ticket = ticketSvc.getTicketById(ticketId);
        if (!ticket?.customer_id) continue;
        customerSvc.addPortalNotification(ticket.customer_id, {
          kind: 'ticket', tab: 'ticketing', title: `Tiket #${ticket.id} diselesaikan otomatis`,
          body: 'Tidak ada tanggapan setelah pengingat. Tiket dapat dibuka kembali jika kendala masih terjadi.'
        }, { dedupeWindowMs: 24 * 60 * 60 * 1000, push: true });
      }
    } catch (error) {
      logger.error(`[CRON] Otomasi tunggu pelanggan gagal: ${error.message || error}`);
    } finally {
      ticketCustomerWaitRunning = false;
    }
  });

  // 11. Pemeliharaan tiket lama dan SLA: ringan, tidak mengakses MikroTik.
  cron.schedule('15 * * * *', async () => {
    if (ticketMaintenanceRunning) return;
    ticketMaintenanceRunning = true;
    try {
      const autoCloseHours = Math.max(1, Number(getSetting('ticket_auto_close_hours', 48)) || 48);
      const closedIds = ticketSvc.autoCloseWaitingTickets(autoCloseHours);
      closedIds.forEach((ticketId) => {
        const ticket = ticketSvc.getTicketById(ticketId);
        if (!ticket?.customer_id) return;
        customerSvc.addPortalNotification(ticket.customer_id, {
          kind: 'ticket', tab: 'ticketing', title: `Tiket #${ticket.id} diselesaikan`,
          body: `Tiket ditutup otomatis setelah ${autoCloseHours} jam tanpa tanggapan.`
        }, { dedupeWindowMs: 24 * 60 * 60 * 1000, push: true });
      });

      for (const ticket of ticketSvc.getSlaBreaches()) {
        if (ticket.response_overdue && !ticket.response_breach_notified_at) {
          const result = await notifyTicketSlaBreach({ ticketId: ticket.id, kind: 'response' });
          if (result?.success) ticketSvc.markSlaBreachNotified(ticket.id, 'response');
        }
        if (ticket.resolution_overdue && !ticket.resolution_breach_notified_at) {
          const result = await notifyTicketSlaBreach({ ticketId: ticket.id, kind: 'resolution' });
          if (result?.success) ticketSvc.markSlaBreachNotified(ticket.id, 'resolution');
        }
      }
    } catch (error) {
      logger.error(`[CRON] Pemeliharaan tiket gagal: ${error.message || error}`);
    } finally {
      ticketMaintenanceRunning = false;
    }
  });

  logger.info('[CRON] Semua tugas penjadwalan telah aktif.');
}

module.exports = { startCronJobs, runAutomaticIsolation, normalizeReminderDays, runBillingReminders, runMissingDueInvoiceCatchUp, getDaysUntilInvoiceDue };
