(() => {
  'use strict';
  const date = value => {
    if (!value) return 'Belum tercatat';
    const raw = String(value);
    const parsed = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(' ', 'T') + 'Z' : raw);
    return Number.isNaN(parsed.getTime()) ? 'Waktu tidak tersedia' : new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    }).format(parsed) + ' WIB';
  };
  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text != null) element.textContent = text;
    return element;
  };
  document.querySelectorAll('[data-voucher-history]').forEach(root => {
    if (root.dataset.initialized) return;
    root.dataset.initialized = '1';
    const form = root.querySelector('form'), results = root.querySelector('.vh-results');
    const feedback = root.querySelector('.vh-feedback'), button = form.querySelector('button');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      button.disabled = true;
      root.setAttribute('aria-busy', 'true');
      feedback.textContent = 'Mencari riwayat voucher…';
      results.replaceChildren();
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20000);
      try {
        const query = new URLSearchParams(new FormData(form));
        query.set('check', '1');
        const response = await fetch(root.dataset.endpoint + '?' + query, { signal: controller.signal,
          headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' });
        if (response.redirected || response.status === 401 || response.status === 403) throw Error('Sesi berakhir atau akses tidak diizinkan. Silakan login kembali.');
        const data = await response.json();
        if (!response.ok) throw Error(data.error || 'Riwayat belum dapat dimuat. Coba kembali.');
        feedback.textContent = !data.items.length ? 'Kode tidak ditemukan dalam riwayat billing ini. Periksa ejaan kode atau billing pembuatnya.'
          : `${data.items.length} voucher ditemukan${data.hasMore ? ' · Menampilkan 50 hasil. Ketik kode lebih lengkap untuk mempersempit pencarian.' : '.'}`;
        data.items.forEach(item => {
          const card = node('article', 'vh-item');
          const top = node('div', 'vh-item-top');
          top.append(node('strong', 'vh-voucher-code', item.code), node('span', 'vh-status' + (item.used ? ' vh-used' : ''), item.status));
          card.append(top);
          if (item.archived) card.append(node('p', 'vh-archived', 'Kode sudah dibersihkan / dibatalkan · Riwayat tersimpan'));
          const details = node('dl', 'vh-details');
          for (const [label, value] of [['Pembuat / agen', item.agent], ['Paket', `${item.profile || 'Tidak tercatat'} · Rp ${Number(item.price).toLocaleString('id-ID')}`],
            ['Dibuat', date(item.generatedAt)], ['Pemakaian tercatat', date(item.usedAt)], ['Router / sumber', `${item.router} · ${item.batchId ? 'Batch #' + item.batchId : 'Transaksi #' + item.id}`]]) {
            const field = node('div', 'vh-field');
            field.append(node('dt', '', label), node('dd', '', value));
            details.append(field);
          }
          card.append(details, node('p', 'vh-note', item.usageNote));
          if (item.check) card.append(node('p', 'vh-check', item.check));
          results.append(card);
        });
      } catch (error) {
        feedback.textContent = error.name === 'AbortError' ? 'Pemeriksaan terlalu lama. Silakan coba kembali.' : error.message;
      } finally {
        clearTimeout(timer);
        button.disabled = false;
        root.removeAttribute('aria-busy');
      }
    });
  });
})();
