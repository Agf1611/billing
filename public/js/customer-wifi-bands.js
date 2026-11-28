(function(){
  'use strict';
  var editor=document.getElementById('wifiBandEditor');if(!editor)return;
  var options=document.getElementById('wifiBandOptions'),nameForm=document.getElementById('wifiBandNameForm'),passwordForm=document.getElementById('wifiBandPasswordForm'),feedback=document.getElementById('wifiBandFeedback');
  var networks=[],selected=null,busy=false;
  var savedButton=document.getElementById('wifiSavedPasswordToggle'),savedOutput=document.getElementById('wifiSavedPassword'),savedInfo=document.getElementById('wifiSavedPasswordInfo'),savedRequest=0;
  function hideSavedPassword(){savedRequest++;savedOutput.textContent='';savedOutput.hidden=true;savedInfo.textContent='';savedButton.disabled=false;savedButton.textContent='Lihat sandi terakhir';savedButton.setAttribute('aria-expanded','false');}
  savedButton.addEventListener('click',async function(){
    if(!savedOutput.hidden){hideSavedPassword();return;}if(!selected)return;
    var id=selected.id,request=++savedRequest;savedButton.disabled=true;savedInfo.textContent='Memeriksa sandi tersimpan…';
    try{var response=await fetch('/customer/wifi/last-password?network='+encodeURIComponent(id),{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'}});var result=await response.json();
      if(request!==savedRequest||selected?.id!==id||document.hidden)return;
      if(response.status===401){window.location.href='/customer/login';return;}
      savedInfo.textContent=result.message||'Sandi belum tersedia.';
      if(response.ok&&result.available){savedOutput.textContent=result.password;savedOutput.hidden=false;savedButton.textContent='Sembunyikan sandi';savedButton.setAttribute('aria-expanded','true');if(result.changedAt)savedInfo.textContent='Terakhir diubah: '+new Date(result.changedAt).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'})+' WIB. '+savedInfo.textContent;}
    }catch(_){if(request===savedRequest)savedInfo.textContent='Sandi belum dapat dimuat. Coba kembali.';}finally{if(request===savedRequest)savedButton.disabled=false;}
  });
  document.addEventListener('visibilitychange',function(){if(document.hidden)hideSavedPassword();});
  window.addEventListener('pagehide',hideSavedPassword);
  function message(text,tone){feedback.textContent=text;feedback.dataset.tone=tone||'';feedback.hidden=!text;}
  function choose(id){if(busy)return;hideSavedPassword();selected=networks.find(function(n){return n.id===id;});if(!selected)return;
    options.querySelectorAll('button').forEach(function(button){button.setAttribute('aria-pressed',String(button.dataset.network===id));});
    [nameForm,passwordForm].forEach(function(form){form.elements.wifi_network.value=id;});
    nameForm.elements.ssid.value=selected.ssid;passwordForm.reset();passwordForm.elements.wifi_network.value=id;
    editor.querySelectorAll('[data-selected-band]').forEach(function(el){el.textContent='· '+selected.label;});
    passwordForm.closest('details').hidden=!selected.canChangePassword;passwordForm.closest('details').open=false;
    document.getElementById('wifiBandHelp').textContent=(selected.band==='5'?'5 GHz cocok untuk kecepatan tinggi di dekat modem.':selected.band==='2.4'?'2,4 GHz memiliki jangkauan lebih luas.':'Band jaringan belum dilaporkan oleh modem.')+(selected.enabled?'':' Jaringan ini sedang dinonaktifkan di modem.');
    message('');
  }
  function setNetworks(list){if(busy)return;var draft={id:selected?.id,name:nameForm.elements.ssid.value,nameChanged:selected&&nameForm.elements.ssid.value!==selected.ssid,password:passwordForm.elements.password.value,confirm:passwordForm.elements.password_confirm.value,open:passwordForm.closest('details').open};networks=Array.isArray(list)?list:[];options.replaceChildren();networks.forEach(function(n){var button=document.createElement('button');button.type='button';button.className='wifi-band-option';button.dataset.network=n.id;button.setAttribute('aria-pressed','false');var title=document.createElement('strong'),subtitle=document.createElement('span');title.textContent=n.label;subtitle.textContent=n.ssid||'Belum diberi nama';button.append(title,subtitle);button.addEventListener('click',function(){choose(n.id);});options.append(button);});nameForm.hidden=!networks.length;passwordForm.closest('details').hidden=!networks.length;if(networks.length)choose(networks.some(function(n){return n.id===selected?.id;})?selected.id:networks[0].id);else {selected=null;message('Pengaturan WiFi belum tersedia pada modem ini. Hubungi admin untuk bantuan.','error');}if(selected&&selected.id===draft.id){if(draft.nameChanged)nameForm.elements.ssid.value=draft.name;passwordForm.elements.password.value=draft.password;passwordForm.elements.password_confirm.value=draft.confirm;passwordForm.closest('details').open=draft.open;}}
  async function submit(event){event.preventDefault();if(busy||!selected)return;var form=event.currentTarget,networkId=selected.id;if(!window.CustomerWifiConnection?.ready()){message('Memeriksa koneksi modem sebelum menyimpan…');var connected=await window.CustomerWifiConnection?.open();if(busy)return;if(!connected||selected?.id!==networkId){message('Koneksi modem belum siap atau jaringan berubah. Periksa kembali sebelum menyimpan.','error');return;}}var isPassword=form===passwordForm,submittedName=String(form.elements.ssid?.value||'').trim();
    if(isPassword&&form.elements.password.value!==form.elements.password_confirm.value){message('Ulangi sandi yang sama dengan sandi baru.','error');return;}
    if(!isPassword&&new TextEncoder().encode(form.elements.ssid.value.trim()).length>32){message('Nama WiFi terlalu panjang. Maksimal 32 byte.','error');return;}
    hideSavedPassword();busy=true;var button=form.querySelector('[type=submit]'),original=button.textContent;button.textContent='Menyimpan…';options.querySelectorAll('button').forEach(function(b){b.disabled=true;});button.disabled=true;message('Memeriksa perubahan '+selected.label+'…');var controller=new AbortController(),timer=setTimeout(function(){controller.abort();},35000);
    try{var token=document.querySelector('meta[name=csrf-token]')?.content;var response=await fetch(form.action,{method:'POST',credentials:'same-origin',signal:controller.signal,body:new URLSearchParams(new FormData(form)),headers:{accept:'application/json','x-requested-with':'XMLHttpRequest',...(token?{'x-csrf-token':token}:{})}});var result=await response.json();if(response.status===401){window.location.href='/customer/login';return;}message((result.message||'Perubahan belum dapat diproses.')+(isPassword&&result.confirmed?' Sambungkan ulang WiFi HP menggunakan sandi baru.':''),result.confirmed?'success':result.ok?'':'error');if(response.status===409)window.CustomerWifiConnection?.open(true);if(result.confirmed&&!isPassword){selected.ssid=submittedName;form.elements.ssid.value=submittedName;options.querySelectorAll('button').forEach(function(b){if(b.dataset.network===selected.id)b.querySelector('span').textContent=submittedName;});}if(result.ok&&isPassword){passwordForm.reset();passwordForm.elements.wifi_network.value=selected.id;}}
    catch(error){message('Hasil belum dapat dipastikan. Buka ulang WiFi Saya untuk memeriksa; jangan simpan berulang kali.','error');}
    finally{clearTimeout(timer);busy=false;button.disabled=false;button.textContent=original;options.querySelectorAll('button').forEach(function(b){b.disabled=false;});}
  }
  [nameForm,passwordForm].forEach(function(form){form.addEventListener('submit',submit);});
  document.getElementById('wifiBandShowPassword').addEventListener('click',function(){var input=passwordForm.elements.password,show=input.type==='password';input.type=show?'text':'password';this.textContent=show?'Sembunyikan':'Lihat';this.setAttribute('aria-label',show?'Sembunyikan sandi':'Tampilkan sandi');});
  window.CustomerWifiBands={setNetworks:setNetworks};
  document.getElementById('wifiBandRefresh').addEventListener('click',function(){if(!busy)window.CustomerWifiConnection?.open(true);});
}());
