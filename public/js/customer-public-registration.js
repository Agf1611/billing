(function () {
  'use strict';
  var form = document.querySelector('[data-registration-form]');
  if (!form) return;
  var termsPanel = document.querySelector('[data-registration-terms]');
  var details = document.querySelector('[data-registration-details]');
  var doc = document.querySelector('[data-terms-document]');
  var consent = document.querySelector('[data-terms-consent]');
  var next = document.querySelector('[data-terms-next]');
  var accepted = form.querySelector('[data-terms-accepted]');
  if (termsPanel && doc && consent && next && details && accepted) {
    var completedReading = false;
    function readingProgress() {
      var range = doc.scrollHeight - doc.clientHeight;
      var finished = range <= 1 || doc.scrollTop >= range - 8;
      completedReading = completedReading || finished;
      document.querySelector('[data-terms-progress]').value = completedReading ? 100 : Math.min(99, Math.round(doc.scrollTop / range * 100));
      if (finished) {
        consent.disabled = false;
        document.querySelector('[data-terms-status]').textContent = 'Selesai dibaca. Centang persetujuan untuk melanjutkan.';
      }
    }
    doc.addEventListener('scroll', readingProgress, {passive:true});
    window.addEventListener('resize', readingProgress);
    requestAnimationFrame(readingProgress);
    consent.addEventListener('change', function () { next.disabled = !consent.checked; accepted.value = consent.checked ? '1' : ''; });
    next.addEventListener('click', function () {
      if (!consent.checked || consent.disabled) return;
      termsPanel.hidden = true; details.hidden = false;
      document.querySelector('[data-terms-step]').removeAttribute('aria-current');
      document.querySelector('[data-form-step]').setAttribute('aria-current', 'step');
      form.querySelector('[name="name"]').focus();
    });
    document.querySelector('[data-terms-back]').addEventListener('click', function () {
      details.hidden = true; termsPanel.hidden = false;
      document.querySelector('[data-form-step]').removeAttribute('aria-current');
      document.querySelector('[data-terms-step]').setAttribute('aria-current', 'step');
      doc.focus(); readingProgress();
    });
    form.addEventListener('submit', function (event) {
      if (accepted.value !== '1' || !consent.checked || consent.disabled) {
        event.preventDefault(); event.stopImmediatePropagation();
        details.hidden = true; termsPanel.hidden = false; doc.focus();
      }
    });
  }
  var lat = form.querySelector('[name="lat"]'), lng = form.querySelector('[name="lng"]');
  var status = form.querySelector('[data-location-status]');
  var dialog = document.getElementById('mapPickerModal');
  var map, marker, loading;
  function validPoint() {
    return lat.value !== '' && lng.value !== '' && Number.isFinite(Number(lat.value)) && Number.isFinite(Number(lng.value)) && Math.abs(Number(lat.value)) <= 90 && Math.abs(Number(lng.value)) <= 180;
  }
  function message(text, kind) { status.textContent = text; status.className = 'location-status' + (kind ? ' is-' + kind : ''); }
  function setPoint(a, b, accuracy) {
    lat.value = Number(a).toFixed(7); lng.value = Number(b).toFixed(7);
    message('Lokasi pemasangan tersimpan.' + (accuracy ? ' Akurasi GPS ±' + Math.round(accuracy) + ' m. Periksa titik di peta.' : ''), 'ready');
  }
  if (validPoint()) message('Lokasi pemasangan tersimpan. Anda dapat menyesuaikannya di peta.', 'ready');
  function loadMap() {
    if (window.L) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(css);
      var script = document.createElement('script'); script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'; script.onload = resolve;
      script.onerror = function () { loading = null; script.remove(); reject(new Error('Peta belum dapat dimuat. Coba kembali atau gunakan lokasi GPS.')); };
      document.head.appendChild(script);
    });
    return loading;
  }
  form.querySelector('[data-location-map]').addEventListener('click', async function () {
    var button = this; button.disabled = true;
    try {
      await loadMap();
      dialog.showModal();
      var point = validPoint() ? [Number(lat.value), Number(lng.value)] : [Number(form.dataset.officeLat), Number(form.dataset.officeLng)];
      if (!map) {
        map = L.map('picker-map').setView(point, 17);
        var street = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom:19, attribution:'&copy; OpenStreetMap contributors'});
        var satellite = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {maxZoom:20, subdomains:['mt0','mt1','mt2','mt3'], attribution:'&copy; Google'});
        satellite.addTo(map);
        L.control.layers({'Satelit':satellite, 'Peta jalan':street}, null, {collapsed:false}).addTo(map);
        marker = L.marker(point, {draggable:true}).addTo(map);
        map.on('click', function (event) { marker.setLatLng(event.latlng); });
      } else { marker.setLatLng(point); map.setView(point, 17); }
      requestAnimationFrame(function () { map.invalidateSize(); });
    } catch (error) { message(error.message || 'Peta gagal dimuat. Gunakan lokasi GPS.', 'error'); }
    finally { button.disabled = false; }
  });
  dialog.querySelectorAll('[data-map-close]').forEach(function (button) { button.addEventListener('click', function () { dialog.close(); }); });
  dialog.querySelector('[data-map-confirm]').addEventListener('click', function () { if (!marker) return; var point = marker.getLatLng(); setPoint(point.lat, point.lng); dialog.close(); });
  form.querySelector('[data-location-gps]').addEventListener('click', function () {
    var button = this;
    if (!navigator.geolocation) { message('GPS tidak tersedia. Silakan tandai rumah di peta.', 'error'); return; }
    button.disabled = true; message('Mengambil lokasi. Izinkan akses lokasi jika diminta.');
    navigator.geolocation.getCurrentPosition(function (position) {
      button.disabled = false; setPoint(position.coords.latitude, position.coords.longitude, position.coords.accuracy);
    }, function () { button.disabled = false; message('Lokasi belum didapat. Aktifkan izin lokasi atau tandai rumah di peta.', 'error'); }, {enableHighAccuracy:true,timeout:15000,maximumAge:0});
  });
  form.addEventListener('submit', function (event) {
    if (!validPoint()) {
      event.preventDefault(); event.stopImmediatePropagation();
      message('Tandai titik rumah di peta atau gunakan lokasi sebelum mengirim.', 'error');
      form.querySelector('[data-location-map]').focus();
    }
  });
}());
