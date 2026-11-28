(function () {
  'use strict';
  var gate = document.getElementById('wifiConnectionGate');
  var controls = document.getElementById('wifiConnectedControls');
  if (!gate || !controls) return;
  var busy = null, expiresAt = 0, locked = false, unavailable = false, timer, retryTimer, pendingChecks = 0, failures = 0;
  var title = gate.querySelector('[data-wifi-title]');
  var text = gate.querySelector('[data-wifi-message]');
  var retry = gate.querySelector('[data-wifi-retry]');
  function ready() { return !locked && expiresAt > Date.now(); }
  function paint(mode, message) {
    var connected = mode === 'ready' && ready();
    controls.disabled = !connected;
    controls.hidden = !connected;
    gate.hidden = connected;
    gate.dataset.state = mode;
    gate.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');
    title.textContent = mode === 'loading' ? 'Menyiapkan pengaturan WiFi' : mode === 'unavailable' ? 'Pengaturan WiFi belum tersedia' : 'Menunggu respons modem';
    text.textContent = message || 'Mohon tunggu. Pengaturan akan terbuka setelah modem merespons.';
    retry.hidden = mode === 'loading';
    retry.disabled = mode === 'loading';
  }
  function setLocked(value) { locked = value === true; if (locked) { clearTimeout(retryTimer); expiresAt = 0; paint('error', 'Pengaturan WiFi belum tersedia saat layanan tidak aktif. Hubungi admin untuk bantuan.'); } }
  function open(force, checkOnly) {
    clearTimeout(retryTimer);
    if (force === true) pendingChecks = 0;
    if (force === true) expiresAt = 0;
    if (busy) return busy;
    if (ready()) { paint('ready'); return Promise.resolve(true); }
    if (locked) { setLocked(true); return Promise.resolve(false); }
    if (unavailable) return Promise.resolve(false);
    paint('loading');
    busy = (async function () {
      var controller = new AbortController();
      var timeout = setTimeout(function () { controller.abort(); }, 60000);
      try {
        var token = document.querySelector('meta[name="csrf-token"]')?.content;
        var response, payload;
        for (var attempt = 0; attempt < 3; attempt++) {
          response = await fetch('/customer/wifi-connection', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
            headers: {'accept':'application/json', 'content-type':'application/x-www-form-urlencoded', 'x-requested-with':'XMLHttpRequest', ...(token ? {'x-csrf-token':token} : {})},
            body: attempt || checkOnly === true ? 'checkOnly=1' : ''
          });
          payload = await response.json();
          if (response.status === 401) { window.location.href = '/customer/login'; return false; }
          if (response.status === 403) { setLocked(true); return false; }
          if (response.status !== 202 || !payload.pending) break;
          if (attempt < 2) await new Promise(function (resolve) { setTimeout(resolve, 2000); });
        }
        if (payload.pending) {
          expiresAt = 0; paint('pending', payload.message);
          // Follow the startup probe even while the customer is still on the home screen.
          // ponytail: bounded startup follow-up; one stale read recovery after 90s, then manual retry.
          if (++pendingChecks <= 8) retryTimer = setTimeout(function () {
            if (document.visibilityState === 'visible') open(false, pendingChecks !== 6);
          }, 15000);
          return false;
        }
        if (payload.unavailable === true) {
          unavailable = true; expiresAt = 0;
          paint('unavailable', payload.message);
          return false;
        }
        if (!response.ok || !payload.connected || !Number.isFinite(Number(payload.expiresAt))) throw new Error(payload.message || 'Koneksi modem belum dapat diperiksa. Coba lagi nanti atau hubungi admin.');
        expiresAt = Number.isFinite(Number(payload.serverNow))
          ? Date.now() + Math.max(0, Math.min(300000, Number(payload.expiresAt) - Number(payload.serverNow)))
          : Number(payload.expiresAt);
        window.CustomerWifiBands?.setNetworks(payload.networks || []);
        if (payload.state && typeof window.renderRouterStatusState === 'function') window.renderRouterStatusState(payload.state);
        paint('ready');
        failures = 0;
        clearTimeout(timer);
        timer = setTimeout(function () {
          expiresAt = 0;
          paint('pending', 'Pengaturan akan diperiksa otomatis saat dibuka.');
          if (document.visibilityState === 'visible' && gate.getClientRects().length) open();
        }, Math.max(0, expiresAt - Date.now()));
        return ready();
      } catch (error) {
        expiresAt = 0;
        paint('pending', error.name === 'AbortError' ? 'Modem belum merespons. Pemeriksaan akan dicoba kembali otomatis.' : error.message);
        if (++failures <= 2) retryTimer = setTimeout(function () {
          if (document.visibilityState === 'visible') open();
        }, failures * 15000);
        return false;
      } finally { clearTimeout(timeout); busy = null; }
    }());
    return busy;
  }
  retry.addEventListener('click', function () { unavailable = false; failures = 0; pendingChecks = 0; open(); });
  window.CustomerWifiConnection = {open:open, ready:ready, setLocked:setLocked};
  paint('loading');
  function resume() {
    if (document.visibilityState === 'visible' && !ready() && !unavailable && !locked) open();
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', resume, {once:true});
  else resume();
}());
