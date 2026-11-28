(() => {
  const page = document.querySelector('.sh-page');
  const openDialog = (dialog) => {
    if (!dialog || typeof dialog.showModal !== 'function') return;
    dialog.showModal();
    window.setTimeout(() => dialog.querySelector('input:not([type="hidden"]),select,textarea,button,a')?.focus(), 20);
  };

  document.querySelectorAll('[data-open]').forEach((button) => button.addEventListener('click', () => openDialog(document.getElementById(button.dataset.open))));
  document.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => button.closest('dialog')?.close()));
  document.querySelectorAll('dialog[data-auto-open]').forEach(openDialog);
  document.querySelectorAll('.sh-dialog').forEach((dialog) => dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  }));

  document.querySelectorAll('.sh-dialog form').forEach((form) => form.addEventListener('submit', (event) => {
    const areas = form.querySelectorAll('input[name="area_ids"]');
    if (form.action.endsWith('/sales/team') && ![...areas].some((box) => box.checked)) {
      event.preventDefault();
      alert('Pilih minimal satu wilayah kerja aktif.');
      areas[0]?.focus();
      return;
    }
    if (event.submitter?.formAction.endsWith('/reject') && form.elements.note.value.trim().length < 5) {
      event.preventDefault();
      form.elements.note.setCustomValidity('Alasan penolakan minimal 5 karakter.');
      form.elements.note.reportValidity();
      form.elements.note.addEventListener('input', () => form.elements.note.setCustomValidity(''), { once: true });
      return;
    }
    if (event.submitter?.getAttribute('formaction')) form.action = event.submitter.formAction;
    form.querySelectorAll('button[type="submit"],button:not([type])').forEach((button) => { button.disabled = true; });
  }));

  document.querySelectorAll('a[href^="/admin/sales"]').forEach((link) => link.addEventListener('click', (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.target === '_blank') return;
    page?.classList.add('is-loading');
  }));
  window.addEventListener('pageshow', () => page?.classList.remove('is-loading'));

  const dataElement = document.getElementById('salesTrendData');
  const canvas = document.getElementById('salesTrendChart');
  const empty = document.getElementById('salesTrendEmpty');
  if (!dataElement || !canvas) return;
  let rows = [];
  try { rows = JSON.parse(dataElement.textContent || '[]'); } catch (_) { rows = []; }
  const hasValues = rows.some((row) => Number(row.submitted || 0) || Number(row.converted || 0));
  if (!hasValues || typeof window.Chart === 'undefined') {
    canvas.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  const styles = getComputedStyle(document.documentElement);
  const textColor = styles.getPropertyValue('--muted').trim() || '#667085';
  const borderColor = styles.getPropertyValue('--border').trim() || '#e4e7ec';
  const label = (value) => {
    if (/^\d{4}-\d{2}$/.test(value)) return new Date(`${value}-01T00:00:00`).toLocaleDateString('id-ID', { month: 'short', year: '2-digit' });
    const parsed = new Date(`${value}T00:00:00`);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
  };
  new window.Chart(canvas, {
    type: 'line',
    data: {
      labels: rows.map((row) => label(row.bucket)),
      datasets: [
        { label: 'Dikirim', data: rows.map((row) => Number(row.submitted || 0)), borderColor: '#155eef', backgroundColor: 'rgba(21,94,239,.09)', borderWidth: 2.5, pointRadius: rows.length > 45 ? 0 : 3, pointHoverRadius: 5, tension: .32, fill: true },
        { label: 'Konversi', data: rows.map((row) => Number(row.converted || 0)), borderColor: '#12a66a', backgroundColor: 'transparent', borderWidth: 2.5, pointRadius: rows.length > 45 ? 0 : 3, pointHoverRadius: 5, tension: .32 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { intersect: false, mode: 'index' },
      plugins: { legend: { display: false }, tooltip: { displayColors: true, padding: 10 } },
      scales: {
        x: { grid: { display: false }, ticks: { color: textColor, maxTicksLimit: 12, font: { size: 10 } } },
        y: { beginAtZero: true, suggestedMax: 3, ticks: { color: textColor, precision: 0, font: { size: 10 } }, grid: { color: borderColor } }
      }
    }
  });
})();