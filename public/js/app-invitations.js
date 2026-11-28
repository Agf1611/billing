(() => {
 const form=document.getElementById('invitationForm');if(!form)return;
 const summary=document.querySelector('[data-invitation-selection]'),submit=document.querySelector('[data-invitation-submit]'),consent=document.querySelector('[name="consent"][form="invitationForm"]');
 if(!submit)return;
 const choices=[...form.querySelectorAll('input[name="customerIds"]:not(:disabled)')];
 function update(){const count=choices.filter(input=>input.checked).length;if(summary)summary.textContent=count+' pelanggan dipilih · maksimal 5';choices.forEach(input=>{input.disabled=count>=5&&!input.checked;});if(submit)submit.disabled=count<1||count>5||!consent?.checked;}
 form.addEventListener('change',update);consent?.addEventListener('change',update);window.addEventListener('pageshow',update);
 form.addEventListener('submit',event=>{const count=choices.filter(input=>input.checked).length;if(count<1||count>5||!consent?.checked){event.preventDefault();if(summary)summary.textContent='Pilih 1–5 pelanggan dan konfirmasi persetujuannya.';return;}if(submit){submit.disabled=true;submit.textContent='Menjadwalkan…';}});update();
})();
