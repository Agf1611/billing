(() => {
  'use strict';
  // ponytail: filters search only the bounded list loaded on this page; use server pagination when that ceiling grows.
  document.querySelectorAll('[data-op-filter]').forEach(scope => {
    const search = scope.querySelector('[data-op-search]');
    const type = scope.querySelector('[data-op-type]');
    const rows = [...scope.querySelectorAll('[data-op-row]')];
    const apply = () => {
      const term = (search?.value || '').trim().toLocaleLowerCase('id');
      let count = 0;
      rows.forEach(row => {
        const matches = (!term || row.dataset.opText.toLocaleLowerCase('id').includes(term)) && (!type?.value || row.dataset.opType === type.value);
        row.hidden = !matches;
        if (matches) count++;
      });
      const output = scope.querySelector('[data-op-count]');
      if (output) output.textContent = `${count} dari ${rows.length} ditampilkan`;
      const empty = scope.querySelector('[data-op-empty]');
      if (empty) empty.hidden = count !== 0 || rows.length === 0;
    };
    search?.addEventListener('input', apply);
    type?.addEventListener('change', apply);
    scope.querySelector('[data-op-clear]')?.addEventListener('click', () => { if (search) search.value = ''; if (type) type.value = ''; apply(); search?.focus(); });
    apply();
  });

  const dialogs = [...document.querySelectorAll('.mo, .request-modal')];
  let active = null, returnFocus = null;
  const focusable = dialog => [...dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')].filter(el => !el.disabled && el.getClientRects().length);
  const syncDialog = () => {
    const next = dialogs.find(el => el.classList.contains('show') || el.classList.contains('is-open')) || null;
    dialogs.forEach(el => el.setAttribute('aria-hidden', String(el !== next)));
    document.body.classList.toggle('op-modal-open', !!next);
    if (next === active) return;
    if (next) {
      if (!active) returnFocus = document.activeElement;
      next.setAttribute('role', 'dialog'); next.setAttribute('aria-modal', 'true');
      next.setAttribute('aria-label', next.querySelector('.mt, .request-modal-title strong')?.textContent.trim() || 'Detail operasional');
      active = next; (focusable(next)[0] || next).focus();
    } else {
      active = null;
      if (returnFocus?.isConnected) returnFocus.focus();
      returnFocus = null;
    }
  };
  const observer = new MutationObserver(syncDialog);
  dialogs.forEach(dialog => { dialog.tabIndex = -1; observer.observe(dialog, { attributes: true, attributeFilter: ['class'] }); });
  syncDialog();
  document.addEventListener('keydown', event => {
    if (!active || event.key !== 'Tab') return;
    const fields = focusable(active), first = fields[0], last = fields.at(-1);
    if (!first) { event.preventDefault(); active.focus(); }
    else if (event.shiftKey && (document.activeElement === first || !active.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !active.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
  });
  document.addEventListener('submit', event => {
    if (event.defaultPrevented) return;
    const form = event.target;
    if (form.method.toLowerCase() !== 'post') return;
    if (form.dataset.opSubmitting) { event.preventDefault(); return; }
    if (form.closest('.request-modal')) {
      const action = event.submitter?.textContent.trim() || 'Simpan keputusan';
      const name = form.closest('.request-modal').querySelector('.request-modal-title strong')?.textContent.trim() || 'pelanggan ini';
      if (!window.confirm(`${action} untuk ${name}? Pastikan data dan catatan pemeriksaan sudah sesuai.`)) { event.preventDefault(); return; }
    }
    form.dataset.opSubmitting = '1'; form.setAttribute('aria-busy', 'true');
  });
  window.addEventListener('pageshow', () => document.querySelectorAll('[data-op-submitting]').forEach(form => { delete form.dataset.opSubmitting; form.removeAttribute('aria-busy'); }));
})();
