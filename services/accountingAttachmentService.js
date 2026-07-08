const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('../config/database');
const { compressImageToTarget, DEFAULT_MAX_BYTES } = require('./imageUploadService');

const BASE_UPLOAD_DIR = path.join(__dirname, '..', 'database', 'accounting_uploads');
const MAX_ATTACHMENTS_PER_ENTRY = 5;
const MAX_PDF_BYTES = 2 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function normalizeActor(actor = {}) {
  return {
    role: String(actor.role || actor.type || '').trim().toLowerCase() || 'admin',
    name: String(actor.name || '').trim() || 'Admin'
  };
}

function normalizeOriginalName(value = '') {
  return path.basename(String(value || 'bukti').replace(/[\\/:*?"<>|]+/g, '-')).slice(0, 180) || 'bukti';
}

function getMonthFolder(now = new Date()) {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return path.join(year, month);
}

function ensureUploadDir(relativeFolder) {
  const targetDir = path.join(BASE_UPLOAD_DIR, relativeFolder);
  fs.mkdirSync(targetDir, { recursive: true });
  return targetDir;
}

function isPdfUpload(file) {
  const mime = String(file?.mimetype || '').toLowerCase();
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  return mime === 'application/pdf' || ext === '.pdf';
}

function isSvgUpload(file) {
  const mime = String(file?.mimetype || '').toLowerCase();
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  return mime === 'image/svg+xml' || ext === '.svg';
}

function isAllowedImageUpload(file) {
  const mime = String(file?.mimetype || '').toLowerCase();
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  return mime.startsWith('image/') && ALLOWED_IMAGE_EXTS.has(ext);
}

function assertUsableFile(file) {
  if (!file?.buffer || Number(file.size || 0) <= 0) {
    throw new Error('File bukti tidak ditemukan.');
  }
  if (isSvgUpload(file)) {
    throw new Error('SVG tidak diterima untuk bukti transaksi.');
  }
}

async function prepareOneAttachment(file) {
  assertUsableFile(file);
  const originalName = normalizeOriginalName(file.originalname);
  const relativeFolder = getMonthFolder();
  const extRaw = path.extname(originalName).toLowerCase();

  if (isPdfUpload(file)) {
    if (Number(file.size || 0) > MAX_PDF_BYTES) {
      throw new Error('PDF bukti maksimal 2MB.');
    }
    if (file.buffer.slice(0, 4).toString('ascii') !== '%PDF') {
      throw new Error('File PDF tidak valid.');
    }
    const hash = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const storedName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.pdf`;
    return {
      buffer: file.buffer,
      originalName,
      storedName,
      relativePath: path.join(relativeFolder, storedName).replace(/\\/g, '/'),
      mimeType: 'application/pdf',
      sizeBytes: file.buffer.length,
      sha256: hash,
      attachmentType: 'proof'
    };
  }

  if (!isAllowedImageUpload(file)) {
    throw new Error('Bukti harus berupa JPG, PNG, WebP, atau PDF.');
  }

  const optimized = await compressImageToTarget(file, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxDimension: 1600
  });
  const hash = crypto.createHash('sha256').update(optimized.buffer).digest('hex');
  const storedName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.webp`;
  return {
    buffer: optimized.buffer,
    originalName: originalName || `bukti${extRaw || '.jpg'}`,
    storedName,
    relativePath: path.join(relativeFolder, storedName).replace(/\\/g, '/'),
    mimeType: optimized.mimeType,
    sizeBytes: optimized.size,
    sha256: hash,
    attachmentType: 'proof'
  };
}

async function prepareAttachmentFiles(files = []) {
  const list = (Array.isArray(files) ? files : [files]).filter((file) => file && Number(file.size || 0) > 0);
  if (list.length > MAX_ATTACHMENTS_PER_ENTRY) {
    throw new Error(`Maksimal ${MAX_ATTACHMENTS_PER_ENTRY} file bukti per transaksi.`);
  }
  const prepared = [];
  for (const file of list) {
    prepared.push(await prepareOneAttachment(file));
  }
  return prepared;
}

function countActiveBookkeepingAttachments(bookkeepingEntryId) {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM accounting_attachments
    WHERE bookkeeping_entry_id = ?
      AND archived_at IS NULL
  `).get(Number(bookkeepingEntryId || 0));
  return Number(row?.count || 0);
}

function assertBookkeepingAttachmentLimit(bookkeepingEntryId, incomingCount = 0) {
  const entryId = Number(bookkeepingEntryId || 0);
  if (!entryId) throw new Error('Transaksi pembukuan tidak valid.');
  const activeCount = countActiveBookkeepingAttachments(entryId);
  if (activeCount + Number(incomingCount || 0) > MAX_ATTACHMENTS_PER_ENTRY) {
    throw new Error(`Maksimal ${MAX_ATTACHMENTS_PER_ENTRY} file bukti aktif per transaksi.`);
  }
}

function insertPreparedAttachments({ bookkeepingEntryId = null, inventoryStockId = null, prepared = [], actor = {} } = {}) {
  if (!prepared.length) return [];
  const normalizedActor = normalizeActor(actor);
  const entryId = Number(bookkeepingEntryId || 0) || null;
  const stockId = Number(inventoryStockId || 0) || null;
  if (!entryId && !stockId) throw new Error('Lampiran harus terkait pembukuan atau stok.');
  if (entryId) assertBookkeepingAttachmentLimit(entryId, prepared.length);

  const inserted = [];
  const writtenPaths = [];
  const stmt = db.prepare(`
    INSERT INTO accounting_attachments (
      bookkeeping_entry_id, inventory_stock_id, attachment_type,
      original_name, stored_name, relative_path, mime_type, size_bytes, sha256,
      uploaded_by_role, uploaded_by_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const run = db.transaction(() => {
    for (const item of prepared) {
      const targetDir = ensureUploadDir(path.dirname(item.relativePath));
      const absolutePath = path.join(targetDir, item.storedName);
      fs.writeFileSync(absolutePath, item.buffer);
      writtenPaths.push(absolutePath);
      const result = stmt.run(
        entryId,
        stockId,
        item.attachmentType || 'proof',
        item.originalName,
        item.storedName,
        item.relativePath,
        item.mimeType,
        item.sizeBytes,
        item.sha256,
        normalizedActor.role,
        normalizedActor.name
      );
      inserted.push(Number(result.lastInsertRowid || 0));
    }
  });

  try {
    run();
    return inserted;
  } catch (error) {
    for (const writtenPath of writtenPaths) {
      try {
        if (fs.existsSync(writtenPath)) fs.unlinkSync(writtenPath);
      } catch (_cleanupError) {}
    }
    throw error;
  }
}

function listBookkeepingAttachments(bookkeepingEntryId, options = {}) {
  const includeArchived = options.includeArchived === true;
  const whereArchived = includeArchived ? '' : 'AND archived_at IS NULL';
  return db.prepare(`
    SELECT *
    FROM accounting_attachments
    WHERE bookkeeping_entry_id = ?
      ${whereArchived}
    ORDER BY created_at DESC, id DESC
  `).all(Number(bookkeepingEntryId || 0));
}

function getAttachmentById(id) {
  return db.prepare(`
    SELECT *
    FROM accounting_attachments
    WHERE id = ?
  `).get(Number(id || 0));
}

function resolveAttachmentPath(row = {}) {
  const relativePath = String(row.relative_path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const absolutePath = path.resolve(BASE_UPLOAD_DIR, relativePath);
  const base = path.resolve(BASE_UPLOAD_DIR);
  if (!absolutePath.startsWith(`${base}${path.sep}`) && absolutePath !== base) {
    throw new Error('Path bukti tidak valid.');
  }
  return absolutePath;
}

function archiveAttachment(id, actor = {}, reason = '') {
  const row = getAttachmentById(id);
  if (!row) throw new Error('Bukti tidak ditemukan.');
  if (row.archived_at) return { changes: 0, row };
  const normalizedActor = normalizeActor(actor);
  const result = db.prepare(`
    UPDATE accounting_attachments
    SET archived_at = CURRENT_TIMESTAMP,
        archived_by_role = ?,
        archived_by_name = ?,
        archive_reason = ?
    WHERE id = ?
      AND archived_at IS NULL
  `).run(normalizedActor.role, normalizedActor.name, String(reason || '').trim(), Number(id || 0));
  return { changes: Number(result.changes || 0), row };
}

module.exports = {
  BASE_UPLOAD_DIR,
  MAX_ATTACHMENTS_PER_ENTRY,
  MAX_PDF_BYTES,
  prepareAttachmentFiles,
  insertPreparedAttachments,
  assertBookkeepingAttachmentLimit,
  countActiveBookkeepingAttachments,
  listBookkeepingAttachments,
  getAttachmentById,
  resolveAttachmentPath,
  archiveAttachment
};
