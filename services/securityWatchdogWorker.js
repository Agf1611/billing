'use strict';
let timer, running=false;
function start({startDelayMs=45000,intervalMs=60000}={}) {
  if(timer)return;
  async function tick() {
    if(running)return;running=true;
    const watch=require('./securityWatchdogService').getWatchdog();
    try {
      watch.prune();
      const mt=require('./mikrotikService');
      for(const router of mt.getAllRouters().filter(r=>Number(r.is_active)!==0).slice(0,20)) {
        if(require('./securityWatchdogRouterService').getRouterProtection().policy(router.id)?.mode==='external'){watch.externalSource('router:'+router.id);continue;}
        try {watch.ingestRouter(router.id,await mt.getSecurityLoginLogs(router.id));}
        catch {watch.failedSource('router:'+Number(router.id));}
      }
      await require('./securityWatchdogRouterService').getRouterProtection().run();
      await watch.deliver();
    } catch {require('../config/logger').logger.warn('[Security] Pemantauan belum selesai; periksa sumber pada dashboard.');}
    finally {running=false;timer=setTimeout(tick,Math.max(30000,intervalMs));timer.unref();}
  }
  timer=setTimeout(tick,Math.max(1000,startDelayMs));timer.unref();
}
module.exports={start};
