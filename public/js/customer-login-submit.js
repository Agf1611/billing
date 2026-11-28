(function () {
  'use strict';
  document.querySelectorAll('form[data-login-submit]').forEach(function (form) {
    var button = form.querySelector('button[type="submit"]');
    var status = form.querySelector('[data-login-status]');
    if (!button) return;
    var original = button.innerHTML;
    var pending = false;
    var slowTimer;
    function reset() {
      pending = false;
      clearTimeout(slowTimer);
      button.disabled = false;
      button.innerHTML = original;
      form.removeAttribute('aria-busy');
      if (status) status.textContent = '';
    }
    form.addEventListener('submit', function (event) {
      if (pending) { event.preventDefault(); return; }
      if (!form.checkValidity()) return;
      pending = true;
      button.disabled = true;
      form.setAttribute('aria-busy', 'true');
      button.textContent = '';
      var spinner = document.createElement('span');
      spinner.className = 'spinner-border spinner-border-sm me-2';
      spinner.setAttribute('aria-hidden', 'true');
      button.appendChild(spinner);
      button.appendChild(document.createTextNode(form.dataset.loginSubmit));
      if (status) status.textContent = form.dataset.loginMessage || 'Mohon tunggu sebentar.';
      // Keep the lock until navigation completes; slow delivery must not trigger another OTP.
      slowTimer = setTimeout(function () {
        if (status) status.textContent = 'Proses masih berlangsung. Tidak perlu menekan tombol lagi.';
      }, 12000);
    });
    window.addEventListener('pageshow', reset);
  });
}());
