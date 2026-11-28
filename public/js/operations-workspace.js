document.querySelectorAll('form[data-confirm-payment]').forEach(form=>form.addEventListener('submit',event=>{
  if(!window.confirm('Sudah cocok dengan mutasi rekening dan nominal dana masuk? Pembayaran akan dicatat lunas.'))event.preventDefault();
}));
document.querySelectorAll('.ow-page form[method="POST"]').forEach(form=>form.addEventListener('submit',event=>{
  if(event.defaultPrevented)return;
  if(form.dataset.saving==='1'){event.preventDefault();return;}
  form.dataset.saving='1';form.querySelectorAll('button[type="submit"]').forEach(button=>{button.disabled=true;button.textContent='Menyimpan…';});
}));
