/**
 * Service: Manajemen Inventaris / Gudang (Warehouse)
 */
const db = require('../config/database');
const { logger } = require('../config/logger');

function normalizePositiveInteger(value, fallback = 0) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, parsed);
}

function normalizeDateInput(dateInput) {
  const raw = String(dateInput || '').trim();
  if (!raw) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

function resolveBookkeepingEntryId(value) {
  const id = normalizePositiveInteger(value, 0);
  if (!id) return null;
  const row = db.prepare(`
    SELECT id
    FROM bookkeeping_entries
    WHERE id = ?
      AND type = 'expense'
      AND COALESCE(status, 'posted') = 'posted'
    LIMIT 1
  `).get(id);
  if (!row) throw new Error('Transaksi pembelian terkait tidak ditemukan atau sudah batal.');
  return Number(row.id || 0);
}

// ─── CATEGORIES ───────────────────────────────────────────────────────────
function getAllCategories() {
  return db.prepare('SELECT * FROM inventory_categories ORDER BY name ASC').all();
}

function createCategory(data) {
  const { name, description } = data;
  return db.prepare('INSERT INTO inventory_categories (name, description) VALUES (?, ?)').run(name, description);
}

function updateCategory(id, data) {
  const { name, description } = data;
  return db.prepare('UPDATE inventory_categories SET name = ?, description = ? WHERE id = ?').run(name, description, id);
}

function deleteCategory(id) {
  return db.prepare('DELETE FROM inventory_categories WHERE id = ?').run(id);
}

// ─── ITEMS ───────────────────────────────────────────────────────────────
function getAllItems(search = '') {
  let query = `
    SELECT i.*, c.name as category_name, 
           (SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'available') as stock_available,
           (SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'assigned') as stock_assigned
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
  `;
  const params = [];
  if (search) {
    query += ' WHERE i.name LIKE ? OR i.brand LIKE ? OR i.model LIKE ?';
    const s = `%${search}%`;
    params.push(s, s, s);
  }
  query += ' ORDER BY i.name ASC';
  return db.prepare(query).all(...params);
}

function getItemById(id) {
  return db.prepare(`
    SELECT i.*, c.name as category_name
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    WHERE i.id = ?
  `).get(id);
}

function createItem(data) {
  const { category_id, name, brand, model, unit, min_stock, description } = data;
  return db.prepare(`
    INSERT INTO inventory_items (category_id, name, brand, model, unit, min_stock, description)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(category_id, name, brand, model, unit, min_stock, description);
}

function updateItem(id, data) {
  const { category_id, name, brand, model, unit, min_stock, description } = data;
  return db.prepare(`
    UPDATE inventory_items 
    SET category_id = ?, name = ?, brand = ?, model = ?, unit = ?, min_stock = ?, description = ?
    WHERE id = ?
  `).run(category_id, name, brand, model, unit, min_stock, description, id);
}

function deleteItem(id) {
  return db.prepare('DELETE FROM inventory_items WHERE id = ?').run(id);
}

// ─── STOCK ───────────────────────────────────────────────────────────────
function getStockByItem(itemId) {
  return db.prepare(`
    SELECT s.*, cust.name as customer_name, b.entry_date AS bookkeeping_entry_date,
           b.category AS bookkeeping_category, b.description AS bookkeeping_description,
           b.amount AS bookkeeping_amount
    FROM inventory_stock s
    LEFT JOIN customers cust ON s.assigned_to_customer_id = cust.id
    LEFT JOIN bookkeeping_entries b ON b.id = s.bookkeeping_entry_id
    WHERE s.item_id = ?
    ORDER BY s.created_at DESC
  `).all(itemId);
}

function addStock(data, actor = 'Admin') {
  const itemId = normalizePositiveInteger(data.item_id, 0);
  const quantity = normalizePositiveInteger(data.quantity, 0);
  const unitCost = normalizePositiveInteger(data.unit_cost, 0);
  const bookkeepingEntryId = resolveBookkeepingEntryId(data.bookkeeping_entry_id);
  const serialNumber = String(data.serial_number || '').trim() || null;
  const condition = String(data.condition || 'new').trim() || 'new';
  const location = String(data.location || 'Gudang Utama').trim() || 'Gudang Utama';
  const supplierName = String(data.supplier_name || '').trim();
  const purchaseDate = normalizeDateInput(data.purchase_date);
  const note = String(data.note || '').trim();
  if (!itemId) throw new Error('Barang wajib dipilih.');
  if (!quantity) throw new Error('Jumlah stok wajib lebih dari 0.');
  
  const run = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO inventory_stock (
        item_id, bookkeeping_entry_id, serial_number, quantity, condition,
        location, supplier_name, purchase_date, unit_cost, note
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      itemId,
      bookkeepingEntryId,
      serialNumber,
      quantity,
      condition,
      location,
      supplierName,
      purchaseDate,
      unitCost,
      note
    );

    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, bookkeeping_entry_id, type, quantity, actor, note)
      VALUES (?, ?, ?, 'in', ?, ?, ?)
    `).run(itemId, result.lastInsertRowid, bookkeepingEntryId, quantity, actor, note || 'Stock Masuk');

    return result;
  });

  return run();
}

function assignStockToCustomer(stockId, customerId, actor = 'Admin', note = '') {
  const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockId);
  if (!stock) throw new Error('Stock tidak ditemukan');
  if (stock.status === 'assigned') throw new Error('Stock sudah terpasang di pelanggan lain');

  const run = db.transaction(() => {
    db.prepare(`
      UPDATE inventory_stock 
      SET status = 'assigned', assigned_to_customer_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(customerId, stockId);

    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, actor, note)
      VALUES (?, ?, 'out', ?, ?, ?)
    `).run(stock.item_id, stockId, stock.quantity, actor, note || `Terpasang ke pelanggan ID: ${customerId}`);
  });

  return run();
}

function adjustStock(stockId, newQuantity, note, actor = 'Admin') {
  const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockId);
  if (!stock) throw new Error('Stock tidak ditemukan');

  const run = db.transaction(() => {
    const diff = newQuantity - stock.quantity;
    db.prepare('UPDATE inventory_stock SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(newQuantity, stockId);

    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, actor, note)
      VALUES (?, ?, 'adjust', ?, ?, ?)
    `).run(stock.item_id, stockId, diff, actor, note || 'Penyesuaian Stock');
  });

  return run();
}

function getInventoryLogs(limit = 100) {
  return db.prepare(`
    SELECT l.*, i.name as item_name, s.serial_number,
           b.entry_date AS bookkeeping_entry_date,
           b.category AS bookkeeping_category,
           b.description AS bookkeeping_description,
           b.amount AS bookkeeping_amount
    FROM inventory_logs l
    LEFT JOIN inventory_items i ON l.item_id = i.id
    LEFT JOIN inventory_stock s ON l.stock_id = s.id
    LEFT JOIN bookkeeping_entries b ON b.id = l.bookkeeping_entry_id
    ORDER BY l.created_at DESC
    LIMIT ?
  `).all(limit);
}

function listPurchaseBookkeepingOptions(limit = 120) {
  const maxLimit = Math.max(1, Math.min(parseInt(limit, 10) || 120, 300));
  return db.prepare(`
    SELECT
      b.id,
      b.entry_date,
      b.category,
      b.description,
      b.amount,
      b.created_by_name,
      (
        SELECT COUNT(1)
        FROM inventory_stock s
        WHERE s.bookkeeping_entry_id = b.id
      ) AS linked_stock_count
    FROM bookkeeping_entries b
    WHERE b.type = 'expense'
      AND COALESCE(b.status, 'posted') = 'posted'
    ORDER BY date(b.entry_date) DESC, b.id DESC
    LIMIT ${maxLimit}
  `).all().map((row) => ({
    id: Number(row.id || 0),
    entryDate: row.entry_date || '',
    category: row.category || '',
    description: row.description || '',
    amount: Number(row.amount || 0),
    createdByName: row.created_by_name || '',
    linkedStockCount: Number(row.linked_stock_count || 0)
  }));
}

function getLowStockItems() {
  return db.prepare(`
    SELECT i.*, c.name as category_name, SUM(s.quantity) as current_stock
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    LEFT JOIN inventory_stock s ON s.item_id = i.id AND s.status = 'available'
    GROUP BY i.id
    HAVING current_stock <= i.min_stock OR current_stock IS NULL
  `).all();
}

module.exports = {
  getAllCategories, createCategory, updateCategory, deleteCategory,
  getAllItems, getItemById, createItem, updateItem, deleteItem,
  getStockByItem, addStock, assignStockToCustomer, adjustStock,
  getInventoryLogs, getLowStockItems, listPurchaseBookkeepingOptions
};
