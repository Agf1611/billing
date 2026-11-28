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

function parseRouterDurationSeconds(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return 0;
  if (/^\d{1,3}:\d{2}:\d{2}$/.test(raw)) {
    const [hours, minutes, seconds] = raw.split(':').map(Number);
    return (hours * 3600) + (minutes * 60) + seconds;
  }

  let total = 0;
  let consumed = '';
  for (const match of raw.matchAll(/(\d+)(w|d|h|m|s)/g)) {
    const amount = Number(match[1]);
    total += amount * { w: 604800, d: 86400, h: 3600, m: 60, s: 1 }[match[2]];
    consumed += match[0];
  }
  return consumed === raw ? total : 0;
}

function formatRouterDuration(value) {
  const seconds = parseRouterDurationSeconds(value);
  if (!seconds) return String(value || '').trim();
  const units = [
    ['hari', 86400],
    ['jam', 3600],
    ['menit', 60],
    ['detik', 1]
  ];
  let remaining = seconds;
  const parts = [];
  for (const [label, size] of units) {
    const amount = Math.floor(remaining / size);
    if (!amount) continue;
    parts.push(`${amount} ${label}`);
    remaining -= amount * size;
    if (parts.length >= 2) break;
  }
  return parts.join(' ');
}

function findHotspotUserProfile(profiles, requestedName, configuredValidity = '') {
  const requested = String(requestedName || '').trim();
  const rows = Array.isArray(profiles) ? profiles : [];
  const normalized = requested.toLowerCase();
  const matches = rows.filter((profile) => String(profile?.name || '').trim().toLowerCase() === normalized);
  if (!matches.length) return null;

  const configuredSeconds = parseRouterDurationSeconds(configuredValidity);
  if (configuredSeconds) {
    const matchingValidity = matches.filter((profile) => {
      const validity = parseMikhmonVoucherMeta(profile)?.validity;
      return parseRouterDurationSeconds(validity) === configuredSeconds;
    });
    if (matchingValidity.length === 1) return matchingValidity[0];
    const exactMatchingValidity = matchingValidity.find((profile) => String(profile?.name || '').trim() === requested);
    if (exactMatchingValidity) return exactMatchingValidity;
  }

  const exact = matches.find((profile) => String(profile?.name || '').trim() === requested);
  if (exact) return exact;
  return matches.length === 1 ? matches[0] : null;
}

function resolveVoucherProfile(profiles, requestedName, configuredValidity = '') {
  const requested = String(requestedName || '').trim();
  const profile = findHotspotUserProfile(profiles, requested, configuredValidity);
  if (!profile) {
    throw new Error(`Profil hotspot "${requested || '-'}" tidak ditemukan secara unik di MikroTik.`);
  }

  const configured = String(configuredValidity || '').trim();
  const metadata = parseMikhmonVoucherMeta(profile);
  const routerValidity = String(metadata?.validity || '').trim();
  const configuredSeconds = parseRouterDurationSeconds(configured);
  const routerSeconds = parseRouterDurationSeconds(routerValidity);

  if (configured && !configuredSeconds) {
    throw new Error(`Masa aktif paket "${configured}" tidak valid.`);
  }
  if (routerValidity && !routerSeconds) {
    throw new Error(`Masa aktif profil MikroTik "${routerValidity}" tidak valid.`);
  }
  if (configuredSeconds && routerSeconds && configuredSeconds !== routerSeconds) {
    throw new Error(
      `Masa aktif ${requested} tidak sinkron: pengaturan agen ${formatRouterDuration(configured)}, ` +
      `profil MikroTik ${formatRouterDuration(routerValidity)}. Samakan pengaturan sebelum membuat voucher.`
    );
  }

  const validity = routerValidity || configured;
  if (!parseRouterDurationSeconds(validity)) {
    throw new Error(`Masa aktif profil ${requested} belum diatur.`);
  }

  return {
    profile,
    profileName: String(profile.name || requested).trim(),
    validity,
    metadata
  };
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
    __radiusVoucher: true,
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
  parseRouterDurationSeconds,
  formatRouterDuration,
  findHotspotUserProfile,
  resolveVoucherProfile,
  usesMikhmonAutoRemove,
  buildHotspotVoucherUser
};
