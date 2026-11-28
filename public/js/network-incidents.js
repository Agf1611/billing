(() => {
  'use strict';
  const body=document.querySelector('[data-no-incidents]');if(!body)return;
  const canEdit=document.getElementById('network-workspace-data')?.dataset.canEdit==='1';
  const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const taskLabels={assigned:'Ditugaskan',en_route:'Menuju lokasi',in_progress:'Dikerjakan',waiting_customer:'Menunggu pelanggan',done:'Selesai',cancelled:'Dibatalkan'};
  let filter='active',request;
  async function api(url,options={}) {
    const response=await fetch(url,{...options,headers:{Accept:'application/json','Content-Type':'application/json','x-csrf-token':document.querySelector('meta[name=csrf-token]')?.content||''}});
    const data=await response.json();if(!response.ok||!data.ok)throw Error(data.error||'Data gangguan belum dapat diproses.');return data;
  }
  async function load() {
    request?.abort();request=new AbortController();
    body.innerHTML='<p role="status">Memuat kejadian dan tugas pemeriksaan…</p>';
    try {
      const result=await api('/admin/api/network-operations/incidents?status='+filter,{signal:request.signal});
      body.innerHTML=`<label class="no-incident-filter">Tampilkan <select data-no-incident-filter><option value="active">Perlu ditangani / diverifikasi</option><option value="recent">50 kejadian terbaru</option></select></label><p>Catatan monitoring dan hasil lapangan ditampilkan terpisah. Penugasan dari peta masuk ke Job Lapangan teknisi.</p>`+
        result.rows.map(row=>{
          const task=row.task_id?`<p><strong>Tugas #${row.task_id} · ${escape(taskLabels[row.task_status]||row.task_status)}</strong> · ${escape(row.technician_name||'Teknisi belum dipilih')}</p><p>${escape(row.asset_name||'Titik pemeriksaan belum ditentukan')} · ${Number(row.evidence_count)} foto bukti</p><p>${escape(row.completion_note||'Belum ada hasil pengerjaan.')}</p><a href="/admin/technician-tasks?status=all&task_id=${row.task_id}">Kelola tugas</a>`:'<p>Belum ditugaskan.</p>';
          const assign=canEdit&&(!row.task_id||row.task_status==='cancelled')?`<details><summary>Tugaskan pemeriksaan</summary><form data-no-incident-action="assign" data-incident-id="${row.id}" class="no-incident-form"><label>Teknisi<select name="technician_id" required><option value="">Pilih teknisi</option>${result.technicians.map(t=>`<option value="${t.id}">${escape(t.name)}</option>`).join('')}</select></label><label>Titik pemeriksaan (jika diketahui)<select name="asset_id"><option value="">Belum ditentukan</option>${result.assets.map(a=>`<option value="${a.id}">${escape(a.name)}</option>`).join('')}</select></label><label>Instruksi pemeriksaan<textarea name="note" required minlength="10" maxlength="2000" rows="2" placeholder="Gejala dan hal yang perlu diperiksa di lapangan"></textarea></label><button class="btn btn-p btn-sm" type="submit">Buat tugas teknisi</button><p role="status" data-no-incident-message></p></form></details>`:'';
          const verify=canEdit&&row.can_verify?`<form data-no-incident-action="verify" data-incident-id="${row.id}" class="no-incident-form"><input type="hidden" name="task_id" value="${row.task_id}"><label>Hasil verifikasi NOC<textarea name="note" required minlength="10" maxlength="2000" rows="2" placeholder="Contoh: hasil uji koneksi dan pengecekan setelah perbaikan"></textarea></label><button class="btn btn-p btn-sm" type="submit">Konfirmasi pulih</button><p role="status" data-no-incident-message></p></form>`:'';
          return `<article class="no-incident" data-incident="${row.id}"><h3>${escape(row.zone_label||'Gangguan wilayah')} <small>#${row.id}</small></h3><p>Monitoring: <strong>${row.monitoring_status==='open'?'Gangguan tercatat':'Pulih tercatat'}</strong> · terdeteksi ${escape(row.detected_label)}</p><p>Snapshot terakhir ${escape(row.snapshot_label)} · ${Number(row.offline_count)} dari ${Number(row.baseline_count)} pelanggan pada catatan kejadian</p>${row.recovered_at?`<p>Pulih tercatat ${escape(row.recovered_label)}</p>`:''}${task}${row.verified_at?`<p class="no-verified">Diverifikasi ${escape(row.verified_by)} · ${escape(row.verified_label)}</p><p>${escape(row.recovery_note)}</p>`:row.task_id?'<p>Verifikasi NOC menunggu monitoring pulih, tugas selesai, dan foto bukti.</p>':''}${assign}${verify}<p><a href="/admin/monitoring">Periksa monitoring</a>${row.asset_id?` · <button type="button" class="btn btn-g btn-sm" data-nw-focus-asset="${row.asset_id}" data-nw-view="map">Lihat titik pemeriksaan</button>`:''}</p></article>`;
        }).join('')+(!result.rows.length?'<p>Belum ada kejadian pada pilihan ini. Ini bukan pemeriksaan langsung seluruh modem.</p>':'');
      body.querySelector('[data-no-incident-filter]').value=filter;
    }catch(error){if(error.name!=='AbortError')body.innerHTML='<p role="alert">'+escape(error.message)+'</p>';}
  }
  body.addEventListener('change',event=>{if(event.target.matches('[data-no-incident-filter]')){filter=event.target.value;load();}});
  body.addEventListener('submit',async event=>{
    const form=event.target.closest('[data-no-incident-action]');if(!form)return;event.preventDefault();
    const button=form.querySelector('[type=submit]'),message=form.querySelector('[data-no-incident-message]');if(button.disabled)return;button.disabled=true;
    try {
      await api('/admin/api/network-operations/incidents/'+form.dataset.incidentId+'/'+form.dataset.noIncidentAction,{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(form)))});
      await load();
    }catch(error){message.textContent=(error instanceof TypeError?'Koneksi terputus. Perbarui daftar untuk memeriksa hasil; mencoba kembali tidak menggandakan tugas.':error.message);}
    finally{button.disabled=false;}
  });
  window.networkIncidentsLoad=load;
})();
