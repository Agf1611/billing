document.querySelectorAll('[data-registration-key]').forEach(input => {
  if (!input.value && window.crypto?.randomUUID) input.value = window.crypto.randomUUID();
  const form = input.closest('form');
  const install = form?.querySelector('[name="install_date"]');
  const start = form?.querySelector('[name="billing_started_at"]');
  const fill = () => { if (start && !start.value && install?.value) start.value = install.value; };
  install?.addEventListener('change', fill);
  form?.addEventListener('focusin', fill);
  fill();
});
/* Shared registration UI. No location collection until the operator taps GPS. */
(() => {
  'use strict';
  let leafletPromise;
  function leaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletPromise) leafletPromise = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      css.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY='; css.crossOrigin = '';
      document.head.append(css);
      const script = document.createElement('script');
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.integrity = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo='; script.crossOrigin = '';
      script.onload = () => resolve(window.L);
      script.onerror = () => { leafletPromise = null; reject(new Error('Peta gagal dimuat. Periksa koneksi atau isi koordinat rumah manual.')); };
      document.head.append(script);
    });
    return leafletPromise;
  }
  document.querySelectorAll('[data-registration-location]').forEach(root => {
    const form = root.closest('form');
    const lat = document.getElementById(root.dataset.latId), lng = document.getElementById(root.dataset.lngId);
    const source = root.querySelector('[name=location_source]'), accuracy = root.querySelector('[name=location_accuracy_m]');
    const confirmed = root.querySelector('[name=location_confirmed]'), status = root.querySelector('[data-location-status]');
    const gps = root.querySelector('[data-location-gps]'), mapBox = root.querySelector('[data-location-map]');
    const link = root.querySelector('[data-location-directions]');
    let map, marker, watchId = null, timer = null, best = null;
    // Drafts must be visually checked again after reopening the form.
    confirmed.checked = false;
    function valid() {
      return lat.value.trim() && lng.value.trim() && Number.isFinite(Number(lat.value)) && Number.isFinite(Number(lng.value))
        && Math.abs(Number(lat.value)) <= 90 && Math.abs(Number(lng.value)) <= 180 && !(Number(lat.value) === 0 && Number(lng.value) === 0);
    }
    function say(message, error = false) { status.textContent = message; status.dataset.error = String(error); }
    function updateLink() {
      link.hidden = !valid();
      if (valid()) link.href = `https://www.google.com/maps?q=${encodeURIComponent(`${lat.value},${lng.value}`)}`;
    }
    function stop() {
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      clearTimeout(timer); watchId = null; gps.disabled = false;
    }
    function setPoint(a, b, mode = 'manual', meters = '') {
      lat.value = Number(a).toFixed(6); lng.value = Number(b).toFixed(6);
      source.value = mode; accuracy.value = meters; confirmed.checked = false;
      updateLink();
      if (marker) marker.setLatLng([a, b]);
      if (map) map.setView([a, b], 18);
      root.dispatchEvent(new Event('change', { bubbles: true }));
    }
    [lat, lng].forEach(input => input.addEventListener('input', () => {
      stop(); source.value = 'manual'; accuracy.value = ''; confirmed.checked = false; updateLink();
      if (valid() && marker) marker.setLatLng([Number(lat.value), Number(lng.value)]);
      say('Koordinat diubah. Periksa posisi rumah dan konfirmasikan kembali.');
    }));
    gps.addEventListener('click', () => {
      if (!window.isSecureContext || !navigator.geolocation) return say('GPS memerlukan HTTPS dan izin lokasi. Gunakan peta jika GPS tidak tersedia.', true);
      stop(); best = null; gps.disabled = true;
      say('Mencari GPS terbaik, maksimal 20 detik. Berdirilah di depan rumah pelanggan.');
      const finish = () => {
        stop();
        if (!best) return say('GPS belum ditemukan. Aktifkan lokasi atau tentukan titik melalui peta.', true);
        setPoint(best.latitude, best.longitude, 'gps', Math.round(best.accuracy));
        say(`Akurasi GPS ±${Math.round(best.accuracy)} meter. ${best.accuracy > 50 ? 'Terlalu lebar; koreksi pin di peta sebelum konfirmasi.' : 'Periksa titik rumah, lalu centang konfirmasi.'}`, best.accuracy > 50);
      };
      timer = setTimeout(finish, 20000);
      watchId = navigator.geolocation.watchPosition(position => {
        const point = position.coords;
        if (!Number.isFinite(point.accuracy) || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
        if (!best || point.accuracy < best.accuracy) best = point;
        if (point.accuracy <= 25) finish();
      }, error => {
        if (best) return finish();
        stop();
        say(error.code === 1 ? 'Izin lokasi ditolak. Aktifkan Lokasi akurat di pengaturan aplikasi/browser atau pilih pin manual.' : 'GPS tidak tersedia. Coba di luar ruangan atau pilih pin rumah manual.', true);
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    });
    root.querySelector('[data-location-map-button]').addEventListener('click', async () => {
      stop();
      try {
        const L = await leaflet(); mapBox.hidden = false;
        const point = valid() ? [Number(lat.value), Number(lng.value)] : [-7.14, 107.0];
        if (!map) {
          map = L.map(mapBox).setView(point, valid() ? 18 : 12);
          const street = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap contributors', maxZoom: 19 });
          const satellite = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', { attribution: '&copy; Google', maxZoom: 20, subdomains: ['mt0', 'mt1', 'mt2', 'mt3'] });
          satellite.addTo(map);
          L.control.layers({ 'Satelit': satellite, 'Peta jalan': street }, null, { collapsed: false }).addTo(map);
          marker = L.marker(point, { draggable: true }).addTo(map);
          const choose = p => { setPoint(p.lat, p.lng); say('Pin dipilih manual. Pastikan tepat di rumah, lalu centang konfirmasi.'); };
          map.on('click', event => choose(event.latlng));
          marker.on('dragend', () => choose(marker.getLatLng()));
        }
        setTimeout(() => map.invalidateSize(), 100);
        say('Klik rumah di peta atau geser pin. Membuka peta saja tidak menetapkan lokasi.');
      } catch (error) { say(error.message, true); }
    });
    form.addEventListener('submit', event => {
      if (!valid() || !confirmed.checked || (source.value === 'gps' && (!accuracy.value || Number(accuracy.value) > 50))) {
        event.preventDefault(); root.scrollIntoView({ behavior: 'smooth', block: 'center' });
        say('Lokasi belum siap. Periksa koordinat, koreksi GPS yang meleset, dan centang konfirmasi rumah.', true);
      }
    }, true);
    window.addEventListener('pagehide', stop);
    updateLink();
  });
})();
