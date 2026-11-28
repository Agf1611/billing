/* Keep photos and form values on failure; wait for compression before uploading. */
(() => {
  'use strict';
  const rupiah = value => 'Rp ' + Number(value || 0).toLocaleString('id-ID');
  async function copyRegistrationText(value, button, status) {
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value);
      else {
        const input = document.createElement('textarea');
        input.value = value; input.style.cssText = 'position:fixed;opacity:0;';
        (button.closest('dialog') || document.body).append(input);
        input.select();
        const copied = document.execCommand('copy'); input.remove();
        if (!copied) throw new Error('copy');
      }
      status.textContent = 'Berhasil disalin.';
    } catch (_) { status.textContent = 'Belum dapat menyalin otomatis. Pilih teks lalu salin secara manual.'; }
  }
  function showRegistrationResult(result, form) {
    const data = result.registration;
    if (!data) { window.location.assign(result.redirectUrl); return; }
    const dialog = document.createElement('dialog');
    dialog.className = 'registration-result';
    dialog.setAttribute('aria-labelledby', 'registrationResultTitle');
    dialog.innerHTML = '<div class="registration-result-head"><span class="registration-result-check" aria-hidden="true">✓</span><div><p class="registration-result-kicker">PENDAFTARAN PELANGGAN</p><h2 id="registrationResultTitle"></h2></div></div><p class="registration-result-note"></p><div class="registration-result-fields"></div><p class="registration-result-message"></p><p class="registration-copy-status" role="status" aria-live="polite"></p><div class="registration-result-actions"><button type="button" data-result-copy>Salin ringkasan</button><a data-result-print>Formulir / PDF</a><button type="button" data-result-done>Selesai</button></div>';
    dialog.querySelector('h2').textContent = data.pending ? 'Pengajuan berhasil dikirim' : 'Pelanggan berhasil didaftarkan';
    dialog.querySelector('.registration-result-note').textContent = data.pending
      ? 'ID direservasi untuk pengajuan ini. Layanan dan akun baru menunggu persetujuan admin.'
      : data.survey ? 'Data survei tersimpan. Layanan belum diaktifkan.' : 'Data pelanggan tersimpan. Gunakan ID berikut untuk administrasi dan pencarian pelanggan.';
    dialog.querySelector('.registration-result-message').textContent = result.message;
    const status = dialog.querySelector('.registration-copy-status');
    const rows = [['ID pelanggan', data.customerCode, true], ['Nama pelanggan', data.name], ['Paket', data.packageName], ['Biaya paket per bulan', rupiah(data.monthlyPrice)], ['Jatuh tempo', data.survey ? 'Belum berlaku (survei)' : `Tanggal ${data.dueDay} setiap bulan`]];
    if (data.installerName) rows.push(['Petugas pemasang', data.installerName]);
    if (['pppoe','pppoe_radius'].includes(data.connectionType) && !data.survey) {
      rows.push(['Username PPPoE', data.username, true]);
      rows.push(['Password PPPoE', data.password, true]);
    }
    rows.forEach(([label, value, canCopy]) => {
      const row = document.createElement('div'); row.className = 'registration-result-row';
      const text = document.createElement('div'), caption = document.createElement('span'), strong = document.createElement('strong');
      caption.textContent = label; strong.textContent = value == null ? 'Tidak tersedia — periksa akun di router' : (String(value) || '(kosong)');
      text.append(caption, strong); row.append(text);
      if (canCopy && value != null) {
        const button = document.createElement('button');button.type = 'button';button.textContent = 'Salin';button.setAttribute('aria-label', 'Salin ' + label);
        button.addEventListener('click', () => copyRegistrationText(String(value), button, status));row.append(button);
      }
      dialog.querySelector('.registration-result-fields').append(row);
    });
    const print = dialog.querySelector('[data-result-print]');
    if (/^\/(admin|tech)\//.test(data.printUrl)) print.href = data.printUrl; else print.hidden = true;
    dialog.querySelector('[data-result-copy]').addEventListener('click', event => copyRegistrationText(
      [data.pending ? 'Pengajuan pelanggan (menunggu persetujuan)' : 'Pendaftaran pelanggan berhasil', ...rows.filter(([,value]) => value != null).map(([label,value]) => label + ': ' + value)].join('\n'), event.currentTarget, status));
    const finish = () => { dialog.close(); window.location.assign(result.redirectUrl); };
    dialog.querySelector('[data-result-done]').addEventListener('click', finish);
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(); });
    if (form.id === 'techCustomerForm') {
      try { localStorage.removeItem(form.dataset.draftKey || 'tech-customer-draft-v2'); } catch (_) {}
    }
    document.body.append(dialog); dialog.showModal();
    dialog.querySelector('[data-result-done]').focus();
  }
  function initRegistrationSteps(form) {
    const steps = [...form.querySelectorAll('[data-registration-step]')];
    if (!steps.length) return;
    form.noValidate = true;
    let current = 0;
    const nav = document.createElement('nav');nav.className = 'registration-steps';nav.setAttribute('aria-label', 'Langkah pendaftaran');
    const progress = document.createElement('p');progress.className = 'registration-step-progress';progress.setAttribute('aria-live','polite');
    const buttons = steps.map((step,index) => {
      const button = document.createElement('button');button.type='button';
      const number=document.createElement('span'),label=document.createElement('span');number.textContent=String(index+1);label.textContent=step.dataset.stepLabel;button.append(number,label);
      button.addEventListener('click',()=>go(index));nav.append(button);return button;
    });
    form.prepend(progress);form.prepend(nav);
    const previous = form.querySelector('[data-registration-prev]'), next = form.querySelector('[data-registration-next]'), submit = form.querySelector('button[type="submit"]');
    const invalid = step => [...step.querySelectorAll('input,select,textarea')].find(field => field.willValidate && !field.validity.valid);
    function reveal(field) {
      const step = field.closest('[data-registration-step]');
      if (step) show(steps.indexOf(step),false);
      for(let parent=field.parentElement;parent && parent!==form;parent=parent.parentElement) if(parent.tagName==='DETAILS')parent.open=true;
      if (field.type === 'file' && field.hasAttribute('data-registration-photo-required')) {
        const button = form.querySelector(`[data-registration-camera="${field.id}"]`);
        const status = document.getElementById(field.dataset.previewName)?.parentElement?.querySelector('.tech-upload-preview-state');
        if (status) status.textContent = field.validationMessage;
        button?.focus();
        button?.scrollIntoView({ block:'center' });
      } else { field.focus();field.reportValidity(); }
    }
    function show(index,focus=true) {
      current=index;
      steps.forEach((step,i)=>{step.hidden=i!==index;buttons[i].setAttribute('aria-current',i===index?'step':'false');buttons[i].classList.toggle('completed',i<index);});
      previous.hidden=index===0;next.hidden=index===steps.length-1;submit.hidden=index!==steps.length-1;
      progress.textContent=`Langkah ${index+1} dari ${steps.length} · ${steps[index].dataset.stepLabel}`;
      review();
      if(focus){const body=form.querySelector('.mbody');if(body)body.scrollTop=0;else nav.scrollIntoView({block:'start'});buttons[index].focus();}
    }
    function go(index) {
      for(let i=current;i<index;i++){const field=invalid(steps[i]);if(field){reveal(field);return;}}
      show(index);
    }
    function review() {
      const container=form.querySelector('[data-registration-review]');if(!container)return;
      const value=name=>form.elements.namedItem(name)?.value || '';
      const option=name=>form.elements.namedItem(name)?.selectedOptions?.[0]?.textContent || 'Belum dipilih';
      const title=document.createElement('strong');title.textContent='Periksa sebelum menyimpan';container.replaceChildren(title);
      [['Pemilik layanan',value('registration_type')==='institution'?'Lembaga / usaha':'Perorangan'],...(value('registration_type')==='institution'?[['Penanggung jawab',value('pic_name')],['Jabatan',value('pic_role')]]:[]),['Nama',value('name')],['WhatsApp',value('phone')],['Paket',option('package_id')],['Petugas pemasang',form.querySelector('[data-registration-installer-name]')?.textContent?.trim() || option('installer_technician_id')],['Jatuh tempo',value('customer_type')==='survey'?'Belum berlaku (survei)':'Tanggal '+value('isolate_day')+' setiap bulan'],['Mulai tagihan',value('billing_started_at') || value('install_date')],['Alamat',value('address')]].forEach(([key,text])=>{const row=document.createElement('p'),label=document.createElement('span'),content=document.createElement('b');label.textContent=key;content.textContent=text||'Belum diisi';row.append(label,content);container.append(row);});
      form.dispatchEvent(new Event('registration:review'));
    }
    previous.addEventListener('click',()=>show(Math.max(0,current-1)));next.addEventListener('click',()=>go(Math.min(steps.length-1,current+1)));
    form.addEventListener('invalid',event=>{const field=event.target;const step=field.closest('[data-registration-step]');if(step)show(steps.indexOf(step),false);for(let p=field.parentElement;p&&p!==form;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;},true);
    form.addEventListener('submit',event=>{
      if(current<steps.length-1){event.preventDefault();event.stopImmediatePropagation();go(current+1);return;}
      for(const step of steps){const field=invalid(step);if(field){event.preventDefault();event.stopImmediatePropagation();reveal(field);return;}}
    },true);
    form.querySelectorAll('label:not([for])').forEach((label,index)=>{const field=label.closest('.fg')?.querySelector('input,select,textarea');if(field&&!label.contains(field)){field.id ||= 'registration-'+field.name+'-'+index;label.htmlFor=field.id;}});
    const due=form.querySelector('[data-registration-due]');
    const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).map(p=>[p.type,p.value]));
    if(due&&!due.value)due.value=String(Number(parts.day));
    const install=form.elements.namedItem('install_date'),start=form.elements.namedItem('billing_started_at');
    if(install&&!install.value)install.value=`${parts.year}-${parts.month}-${parts.day}`;
    if(start&&!start.value)start.value=install?.value||'';
    function requiredPackage(){const pkg=form.elements.namedItem('package_id');if(pkg)pkg.required=form.elements.namedItem('customer_type')?.value!=='survey';}
    form.addEventListener('change',requiredPackage);requiredPackage();
    show(0,false);
  }
  document.querySelectorAll('[data-registration-form]').forEach(form => {
    const owner = form.elements.namedItem('registration_type');
    if (owner) {
      function identityFields() {
        const institution = owner.value === 'institution';
        const extra = form.querySelector('[data-institution-fields]');
        if (extra) {
          extra.hidden = !institution;
          extra.style.display = institution ? '' : 'none';
          extra.querySelectorAll('input,select').forEach(input => {
            input.disabled = !institution;
            input.required = institution && input.hasAttribute('data-institution-required');
          });
        }
        const text = (selector, value) => { const el=form.querySelector(selector);if(el)el.textContent=value; };
        text('[data-identity-name-label]', institution ? 'Nama lembaga / usaha *' : 'Nama lengkap *');
        const nik = form.elements.namedItem('nik');
        if(nik?.id)text(`label[for="${nik.id}"]`, institution ? 'NIK penanggung jawab *' : 'NIK pelanggan *');
        const phone = form.elements.namedItem('phone');
        if(phone?.id)text(`label[for="${phone.id}"]`, institution ? 'WhatsApp penanggung jawab *' : 'WhatsApp pelanggan *');
        text('[data-identity-hint]', institution ? 'Nama pelanggan memakai nama lembaga. Isi identitas PIC; foto KTP milik PIC dan foto lokasi berupa gedung/tempat usaha.' : 'Gunakan identitas pelanggan yang bertanggung jawab atas layanan.');
      }
      owner.addEventListener('change', identityFields);
      form.addEventListener('reset', () => queueMicrotask(identityFields));
      identityFields();
    }
    for (const name of ['name','phone','address']) {
      const input=form.elements.namedItem(name);if(!input)continue;
      const check=()=>{
        const value=input.value.trim();let message='';
        if(name==='name'&&(value.length<2||value.length>120))message='Isi nama pelanggan/lembaga 2–120 karakter.';
        if(name==='address'&&(value.length<10||value.length>1000))message='Isi alamat lengkap beserta RT/RW dan desa.';
        if(name==='phone'&&!/^(?:08\d{8,11}|628\d{8,11})$/.test(value.replace(/[\s()+.-]/g,'')))message='Isi WhatsApp aktif diawali 08 atau 628.';
        input.setCustomValidity(message);
      };
      input.addEventListener('input',check);input.addEventListener('change',check);document.addEventListener('DOMContentLoaded',check);form.addEventListener('reset',()=>queueMicrotask(check));check();
    }
    const nik = form.elements.namedItem('nik');
    if (nik) {
      const validateNik = () => nik.setCustomValidity(/^[0-9]{16}$/.test(nik.value) ? '' : 'NIK wajib diisi 16 angka sesuai KTP pelanggan.');
      nik.addEventListener('input', validateNik);
      nik.addEventListener('change', validateNik);
      document.addEventListener('DOMContentLoaded', validateNik);
      validateNik();
    }
    if(form.hasAttribute('data-registration-wizard'))initRegistrationSteps(form);
    const states = new Map();
    const notice = document.createElement('div');
    notice.className = 'registration-feedback';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.tabIndex = -1;
    notice.hidden = true;
    const actions = form.querySelector('.mf, .tech-form-actions');
    (actions || form).prepend(notice);
    let busy = false, saved = false;
    function say(message, error = false) {
      notice.hidden = false;
      notice.textContent = message;
      notice.dataset.error = String(error);
      if (error) { notice.focus(); notice.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
    }
    form.querySelectorAll('[data-registration-photo]').forEach(input => {
      const preview = document.getElementById(input.dataset.preview);
      const name = document.getElementById(input.dataset.previewName);
      const meta = name?.parentElement;
      const status = meta?.querySelector('.upload-preview-state, .tech-upload-preview-state');
      const photoRequired = input.hasAttribute('data-registration-photo-required');
      const missingPhoto = `Foto ${input.dataset.registrationPhoto === 'ktp' ? 'KTP' : 'rumah'} wajib dilampirkan.`;
      if (photoRequired) input.setCustomValidity(missingPhoto);
      const camera = document.createElement('input');
      camera.type = 'file';
      camera.accept = 'image/*';
      camera.setAttribute('capture', 'environment');
      camera.hidden = true;
      camera.dataset.imageCompress = 'off';
      form.append(camera);
      const cameraButton = form.querySelector(`[data-registration-camera="${input.id}"]`);
      const galleryButton = form.querySelector(`[data-registration-gallery="${input.id}"]`);
      cameraButton?.addEventListener('click', () => { camera.value = ''; camera.click(); });
      galleryButton?.addEventListener('click', () => input.click());
      if (galleryButton) input.hidden = true;
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'registration-photo-remove';
      clear.textContent = 'Hapus foto';
      clear.addEventListener('click', () => { input.value = ''; camera.value = ''; chooseFile(null); });
      meta?.querySelector('.upload-preview-clear')?.remove();
      meta?.append(clear);
      input.addEventListener('change', () => { if (input.files?.[0]) chooseFile(input.files[0]); });
      camera.addEventListener('change', () => { if (camera.files?.[0]) chooseFile(camera.files[0]); });
      function chooseFile(file) {
        input.dataset.photoState = file ? 'loading' : 'empty';
        if (photoRequired) input.setCustomValidity(file ? 'Tunggu sampai foto siap diunggah.' : missingPhoto);
        if (notice.dataset.error === 'true' && /foto|gambar/i.test(notice.textContent)) notice.hidden = true;
        const previous = states.get(input);
        if (previous?.url) URL.revokeObjectURL(previous.url);
        const state = { file, ready: null, error: '', url: '' };
        states.set(input, state);
        clear.hidden = !file;
        if (preview) preview.replaceChildren();
        if (name) name.textContent = file?.name || 'Belum ada foto';
        const sync = document.getElementById(input.dataset.registrationPhoto === 'ktp' ? 'syncKtpState' : 'syncHouseState');
        if (sync) sync.textContent = file ? 'Menyiapkan foto…' : 'Belum ada foto';
        if (!file) {
          if (status) status.textContent = (photoRequired ? 'Wajib' : 'Opsional') + ' · JPG, PNG, WebP';
          return;
        }
        if (status) status.textContent = 'Menyiapkan foto…';
        state.ready = (async () => {
          try {
            if (!/^image\/(jpeg|png|webp|avif|gif|bmp)$/i.test(file.type)) throw new Error('Gunakan foto JPG, PNG, atau WebP. Untuk HEIC, ubah ke JPG terlebih dahulu.');
            if (file.size > 12 * 1024 * 1024) throw new Error('Foto maksimal 12 MB. Pilih foto yang lebih kecil.');
            const compress = window.compressImageForUpload || window.compressTechImageForUpload || window.compressRegistrationImage;
            const optimized = compress ? await compress(file) : file;
            if (states.get(input) !== state) return;
            state.file = optimized;
            state.url = URL.createObjectURL(optimized);
            const image = new Image();
            image.alt = input.dataset.registrationPhoto === 'ktp' ? 'Pratinjau foto KTP' : 'Pratinjau foto rumah';
            image.src = state.url;
            await image.decode();
            if (states.get(input) !== state) { URL.revokeObjectURL(state.url); return; }
            preview?.replaceChildren(image);
            if (name) name.textContent = optimized.name;
            if (status) status.textContent = `Siap diunggah · ${Math.max(1, Math.round(optimized.size / 1024))} KB`;
            if (sync) sync.textContent = 'Foto siap';
            input.dataset.photoState = 'ready';
            input.setCustomValidity('');
          } catch (error) {
            if (states.get(input) !== state) return;
            state.error = error.name === 'EncodingError'
              ? 'Foto tidak bisa dibaca. Pilih ulang foto JPG, PNG, atau WebP.'
              : (error.message || 'Foto tidak bisa dibaca. Pilih ulang foto.');
            if (status) status.textContent = state.error;
            if (sync) sync.textContent = 'Foto perlu diganti';
            input.dataset.photoState = 'error';
            if (photoRequired) input.setCustomValidity(state.error);
          }
        })();
      }
      clear.hidden = true;
      if (input.dataset.existingPhoto) {
        states.set(input,{file:null,ready:null,error:'',url:''});
        const image = new Image();image.alt = input.dataset.registrationPhoto === 'ktp' ? 'Foto KTP sebelumnya' : 'Foto rumah sebelumnya';image.src = input.dataset.existingPhoto;
        preview?.replaceChildren(image);if(name)name.textContent='Foto pengajuan sebelumnya';if(status)status.textContent='Tersimpan · dapat diganti dengan foto baru';
        input.dataset.photoState='ready';input.setCustomValidity('');
      }
    });
    form.addEventListener('submit', async event => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (busy || saved) return;
      busy = true;
      form.setAttribute('aria-busy', 'true');
      const pickers = [...form.querySelectorAll('[data-registration-camera], [data-registration-gallery], .registration-photo-remove')];
      pickers.forEach(b => { b.disabled = true; });
      const buttons = [...form.querySelectorAll('button[type="submit"]')];
      const labels = buttons.map(b => b.innerHTML);
      buttons.forEach(b => { b.disabled = true; b.textContent = 'Menyiapkan foto…'; });
      try {
        await Promise.all([...states.values()].map(s => s.ready));
        const invalid = [...states.values()].find(state => state.error);
        if (invalid) throw new Error(invalid.error);
        if (!form.reportValidity()) return;
        const data = new FormData(form);
        for (const [input, state] of states) {
          if (state.file) data.set(input.name, state.file, state.file.name);
          else data.delete(input.name);
        }
        buttons.forEach(b => { b.textContent = 'Menyimpan…'; });
        say('Mengunggah foto dan menyimpan pendaftaran. Tunggu sampai selesai.');
        const response = await fetch(form.action, { method: 'POST', body: data, headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'same-origin' });
        const isJson = (response.headers.get('content-type') || '').includes('application/json');
        const result = isJson ? await response.json() : null;
        if (!response.ok || !result?.ok) {
          if (response.status === 413) throw new Error('Ukuran unggahan terlalu besar. Pilih foto yang lebih kecil; isian tetap ada.');
          const loginRedirect = response.redirected && /\/(?:admin|tech)\/login\/?$/.test(new URL(response.url).pathname);
          if (response.status === 401 || loginRedirect) throw new Error('Sesi login berakhir. Masuk kembali di tab lain, lalu coba simpan lagi. Isian dan foto tetap ada.');
          if (response.status === 403) throw new Error(result?.message || result?.error || 'Pendaftaran ditolak oleh pemeriksaan keamanan atau hak akses. Isian dan foto tetap ada.');
          if (result?.fieldErrors?.shared_phone_confirmed) {
            const shared = form.elements.namedItem('shared_phone_confirmed');
            if (shared) {
              const details = shared.closest('details');
              if (details) details.open = true;
              shared.focus();
              shared.scrollIntoView({block:'center'});
            }
          }
          throw new Error(result?.message || 'Pendaftaran belum dapat dipastikan. Periksa daftar pelanggan/pengajuan sebelum mengirim ulang; isian tetap ada.');
        }
        say(result.message || 'Pendaftaran berhasil.');
        saved = true;
        form.dataset.registrationSaved = '1';
        showRegistrationResult(result, form);
      } catch (error) {
        say(error.message || 'Koneksi terputus. Periksa daftar pelanggan/pengajuan sebelum mengirim ulang; isian tetap ada.', true);
      } finally {
        busy = false;
        form.removeAttribute('aria-busy');
        pickers.forEach(b => { b.disabled = false; });
        buttons.forEach((b, i) => { b.disabled = saved; b.innerHTML = saved ? 'Sudah tersimpan' : labels[i]; });
      }
    });
  });
})();
