(() => {
  const form = document.querySelector('[data-selection-form]');
  if (!form) return;
  const checks = [...form.querySelectorAll('input[data-amount]')];
  const submit = form.querySelector('button[type="submit"]');
  const search = form.querySelector('[data-search]');
  const rows = [...form.querySelectorAll('[data-row]')];
  const money = value => 'Rp ' + value.toLocaleString('id-ID');
  function refresh() {
    const selected = checks.filter(c => c.checked);
    const amount = selected.reduce((sum, c) => sum + Number(c.dataset.amount), 0);
    const over = form.dataset.limit && amount > Number(form.dataset.limit);
    form.elements.expected_total.value = amount;
    form.querySelector('[data-total]').textContent = money(amount);
    form.querySelector('[data-selection-status]').textContent = over ? 'Total pilihan melebihi sisa nominal setoran.' : selected.length + ' pembayaran dipilih.';
    submit.disabled = !amount || Boolean(over);
  }
  checks.forEach(c => c.addEventListener('change', refresh));
  search.addEventListener('input', () => { const q = search.value.trim().toLocaleLowerCase('id-ID'); rows.forEach(row => { row.hidden = !row.textContent.toLocaleLowerCase('id-ID').includes(q); row.style.display = row.hidden ? 'none' : ''; }); });
  document.querySelector('[data-select-visible]')?.addEventListener('click', () => {
    const visible = rows.filter(r => !r.hidden).map(r => r.querySelector('input'));
    const value = !visible.every(c => c.checked); visible.forEach(c => { c.checked = value; }); refresh();
  });
  form.addEventListener('submit', event => {
    if (submit.disabled || !window.confirm(form.dataset.confirm)) return event.preventDefault();
    submit.disabled = true; submit.textContent = 'Menyimpan…';
  });
  refresh();
})();
