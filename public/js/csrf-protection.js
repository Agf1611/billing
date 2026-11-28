(function installCsrfProtection() {
  'use strict';

  var meta = document.querySelector('meta[name="csrf-token"]');
  var token = meta ? String(meta.content || '') : '';
  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  var nativeFormSubmit = window.HTMLFormElement ? HTMLFormElement.prototype.submit : null;
  var refreshPromise = null;

  function isUnsafe(method) {
    return ['POST', 'PUT', 'PATCH', 'DELETE'].indexOf(String(method || 'GET').toUpperCase()) !== -1;
  }

  function isSameOrigin(url) {
    try {
      return new URL(url, window.location.href).origin === window.location.origin;
    } catch (_error) {
      return true;
    }
  }

  function ensureFormToken(form) {
    if (!form || !isUnsafe(form.getAttribute('method') || 'GET')) return;
    var input = form.querySelector('input[name="_csrf"]');
    if (!input) {
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = '_csrf';
      form.appendChild(input);
    }
    input.value = token;
  }

  function applyToken(nextToken) {
    var normalized = String(nextToken || '');
    if (!normalized) return token;
    token = normalized;
    if (meta) meta.content = token;
    document.querySelectorAll('form').forEach(ensureFormToken);
    return token;
  }

  function refreshToken() {
    if (!nativeFetch) return Promise.resolve(token);
    if (refreshPromise) return refreshPromise;
    refreshPromise = nativeFetch('/api/csrf-token', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      if (!response.ok) throw new Error('Gagal memperbarui sesi keamanan.');
      return response.json();
    }).then(function (payload) {
      return applyToken(payload && payload.csrfToken);
    }).finally(function () {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  document.querySelectorAll('form').forEach(ensureFormToken);

  if (nativeFormSubmit) {
    HTMLFormElement.prototype.submit = function csrfCompatibleSubmit() {
      var form = this;
      if (!isUnsafe(form.getAttribute('method') || 'GET')) return nativeFormSubmit.call(form);
      if (typeof form.requestSubmit === 'function') return form.requestSubmit();

      return refreshToken().catch(function () {
        return token;
      }).then(function () {
        ensureFormToken(form);
        return nativeFormSubmit.call(form);
      });
    };
  }

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !isUnsafe(form.getAttribute('method') || 'GET')) return;
    if (form.__csrfReadyToSubmit) {
      form.__csrfReadyToSubmit = false;
      ensureFormToken(form);
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    if (form.__csrfRefreshing) return;
    form.__csrfRefreshing = true;
    var submitter = event.submitter;
    refreshToken().catch(function () {
      return token;
    }).then(function () {
      ensureFormToken(form);
      form.__csrfReadyToSubmit = true;
      form.__csrfRefreshing = false;
      if (typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit(submitter || undefined);
          return;
        } catch (_error) {
          form.requestSubmit();
          return;
        }
      }
      if (nativeFormSubmit) nativeFormSubmit.call(form);
      else form.submit();
    });
  }, true);

  if (nativeFetch) {
    window.fetch = function csrfFetch(input, init) {
      var options = Object.assign({}, init || {});
      var method = options.method || (input && input.method) || 'GET';
      var url = typeof input === 'string' ? input : (input && input.url) || window.location.href;
      if (isUnsafe(method) && isSameOrigin(url)) {
        return refreshToken().catch(function () {
          return token;
        }).then(function () {
          var headers = new Headers(options.headers || (input && input.headers) || {});
          headers.set('X-CSRF-Token', token);
          options.headers = headers;
          return nativeFetch(input, options);
        });
      }
      return nativeFetch(input, options);
    };
  }

  if (window.XMLHttpRequest) {
    var nativeOpen = XMLHttpRequest.prototype.open;
    var nativeSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function csrfOpen(method, url) {
      this.__csrfUnsafe = isUnsafe(method) && isSameOrigin(url);
      return nativeOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function csrfSend() {
      if (this.__csrfUnsafe) this.setRequestHeader('X-CSRF-Token', token);
      return nativeSend.apply(this, arguments);
    };
  }

  window.refreshCsrfToken = refreshToken;
})();
