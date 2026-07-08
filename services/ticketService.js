const db = require('../config/database');

function normalizeText(value, max = 4000) {
  return String(value || '').trim().slice(0, max);
}

function normalizeTicketStatus(status) {
  const raw = normalizeText(status, 32).toLowerCase();
  if (raw === 'resolved' || raw === 'closed' || raw === 'done') return 'resolved';
  if (raw === 'in_progress' || raw === 'progress' || raw === 'pending') return 'in_progress';
  return 'open';
}

function getAllTickets(status = null) {
  let query = `
    SELECT t.*,
      c.name as customer_name,
      c.phone as customer_phone,
      c.address as customer_address,
      tech.name as technician_name,
      (
        SELECT tm.message
        FROM ticket_messages tm
        WHERE tm.ticket_id = t.id
        ORDER BY tm.id DESC
        LIMIT 1
      ) as last_message,
      (
        SELECT COUNT(1)
        FROM ticket_messages tm
        WHERE tm.ticket_id = t.id
      ) as message_count
    FROM tickets t
    JOIN customers c ON t.customer_id = c.id
    LEFT JOIN technicians tech ON t.technician_id = tech.id
  `;

  if (status && status !== 'all') {
    query += ` WHERE t.status = ? ORDER BY COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC`;
    return db.prepare(query).all(normalizeTicketStatus(status));
  }

  query += ` ORDER BY CASE WHEN t.status = 'open' THEN 1 WHEN t.status = 'in_progress' THEN 2 ELSE 3 END, COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC`;
  return db.prepare(query).all();
}

function getTicketsByCustomerId(customerId) {
  return db.prepare(`
    SELECT t.*,
      tech.name as technician_name,
      (
        SELECT tm.message
        FROM ticket_messages tm
        WHERE tm.ticket_id = t.id
        ORDER BY tm.id DESC
        LIMIT 1
      ) as last_message,
      (
        SELECT COUNT(1)
        FROM ticket_messages tm
        WHERE tm.ticket_id = t.id
      ) as message_count
    FROM tickets t
    LEFT JOIN technicians tech ON t.technician_id = tech.id
    WHERE t.customer_id = ?
    ORDER BY COALESCE(t.last_message_at, t.updated_at, t.created_at) DESC
  `).all(customerId);
}

function getTicketById(id) {
  return db.prepare(`
    SELECT t.*,
      c.name as customer_name,
      c.phone as customer_phone,
      c.address as customer_address,
      tech.name as technician_name
    FROM tickets t
    JOIN customers c ON t.customer_id = c.id
    LEFT JOIN technicians tech ON t.technician_id = tech.id
    WHERE t.id = ?
  `).get(id);
}

function getTicketMessages(ticketId, options = {}) {
  const afterId = Math.max(0, Number(options.afterId || 0) || 0);
  return db.prepare(`
    SELECT *
    FROM ticket_messages
    WHERE ticket_id = ? AND id > ?
    ORDER BY id ASC
  `).all(ticketId, afterId);
}

function addTicketMessage(ticketId, data = {}) {
  const ticket = getTicketById(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  const senderType = ['admin', 'customer', 'system'].includes(String(data.sender_type || '').toLowerCase())
    ? String(data.sender_type || '').toLowerCase()
    : 'customer';
  if (String(ticket.status || '').toLowerCase() === 'resolved' && senderType !== 'system' && data.allow_resolved_reply !== true) {
    throw new Error('Tiket sudah selesai. Ubah status tiket ke open/progress sebelum membalas.');
  }
  const message = normalizeText(data.message, 5000);
  const imageUrl = normalizeText(data.image_url, 500);
  const imageOriginalName = normalizeText(data.image_original_name, 260);
  const telegramChatId = normalizeText(data.telegram_chat_id, 80);
  const telegramMessageId = normalizeText(data.telegram_message_id, 80);
  if (!message && !imageUrl) throw new Error('Pesan atau gambar wajib diisi.');

  const tx = db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO ticket_messages
        (ticket_id, sender_type, sender_name, message, image_url, image_original_name, telegram_chat_id, telegram_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ticketId,
      senderType,
      normalizeText(data.sender_name, 160),
      message,
      imageUrl,
      imageOriginalName,
      telegramChatId,
      telegramMessageId
    );

    if (senderType === 'admin') {
      db.prepare(`
        UPDATE tickets
        SET status = CASE WHEN status = 'resolved' THEN status ELSE 'in_progress' END,
            last_message_at = CURRENT_TIMESTAMP,
            last_admin_reply_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(ticketId);
    } else if (senderType === 'customer') {
      db.prepare(`
        UPDATE tickets
        SET status = CASE WHEN status = 'resolved' THEN status ELSE 'open' END,
            last_message_at = CURRENT_TIMESTAMP,
            last_customer_reply_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(ticketId);
    } else {
      db.prepare(`
        UPDATE tickets
        SET last_message_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(ticketId);
    }

    return inserted;
  });

  const result = tx();
  return getTicketMessageById(result.lastInsertRowid);
}

function getTicketMessageById(id) {
  return db.prepare('SELECT * FROM ticket_messages WHERE id = ?').get(id);
}

function setMessageTelegramId(messageId, telegramMessageId, telegramChatId = '') {
  const cleanTelegramId = normalizeText(telegramMessageId, 80);
  const cleanTelegramChatId = normalizeText(telegramChatId, 80);
  if (!messageId || !cleanTelegramId) return null;
  db.prepare('UPDATE ticket_messages SET telegram_message_id = ?, telegram_chat_id = ? WHERE id = ?')
    .run(cleanTelegramId, cleanTelegramChatId, messageId);
  const row = getTicketMessageById(messageId);
  if (row?.ticket_id && cleanTelegramChatId) {
    setTelegramMessageLink(row.ticket_id, cleanTelegramChatId, cleanTelegramId, 'ticket_message');
  }
  return row;
}

function setTelegramMessageLink(ticketId, telegramChatId, telegramMessageId, purpose = 'ticket') {
  const cleanTicketId = Number(ticketId);
  const cleanChatId = normalizeText(telegramChatId, 80);
  const cleanMessageId = normalizeText(telegramMessageId, 80);
  if (!cleanTicketId || !cleanChatId || !cleanMessageId) return null;
  db.prepare(`
    INSERT INTO ticket_telegram_links (ticket_id, telegram_chat_id, telegram_message_id, purpose)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(telegram_chat_id, telegram_message_id)
    DO UPDATE SET ticket_id = excluded.ticket_id, purpose = excluded.purpose
  `).run(cleanTicketId, cleanChatId, cleanMessageId, normalizeText(purpose, 40));
  return { ticket_id: cleanTicketId, telegram_chat_id: cleanChatId, telegram_message_id: cleanMessageId };
}

function getTicketByTelegramMessageId(telegramMessageId, telegramChatId = '') {
  const cleanTelegramId = normalizeText(telegramMessageId, 80);
  const cleanTelegramChatId = normalizeText(telegramChatId, 80);
  if (!cleanTelegramId) return null;
  if (cleanTelegramChatId) {
    const exactRow = db.prepare(`
      SELECT ticket_id
      FROM ticket_messages
      WHERE telegram_message_id = ? AND telegram_chat_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(cleanTelegramId, cleanTelegramChatId);
    if (exactRow) return getTicketById(exactRow.ticket_id);
    const linkRow = db.prepare(`
      SELECT ticket_id
      FROM ticket_telegram_links
      WHERE telegram_message_id = ? AND telegram_chat_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(cleanTelegramId, cleanTelegramChatId);
    if (linkRow) return getTicketById(linkRow.ticket_id);
  }
  const row = db.prepare(`
    SELECT ticket_id
    FROM ticket_messages
    WHERE telegram_message_id = ? AND COALESCE(telegram_chat_id, '') = ''
    ORDER BY id DESC
    LIMIT 1
  `).get(cleanTelegramId);
  return row ? getTicketById(row.ticket_id) : null;
}

function createTicket(customerId, subject, message, options = {}) {
  const cleanSubject = normalizeText(subject, 180);
  const cleanMessage = normalizeText(message, 5000);
  const imageUrl = normalizeText(options.image_url, 500);
  if (!cleanSubject) throw new Error('Judul keluhan wajib diisi.');
  if (!cleanMessage && !imageUrl) throw new Error('Detail keluhan atau gambar wajib diisi.');

  const tx = db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO tickets (customer_id, subject, message, last_message_at, last_customer_reply_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(customerId, cleanSubject, cleanMessage || (imageUrl ? 'Mengirim gambar.' : ''));

    const ticketId = inserted.lastInsertRowid;
    const firstMessage = db.prepare(`
      INSERT INTO ticket_messages
        (ticket_id, sender_type, sender_name, message, image_url, image_original_name)
      VALUES (?, 'customer', ?, ?, ?, ?)
    `).run(
      ticketId,
      normalizeText(options.sender_name, 160),
      cleanMessage,
      imageUrl,
      normalizeText(options.image_original_name, 260)
    );

    return { inserted, ticketId, firstMessageId: firstMessage.lastInsertRowid };
  });

  const result = tx();
  result.inserted.ticketId = result.ticketId;
  result.inserted.firstMessageId = result.firstMessageId;
  return result.inserted;
}

function updateTicketStatus(id, status, technicianId = null) {
  const nextStatus = normalizeTicketStatus(status);
  const closedAtSql = nextStatus === 'resolved' ? 'CURRENT_TIMESTAMP' : 'NULL';
  if (technicianId) {
    return db.prepare(`
      UPDATE tickets
      SET status = ?, technician_id = ?, closed_at = ${closedAtSql}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextStatus, technicianId, id);
  }
  return db.prepare(`
    UPDATE tickets
    SET status = ?, closed_at = ${closedAtSql}, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(nextStatus, id);
}

function deleteTicket(id) {
  return db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
}

function getTicketStats() {
  const open = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='open'").get().c;
  const inProgress = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='in_progress'").get().c;
  const resolved = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='resolved'").get().c;
  return { open, inProgress, resolved, total: open + inProgress + resolved };
}

function serializeMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    sender_type: row.sender_type,
    sender_name: row.sender_name || '',
    message: row.message || '',
    image_url: row.image_url || '',
    image_original_name: row.image_original_name || '',
    created_at: row.created_at
  };
}

module.exports = {
  getAllTickets,
  getTicketsByCustomerId,
  getTicketById,
  getTicketMessages,
  addTicketMessage,
  getTicketMessageById,
  setMessageTelegramId,
  setTelegramMessageLink,
  getTicketByTelegramMessageId,
  createTicket,
  updateTicketStatus,
  deleteTicket,
  getTicketStats,
  serializeMessage
};
