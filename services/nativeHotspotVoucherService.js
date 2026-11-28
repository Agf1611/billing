const crypto = require('crypto');
const { parseRouterDurationSeconds } = require('./mikhmonVoucherService');

const PACKAGES = [
  { names: ['2rb', '2RB'], seconds: 10800, profile: 'SICKAS-NATIVE-2rb' },
  { names: ['5rb'], seconds: 86400, profile: 'SICKAS-NATIVE-5rb' },
  { names: ['5RB'], seconds: 86400, profile: 'SICKAS-NATIVE-5RB' },
  { names: ['8rb'], seconds: 172800, profile: 'SICKAS-NATIVE-8rb' },
  { names: ['8RB'], seconds: 172800, profile: 'SICKAS-NATIVE-8RB' },
  { names: ['20rb', '20RB'], seconds: 604800, profile: 'SICKAS-NATIVE-20rb' }
];

function resolvePackage(voucher) {
  if (voucher?.unlimited || Number(voucher?.simultaneousUse || voucher?.simultaneous_use || 1) !== 1) return null;
  const name = String(voucher?.profile || '').trim();
  const seconds = parseRouterDurationSeconds(voucher?.validity);
  return PACKAGES.find(p => (p.names.includes(name) || p.profile === name) && p.seconds === seconds) || null;
}

function nativeRouterId() {
  const id = Number(process.env.HOTSPOT_NATIVE_ROUTER_ID);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function shouldProvision(voucher, action = 'sync') {
  // ponytail: migrate the four standard packages first; retain legacy RADIUS for custom packages until audited.
  return Boolean(nativeRouterId() && action === 'sync' && resolvePackage(voucher)
    && /^(public-order|agent-single|agent-batch|admin-native):/.test(String(voucher?.requestId || '')));
}

function metadata(comment) {
  const match = /^snv1:(\d+)\|(bill\d+:[a-f0-9]{32})$/.exec(String(comment || ''));
  if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
  return { expires: Number(match[1]), owner: match[2] };
}

function createService({ connect, routerId, source, now = () => Math.floor(Date.now() / 1000) }) {
  if (!/^bill\d+$/.test(source) || !Number.isSafeInteger(routerId) || routerId < 1) throw Error('Konfigurasi voucher lokal tidak valid');
  const lookup = (menu, username) => menu.where('name', username).get({
    proplist: ['.id', 'name', 'profile', 'server', 'comment', 'disabled', 'uptime', 'limit-uptime']
  });

  async function provision(voucher) {
    const pack = resolvePackage(voucher);
    const username = String(voucher?.username || voucher?.name || '').trim();
    const password = String(voucher?.password || '').trim();
    const requestId = String(voucher?.requestId || '');
    if (!pack || !/^[A-Za-z0-9_.@-]{1,64}$/.test(username) || !password || password.length > 128
      || !/^[A-Za-z0-9_.:@/-]{1,128}$/.test(requestId)) throw Error('Data voucher lokal tidak valid');
    const owner = `${source}:${crypto.createHash('sha256').update(JSON.stringify([
      requestId, username, password, pack.profile, pack.seconds
    ])).digest('hex').slice(0, 32)}`;
    const matches = row => row && row.profile === pack.profile && String(row.server || 'all') === 'all'
      && metadata(row.comment)?.owner === owner;
    const conflict = () => Object.assign(Error(`Hotspot user ${username} already exists with another owner`), { code: 'HOTSPOT_USER_EXISTS' });
    let conn;
    try {
      conn = await connect(routerId);
      const menu = conn.client.menu('/ip/hotspot/user');
      const found = await lookup(menu, username);
      if (found.length) {
        if (found.length !== 1 || !matches(found[0])) throw conflict();
        // A retry never resets expiry, usage, password, or an administrator's disabled state.
        return { ok: true, provider: 'mikrotik-native', alreadyExists: true, routerId };
      }
      const profiles = await conn.client.menu('/ip/hotspot/user/profile').where('name', pack.profile).get();
      if (profiles.length !== 1) throw Error(`Profil voucher lokal ${pack.profile} belum siap`);
      try {
        await menu.add({ name: username, password, profile: pack.profile, server: 'all',
          comment: `snv1:0|${owner}`, 'limit-uptime': `${pack.seconds}s`, disabled: voucher.enabled === false ? 'yes' : 'no' });
      } catch (error) {
        let verified;
        try { verified = await lookup(menu, username); }
        catch (_) { throw Object.assign(Error(`Status penerbitan voucher ${username} belum dapat dipastikan; gunakan kode yang sama saat mencoba ulang`), { code: 'MIKROTIK_ADD_UNCERTAIN' }); }
        if (verified.length !== 1 || !matches(verified[0])) {
          if (verified.length) throw conflict();
          throw error;
        }
      }
      return { ok: true, provider: 'mikrotik-native', routerId };
    } finally { if (conn?.api) await conn.api.close(); }
  }

  async function setEnabled(username, enabled) {
    if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)) throw Error('Kode voucher tidak valid');
    let conn;
    try {
      conn = await connect(routerId);
      const menu = conn.client.menu('/ip/hotspot/user');
      const found = await lookup(menu, username);
      if (!found.length || !found.some(row => metadata(row.comment)?.owner.startsWith(`${source}:`))) return null;
      if (found.length !== 1) throw Error('Kode voucher lokal tidak unik');
      const row = found[0], meta = metadata(row.comment);
      if (enabled && meta.expires && meta.expires <= now()) throw Error('Voucher sudah kedaluwarsa; masa aktif tidak direset');
      await menu.set({ disabled: enabled ? 'no' : 'yes' }, row['.id']);
      if (!enabled) {
        for (const path of ['/ip/hotspot/active', '/ip/hotspot/cookie']) {
          const sessions = conn.client.menu(path);
          for (const session of await sessions.where('user', username).get()) await sessions.remove(session['.id']);
        }
      }
      return { success: true, provider: 'mikrotik-native', enabled };
    } finally { if (conn?.api) await conn.api.close(); }
  }

  return { provision, setEnabled };
}

function billingSource() {
  return `bill${process.env.PORT || require('../config/settingsManager').getSettingsWithCache().server_port}`;
}

function runtime() {
  return createService({ routerId: nativeRouterId(), source: billingSource(),
    connect: id => require('./mikrotikService').getConnection(id) });
}

async function getUsage() {
  if (!nativeRouterId()) return [];
  const rows = await require('./mikrotikService').getHotspotUsers(nativeRouterId(), { strict: true });
  const source = `${billingSource()}:`;
  return rows.flatMap(row => {
    const meta = metadata(row.comment);
    const pack = PACKAGES.find(p => p.profile === row.profile);
    if (!meta?.expires || !meta.owner.startsWith(source) || !pack) return [];
    return [{ username: String(row.name), first_used_at: new Date((meta.expires - pack.seconds) * 1000).toISOString().slice(0, 19).replace('T', ' ') }];
  });
}

async function findManaged(username) {
  if (!nativeRouterId() || !username) return null;
  const rows = await require('./mikrotikService').getHotspotUsersByNames([username], nativeRouterId(), { strict: true });
  const managed = rows.filter(row => metadata(row.comment));
  if (!managed.length) return null;
  if (rows.length !== 1 || !metadata(managed[0].comment).owner.startsWith(`${billingSource()}:`)) {
    throw Object.assign(Error(`Hotspot user ${username} already exists with another owner`), { code: 'HOTSPOT_USER_EXISTS' });
  }
  return managed[0];
}

module.exports = { resolvePackage, nativeRouterId, shouldProvision, metadata, createService, getUsage, findManaged,
  provision: voucher => runtime().provision(voucher),
  setEnabled: (username, enabled) => runtime().setEnabled(username, enabled) };
