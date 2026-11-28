const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const customerSvc = require('./customerService');
const billingSvc = require('./billingService');
const mikrotikSvc = require('./mikrotikService');
const voucherCodeSvc = require('./voucherCodeService');
const { buildHotspotVoucherUser } = require('./mikhmonVoucherService');
const ticketSvc = require('./ticketService');
const fs = require('fs');
const path = require('path');

let bot = null;
const pendingTicketReplies = new Map();
const PENDING_TICKET_REPLY_TTL_MS = 10 * 60 * 1000;

async function createTelegramHotspotVoucher({ profile, validity, trackingComment, source }) {
  const profileName = String(profile?.name || '').trim();
  const onLogin = profile?.onLogin || profile?.['on-login'] || '';

  for (let attempt = 0; attempt < 10; attempt++) {
    const reservation = voucherCodeSvc.createReservedCode({
      length: 6,
      charset: 'numbers',
      source
    });
    const code = reservation.code;

    try {
      await mikrotikSvc.addHotspotUser(buildHotspotVoucherUser({
        code,
        password: code,
        profile: profileName,
        validity,
        trackingComment: typeof trackingComment === 'function' ? trackingComment(code) : trackingComment,
        onLogin
      }));
      voucherCodeSvc.finalizeReservation(reservation, { source });
      return code;
    } catch (error) {
      const message = String(error?.message || error || '').toLowerCase();
      const duplicate = message.includes('already') || message.includes('exist') || message.includes('duplicate');
      if (duplicate) {
        voucherCodeSvc.finalizeReservation(reservation, { source: 'mikrotik-existing' });
        continue;
      }
      voucherCodeSvc.releaseReservation(reservation);
      throw error;
    }
  }

  throw new Error('Gagal membuat kode voucher unik');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getTicketTelegramTarget() {
  return String(getSetting('telegram_admin_group_id', '') || getSetting('telegram_admin_id', '') || '').trim();
}

function getAdminGroupId() {
  return String(getSetting('telegram_admin_group_id', '') || '').trim();
}

function getOwnerAdminId() {
  return String(getSetting('telegram_admin_id', '') || '').trim();
}

function normalizeTelegramId(value) {
  return String(value ?? '').trim();
}

function getPendingReplyKey(chatId, userId) {
  return `${normalizeTelegramId(chatId)}:${normalizeTelegramId(userId)}`;
}

function setPendingTicketReply(chatId, userId, ticketId, promptMessageId = '') {
  if (!chatId || !userId || !ticketId) return;
  pendingTicketReplies.set(getPendingReplyKey(chatId, userId), {
    ticketId: Number(ticketId),
    promptMessageId: normalizeTelegramId(promptMessageId),
    expiresAt: Date.now() + PENDING_TICKET_REPLY_TTL_MS
  });
}

function consumePendingTicketReply(chatId, userId) {
  const key = getPendingReplyKey(chatId, userId);
  const pending = pendingTicketReplies.get(key);
  if (!pending) return null;
  pendingTicketReplies.delete(key);
  if (Number(pending.expiresAt || 0) < Date.now()) return null;
  return pending;
}

function isOwnerAdminUser(source = {}) {
  const ownerId = getOwnerAdminId();
  const fromId = normalizeTelegramId(source.from?.id);
  return Boolean(ownerId && fromId && ownerId === fromId);
}

function isConfiguredAdminGroupChat(chat = {}) {
  const groupId = getAdminGroupId();
  const chatId = normalizeTelegramId(chat.id);
  return Boolean(groupId && chatId && groupId === chatId);
}

function canUseTicketGroupAction(source = {}) {
  return isOwnerAdminUser(source) || isConfiguredAdminGroupChat(source.message?.chat || source.chat || {});
}

function canReplyToTicketFromMessage(msg = {}) {
  if (!msg.from?.id || msg.from?.is_bot) return false;
  if (isConfiguredAdminGroupChat(msg.chat || {})) return true;
  return isOwnerAdminUser(msg);
}

function getTelegramSenderName(user = {}) {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return fullName || user.username || 'Admin';
}

function saveTelegramTicketReply(ticket, msg, text) {
  const cleanText = String(text || '').trim();
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (!cleanText) throw new Error('Balasan tidak boleh kosong.');

  const row = ticketSvc.addTicketMessage(ticket.id, {
    sender_type: 'admin',
    sender_name: getTelegramSenderName(msg.from),
    message: cleanText,
    telegram_chat_id: String(msg.chat?.id || ''),
    telegram_message_id: String(msg.message_id || '')
  });

  customerSvc.addPortalNotification(ticket.customer_id, {
    kind: 'ticket',
    tab: 'ticketing',
    title: `Balasan admin untuk tiket #${ticket.id}`,
    body: String(row.message || '').slice(0, 160) || 'Admin membalas tiket Anda.'
  }, { dedupeWindowMs: 30 * 1000 });

  return row;
}

function extractTicketIdFromTelegramMessage(message = {}) {
  const candidates = [
    message.text,
    message.caption,
    message.reply_to_message?.text,
    message.reply_to_message?.caption
  ].filter(Boolean);

  for (const value of candidates) {
    const text = String(value || '');
    const patterns = [
      /CHAT\s+PELANGGAN\s*#?\s*(\d+)/i,
      /tiket\s*#?\s*(\d+)/i,
      /ticket\s*#?\s*(\d+)/i,
      /\/balas\s+#?\s*(\d+)/i
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match?.[1]) return Number(match[1]);
    }
  }

  return 0;
}

function resolveTicketFromTelegramReply(msg = {}) {
  const replied = msg.reply_to_message;
  if (!replied) return null;

  const repliedMessageId = String(replied.message_id || '');
  const chatId = String(msg.chat?.id || '');
  let ticket = ticketSvc.getTicketByTelegramMessageId(repliedMessageId, chatId);
  if (ticket) return ticket;

  const ticketId = extractTicketIdFromTelegramMessage(replied);
  if (!ticketId) return null;
  return ticketSvc.getTicketById(ticketId);
}

function buildTicketAdminUrl(ticketId, baseUrl = '') {
  const root = String(baseUrl || getSetting('app_url', '') || getSetting('public_base_url', '') || '').replace(/\/+$/g, '');
  return root ? `${root}/admin/tickets/${ticketId}` : `/admin/tickets/${ticketId}`;
}

function buildTicketNotificationCaption(ticket, messageRow, baseUrl = '') {
  const parts = [
    `🎫 <b>CHAT PELANGGAN #${ticket.id}</b>`,
    '',
    `👤 <b>Pelanggan:</b> ${escapeHtml(ticket.customer_name || '-')}`,
    `📞 <b>HP:</b> ${escapeHtml(ticket.customer_phone || '-')}`,
    `📍 <b>Alamat:</b> ${escapeHtml(ticket.customer_address || '-')}`,
    `📝 <b>Subjek:</b> ${escapeHtml(ticket.subject || '-')}`
  ];
  if (messageRow?.message) {
    parts.push('', `💬 ${escapeHtml(messageRow.message)}`);
  }
  parts.push('', 'Reply pesan bot ini untuk membalas ke portal pelanggan. Alternatif: /balas ' + ticket.id + ' isi balasan');
  parts.push(`Detail: ${escapeHtml(buildTicketAdminUrl(ticket.id, baseUrl))}`);
  return parts.join('\n');
}

function buildTicketNotificationCaptionSimple(ticket, messageRow) {
  const customerName = escapeHtml(ticket.customer_name || '-');
  const subject = escapeHtml(ticket.subject || '-');
  const problem = escapeHtml(messageRow?.message || ticket.message || '-');
  const phone = escapeHtml(ticket.customer_phone || '-');
  const address = escapeHtml(ticket.customer_address || '-');
  const parts = [
    `<b>Tiket #${ticket.id}</b> - ${customerName}`,
    '',
    `<b>Masalah:</b> ${subject}`,
    problem,
    '',
    `<b>Kontak:</b> ${phone}`
  ];
  if (address && address !== '-') parts.push(`<b>Alamat:</b> ${address}`);
  parts.push('', 'Reply pesan ini untuk membalas ke portal pelanggan.');
  parts.push(`Manual: /balas ${ticket.id} isi balasan`);
  return parts.join('\n');
}

function buildTelegramReplyMarkup(options = {}) {
  return options.reply_markup ? JSON.stringify(options.reply_markup) : undefined;
}

async function sendTelegramMessageDirect(target, text, options = {}) {
  const token = String(getSetting('telegram_bot_token', '') || '').trim();
  if (!token) throw new Error('telegram-token-empty');
  const payload = new URLSearchParams();
  payload.set('chat_id', String(target));
  payload.set('text', String(text || ''));
  if (options.parse_mode) payload.set('parse_mode', options.parse_mode);
  const replyMarkup = buildTelegramReplyMarkup(options);
  if (replyMarkup) payload.set('reply_markup', replyMarkup);

  const response = await axios.post(`https://api.telegram.org/bot${token}/sendMessage`, payload.toString(), {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    timeout: 15000,
    validateStatus: () => true
  });
  if (response.status < 200 || response.status >= 300 || response.data?.ok === false) {
    throw new Error(response.data?.description || `Telegram API gagal (${response.status})`);
  }
  return response.data?.result || null;
}

async function notifyTicketMessage({ ticketId, messageId, baseUrl = '' } = {}) {
  const target = getTicketTelegramTarget();
  if (!target) return { skipped: true, reason: 'telegram-target-empty' };
  const ticket = ticketSvc.getTicketById(ticketId);
  const messageRow = ticketSvc.getTicketMessageById(messageId);
  if (!ticket || !messageRow) return { skipped: true, reason: 'ticket-message-not-found' };

  const caption = buildTicketNotificationCaptionSimple(ticket, messageRow);
  const options = {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Balas', callback_data: `ticket_reply_${ticket.id}` },
          { text: 'Lihat Tiket', callback_data: `ticket_view_${ticket.id}` }
        ],
        [
          { text: 'Progress', callback_data: `ticket_progress_${ticket.id}` },
          { text: 'Tutup', callback_data: `ticket_close_confirm_${ticket.id}` }
        ]
      ]
    }
  };

  let sent;
  const captionWithAttachment = messageRow.image_url
    ? `${caption}\n\nLampiran: ${escapeHtml(messageRow.image_url)}`
    : caption;
  try {
    if (!bot) {
      sent = await sendTelegramMessageDirect(target, captionWithAttachment, options);
    } else if (messageRow.image_url) {
      const imagePath = path.join(__dirname, '..', 'public', String(messageRow.image_url).replace(/^\/+/, ''));
      if (fs.existsSync(imagePath)) {
        sent = await bot.sendPhoto(target, imagePath, { ...options, caption });
      } else {
        sent = await bot.sendMessage(target, captionWithAttachment, options);
      }
    } else {
      sent = await bot.sendMessage(target, caption, options);
    }
  } catch (error) {
    logger.warn(`[Telegram] Kirim tiket via polling bot gagal, mencoba API langsung: ${error.message || error}`);
    sent = await sendTelegramMessageDirect(target, captionWithAttachment, options);
  }

  if (sent?.message_id) {
    ticketSvc.setMessageTelegramId(messageRow.id, String(sent.message_id), String(sent.chat?.id || target));
  }
  return { ok: true, telegramMessageId: sent?.message_id || null };
}

async function notifyPaymentVerification({ verification, baseUrl = '' } = {}) {
  const target = getTicketTelegramTarget();
  if (!target || !verification) return { skipped: true, reason: 'telegram-target-empty' };
  const root = String(baseUrl || getSetting('app_url', '') || getSetting('public_base_url', '') || '').replace(/\/+$/g, '');
  const adminUrl = `${root}/admin/billing?verification=${encodeURIComponent(String(verification.id || ''))}#payment-verifications`;
  const invoiceLabel = Array.isArray(verification.invoiceIds) && verification.invoiceIds.length
    ? verification.invoiceIds.map((id) => `INV-${id}`).join(', ')
    : '-';
  const text = [
    '<b>VERIFIKASI TRANSFER PELANGGAN</b>',
    '',
    `<b>Pelanggan:</b> ${escapeHtml(verification.customer_name || '-')}`,
    `<b>HP:</b> ${escapeHtml(verification.customer_phone || '-')}`,
    `<b>Invoice:</b> ${escapeHtml(invoiceLabel)}`,
    `<b>Nominal:</b> Rp ${Number(verification.exact_amount || 0).toLocaleString('id-ID')}`,
    `<b>Catatan:</b> ${escapeHtml(verification.request_note || '-')}`,
    '',
    'Periksa mutasi rekening sebelum menyetujui pembayaran.'
  ].join('\n');
  const options = {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[{ text: 'Lihat Tagihan', url: adminUrl }]]
    }
  };
  try {
    if (bot) return { ok: true, message: await bot.sendMessage(target, text, options) };
    return { ok: true, message: await sendTelegramMessageDirect(target, text, options) };
  } catch (error) {
    logger.warn(`[Telegram] Notifikasi verifikasi transfer gagal: ${error.message || error}`);
    return { ok: false, error: error.message || String(error) };
  }
}

function initTelegram() {
  const enabled = getSetting('telegram_enabled', false);
  const token = getSetting('telegram_bot_token', '');

  if (!enabled || !token) {
    if (bot) {
      bot.stopPolling();
      bot = null;
      logger.info('Telegram Bot: Dihentikan (Nonaktif)');
    }
    return;
  }

  // Jika token berubah, kita harus stop bot lama dan buat baru
  if (bot && bot.token !== token) {
    bot.stopPolling();
    bot = null;
    logger.info('Telegram Bot: Token berubah, me-restart bot...');
  }

  if (bot) {
    logger.info('Telegram Bot: Sudah berjalan, melewati inisialisasi.');
    return; 
  }

  bot = new TelegramBot(token, { polling: true });
  
  // Clear webhook to ensure polling works (Sync)
  bot.deleteWebHook().then(() => {
    bot.getMe().then(me => {
      logger.info(`Telegram Bot: Terhubung sebagai @${me.username}`);
    }).catch(e => logger.error('Telegram Bot Error (getMe):', e.message));
  }).catch(e => logger.error('Telegram Bot Error (deleteWebHook):', e.message));

  // Middleware Admin Check (Fetch latest ID every time)
  const isAdmin = (msg) => {
    return isOwnerAdminUser(msg);
  };

  // Helper Mikhmon Parser
  const parseMikhmon = (script) => {
    if (!script) return null;
    // Format: :put (",rem,ID,VALIDITY,PRICE,MODE,")
    const match = script.match(/",rem,.*?,(.*?),(.*?),.*?"/);
    if (match) {
      return {
        validity: match[1],
        price: match[2]
      };
    }
    return null;
  };

  // Main Menu (Inline Keyboard for better visibility)
  const mainMenu = {
    reply_markup: {
      inline_keyboard: [
        [{ text: '📊 Statistik', callback_data: 'menu_stats' }, { text: '👥 Pelanggan', callback_data: 'menu_cust' }],
        [{ text: '🎫 Voucher', callback_data: 'menu_vouch' }, { text: '💰 Tagihan', callback_data: 'menu_bill' }],
        [{ text: '⚙️ MikroTik Status', callback_data: 'menu_mt' }],
        [{ text: '🔄 Refresh', callback_data: 'menu_main' }]
      ]
    }
  };

  bot.onText(/\/start|\/menu/i, (msg) => {
    if (!isAdmin(msg)) return bot.sendMessage(msg.chat.id, `Maaf, Anda tidak memiliki akses admin.\nChat ID Anda: ${msg.from.id}`);
    bot.sendMessage(msg.chat.id, '🏠 *PANEL ADMIN RTRW-NET*\nSilakan pilih menu di bawah ini:', { parse_mode: 'Markdown', ...mainMenu });
  });

  bot.on('message', async (msg) => {
    const text = msg.text;
    if (text === '/start' || text === '/menu') return; // Handled by onText
    if (/^\/(?:balas|reply)(?:@\w+)?\s+/i.test(String(text || '').trim())) return;

    if (String(text || '').trim() && !String(text || '').trim().startsWith('/')) {
      const pending = consumePendingTicketReply(msg.chat?.id, msg.from?.id);
      if (pending) {
        if (!canReplyToTicketFromMessage(msg)) return;
        const ticket = ticketSvc.getTicketById(pending.ticketId);
        if (!ticket) {
          return bot.sendMessage(msg.chat.id, `Tiket #${pending.ticketId} tidak ditemukan.`, {
            reply_to_message_id: msg.message_id
          }).catch(() => {});
        }
        try {
          saveTelegramTicketReply(ticket, msg, text);
          return bot.sendMessage(msg.chat.id, `Balasan terkirim ke portal pelanggan untuk tiket #${ticket.id}.`, {
            reply_to_message_id: msg.message_id
          }).catch(() => {});
        } catch (error) {
          return bot.sendMessage(msg.chat.id, `Gagal menyimpan balasan: ${error.message || error}`, {
            reply_to_message_id: msg.message_id
          }).catch(() => {});
        }
      }
    }

    if (msg.reply_to_message) {
      if (!canReplyToTicketFromMessage(msg)) return;
      const ticket = resolveTicketFromTelegramReply(msg);
      if (!ticket) {
        if (msg.reply_to_message.from?.is_bot) {
          bot.sendMessage(msg.chat.id, 'Balasan belum bisa dikirim. Pastikan reply langsung ke pesan tiket/chat pelanggan dari bot.', {
            reply_to_message_id: msg.message_id
          }).catch(() => {});
        }
        return;
      }
      if (!String(text || '').trim()) {
        bot.sendMessage(msg.chat.id, 'Balasan tiket versi ini harus berupa teks. Gambar dari admin Telegram belum didukung.', {
          reply_to_message_id: msg.message_id
        }).catch(() => {});
        return;
      }
      try {
        saveTelegramTicketReply(ticket, msg, text);
        bot.sendMessage(msg.chat.id, `✅ Balasan terkirim ke portal pelanggan untuk tiket #${ticket.id}.`, {
          reply_to_message_id: msg.message_id
        }).catch(() => {});
      } catch (error) {
        bot.sendMessage(msg.chat.id, `❌ Gagal menyimpan balasan: ${error.message || error}`).catch(() => {});
      }
      return;
    }

    // Logika handle text manual jika diperlukan (misal untuk perintah kick/edit)
  });

  bot.onText(/^\/(?:balas|reply)(?:@\w+)?\s+#?(\d+)\s+([\s\S]+)/i, async (msg, match) => {
    if (!canUseTicketGroupAction(msg)) return;
    const ticketId = Number(match[1]);
    const replyText = String(match[2] || '').trim();
    if (!ticketId || !replyText) {
      return bot.sendMessage(msg.chat.id, 'Format: /balas 5 isi balasan', {
        reply_to_message_id: msg.message_id
      }).catch(() => {});
    }
    const ticket = ticketSvc.getTicketById(ticketId);
    if (!ticket) {
      return bot.sendMessage(msg.chat.id, `Tiket #${ticketId} tidak ditemukan.`, {
        reply_to_message_id: msg.message_id
      }).catch(() => {});
    }
    try {
      saveTelegramTicketReply(ticket, msg, replyText);
      return bot.sendMessage(msg.chat.id, `Balasan terkirim ke portal pelanggan untuk tiket #${ticket.id}.`, {
        reply_to_message_id: msg.message_id
      }).catch(() => {});
    } catch (error) {
      return bot.sendMessage(msg.chat.id, `Gagal menyimpan balasan: ${error.message || error}`, {
        reply_to_message_id: msg.message_id
      }).catch(() => {});
    }
  });

  // Callback Query Handling
  bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const data = query.data;

    const ticketActionMatch = String(data || '').match(/^ticket_(reply|view|progress|close|close_confirm|close_cancel)_(\d+)$/);
    if (ticketActionMatch) {
      if (!canUseTicketGroupAction(query)) {
        return bot.answerCallbackQuery(query.id, { text: 'Akses Ditolak' });
      }
      const action = ticketActionMatch[1];
      const ticketId = Number(ticketActionMatch[2]);
      const ticket = ticketSvc.getTicketById(ticketId);
      if (!ticket) return bot.answerCallbackQuery(query.id, { text: 'Tiket tidak ditemukan' });
      if (action === 'reply') {
        setPendingTicketReply(chatId, query.from?.id, ticketId, query.message?.message_id);
        await bot.answerCallbackQuery(query.id, { text: `Reply pesan berikut untuk tiket #${ticketId}` });
        const prompt = await bot.sendMessage(chatId, [
          `Balas tiket #${ticketId}`,
          `Pelanggan: ${escapeHtml(ticket.customer_name || '-')}`,
          '',
          'Reply pesan ini, lalu ketik balasan admin.'
        ].join('\n'), {
          parse_mode: 'HTML',
          reply_to_message_id: query.message.message_id,
          reply_markup: { force_reply: true, selective: true }
        });
        if (prompt?.message_id) {
          ticketSvc.setTelegramMessageLink(ticketId, String(prompt.chat?.id || chatId), String(prompt.message_id), 'reply_prompt');
        }
      } else if (action === 'view') {
        await bot.sendMessage(chatId, buildTicketNotificationCaption(ticket, null, ''), { parse_mode: 'HTML' });
        await bot.answerCallbackQuery(query.id, { text: 'Detail tiket dikirim' });
      } else if (action === 'progress') {
        ticketSvc.updateTicketStatus(ticketId, 'in_progress');
        ticketSvc.addTicketMessage(ticketId, {
          sender_type: 'system',
          sender_name: 'Sistem',
          message: 'Tiket sedang diproses oleh admin.'
        });
        customerSvc.addPortalNotification(ticket.customer_id, {
          kind: 'ticket',
          tab: 'ticketing',
          title: `Tiket #${ticketId} sedang diproses`,
          body: ticket.subject || 'Keluhan pelanggan sedang diproses admin.'
        }, { dedupeWindowMs: 60 * 1000 });
        await bot.answerCallbackQuery(query.id, { text: 'Status tiket menjadi progress' });
      } else if (action === 'close_confirm') {
        await bot.answerCallbackQuery(query.id, { text: 'Konfirmasi tutup tiket' });
        await bot.sendMessage(chatId, `Yakin tiket #${ticketId} sudah selesai?`, {
          reply_to_message_id: query.message.message_id,
          reply_markup: {
            inline_keyboard: [[
              { text: 'Ya, Tutup Tiket', callback_data: `ticket_close_${ticketId}` },
              { text: 'Batal', callback_data: `ticket_close_cancel_${ticketId}` }
            ]]
          }
        });
      } else if (action === 'close_cancel') {
        await bot.answerCallbackQuery(query.id, { text: 'Tutup tiket dibatalkan' });
      } else if (action === 'close') {
        ticketSvc.updateTicketStatus(ticketId, 'resolved');
        ticketSvc.addTicketMessage(ticketId, {
          sender_type: 'system',
          sender_name: 'Sistem',
          message: 'Tiket ditandai selesai oleh admin.'
        });
        customerSvc.addPortalNotification(ticket.customer_id, {
          kind: 'ticket',
          tab: 'ticketing',
          title: `Tiket #${ticketId} selesai`,
          body: ticket.subject || 'Keluhan pelanggan sudah ditandai selesai.'
        }, { dedupeWindowMs: 60 * 1000 });
        await bot.answerCallbackQuery(query.id, { text: 'Tiket ditutup' });
      }
      return;
    }

    if (!isAdmin(query)) return bot.answerCallbackQuery(query.id, { text: 'Akses Ditolak' });

    if (data === 'menu_main') {
      bot.editMessageText('🏠 *PANEL ADMIN RTRW-NET*\nSilakan pilih menu di bawah ini:', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'Markdown',
        ...mainMenu
      });
    }

    else if (data === 'menu_stats') {
      const stats = customerSvc.getCustomerStats();
      const billing = billingSvc.getDashboardStats();
      let res = `*📊 STATISTIK SISTEM*\n\n`;
      res += `👥 Pelanggan: ${stats.total}\n`;
      res += `✅ Aktif: ${stats.active}\n`;
      res += `🚫 Terisolir: ${stats.suspended}\n\n`;
      res += `💰 Pendapatan Bulan Ini: Rp ${billing.thisMonth.toLocaleString('id-ID')}\n`;
      res += `⏳ Belum Dibayar: ${billing.unpaidCount} Tagihan`;
      
      bot.sendMessage(chatId, res, { 
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '⬅️ Kembali', callback_data: 'menu_main' }]] }
      });
    }

    else if (data === 'menu_cust') {
      bot.sendMessage(chatId, '👥 *MANAJEMEN PELANGGAN*\nPilih aksi:', {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔍 Cari Pelanggan', callback_data: 'cust_search' }],
            [{ text: '🚫 Daftar Terisolir', callback_data: 'cust_suspended' }],
            [{ text: '📡 List ONU (GenieACS)', callback_data: 'cust_listonu' }],
            [{ text: '⬅️ Kembali', callback_data: 'menu_main' }]
          ]
        }
      });
    }

    else if (data === 'menu_bill') {
      bot.sendMessage(chatId, '💰 *MANAJEMEN TAGIHAN*\nPilih aksi:', {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⏳ Tagihan Belum Bayar', callback_data: 'bill_unpaid' }],
            [{ text: '📈 Pendapatan Hari Ini', callback_data: 'bill_today' }],
            [{ text: '⬅️ Kembali', callback_data: 'menu_main' }]
          ]
        }
      });
    }

    else if (data === 'menu_vouch') {
      bot.sendMessage(chatId, '🎫 *MANAJEMEN VOUCHER*\nPilih aksi:', {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '➕ Buat Voucher Baru', callback_data: 'vouch_create' }],
            [{ text: '📜 Daftar Hotspot Profile', callback_data: 'vouch_profiles' }],
            [{ text: '⬅️ Kembali', callback_data: 'menu_main' }]
          ]
        }
      });
    }
    
    else if (data === 'menu_mt') {
      bot.sendMessage(chatId, '⚙️ *STATUS MIKROTIK*\nPilih data:', {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🚀 Resource System', callback_data: 'mt_resource' }],
            [{ text: '🟢 User Aktif (PPPoE/HS)', callback_data: 'mt_active' }],
            [{ text: '🔴 User Offline (PPPoE)', callback_data: 'mt_offline' }],
            [{ text: '🔑 List PPPoE Secrets', callback_data: 'mt_pppoe' }],
            [{ text: '⬅️ Kembali', callback_data: 'menu_main' }]
          ]
        }
      });
    }

    else if (data === 'mt_resource') {
      try {
        const res = await mikrotikSvc.getSystemResource();
        let txt = `*⚙️ MIKROTIK STATUS*\n\n`;
        txt += `Model: ${res.boardName || res['board-name'] || '-'}\n`;
        txt += `CPU: ${res.cpuLoad || res['cpu-load'] || '0'}%\n`;
        txt += `Uptime: ${res.uptime}\n`;
        txt += `Version: ${res.version}`;
        bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Gagal mengambil data MikroTik: ' + e.message);
      }
    }

    else if (data === 'mt_active') {
      try {
        const pppoe = await mikrotikSvc.getPppoeActive();
        const hs = await mikrotikSvc.getHotspotActive();
        const scripts = await mikrotikSvc.getSystemScripts();
        
        let txt = `*🟢 USER AKTIF*\n\n`;
        txt += `🌐 *PPPoE (${pppoe.length}):*\n`;
        pppoe.slice(0, 15).forEach(a => {
          const s = scripts.find(sc => sc.name === a.name);
          const failCount = s ? (s.source || '0') : '0';
          txt += `• \`${a.name}\` (${a.address}) [⚡${failCount}]\n`;
        });
        
        txt += `\n📶 *Hotspot (${hs.length}):*\n`;
        hs.slice(0, 5).forEach(h => {
          txt += `• \`${h.user}\` (${h.address})\n`;
        });
        
        txt += `\n_⚡ = Jumlah Gangguan Terdeteksi_`;
        bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Error: ' + e.message);
      }
    }

    else if (data === 'mt_offline') {
      try {
        const secrets = await mikrotikSvc.getPppoeSecrets();
        const active = await mikrotikSvc.getPppoeActive();
        const scripts = await mikrotikSvc.getSystemScripts();
        const activeNames = active.map(a => a.name);
        
        const offline = secrets.filter(s => !activeNames.includes(s.name) && s.disabled === false);
        
        let txt = `*🔴 USER PPPoE OFFLINE*\n`;
        txt += `============================\n`;
        txt += `📅 *${new Date().toLocaleString('id-ID')}*\n`;
        txt += `============================\n\n`;
        
        txt += `📋 *RINGKASAN:*\n`;
        txt += `• Total Secret: ${secrets.length}\n`;
        txt += `• Total Aktif: ${active.length}\n`;
        txt += `• *Terputus: ${offline.length}*\n\n`;
        
        txt += `👤 *DAFTAR USER OFFLINE:*\n`;
        if (offline.length === 0) {
          txt += `✅ Semua user online.\n`;
        } else {
          offline.slice(0, 25).forEach(s => {
            const sc = scripts.find(scr => scr.name === s.name);
            const failCount = sc ? (sc.source || '0') : '0';
            txt += `• \`${s.name}\` [⚡${failCount}x]\n`;
          });
          if (offline.length > 25) txt += `\n_...dan ${offline.length - 25} lainnya._\n`;
        }
        
        txt += `\n============================\n`;
        txt += `_Powered by Admin Portal_`;
        
        bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Error: ' + e.message);
      }
    }

    else if (data === 'mt_pppoe') {
      try {
        const secrets = await mikrotikSvc.getPppoeSecrets();
        let txt = `*🔑 PPPoE SECRETS (${secrets.length})*\n\n`;
        secrets.slice(0, 20).forEach(s => {
          txt += `• \`${s.name}\` (${s.profile})\n`;
        });
        if (secrets.length > 20) txt += `\n_Menampilkan 20 dari ${secrets.length}..._`;
        bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Error: ' + e.message);
      }
    }

    else if (data === 'cust_search') {
      bot.sendMessage(chatId, '🔍 *CARI PELANGGAN*\nKetik perintah `/cari [nama/wa]`\n\nContoh: `/cari budi` atau `/cari 0812`', { parse_mode: 'Markdown' });
    }

    else if (data === 'cust_listonu') {
      const customerDevice = require('./customerDeviceService');
      let res = await customerDevice.listDevicesWithTags(30);
      
      // Jika kosong, coba ambil semua perangkat
      if (!res.ok || res.devices.length === 0) {
        res = await customerDevice.listAllDevices(30);
      }

      if (!res.ok || res.devices.length === 0) {
        return bot.sendMessage(chatId, '📭 Tidak ada perangkat ONU yang terdeteksi di GenieACS.');
      }

      let txt = `*📡 DAFTAR ONU (GenieACS)*\n\n`;
      res.devices.forEach(d => {
        const id = d._id || 'Unknown ID';
        const tags = Array.isArray(d._tags) ? d._tags.join(', ') : (d._tags || '-');
        txt += `• \`${id}\`\n  └ Tag: ${tags}\n`;
      });
      bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
    }

    else if (data === 'cust_suspended') {
      const customers = customerSvc.getAllCustomers().filter(c => c.status === 'suspended');
      if (customers.length === 0) return bot.sendMessage(chatId, '✅ Tidak ada pelanggan yang terisolir.');
      let txt = `*🚫 PELANGGAN TERISOLIR (${customers.length})*\n\n`;
      customers.slice(0, 15).forEach(c => {
        txt += `• *${c.name}* (${c.phone})\n`;
      });
      if (customers.length > 15) txt += `\n_...dan ${customers.length - 15} lainnya._`;
      bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
    }

    else if (data === 'bill_unpaid') {
      const invoices = billingSvc.getAllInvoices().filter(i => i.status === 'unpaid');
      if (invoices.length === 0) return bot.sendMessage(chatId, '✅ Semua tagihan sudah lunas!');
      let txt = `*⏳ TAGIHAN BELUM BAYAR (${invoices.length})*\n\n`;
      invoices.slice(0, 15).forEach(i => {
        const c = customerSvc.getCustomerById(i.customer_id);
        txt += `• ${c ? c.name : 'Unknown'} - Rp ${i.amount.toLocaleString('id-ID')}\n`;
      });
      if (invoices.length > 15) txt += `\n_...dan ${invoices.length - 15} lainnya._`;
      bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
    }

    else if (data === 'bill_today') {
      try {
        const stats = billingSvc.getTodayRevenue();
        const total = stats.total || 0;
        const count = stats.count || 0;
        
        let txt = `*📈 PENDAPATAN HARI INI*\n\n`;
        txt += `💰 Total: *Rp ${total.toLocaleString('id-ID')}*\n`;
        txt += `🧾 Jumlah: ${count} Transaksi\n\n`;
        txt += `_Data berdasarkan pembayaran yang diverifikasi hari ini (Waktu Lokal)._`;
        bot.sendMessage(chatId, txt, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Error: ' + e.message);
      }
    }

    else if (data === 'vouch_profiles') {
      try {
        const profiles = await mikrotikSvc.getHotspotUserProfiles();
        const buttons = [];
        
        // Filter profiles that have Mikhmon Price
        const filtered = profiles.filter(p => parseMikhmon(p.onLogin));

        if (filtered.length === 0) {
          return bot.sendMessage(chatId, '⚠️ Tidak ditemukan paket yang memiliki harga jual (Format Mikhmon).');
        }

        filtered.forEach((p, index) => {
          const meta = parseMikhmon(p.onLogin);
          if (index % 2 === 0) buttons.push([]);
          buttons[buttons.length - 1].push({ text: `🎫 ${p.name} (Rp ${meta.price})`, callback_data: `vouch_gen:${p.name}` });
        });
        buttons.push([{ text: '⬅️ Kembali', callback_data: 'menu_vouch' }]);
        
        bot.sendMessage(chatId, '*📜 PILIH PAKET VOUCHER*\nSilakan klik paket untuk langsung membuat PIN:', { 
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: buttons }
        });
      } catch (e) {
        bot.sendMessage(chatId, 'Error: ' + e.message);
      }
    }
    
    else if (data.startsWith('vouch_gen:')) {
      const profileName = data.split(':')[1];
      try {
        const profiles = await mikrotikSvc.getHotspotUserProfiles();
        const profile = profiles.find(p => p.name === profileName);
        if (!profile) throw new Error('Profil tidak ditemukan');

        const meta = parseMikhmon(profile.onLogin);
        if (!meta) throw new Error('Data harga/durasi profil tidak ditemukan (Format Mikhmon)');

        const pin = await createTelegramHotspotVoucher({
          profile,
          validity: meta.validity,
          trackingComment: (code) => `vc-${code}-${profileName}`,
          source: 'telegram-voucher'
        });
        
        let res = `*🎫 VOUCHER BERHASIL (INSTAN)*\n\n`;
        res += `🎫 KODE VOUCHER: \`${pin}\`\n`;
        res += `💰 Harga: Rp ${meta.price}\n`;
        res += `⏳ Durasi: ${meta.validity}\n`;
        res += `📦 Paket: ${profileName}\n`;
        res += `\n_Silakan masukkan kode di atas pada halaman login hotspot._`;
        
        bot.sendMessage(chatId, res, { parse_mode: 'Markdown' });
      } catch (e) {
        bot.sendMessage(chatId, 'Gagal: ' + e.message);
      }
    }
    
    bot.answerCallbackQuery(query.id);
  });

  // Custom Commands
  bot.onText(/\/vouch (\S+) (\S+) (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return;
    const [_, profile, limit, comment] = match;
    try {
      const profiles = await mikrotikSvc.getHotspotUserProfiles();
      const selectedProfile = (profiles || []).find((item) => String(item?.name || '') === String(profile || ''));
      if (!selectedProfile) throw new Error('Profil tidak ditemukan');
      const pin = await createTelegramHotspotVoucher({
        profile: selectedProfile,
        validity: limit,
        trackingComment: comment,
        source: 'telegram-voucher-command'
      });
      bot.sendMessage(msg.chat.id, `*🎫 VOUCHER BERHASIL*\n\n🎫 KODE VOUCHER: \`${pin}\`\n📦 Paket: ${profile}\n⏳ Limit: ${limit}`, { parse_mode: 'Markdown' });
    } catch (e) {
      bot.sendMessage(msg.chat.id, 'Gagal: ' + e.message);
    }
  });

  bot.onText(/\/kick (\S+)/, async (msg, match) => {
    if (!isAdmin(msg)) return;
    try {
      const user = match[1];
      await mikrotikSvc.kickPppoeUser(user);
      await mikrotikSvc.kickHotspotUser(user);
      bot.sendMessage(msg.chat.id, `✅ Session *${user}* berhasil diputus.`);
    } catch (e) {
      bot.sendMessage(msg.chat.id, 'Gagal: ' + e.message);
    }
  });

  bot.onText(/\/editpppoe (\S+) (\S+)/, async (msg, match) => {
    if (!isAdmin(msg)) return;
    try {
      const [_, user, profile] = match;
      await mikrotikSvc.setPppoeProfile(user, profile);
      bot.sendMessage(msg.chat.id, `✅ Profile *${user}* diubah ke *${profile}*.`);
    } catch (e) {
      bot.sendMessage(msg.chat.id, 'Gagal: ' + e.message);
    }
  });

  bot.onText(/\/cari (.+)/, async (msg, match) => {
    if (!isAdmin(msg)) return;
    const query = match[1].toLowerCase();
    const customers = customerSvc.getAllCustomers().filter(c => 
      c.name.toLowerCase().includes(query) || c.phone.includes(query)
    );
    
    if (customers.length === 0) return bot.sendMessage(msg.chat.id, `❌ Pelanggan dengan keyword "${query}" tidak ditemukan.`);
    
    let res = `*🔍 HASIL PENCARIAN (${customers.length})*\n\n`;
    customers.slice(0, 10).forEach(c => {
      res += `👤 *${c.name}*\n📞 ${c.phone}\n🚦 Status: ${c.status === 'active' ? '✅ Aktif' : '🚫 Terisolir'}\n\n`;
    });
    if (customers.length > 10) res += `_...dan ${customers.length - 10} lainnya._`;
    bot.sendMessage(msg.chat.id, res, { parse_mode: 'Markdown' });
  });

  bot.on('polling_error', (error) => {
    logger.error('Telegram Polling Error:', error.message);
  });
}

// Export for manual re-init from settings
module.exports = { initTelegram, notifyTicketMessage, notifyPaymentVerification, sendSecurityAlert: (target,text) => sendTelegramMessageDirect(target,text) };
