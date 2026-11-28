const MAX_FAILURES = 5;
const LOCK_DURATION_MS = 10 * 60 * 1000;
const SESSION_KEY = '_customerDeletePasswordGuard';

function readState(req) {
  const state = req?.session?.[SESSION_KEY];
  return state && typeof state === 'object' ? state : {};
}

function clearState(req) {
  if (req?.session) delete req.session[SESSION_KEY];
}

function verifyCustomerDeletionPassword(req, password, verifyPassword) {
  if (!req?.session?.isAdmin) {
    return { ok: false, code: 'admin_required', message: 'Penghapusan pelanggan hanya dapat dilakukan oleh admin utama.' };
  }
  if (typeof verifyPassword !== 'function') {
    return { ok: false, code: 'verification_unavailable', message: 'Verifikasi password admin tidak tersedia.' };
  }

  const now = Date.now();
  const state = readState(req);
  const blockedUntil = Number(state.blockedUntil || 0) || 0;
  if (blockedUntil > now) {
    const remainingMinutes = Math.max(1, Math.ceil((blockedUntil - now) / 60000));
    return {
      ok: false,
      code: 'locked',
      message: `Terlalu banyak percobaan password salah. Coba lagi dalam ${remainingMinutes} menit.`
    };
  }

  const candidate = String(password || '');
  if (candidate && verifyPassword(candidate) === true) {
    clearState(req);
    return { ok: true, code: 'verified' };
  }

  const failures = Math.max(0, Number(state.failures || 0) || 0) + 1;
  if (failures >= MAX_FAILURES) {
    req.session[SESSION_KEY] = { failures, blockedUntil: now + LOCK_DURATION_MS };
    return {
      ok: false,
      code: 'locked',
      message: 'Password admin salah. Penghapusan pelanggan dikunci selama 10 menit.'
    };
  }

  req.session[SESSION_KEY] = { failures, blockedUntil: 0 };
  return {
    ok: false,
    code: candidate ? 'invalid_password' : 'password_required',
    message: candidate
      ? `Password admin salah. Tersisa ${MAX_FAILURES - failures} percobaan.`
      : 'Masukkan password admin untuk menghapus pelanggan.'
  };
}

module.exports = {
  LOCK_DURATION_MS,
  MAX_FAILURES,
  verifyCustomerDeletionPassword
};
