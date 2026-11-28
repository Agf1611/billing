'use strict';
const net=require('net');
const LIST='SICKAS_SECURITY_TEMP_V1',COMMENT='SICKAS SECURITY V1 management only';
const PRIVATE=['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/4','240.0.0.0/4'];
const idOf=r=>String(r?.['.id']||r?.id||'');
const disabled=r=>['yes','true','1'].includes(String(r.disabled));
function addresses(input){
 if(!Array.isArray(input)||!input.length||input.length>32)throw Error('Daftar IP admin wajib diisi, maksimal 32 alamat.');
 return [...new Set(input.map(value=>{if(typeof value!=='string'||net.isIP(value)!==4)throw Error('Pengecualian harus IP publik IPv4, bukan hostname.');return value;}))];
}
function protectedIp(ip,allowlist){
 if(net.isIP(ip)!==4)return true;
 const list=new net.BlockList();for(const cidr of PRIVATE){const [base,prefix]=cidr.split('/');list.addSubnet(base,Number(prefix),'ipv4');}
 return list.check(ip,'ipv4')||allowlist.includes(ip);
}
function seconds(value){
 const s=String(value||'');if(/^\d+:\d\d:\d\d$/.test(s)){const [h,m,v]=s.split(':').map(Number);return h*3600+m*60+v;}
 if(!/^(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?(?:\d+ms)?$/.test(s)||!s)return NaN;
 let n=0;const units={w:604800,d:86400,h:3600,m:60,s:1,ms:.001};for(const m of s.matchAll(/(\d+)(ms|w|d|h|m|s)/g))n+=Number(m[1])*units[m[2]];return n;
}
function portsFor(rows){
 const ports=[...new Set(rows.filter(r=>['ssh','winbox','api','api-ssl','www','www-ssl','telnet','ftp'].includes(r.name)&&!disabled(r)).map(r=>Number(r.port)))].sort((a,b)=>a-b);
 if(!ports.length||ports.some(n=>!Number.isInteger(n)||n<1||n>65535))throw Error('Port pengelolaan tidak dapat diverifikasi.');
 return ports.join(',');
}
function createRouterProtection({db,connect=rid=>require('./mikrotikService').getConnection(rid),now=Date.now}={}){
 let running=false;
 const policy=id=>db.prepare('SELECT * FROM security_watchdog_policies WHERE router_id=?').get(Number(id));
 async function connection(id,fn){let c;try{c=await connect(Number(id));return await fn(c.client);}finally{try{if(c)await c.api.close();}catch{}}}
 function validRule(row,p){
  const fields=['.id','id','chain','action','protocol','src-address-list','srcAddressList','dst-port','dstPort','comment','disabled','dynamic','invalid','bytes','packets','log','log-prefix','logPrefix'];
  return row.chain==='input'&&row.action==='drop'&&row.protocol==='tcp'&&row['src-address-list']===LIST&&row['dst-port']===p.ports&&!disabled(row)&&!['yes','true','1'].includes(String(row.invalid))&&!Object.keys(row).some(k=>!fields.includes(k)&&row[k]!==''&&row[k]!=null);
 }
 async function verify(client,p,create=false){
  const menu=client.menu('/ip/firewall/filter');let rows=await menu.get(),owned=rows.filter(r=>r.comment===COMMENT);
  const initialEntries=await client.menu('/ip/firewall/address-list').where('list',LIST).get();
  if((!owned.length&&initialEntries.length)||rows.some(r=>r.comment!==COMMENT&&(r['src-address-list']===LIST||r['dst-address-list']===LIST)))throw Error('Daftar keamanan dipakai aturan lain; periksa manual.');
  if(owned.length>1||owned.some(r=>!validRule(r,p)))throw Error('Aturan keamanan berubah; periksa manual.');
  if(!owned.length){if(!create)throw Error('Aturan keamanan belum terpasang.');await menu.add({chain:'input',action:'drop',protocol:'tcp','src-address-list':LIST,'dst-port':p.ports,comment:COMMENT,disabled:'no',...(rows.length?{'place-before':idOf(rows[0])}:{})});rows=await menu.get();owned=rows.filter(r=>r.comment===COMMENT);}
  if(owned.length!==1||!validRule(owned[0],p))throw Error('Aturan keamanan tidak terverifikasi.');
  if(idOf(rows[0])!==idOf(owned[0])){if(!create)throw Error('Urutan aturan keamanan berubah.');await menu.exec('move',{numbers:idOf(owned[0]),destination:idOf(rows[0])});rows=await menu.get();if(idOf(rows[0])!==idOf(owned[0]))throw Error('Urutan aturan belum terverifikasi.');}
  if(initialEntries.some(r=>disabled(r)||!Number.isFinite(seconds(r.timeout))||seconds(r.timeout)<=0||seconds(r.timeout)>600))throw Error('Daftar blokir berisi durasi yang tidak aman.');
  const protectedEntries=initialEntries.filter(r=>protectedIp(String(r.address),JSON.parse(p.allowlist_json)));
  if(protectedEntries.length)throw Error('Ada IP terlindungi di daftar blokir; periksa manual.');
  return true;
 }
 async function configure(routerId,allowlist,owner){
  const id=Number(routerId);if(!Number.isSafeInteger(id)||id<1)throw Error('Router tidak valid.');
  const safe=addresses(allowlist),existing=policy(id);if(existing&&existing.mode==='external')throw Error('Router dikelola instance lain.');
  return connection(id,async client=>{
   const ports=portsFor(await client.menu('/ip/service').get());
   const p={ports,allowlist_json:JSON.stringify(safe)};
   await verify(client,p,true);
   db.prepare(`INSERT INTO security_watchdog_policies(router_id,mode,owner,allowlist_json,ports,configured_at,verified_at,last_state) VALUES(?,'protect',?,?,?,?,?,'verified') ON CONFLICT(router_id) DO UPDATE SET mode='protect',owner=excluded.owner,allowlist_json=excluded.allowlist_json,ports=excluded.ports,configured_at=excluded.configured_at,verified_at=excluded.verified_at,last_state='verified'`).run(id,String(owner).slice(0,80),p.allowlist_json,ports,now(),now());
   return {routerId:id,ports,verified:true};
  });
 }
 async function install(client,p,ip){
  if(protectedIp(ip,JSON.parse(p.allowlist_json)))return {status:'protected'};
  await verify(client,p);
  if(policy(p.router_id)?.mode!=='protect')return {status:'paused'};
  const menu=client.menu('/ip/firewall/address-list');let rows=await menu.where('list',LIST).where('address',ip).get();
  if(!rows.length){await menu.add({list:LIST,address:ip,timeout:'10m',comment:'SICKAS SECURITY automatic temporary'});rows=await menu.where('list',LIST).where('address',ip).get();}
  const ttl=seconds(rows[0]?.timeout);
  if(rows.length!==1||!Number.isFinite(ttl)||ttl<=0||ttl>600)throw Error('Batas waktu blokir tidak terverifikasi.');
  return {status:'installed',expiresAt:now()+Math.round(ttl*1000)};
 }
 async function release(blockId,actor){
  const row=db.prepare('SELECT * FROM security_watchdog_blocks WHERE id=?').get(Number(blockId));if(!row)throw Error('Blokir tidak ditemukan.');const p=policy(row.router_id);if(!p||p.mode==='external')throw Error('Router dikelola instance lain.');
  await connection(row.router_id,async client=>{const menu=client.menu('/ip/firewall/address-list');for(const item of await menu.where('list',LIST).where('address',row.ip).get())await menu.remove(idOf(item));if((await menu.where('list',LIST).where('address',row.ip).get()).length)throw Error('Pelepasan belum terverifikasi.');});
  db.prepare("UPDATE security_watchdog_blocks SET status='released',released_at=?,released_by=? WHERE router_id=? AND ip=? AND status IN ('installed','failed')").run(now(),String(actor).slice(0,100),row.router_id,row.ip);return {released:true};
 }
 async function pause(routerId,actor){
  const p=policy(routerId);if(!p||p.mode==='external')throw Error('Router dikelola instance lain.');db.prepare("UPDATE security_watchdog_policies SET mode='paused',last_state='paused' WHERE router_id=?").run(p.router_id);
  await connection(p.router_id,async client=>{const menu=client.menu('/ip/firewall/address-list');for(const row of await menu.where('list',LIST).get())await menu.remove(idOf(row));if((await menu.where('list',LIST).get()).length)throw Error('Daftar blokir belum bersih.');});
  db.prepare("UPDATE security_watchdog_blocks SET status='released',released_at=?,released_by=? WHERE router_id=? AND status='installed'").run(now(),String(actor).slice(0,100),p.router_id);return {paused:true};
 }
 async function resume(routerId){const p=policy(routerId);if(!p||p.mode!=='paused')throw Error('Kebijakan tidak tersedia.');return configure(p.router_id,JSON.parse(p.allowlist_json),p.owner);}
 async function run(){
  if(running)return;running=true;
  try{for(const p of db.prepare("SELECT * FROM security_watchdog_policies WHERE mode IN ('protect','paused')").all()){
   try{await connection(p.router_id,async client=>{
    await verify(client,p);const entries=await client.menu('/ip/firewall/address-list').where('list',LIST).get();
    for(const block of db.prepare("SELECT * FROM security_watchdog_blocks WHERE router_id=? AND status='installed'").all(p.router_id)){
     const entry=entries.find(e=>e.address===block.ip);if(!entry&&block.expires_at<=now())db.prepare("UPDATE security_watchdog_blocks SET status='expired' WHERE id=?").run(block.id);
     else if(!entry)db.prepare("UPDATE security_watchdog_blocks SET status='removed' WHERE id=?").run(block.id);
    }
    if(p.mode==='paused'){db.prepare("UPDATE security_watchdog_policies SET verified_at=?,last_state='paused' WHERE router_id=?").run(now(),p.router_id);return;}
    const rows=db.prepare("SELECT * FROM security_watchdog_incidents WHERE source=? AND kind='failure' AND last_at>=? ORDER BY id DESC LIMIT 10").all('router:'+p.router_id,now()-300000);
    for(const row of rows){
     if(db.prepare("SELECT 1 FROM security_watchdog_blocks WHERE router_id=? AND ip=? AND ((status='installed' AND expires_at>?) OR (status='released' AND released_at>?))").get(p.router_id,row.ip,now(),now()-900000))continue;
     const key=row.id+':'+Math.floor(row.last_at/600000);if(db.prepare('SELECT 1 FROM security_watchdog_blocks WHERE trigger_key=?').get(key))continue;
     const inserted=db.prepare("INSERT INTO security_watchdog_blocks(incident_id,router_id,ip,trigger_key,status,created_at) VALUES(?,?,?,?,'pending',?)").run(row.id,p.router_id,row.ip,key,now());
     try{const result=await install(client,p,row.ip);db.prepare('UPDATE security_watchdog_blocks SET status=?,verified_at=?,expires_at=? WHERE id=?').run(result.status,now(),result.expiresAt||null,inserted.lastInsertRowid);}catch{db.prepare("UPDATE security_watchdog_blocks SET status='failed' WHERE id=?").run(inserted.lastInsertRowid);}
    }
    db.prepare("UPDATE security_watchdog_policies SET verified_at=?,last_state='verified' WHERE router_id=?").run(now(),p.router_id);
   });}catch{db.prepare("UPDATE security_watchdog_policies SET last_state='unavailable' WHERE router_id=?").run(p.router_id);}
  }}finally{running=false;}
 }
 return {configure,run,release,pause,resume,policy};
}
let instance;const getRouterProtection=()=>instance||(instance=createRouterProtection({db:require('../config/database')}));
module.exports={createRouterProtection,getRouterProtection,addresses,protectedIp,portsFor,seconds,LIST,COMMENT};
