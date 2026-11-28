'use strict';
const db = require('../config/database');

function list(technicianId, { status = '', search = '', page = 1 } = {}) {
  status = ['pending', 'approved', 'rejected'].includes(status) ? status : '';
  search = String(search || '').trim().slice(0, 120);
  const where = ['r.technician_id=?'], values = [technicianId];
  if (status) { where.push('r.status=?'); values.push(status); }
  if (search) {
    where.push("(r.customer_name LIKE ? OR r.customer_phone LIKE ? OR r.pppoe_username LIKE ? OR c.customer_code LIKE ? OR c.pppoe_username LIKE ? OR (CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json,'$.customer_code') ELSE '' END) LIKE ?)");
    const term = '%' + search.replace(/[\\%_]/g, '\\$&') + '%';
    // Pending requests keep their reserved ID in the payload, without searching passwords.
    where[where.length - 1] = where.at(-1).replaceAll('LIKE ?', "LIKE ? ESCAPE '\\'");
    values.push(term, term, term, term, term, term);
  }
  const from = 'FROM technician_customer_requests r LEFT JOIN customers c ON c.id=r.approved_customer_id';
  const total = db.prepare(`SELECT COUNT(*) total ${from} WHERE ${where.join(' AND ')}`).get(...values).total;
  const totalPages = Math.max(1, Math.ceil(total / 25));
  page = Math.max(1, Math.min(totalPages, parseInt(page, 10) || 1));
  const rows = db.prepare(`SELECT r.id,r.customer_name,r.customer_phone,r.status,r.created_at,r.reviewed_at,r.review_note,
    r.pppoe_username,c.customer_code,c.pppoe_username current_username,p.name package_name,r.payload_json
    ${from} LEFT JOIN packages p ON p.id=r.package_id WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT 25 OFFSET ?`)
    .all(...values, (page - 1) * 25).map(row => {
      let payload = {}; try { payload = JSON.parse(row.payload_json || '{}'); } catch {}
      const { payload_json, ...safe } = row;
      return { ...safe, customer_code: row.customer_code || payload.customer_code || '' };
    });
  const counts = db.prepare('SELECT status,COUNT(*) total FROM technician_customer_requests WHERE technician_id=? GROUP BY status').all(technicianId);
  return { rows, total, totalPages, page, status, search, counts: Object.fromEntries(counts.map(row => [row.status, row.total])) };
}

function detail(id, technicianId) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return null;
  const request = db.prepare('SELECT * FROM technician_customer_requests WHERE id=? AND technician_id=?').get(Number(id), technicianId);
  if (!request) return null;
  let payload; try { payload = JSON.parse(request.payload_json || '{}'); } catch { return null; }
  const current = request.approved_customer_id ? require('./customerService').getCustomerById(request.approved_customer_id) : null;
  const pkg = db.prepare('SELECT name,price FROM packages WHERE id=?').get(request.package_id || null);
  const customer = current || { ...payload, created_at:request.created_at, package_name:pkg?.name, package_price:pkg?.price };
  if (!customer.installer_name) customer.installer_name = db.prepare('SELECT name FROM technicians WHERE id=?').get(technicianId)?.name || '';
  const newAccount = ['1','true','on'].includes(String(payload.create_pppoe_secret));
  return { request, customer, payload, registrationUsername:String(payload.pppoe_username || ''),
    registrationPassword:newAccount && payload.customer_type !== 'survey' ? String(payload.pppoe_password || '') || null : null };
}
function reusablePhotos(payload) {
  const fs=require('fs'),path=require('path'),root=path.resolve(__dirname,'../public/uploads');
  const photos={};
  for(const kind of ['ktp','house']){
    const url=String(payload?.[kind+'_photo_url']||'');
    if(!/^\/uploads\/[a-z0-9_./-]+$/i.test(url))continue;
    const file=path.resolve(__dirname,'../public',url.slice(1));
    if(file.startsWith(root+path.sep)&&fs.existsSync(file)&&fs.statSync(file).isFile())photos[kind+'_photo_file']=url;
  }
  return photos;
}
function remove(id, technicianId) {
  return db.prepare("DELETE FROM technician_customer_requests WHERE id=? AND technician_id=? AND status='rejected' AND approved_customer_id IS NULL").run(Number(id),technicianId).changes===1;
}
module.exports = { list, detail, reusablePhotos, remove };
