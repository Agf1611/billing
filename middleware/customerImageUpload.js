const multer = require('multer');

const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
const fields = [
  { name: 'house_photo_file', maxCount: 1 },
  { name: 'ktp_photo_file', maxCount: 1 }
];
const parse = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 2, fields: 120 } }).fields(fields);

function wantsJson(req) {
  return String(req.get('accept') || '').includes('application/json');
}

function customerImageUpload(req, res, next) {
  parse(req, res, error => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Foto terlalu besar. Maksimal 12 MB per foto. Pilih foto yang lebih kecil.'
      : ['LIMIT_UNEXPECTED_FILE', 'LIMIT_FILE_COUNT'].includes(error.code)
        ? 'Unggah maksimal satu foto KTP dan satu foto rumah.'
        : 'Unggahan foto tidak selesai. Pilih ulang foto lalu coba lagi.';
    if (wantsJson(req)) return res.status(422).json({ ok: false, message });
    req.session._msg = { type: 'error', text: message };
    res.redirect(req.baseUrl.startsWith('/tech') ? '/tech/customers/new' : '/admin/customers');
  });
}

function registrationResponse(req, res, redirectUrl, saved = false, registration = null) {
  const message = req.session._msg || {};
  if (!wantsJson(req)) return res.redirect(redirectUrl);
  const ok = saved || message.type === 'success';
  if (!ok) delete req.session._msg;
  res.set('Cache-Control', 'no-store');
  return res.status(ok ? 200 : 422).json({ ok, message: message.text || 'Pendaftaran belum berhasil.', fieldErrors: ok ? {} : (message.fieldErrors || {}), redirectUrl: ok ? redirectUrl : undefined, registration: ok ? registration : undefined });
}

module.exports = { customerImageUpload, registrationResponse, MAX_PHOTO_BYTES };
