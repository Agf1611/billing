const db=require('../config/database');
const messages=require('./customerMessageService');
const queue=require('./notificationQueueService');
const crypto=require('crypto');
const PRIORITIES=['Informasi','Penting','Mendesak'];
function get(id){return db.prepare('SELECT * FROM customer_announcements WHERE id=?').get(Number(id));}
function targets(item){
  const params=[];let where='1=1';
  if(item.target_type==='customer'){where='id=?';params.push(item.target_id);}
  else if(item.target_type==='area'){where='area_id=?';params.push(item.target_id);}
  else if(item.target_type!=='all'){where='status=?';params.push(item.target_type);}
  return db.prepare(`SELECT id,name,customer_code,phone FROM customers WHERE ${where} ORDER BY id`).all(...params);
}
function preview(id){
  const item=get(id);if(!item)throw Error('Pengumuman tidak ditemukan.');
  const recipients=targets(item);
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify([item,recipients])).digest('hex');
  return {item,recipients,fingerprint};
}
function save(data,actor){
  const title=String(data.title||'').trim(),body=String(data.body||'').trim();
  const priority=Number(data.priority),target=String(data.target_type||'');
  if(!title||title.length>120)throw Error('Judul wajib diisi, maksimal 120 karakter.');
  if(!body||body.length>4000)throw Error('Isi wajib diisi, maksimal 4.000 karakter.');
  if(!Number.isInteger(priority)||priority<0||priority>2)throw Error('Prioritas tidak valid.');
  if(!['all','active','suspended','area','customer'].includes(target))throw Error('Pilih penerima yang valid.');
  let targetId=null;
  if(target==='customer'){
    const lookup=String(data.customer_lookup||'').trim();
    const customer=db.prepare('SELECT id FROM customers WHERE customer_code=? COLLATE NOCASE OR phone=?').all(lookup,lookup);
    if(customer.length!==1)throw Error('Masukkan kode pelanggan atau nomor HP lengkap yang cocok dengan satu pelanggan.');
    targetId=customer[0].id;
  }
  if(target==='area'){
    targetId=Number(data.area_id);
    if(!Number.isSafeInteger(targetId)||!db.prepare('SELECT id FROM service_areas WHERE id=?').get(targetId))throw Error('Wilayah tidak valid.');
  }
  const raw=String(data.expires_at||'');
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw))throw Error('Isi akhir masa tayang dalam WIB.');
  const expires=new Date(raw+'+07:00');
  if(!Number.isFinite(expires.getTime())||expires<=new Date()||expires-Date.now()>90*86400000)throw Error('Masa tayang harus di masa depan, maksimal 90 hari.');
  if(new Date(expires.getTime()+7*3600000).toISOString().slice(0,16)!==raw)throw Error('Tanggal masa tayang tidak valid.');
  const push=data.send_push==='1',whatsapp=data.send_whatsapp==='1';
  if(push&&!require('./pushNotificationService').isPushConfigured())throw Error('Push aplikasi belum dikonfigurasi. Pilih kotak pesan saja.');
  const result=db.prepare(`INSERT INTO customer_announcements(title,body,priority,target_type,target_id,send_push,send_whatsapp,expires_at,created_by)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(title,body,priority,target,targetId,Number(push),Number(whatsapp),expires.toISOString().slice(0,19).replace('T',' '),String(actor||'Admin').slice(0,120));
  return Number(result.lastInsertRowid);
}
function publish(id,fingerprint,baseUrl){
  if(!/^https?:\/\//.test(baseUrl))throw Error('Alamat portal tidak valid.');
  return db.transaction(()=>{
    const {item,recipients,fingerprint:expected}=preview(id);
    if(item.status!=='draft')throw Error('Pengumuman sudah diterbitkan atau ditarik.');
    if(fingerprint!==expected)throw Error('Data penerima berubah. Periksa kembali pratinjau.');
    if(new Date(item.expires_at.replace(' ','T')+'Z')<=new Date())throw Error('Masa tayang sudah berakhir. Buat draf baru.');
    if(!recipients.length)throw Error('Tidak ada pelanggan yang sesuai.');
    if(item.send_push&&!require('./pushNotificationService').isPushConfigured())throw Error('Push aplikasi belum dikonfigurasi.');
    const phones=recipients.map(c=>{let p=String(c.phone||'').replace(/\D/g,'');if(p.startsWith('0'))p='62'+p.slice(1);return p;});
    if(item.send_whatsapp&&phones.some(p=>!/^62\d{8,13}$/.test(p)))throw Error('Ada nomor WhatsApp tidak valid. Perbaiki nomor atau pilih kotak pesan saja.');
    const log=messages.createMessageLog({sourceKey:`announcement:${id}`,sourceType:'announcement',sourceId:id,kind:'announcement',title:item.title,body:item.body,targetLabel:label(item),targetCount:recipients.length,actionTab:'home',createdBy:item.created_by});
    const insert=db.prepare(`INSERT INTO customer_portal_notifications(customer_id,message_log_id,kind,tab,title,body,payload_json,priority,expires_at)
      VALUES(?,?,'announcement','home',?,?,?,?,?)`);
    const sentPhones=new Set();
    recipients.forEach((c,index)=>{
      const identifiedBody=require('./publicLinkService').ensureCustomerIdLine(item.body,require('./publicLinkService').customerMessageCode(c));
      const notification=insert.run(c.id,log.id,item.title,identifiedBody,JSON.stringify({source:'announcement',announcementId:item.id,priority:item.priority,expiresAt:item.expires_at,sender_name:'SICKAS',sender_role:'Pengumuman'}),item.priority,item.expires_at);
      const url=`${baseUrl.replace(/\/$/,'')}/customer/dashboard#inbox/message/${notification.lastInsertRowid}`;
      if(item.send_push){const job=queue.enqueuePushExternalIds([`customer-${c.id}`],{title:`${PRIORITIES[item.priority]} · ${item.title}`,message:item.body.slice(0,500),targetUrl:url,audience:'customer',data:{kind:'announcement',messageLogId:log.id,notificationId:Number(notification.lastInsertRowid),announcementId:item.id}},{dedupeKey:`announcement:${id}:push:${c.id}`,messageLogId:log.id,priority:5+item.priority});if(!job)throw Error('Antrean push tidak tersedia.');}
      if(item.send_whatsapp&&!sentPhones.has(phones[index])){
        const job=queue.enqueueWhatsappText(phones[index],`*PENGUMUMAN SICKAS — ${PRIORITIES[item.priority].toUpperCase()}*\n\n*${item.title}*\n${identifiedBody}\n\nBaca di aplikasi:\n${url}`,{dedupeKey:`announcement:${id}:wa:${phones[index]}`,messageLogId:log.id,priority:5+item.priority});
        // Space bulk WhatsApp deliveries to keep the existing worker responsive.
        db.prepare("UPDATE notification_jobs SET run_at=datetime('now',?) WHERE id=?").run(`+${sentPhones.size*5} seconds`,job.id);sentPhones.add(phones[index]);
      }
    });
    messages.recordInboxStored(log.id,recipients.length);
    db.prepare("UPDATE customer_announcements SET status='published',message_log_id=?,published_at=CURRENT_TIMESTAMP WHERE id=?").run(log.id,item.id);
    return {id:item.id,count:recipients.length,messageLogId:log.id};
  })();
}
function withdraw(id,actor){return db.transaction(()=>{
  const item=get(id);if(!item||item.status==='withdrawn')throw Error('Pengumuman tidak ditemukan atau sudah ditarik.');
  if(item.message_log_id){messages.withdrawMessage(item.message_log_id,actor);db.prepare("UPDATE notification_jobs SET status='discarded',last_error='Pengumuman ditarik' WHERE message_log_id=? AND status='pending'").run(item.message_log_id);}
  db.prepare("UPDATE customer_announcements SET status='withdrawn',withdrawn_at=CURRENT_TIMESTAMP WHERE id=?").run(item.id);
})()}
function label(item){return ({all:'Semua pelanggan',active:'Pelanggan aktif',suspended:'Pelanggan terisolir',area:'Wilayah terpilih',customer:'Satu pelanggan'})[item.target_type];}
function list(){return db.prepare(`SELECT a.*,m.target_count,m.inbox_count,m.whatsapp_sent_count,m.whatsapp_failed_count,m.push_sent_count,m.push_failed_count,
  (SELECT COUNT(*) FROM customer_portal_notifications n WHERE n.message_log_id=a.message_log_id AND n.read_at IS NOT NULL) AS read_count
  FROM customer_announcements a LEFT JOIN customer_message_logs m ON m.id=a.message_log_id ORDER BY a.id DESC LIMIT 50`).all();}
module.exports={save,get,preview,publish,withdraw,list,label,PRIORITIES};
