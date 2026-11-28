'use strict';
const crypto=require('crypto');
const safeError=(message,status=400)=>Object.assign(new Error(message),{status,safeAiError:true});
function createConversations({db,actor,role,context}){
  if(!actor||!['admin','cashier','technician'].includes(role))throw safeError('Akun percakapan tidak valid.',403);
  const stamp=()=>context?.permissionStamp?.()||'';
  function prune(){db.transaction(()=>{db.prepare("DELETE FROM operational_ai_messages WHERE conversation_id IN (SELECT id FROM operational_ai_conversations WHERE updated_at<datetime('now','-30 days'))").run();db.prepare("DELETE FROM operational_ai_conversations WHERE updated_at<datetime('now','-30 days')").run();})();}
  const available=row=>{try{context?.assertActive?.();if(row.permission_stamp!==stamp())return false;if(row.customer_id)context?.assertCustomer?.(row.customer_id);return true;}catch{return false;}};
  function get(id){
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw safeError('Percakapan tidak ditemukan.',404);
    const row=db.prepare("SELECT * FROM operational_ai_conversations WHERE id=? AND actor=? AND role=? AND hidden_at IS NULL AND updated_at>=datetime('now','-30 days')").get(id,String(actor),role);
    if(!row||!available(row))throw safeError('Percakapan tidak tersedia atau izin pekerjaan telah berubah.',404);
    return row;
  }
  const brief=r=>({id:r.id,title:r.title,customerId:r.customer_id,period:r.period,createdAt:r.created_at,updatedAt:r.updated_at});
  function list(){
    context?.assertActive?.();prune();return {conversations:db.prepare("SELECT * FROM operational_ai_conversations WHERE actor=? AND role=? AND hidden_at IS NULL AND updated_at>=datetime('now','-30 days') ORDER BY updated_at DESC,id DESC LIMIT 50").all(String(actor),role).filter(available).slice(0,20).map(brief),retentionDays:30};
  }
  function read(id){const row=get(id);return {...brief(row),messages:db.prepare('SELECT role,content AS text,created_at AS at,evidence_json FROM operational_ai_messages WHERE conversation_id=? ORDER BY id').all(id).map(({evidence_json,...m})=>({...m,...(evidence_json?{data:JSON.parse(evidence_json)}:{})})),historical:true};}
  function prepare(id,opts={}){
    if(!id)return undefined;const row=get(id);
    if(Number(row.customer_id||0)!==Number(opts.customerId||0)||(row.period||'')!==(opts.period||''))throw safeError('Konteks percakapan berubah. Mulai percakapan baru.');
    let remaining=6000;return db.prepare('SELECT role,content AS text FROM operational_ai_messages WHERE conversation_id=? ORDER BY id DESC LIMIT 6').all(id).map(m=>{const text=m.text.slice(0,Math.min(1500,remaining));remaining-=text.length;return {role:m.role,text};}).filter(m=>m.text).reverse();
  }
  const containsSecret=text=>/AIza[\w-]{20,}|AQ\.[\w.-]{20,}|os_v2_app_[\w-]{20,}|\b(?:password|passwd|api[_ -]?key|token|secret|sandi\s+wifi)\s*["']?\s*[:=]\s*\S+/i.test(text);
  const safeText=value=>{const text=String(value||'').slice(0,12000);return containsSecret(text)?'[Pesan tidak disimpan karena mengandung pola rahasia.]':text;};
  function append(id,question,answer,opts={},data){
    return db.transaction(()=>{
      context?.assertActive?.();if(opts.customerId){if(context?.assertCustomer)context.assertCustomer(opts.customerId);else context?.detail?.(opts.customerId);}
      const permission=stamp();
      if(id)get(id);else{
        id=crypto.randomUUID();db.prepare('INSERT INTO operational_ai_conversations(id,actor,role,title,customer_id,period,permission_stamp) VALUES(?,?,?,?,?,?,?)').run(id,String(actor),role,safeText(question).slice(0,90),opts.customerId||null,opts.period||null,permission);
      }
      const snapshot=data?JSON.stringify({evidence:data.evidence||[],snapshot:data.snapshot}):'';
      const stored=snapshot&&snapshot.length<=32000&&!containsSecret(snapshot)?snapshot:null;
      const insert=db.prepare('INSERT INTO operational_ai_messages(conversation_id,role,content,evidence_json) VALUES(?,?,?,?)');insert.run(id,'user',safeText(question),null);insert.run(id,'assistant',safeText(answer),stored);
      db.prepare('DELETE FROM operational_ai_messages WHERE conversation_id=? AND id NOT IN (SELECT id FROM operational_ai_messages WHERE conversation_id=? ORDER BY id DESC LIMIT 100)').run(id,id);
      db.prepare('UPDATE operational_ai_messages SET evidence_json=NULL WHERE conversation_id=? AND id NOT IN (SELECT id FROM operational_ai_messages WHERE conversation_id=? ORDER BY id DESC LIMIT 20)').run(id,id);
      db.prepare('UPDATE operational_ai_conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
      db.prepare("DELETE FROM operational_ai_messages WHERE conversation_id IN (SELECT id FROM operational_ai_conversations WHERE updated_at<datetime('now','-30 days'))").run();
      db.prepare("DELETE FROM operational_ai_conversations WHERE updated_at<datetime('now','-30 days')").run();
      // Bound each account to 50 threads; only the newest 20 appear in the picker.
      db.prepare('DELETE FROM operational_ai_messages WHERE conversation_id IN (SELECT id FROM operational_ai_conversations WHERE actor=? AND role=? ORDER BY updated_at DESC,id DESC LIMIT -1 OFFSET 50)').run(String(actor),role);
      db.prepare('DELETE FROM operational_ai_conversations WHERE actor=? AND role=? AND id NOT IN (SELECT id FROM operational_ai_conversations WHERE actor=? AND role=? ORDER BY updated_at DESC,id DESC LIMIT 50)').run(String(actor),role,String(actor),role);
      return id;
    })();
  }
  function hide(id){get(id);db.prepare('UPDATE operational_ai_conversations SET hidden_at=CURRENT_TIMESTAMP WHERE id=? AND actor=? AND role=?').run(id,String(actor),role);return {hidden:true};}
  function reportMemory(id,opts={}){
    if(!id)return null;prepare(id,opts);
    const last=db.prepare("SELECT evidence_json FROM operational_ai_messages WHERE conversation_id=? AND role='assistant' ORDER BY id DESC LIMIT 1").get(id);
    try{return require('./operationalAiReportMemory').fromEvidence(JSON.parse(last?.evidence_json||'{}').evidence);}catch{return null;}
  }
  return {list,read,prepare,append,hide,reportMemory};
}
module.exports={createConversations};
