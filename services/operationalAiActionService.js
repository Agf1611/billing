const crypto=require('crypto');
const {customerId}=require('./operationalAiContext');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status,safeAiError:true});};
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active="('assigned','en_route','in_progress','waiting_customer')";
function createActionService({db,tickets,tasks,now=()=>Date.now(),rebootAdapter}) {
  function identity(actor){
    if(!actor || !['admin','technician'].includes(actor.type)||!actor.id||!actor.sessionId)fail('Sesi berakhir. Silakan login ulang.',401);
    return digest([actor.type,String(actor.id),actor.sessionId]);
  }
  function authorize(actor,id,taskId,kind,technicianId){
    identity(actor);id=customerId(id);
    const customer=db.prepare('SELECT id,name,customer_code,status,package_id,router_id,genieacs_tag,pppoe_username,device_serial_number FROM customers WHERE id=?').get(id);
    if(!customer)fail('Pelanggan tidak ditemukan.',404);
    if(actor.type==='technician')actor.context.assertCustomer(id);
    if(['create_ticket','create_task'].includes(kind)&&actor.type!=='admin')fail('Pembuatan pekerjaan dari Asisten hanya untuk admin.',403);
    let technician=null,openTasks=[];
    if(kind==='create_task'){
      technician=db.prepare('SELECT id,name FROM technicians WHERE id=? AND is_active=1').get(customerId(technicianId));
      if(!technician)fail('Pilih teknisi yang masih aktif.',403);
      openTasks=db.prepare(`SELECT id,technician_id,status FROM technician_tasks WHERE customer_id=? AND status IN ${active} ORDER BY id`).all(id);
    }
    let task=null;
    if(kind==='task_note'){
      task=db.prepare(`SELECT id,customer_id,technician_id,status,updated_at FROM technician_tasks WHERE id=? AND status IN ${active}`).get(customerId(taskId));
      if(!task||task.customer_id!==id||(actor.type==='technician'&&Number(task.technician_id)!==Number(actor.id)))fail('Tugas tidak aktif atau bukan pekerjaan Anda.',403);
    }
    const openTickets=db.prepare("SELECT id,status,technician_id FROM tickets WHERE customer_id=? AND archived_at IS NULL AND status IN ('open','assigned','en_route','in_progress','waiting_customer') ORDER BY id").all(id);
    return {customer,task,technician,openTasks,openTickets,fingerprint:digest({customer,task,openTickets,...(kind==='create_task'?{technician,openTasks}:{})})};
  }
  function event(row,actor,event){db.prepare('INSERT INTO operational_ai_action_events(action_id,event,actor_type,actor_id) VALUES(?,?,?,?)').run(row.id,event,actor.type,String(actor.id));}
  function view(row,scope){return {id:row.id,kind:row.kind,status:row.status,customer:{id:scope.customer.id,name:scope.customer.name,code:scope.customer.customer_code},taskId:row.task_id,payload:JSON.parse(row.payload_json),expiresAt:new Date(row.expires_at).toISOString(),existingTickets:row.actor_type==='admin'?scope.openTickets.map(t=>t.id):[],result:row.result_json?JSON.parse(row.result_json):null};}
  function draft(actor,input){if(input?.kind==='reboot')return reboot.draft(actor,input);return db.transaction(()=>{
    const owner=identity(actor);
    if(!input||!['create_ticket','create_task','task_note'].includes(input.kind))fail('Jenis tindak lanjut tidak tersedia.');
    if(typeof input.clientKey!=='string'||! /^[a-zA-Z0-9-]{16,80}$/.test(input.clientKey))fail('ID permintaan tidak valid.');
    const message=typeof input.message==='string'?input.message.trim():'';
    const subject=typeof input.subject==='string'?input.subject.trim():'';
    if(!message||message.length>2000)fail('Detail wajib diisi, maksimal 2000 karakter.');
    if(['create_ticket','create_task'].includes(input.kind)&&(!subject||subject.length>180))fail('Judul wajib diisi, maksimal 180 karakter.');
    if(/(?:AIza[\w-]{25,}|AQ\.[\w.-]{20,}|os_v2_app_[\w-]{20,}|(?:password|api[_ -]?key|token)\s*[:=]\s*\S{6,})/i.test(message+' '+subject))fail('Hapus password atau API key dari draf.');
    const scope=authorize(actor,input.customerId,input.taskId,input.kind,input.technicianId);
    const payload={message,...(input.kind==='create_ticket'?{subject,category:'other'}:input.kind==='create_task'?{subject,technicianId:scope.technician.id,technicianName:scope.technician.name,existingTasks:scope.openTasks.map(t=>t.id)}:{})};
    const previous=db.prepare('SELECT * FROM operational_ai_actions WHERE owner=? AND client_key=?').get(owner,input.clientKey);
    if(previous){if(previous.customer_id!==scope.customer.id||previous.kind!==input.kind||previous.task_id!==(scope.task?.id||null)||previous.payload_json!==JSON.stringify(payload))fail('ID permintaan sudah digunakan untuk draf berbeda.',409);return view(previous,scope);}
    if(db.prepare("SELECT COUNT(*) n FROM operational_ai_actions WHERE owner=? AND created_at>=datetime('now','-1 minute')").get(owner).n>=10)fail('Terlalu banyak draf. Tunggu sebentar.',429);
    const id=crypto.randomUUID();
    db.prepare('INSERT INTO operational_ai_actions(id,owner,client_key,actor_type,customer_id,kind,task_id,payload_json,fingerprint,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,owner,input.clientKey,actor.type,scope.customer.id,input.kind,scope.task?.id||null,JSON.stringify(payload),scope.fingerprint,now()+300000);
    const row=db.prepare('SELECT * FROM operational_ai_actions WHERE id=?').get(id);event(row,actor,'drafted');return view(row,scope);
  })();}
  function owned(actor,id){const row=db.prepare('SELECT * FROM operational_ai_actions WHERE id=? AND owner=?').get(String(id),identity(actor));if(!row)fail('Draf tidak ditemukan untuk sesi Anda.',404);return row;}
  const rowScope=(actor,row)=>authorize(actor,row.customer_id,row.task_id,row.kind,JSON.parse(row.payload_json).technicianId);
  function read(actor,id){identity(actor);const recovery=actor.type==='admin'&&db.prepare("SELECT a.id FROM operational_ai_actions a JOIN operational_ai_reboot_jobs j ON j.action_id=a.id WHERE a.id=? AND a.kind='reboot'").get(String(id));if(recovery)return reboot.read(actor,id,{adminRecovery:true});const row=owned(actor,id);if(row.kind==='reboot')return reboot.read(actor,id);return view(row,rowScope(actor,row));}
  function verify(row,result){
    const payload=JSON.parse(row.payload_json);
    if(row.kind==='create_ticket'){
      const t=db.prepare('SELECT customer_id,subject,message FROM tickets WHERE id=?').get(result.ticketId);
      if(!t||t.customer_id!==row.customer_id||t.subject!==payload.subject||t.message!==payload.message)fail('Hasil tiket belum dapat diverifikasi.',409);
    }else if(row.kind==='create_task'){
      const t=db.prepare('SELECT customer_id,technician_id,title,description FROM technician_tasks WHERE id=?').get(result.taskId);
      if(!t||t.customer_id!==row.customer_id||t.technician_id!==payload.technicianId||t.title!==payload.subject||t.description!==payload.message)fail('Hasil tugas belum dapat diverifikasi.',409);
    }else{
      const e=db.prepare('SELECT task_id,message,event_type FROM technician_task_events WHERE id=?').get(result.eventId);
      if(!e||e.task_id!==row.task_id||e.event_type!=='note_added'||e.message!==payload.message)fail('Hasil catatan belum dapat diverifikasi.',409);
    }
  }
  function confirm(actor,id){const kind=owned(actor,id).kind;if(kind==='reboot')return reboot.confirm(actor,id);if(kind==='close_reboot')return reboot.confirmClosure(actor,id);return db.transaction(()=>{
    const row=owned(actor,id),scope=rowScope(actor,row);
    if(row.status==='verified'){const result=JSON.parse(row.result_json);verify(row,result);return view(row,scope);}
    if(row.status!=='draft')fail('Draf sudah dibatalkan.',409);
    if(row.expires_at<=now())fail('Konfirmasi kedaluwarsa. Buat pratinjau baru.',410);
    if(row.fingerprint!==scope.fingerprint)fail('Data pekerjaan berubah. Buat pratinjau baru.',409);
    const payload=JSON.parse(row.payload_json);let result;
    if(row.kind==='create_ticket'){
      const created=tickets.createTicket(row.customer_id,payload.subject,payload.message,{category:payload.category,actor_type:'admin',actor_id:actor.id,sender_name:actor.name||'Admin'});
      result={ticketId:Number(created.ticketId),url:'/admin/tickets/'+Number(created.ticketId),message:'Tiket dibuat dan tersimpan.'};
    }else if(row.kind==='create_task'){
      const created=tasks.createTechnicianTask({title:payload.subject,description:payload.message,customer_id:row.customer_id,technician_id:payload.technicianId,task_type:'repair',priority:'medium',status:'assigned',created_by_name:actor.name||'Admin'});
      result={taskId:Number(created.lastInsertRowid),url:'/admin/technician-tasks',message:'Tugas dibuat dan ditugaskan. Tidak mengubah koneksi, stok, atau pembayaran.'};
    }else{
      const created=tasks.addTechnicianTaskNote(row.task_id,payload.message,actor);
      result={eventId:created.eventId,taskId:row.task_id,url:actor.type==='admin'?'/admin/technician-tasks':'/tech/tasks',message:'Catatan tersimpan pada riwayat tugas. Status tugas tetap.'};
    }
    verify(row,result);
    db.prepare("UPDATE operational_ai_actions SET status='verified',result_json=?,completed_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'").run(JSON.stringify(result),row.id);
    event(row,actor,'verified');return view(db.prepare('SELECT * FROM operational_ai_actions WHERE id=?').get(row.id),scope);
  }).immediate();}
  function cancel(actor,id){return db.transaction(()=>{const row=owned(actor,id);const scope=rowScope(actor,row);if(row.status==='draft'){db.prepare("UPDATE operational_ai_actions SET status='cancelled' WHERE id=?").run(row.id);event(row,actor,'cancelled');row.status='cancelled';}return row.kind==='reboot'?reboot.present(row,scope):view(row,scope);})();}
  const reboot=require('./operationalAiRebootWorkflow').createRebootWorkflow({db,now,adapter:rebootAdapter||require('./operationalAiRebootAdapter').createRebootAdapter({db}),identity,authorize,event,owned,view});
  return {draft,read,confirm,cancel,activeReboots:reboot.active,closureDraft:reboot.closureDraft};
}
module.exports={createActionService};
