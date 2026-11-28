(() => {
  'use strict';
  const shell = document.querySelector('.boost-shell');
  if (!shell) return;
  window.addEventListener('pageshow',event=>{if(event.persisted && shell.dataset.currentId)location.reload();});
  const form = shell.querySelector('[data-boost-form]');
  if (form) {
    const button = form.querySelector('[data-pay-button]');
    const label = form.querySelector('[data-pay-label]');
    const spinner = form.querySelector('.button-spinner');
    const feedback = form.querySelector('[data-submit-feedback]');
    const reset = () => {
      form.classList.remove('is-submitting');
      form.removeAttribute('aria-busy');
      if (button) button.disabled = false;
      if (label) label.textContent = 'Bayar dengan QRIS';
      if (spinner) spinner.hidden = true;
      if (feedback) feedback.hidden = true;
    };
    form.addEventListener('submit', event => {
      if (form.classList.contains('is-submitting')) { event.preventDefault(); return; }
      form.classList.add('is-submitting');
      form.setAttribute('aria-busy','true');
      if (button) button.disabled = true;
      if (label) label.textContent = 'Menyiapkan QRIS…';
      if (spinner) spinner.hidden = false;
      if (feedback) feedback.hidden = false;
    });
    window.addEventListener('pageshow',reset);
  }
  const image = shell.querySelector('[data-qr-image]');
  let expired = false;
  if (image) {
    const frame = shell.querySelector('[data-qr-frame]');
    const loading = shell.querySelector('[data-qr-loading]');
    const error = shell.querySelector('[data-qr-error]');
    const retry = shell.querySelector('[data-qr-retry]');
    let timeout;
    const failed = () => {
      clearTimeout(timeout);
      frame.setAttribute('aria-busy','false');
      image.hidden = true;
      loading.hidden = true;
      error.hidden = false;
    };
    image.addEventListener('load',() => {
      clearTimeout(timeout);
      if (expired) return;
      if (!image.naturalWidth) return failed();
      frame.setAttribute('aria-busy','false');
      loading.hidden = true;
      error.hidden = true;
      image.hidden = false;
    });
    image.addEventListener('error',failed);
    const load = () => {
      if (expired) return;
      clearTimeout(timeout);
      frame.setAttribute('aria-busy','true');
      image.hidden = true;
      loading.hidden = false;
      error.hidden = true;
      timeout = setTimeout(failed,20000);
      image.src = image.dataset.qrUrl+'?t='+Date.now();
    };
    retry.addEventListener('click',load);
    load();
  }
  const cancelForm = shell.querySelector('[data-boost-cancel-form]');
  cancelForm?.addEventListener('submit',event => {
    const button = cancelForm.querySelector('button');
    if (button.disabled) { event.preventDefault(); return; }
    button.disabled = true;
    button.textContent = 'Membatalkan…';
  });
  const expiry = shell.querySelector('[data-boost-expiry]');
  if (expiry) {
    const raw = expiry.dataset.boostExpiry;
    const end = Date.parse(raw.includes('T') ? raw : raw.replace(' ','T')+'Z');
    const updateExpiry = () => {
      const remaining = Math.max(0,Math.ceil((end-Date.now())/1000));
      if (!Number.isFinite(remaining)) return;
      expiry.textContent = remaining ? `Sisa waktu ${Math.floor(remaining/60)}:${String(remaining%60).padStart(2,'0')}` : 'QRIS kedaluwarsa';
      if (remaining || expired) return;
      expired = true;
      const frame = shell.querySelector('[data-qr-frame]');
      if (frame) frame.hidden = true;
      shell.querySelector('[data-boost-cancel]').hidden = true;
      shell.querySelector('[data-boost-expired]').hidden = false;
      fetch('/customer/speed-boost/status',{cache:'no-store'}).then(r=>r.ok?r.json():null).then(s=>{
        if (s && (String(s.id || '')!==shell.dataset.currentId || s.status!=='pending')) location.reload();
      }).catch(()=>{});
    };
    updateExpiry();
    const expiryTimer = setInterval(updateExpiry,1000);
    window.addEventListener('pagehide',()=>clearInterval(expiryTimer),{once:true});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)updateExpiry();});
  }
  if (!shell.dataset.currentId || ['review','late_paid'].includes(shell.dataset.currentStatus)) return;
  let checking = false;
  const timer = setInterval(async () => {
    if (document.hidden || checking) return;
    checking = true;
    try {
      const response = await fetch('/customer/speed-boost/status',{cache:'no-store'});
      if (response.status === 401) { clearInterval(timer); return; }
      if (!response.ok) return;
      const state = await response.json();
      if (String(state.id || '') !== shell.dataset.currentId || state.status !== shell.dataset.currentStatus) location.reload();
    } catch (_) {} finally { checking = false; }
  },15000);
})();
