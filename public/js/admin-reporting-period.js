(() => {
  function mount() {
    const form = document.getElementById('admin-reporting-period');
    if (!form) return;
    const host = document.querySelector('[data-admin-period-slot]') || document.querySelector('.topbar .tb-right') || document.querySelector('.topbar');
    if (host) host.prepend(form);
    else {
      const page = document.querySelector('.mw .page, .main-content, main');
      if (!page) return;
      page.prepend(form);
      form.classList.add('arp-page-fallback');
    }
    form.hidden = false;
    form.elements.return_to.value = location.pathname + location.search + location.hash;
    form.querySelectorAll('select').forEach(select => select.addEventListener('change', () => form.requestSubmit()));
    // Restoring an old screen must not show data from a different session period.
    window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
