const crypto=require('crypto');
const {getPppConnections,getDeviceSerial}=require('./acsDeviceIdentity');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const safeError=message=>Object.assign(new Error(message),{safeAiError:true,status:409});
const normalized=value=>String(value||'').trim().toLowerCase();
function createRebootAdapter({db,http=require('axios'),settings=()=>require('../config/settingsManager').getSettingsWithCache(),catalog=options=>require('./customerDeviceService').getIdentityCatalog(options),now=()=>Date.now()}) {
 function config(){const s=settings(),url=String(s.genieacs_url||process.env.GENIEACS_URL||'').replace(/\/+$/,'');if(!/^https?:\/\//.test(url))throw safeError('ACS belum dikonfigurasi.');const user=String(s.genieacs_username||process.env.GENIEACS_USERNAME||''),password=String(s.genieacs_password||process.env.GENIEACS_PASSWORD||'');return {url,instanceKey:hash(url+'|'+user),options:{auth:user||password?{username:user,password}:undefined,timeout:12000,maxRedirects:0,maxContentLength:512000,maxBodyLength:8000,validateStatus:()=>true}};}
 async function get(collection,query,projection){const c=config(),r=await http.get(c.url+'/'+collection,{...c.options,params:{query:JSON.stringify(query),projection,limit:100}});if(r.status!==200||!Array.isArray(r.data)||r.data.length>100)throw safeError('ACS belum dapat dibaca. Hasil reboot belum diketahui.');return r.data;}
 async function resolve(customerId,{fresh=false}={}){
   const runtime=config();
   const customers=db.prepare('SELECT id,genieacs_tag,pppoe_username,device_serial_number FROM customers').all();
   const customer=customers.find(c=>c.id===Number(customerId));if(!customer)throw safeError('Pelanggan tidak ditemukan.');
   const devices=await catalog({forceRefresh:fresh,timeoutMs:10000});if(!Array.isArray(devices))throw safeError('Identitas ACS belum tersedia.');
   if(config().instanceKey!==runtime.instanceKey)throw safeError('Konfigurasi ACS berubah. Ulangi pemeriksaan identitas modem.');
   const matches=[];
   for(const device of devices){const serial=normalized(getDeviceSerial(device)),ppps=getPppConnections(device).map(p=>normalized(p.username)),tags=(device._tags||[]).map(normalized),ids=new Set();
     for(const c of customers){if((serial&&serial===normalized(c.device_serial_number))||(normalized(c.pppoe_username)&&ppps.includes(normalized(c.pppoe_username)))||[c.genieacs_tag,c.pppoe_username].some(t=>normalized(t)&&(tags.includes(normalized(t))||String(device._id)===String(t))))ids.add(c.id);}
     if(ids.has(customer.id)){if(ids.size!==1)throw safeError('Identitas modem cocok ke beberapa pelanggan. Perbaiki tautan ACS terlebih dahulu.');matches.push(device);}
   }
   if(matches.length!==1)throw safeError(matches.length?'Pelanggan cocok ke beberapa modem. Tentukan identitas modem yang benar dahulu.':'Modem pelanggan belum cocok secara unik dengan ACS.');
   const device=matches[0];if(customer.device_serial_number&&normalized(getDeviceSerial(device))!==normalized(customer.device_serial_number))throw safeError('Serial modem berbeda dari data pelanggan. Periksa tautan ACS.');
   return {deviceId:String(device._id),serial:getDeviceSerial(device)||'',instanceKey:runtime.instanceKey};
 }
 async function snapshot(deviceId){const rows=await get('devices',{_id:deviceId},'_id,_lastInform,_lastBoot');if(rows.length!==1||rows[0]._id!==deviceId)throw safeError('Modem tidak ditemukan pada ACS.');return {lastInform:rows[0]._lastInform||null,lastBoot:rows[0]._lastBoot||null,checkedAt:now()};}
 async function pending(deviceId){return (await get('tasks',{device:deviceId,name:'reboot'},'_id,timestamp,name,device')).map(t=>({id:String(t._id),timestamp:t.timestamp}));}
 async function send(target,sentAt){
   const c=config();if(c.instanceKey!==target.instanceKey)throw safeError('Konfigurasi ACS berubah. Buat draf baru.');
   try{const r=await http.post(c.url+'/devices/'+encodeURIComponent(target.deviceId)+'/tasks',{name:'reboot',timestamp:new Date(sentAt).toISOString()},{...c.options,timeout:18000,params:{connection_request:'',timeout:10000}});
     const taskId=/^[a-f0-9]{24}$/i.test(String(r.data?._id||''))?String(r.data._id):null;
     if([200,202].includes(r.status))return {state:'waiting_verification',taskId};
     if([400,401,403,404,405,422].includes(r.status))return {state:'failed',taskId};
     return {state:'unknown',taskId};
   }catch(_e){return {state:'unknown',taskId:null};}
 }
 async function inspect(job){
   if(config().instanceKey!==job.instance_key)throw safeError('Konfigurasi ACS berubah. Status permintaan lama belum dapat diperiksa.');
   let taskId=job.task_id;
   if(!taskId){const candidates=(await pending(job.device_id)).filter(t=>Date.parse(t.timestamp)===job.sent_at);if(candidates.length===1&&/^[a-f0-9]{24}$/i.test(candidates[0].id))taskId=candidates[0].id;}
   const [device,tasks,faults]=await Promise.all([snapshot(job.device_id),taskId?get('tasks',{_id:taskId,device:job.device_id},'_id,name'):Promise.resolve([]),taskId?get('faults',{_id:job.device_id+':task_'+taskId},'_id'):Promise.resolve([])]);
   const baseline=JSON.parse(job.baseline_json),boot=Date.parse(device.lastBoot),informed=Date.parse(device.lastInform),oldBoot=Date.parse(baseline.lastBoot)||0;
   const newBoot=Number.isFinite(boot)&&boot>job.sent_at&&boot>oldBoot&&boot<=now()+5000&&informed>=boot;
   const evidence={lastInform:device.lastInform,lastBoot:device.lastBoot,checkedAt:now(),taskKnown:Boolean(taskId),taskPending:tasks.length>0,fault:faults.length>0,newBoot};
   if(faults.length)return {state:'failed',taskId,evidence};
   if(taskId&&!tasks.length&&newBoot)return {state:'verified',taskId,evidence};
   return {state:tasks.length?'waiting_verification':'unknown',taskId,evidence};
 }
 return {resolve,snapshot,pending,send,inspect};
}
module.exports={createRebootAdapter};
