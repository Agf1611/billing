(() => {
  'use strict';
  document.querySelector('[data-registration-show-password]')?.addEventListener('click', event => {
    const password=document.querySelector('[data-registration-password]');password.hidden=!password.hidden;
    event.currentTarget.textContent=password.hidden?'Tampilkan':'Sembunyikan';event.currentTarget.setAttribute('aria-expanded',String(!password.hidden));
  });
  document.querySelectorAll('[data-registration-copy]').forEach(button => button.addEventListener('click', async () => {
    const status=document.querySelector('[data-registration-copy-status]');
    try {
      if(navigator.clipboard&&window.isSecureContext)await navigator.clipboard.writeText(button.dataset.registrationCopy);
      else {const text=document.createElement('textarea');text.value=button.dataset.registrationCopy;text.style.position='fixed';text.style.opacity='0';document.body.append(text);try{text.select();if(!document.execCommand('copy'))throw Error('copy');}finally{text.remove();}}
      status.textContent='Berhasil disalin.';
    } catch {status.textContent='Belum dapat menyalin. Tampilkan lalu pilih teks untuk menyalin manual.';}
  }));
})();
