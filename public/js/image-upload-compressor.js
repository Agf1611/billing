(function () {
  'use strict';

  const TARGET_BYTES = 480 * 1024;
  const DISPLAY_LIMIT_BYTES = 500 * 1024;
  const MAX_DIMENSION = 1600;
  const MIN_DIMENSION = 720;
  const QUALITY_STEPS = [0.82, 0.74, 0.66, 0.58, 0.50, 0.42];
  const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
  const pendingInputs = new WeakMap();

  function isImageInput(input) {
    if (!(input instanceof HTMLInputElement) || input.type !== 'file') return false;
    if (input.dataset.imageCompress === 'off') return false;
    if (String(input.form?.action || '').replace(/\/$/, '').endsWith('/admin/settings')) return false;
    const accept = String(input.accept || '').toLowerCase();
    return accept.includes('image/') || accept.includes('.jpg') || accept.includes('.jpeg')
      || accept.includes('.png') || accept.includes('.webp');
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function updateStatus(input, text, state) {
    input.dataset.compressionState = state || '';
    input.title = text || '';
    const selector = input.dataset.imageCompressStatus || input.dataset.techEvidenceStatus || '';
    let target = null;
    if (selector) {
      try { target = document.querySelector(selector); } catch (_error) {}
    }
    if (!target) target = input.closest('label, .fg, .pr-field, .si-field, .settlement-proof, .field')?.querySelector('[data-image-compress-message]');
    if (target) {
      target.textContent = text || '';
      target.dataset.state = state || '';
    }
    input.dispatchEvent(new CustomEvent('imagecompressionstate', {
      bubbles: true,
      detail: { state: state || '', message: text || '' }
    }));
  }

  async function loadBitmap(file) {
    if ('createImageBitmap' in window) {
      try {
        return await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch (_error) {
        try { return await createImageBitmap(file); } catch (_fallbackError) {}
      }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Foto tidak dapat dibaca oleh perangkat.'));
      };
      image.src = url;
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  function fitDimensions(width, height, maxDimension) {
    const longest = Math.max(width, height, 1);
    const scale = Math.min(1, maxDimension / longest);
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale))
    };
  }

  async function compressFile(file) {
    if (!file || !String(file.type || '').startsWith('image/')) return file;
    if (!supportedTypes.has(String(file.type || '').toLowerCase())) return file;
    if (file.size <= TARGET_BYTES && supportedTypes.has(String(file.type || '').toLowerCase())) return file;

    const image = await loadBitmap(file);
    const sourceWidth = Number(image.width || image.naturalWidth || 0);
    const sourceHeight = Number(image.height || image.naturalHeight || 0);
    if (!sourceWidth || !sourceHeight) {
      if (typeof image.close === 'function') image.close();
      throw new Error('Ukuran foto tidak dapat dibaca.');
    }

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      if (typeof image.close === 'function') image.close();
      throw new Error('Perangkat tidak mendukung kompresi gambar.');
    }

    let currentDimension = Math.min(MAX_DIMENSION, Math.max(sourceWidth, sourceHeight));
    const minimumDimension = Math.min(MIN_DIMENSION, currentDimension);
    let smallest = null;

    while (currentDimension >= minimumDimension) {
      const fitted = fitDimensions(sourceWidth, sourceHeight, currentDimension);
      canvas.width = fitted.width;
      canvas.height = fitted.height;
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, fitted.width, fitted.height);
      context.drawImage(image, 0, 0, fitted.width, fitted.height);

      for (const quality of QUALITY_STEPS) {
        const blob = await canvasToBlob(canvas, 'image/webp', quality);
        if (!blob) continue;
        if (!smallest || blob.size < smallest.size) smallest = blob;
        if (blob.size <= TARGET_BYTES) {
          if (typeof image.close === 'function') image.close();
          const baseName = String(file.name || 'gambar').replace(/\.[^.]+$/, '') || 'gambar';
          return new File([blob], `${baseName}.webp`, { type: 'image/webp', lastModified: Date.now() });
        }
      }

      if (currentDimension === minimumDimension) break;
      currentDimension = Math.max(minimumDimension, Math.floor(currentDimension * 0.84));
    }

    if (typeof image.close === 'function') image.close();
    if (smallest && smallest.size <= DISPLAY_LIMIT_BYTES) {
      const baseName = String(file.name || 'gambar').replace(/\.[^.]+$/, '') || 'gambar';
      return new File([smallest], `${baseName}.webp`, { type: 'image/webp', lastModified: Date.now() });
    }
    throw new Error('Foto belum dapat diperkecil sampai 500 KB. Pilih foto dengan resolusi lebih rendah.');
  }

  window.compressRegistrationImage = compressFile;

  function replaceFiles(input, files) {
    if (typeof DataTransfer !== 'function') return false;
    const transfer = new DataTransfer();
    files.forEach((file) => transfer.items.add(file));
    input.files = transfer.files;
    return true;
  }

  async function processInput(input) {
    const selected = Array.from(input.files || []);
    if (!selected.length) return;
    const imageCount = selected.filter((file) => supportedTypes.has(String(file.type || '').toLowerCase())).length;
    if (!imageCount) return;

    input.dataset.imageCompressing = 'true';
    updateStatus(input, `Mengompres ${imageCount} foto...`, 'working');
    const originalBytes = selected.reduce((total, file) => total + Number(file.size || 0), 0);

    try {
      const compressed = [];
      for (const file of selected) compressed.push(await compressFile(file));
      const replaced = replaceFiles(input, compressed);
      const finalFiles = replaced ? compressed : selected;
      const finalBytes = finalFiles.reduce((total, file) => total + Number(file.size || 0), 0);
      if (replaced) {
        const saved = Math.max(0, originalBytes - finalBytes);
        const message = saved > 0
          ? `Siap diunggah: ${formatBytes(finalBytes)} (hemat ${formatBytes(saved)}).`
          : `Siap diunggah: ${formatBytes(finalBytes)}.`;
        updateStatus(input, message, 'ready');
      } else {
        updateStatus(input, 'Browser lama: foto akan dikompres aman oleh server.', 'fallback');
      }
      input.dispatchEvent(new CustomEvent('imagecompressed', { bubbles: true, detail: { files: finalFiles } }));
    } catch (error) {
      updateStatus(input, error.message || 'Foto gagal dikompres. Server akan mencoba memprosesnya.', 'error');
      input.dispatchEvent(new CustomEvent('imagecompressionerror', { bubbles: true, detail: { error } }));
    } finally {
      input.dataset.imageCompressing = 'false';
    }
  }

  document.addEventListener('change', (event) => {
    const input = event.target;
    if (!isImageInput(input) || input.dataset.imageCompressionInternal === 'true') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const promise = processInput(input);
    pendingInputs.set(input, promise);
    promise.finally(() => {
      input.dataset.imageCompressionInternal = 'true';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      delete input.dataset.imageCompressionInternal;
      if (pendingInputs.get(input) === promise) pendingInputs.delete(input);
    });
  }, true);

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.imageCompressionResubmit === 'true') return;
    const inputs = Array.from(form.querySelectorAll('input[type="file"]')).filter(isImageInput);
    const pending = inputs.map((input) => pendingInputs.get(input)).filter(Boolean);
    if (!pending.length) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    Promise.allSettled(pending).then(() => {
      form.dataset.imageCompressionResubmit = 'true';
      if (typeof form.requestSubmit === 'function') form.requestSubmit(event.submitter || undefined);
      else form.submit();
      window.setTimeout(() => { delete form.dataset.imageCompressionResubmit; }, 0);
    });
  }, true);
})();
