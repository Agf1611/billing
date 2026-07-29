function getOnLoginScript(profileOrScript) {
  if (profileOrScript && typeof profileOrScript === 'object') {
    return String(profileOrScript.onLogin || profileOrScript['on-login'] || '');
  }
  return String(profileOrScript || '');
}

function parseMikhmonVoucherMeta(profileOrScript) {
  const script = getOnLoginScript(profileOrScript);
  if (!script) return null;

  const match = script.match(/["']?,rem,.*?,(.*?),(.*?),.*?["']?/i);
  if (!match) return null;

  const validity = String(match[1] || '').trim();
  const price = Number(String(match[2] || '').replace(/[^\d]/g, '')) || 0;
  return validity ? { validity, price } : null;
}

function usesMikhmonAutoRemove(profileOrScript) {
  const script = getOnLoginScript(profileOrScript);
  if (!script) return false;
  return Boolean(parseMikhmonVoucherMeta(script)) || script.toLowerCase().includes(',rem,');
}

function buildHotspotVoucherUser({
  code,
  password,
  profile,
  validity = '',
  trackingComment = '',
  onLogin = '',
  mikhmonManaged = false,
  server = 'all'
} = {}) {
  const payload = {
    server,
    name: String(code || '').trim(),
    password: String(password || code || '').trim(),
    profile: String(profile || '').trim()
  };

  if (validity) payload['limit-uptime'] = String(validity).trim();

  // Skrip Mikhmon memakai comment kosong/penanda "vc" untuk memulai scheduler
  // penghapusan saat login pertama. Metadata aplikasi tetap disimpan di database.
  if (trackingComment && !mikhmonManaged && !usesMikhmonAutoRemove(onLogin)) {
    payload.comment = String(trackingComment);
  }

  return payload;
}

module.exports = {
  getOnLoginScript,
  parseMikhmonVoucherMeta,
  usesMikhmonAutoRemove,
  buildHotspotVoucherUser
};
