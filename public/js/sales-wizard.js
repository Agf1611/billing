(() => {
  const form=document.getElementById('salesWizard'); if(!form)return;
  let id=Number(form.dataset.id||0),step=Number(form.dataset.step||1),timer,queue=Promise.resolve(),creating=null,dirty=false,uploading=0,revision=0;
  const field=name=>form.elements.namedItem(name);
  const state=document.getElementById('saveState'),errorBox=document.getElementById('wizardError');
  const showError=message=>{errorBox.textContent=message;errorBox.hidden=!message;};
  async function request(url,body,isPhoto=false){
    const headers={Accept:'application/json','x-csrf-token':document.querySelector('meta[name="csrf-token"]')?.content||''};
    if(!isPhoto)headers['Content-Type']='application/json';
    const response=await fetch(url,{method:'POST',credentials:'same-origin',headers,body:isPhoto?body:JSON.stringify(body||{})});
    const result=await response.json().catch(()=>({message:'Sesi berakhir atau server tidak tersedia. Muat ulang setelah menyimpan kembali.'}));
    if(!response.ok||!result.ok)throw Error(result.message||'Permintaan gagal.');return result;
  }
  async function ensureDraft(){
    if(id)return id;
    if(!creating)creating=request('/sales/drafts',{}).then(result=>{id=result.id;history.replaceState(null,'','/sales/drafts/'+id);return id;}).finally(()=>{creating=null;});
    return creating;
  }
  function values(){const data=Object.fromEntries(new FormData(form));delete data._csrf;data.draft_step=step;return data;}
  function save(){
    clearTimeout(timer);const data=values(),savedRevision=revision;state.textContent='Menyimpan…';
    const work=queue.catch(()=>{}).then(async()=>{await ensureDraft();await request(`/sales/drafts/${id}/save`,data);dirty=revision!==savedRevision;state.textContent=dirty?'Menyimpan…':'Tersimpan '+new Date().toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'});document.getElementById('retrySave').hidden=true;});
    queue=work.catch(e=>{dirty=true;state.textContent='Gagal disimpan';document.getElementById('retrySave').hidden=false;showError(e.message);throw e;});
    return queue;
  }
  function schedule(){revision++;dirty=true;state.textContent='Menyimpan…';clearTimeout(timer);timer=setTimeout(()=>save().catch(()=>{}),900);}
  document.getElementById('retrySave').onclick=()=>save().catch(()=>{});
  form.addEventListener('input',e=>{if(e.target.type!=='file')schedule();});
  form.addEventListener('change',e=>{if(e.target.type!=='file')schedule();});
  function review(){
    const data=values();const box=document.getElementById('wizardReview');box.replaceChildren();
    const packageLabel=form.querySelector('input[name="package_id"]:checked')?.closest('label')?.querySelector('h3')?.textContent;
    for(const [label,value] of [['Nama',data.name],['WhatsApp',data.phone],['Wilayah',field('area_id').selectedOptions[0]?.textContent],['Paket',packageLabel],['Alamat',data.address]]){
      const row=document.createElement('div'),key=document.createElement('small'),val=document.createElement('strong');key.textContent=label;val.textContent=value||'Belum diisi';row.append(key,val);box.append(row);
    }
  }
  function showStep(next){step=Math.max(1,Math.min(4,next));form.querySelectorAll('[data-panel]').forEach(p=>p.hidden=Number(p.dataset.panel)!==step);form.querySelectorAll('[data-go-step]').forEach(b=>{b.classList.toggle('is-active',Number(b.dataset.goStep)===step);b.setAttribute('aria-current',Number(b.dataset.goStep)===step?'step':'false');});document.getElementById('previousStep').hidden=step===1;document.getElementById('nextStep').hidden=step===4;document.getElementById('submitProspect').hidden=step!==4;if(step===4)review();}
  function validate(panel){const fields=panel.querySelectorAll('input:not([type="hidden"]),select,textarea');for(const input of fields){if(!input.checkValidity()){input.reportValidity();return false;}}return true;}
  form.querySelectorAll('[data-go-step]').forEach(b=>b.onclick=()=>{showStep(Number(b.dataset.goStep));schedule();});
  document.getElementById('nextStep').onclick=()=>{if(validate(form.querySelector(`[data-panel="${step}"]`))){showStep(step+1);schedule();}};
  document.getElementById('previousStep').onclick=()=>{showStep(step-1);schedule();};
  window.addEventListener('beforeunload',e=>{if(dirty||uploading){e.preventDefault();e.returnValue='';}});
  window.addEventListener('online',()=>{if(dirty)save().catch(()=>{});});
  form.querySelectorAll('[data-photo]').forEach(input=>input.addEventListener('change',async()=>{
    const photo=input.files[0];if(!photo)return;const kind=input.dataset.photo,status=form.querySelector(`[data-photo-state="${kind}"]`);uploading++;status.textContent='Mengunggah…';
    try{await save();const data=new FormData();data.append('photo',photo);const result=await request(`/sales/drafts/${id}/photo/${kind}`,data,true);const preview=form.querySelector(`[data-preview="${kind}"]`);preview.src=result.url;preview.hidden=false;status.textContent='Foto tersimpan';}
    catch(e){status.textContent=e.message;showError(e.message);}finally{uploading--;}
  }));
  let map,marker;const mapBox=document.getElementById('wizardMap'),locationLabel=document.getElementById('locationLabel');
  function locationText(){locationLabel.textContent=field('latitude').value?`Titik ${Number(field('latitude').value).toFixed(6)}, ${Number(field('longitude').value).toFixed(6)}${field('location_accuracy_m').value?' · akurasi ±'+Math.round(Number(field('location_accuracy_m').value))+' m':''}`:'Lokasi belum dipilih. Koordinat bersifat opsional.';}
  function setLocation(lat,lng,source,accuracy=''){field('latitude').value=lat;field('longitude').value=lng;field('location_source').value=source;field('location_accuracy_m').value=accuracy;locationText();if(map){if(!marker){marker=L.marker([lat,lng],{draggable:true}).addTo(map);marker.on('dragend',()=>{const p=marker.getLatLng();setLocation(p.lat,p.lng,'map');});}else marker.setLatLng([lat,lng]);map.setView([lat,lng],Math.max(map.getZoom(),16));}schedule();}
  function showMap(){if(!window.L){showError('Peta belum dapat dimuat. Periksa koneksi lalu coba lagi.');return;}mapBox.hidden=false;if(!map){const office=JSON.parse(document.getElementById('wizardOffice').textContent);map=L.map(mapBox).setView([office.lat||-7.14,office.lng||107],14);L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(map);map.on('click',e=>setLocation(e.latlng.lat,e.latlng.lng,'map'));}map.invalidateSize();if(field('latitude').value)setLocation(Number(field('latitude').value),Number(field('longitude').value),field('location_source').value,field('location_accuracy_m').value);}
  document.getElementById('showMap').onclick=showMap;
  document.getElementById('clearLocation').onclick=()=>{['latitude','longitude','location_source','location_accuracy_m'].forEach(n=>field(n).value='');if(marker){marker.remove();marker=null;}locationText();schedule();};
  document.getElementById('useGps').onclick=()=>{if(!navigator.geolocation){showError('GPS tidak tersedia. Pilih titik di peta.');return;}const button=document.getElementById('useGps');button.disabled=true;locationLabel.textContent='Mencari lokasi…';navigator.geolocation.getCurrentPosition(p=>{button.disabled=false;setLocation(p.coords.latitude,p.coords.longitude,'gps',p.coords.accuracy);showMap();},()=>{button.disabled=false;showError('Lokasi belum diperoleh. Izinkan GPS atau pilih di peta.');locationText();},{enableHighAccuracy:true,timeout:15000,maximumAge:0});};
  form.addEventListener('submit',async e=>{e.preventDefault();if(uploading){showError('Tunggu unggah foto selesai.');return;}for(let n=1;n<=4;n++){showStep(n);if(!validate(form.querySelector(`[data-panel="${n}"]`)))return;}const button=document.getElementById('submitProspect');button.disabled=true;showError('');try{await save();const result=await request(`/sales/drafts/${id}/submit`,{});dirty=false;location.assign(result.redirectUrl);}catch(error){showError(error.message);button.disabled=false;}});
  showStep(step);locationText();
})();
