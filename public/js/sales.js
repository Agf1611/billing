(() => {
  const pinButton = document.querySelector('[data-toggle-pin]');
  pinButton?.addEventListener('click', () => {
    const input = document.getElementById('pin');
    input.type = input.type === 'password' ? 'text' : 'password';
    pinButton.setAttribute('aria-label', input.type === 'password' ? 'Tampilkan PIN' : 'Sembunyikan PIN');
  });
  const themeButtons = document.querySelectorAll('[data-theme-toggle]');
  const updateThemeIcons = () => themeButtons.forEach(button => {
    const icon=button.querySelector('i');
    if(icon)icon.className=document.documentElement.dataset.theme==='dark'?'bi bi-sun':'bi bi-moon-stars';
  });
  themeButtons.forEach(button => button.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('sales-theme', next); } catch (_) {}
    updateThemeIcons();
  }));
  updateThemeIcons();
  const indicator = document.querySelector('[data-connection]');
  const updateConnection = () => {
    if (!indicator) return;
    indicator.textContent = navigator.onLine ? 'Online' : 'Offline';
    indicator.classList.toggle('is-offline', !navigator.onLine);
  };
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  updateConnection();
  const shell=document.querySelector('.sales-shell');
  document.querySelectorAll('a[href^="/sales"]').forEach(link=>link.addEventListener('click',event=>{
    if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||link.target==='_blank')return;
    shell?.classList.add('is-navigating');
  }));
  window.addEventListener('pageshow',()=>shell?.classList.remove('is-navigating'));
  const confirmDialog=document.getElementById('salesConfirmDialog');
  let pendingDiscard=null;
  document.querySelectorAll('[data-confirm-discard]').forEach(form=>form.addEventListener('submit',event=>{
    event.preventDefault();pendingDiscard=form;confirmDialog?.showModal();
  }));
  confirmDialog?.querySelector('[data-confirm-cancel]')?.addEventListener('click',()=>{pendingDiscard=null;confirmDialog.close();});
  confirmDialog?.querySelector('[data-confirm-accept]')?.addEventListener('click',()=>{
    if(!pendingDiscard)return;const form=pendingDiscard;pendingDiscard=null;confirmDialog.close();HTMLFormElement.prototype.submit.call(form);
  });
  document.querySelectorAll('[data-submit-lock]').forEach(form => form.addEventListener('submit', async event => {
    if (!navigator.onLine) { event.preventDefault(); showFormMessage(form,'Sedang offline. Hubungkan internet lalu coba lagi.'); return; }
    if (!form.reportValidity()) return;
    if (!confirm('Kirim calon pelanggan ini ke admin?')) { event.preventDefault(); return; }
    const button = form.querySelector('[type=submit]');
    if (button?.disabled) { event.preventDefault(); return; }
    if (button) { button.disabled = true; button.textContent = 'Mengirim...'; }
    if (!window.fetch || !window.FormData || !window.URLSearchParams) return;
    event.preventDefault();
    try {
      const response = await fetch(form.action, {method:'POST',body:new URLSearchParams(new FormData(form)),
        credentials:'same-origin',headers:{Accept:'application/json'}});
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.message || 'Prospek gagal dikirim.');
      window.location.assign(result.redirectUrl || '/sales/prospects');
    } catch (error) {
      showFormMessage(form,error.message || 'Koneksi terputus. Coba lagi.');
      if (button) { button.disabled = false; button.textContent = 'Kirim Prospek'; }
    }
  }));
  function showFormMessage(form,text) {
    let message = form.querySelector('[data-form-message]');
    if (!message) { message=document.createElement('div'); message.className='sales-alert is-error';
      message.setAttribute('role','alert');message.dataset.formMessage='';form.prepend(message); }
    message.textContent=text;
    message.scrollIntoView({block:'nearest'});
  }
  window.addEventListener('pageshow', () => document.querySelectorAll('[data-submit-lock] [type=submit]').forEach(button => {
    button.disabled = false; button.textContent = 'Kirim Prospek';
  }));
  let installEvent = null;
  const installButton = document.querySelector('[data-install]');
  window.addEventListener('beforeinstallprompt', event => {
    if (!installButton) return;
    event.preventDefault(); installEvent = event; installButton.hidden = false;
  });
  installButton?.addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt(); await installEvent.userChoice; installEvent = null; installButton.hidden = true;
  });
  document.querySelectorAll('[data-capture-collection-location]').forEach(button => button.addEventListener('click', () => {
    const form=button.closest('form');
    if(!navigator.geolocation){alert('GPS tidak tersedia pada perangkat ini.');return;}
    button.disabled=true;button.innerHTML='<i class="bi bi-arrow-repeat"></i> Mengambil lokasi…';
    navigator.geolocation.getCurrentPosition(position=>{
      form.querySelector('[name="latitude"]').value=position.coords.latitude;
      form.querySelector('[name="longitude"]').value=position.coords.longitude;
      form.querySelector('[name="accuracy_m"]').value=position.coords.accuracy||'';
      button.innerHTML='<i class="bi bi-check2-circle"></i> Lokasi tersimpan';button.disabled=false;
    },()=>{button.innerHTML='<i class="bi bi-crosshair"></i> Ambil lokasi';button.disabled=false;alert('Lokasi belum dapat diambil. Pastikan izin GPS aktif.');},{enableHighAccuracy:true,timeout:12000,maximumAge:30000});
  }));
  document.querySelectorAll('[data-visit-result]').forEach(select=>{
    const form=select.closest('form'),field=form?.querySelector('[data-promise-field]'),input=field?.querySelector('input');
    const refresh=()=>{const show=select.value==='promise';if(field)field.hidden=!show;if(input)input.required=show;};
    select.addEventListener('change',refresh);refresh();
  });
  const settlementChecks=[...document.querySelectorAll('[data-settlement-amount]')];
  const settlementTotal=document.querySelector('[data-settlement-total]');
  const settlementSubmit=document.querySelector('[data-settlement-submit]');
  const refreshSettlement=()=>{const selected=settlementChecks.filter(item=>item.checked);const amount=selected.reduce((sum,item)=>sum+Number(item.dataset.settlementAmount||0),0);if(settlementTotal)settlementTotal.textContent='Rp '+amount.toLocaleString('id-ID');if(settlementSubmit)settlementSubmit.disabled=!selected.length;};
  settlementChecks.forEach(item=>item.addEventListener('change',refreshSettlement));refreshSettlement();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  document.querySelector('form[action="/sales/logout"]')?.addEventListener('submit', event => {
    if (!window.OneSignalDeferred) return;
    event.preventDefault();
    const form = event.currentTarget;
    let finished = false;
    const send = () => { if (finished) return; finished = true; HTMLFormElement.prototype.submit.call(form); };
    const timeout = window.setTimeout(send, 1500);
    window.OneSignalDeferred.push(async OneSignal => {
      try { await OneSignal.logout(); } catch (_) {} finally { window.clearTimeout(timeout); send(); }
    });
  });
  if (window.salesPushAppId && window.salesExternalId) {
    window.OneSignalDeferred = window.OneSignalDeferred || [];
    window.OneSignalDeferred.push(async OneSignal => {
      try {
        await OneSignal.init({appId:window.salesPushAppId,notifyButton:{enable:false},
          serviceWorkerPath:'/OneSignalSDKWorker.js',serviceWorkerUpdaterPath:'/OneSignalSDKUpdaterWorker.js',
          serviceWorkerParam:{scope:'/'},autoResubscribe:true});
        await OneSignal.login(window.salesExternalId);
      } catch (error) { console.warn('Push Sales tidak tersedia:',error); }
    });
    const sdk = document.createElement('script');
    sdk.src = 'https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.page.js';
    sdk.defer = true;
    document.head.append(sdk);
  }
  document.querySelector('[data-enable-push]')?.addEventListener('click', () => {
    if (!window.OneSignalDeferred) { alert('Notifikasi push belum dikonfigurasi. Kotak masuk tetap tersedia.'); return; }
    window.OneSignalDeferred.push(async OneSignal => {
      try { await OneSignal.Notifications.requestPermission(); }
      catch (_) { alert('Izin notifikasi belum diberikan pada browser ini.'); }
    });
  });
})();
