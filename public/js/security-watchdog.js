(() => {
  'use strict';
  const $=id=>document.getElementById(id),text=(tag,value,cls)=>{const e=document.createElement(tag);e.textContent=value;if(cls)e.className=cls;return e;};
  let data,seen=new Set(),initialized=false,audio=false,busy=false,recognition;
  const time=value=>value?new Date(value).toLocaleString('id-ID'):'Belum ada';
  const names={admin:'Admin/kasir',tech:'Teknisi',collector:'Kolektor',agent:'Agen',customer:'Pelanggan',sales:'Sales'};
  const source=value=>value.startsWith('router:')?'MikroTik #'+value.split(':')[1]:'Portal '+(names[value.split(':')[1]]||'billing');
  const channel={pending:'Menunggu',queued:'Dalam antrean',sent:'Terkirim',failed:'Gagal',discarded:'Dibatalkan',unavailable:'Status belum tersedia',unconfigured:'Belum dikonfigurasi'};
  function speak(message){if(!('speechSynthesis' in window))return false;window.speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(message);u.lang='id-ID';u.rate=.95;window.speechSynthesis.speak(u);return true;}
  function summary(){if(!data)return 'Data keamanan belum tersedia.';const bad=data.sources.filter(s=>s.source.startsWith('router:')&&s.state!=='external'&&(s.state!=='ready'||s.stale)).length,uncertain=(data.policies||[]).some(p=>p.mode==='protect'&&(p.stale||p.last_state!=='verified'));return `Ada ${data.summary.incidents24h} kejadian keamanan dalam 24 jam. ${data.summary.unreviewed} belum diperiksa. ${bad?bad+' sumber router belum memberikan data terkini.':data.sources.some(s=>s.source.startsWith('router:'))?'Sumber router yang tampil sudah diperbarui.':'Belum ada data router.'} ${data.routerBlocking?'Blokir sementara port pengelolaan router diaktifkan. '+(uncertain?'Verifikasi perlindungan perlu diperiksa.':''):'Mode pantau aktif. Blokir firewall otomatis belum diaktifkan.'}`;}
  function render(result){
    data=result;$('sw-total').textContent=data.summary.incidents24h;$('sw-unreviewed').textContent=data.summary.unreviewed;renderProtection();
    $('sw-sources').replaceChildren();
    if(!data.sources.length)$('sw-sources').append(text('p','Belum ada data. Pemantauan sedang menunggu pemeriksaan pertama.'));
    for(const s of data.sources){const e=text('div','', 'sw-source');e.append(text('strong',source(s.source)));const router=s.source.startsWith('router:'),bad=router&&s.state!=='external'&&(s.state!=='ready'||s.stale);e.append(text('p',s.state==='external'?'Pemantauan utama di '+(data.policies.find(p=>'router:'+p.router_id===s.source)?.owner||'billing lain'):bad?'Belum tersedia / data lama':router?'Terhubung':'Pencatatan saat kejadian',bad?'sw-warning':'sw-good'));e.append(text('p',(router?'Terakhir berhasil: ':'Kejadian terakhir: ')+time(s.successful_at)));$('sw-sources').append(e);}
    $('sw-incidents').replaceChildren();
    if(!data.incidents.length)$('sw-incidents').append(text('p','Belum ada kejadian yang melewati ambang peringatan.'));
    const newIds=[];
    for(const i of data.incidents){
      if(initialized&&!seen.has(i.id))newIds.push(i.id);seen.add(i.id);
      const e=text('article','', 'sw-event');e.append(text('h3',source(i.source)+' · '+(i.kind==='rate_limit'?'Batas login tercapai':'Percobaan login gagal berulang')));
      e.append(text('p','IP '+i.ip+' · '+i.count+' '+(i.kind==='failure'?'percobaan gagal':'permintaan ditolak')));
      e.append(text('small',time(i.last_at)+' · '+(i.acknowledged_at?'Sudah diperiksa':'Belum diperiksa')));
      e.append(text('p',i.deliveries.map(d=>(d.channel==='whatsapp'?'WhatsApp':'Telegram')+': '+(channel[d.status]||d.status)).join(' · ')));
      if(!i.acknowledged_at){const b=text('button','Tandai diperiksa');b.type='button';b.className='sw-event-actions';b.addEventListener('click',async()=>{b.disabled=true;try{await api('/admin/api/security/incidents/'+i.id+'/acknowledge',{method:'POST',body:'{}'});await refresh();}catch(e){showError(e.message);}finally{b.disabled=false;}});e.append(b);}
      $('sw-incidents').append(e);
    }
    initialized=true;
    if(audio&&newIds.length)speak(`Peringatan keamanan. Ada ${newIds.length} kejadian baru. Silakan periksa dashboard keamanan billing.`);
    $('sw-updated').textContent='Diperbarui '+time(data.at)+' · Kejadian disimpan 30 hari.';
  }
  function renderProtection(){
    const policies=data.policies||[],blocks=data.blocks||[],uncertain=policies.some(p=>p.mode==='protect'&&(p.stale||p.last_state!=='verified'));
    $('sw-mode').textContent=data.routerBlocking?'Perlindungan terbatas':'Mode pantau';$('sw-protection').textContent=data.routerBlocking?(uncertain?'Aktif · perlu diperiksa':'Aktif · port pengelolaan'):'Belum diaktifkan';
    $('sw-policies').replaceChildren();$('sw-blocks').replaceChildren();
    const button=(label,url)=>{const b=text('button',label);b.type='button';b.addEventListener('click',async()=>{b.disabled=true;b.textContent='Memproses…';try{await api(url,{method:'POST',body:'{}'});await refresh();}catch(e){showError(e.message);b.textContent=label;b.disabled=false;}});return b;};
    for(const p of policies){const e=text('div','', 'sw-source');e.append(text('strong','MikroTik #'+p.router_id));e.append(text('p',p.mode==='external'?'Dikelola '+p.owner:p.mode==='paused'?'Perlindungan dijeda':p.stale||p.last_state!=='verified'?'Verifikasi belum tersedia':'Aturan pengelolaan terverifikasi',p.mode==='protect'&&(p.stale||p.last_state!=='verified')?'sw-warning':''));e.append(text('small','Port TCP '+p.ports+' · Verifikasi '+time(p.verified_at)));if(p.mode==='protect')e.append(button('Jeda & buka blokir','/admin/api/security/routers/'+p.router_id+'/pause'));else if(p.mode==='paused')e.append(button('Aktifkan kembali','/admin/api/security/routers/'+p.router_id+'/resume'));$('sw-policies').append(e);}
    if(!policies.length)$('sw-policies').append(text('p','Kebijakan blokir belum disiapkan. Pemantauan tetap berjalan.'));
    const states={installed:'Aturan blokir terpasang',expired:'Kedaluwarsa terverifikasi',released:'Dibuka admin',removed:'Sudah tidak ada di router',failed:'Pemasangan gagal',protected:'IP dikecualikan',paused:'Perlindungan dijeda',pending:'Menunggu verifikasi'};
    for(const b of blocks){const e=text('article','', 'sw-event');e.append(text('h3','MikroTik #'+b.router_id+' · '+b.ip));e.append(text('p',b.needsVerification?'Menunggu verifikasi kedaluwarsa':states[b.status]||'Status belum diketahui',b.status==='failed'?'sw-warning':''));if(b.expires_at)e.append(text('small','Batas waktu '+time(b.expires_at)));if(b.status==='installed')e.append(button('Buka blokir','/admin/api/security/blocks/'+b.id+'/release'));$('sw-blocks').append(e);}
    if(!blocks.length)$('sw-blocks').append(text('p','Belum ada pemasangan blokir yang tercatat.'));
  }
  function showError(message){$('sw-error').hidden=false;$('sw-error').textContent=message;}
  async function api(url,opts={}){const r=await fetch(url,{...opts,credentials:'same-origin',headers:{'Accept':'application/json','Content-Type':'application/json','X-CSRF-Token':document.querySelector('meta[name="csrf-token"]').content},cache:'no-store'});const j=await r.json();if(!r.ok||!j.ok)throw Error(j.error||'Data belum tersedia.');return j;}
  async function refresh(){if(busy)return;busy=true;try{render(await api('/admin/api/security/status'));$('sw-error').hidden=true;}catch{showError('Pemantauan belum dapat diperbarui. Data sebelumnya tidak menjamin kondisi saat ini.');}finally{busy=false;}}
  $('sw-refresh').addEventListener('click',refresh);
  $('sw-audio').addEventListener('click',()=>{if(!('speechSynthesis' in window)){showError('Browser ini belum mendukung suara.');return;}audio=!audio;$('sw-audio').textContent=audio?'Matikan suara':'Aktifkan suara';$('sw-audio-status').textContent=audio?'Suara aktif di tab ini. Biarkan halaman terbuka; komputer tidur atau tab ditutup menghentikan suara.':'Suara nonaktif.';if(audio)speak('Peringatan suara keamanan diaktifkan.');else window.speechSynthesis.cancel();});
  $('sw-read').addEventListener('click',async()=>{await refresh();if($('sw-error').hidden)speak(summary());else speak('Data keamanan belum dapat diperbarui.');});
  const Recognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Recognition){$('sw-voice').disabled=true;$('sw-voice-status').textContent='Input suara belum didukung browser ini. Gunakan Bacakan status.';}
  $('sw-voice').addEventListener('click',()=>{
    if(!Recognition)return;try {recognition?.abort();recognition=new Recognition();recognition.lang='id-ID';recognition.continuous=false;recognition.interimResults=false;
      recognition.onresult=async e=>{const q=e.results[0][0].transcript;$('sw-voice-status').textContent='Anda: '+q;if(/keamanan|status|serangan|login|aman/i.test(q)){await refresh();speak($('sw-error').hidden?summary():'Data keamanan belum dapat diperbarui.');}else speak('Saya dapat membacakan status keamanan. Ucapkan cek status keamanan.');};
      recognition.onerror=()=>{$('sw-voice-status').textContent='Mikrofon belum tersedia. Periksa izin browser atau gunakan Bacakan status.';};recognition.onend=()=>{$('sw-voice').disabled=false;};recognition.start();$('sw-voice').disabled=true;$('sw-voice-status').textContent='Mendengarkan: ucapkan cek status keamanan. Layanan suara dapat diproses oleh penyedia browser.';
    }catch{$('sw-voice-status').textContent='Input suara belum dapat dimulai.';$('sw-voice').disabled=false;}
  });
  refresh();setInterval(refresh,15000);window.addEventListener('pagehide',()=>{recognition?.abort();if(audio)window.speechSynthesis?.cancel();});
})();
