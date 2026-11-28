(() => {
  const THEME_KEY = 'tech-portal-theme';
  const KEYBOARD_CLASS = 'tech-keyboard-open';
  const editableSelector = 'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select, [contenteditable="true"]';

  function readTheme() {
    try {
      return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
    } catch (_) {
      return 'light';
    }
  }

  function syncThemeControls(theme) {
    const isDark = theme === 'dark';
    document.querySelectorAll('[data-tech-theme-toggle]').forEach((button) => {
      button.setAttribute('aria-label', isDark ? 'Gunakan tema terang' : 'Gunakan tema gelap');
      const icon = button.querySelector('[data-tech-theme-icon]') || button.querySelector('i');
      const label = button.querySelector('[data-tech-theme-label]');
      if (icon) icon.className = isDark ? 'bi bi-sun' : 'bi bi-moon-stars';
      if (label) label.textContent = isDark ? 'Tema Terang' : 'Tema Gelap';
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0f171d' : '#119bb5');
    syncThemeControls(theme);
  }

  function toggleTheme() {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (_) {}
  }

  function updateViewport() {
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    document.documentElement.style.setProperty('--tech-viewport-height', `${Math.round(height)}px`);

    const activeElement = document.activeElement;
    const editing = activeElement instanceof Element && activeElement.matches(editableSelector);
    const reducedHeight = viewport && viewport.height < window.innerHeight - 140;
    const compactInput = window.matchMedia('(max-width: 760px)').matches;
    document.body.classList.toggle(KEYBOARD_CLASS, Boolean(editing && (reducedHeight || compactInput)));
  }

  function resizeTextarea(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight + 2, 120)}px`;
  }

  function initAutoGrow() {
    document.querySelectorAll('[data-tech-autogrow], .tech-textarea-grow').forEach((textarea) => {
      if (!(textarea instanceof HTMLTextAreaElement) || textarea.dataset.techAutogrowReady === 'true') return;
      textarea.dataset.techAutogrowReady = 'true';
      textarea.style.overflowY = 'auto';
      textarea.addEventListener('input', () => resizeTextarea(textarea));
      resizeTextarea(textarea);
    });
  }

  function initLoadingForms() {
    document.querySelectorAll('form:not([data-tech-no-loading])').forEach((form) => {
      if (form.dataset.techLoadingReady === 'true') return;
      form.dataset.techLoadingReady = 'true';
      form.addEventListener('submit', (event) => {
        if (event.defaultPrevented) return;
        if (form.dataset.evidenceUploading === 'true') {
          event.preventDefault();
          const evidenceInput = form.querySelector('[data-tech-evidence-input]');
          const status = evidenceInput
            ? document.querySelector(evidenceInput.dataset.techEvidenceStatus || '')
            : null;
          status?.classList.add('is-uploading');
          const statusText = status?.querySelector('span') || status;
          if (statusText) statusText.textContent = 'Tunggu sebentar, foto masih diunggah ke server.';
          return;
        }
        if (form.checkValidity && !form.checkValidity()) return;
        if (form.dataset.submitting === 'true') {
          event.preventDefault();
          return;
        }

        const button = event.submitter instanceof HTMLButtonElement
          ? event.submitter
          : form.querySelector('button[type="submit"]');
        if (!button || button.disabled) return;
        // Let page-specific validation finish; keep the submitter's name/value in FormData.
        window.setTimeout(() => {
          if (event.defaultPrevented || form.dataset.submitting === 'true') return;
          form.dataset.submitting = 'true';
          button.dataset.originalHtml = button.innerHTML;
          button.dataset.techSubmittingButton = 'true';
          button.setAttribute('aria-disabled', 'true');
          button.setAttribute('aria-busy', 'true');
          button.replaceChildren();
          const spinner = document.createElement('span');
          spinner.className = 'spinner-border spinner-border-sm';
          spinner.setAttribute('aria-hidden', 'true');
          button.append(spinner, document.createTextNode(' Memproses...'));
        }, 0);
      });
    });
  }

  function initFileInputs() {
    document.querySelectorAll('input[type="file"][data-tech-file-preview]').forEach((input) => {
      if (input.dataset.techPreviewReady === 'true') return;
      input.dataset.techPreviewReady = 'true';
      input.addEventListener('change', () => {
        const target = document.querySelector(input.dataset.techFilePreview || '');
        const file = input.files && input.files[0];
        if (input.dataset.previewUrl) URL.revokeObjectURL(input.dataset.previewUrl);
        if (!target) return;
        if (target instanceof HTMLImageElement) {
          input.dataset.previewUrl = file ? URL.createObjectURL(file) : '';
          target.src = input.dataset.previewUrl;
        }
      });
    });
  }

  function initEvidenceInputs() {
    document.querySelectorAll('input[type="file"][data-tech-evidence-input]').forEach((input) => {
      if (input.dataset.techEvidenceReady === 'true') return;
      input.dataset.techEvidenceReady = 'true';
      const status = document.querySelector(input.dataset.techEvidenceStatus || '');
      const initialText = status?.textContent || '';
      const maxFiles = Math.max(1, Number(input.dataset.maxFiles || 5) || 5);

      const setStatus = (message, state = '') => {
        status?.classList.remove('is-ready', 'is-error', 'is-uploading');
        if (state) status?.classList.add(`is-${state}`);
        const statusText = status?.querySelector('span') || status;
        if (statusText) statusText.textContent = message;
      };

      const validate = () => {
        const files = Array.from(input.files || []);
        input.setCustomValidity('');
        if (!files.length) {
          setStatus(initialText);
          return null;
        }
        if (files.length > maxFiles) {
          const message = `Maksimal ${maxFiles} foto. Kurangi jumlah foto yang dipilih.`;
          input.setCustomValidity(message);
          setStatus(message, 'error');
          return null;
        }
        const invalid = files.find((file) => {
          const mime = String(file.type || '').toLowerCase();
          const name = String(file.name || '').toLowerCase();
          return mime
            ? !/^image\/(jpe?g|png|webp)$/i.test(mime)
            : !/\.(jpe?g|png|webp)$/i.test(name);
        });
        if (invalid) {
          const message = `File ${invalid.name || 'terpilih'} bukan JPG, PNG, atau WebP.`;
          input.setCustomValidity(message);
          setStatus(message, 'error');
          return null;
        }
        const oversized = files.find((file) => Number(file.size || 0) > 12 * 1024 * 1024);
        if (oversized) {
          const message = `File ${oversized.name || 'terpilih'} lebih dari 12 MB.`;
          input.setCustomValidity(message);
          setStatus(message, 'error');
          return null;
        }
        setStatus(`${files.length} foto siap diunggah: ${files.map((file) => file.name).join(', ')}`, 'ready');
        return files;
      };

      input.addEventListener('change', async () => {
        const files = validate();
        const uploadUrl = String(input.dataset.techEvidenceUploadUrl || '').trim();
        if (!files || !uploadUrl) return;

        const form = input.closest('form');
        const payload = new FormData();
        files.forEach((file) => payload.append('evidence', file, file.name));
        input.setAttribute('aria-busy', 'true');
        input.disabled = true;
        if (form) form.dataset.evidenceUploading = 'true';
        setStatus(`Mengunggah ${files.length} foto ke server...`, 'uploading');
        const controller = new AbortController();
        const uploadTimeout = window.setTimeout(() => controller.abort(), 25000);
        try {
          const response = await fetch(uploadUrl, {
            method: 'POST',
            body: payload,
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
            signal: controller.signal
          });
          const result = await response.json().catch(() => null);
          if (!response.ok || !result?.ok) throw new Error(result?.message || `Upload gagal (${response.status}).`);
          const count = Number(result.state?.evidenceCount || files.length);
          input.value = '';
          input.required = false;
          input.dataset.serverEvidenceCount = String(count);
          setStatus(`${count} foto sudah diterima dan tersimpan di server.`, 'ready');
        } catch (error) {
          input.setCustomValidity('');
          setStatus(`${error.message || 'Foto gagal diunggah.'} Foto tetap dipilih dan akan dicoba lagi saat hasil pekerjaan dikirim.`, 'error');
        } finally {
          window.clearTimeout(uploadTimeout);
          input.disabled = false;
          input.removeAttribute('aria-busy');
          if (form) form.dataset.evidenceUploading = 'false';
        }
      });
    });
  }

  function resetSubmittingForms() {
    document.querySelectorAll('form[data-submitting="true"]').forEach((form) => {
      form.dataset.submitting = 'false';
      const button = form.querySelector('[data-tech-submitting-button]');
      if (!button) return;
      button.removeAttribute('aria-disabled');
      button.removeAttribute('aria-busy');
      delete button.dataset.techSubmittingButton;
      if (button.dataset.originalHtml) button.innerHTML = button.dataset.originalHtml;
    });
  }

  function cleanTransientLayers() {
    document.querySelectorAll('.modal.show, .offcanvas.show').forEach((element) => {
      window.bootstrap?.Modal?.getInstance(element)?.hide();
      window.bootstrap?.Offcanvas?.getInstance(element)?.hide();
    });
    document.querySelectorAll('.modal-backdrop, .offcanvas-backdrop').forEach((backdrop) => backdrop.remove());
    document.body.classList.remove('modal-open');
    document.body.style.removeProperty('overflow');
    document.body.style.removeProperty('padding-right');
  }

  function initTaskSearch() {
    const input = document.querySelector('[data-tech-task-search]');
    if (!input) return;
    const rows = Array.from(document.querySelectorAll('[data-tech-search-row]'));
    const count = document.querySelector('[data-tech-search-count]');
    const normalize = (value) => String(value || '').toLocaleLowerCase('id-ID').trim();
    const indexedRows = rows.map((row) => ({ row, text: normalize(row.dataset.searchText) }));
    function filter() {
      const words = normalize(input.value).split(/\s+/).filter(Boolean);
      let visible = 0;
      indexedRows.forEach(({ row, text }) => {
        row.hidden = !words.every((word) => text.includes(word));
        if (!row.hidden) visible += 1;
      });
      if (count) count.textContent = visible === 0 && words.length
        ? 'Tidak ada tugas yang cocok. Coba kata lain atau ubah filter status.'
        : `${visible} dari ${rows.length} tugas ditampilkan`;
    }
    input.addEventListener('input', filter);
    filter();
  }

  function syncNetworkNotice() {
    document.querySelectorAll('[data-tech-offline]').forEach((notice) => {
      notice.hidden = navigator.onLine !== false;
    });
  }

  window.addEventListener('online', syncNetworkNotice);
  window.addEventListener('offline', syncNetworkNotice);

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(readTheme());
    updateViewport();
    initAutoGrow();
    initEvidenceInputs();
    initLoadingForms();
    initFileInputs();
    initTaskSearch();
    syncNetworkNotice();

    document.addEventListener('click', (event) => {
      const toggle = event.target.closest('[data-tech-theme-toggle]');
      if (toggle) toggleTheme();
    });
    document.addEventListener('focusin', updateViewport);
    document.addEventListener('focusout', () => window.setTimeout(updateViewport, 80));
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted) cleanTransientLayers();
    resetSubmittingForms();
    updateViewport();
  });
})();
