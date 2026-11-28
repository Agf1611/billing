(() => {
  function init() {
    document.querySelectorAll('[data-payment-guide]').forEach(guide => {
      if (guide.dataset.guideInitialized) return;
      guide.dataset.guideInitialized = 'true';
      const update = () => {
        const selected = guide.closest('form')?.querySelector('input[name="method"]:checked, input[name="method"][type="hidden"]') || document.querySelector('input[name="method"]:checked, input[name="method"][type="hidden"]');
        const code = String(guide.dataset.fixedMethod || selected?.value || '').toUpperCase();
        const manual = code === 'MANUAL_TRANSFER', internal = code === 'STATICQRIS';
        const qris = internal || code.startsWith('QRIS'), ready = guide.dataset.guideReady === 'true';
        const kind = manual ? 'manual' : qris ? 'qris' : 'other';
        guide.hidden = !code;
        guide.querySelectorAll('[data-guide-panel]').forEach(panel => { panel.hidden = panel.dataset.guidePanel !== kind; });
        guide.querySelector('[data-hours-note]').hidden = !(manual || internal);
        guide.querySelector('[data-qris-preparation]').textContent = ready ? 'Simpan QR di halaman ini ke galeri.' : 'Lanjutkan, lalu simpan QR ke galeri.';
        guide.querySelector('[data-transfer-preparation]').textContent = ready ? 'Salin rekening tujuan di halaman ini.' : 'Lanjutkan untuk melihat rekening tujuan.';
      };
      document.querySelectorAll('input[name="method"]').forEach(input => input.addEventListener('change', update));
      update();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
