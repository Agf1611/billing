(function () {
  'use strict';

  if (window.SickasImagePreview) return;

  const IMAGE_PATH_RE = /\.(?:avif|gif|jpe?g|png|webp)(?:$|[?#])/i;
  let overlay = null;
  let previewImage = null;
  let previewTitle = null;
  let previewStatus = null;
  let originalLink = null;
  let previousFocus = null;
  let previousOverflow = '';

  function append(parent, tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    parent.appendChild(element);
    return element;
  }

  function installStyles() {
    if (document.getElementById('sickas-image-preview-style')) return;
    const style = document.createElement('style');
    style.id = 'sickas-image-preview-style';
    style.textContent = `
      .sickas-image-preview[hidden]{display:none!important}
      .sickas-image-preview{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(12px,3vw,32px);background:rgba(7,16,34,.72);backdrop-filter:blur(8px);opacity:0;transition:opacity .18s ease}
      .sickas-image-preview.is-open{opacity:1}
      .sickas-image-preview-dialog{width:min(920px,calc(100vw - 32px));max-height:calc(100dvh - 32px);display:grid;grid-template-rows:auto minmax(0,1fr);overflow:hidden;border:1px solid rgba(255,255,255,.18);border-radius:12px;background:#fff;box-shadow:0 28px 80px rgba(2,10,28,.38);color:#17233b;transform:translateY(8px) scale(.985);transition:transform .18s ease}
      .sickas-image-preview.is-open .sickas-image-preview-dialog{transform:none}
      .sickas-image-preview-head{min-height:58px;display:flex;align-items:center;gap:12px;padding:9px 10px 9px 16px;border-bottom:1px solid #dfe6f2;background:#fff}
      .sickas-image-preview-copy{min-width:0;display:grid;gap:2px;flex:1}
      .sickas-image-preview-title{margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:800 14px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;color:#17233b}
      .sickas-image-preview-status{font:600 10px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;color:#718096}
      .sickas-image-preview-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
      .sickas-image-preview-action{width:42px;height:42px;display:grid;place-items:center;border:1px solid #d9e2ef;border-radius:8px;background:#f7f9fd;color:#17233b;text-decoration:none;cursor:pointer;font:800 20px/1 system-ui,-apple-system,"Segoe UI",sans-serif}
      .sickas-image-preview-action:hover{border-color:#155eef;background:#edf3ff;color:#0b49d6}
      .sickas-image-preview-action:focus-visible{outline:3px solid rgba(21,94,239,.25);outline-offset:2px}
      .sickas-image-preview-action svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
      .sickas-image-preview-stage{position:relative;min-height:180px;display:grid;place-items:center;overflow:auto;padding:16px;background:#eef2f8}
      .sickas-image-preview-image{display:block;max-width:100%;width:auto;height:auto;max-height:min(72dvh,720px);object-fit:contain;border-radius:8px;background:#fff;box-shadow:0 10px 32px rgba(10,28,62,.16)}
      .sickas-image-preview-image.is-loading{opacity:0}
      .sickas-image-preview-message{position:absolute;padding:10px 14px;border-radius:8px;background:rgba(255,255,255,.94);box-shadow:0 8px 24px rgba(10,28,62,.12);font:700 12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#53627a}
      .sickas-image-preview-message.is-error{color:#c52d46}
      .sickas-image-preview-lock{overflow:hidden!important}
      html[data-theme="dark"] .sickas-image-preview-dialog,body[data-theme="dark"] .sickas-image-preview-dialog{border-color:#34435a;background:#172233;color:#edf3ff}
      html[data-theme="dark"] .sickas-image-preview-head,body[data-theme="dark"] .sickas-image-preview-head{border-color:#34435a;background:#172233}
      html[data-theme="dark"] .sickas-image-preview-title,body[data-theme="dark"] .sickas-image-preview-title{color:#edf3ff}
      html[data-theme="dark"] .sickas-image-preview-status,body[data-theme="dark"] .sickas-image-preview-status{color:#9cabc1}
      html[data-theme="dark"] .sickas-image-preview-action,body[data-theme="dark"] .sickas-image-preview-action{border-color:#3c4b62;background:#202d40;color:#edf3ff}
      html[data-theme="dark"] .sickas-image-preview-stage,body[data-theme="dark"] .sickas-image-preview-stage{background:#101927}
      html[data-theme="dark"] .sickas-image-preview-message,body[data-theme="dark"] .sickas-image-preview-message{background:rgba(23,34,51,.95);color:#bac6d8}
      @media(max-width:640px){.sickas-image-preview{padding:max(10px,env(safe-area-inset-top)) 10px max(10px,env(safe-area-inset-bottom))}.sickas-image-preview-dialog{width:100%;max-height:calc(100dvh - max(20px,env(safe-area-inset-top) + env(safe-area-inset-bottom)));border-radius:10px}.sickas-image-preview-head{min-height:56px;padding-left:13px}.sickas-image-preview-stage{padding:10px}.sickas-image-preview-image{max-height:calc(100dvh - 98px);border-radius:6px}}
      @media(prefers-reduced-motion:reduce){.sickas-image-preview,.sickas-image-preview-dialog{transition:none}}
    `;
    document.head.appendChild(style);
  }

  function createIconLink(parent) {
    const link = append(parent, 'a', 'sickas-image-preview-action');
    link.target = '_blank';
    link.rel = 'noopener';
    link.dataset.imagePreview = 'off';
    link.title = 'Buka gambar asli';
    link.setAttribute('aria-label', 'Buka gambar asli di tab baru');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    for (const pathValue of ['M14 3h7v7', 'M10 14 21 3', 'M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5']) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', pathValue);
      svg.appendChild(path);
    }
    link.appendChild(svg);
    return link;
  }

  function ensurePreview() {
    if (overlay) return;
    installStyles();
    overlay = append(document.body, 'div', 'sickas-image-preview');
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'sickasImagePreviewTitle');

    const dialog = append(overlay, 'section', 'sickas-image-preview-dialog');
    const head = append(dialog, 'header', 'sickas-image-preview-head');
    const copy = append(head, 'div', 'sickas-image-preview-copy');
    previewTitle = append(copy, 'h2', 'sickas-image-preview-title', 'Preview Gambar');
    previewTitle.id = 'sickasImagePreviewTitle';
    previewStatus = append(copy, 'span', 'sickas-image-preview-status', 'Memuat gambar...');
    const actions = append(head, 'div', 'sickas-image-preview-actions');
    originalLink = createIconLink(actions);
    const closeButton = append(actions, 'button', 'sickas-image-preview-action', '×');
    closeButton.type = 'button';
    closeButton.title = 'Tutup preview';
    closeButton.setAttribute('aria-label', 'Tutup preview gambar');

    const stage = append(dialog, 'div', 'sickas-image-preview-stage');
    previewImage = append(stage, 'img', 'sickas-image-preview-image is-loading');
    previewImage.alt = '';
    const message = append(stage, 'div', 'sickas-image-preview-message', 'Memuat gambar...');

    previewImage.addEventListener('load', function () {
      previewImage.classList.remove('is-loading');
      message.hidden = true;
      previewStatus.textContent = `${previewImage.naturalWidth} × ${previewImage.naturalHeight} px`;
    });
    previewImage.addEventListener('error', function () {
      previewImage.classList.add('is-loading');
      message.hidden = false;
      message.classList.add('is-error');
      message.textContent = 'Gambar tidak dapat dimuat.';
      previewStatus.textContent = 'Gagal memuat preview';
    });
    closeButton.addEventListener('click', closePreview);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) closePreview();
    });
    overlay._message = message;
    overlay._closeButton = closeButton;
  }

  function getTitle(anchor) {
    const explicitTitle = String(anchor.dataset.imagePreviewTitle || '').trim();
    const imageAlt = String(anchor.querySelector('img')?.alt || '').trim();
    const ariaLabel = String(anchor.getAttribute('aria-label') || '').trim();
    const visibleText = String(anchor.textContent || '').trim().replace(/\s+/g, ' ');
    return explicitTitle || imageAlt || ariaLabel || visibleText || 'Preview Gambar';
  }

  function canPreview(anchor) {
    if (!anchor || anchor.hasAttribute('download') || anchor.dataset.imagePreview === 'off') return false;
    const href = String(anchor.getAttribute('href') || '').trim();
    if (!href || href.startsWith('#')) return false;
    let parsed;
    try {
      parsed = new URL(href, window.location.href);
    } catch (_) {
      return false;
    }
    if (!['http:', 'https:', 'blob:', 'data:'].includes(parsed.protocol)) return false;
    if (anchor.dataset.imagePreview !== undefined) return true;
    const isImagePath = IMAGE_PATH_RE.test(parsed.pathname + parsed.search + parsed.hash);
    return isImagePath && (anchor.target === '_blank' || Boolean(anchor.querySelector('img')));
  }

  function openPreview(url, title, trigger) {
    ensurePreview();
    previousFocus = trigger || document.activeElement;
    previousOverflow = document.documentElement.style.overflow;
    previewTitle.textContent = title || 'Preview Gambar';
    previewStatus.textContent = 'Memuat gambar...';
    originalLink.href = url;
    overlay._message.hidden = false;
    overlay._message.classList.remove('is-error');
    overlay._message.textContent = 'Memuat gambar...';
    previewImage.classList.add('is-loading');
    previewImage.alt = title || 'Preview gambar';
    previewImage.src = url;
    overlay.hidden = false;
    document.documentElement.classList.add('sickas-image-preview-lock');
    document.documentElement.style.overflow = 'hidden';
    requestAnimationFrame(function () {
      overlay.classList.add('is-open');
      overlay._closeButton.focus({ preventScroll: true });
    });
  }

  function closePreview() {
    if (!overlay || overlay.hidden) return;
    overlay.classList.remove('is-open');
    document.documentElement.classList.remove('sickas-image-preview-lock');
    document.documentElement.style.overflow = previousOverflow;
    window.setTimeout(function () {
      if (overlay.classList.contains('is-open')) return;
      overlay.hidden = true;
      previewImage.removeAttribute('src');
    }, 190);
    if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
  }

  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest('a');
    if (!canPreview(anchor)) return;
    event.preventDefault();
    openPreview(anchor.href, getTitle(anchor), anchor);
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && overlay && !overlay.hidden) closePreview();
  });

  window.SickasImagePreview = {
    open: function (url, title) {
      openPreview(String(url || ''), String(title || 'Preview Gambar'), document.activeElement);
    },
    close: closePreview
  };
})();
