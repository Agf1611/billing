/**
 * Service: Manajemen Inventaris / Gudang (Warehouse)
 */
const db = require('../config/database');
const { logger } = require('../config/logger');
const bookkeepingSvc = require('./bookkeepingService');
const financialAccountSvc = require('./financialAccountService');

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
           COALESCE(SUM(CASE WHEN s.status = 'available' AND COALESCE(s.condition, 'new') != 'broken' THEN s.quantity ELSE 0 END), 0) AS stock_available,
           COALESCE(SUM(CASE WHEN s.status = 'assigned' AND COALESCE(s.condition, 'new') != 'broken' THEN s.quantity ELSE 0 END), 0) AS stock_assigned,
           COALESCE(SUM(CASE WHEN s.status != 'lost' AND (s.status = 'broken' OR s.condition = 'broken') THEN s.quantity ELSE 0 END), 0) AS stock_broken,
           COALESCE(SUM(CASE WHEN s.status = 'lost' THEN s.quantity ELSE 0 END), 0) AS stock_lost,
           COALESCE(SUM(CASE WHEN s.status != 'lost' THEN s.quantity ELSE 0 END), 0) AS stock_total
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    LEFT JOIN inventory_stock s ON s.item_id = i.id
  `;
  const params = [];
  if (search) {
    query += ' WHERE i.name LIKE ? OR i.brand LIKE ? OR i.model LIKE ?';
    const s = `%${search}%`;
    params.push(s, s, s);
  }
  query += ' GROUP BY i.id ORDER BY i.name ASC';
  return db.prepare(query).all(...params);
}

function getInventorySummary(items = getAllItems()) {
  const summary = { itemTypes: items.length, low: 0, out: 0, brokenTypes: 0, available: 0, assigned: 0, broken: 0, total: 0, units: {} };
  for (const item of items) {
    const available = Number(item.stock_available || 0);
    const assigned = Number(item.stock_assigned || 0);
    const broken = Number(item.stock_broken || 0);
    if (available === 0) summary.out++;
    else if (available <= Number(item.min_stock || 0)) summary.low++;
    if (broken) summary.brokenTypes++;
    summary.available += available;
    summary.assigned += assigned;
    summary.broken += broken;
    summary.total += Number(item.stock_total || 0);
    const unit = String(item.unit || 'pcs').trim() || 'pcs';
    summary.units[unit] ||= { available: 0, assigned: 0, broken: 0, total: 0 };
    summary.units[unit].available += available;
    summary.units[unit].assigned += assigned;
    summary.units[unit].broken += broken;
    summary.units[unit].total += Number(item.stock_total || 0);
  }
  return summary;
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
  const { category_id, name, brand, model, unit, min_stock, description } = normalizeItemInput(data);
  return db.prepare(`
    INSERT INTO inventory_items (category_id, name, brand, model, unit, min_stock, description)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(category_id, name, brand, model, unit, min_stock, description);
}

function updateItem(id, data) {
  const { category_id, name, brand, model, unit, min_stock, description } = normalizeItemInput(data);
  return db.prepare(`
    UPDATE inventory_items 
    SET category_id = ?, name = ?, brand = ?, model = ?, unit = ?, min_stock = ?, description = ?
    WHERE id = ?
  `).run(category_id, name, brand, model, unit, min_stock, description, id);
}

function normalizeItemInput(data) {
  const name = String(data.name || '').trim();
  const unit = String(data.unit || 'pcs').trim();
  const minStock = Number(data.min_stock);
  const categoryId = data.category_id ? Number(data.category_id) : null;
  if (!name || name.length > 160) throw new Error('Nama barang wajib diisi (maksimal 160 karakter).');
  if (!unit || unit.length > 20) throw new Error('Satuan barang tidak valid.');
  if (!Number.isSafeInteger(minStock) || minStock < 0) throw new Error('Stok minimum harus angka bulat nol atau lebih.');
  if (categoryId && !db.prepare('SELECT 1 FROM inventory_categories WHERE id = ?').get(categoryId)) throw new Error('Kategori tidak ditemukan.');
  return { category_id:categoryId, name, brand:String(data.brand || '').trim(), model:String(data.model || '').trim(), unit, min_stock:minStock, description:String(data.description || '').trim() };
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
  if (!getItemById(itemId)) throw new Error('Barang tidak ditemukan.');
  if (!['new', 'used', 'broken'].includes(condition)) throw new Error('Kondisi barang tidak valid.');
  if (serialNumber && quantity !== 1) throw new Error('Barang dengan nomor seri harus dicatat satu per satu.');
  
  const run = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO inventory_stock (
        item_id, bookkeeping_entry_id, serial_number, quantity, condition,
        location, supplier_name, purchase_date, unit_cost, status, note
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      condition === 'broken' ? 'broken' : 'available',
      note
    );

    db.prepare(`
      INSERT INTO inventory_logs (
        item_id, stock_id, bookkeeping_entry_id, type, quantity, actor, note,
        destination_type, destination_label, unit_cost, amount
      ) VALUES (?, ?, ?, 'in', ?, ?, ?, 'office', ?, ?, ?)
    `).run(
      itemId, result.lastInsertRowid, bookkeepingEntryId, quantity, actor,
      note || (condition === 'broken' ? 'Barang rusak diterima' : 'Stok masuk'),
      location, unitCost, quantity * unitCost
    );

    return result;
  });

  return run();
}

function receiveStock(data, actor = {}) {
  const mode = String(data.purchase_record_mode || (data.bookkeeping_entry_id ? 'existing' : 'none')).trim().toLowerCase();
  const actorName = String(actor.name || actor || 'Admin').trim() || 'Admin';
  if (mode !== 'auto') return addStock(data, actorName);

  const item = getItemById(normalizePositiveInteger(data.item_id, 0));
  const quantity = normalizePositiveInteger(data.quantity, 0);
  const unitCost = normalizePositiveInteger(data.unit_cost, 0);
  if (!item) throw new Error('Barang tidak ditemukan.');
  if (!quantity) throw new Error('Jumlah stok wajib lebih dari 0.');
  if (!unitCost) throw new Error('Harga satuan wajib diisi untuk pembelian barang.');
  const accountId = financialAccountSvc.resolveAccountId(data.financial_account_id, { required: true });
  const account = financialAccountSvc.getAccountById(accountId, { activeOnly: true });
  const total = quantity * unitCost;

  return db.transaction(() => {
    const expense = bookkeepingSvc.createEntry({
      type: 'expense',
      amount: total,
      entry_date: normalizeDateInput(data.purchase_date) || new Date().toISOString().slice(0, 10),
      category: 'Peralatan',
      description: String(data.note || '').trim() || `Pembelian ${item.name} x ${quantity} ${item.unit || 'pcs'}`,
      source_type: 'manual',
      created_by_role: String(actor.role || actor.type || 'admin').trim(),
      created_by_name: actorName,
      payment_method: account.account_type === 'cash' ? 'cash' : 'bank',
      payment_channel: account.account_type === 'cash' ? 'cash' : 'bank_transfer',
      financial_account_id: account.id
    });
    return addStock({ ...data, bookkeeping_entry_id: expense.lastInsertRowid }, actorName);
  })();
}

function moveStock(stockId, data, actor = 'Admin') {
  const action = String(data.action || '').trim();
  const quantity = Number(data.quantity);
  const allowed = {
    available: { assign: ['assigned', 'out'], broken: ['broken', 'broken'], lost: ['lost', 'out'] },
    assigned: { return: ['available', 'return'], broken: ['broken', 'broken'] },
    broken: { repair: ['available', 'return'] }
  };
  const note = String(data.note || '').trim();
  const location = String(data.location || '').trim();
  const customerId = data.customer_id ? Number(data.customer_id) : null;
  const destinationType = String(data.destination_type || (customerId ? 'customer' : action === 'broken' ? 'damaged' : action === 'lost' ? 'lost' : '')).trim().toLowerCase();
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error('Jumlah harus berupa angka bulat lebih dari 0.');
  if (note.length > 500) throw new Error('Catatan terlalu panjang.');
  return db.transaction(() => {
    const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockId);
    if (!stock) throw new Error('Stok tidak ditemukan.');
    const current = stock.condition === 'broken' && stock.status !== 'lost' ? 'broken' : stock.status;
    const transition = allowed[current]?.[action];
    if (!transition) throw new Error('Perubahan status stok tidak diizinkan.');
    if (quantity > stock.quantity) throw new Error('Jumlah melebihi stok pada batch ini.');
    if (stock.serial_number && quantity !== 1) throw new Error('Nomor seri hanya dapat dipindahkan satu unit.');
    if (action === 'assign' && !note && !customerId && (!location || location === stock.location)) throw new Error('Isi lokasi tujuan, ID pelanggan, atau catatan pemakaian.');
    if (customerId && !db.prepare('SELECT 1 FROM customers WHERE id = ?').get(customerId)) throw new Error('Pelanggan tidak ditemukan.');
    const [status, logType] = transition;
    const nextCondition = action === 'broken' ? 'broken' : action === 'repair' ? 'used' : stock.condition;
    const nextLocation = location || stock.location;
    let movedId = stock.id;
    if (quantity === stock.quantity) {
      db.prepare(`UPDATE inventory_stock SET status = ?, condition = ?, location = ?, assigned_to_customer_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(status, nextCondition, nextLocation, status === 'assigned' ? customerId : null, stock.id);
    } else {
      db.prepare('UPDATE inventory_stock SET quantity = quantity - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(quantity, stock.id);
      const result = db.prepare(`INSERT INTO inventory_stock
        (item_id, bookkeeping_entry_id, serial_number, quantity, condition, location, supplier_name, purchase_date, unit_cost, status, assigned_to_customer_id, note)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(stock.item_id, stock.bookkeeping_entry_id, quantity, nextCondition, nextLocation, stock.supplier_name, stock.purchase_date, stock.unit_cost, status, status === 'assigned' ? customerId : null, stock.note);
      movedId = result.lastInsertRowid;
    }
    const customer = customerId ? db.prepare('SELECT name FROM customers WHERE id=?').get(customerId) : null;
    const destinationLabel = String(data.destination_label || customer?.name || nextLocation || note || '').trim();
    db.prepare(`
      INSERT INTO inventory_logs (
        item_id, stock_id, bookkeeping_entry_id, type, quantity, actor, note,
        destination_type, destination_label, unit_cost, amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      stock.item_id, movedId, stock.bookkeeping_entry_id, logType, quantity, actor,
      note || `${action}: ${stock.location || '-'} → ${nextLocation || '-'}`,
      destinationType, destinationLabel, Number(stock.unit_cost || 0), quantity * Number(stock.unit_cost || 0)
    );
    return { stockId: movedId, itemId: stock.item_id, status, quantity };
  })();
}

function assignStockToCustomer(stockId, customerId, actor = 'Admin', note = '') {
  const stock = db.prepare('SELECT quantity FROM inventory_stock WHERE id = ?').get(stockId);
  if (!stock) throw new Error('Stok tidak ditemukan.');
  return moveStock(stockId, { action: 'assign', quantity: stock.quantity, customer_id: customerId, note }, actor);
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

function getInventoryLogs(limit = 100, period = {}) {
  const ym = /^20\d{2}$/.test(String(period.year)) && Number(period.month) >= 1 && Number(period.month) <= 12
    ? `${period.year}-${String(period.month).padStart(2, '0')}` : '';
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
    WHERE (?='' OR strftime('%Y-%m', l.created_at, '+7 hours')=?)
    ORDER BY l.created_at DESC
    LIMIT ?
  `).all(ym, ym, limit);
}

function listInventoryJournal({ month = '', year = '', limit = 1000 } = {}) {
  const params = [];
  let where = 'WHERE 1=1';
  const yearNum = parseInt(year, 10);
  const monthNum = parseInt(month, 10);
  if (Number.isFinite(yearNum) && yearNum > 2000) {
    where += " AND CAST(strftime('%Y', l.created_at, '+7 hours') AS INTEGER)=?";
    params.push(yearNum);
  }
  if (Number.isFinite(monthNum) && monthNum >= 1 && monthNum <= 12) {
    where += " AND CAST(strftime('%m', l.created_at, '+7 hours') AS INTEGER)=?";
    params.push(monthNum);
  }
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 1000, 5000));
  return db.prepare(`
    SELECT l.*, i.name AS item_name, i.unit, s.serial_number, s.location,
           b.entry_date AS bookkeeping_entry_date, b.amount AS bookkeeping_amount,
           fa.name AS financial_account_name
    FROM inventory_logs l
    LEFT JOIN inventory_items i ON i.id=l.item_id
    LEFT JOIN inventory_stock s ON s.id=l.stock_id
    LEFT JOIN bookkeeping_entries b ON b.id=l.bookkeeping_entry_id
    LEFT JOIN financial_accounts fa ON fa.id=b.financial_account_id
    ${where}
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${safeLimit}
  `).all(...params);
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
  return getAllItems().filter((item) => Number(item.stock_available || 0) <= Number(item.min_stock || 0));
}

// Bounded read projection for operational summaries; no serials, customer names or notes.
function getStockLocationSummary() {
  const rows = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(s.location), ''), 'Belum dicatat') AS location,
      COALESCE(NULLIF(TRIM(i.unit), ''), 'pcs') AS unit,
      COALESCE(SUM(CASE WHEN s.status='available' AND COALESCE(s.condition,'new')!='broken' THEN s.quantity ELSE 0 END),0) AS available,
      COALESCE(SUM(CASE WHEN s.status='assigned' AND COALESCE(s.condition,'new')!='broken' THEN s.quantity ELSE 0 END),0) AS assigned,
      COALESCE(SUM(CASE WHEN s.status!='lost' AND (s.status='broken' OR s.condition='broken') THEN s.quantity ELSE 0 END),0) AS broken,
      COALESCE(SUM(CASE WHEN s.status='lost' THEN s.quantity ELSE 0 END),0) AS lost
    FROM inventory_stock s JOIN inventory_items i ON i.id=s.item_id
    GROUP BY COALESCE(NULLIF(TRIM(s.location), ''), 'Belum dicatat'), COALESCE(NULLIF(TRIM(i.unit), ''), 'pcs')
    ORDER BY location,unit LIMIT 21
  `).all();
  return {rows:rows.slice(0,20).map(r=>({...r,location:String(r.location).slice(0,100),unit:String(r.unit).slice(0,100)})),hasMore:rows.length>20};
}

module.exports = {
  getAllCategories, createCategory, updateCategory, deleteCategory,
  getAllItems, getInventorySummary, getStockLocationSummary, getItemById, createItem, updateItem, deleteItem,
  getStockByItem, addStock, receiveStock, moveStock, assignStockToCustomer, adjustStock,
  getInventoryLogs, listInventoryJournal, getLowStockItems, listPurchaseBookkeepingOptions
};
