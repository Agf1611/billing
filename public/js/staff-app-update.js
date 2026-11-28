/* Version checks also reach older APKs because the portal loads this script. */
(() => {
  'use strict';
  const match = navigator.userAgent.match(/SICKAS(Admin|Technician)App\/(\d+\.\d+\.\d+)(-billing)?/i);
  if (!match) return;
  const role = match[1].toLowerCase() === 'admin' ? 'admin' : 'tech';
  const flavor = match[3] ? 'billing' : 'sickas';
  const newer = (latest, current) => {
    const a = latest.split('.').map(Number), b = current.split('.').map(Number);
    for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
    return false;
  };
  async function check() {
    try {
      const response = await fetch('/downloads/staff-apps.json', { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) return;
      const release = (await response.json())[role];
      if (!release || !/^\d+\.\d+\.\d+$/.test(release.version) || !newer(release.version, match[2])) return;
      const url = new URL(release.downloads?.[flavor], location.origin);
      if (url.origin !== location.origin || !url.pathname.startsWith('/downloads/') || !url.pathname.endsWith('.apk')) return;
      const key = `staff-update-${role}-${release.version}`;
      try { if (sessionStorage.getItem(key)) return; } catch (_) {}
      if (document.getElementById('staff-app-update')) return;
      const banner = document.createElement('aside');
      banner.id = 'staff-app-update';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-label', 'Pembaruan aplikasi');
      const text = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `Update ${role === 'admin' ? 'Admin' : 'Teknisi'} ${release.version} tersedia`;
      const detail = document.createElement('p');
      detail.textContent = `Versi Anda ${match[2]}. ${release.notes || 'Perbarui aplikasi untuk mendapatkan perbaikan terbaru.'}`;
      text.append(title, detail);
      const actions = document.createElement('div');
      actions.className = 'staff-update-actions';
      const download = document.createElement('a');
      download.href = url.href;
      download.textContent = 'Unduh Update APK';
      const later = document.createElement('button');
      later.type = 'button';
      later.textContent = 'Nanti';
      later.addEventListener('click', () => { try { sessionStorage.setItem(key, '1'); } catch (_) {} banner.remove(); });
      actions.append(download, later);
      banner.append(text, actions);
      const host = document.querySelector('.page, #tech-main, .login-main') || document.body;
      if (host === document.body) Object.assign(banner.style, { position: 'fixed', top: '12px', left: '12px', right: '12px' });
      host.prepend(banner);
    } catch (_) { /* A failed update check must never block the portal or registration. */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', check, { once: true });
  else check();
})();
