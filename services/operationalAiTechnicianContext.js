const { customerId } = require('./operationalAiContext');
const crypto=require('crypto');
function denied() { throw Object.assign(new Error('Pelanggan bukan pekerjaan aktif Anda atau akses teknisi sudah dicabut.'),{status:403,safeAiError:true}); }
const activeTickets="('open','assigned','en_route','in_progress','waiting_customer')";
const activeTasks="('assigned','en_route','in_progress','waiting_customer')";
function createTechnicianContext({db,techId,network,instance=process.env.BILLING_INSTANCE_ID || global.appSettings?.port || process.env.PORT || 'lokal'}) {
  techId=customerId(techId);
  const allowed=`(EXISTS(SELECT 1 FROM tickets permitted WHERE permitted.customer_id=c.id AND permitted.technician_id=@tech AND permitted.archived_at IS NULL AND permitted.status IN ${activeTickets})
    OR EXISTS(SELECT 1 FROM technician_tasks permitted WHERE permitted.customer_id=c.id AND permitted.technician_id=@tech AND permitted.status IN ${activeTasks}))`;
  function assertActive() {if(!db.prepare('SELECT 1 FROM technicians WHERE id=? AND is_active=1').get(techId))denied();}
  function permissionStamp() {
    assertActive();
    const grants=db.prepare(`SELECT 'ticket:'||id AS grant_id,customer_id,status FROM tickets WHERE technician_id=@tech AND archived_at IS NULL AND status IN ${activeTickets}
      UNION ALL SELECT 'task:'||id AS grant_id,customer_id,status FROM technician_tasks WHERE technician_id=@tech AND status IN ${activeTasks} ORDER BY grant_id`).all({tech:techId});
    return crypto.createHash('sha256').update(JSON.stringify(grants)).digest('hex');
  }
  function assertCustomer(id) {
    assertActive();id=customerId(id);
    if(!db.prepare(`SELECT 1 FROM customers c WHERE c.id=@id AND ${allowed}`).get({id,tech:techId}))denied();
    return id;
  }
  function envelope(source,data) {return {source,checkedAt:new Date().toISOString(),instance:String(instance).slice(0,60),...data};}
  const customer=r=>({id:r.id,name:String(r.name||'').slice(0,100),code:String(r.customer_code||'').slice(0,40),area:String(r.area_name||'').slice(0,100)});
  function search(query) {
    assertActive();
    if(typeof query!=='string'||query.trim().length<2||query.length>100)throw Object.assign(new Error('Ketik nama atau kode pelanggan minimal 2, maksimal 100 karakter.'),{status:400,safeAiError:true});
    const term='%'+query.trim().replace(/[\\%_]/g,'\\$&')+'%';
    const rows=db.prepare(`SELECT c.id,c.name,c.customer_code,a.name AS area_name FROM customers c LEFT JOIN service_areas a ON a.id=c.area_id
      WHERE ${allowed} AND (c.name LIKE @term ESCAPE '\\' OR c.customer_code LIKE @term ESCAPE '\\') ORDER BY c.name,c.id LIMIT 21`).all({tech:techId,term});
    return envelope('Pelanggan dari tiket atau tugas aktif Anda; pilih satu pelanggan',{customers:rows.slice(0,20).map(customer),hasMore:rows.length>20});
  }
  function detail(id) {
    id=assertCustomer(id);
    const row=db.prepare(`SELECT c.id,c.name,c.customer_code,c.status,p.name AS package_name,a.name AS area_name FROM customers c LEFT JOIN packages p ON p.id=c.package_id LEFT JOIN service_areas a ON a.id=c.area_id WHERE c.id=?`).get(id);
    return envelope('Data layanan pelanggan dalam pekerjaan aktif Anda; tanpa data keuangan',{customer:{...customer(row),status:row.status,package:String(row.package_name||'').slice(0,100)},links:[{label:'Buka pelanggan',url:'/tech/customers?search='+encodeURIComponent(row.customer_code||row.name)}]});
  }
  function tickets(id) {
    id=assertCustomer(id);
    const tickets=db.prepare(`SELECT id,status,category,priority,updated_at FROM tickets WHERE customer_id=? AND technician_id=? AND archived_at IS NULL ORDER BY updated_at DESC,id DESC LIMIT 10`).all(id,techId).map(r=>({id:r.id,status:r.status,category:r.category,priority:r.priority,updatedAt:r.updated_at,url:'/tech/tickets/'+r.id}));
    const tasks=db.prepare(`SELECT id,status,task_type,scheduled_start_at,scheduled_end_at,updated_at FROM technician_tasks WHERE customer_id=? AND technician_id=? ORDER BY updated_at DESC,id DESC LIMIT 10`).all(id,techId).map(r=>({id:r.id,status:r.status,type:r.task_type,scheduledStart:r.scheduled_start_at,scheduledEnd:r.scheduled_end_at,updatedAt:r.updated_at}));
    return envelope('Hanya tiket dan tugas milik Anda; masing-masing maksimal 10 terbaru',{customerId:id,tickets,tasks,links:[{label:'Tugas saya',url:'/tech/tasks'}]});
  }
  function overview() {
    assertActive();
    const tickets=db.prepare(`SELECT status,COUNT(*) AS count FROM tickets WHERE technician_id=? AND archived_at IS NULL AND status IN ${activeTickets} GROUP BY status`).all(techId);
    const tasks=db.prepare(`SELECT status,COUNT(*) AS count FROM technician_tasks WHERE technician_id=? AND status IN ${activeTasks} GROUP BY status`).all(techId);
    return envelope('Ringkasan pekerjaan aktif milik Anda, bukan keseluruhan perusahaan',{counts:{tickets:tickets.reduce((s,r)=>s+r.count,0),tasks:tasks.reduce((s,r)=>s+r.count,0),inProgress:[...tickets,...tasks].filter(r=>r.status==='in_progress').reduce((s,r)=>s+r.count,0),waitingCustomer:[...tickets,...tasks].filter(r=>r.status==='waiting_customer').reduce((s,r)=>s+r.count,0)}});
  }
  function issues() {
    assertActive();
    const tickets=db.prepare(`SELECT id,customer_id,status,category,priority FROM tickets WHERE technician_id=? AND archived_at IS NULL AND status IN ${activeTickets} ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,updated_at DESC LIMIT 20`).all(techId).map(r=>({id:r.id,customerId:r.customer_id,status:r.status,category:r.category,priority:r.priority,url:'/tech/tickets/'+r.id}));
    const tasks=db.prepare(`SELECT id,customer_id,status,task_type,scheduled_start_at FROM technician_tasks WHERE technician_id=? AND status IN ${activeTasks} ORDER BY due_date,id LIMIT 20`).all(techId).map(r=>({id:r.id,customerId:r.customer_id,status:r.status,type:r.task_type,scheduledStart:r.scheduled_start_at}));
    return envelope('Pekerjaan aktif Anda; maksimal 20 tiket dan 20 tugas',{tickets,tasks,links:[{label:'Tugas saya',url:'/tech/tasks'}]});
  }
  async function diagnostics(id) {
    id=assertCustomer(id);const result=await network.diagnostics(id);assertCustomer(id);return result;
  }
  return {role:'technician',assertActive,assertCustomer,permissionStamp,search,detail,tickets,overview,issues,diagnostics};
}
module.exports={createTechnicianContext};
