(() => {
  'use strict';
  const bulkForm = document.getElementById('workflow-bulk-form');
  if (bulkForm) {
    const boxes = [...document.querySelectorAll('input[form="workflow-bulk-form"]')];
    const button = bulkForm.querySelector('[data-ops-bulk-preview]');
    const status = bulkForm.querySelector('[data-ops-selected]');
    const updateSelection = () => {
      const count = boxes.filter(box => box.checked).length;
      button.disabled = count === 0 || count > 25;
      status.textContent = count > 25 ? 'Maksimal 25 proses per tindakan.' : `${count} proses dipilih`;
    };
    boxes.forEach(box => box.addEventListener('change',updateSelection));
    bulkForm.querySelectorAll('[data-ops-select]').forEach(control => control.addEventListener('click',() => {
      boxes.forEach((box,index) => { box.checked = control.dataset.opsSelect === 'all' && index < 25; });
      updateSelection();
    }));
    bulkForm.addEventListener('submit',event => {
      const count = boxes.filter(box => box.checked).length;
      if (count === 0 || count > 25) { event.preventDefault(); updateSelection(); return; }
      button.disabled = true;
      button.textContent = 'Menyiapkan pratinjau…';
    });
    updateSelection();
  }
  const confirmation = document.querySelector('[data-ops-bulk-confirm]');
  if (confirmation) confirmation.addEventListener('submit',event => {
    if (confirmation.getAttribute('aria-busy') === 'true') { event.preventDefault(); return; }
    confirmation.setAttribute('aria-busy','true');
    const button = confirmation.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = 'Mengantrekan pemulihan…';
  });
  document.querySelectorAll('[data-ops-resolve]').forEach(form => {
    const input = form.querySelector('[name="note"]');
    const error = form.querySelector('[data-ops-note-error]');
    const showError = () => {
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
    };
    input.addEventListener('invalid', showError);
    input.addEventListener('input', () => {
      if (input.value.trim()) {
        error.hidden = true;
        input.removeAttribute('aria-invalid');
      }
    });
    form.addEventListener('submit', event => {
      if (!input.value.trim()) {
        event.preventDefault();
        showError();
        input.focus();
        return;
      }
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      button.textContent = 'Menutup…';
      form.setAttribute('aria-busy', 'true');
    });
  });
  const flash = document.querySelector('[data-ops-feedback]');
  if (flash) {
    window.addEventListener('load', () => {
      // Let the shared sidebar restore its scroll position first.
      setTimeout(() => {
        flash.scrollIntoView({block: 'center', behavior: 'instant'});
        flash.focus({preventScroll: true});
      }, 350);
    }, {once: true});
  }
})();
