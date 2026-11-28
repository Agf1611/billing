'use strict';
const crypto = require('crypto');
const net = require('net');
const WINDOW = 5 * 60000, COOLDOWN = 15 * 60000;
function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (ip.startsWith('::ffff:') && net.isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  return net.isIP(ip) ? ip.toLowerCase() : null;
}
// Parse only management login failures, never PPP, hotspot, RADIUS or arbitrary log instructions.
function routerFailure(row) {
  const topics = String(row.topics || '').split(',');
  if (!topics.includes('account')) return null;
  const match = /^login failure for user .{0,120} from (\S+) via (ssh|winbox|api|api-ssl|web|web-ssl|telnet|ftp)$/i.exec(String(row.message || ''));
  return match ? normalizeIp(match[1]) : null;
}
function createWatchdog({ db, now = Date.now, settings = () => ({}), queueWhatsapp, sendTelegram } = {}) {
  function prune() {
    const t = now();
    db.prepare('DELETE FROM security_watchdog_buckets WHERE minute<?').run(Math.floor((t-7*86400000)/60000));
    db.prepare('DELETE FROM security_watchdog_seen WHERE seen_at<?').run(t-3*86400000);
    db.prepare('DELETE FROM security_watchdog_deliveries WHERE incident_id IN (SELECT id FROM security_watchdog_incidents WHERE last_at<?)').run(t-30*86400000);
    db.prepare('DELETE FROM security_watchdog_incidents WHERE last_at<?').run(t-30*86400000);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='security_watchdog_blocks'").get())db.prepare('DELETE FROM security_watchdog_blocks WHERE created_at<? AND status!=?').run(t-30*86400000,'installed');
  }
  const record = db.transaction((source, address, kind='failure') => {
    const ip = normalizeIp(address);
    if (!ip || !/^(portal:(admin|tech|collector|agent|customer|sales)|router:\d+)$/.test(source) || !['failure','rate_limit'].includes(kind)) return null;
    const t = now(), minute = Math.floor(t/60000);
    db.prepare(`INSERT INTO security_watchdog_sources(source,checked_at,successful_at,state) VALUES(?,?,?,'ready') ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at,successful_at=excluded.successful_at,state='ready'`).run(source,t,t);
    db.prepare(`INSERT INTO security_watchdog_buckets(source,ip,minute,kind) VALUES(?,?,?,?) ON CONFLICT(source,ip,minute,kind) DO UPDATE SET count=MIN(count+1,10000)`).run(source,ip,minute,kind);
    const count = kind === 'rate_limit' ? 1 : db.prepare("SELECT COALESCE(SUM(count),0) n FROM security_watchdog_buckets WHERE source=? AND ip=? AND kind='failure' AND minute>=?").get(source,ip,Math.floor((t-WINDOW)/60000)).n;
    if (kind === 'failure' && count < 10) return null;
    const previous = db.prepare('SELECT * FROM security_watchdog_incidents WHERE source=? AND ip=? AND kind=? AND last_at>? ORDER BY id DESC LIMIT 1').get(source,ip,kind,t-COOLDOWN);
    if (previous) {
      db.prepare('UPDATE security_watchdog_incidents SET count=?,last_at=? WHERE id=?').run(kind==='failure'?count:previous.count+1,t,previous.id);
      return {id:previous.id,duplicate:true};
    }
    const id = Number(db.prepare('INSERT INTO security_watchdog_incidents(source,ip,kind,count,first_at,last_at) VALUES(?,?,?,?,?,?)').run(source,ip,kind,count,t,t).lastInsertRowid);
    for (const channel of ['whatsapp','telegram']) db.prepare('INSERT INTO security_watchdog_deliveries(incident_id,channel) VALUES(?,?)').run(id,channel);
    return {id,duplicate:false};
  });
  function ingestRouter(routerId, rows) {
    const id = Number(routerId); if (!Number.isSafeInteger(id) || id<1 || !Array.isArray(rows)) throw Error('invalid-router-log');
    const source = 'router:'+id, t = now();
    return db.transaction(() => {
      const previous = db.prepare('SELECT * FROM security_watchdog_sources WHERE source=?').get(source);
      // New/reconnected monitoring starts with a baseline. Historical logs are not a new attack.
      const baseline = !previous?.baseline_at || !previous.successful_at || t-previous.successful_at>WINDOW;
      let failures=0;
      for(const row of rows.slice(-2000)) {
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify([row['.id']||row.id,row.time,row.topics,row.message])).digest('hex');
        const added = db.prepare('INSERT OR IGNORE INTO security_watchdog_seen(source,fingerprint,seen_at) VALUES(?,?,?)').run(source,fingerprint,t).changes;
        if(added && !baseline) {const ip=routerFailure(row);if(ip){record(source,ip);failures++;}}
      }
      db.prepare(`INSERT INTO security_watchdog_sources(source,checked_at,successful_at,state,baseline_at) VALUES(?,?,?,'ready',?) ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at,successful_at=excluded.successful_at,state='ready',baseline_at=COALESCE(baseline_at,excluded.baseline_at)`).run(source,t,t,t);
      db.prepare('DELETE FROM security_watchdog_seen WHERE source=? AND fingerprint NOT IN (SELECT fingerprint FROM security_watchdog_seen WHERE source=? ORDER BY seen_at DESC,rowid DESC LIMIT 4000)').run(source,source);
      return {baseline,failures};
    })();
  }
  function failedSource(source) {
    if(!/^router:\d+$/.test(source))return;
    db.prepare(`INSERT INTO security_watchdog_sources(source,checked_at,state) VALUES(?,?,'unavailable') ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at,state='unavailable'`).run(source,now());
  }
  function externalSource(source) {
    if(!/^router:\d+$/.test(source))return;
    db.prepare(`INSERT INTO security_watchdog_sources(source,checked_at,state) VALUES(?,?,'external') ON CONFLICT(source) DO UPDATE SET checked_at=excluded.checked_at,state='external'`).run(source,now());
  }
  const message = row => {
    let block;try{block=db.prepare('SELECT status FROM security_watchdog_blocks WHERE incident_id=? ORDER BY id DESC LIMIT 1').get(row.incident_id);}catch{}
    const action=block?.status==='installed'?'Aturan blokir port pengelolaan terverifikasi, maksimal 10 menit.':block?.status==='protected'?'IP dikecualikan dari blokir otomatis.':block?.status==='failed'?'Pemasangan blokir gagal; perlu pemeriksaan.':'Tidak ada bukti blokir firewall untuk kejadian ini.';
    return `PERINGATAN KEAMANAN BILLING ${String(settings().port||global.appSettings?.port||process.env.PORT||'lokal')}\n${row.source}\nIP: ${row.ip}\n${row.kind==='rate_limit'?'Batas percobaan login tercapai; permintaan login ditolak sementara oleh pembatas yang sudah ada.':'Sedikitnya '+row.count+' percobaan login gagal dalam sekitar 5 menit. Perlu pemeriksaan.'}\n${action}\nPeriksa dashboard Keamanan.`;
  };
  let delivering=false;
  async function deliver() {
    if(delivering)return;delivering=true;
    try {
      const s=settings();
      for(const row of db.prepare(`SELECT d.*,i.source,i.ip,i.kind,i.count FROM security_watchdog_deliveries d JOIN security_watchdog_incidents i ON i.id=d.incident_id WHERE d.status='pending' AND d.next_at<=? ORDER BY d.id LIMIT 5`).all(now())) {
        let status='unconfigured',jobs=[];
        try {
          if(row.channel==='whatsapp' && s.whatsapp_enabled && queueWhatsapp) {
            const phones=[...new Set(String(s.whatsapp_admin_numbers||'').split(/[,;\s]+/).map(p=>p.replace(/\D/g,'')).filter(p=>p.length>=8&&p.length<=16))].slice(0,10);
            jobs=phones.map(phone=>queueWhatsapp(phone,message(row),{dedupeKey:`security:${row.incident_id}:${phone}`,priority:10})).filter(Boolean).map(job=>Number(job.id));
            if(jobs.length)status='queued';
          } else if(row.channel==='telegram' && s.telegram_enabled && s.telegram_bot_token && sendTelegram) {
            const target=String(s.telegram_admin_group_id||s.telegram_admin_id||'').trim();
            if(/^-?\d+$/.test(target)){await sendTelegram(target,message(row));status='sent';}
          }
        } catch {status=row.attempts>=2?'failed':'pending';}
        db.prepare('UPDATE security_watchdog_deliveries SET status=?,attempts=attempts+1,next_at=?,job_ids=?,updated_at=? WHERE id=?').run(status,now()+60000,JSON.stringify(jobs),now(),row.id);
      }
    } finally {delivering=false;}
  }
  function status() {
    const t=now();
    const incidents=db.prepare('SELECT * FROM security_watchdog_incidents ORDER BY id DESC LIMIT 30').all();
    for(const row of incidents) {
      row.deliveries=db.prepare('SELECT channel,status,job_ids FROM security_watchdog_deliveries WHERE incident_id=?').all(row.id).map(d=>{
        if(d.channel==='whatsapp' && d.status==='queued') {
          const ids=JSON.parse(d.job_ids);const states=ids.map(id=>db.prepare('SELECT status FROM notification_jobs WHERE id=?').get(id)?.status);
          d.status=states.length&&states.every(s=>['sent','completed'].includes(s))?'sent':states.some(s=>s==='failed')?'failed':states.some(s=>s==='discarded')?'discarded':states.some(s=>!s)?'unavailable':'queued';
        }
        return {channel:d.channel,status:d.status};
      });
    }
    const sources=db.prepare('SELECT * FROM security_watchdog_sources ORDER BY source').all().map(s=>({...s,stale:!s.successful_at||t-s.successful_at>180000}));
    const protectionSchema=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='security_watchdog_policies'").get());
    const policies=protectionSchema?db.prepare('SELECT router_id,mode,owner,ports,verified_at,last_state FROM security_watchdog_policies ORDER BY router_id').all().map(p=>({...p,stale:!p.verified_at||t-p.verified_at>180000})):[];
    const blocks=protectionSchema?db.prepare('SELECT * FROM security_watchdog_blocks ORDER BY id DESC LIMIT 30').all().map(b=>({...b,needsVerification:b.status==='installed'&&b.expires_at<=t})):[];
    const routerBlocking=policies.some(p=>p.mode==='protect');
    return {at:t,mode:routerBlocking?'protect':'observe',routerBlocking,portalProtection:'existing-rate-limiter',retentionDays:30,sources,incidents,policies,blocks,
      summary:{incidents24h:db.prepare('SELECT COUNT(*) n FROM security_watchdog_incidents WHERE last_at>=?').get(t-86400000).n,unreviewed:db.prepare('SELECT COUNT(*) n FROM security_watchdog_incidents WHERE acknowledged_at IS NULL').get().n}};
  }
  function acknowledge(id,actor) {
    const result=db.prepare('UPDATE security_watchdog_incidents SET acknowledged_at=?,acknowledged_by=? WHERE id=? AND acknowledged_at IS NULL').run(now(),String(actor||'admin').slice(0,100),Number(id));
    return {changed:result.changes===1};
  }
  return {record,ingestRouter,failedSource,externalSource,deliver,status,acknowledge,prune};
}
let instance;
function getWatchdog() {
  if(!instance)instance=createWatchdog({db:require('../config/database'),settings:()=>require('../config/settingsManager').getSettingsWithCache(),queueWhatsapp:(...args)=>require('./notificationQueueService').enqueueWhatsappText(...args),sendTelegram:(target,text)=>require('./telegramBot').sendSecurityAlert(target,text)});
  return instance;
}
// Login availability must not depend on monitoring availability.
function recordLogin(req,kind='failure') {
  try {const scope=/^\/(admin|tech|collector|agent|customer|sales)\/login(?:-otp)?(?:\?|$)/.exec(req.originalUrl||'');if(scope)getWatchdog().record('portal:'+scope[1],req.ip,kind);}catch {require('../config/logger').logger.warn('[Security] Pencatatan login tidak tersedia.');}
}
module.exports={createWatchdog,getWatchdog,recordLogin,normalizeIp,routerFailure};
