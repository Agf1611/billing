/* Field registration: no router polling or profile downloads. */
(() => {
  'use strict';
  const form = document.getElementById('techCustomerForm');
  if (!form) return;
  const revision = JSON.parse(document.getElementById('techRegistrationRevision')?.textContent || 'null');
  const key = revision ? 'tech-customer-revision-'+revision.id+'-v1' : 'tech-customer-draft-v2';
  form.dataset.draftKey = key;
  const status = document.getElementById('techDraftStatus');
  const field = name => form.elements.namedItem(name);
  const mode = field('create_pppoe_secret');
  const username = field('pppoe_username');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Jakarta', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date()).map(part => [part.type, part.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  function accountMode() {
    const survey = field('customer_type').value === 'survey';
    const fresh = mode.value !== '0';
    mode.value = fresh ? '1' : '0';
    document.getElementById('techAccountOptions').hidden = survey;
    document.getElementById('techExistingAccountField').hidden = fresh || survey;
    username.disabled = fresh || survey;
    username.required = !fresh && !survey;
    for (const [id, active] of [['techModeNew', fresh], ['techModeExisting', !fresh]]) {
      const button = document.getElementById(id);
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    document.getElementById('secretModeHint').textContent = fresh
      ? 'Akun dibuat otomatis dari ID pelanggan setelah diperiksa admin.'
      : 'Ketik username lama. Password akun tidak diubah.';
    field('package_id').required = !survey;
    field('install_date').required = !survey;
  }
  function save(manual = false) {
    if (form.dataset.registrationSaved === '1') return;
    const data = {};
    for (const input of form.elements) {
      if (!input.name || input.type === 'file' || input.name === 'location_confirmed') continue;
      data[input.name] = input.type === 'checkbox' ? (input.checked ? input.value : '') : input.value;
    }
    try {
      localStorage.setItem(key, JSON.stringify({ savedAt:new Date().toISOString(), data }));
      if (manual) status.textContent = 'Draf tersimpan. Foto perlu dipilih ulang jika halaman ditutup.';
    } catch (_) { status.textContent = 'Draf belum dapat disimpan di perangkat ini. Jangan tutup halaman sebelum mengirim.'; }
  }
  try {
    const draft = JSON.parse(localStorage.getItem(key) || 'null') || (revision ? { data:revision.data } : null);
    for (const input of form.elements) {
      if (!input.name || input.type === 'file' || input.name === 'location_confirmed' || draft?.data?.[input.name] == null) continue;
      const value = draft.data[input.name];
      if (input.type === 'checkbox') input.checked = ['1','on','true'].includes(String(value));
      else input.value = input.name === 'notes' ? String(value).replace(/^\[Lembaga\] [^\n]*(?:\n|$)/, '') : String(value);
    }
    if (draft) status.textContent = revision ? 'Data pengajuan dimuat kembali. Periksa lokasi dan foto sebelum mengajukan ulang.' : 'Draf sebelumnya dipulihkan. Periksa lokasi dan pilih ulang dua foto sebelum mengirim.';
  } catch (_) {}
  if (!['individual','institution'].includes(field('registration_type')?.value)) field('registration_type').value = 'individual';
  if (!field('install_date').value) field('install_date').value = today;
  if (!field('isolate_day').value) field('isolate_day').value = String(Number(parts.day));
  accountMode();
  let timer;
  form.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(save, 300); });
  form.addEventListener('change', () => { accountMode(); save(); });
  for (const [id, value] of [['techModeNew','1'], ['techModeExisting','0']]) {
    document.getElementById(id).addEventListener('click', () => { mode.value = value; accountMode(); save(); });
  }
  document.getElementById('techSaveDraft').addEventListener('click', () => save(true));
  form.addEventListener('registration:review', () => {
    const root = form.querySelector('[data-tech-registration-checklist]');
    root.replaceChildren();
    for (const [kind, label] of [['ktp','Foto KTP'], ['house','Foto rumah']]) {
      const item = document.createElement('p');
      const ready = form.querySelector(`[data-registration-photo="${kind}"]`)?.dataset.photoState === 'ready';
      item.textContent = `${label}: ${ready ? 'siap diunggah' : 'belum lengkap'}`;
      item.dataset.ready = String(ready);
      root.append(item);
    }
  });
})();
