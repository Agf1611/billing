(() => {
  document.querySelectorAll('[data-payment-progress]').forEach(card => {
    if (card.dataset.initialized) return;
    card.dataset.initialized = 'true';
    let busy = false, stopped = false, timer;
    const updated = card.querySelector('[data-progress-updated]');
    const button = card.querySelector('[data-progress-refresh]');
    const visible = () => !document.hidden && (!card.closest('.app-screen') || card.closest('.app-screen').classList.contains('is-active'));
    const put = (selector, value) => { const element = card.querySelector(selector); if (element) element.textContent = value || ''; };
    const date = value => {
      if (!value) return '';
      const normalized = /^\d{4}-\d\d-\d\d \d\d:/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
      const parsed = new Date(normalized);
      return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleString('id-ID', {timeZone:'Asia/Jakarta',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}) + ' WIB';
    };
    async function read(force = false) {
      if (busy || stopped || (!force && !visible())) return;
      busy = true; button.disabled = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(card.dataset.endpoint, { credentials:'same-origin', cache:'no-store', signal:controller.signal, headers:{Accept:'application/json'} });
        if ([401,403].includes(response.status)) { stopped = true; clearInterval(timer); if (!card.hidden) updated.textContent = 'Buka ulang halaman untuk memperbarui status.'; return; }
        if (!response.ok) throw new Error('status');
        const data = await response.json();
        if (!data.ok) throw new Error('status');
        put('[data-progress-payment]', data.payment.label);
        put('[data-progress-payment-message]', data.payment.message);
        put('[data-progress-service]', data.service.label);
        put('[data-progress-service-message]', data.service.message);
        card.querySelector('[data-payment-dot]').dataset.tone = data.payment.state === 'paid' ? 'success' : 'pending';
        card.querySelector('[data-service-dot]').dataset.tone = data.service.state === 'active' ? 'success' : 'attention';
        updated.textContent = 'Status diperiksa ' + date(data.observedAt);
        card.hidden = false;
      } catch (_) { if (!card.hidden) updated.textContent = 'Belum tersambung · status terakhir tetap ditampilkan'; }
      finally { clearTimeout(timeout); busy = false; button.disabled = stopped; }
    }
    button.addEventListener('click', () => read(true));
    document.addEventListener('visibilitychange', () => { if (visible()) read(); });
    if (card.closest('.app-screen')) new MutationObserver(() => { if (visible()) read(); }).observe(card.closest('.app-screen'), { attributes:true, attributeFilter:['class'] });
    read(); timer = setInterval(read, 15000);
  });
})();
