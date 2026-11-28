#!/usr/bin/env node
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn,spawnSync}=require('node:child_process'),net=require('node:net'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'billing-clean-install-'));
const password=crypto.randomBytes(18).toString('hex');
let child,log='';
async function main(){
  for(const entry of ['app-customer.js','settings.json','package.json','version.txt','config','services','routes','middleware','views','locales','public','scripts']){
    fs.cpSync(path.join(root,entry),path.join(temp,entry),{recursive:true,filter:file=>!/(^|[\\/])(?:uploads|downloads|node_modules)([\\/]|$)/.test(path.relative(root,file))});
  }
  fs.symlinkSync(path.join(root,'node_modules'),path.join(temp,'node_modules'),process.platform==='win32'?'junction':'dir');
  const server=net.createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));
  const env={...process.env,NODE_ENV:'production',BILLING_SETUP_ADMIN_USERNAME:'installcheck',BILLING_SETUP_ADMIN_PASSWORD:password,
    BILLING_SETUP_PORT:String(port),BILLING_SETUP_HOST:'127.0.0.1',BILLING_SETUP_URL:`http://127.0.0.1:${port}`,
    BILLING_DB_PATH:path.join(temp,'database','billing.db'),BILLING_BACKGROUND_WORKER:'0',BILLING_WHATSAPP_WORKER:'0',BILLING_NOTIFICATION_WORKER:'0',
    BILLING_MONITORING_WORKER:'0',BILLING_SERVICE_WORKER:'0',BILLING_DISABLE_NOTIFICATIONS:'1',BILLING_SKIP_MIGRATION_BACKUP:'1'};
  const before=spawnSync(process.execPath,['scripts/start-installed.js'],{cwd:temp,env,encoding:'utf8'});
  assert.notEqual(before.status,0,'Aplikasi harus menolak start sebelum setup');
  for(const bad of [
    {BILLING_SETUP_ADMIN_USERNAME:'../invalid'}, {BILLING_SETUP_ADMIN_PASSWORD:'short'},
    {BILLING_SETUP_PORT:'not-a-port'}, {BILLING_SETUP_URL:'file:///tmp/invalid'}, {BILLING_SETUP_HOST:'host.invalid'}
  ]){
    const rejected=spawnSync(process.execPath,['scripts/setup-install.js','--non-interactive'],{cwd:temp,env:{...env,...bad},encoding:'utf8'});
    assert.notEqual(rejected.status,0,'Input setup tidak valid harus ditolak');
    assert(!fs.existsSync(path.join(temp,'settings.local.json')),'Validasi gagal tidak boleh meninggalkan konfigurasi');
  }
  const setup=spawnSync(process.execPath,['scripts/setup-install.js','--non-interactive'],{cwd:temp,env,encoding:'utf8'});
  assert.equal(setup.status,0,setup.stderr);
  const privateFile=path.join(temp,'settings.local.json'),content=fs.readFileSync(privateFile,'utf8');
  assert(!content.includes(password),'Password harus berupa hash');
  if(process.platform!=='win32')assert.equal(fs.statSync(privateFile).mode&0o777,0o600);
  const doctor=spawnSync(process.execPath,['scripts/install-doctor.js'],{cwd:temp,env,encoding:'utf8'});
  assert.equal(doctor.status,0,doctor.stderr);
  const retry=spawnSync(process.execPath,['scripts/setup-install.js','--non-interactive'],{cwd:temp,env,encoding:'utf8'});
  assert.notEqual(retry.status,0,'Setup tidak boleh menimpa konfigurasi');assert.equal(fs.readFileSync(privateFile,'utf8'),content);
  // Exercise the patched Telegram transport against localhost only, without a real bot token.
  const TelegramBot=require('node-telegram-bot-api'),http=require('node:http'),requests=[];
  assert.equal(typeof TelegramBot,'function','SDK Telegram harus mendukung API yang dipakai aplikasi');
  const mock=http.createServer((req,res)=>{let body='';req.on('data',b=>{body+=b.toString('latin1');});req.on('end',()=>{requests.push({url:req.url,type:req.headers['content-type'],body});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,result:{message_id:1,chat:{id:123}}}));});});
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  try{
    const bot=new TelegramBot('12345:TEST',{polling:false,baseApiUrl:'http://127.0.0.1:'+mock.address().port});
    assert.equal((await bot.sendMessage(123,'fixture-only')).message_id,1);
    assert.equal((await bot.sendPhoto(123,Buffer.from('fixture'),{}, {filename:'fixture.txt',contentType:'text/plain'})).message_id,1);
    assert(requests[0].body.includes('fixture-only'));assert.match(requests[1].type,/multipart\/form-data/);
  }finally{await new Promise(resolve=>mock.close(resolve));}
  const base=`http://127.0.0.1:${port}`;
  async function boot(){
    child=spawn(process.execPath,['scripts/start-installed.js'],{cwd:temp,env,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>{log=(log+b).slice(-35000);});child.stderr.on('data',b=>{log=(log+b).slice(-35000);});
    const until=Date.now()+45000;
    while(Date.now()<until){if(child.exitCode!==null)throw Error('Aplikasi berhenti: '+log);try{const r=await fetch(base+'/health',{signal:AbortSignal.timeout(1500)});if(r.ok&& (await r.json()).status==='ok')return;}catch{}await new Promise(r=>setTimeout(r,250));}
    throw Error('Health check timeout: '+log);
  }
  async function stop(){if(child&&child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}child=null;}
  await boot();
  for(const route of ['/admin/login','/customer/login','/tech/login','/agent/login','/collector/login','/sales/login','/unduh']){
    const r=await fetch(base+route,{signal:AbortSignal.timeout(8000)});assert.equal(r.status,200,route+' harus HTTP 200');
    const html=await r.text();assert(html.includes('<html'),route+' harus berisi HTML');
    if(route==='/unduh')assert(!/https:\/\/(?:pay\.|billing\.)?sickas\.web\.id/.test(html),'Unduhan tidak boleh mengarah ke server produksi asal');
  }
  let cookies={};
  async function request(route,options={}){
    const r=await fetch(base+route,{...options,redirect:'manual',headers:{...options.headers,Cookie:Object.entries(cookies).map(([k,v])=>k+'='+v).join('; ')}});
    for(const line of r.headers.getSetCookie()){const pair=line.split(';')[0],index=pair.indexOf('=');cookies[pair.slice(0,index)]=pair.slice(index+1);}
    return r;
  }
  async function login(username,pw){
    const page=await request('/admin/login'),html=await page.text();
    const token=html.match(/name="csrf-token"[^>]*content="([^"]+)"/)?.[1];assert(token,'Token CSRF halaman login harus tersedia');
    return request('/admin/login',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({username,password:pw,_csrf:token}).toString()});
  }
  const rejectedCsrf=await request('/admin/login',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'username=invalid&password=invalid&_csrf=invalid'});
  assert.equal(rejectedCsrf.status,403,'POST dengan token CSRF salah harus ditolak');
  await login('admin','admin123');
  let protectedPage=await request('/admin/');assert.equal(protectedPage.status,302,'Password bawaan tidak boleh mengakses admin');
  assert.match(protectedPage.headers.get('location'),/\/admin\/login/);
  cookies={};const signedIn=await login('installcheck',password);assert.equal(signedIn.status,302,'Login admin baru harus berhasil');
  protectedPage=await request('/admin/');assert.equal(protectedPage.status,200,'Dashboard admin harus terbuka');await protectedPage.text();
  await stop();
  const D=require('better-sqlite3');
  function inspect(){const db=new D(env.BILLING_DB_PATH,{readonly:true});try{assert.equal(db.pragma('integrity_check',{simple:true}),'ok');for(const t of ['customers','routers','invoices'])assert.equal(db.prepare('select count(*) n from '+t).get().n,0,'Instalasi harus kosong: '+t);return db.prepare("select count(*) n from sqlite_master where type='table'").get().n;}finally{db.close();}}
  const tables=inspect();await boot();await stop();assert.equal(inspect(),tables,'Restart/migrasi tidak boleh menambah skema berulang');
  console.log('PASS fresh install: validasi setup, hash/izin privat, konfigurasi tidak tertimpa, Telegram lokal (teks/media), SQLite kosong, 7 halaman, login+CSRF, password bawaan ditolak, health dan restart/migrasi.');
}
main().catch(e=>{console.error(e.stack||e.message);process.exitCode=1;}).finally(async()=>{
  if(child&&child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await exited;}
  // Only this dedicated temporary fixture is removed, never a production path.
  fs.rmSync(temp,{recursive:true,force:true});
});
