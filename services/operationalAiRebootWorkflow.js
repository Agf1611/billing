const crypto=require('crypto');
const error=(message,status=409)=>{throw Object.assign(new Error(message),{safeAiError:true,status});};
const activeStates="('sending','waiting_verification','unknown')";
function createRebootWorkflow({db,now,adapter,identity,authorize,event,owned,view}){
 const get=id=>db.prepare('SELECT * FROM operational_ai_actions WHERE id=?').get(id);
 const job=id=>db.prepare('SELECT * FROM operational_ai_reboot_jobs WHERE action_id=?').get(id);
 const message={sending:'Pengiriman sedang berlangsung. Jangan kirim reboot ulang.',waiting_verification:'Perintah diterima/diantrekan ACS. Menunggu bukti boot baru; belum dinyatakan berhasil.',unknown:'Hasil belum diketahui. Periksa status permintaan yang sama; jangan reboot ulang.',verified:'Modem melaporkan boot baru setelah permintaan; tugas ACS tidak lagi tertunda dan tidak ada fault.',failed:'ACS menolak perintah atau melaporkan fault. Reboot belum terbukti berhasil.',closed_unknown:'Pemantauan ditutup admin. Hasil reboot tetap belum terverifikasi. Tidak ada perintah tambahan atau penghapusan task ACS.'};
 function present(row,scope){const data=view(row,scope),j=job(row.id);data.payload={message:data.payload.message,serial:data.payload.serial};if(j)data.result={message:message[j.state],evidence:JSON.parse(j.evidence_json),checkedAt:j.checked_at?new Date(j.checked_at).toISOString():null,canClose:row.status==='unknown'&&now()-j.sent_at>=1800000,closeAfter:new Date(j.sent_at+1800000).toISOString()};return data;}
 async function draft(actor,input){
   const owner=identity(actor);
   if(typeof input.clientKey!=='string'||! /^[a-zA-Z0-9-]{16,80}$/.test(input.clientKey))error('ID permintaan tidak valid.',400);
   const reason=typeof input.message==='string'?input.message.trim():'';if(!reason||reason.length>2000)error('Alasan reboot wajib diisi, maksimal 2000 karakter.',400);
   if(/(?:AIza[\w-]{25,}|AQ\.[\w.-]{20,}|os_v2_app_[\w-]{20,}|(?:password|api[_ -]?key|token)\s*[:=]\s*\S{6,})/i.test(reason))error('Hapus password atau API key dari draf.',400);
   const scope=authorize(actor,input.customerId,null,'reboot');
   const existing=db.prepare('SELECT * FROM operational_ai_actions WHERE owner=? AND client_key=?').get(owner,input.clientKey);
   function replay(row){if(row.kind!=='reboot'||row.customer_id!==scope.customer.id||JSON.parse(row.payload_json).message!==reason)error('ID permintaan sudah digunakan untuk draf berbeda.');return present(row,scope);}
   if(existing)return replay(existing);
   if(db.prepare("SELECT COUNT(*) n FROM operational_ai_actions WHERE owner=? AND created_at>=datetime('now','-1 minute')").get(owner).n>=10)error('Terlalu banyak draf. Tunggu sebentar.',429);
   const target=await adapter.resolve(scope.customer.id),baseline=await adapter.snapshot(target.deviceId);
   if((await adapter.pending(target.deviceId)).length)error('ACS masih memiliki perintah reboot tertunda untuk modem ini. Periksa ACS sebelum membuat permintaan baru.');
   const current=authorize(actor,scope.customer.id,null,'reboot');if(current.fingerprint!==scope.fingerprint)error('Data pelanggan berubah. Buat draf baru.');
   return db.transaction(()=>{
     const again=db.prepare('SELECT * FROM operational_ai_actions WHERE owner=? AND client_key=?').get(owner,input.clientKey);if(again)return replay(again);
     if(db.prepare(`SELECT 1 FROM operational_ai_reboot_jobs WHERE instance_key=? AND device_id=? AND state IN ${activeStates}`).get(target.instanceKey,target.deviceId))error('Reboot sebelumnya masih menunggu hasil. Periksa status melalui Asisten admin.');
     const id=crypto.randomUUID(),payload={message:reason,...target,baseline};
     db.prepare("INSERT INTO operational_ai_actions(id,owner,client_key,actor_type,customer_id,kind,payload_json,fingerprint,expires_at) VALUES(?,?,?,?,?,'reboot',?,?,?)").run(id,owner,input.clientKey,actor.type,scope.customer.id,JSON.stringify(payload),scope.fingerprint,now()+300000);
     const row=get(id);event(row,actor,'drafted');return present(row,scope);
   }).immediate();
 }
 async function confirm(actor,id){
   let row=owned(actor,id),scope=authorize(actor,row.customer_id,null,'reboot');
   if(row.status!=='draft'){if(row.status==='cancelled')error('Draf sudah dibatalkan.');return present(row,scope);}
   if(row.expires_at<=now())error('Konfirmasi kedaluwarsa. Buat pratinjau baru.',410);
   if(row.fingerprint!==scope.fingerprint)error('Data pekerjaan berubah. Buat pratinjau baru.');
   const payload=JSON.parse(row.payload_json),target=await adapter.resolve(row.customer_id,{fresh:true});
   if(target.deviceId!==payload.deviceId||target.instanceKey!==payload.instanceKey)error('Modem atau konfigurasi ACS berubah. Buat draf baru.');
   const baseline=await adapter.snapshot(target.deviceId),pending=await adapter.pending(target.deviceId);
   const latest=owned(actor,id);if(latest.status!=='draft')return present(latest,authorize(actor,row.customer_id,null,'reboot'));
   if(pending.length)error('ACS sudah memiliki reboot tertunda. Permintaan baru tidak dikirim.');
   // Only the winner of the transaction may send. Crash/timeout never releases this claim for a retry.
   const claim=db.transaction(()=>{
     row=owned(actor,id);scope=authorize(actor,row.customer_id,null,'reboot');
     if(row.status!=='draft')return false;
     if(row.expires_at<=now())error('Konfirmasi kedaluwarsa. Buat draf baru.',410);
     if(row.fingerprint!==scope.fingerprint)error('Data pekerjaan berubah. Buat pratinjau baru.');
     if(db.prepare(`SELECT 1 FROM operational_ai_reboot_jobs WHERE instance_key=? AND device_id=? AND state IN ${activeStates}`).get(target.instanceKey,target.deviceId))error('Modem sudah memiliki reboot yang sedang diproses.');
     db.prepare("INSERT INTO operational_ai_reboot_jobs(action_id,device_id,instance_key,state,baseline_json,sent_at) VALUES(?,?,?,'sending',?,?)").run(id,target.deviceId,target.instanceKey,JSON.stringify(baseline),now());
     db.prepare("UPDATE operational_ai_actions SET status='sending' WHERE id=?").run(id);event(row,actor,'sending');return true;
   }).immediate();
   if(!claim)return present(get(id),scope);
   let result;try{result=await adapter.send(target,job(id).sent_at);}catch(_){result={state:'unknown',taskId:null};}
   if(!['waiting_verification','unknown','failed'].includes(result.state))result={state:'unknown',taskId:null};
   db.transaction(()=>{if(['verified','failed','closed_unknown'].includes(job(id).state))return;db.prepare('UPDATE operational_ai_reboot_jobs SET state=?,task_id=? WHERE action_id=?').run(result.state,result.taskId||null,id);db.prepare('UPDATE operational_ai_actions SET status=? WHERE id=?').run(result.state,id);event(row,actor,result.state);})();
   // The dispatch has already happened; an authorization failure here must not roll it back or resend it.
   scope=authorize(actor,row.customer_id,null,'reboot');return present(get(id),scope);
 }
 async function read(actor,id,{adminRecovery=false}={}){
   let row=adminRecovery?get(id):owned(actor,id);identity(actor);if(!row||row.kind!=='reboot'||(adminRecovery&&actor.type!=='admin'))error('Permintaan tidak ditemukan.',404);
   let scope=authorize(actor,row.customer_id,null,'reboot'),j=job(id);if(!j||['verified','failed','closed_unknown'].includes(j.state))return present(row,scope);
   if(j.state==='sending'&&now()-j.sent_at<45000)return present(row,scope);
   const lock=db.prepare('UPDATE operational_ai_reboot_jobs SET checked_at=? WHERE action_id=? AND checked_at<=?').run(now(),id,now()-10000);if(!lock.changes)return present(row,scope);
   let result;try{result=await adapter.inspect(j);}catch(_){result={state:'unknown',taskId:j.task_id,evidence:{checkedAt:now(),sourceUnavailable:true}};}
   if(!['verified','failed','waiting_verification','unknown'].includes(result.state))result={state:'unknown',taskId:j.task_id,evidence:{checkedAt:now(),sourceUnavailable:true}};
   db.transaction(()=>{if(['verified','failed','closed_unknown'].includes(job(id).state))return;db.prepare('UPDATE operational_ai_reboot_jobs SET state=?,task_id=?,evidence_json=? WHERE action_id=?').run(result.state,result.taskId||null,JSON.stringify(result.evidence||{}),id);db.prepare('UPDATE operational_ai_actions SET status=?,completed_at=CASE WHEN ? IN (\'verified\',\'failed\') THEN CURRENT_TIMESTAMP ELSE NULL END WHERE id=?').run(result.state,result.state,id);if(j.state!==result.state)event(row,actor,result.state);})();
   row=get(id);scope=authorize(actor,row.customer_id,null,'reboot');return present(row,scope);
 }
 async function active(actor,customerId){identity(actor);if(actor.type!=='admin')error('Pemulihan reboot tersedia untuk admin.',403);authorize(actor,customerId,null,'reboot');const rows=db.prepare(`SELECT a.id FROM operational_ai_actions a JOIN operational_ai_reboot_jobs j ON j.action_id=a.id WHERE a.customer_id=? AND j.state IN ${activeStates} ORDER BY a.created_at DESC LIMIT 5`).all(customerId);const results=[];for(const row of rows)results.push(await read(actor,row.id,{adminRecovery:true}));return results;}
 function closureView(row,scope){const data=view(row,scope);data.payload={message:data.payload.message,serial:data.payload.serial};return data;}
 function admin(actor){identity(actor);if(actor.type!=='admin')error('Penutupan pemantauan hanya untuk admin.',403);}
 const closureStamp=(scope,j)=>crypto.createHash('sha256').update(JSON.stringify([scope.fingerprint,j.device_id,j.instance_key,j.state,j.task_id,j.sent_at])).digest('hex');
 async function closureCheck(actor,id){
   admin(actor);const row=get(id),j=job(id);if(!row||row.kind!=='reboot'||!j)error('Permintaan reboot tidak ditemukan.',404);
   const scope=authorize(actor,row.customer_id,null,'reboot');
   if(j.state!=='unknown')error('Hanya hasil belum diketahui yang dapat ditutup. Periksa status terbaru.');
   if(now()-j.sent_at<1800000)error('Tunggu minimal 30 menit sejak pengiriman sebelum menutup pemantauan.');
   let inspected,pending;try{inspected=await adapter.inspect(j);pending=await adapter.pending(j.device_id);}catch(_){error('ACS belum dapat diperiksa. Pemantauan tetap terbuka.');}
   if(inspected.state!=='unknown'||inspected.evidence?.sourceUnavailable)error('Status ACS berubah. Periksa status reboot sebelum menutup pemantauan.');
   if(pending.length)error('Masih ada reboot di antrean ACS. Pemantauan tidak dapat ditutup.');
   const current=authorize(actor,row.customer_id,null,'reboot'),latest=job(id);
   if(latest.state!=='unknown'||closureStamp(current,latest)!==closureStamp(scope,j))error('Data pekerjaan berubah. Periksa status terbaru.');
   return {row,j:latest,scope:current,evidence:inspected.evidence||{},stamp:closureStamp(current,latest)};
 }
 async function closureDraft(actor,id,input){
   admin(actor);const owner=identity(actor),reason=String(input?.message||'').trim();
   if(reason.length<10||reason.length>500)error('Isi alasan penutupan 10–500 karakter.',400);
   if(/(?:AIza[\w-]{25,}|AQ\.[\w.-]{20,}|os_v2_app_[\w-]{20,}|(?:password|api[_ -]?key|token)\s*[:=]\s*\S{6,})/i.test(reason))error('Hapus password atau API key dari alasan.',400);
   if(typeof input?.clientKey!=='string'||! /^[a-zA-Z0-9-]{16,80}$/.test(input.clientKey))error('ID permintaan tidak valid.',400);
   const prior=db.prepare('SELECT * FROM operational_ai_actions WHERE owner=? AND client_key=?').get(owner,input.clientKey);
   if(prior){const payload=JSON.parse(prior.payload_json);if(prior.kind!=='close_reboot'||payload.rebootActionId!==id||payload.message!==reason)error('ID permintaan sudah dipakai untuk draf berbeda.');return closureView(prior,authorize(actor,prior.customer_id,null,'reboot'));}
   if(db.prepare("SELECT COUNT(*) n FROM operational_ai_actions WHERE owner=? AND created_at>=datetime('now','-1 minute')").get(owner).n>=10)error('Terlalu banyak draf. Tunggu sebentar.',429);
   const checked=await closureCheck(actor,id);
   return db.transaction(()=>{
     const retry=db.prepare('SELECT * FROM operational_ai_actions WHERE owner=? AND client_key=?').get(owner,input.clientKey);if(retry){const p=JSON.parse(retry.payload_json);if(retry.kind!=='close_reboot'||p.rebootActionId!==id||p.message!==reason)error('ID permintaan sudah dipakai.');return closureView(retry,checked.scope);}
     if(closureStamp(authorize(actor,checked.row.customer_id,null,'reboot'),job(id))!==checked.stamp)error('Data pekerjaan berubah. Buat pratinjau baru.');
     const newId=crypto.randomUUID(),payload={message:reason,serial:JSON.parse(checked.row.payload_json).serial,rebootActionId:id,stamp:checked.stamp};
     db.prepare("INSERT INTO operational_ai_actions(id,owner,client_key,actor_type,customer_id,kind,payload_json,fingerprint,expires_at) VALUES(?,?,?,?,?,'close_reboot',?,?,?)").run(newId,owner,input.clientKey,actor.type,checked.row.customer_id,JSON.stringify(payload),checked.scope.fingerprint,now()+300000);
     const row=get(newId);event(row,actor,'drafted');return closureView(row,checked.scope);
   }).immediate();
 }
 async function confirmClosure(actor,id){
   admin(actor);let row=owned(actor,id);if(row.kind!=='close_reboot')error('Jenis konfirmasi tidak sesuai.');
   let scope=authorize(actor,row.customer_id,null,'reboot');if(row.status==='verified')return closureView(row,scope);
   if(row.status!=='draft'||row.expires_at<=now())error('Draf tidak aktif atau konfirmasi kedaluwarsa.',410);
   const payload=JSON.parse(row.payload_json);let checked;
   try{checked=await closureCheck(actor,payload.rebootActionId);}catch(e){const latest=owned(actor,id);if(latest.status==='verified')return closureView(latest,authorize(actor,latest.customer_id,null,'reboot'));throw e;}
   return db.transaction(()=>{
     row=owned(actor,id);scope=authorize(actor,row.customer_id,null,'reboot');if(row.status==='verified')return closureView(row,scope);
     if(row.status!=='draft'||row.expires_at<=now())error('Konfirmasi kedaluwarsa.',410);
     const j=job(payload.rebootActionId);if(checked.stamp!==payload.stamp||closureStamp(scope,j)!==payload.stamp)error('Data berubah. Buat pratinjau baru.');
     const evidence={...checked.evidence,closedBy:String(actor.id),closedAt:now(),closureId:id};
     db.prepare("UPDATE operational_ai_reboot_jobs SET state='closed_unknown',evidence_json=?,checked_at=? WHERE action_id=? AND state='unknown'").run(JSON.stringify(evidence),now(),payload.rebootActionId);
     db.prepare("UPDATE operational_ai_actions SET status='closed_unknown',completed_at=CURRENT_TIMESTAMP WHERE id=?").run(payload.rebootActionId);
     const result={message:message.closed_unknown,rebootActionId:payload.rebootActionId};
     db.prepare("UPDATE operational_ai_actions SET status='verified',result_json=?,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(result),id);
     event(checked.row,actor,'closed_unknown');event(row,actor,'verified');return closureView(get(id),scope);
   }).immediate();
 }
 return {draft,confirm,read,active,present,closureDraft,confirmClosure,closureView};
}
module.exports={createRebootWorkflow};
