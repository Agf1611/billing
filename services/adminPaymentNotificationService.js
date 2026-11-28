const db = require('../config/database');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const { normalizePhoneDigits } = require('./phoneService');
const { resolveAppBaseUrl } = require('./publicLinkService');
const {
  isPushConfigured,
  buildAdminPushExternalId,
  buildTechnicianPushExternalId
} = require('./pushNotificationService');
const notificationQueue = require('./notificationQueueService');

function normalizeText(value) {
  return String(value == null ? '' : value).trim();
}

function formatRupiah(value) {
  return `Rp ${Number(value || 0).toLocaleString('id-ID')}`;
}

function getInvoicePaymentContext(invoiceId) {
  const id = Number(invoiceId || 0);
  if (!Number.isFinite(id) || id <= 0) return null;
  return db.prepare(`
    SELECT i.*,
           c.name as customer_name,
           c.phone as customer_phone,
           p.name as package_name
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE i.id = ?
  `).get(id);
}

function resolvePaymentSource({ invoice, paidByName, notes, actor }) {
  const actorType = normalizeText(actor && actor.type).toLowerCase();
  const actorName = normalizeText(actor && actor.name);
  const paidBy = normalizeText(paidByName || invoice?.paid_by_name);
  const noteText = normalizeText(notes || invoice?.notes).toLowerCase();
  const paidByLower = paidBy.toLowerCase();
  const gateway = normalizeText(invoice?.payment_gateway);

  if (actorType === 'technician') return actorName ? `Teknisi ${actorName}` : (paidBy || 'Teknisi');
  if (actorType === 'collector') return actorName || paidBy || 'Kolektor';
  if (actorType === 'cashier') return actorName ? `Kasir ${actorName}` : (paidBy || 'Kasir');
  if (actorType === 'admin') return actorName ? `Admin ${actorName}` : (paidBy || 'Admin');
  if (actorType === 'agent') return actorName ? `Agent ${actorName}` : (paidBy || 'Agent');

  if (paidByLower.includes('teknisi')) return paidBy;
  if (paidByLower.includes('kolektor')) return paidBy;
  if (paidByLower.includes('kasir')) return paidBy;
  if (paidByLower.includes('agent')) return paidBy;
  if (paidByLower.includes('wa bot')) return paidBy;

  if (paidByLower.includes('qris') || noteText.includes('auto-qris')) {
    return 'Online QRIS Kode Unik';
  }
  if (paidByLower.includes('tripay') || gateway.toLowerCase() === 'tripay') return 'Online Tripay';
  if (paidByLower.includes('midtrans') || gateway.toLowerCase() === 'midtrans') return 'Online Midtrans';
  if (paidByLower.includes('xendit') || gateway.toLowerCase() === 'xendit') return 'Online Xendit';
  if (paidByLower.includes('duitku') || gateway.toLowerCase() === 'duitku') return 'Online Duitku';

  return paidBy || 'Admin';
}

function resolvePaymentMethod(invoice, sourceLabel) {
  const qrisAmountUnique = Number(invoice?.qris_amount_unique || 0) || 0;
  const qrisCode = Number(invoice?.qris_unique_code || 0) || 0;
  if (sourceLabel.toLowerCase().includes('qris') || qrisAmountUnique > 0) {
    const parts = ['QRIS'];
    if (qrisCode > 0) parts.push(`kode unik ${String(qrisCode).padStart(3, '0')}`);
    if (qrisAmountUnique > 0) parts.push(`nominal ${formatRupiah(qrisAmountUnique)}`);
    return parts.join(' - ');
  }

  const gateway = normalizeText(invoice?.payment_gateway);
  const reference = normalizeText(invoice?.payment_reference || invoice?.payment_order_id);
  if (gateway) return reference ? `${gateway} - Ref ${reference}` : gateway;
  return sourceLabel;
}

function buildAdminPaymentNotificationPayload({ invoiceId, paidByName, notes, actor, paymentDate = new Date() } = {}) {
  const invoice = getInvoicePaymentContext(invoiceId);
  if (!invoice) return null;

  const sourceLabel = resolvePaymentSource({ invoice, paidByName, notes, actor });
  const methodLabel = resolvePaymentMethod(invoice, sourceLabel);
  const paidAt = paymentDate instanceof Date && !Number.isNaN(paymentDate.getTime())
    ? paymentDate
    : new Date();
  const paidAtText = paidAt.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const period = `${String(invoice.period_month || '').padStart(2, '0')}/${invoice.period_year || '-'}`;
  const amount = Number(invoice.amount || 0) || 0;

  const title = `Pembayaran lunas INV-${invoice.id}`;
  const body = `${invoice.customer_name || 'Pelanggan'} ${formatRupiah(amount)} via ${sourceLabel}`;
  const whatsappMessage = [
    '*PEMBAYARAN LUNAS*',
    '',
    `Pelanggan: ${invoice.customer_name || '-'}`,
    `Invoice: INV-${invoice.id}`,
    `Periode: ${period}`,
    `Paket: ${invoice.package_name || '-'}`,
    `Nominal tagihan: ${formatRupiah(amount)}`,
    `Lunas oleh: ${sourceLabel}`,
    `Metode: ${methodLabel}`,
    `Waktu: ${paidAtText}`
  ].join('\n');

  return {
    invoice,
    title,
    body,
    whatsappMessage,
    sourceLabel,
    methodLabel,
    paidAtText
  };
}

function getAdminPushRecipients(settings = {}) {
  const username = normalizeText(settings.admin_username) || 'admin';
  const recipients = [{ username }];
  if (username.toLowerCase() !== 'admin') recipients.push({ username: 'admin' });
  return recipients;
}

function toPhoneArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value.split(/[\s,;]+/);
  return [];
}

function resolveApprovalNocNumbers(settings = {}) {
  const configured = toPhoneArray(settings.whatsapp_noc_numbers)
    .map((phone) => normalizePhoneDigits(phone))
    .filter(Boolean);
  if (configured.length) return configured;
  return toPhoneArray(settings.whatsapp_admin_numbers)
    .map((phone) => normalizePhoneDigits(phone))
    .filter(Boolean);
}

function resolveAbsoluteTargetUrl(targetUrl = '', baseUrl = '') {
  const raw = normalizeText(targetUrl) || '/admin/customer-requests';
  if (/^https?:\/\//i.test(raw)) return raw;
  const root = normalizeText(baseUrl) || resolveAppBaseUrl();
  return `${String(root || '').replace(/\/+$/, '')}/${raw.replace(/^\/+/, '')}`;
}

function buildPushDedupeKey(audience, options = {}) {
  const data = options.data && typeof options.data === 'object' ? options.data : {};
  const entity = data.invoiceId || data.ticketId || data.txId || data.orderId || data.requestKey || data.customerId || data.source || options.targetUrl || 'notification';
  return `${audience}-push:${String(data.kind || 'general')}:${String(entity)}`.slice(0, 240);
}

async function queuePushToAdmins(admins = [], options = {}) {
  const externalIds = [...new Set((Array.isArray(admins) ? admins : [])
    .map(buildAdminPushExternalId)
    .filter(Boolean))];
  const job = notificationQueue.enqueuePushExternalIds(externalIds, {
    ...options,
    audience: 'admin'
  }, {
    dedupeKey: buildPushDedupeKey('admin', options),
    priority: 10
  });
  return job ? { success: true, queued: true, jobId: job.id } : { success: false, skipped: true };
}

async function queuePushToTechnicians(technicians = [], options = {}) {
  const externalIds = [...new Set((Array.isArray(technicians) ? technicians : [])
    .map(buildTechnicianPushExternalId)
    .filter(Boolean))];
  const job = notificationQueue.enqueuePushExternalIds(externalIds, options, {
    dedupeKey: buildPushDedupeKey('technician', options),
    priority: 9
  });
  return job ? { success: true, queued: true, jobId: job.id } : { success: false, skipped: true };
}

async function sendWhatsappToAdminNumbers(message, settings = {}, options = {}) {
  const numbers = [
    ...toPhoneArray(settings.whatsapp_admin_numbers),
    ...toPhoneArray(options.extraNumbers)
  ];
  const targets = [...new Set(numbers.map((phone) => normalizePhoneDigits(phone)).filter(Boolean))];
  if (!settings.whatsapp_enabled || !targets.length) {
    return { success: false, skipped: true, reason: 'no-admin-whatsapp' };
  }

  let sent = 0;
  const failed = [];
  for (const phone of targets) {
    try {
      const ok = Boolean(notificationQueue.enqueueWhatsappText(phone, message, {
        dedupeKey: options.dedupeKeyPrefix ? `${options.dedupeKeyPrefix}:${phone}` : null,
        priority: Number(options.priority || 10) || 10
      })?.id);
      if (ok) sent += 1;
      else failed.push(phone);
    } catch (error) {
      failed.push(phone);
      logger.warn(`[AdminPaymentNotification] Gagal kirim WA admin ${phone}: ${error.message || String(error)}`);
    }
  }

  return { success: sent > 0, sent, failed };
}

async function sendWhatsappToTechnicianNumbers(technicians = [], message, settings = {}, options = {}) {
  const targets = [...new Set((Array.isArray(technicians) ? technicians : [])
    .map((tech) => normalizePhoneDigits(tech && tech.phone))
    .filter(Boolean))];
  if (!settings.whatsapp_enabled || !targets.length) {
    return { success: false, skipped: true, reason: 'no-technician-whatsapp' };
  }

  let sent = 0;
  const failed = [];
  for (const phone of targets) {
    try {
      const ok = Boolean(notificationQueue.enqueueWhatsappText(phone, message, {
        dedupeKey: options.dedupeKeyPrefix ? `${options.dedupeKeyPrefix}:${phone}` : null,
        priority: 9
      })?.id);
      if (ok) sent += 1;
      else failed.push(phone);
    } catch (error) {
      failed.push(phone);
      logger.warn(`[TicketNotification] Gagal kirim WA teknisi ${phone}: ${error.message || String(error)}`);
    }
  }

  return { success: sent > 0, sent, failed };
}

async function notifyInvoicePaid(options = {}) {
  const payload = buildAdminPaymentNotificationPayload(options);
  if (!payload) return { success: false, skipped: true, reason: 'invoice-not-found' };

  const settings = getSettingsWithCache();
  const results = {};

  try {
    if (isPushConfigured(settings)) {
      results.push = await queuePushToAdmins(getAdminPushRecipients(settings), {
        settings,
        title: payload.title,
        message: payload.body,
        targetUrl: '/admin/billing',
        data: {
          kind: 'payment_paid',
          source: 'invoice-payment',
          invoiceId: Number(payload.invoice.id || 0) || null,
          customerId: Number(payload.invoice.customer_id || 0) || null,
          sourceLabel: payload.sourceLabel,
          methodLabel: payload.methodLabel
        }
      });
    }
  } catch (error) {
    logger.warn(`[AdminPaymentNotification] Gagal kirim push admin: ${error.message || String(error)}`);
    results.push = { success: false, error: error.message || String(error) };
  }

  try {
    results.whatsapp = await sendWhatsappToAdminNumbers(payload.whatsappMessage, settings, {
      dedupeKeyPrefix: `invoice-paid:${Number(payload.invoice.id || 0) || 'unknown'}`
    });
  } catch (error) {
    logger.warn(`[AdminPaymentNotification] Gagal kirim WhatsApp admin: ${error.message || String(error)}`);
    results.whatsapp = { success: false, error: error.message || String(error) };
  }

  return {
    success: Boolean(results.push?.success || results.whatsapp?.success),
    ...results
  };
}

function buildAdminAgentVoucherNotificationPayload(txId) {
  const id = Number(txId || 0);
  if (!id) return null;
  const tx = db.prepare(`
    SELECT t.*, a.name AS agent_name, a.username AS agent_username
    FROM agent_transactions t
    JOIN agents a ON a.id = t.agent_id
    WHERE t.id = ? AND t.type = 'voucher_sale'
  `).get(id);
  if (!tx) return null;

  const amount = Number(tx.amount_buy || 0) || 0;
  const sell = Number(tx.amount_sell || 0) || 0;
  const qtyLabel = tx.voucher_batch_id ? `Batch #${tx.voucher_batch_id}` : (tx.voucher_code || `Transaksi #${tx.id}`);
  const agentLabel = `${tx.agent_name || 'Agent'}${tx.agent_username ? ` (@${tx.agent_username})` : ''}`;
  return {
    tx,
    title: 'Pemasukan voucher agen',
    body: `${agentLabel} ${qtyLabel} masuk ${formatRupiah(amount)}`,
    whatsappMessage: [
      '*PEMASUKAN VOUCHER AGEN*',
      '',
      `Agent: ${agentLabel}`,
      `Transaksi: #${tx.id}`,
      `Voucher: ${qtyLabel}`,
      `Paket: ${tx.profile_name || '-'}`,
      `Modal agen: ${formatRupiah(amount)}`,
      `Harga jual: ${formatRupiah(sell)}`,
      `Waktu: ${tx.created_at ? new Date(tx.created_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}`
    ].join('\n')
  };
}

async function notifyAgentVoucherIncome(txId) {
  const payload = buildAdminAgentVoucherNotificationPayload(txId);
  if (!payload) return { success: false, skipped: true, reason: 'tx-not-found' };

  const settings = getSettingsWithCache();
  const results = {};

  try {
    if (isPushConfigured(settings)) {
      results.push = await queuePushToAdmins(getAdminPushRecipients(settings), {
        settings,
        title: payload.title,
        message: payload.body,
        targetUrl: '/admin/bookkeeping',
        data: {
          kind: 'agent_voucher_income',
          source: 'agent-voucher',
          txId: Number(payload.tx.id || 0) || null,
          agentId: Number(payload.tx.agent_id || 0) || null,
          voucherBatchId: Number(payload.tx.voucher_batch_id || 0) || null
        }
      });
    }
  } catch (error) {
    logger.warn(`[AdminPaymentNotification] Gagal kirim push voucher agent: ${error.message || String(error)}`);
    results.push = { success: false, error: error.message || String(error) };
  }

  return {
    success: Boolean(results.push?.success),
    ...results
  };
}

async function notifyApprovalRequired({
  type = 'customer',
  title = '',
  requester = '',
  subject = '',
  detail = '',
  targetUrl = '/admin/customer-requests'
} = {}) {
  const settings = getSettingsWithCache();
  const cleanTitle = normalizeText(title) || 'Approval diperlukan';
  const cleanRequester = normalizeText(requester) || '-';
  const cleanSubject = normalizeText(subject) || '-';
  const cleanDetail = normalizeText(detail);
  const cleanTargetUrl = normalizeText(targetUrl) || '/admin/customer-requests';
  const absoluteTargetUrl = resolveAbsoluteTargetUrl(cleanTargetUrl);
  const body = `${cleanSubject} menunggu persetujuan admin`;
  const whatsappMessage = [
    '*APPROVAL DIPERLUKAN*',
    '',
    `Jenis: ${cleanTitle}`,
    `Pengaju: ${cleanRequester}`,
    `Data: ${cleanSubject}`,
    cleanDetail ? `Detail: ${cleanDetail}` : '',
    `Buka: ${absoluteTargetUrl}`
  ].filter(Boolean).join('\n');

  const results = {};
  try {
    if (isPushConfigured(settings)) {
      results.push = await queuePushToAdmins(getAdminPushRecipients(settings), {
        settings,
        title: cleanTitle,
        message: body,
        targetUrl: cleanTargetUrl,
        data: {
          kind: 'approval_required',
          source: String(type || 'approval'),
          requestKey: `${String(type || 'approval')}:${cleanRequester}:${cleanSubject}`,
          targetUrl: absoluteTargetUrl
        }
      });
    }
  } catch (error) {
    logger.warn(`[AdminApprovalNotification] Gagal kirim push admin: ${error.message || String(error)}`);
    results.push = { success: false, error: error.message || String(error) };
  }

  try {
    results.whatsapp = await sendWhatsappToAdminNumbers(whatsappMessage, settings, {
      extraNumbers: resolveApprovalNocNumbers(settings),
      dedupeKeyPrefix: `approval:${String(type || 'approval')}:${cleanRequester}:${cleanSubject}`
    });
  } catch (error) {
    logger.warn(`[AdminApprovalNotification] Gagal kirim WhatsApp admin: ${error.message || String(error)}`);
    results.whatsapp = { success: false, error: error.message || String(error) };
  }

  return {
    success: Boolean(results.push?.success || results.whatsapp?.success),
    ...results
  };
}

function getTicketNotificationContext(ticketId) {
  const id = Number(ticketId || 0);
  if (!Number.isFinite(id) || id <= 0) return null;
  return db.prepare(`
    SELECT t.*,
           c.name AS customer_name,
           c.phone AS customer_phone,
           c.address AS customer_address,
           p.name AS package_name,
           tech.name AS technician_name
    FROM tickets t
    JOIN customers c ON c.id = t.customer_id
    LEFT JOIN packages p ON p.id = c.package_id
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    WHERE t.id = ?
  `).get(id);
}

function buildTicketNotificationPayload(ticket, options = {}) {
  if (!ticket) return null;
  const adminTargetUrl = normalizeText(options.adminTargetUrl) || `/admin/tickets/${ticket.id}`;
  const techTargetUrl = normalizeText(options.techTargetUrl) || '/tech/pool';
  const baseUrl = normalizeText(options.baseUrl);
  const subject = normalizeText(ticket.subject) || 'Keluhan pelanggan';
  const customerName = normalizeText(ticket.customer_name) || 'Pelanggan';
  const createdAt = ticket.created_at
    ? new Date(ticket.created_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
    : new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

  return {
    title: 'Tiket keluhan baru',
    body: `${subject} - ${customerName}`,
    adminTargetUrl,
    techTargetUrl,
    absoluteAdminTargetUrl: resolveAbsoluteTargetUrl(adminTargetUrl, baseUrl),
    absoluteTechTargetUrl: resolveAbsoluteTargetUrl(techTargetUrl, baseUrl),
    whatsappMessage: [
      '*TIKET KELUHAN BARU*',
      '',
      `Tiket: #${ticket.id}`,
      `Pelanggan: ${customerName}`,
      `WhatsApp: ${normalizeText(ticket.customer_phone) || '-'}`,
      `Alamat: ${normalizeText(ticket.customer_address) || '-'}`,
      `Paket: ${normalizeText(ticket.package_name) || '-'}`,
      `Subjek: ${subject}`,
      `Pesan: ${normalizeText(ticket.message) || '-'}`,
      `Waktu: ${createdAt}`,
      '',
      `Buka admin: ${resolveAbsoluteTargetUrl(adminTargetUrl, baseUrl)}`,
      `Buka teknisi: ${resolveAbsoluteTargetUrl(techTargetUrl, baseUrl)}`
    ].join('\n')
  };
}

async function notifyTicketCreated({ ticketId, baseUrl = '' } = {}) {
  const ticket = getTicketNotificationContext(ticketId);
  const payload = buildTicketNotificationPayload(ticket, { baseUrl });
  if (!ticket || !payload) return { success: false, skipped: true, reason: 'ticket-not-found' };

  const settings = getSettingsWithCache();
  const results = {};

  try {
    const techSvc = require('./techService');
    const technicians = ticket.category === 'billing_account'
      ? []
      : (techSvc.getAllTechnicians() || []).filter((tech) => Number(tech.is_active || 0) === 1);

    if (isPushConfigured(settings)) {
      results.adminPush = await queuePushToAdmins(getAdminPushRecipients(settings), {
        settings,
        title: payload.title,
        message: payload.body,
        targetUrl: payload.adminTargetUrl,
        data: {
          kind: 'ticket',
          source: 'customer_ticket',
          ticketId: Number(ticket.id || 0) || null,
          customerId: Number(ticket.customer_id || 0) || null,
          targetUrl: payload.absoluteAdminTargetUrl
        }
      });

      results.technicianPush = technicians.length
        ? await queuePushToTechnicians(technicians, {
            settings,
            title: payload.title,
            message: payload.body,
            targetUrl: payload.techTargetUrl,
            data: {
              kind: 'ticket',
              source: 'customer_ticket',
              ticketId: Number(ticket.id || 0) || null,
              customerId: Number(ticket.customer_id || 0) || null,
              targetUrl: payload.absoluteTechTargetUrl
            }
          })
        : { success: false, skipped: true, reason: 'admin-only-category' };
    }

  } catch (error) {
    logger.warn(`[TicketNotification] Gagal kirim notifikasi teknisi: ${error.message || String(error)}`);
    results.technician = { success: false, error: error.message || String(error) };
  }

  try {
    results.whatsapp = await sendWhatsappToAdminNumbers(payload.whatsappMessage, settings, {
      extraNumbers: resolveApprovalNocNumbers(settings),
      dedupeKeyPrefix: `ticket:${Number(ticket.id || 0) || 'unknown'}:admin`
    });
  } catch (error) {
    logger.warn(`[TicketNotification] Gagal kirim WhatsApp tiket: ${error.message || String(error)}`);
    results.whatsapp = { success: false, error: error.message || String(error) };
  }

  return {
    success: Boolean(results.adminPush?.success || results.technicianPush?.success || results.technicianWhatsapp?.success || results.whatsapp?.success),
    ...results
  };
}

async function notifyTicketAssigned({ ticketId, baseUrl = '' } = {}) {
  const ticket = getTicketNotificationContext(ticketId);
  if (!ticket || !ticket.technician_id) return { success: false, skipped: true, reason: 'ticket-or-technician-not-found' };
  const settings = getSettingsWithCache();
  const technician = db.prepare('SELECT id, name, phone, username FROM technicians WHERE id = ?').get(ticket.technician_id);
  if (!technician) return { success: false, skipped: true, reason: 'technician-not-found' };
  const targetUrl = `/tech/tickets/${ticket.id}`;
  const absoluteUrl = resolveAbsoluteTargetUrl(targetUrl, baseUrl);
  const title = `Tiket #${ticket.id} ditugaskan`;
  const message = `${normalizeText(ticket.customer_name) || 'Pelanggan'} - ${normalizeText(ticket.subject) || 'Keluhan pelanggan'}`;
  const whatsappMessage = [
    '*TUGAS TIKET BARU*', '', `Tiket: #${ticket.id}`, `Pelanggan: ${ticket.customer_name || '-'}`,
    `Telepon: ${ticket.customer_phone || '-'}`, `Alamat: ${ticket.customer_address || '-'}`,
    `Keluhan: ${ticket.subject || '-'}`, '', `Buka tugas: ${absoluteUrl}`
  ].join('\n');
  const push = isPushConfigured(settings)
    ? await queuePushToTechnicians([technician], {
        settings, title, message, targetUrl,
        data: { kind: 'ticket_assignment', ticketId: Number(ticket.id), customerId: Number(ticket.customer_id), targetUrl: absoluteUrl }
      })
    : { success: false, skipped: true };
  const whatsapp = await sendWhatsappToTechnicianNumbers([technician], whatsappMessage, settings, {
    dedupeKeyPrefix: `ticket:${ticket.id}:assigned:${technician.id}`
  });
  return { success: Boolean(push.success || whatsapp.success), push, whatsapp };
}

async function notifyTicketReply({ ticketId, senderType = 'customer', baseUrl = '' } = {}) {
  const ticket = getTicketNotificationContext(ticketId);
  if (!ticket) return { success: false, skipped: true, reason: 'ticket-not-found' };
  const settings = getSettingsWithCache();
  if (!isPushConfigured(settings)) return { success: false, skipped: true, reason: 'push-disabled' };
  const title = `Pesan baru tiket #${ticket.id}`;
  const message = `${ticket.customer_name || 'Pelanggan'} - ${ticket.subject || 'Keluhan pelanggan'}`;
  if (String(senderType) === 'customer') {
    const adminTargetUrl = `/admin/tickets/${ticket.id}`;
    const adminPush = await queuePushToAdmins(getAdminPushRecipients(settings), {
      settings, title, message, targetUrl: adminTargetUrl,
      data: { kind: 'ticket_reply', ticketId: Number(ticket.id), customerId: Number(ticket.customer_id), targetUrl: resolveAbsoluteTargetUrl(adminTargetUrl, baseUrl) }
    });
    let technicianPush = { success: false, skipped: true };
    if (ticket.technician_id) {
      const technician = db.prepare('SELECT id, name, phone, username FROM technicians WHERE id = ?').get(ticket.technician_id);
      if (technician) {
        const techTargetUrl = `/tech/tickets/${ticket.id}`;
        technicianPush = await queuePushToTechnicians([technician], {
          settings, title, message, targetUrl: techTargetUrl,
          data: { kind: 'ticket_reply', ticketId: Number(ticket.id), customerId: Number(ticket.customer_id), targetUrl: resolveAbsoluteTargetUrl(techTargetUrl, baseUrl) }
        });
      }
    }
    return { success: Boolean(adminPush.success || technicianPush.success), adminPush, technicianPush };
  }
  return { success: false, skipped: true, reason: 'customer-delivery-handled-by-portal-notification' };
}

async function notifyTicketSlaBreach({ ticketId, kind = 'resolution', baseUrl = '' } = {}) {
  const ticket = getTicketNotificationContext(ticketId);
  if (!ticket) return { success: false, skipped: true, reason: 'ticket-not-found' };
  const settings = getSettingsWithCache();
  const targetUrl = `/admin/tickets/${ticket.id}`;
  const title = `SLA tiket #${ticket.id} terlewati`;
  const body = `${kind === 'response' ? 'Belum direspons' : 'Belum selesai'} - ${ticket.customer_name || 'Pelanggan'}`;
  const absoluteUrl = resolveAbsoluteTargetUrl(targetUrl, baseUrl);
  const whatsappMessage = ['*PERINGATAN SLA TIKET*', '', `Tiket: #${ticket.id}`, `Pelanggan: ${ticket.customer_name || '-'}`,
    `Kendala: ${ticket.subject || '-'}`, `Tahap: ${kind === 'response' ? 'Respons awal' : 'Penyelesaian'}`, '', `Buka tiket: ${absoluteUrl}`].join('\n');
  const push = isPushConfigured(settings)
    ? await queuePushToAdmins(getAdminPushRecipients(settings), { settings, title, message: body, targetUrl, data: { kind: 'ticket_sla', ticketId: Number(ticket.id), targetUrl: absoluteUrl } })
    : { success: false, skipped: true };
  const whatsapp = await sendWhatsappToAdminNumbers(whatsappMessage, settings, {
    extraNumbers: resolveApprovalNocNumbers(settings), dedupeKeyPrefix: `ticket:${ticket.id}:sla:${kind}`
  });
  return { success: Boolean(push.success || whatsapp.success), push, whatsapp };
}

module.exports = {
  buildAdminPaymentNotificationPayload,
  buildAdminAgentVoucherNotificationPayload,
  notifyInvoicePaid,
  notifyAgentVoucherIncome,
  notifyApprovalRequired,
  notifyTicketCreated,
  notifyTicketAssigned,
  notifyTicketReply,
  notifyTicketSlaBreach
};
