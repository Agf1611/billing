(() => {
  const card = document.getElementById('customerServiceNotice');
  if (!card) return;
  const title = card.querySelector('[data-service-title]');
  const message = card.querySelector('[data-service-message]');
  const time = card.querySelector('[data-service-time]');
  const dismiss = card.querySelector('[data-service-dismiss]');
  const storageKey = 'customer-service-dismissed:' + card.dataset.customerId;
  let dismissed = '';
  let recoveryKey = '';
  let expiryTimer = null;
  try { dismissed = localStorage.getItem(storageKey) || ''; } catch (_) {}
  dismiss?.addEventListener('click', () => {
    if (!recoveryKey) return;
    dismissed = recoveryKey;
    card.hidden = true;
    try { localStorage.setItem(storageKey, dismissed); } catch (_) {}
  });
  let busy = false;
  let checked = 0;
  const dateLabel = value => {
    const date = new Date(value || '');
    return Number.isFinite(date.getTime())
      ? date.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' WIB' : '';
  };
  async function refresh() {
    if (busy || document.hidden || !card.closest('[data-tab="home"]').classList.contains('is-active') || Date.now() - checked < 60000) return;
    busy = true;
    checked = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    try {
      const response = await fetch('/customer/api/service-summary', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('unavailable');
      const data = await response.json();
      if (!data.ok) throw new Error('unavailable');
      const notice = data.notice;
      clearTimeout(expiryTimer);
      recoveryKey = '';
      if (dismiss) dismiss.hidden = true;
      if (!notice) { card.hidden = true; return; }
      if (notice.state === 'recovered') {
        const recovered = Date.parse(notice.recoveredAt || '');
        const remaining = recovered + 30 * 60000 - Date.now();
        recoveryKey = String(notice.recoveredAt || '');
        if (!Number.isFinite(recovered) || recovered > Date.now() + 60000 || remaining <= 0 || dismissed === recoveryKey) {
          card.hidden = true; return;
        }
        if (dismiss) dismiss.hidden = false;
        expiryTimer = setTimeout(() => { card.hidden = true; }, remaining);
      }
      card.dataset.state = notice.state;
      title.textContent = notice.title;
      message.textContent = notice.message;
      time.textContent = notice.state === 'recovered' ? 'Pulih ' + dateLabel(notice.recoveredAt)
        : notice.state === 'disrupted' ? 'Sejak ' + dateLabel(notice.startedAt)
          : notice.checkedAt ? 'Terakhir diperiksa ' + dateLabel(notice.checkedAt) : '';
      card.hidden = false;
    } catch (_) {
      if (card.dataset.state === 'recovered') card.hidden = true;
      if (!card.hidden) {
        card.dataset.state = 'stale';
        title.textContent = 'Pembaruan informasi layanan tertunda';
        message.textContent = 'Informasi terbaru belum dapat dimuat. Silakan coba lagi atau hubungi admin.';
        time.textContent = '';
      }
    } finally {
      clearTimeout(timeout);
      busy = false;
    }
  }
  refresh();
  const timer = setInterval(refresh, 60000);
  document.addEventListener('visibilitychange', refresh);
  document.querySelector('[data-nav-tab="home"]')?.addEventListener('click', () => setTimeout(refresh, 0));

})();
