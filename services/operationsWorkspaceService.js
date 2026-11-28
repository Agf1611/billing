'use strict';
const db = require('../config/database');
const accounts = require('./financialAccountService');
const claims = require('./paymentReviewClaimService');
function today() { return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()); }
function snapshot({ admin = false } = {}) {
  const day = today();
  const scalar = (sql,...args) => Number(db.prepare(sql).get(...args)?.n || 0);
  const payments = db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(amount),0) AS amount FROM invoices
    WHERE status='paid' AND date(paid_at,'+7 hours')=?`).get(day);
  const result = {
    day, payments,
    pendingPayments: scalar("SELECT COUNT(*) n FROM customer_payment_verifications WHERE status='pending'"),
    pendingSettlements: scalar("SELECT COUNT(*) n FROM cash_settlement_requests WHERE status='pending'"),
    cash: accounts.getAccountBalances({asOf:day}),
    closings: db.prepare('SELECT id,closing_date,status,snapshot FROM cash_daily_closings ORDER BY closing_date DESC LIMIT 5').all().map(row => {
      let differences = 0; try { differences = JSON.parse(row.snapshot).filter(item => Number(item.difference)!==0).length; } catch (_) { differences = null; }
      return {id:row.id,day:row.closing_date,status:row.status,differences};
    }),
    pendingClosings: scalar("SELECT COUNT(*) n FROM cash_daily_closings WHERE status='pending'"),
    observedAt:new Date().toISOString()
  };
  if (admin) {
    result.exceptions = db.prepare(`SELECT id,title,severity,customer_id,action_url,status FROM operational_exceptions
      WHERE status IN ('open','acknowledged') ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,id DESC LIMIT 8`).all();
    result.exceptionCount = scalar("SELECT COUNT(*) n FROM operational_exceptions WHERE status IN ('open','acknowledged')");
    result.promises = db.prepare(`SELECT id,name,customer_code,isolation_hold_until FROM customers WHERE status='active'
      AND isolation_hold_mode='grace' AND isolation_hold_until IS NOT NULL AND date(isolation_hold_until)<=date(?)
      AND EXISTS(SELECT 1 FROM invoices i WHERE i.customer_id=customers.id AND i.status='unpaid') ORDER BY isolation_hold_until LIMIT 8`).all(day);
  }
  return result;
}
function reviews({ page = 1, query = '' } = {}) {
  claims.getStore();
  const q = String(query).trim().slice(0,80), pattern = '%' + q.replace(/[\\%_]/g,'\\$&') + '%';
  const where = `v.status='pending' AND (?='' OR c.name LIKE ? ESCAPE '\\' OR c.pppoe_username LIKE ? ESCAPE '\\' OR c.customer_code LIKE ? ESCAPE '\\')`;
  const params=[q,pattern,pattern,pattern];
  const count = Number(db.prepare(`SELECT COUNT(*) n FROM customer_payment_verifications v JOIN customers c ON c.id=v.customer_id WHERE ${where}`).get(...params).n);
  const pages=Math.max(1,Math.ceil(count/15)); page=Math.max(1,Math.min(pages,parseInt(page,10)||1));
  const rows=db.prepare(`SELECT v.*,a.amount,a.exact_amount,a.method,a.gateway,a.invoice_ids,a.status AS attempt_status,
    c.name AS customer_name,c.pppoe_username,c.customer_code,c.phone FROM customer_payment_verifications v
    JOIN payment_attempts a ON a.id=v.payment_attempt_id JOIN customers c ON c.id=v.customer_id
    WHERE ${where} ORDER BY v.created_at,v.id LIMIT 15 OFFSET ?`).all(...params,(page-1)*15).map(row=>{
      let invoiceIds=[];try{invoiceIds=JSON.parse(row.invoice_ids).map(Number).filter(Number.isSafeInteger);}catch(_){}
      return {...row,invoiceIds,review:claims.getStore().current(row.id)};
    });
  return {rows,count,page,pages,query:q};
}
function search(query) {
  const q=String(query||'').trim().slice(0,80);
  if(q.length<2) return {customers:[],invoices:[]};
  const pattern='%'+q.replace(/[\\%_]/g,'\\$&')+'%';
  const customers=db.prepare(`SELECT id,name,customer_code,pppoe_username,phone,status FROM customers
    WHERE name LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
      OR customer_code LIKE ? ESCAPE '\\' ORDER BY name LIMIT 12`).all(pattern,pattern,pattern,pattern);
  const invoiceId=q.replace(/^INV[-\s]*/i,'');
  const invoices=db.prepare(`SELECT i.id,i.customer_id,i.amount,i.status,i.period_month,i.period_year,c.name
    FROM invoices i JOIN customers c ON c.id=i.customer_id
    WHERE CAST(i.id AS TEXT)=? OR c.name LIKE ? ESCAPE '\\' OR c.pppoe_username LIKE ? ESCAPE '\\'
    ORDER BY i.id DESC LIMIT 12`).all(invoiceId,pattern,pattern);
  return {customers,invoices};
}
function timeline(customerId,page=1) {
  const customer=db.prepare('SELECT id,name,customer_code,pppoe_username,status FROM customers WHERE id=?').get(Number(customerId));
  if(!customer)return null;
  claims.getStore();
  const union=`SELECT 'invoice:'||i.id AS event_key,i.created_at AS happened_at,'Tagihan dibuat' AS title,
    'INV-'||i.id||' · '||i.period_month||'/'||i.period_year AS message,'Sistem' AS actor FROM invoices i WHERE i.customer_id=@id
    UNION ALL SELECT 'paid:'||i.id,i.paid_at,'Pembayaran diterima','INV-'||i.id||' · Rp '||i.amount,COALESCE(i.paid_by_name,'Admin / sistem') FROM invoices i WHERE i.customer_id=@id AND i.status='paid'
    UNION ALL SELECT 'notice:'||n.id,n.created_at,n.title,n.body,'Sistem' FROM customer_portal_notifications n WHERE n.customer_id=@id AND n.kind IN ('suspension','reactivation','payment')
    UNION ALL SELECT 'audit:'||a.id,a.created_at,
      CASE WHEN a.action='CUSTOMER_OPERATION' AND json_valid(a.details) THEN COALESCE(json_extract(a.details,'$.title'),'Layanan diperbarui') ELSE a.action END,
      CASE WHEN a.action='CUSTOMER_OPERATION' AND json_valid(a.details) THEN COALESCE(json_extract(a.details,'$.summary'),'Perubahan tercatat dalam audit') ELSE 'Perubahan tercatat dalam audit' END,
      COALESCE(a.actor_name,'Sistem') FROM audit_trail a
      WHERE (a.entity_type='customer' AND a.entity_id=CAST(CAST(@id AS INTEGER) AS TEXT)) OR (a.entity_type='invoice' AND a.entity_id IN(SELECT CAST(id AS TEXT) FROM invoices WHERE customer_id=@id))
    UNION ALL SELECT 'review:'||e.id,e.created_at,'Pemeriksaan pembayaran: '||e.action,e.note,e.actor FROM payment_review_events e
      JOIN customer_payment_verifications v ON v.id=e.verification_id WHERE v.customer_id=@id
    UNION ALL SELECT 'workflow:'||w.id,w.updated_at,'Aktivasi layanan: '||w.status,'INV-'||COALESCE(w.invoice_id,'')||' · '||w.current_step,'Sistem' FROM service_workflows w WHERE w.customer_id=@id`;
  const count=db.prepare(`SELECT COUNT(*) n FROM (${union})`).get({id:customer.id}).n;
  const pages=Math.max(1,Math.ceil(count/20));page=Math.max(1,Math.min(pages,parseInt(page,10)||1));
  const events=db.prepare(`SELECT * FROM (${union}) ORDER BY datetime(happened_at) DESC,event_key DESC LIMIT 20 OFFSET @offset`).all({id:customer.id,offset:(page-1)*20});
  const labels={MARK_INVOICE_PAID:'Tagihan dilunaskan',MARK_INVOICE_UNPAID:'Pelunasan dibatalkan',claim:'Pemeriksaan diambil',release:'Pemeriksaan dilepas',processing:'Keputusan diproses',approved:'Pembayaran disetujui',rejected:'Pembayaran ditolak',retry:'Pemeriksaan diulang',pending:'Menunggu',completed:'Selesai',failed:'Perlu tindakan',validate_payment:'Validasi pembayaran',restore_service:'Aktifkan layanan',verify_network:'Verifikasi akses router',queue_network_sync:'Sinkronisasi jaringan',refresh_acs:'Perbarui ACS',project_service_state:'Cocokkan status'};
  for(const event of events){event.title=labels[event.title]||event.title;event.title=event.title.replace(/(Pemeriksaan pembayaran: |Aktivasi layanan: )(\w+)/,(all,prefix,key)=>prefix+(labels[key]||key));if(event.event_key.startsWith('workflow:'))for(const [key,label]of Object.entries(labels))event.message=event.message.replace(key,label);}
  return {customer,events,count,page,pages};
}
function recordCustomerAction(customerId,title,summary,actor){
  require('./auditTrailService').logAuditTrail({action:'CUSTOMER_OPERATION',entity_type:'customer',entity_id:String(customerId),actor_type:actor.role,actor_id:actor.key,actor_name:actor.name,details:{title:String(title).slice(0,120),summary:String(summary).slice(0,500)}});
}
module.exports={snapshot,reviews,search,timeline,today,recordCustomerAction};

