const net = require('net');
const { execFile } = require('child_process');
const { promisify } = require('util');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');

const execFileAsync = promisify(execFile);
const HELPER_PATH = process.env.SICKAS_WIREGUARD_HELPER || '/usr/local/sbin/sickas-wireguard-peer';
const WG_INTERFACE = 'wg-sickas';
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

function cleanText(value, max = 255) {
  return String(value || '').trim().slice(0, max);
}

function validateTunnelIp(value) {
  const ip = cleanText(value, 64);
  if (net.isIP(ip) !== 4) throw new Error('IP tunnel harus berupa alamat IPv4 yang valid.');
  const configuredPrefix = cleanText(getSetting('wireguard_tunnel_prefix', '10.77.77.'), 32) || '10.77.77.';
  if (!ip.startsWith(configuredPrefix)) {
    throw new Error(`IP tunnel harus berada pada jaringan ${configuredPrefix}0/24.`);
  }
  const last = Number(ip.split('.').pop());
  if (!Number.isInteger(last) || last < 2 || last > 254) throw new Error('Nomor host IP tunnel harus antara 2 sampai 254.');
  return ip;
}

function validatePublicKey(value) {
  const key = cleanText(value, 80);
  if (!PUBLIC_KEY_RE.test(key)) throw new Error('Public key WireGuard MikroTik tidak valid.');
  return key;
}

function normalizeAllowedIps(value) {
  const entries = String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const normalized = [];
  for (const entry of entries) {
    const match = entry.match(/^([^/]+)\/(\d{1,2})$/);
    if (!match || net.isIP(match[1]) !== 4) throw new Error(`Allowed IP "${entry}" tidak valid.`);
    const prefix = Number(match[2]);
    if (prefix < 0 || prefix > 32) throw new Error(`Prefix Allowed IP "${entry}" tidak valid.`);
    normalized.push(`${match[1]}/${prefix}`);
  }
  return [...new Set(normalized)].join(',');
}

function getRouter(id) {
  return db.prepare('SELECT * FROM routers WHERE id = ?').get(Number(id));
}

async function runHelper(args, timeout = 12000) {
  try {
    const { stdout } = await execFileAsync('sudo', ['-n', HELPER_PATH, ...args], {
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    });
    return JSON.parse(String(stdout || '{}').trim() || '{}');
  } catch (error) {
    const stderr = cleanText(error?.stderr || error?.stdout || error?.message || 'Helper WireGuard gagal dijalankan.', 1000);
    throw new Error(stderr || 'Helper WireGuard gagal dijalankan.');
  }
}

async function getServerStatus() {
  try {
    const status = await runHelper(['status']);
    return { available: true, ...status };
  } catch (error) {
    return {
      available: false,
      interface: WG_INTERFACE,
      public_key: '',
      listen_port: Number(getSetting('wireguard_endpoint_port', 51820)) || 51820,
      peers: [],
      error: error.message
    };
  }
}

function getEndpointConfig(serverStatus = {}) {
  return {
    host: cleanText(getSetting('wireguard_endpoint_host', ''), 255),
    port: Number(getSetting('wireguard_endpoint_port', serverStatus.listen_port || 51820)) || 51820,
    serverAddress: cleanText(getSetting('wireguard_server_address', '10.77.77.1'), 64) || '10.77.77.1',
    publicKey: cleanText(serverStatus.public_key, 80)
  };
}

async function getOverview(routers = []) {
  const server = await getServerStatus();
  const endpoint = getEndpointConfig(server);
  const peerMap = new Map((server.peers || []).map((peer) => [String(peer.public_key || ''), peer]));
  const items = (routers || []).map((router) => {
    const peer = peerMap.get(String(router.wg_public_key || '').trim()) || null;
    return {
      routerId: Number(router.id),
      enabled: Number(router.wg_enabled || 0) === 1,
      tunnelIp: cleanText(router.wg_tunnel_ip, 64),
      publicKey: cleanText(router.wg_public_key, 80),
      listenPort: Number(router.wg_listen_port || 51821) || 51821,
      allowedIps: cleanText(router.wg_allowed_ips, 1000),
      lastAppliedAt: router.wg_last_applied_at || null,
      lastError: cleanText(router.wg_last_error, 1000),
      live: Boolean(peer),
      latestHandshake: Number(peer?.latest_handshake || 0) || 0,
      endpoint: peer?.endpoint || '',
      transferRx: Number(peer?.transfer_rx || 0) || 0,
      transferTx: Number(peer?.transfer_tx || 0) || 0
    };
  });
  return { server, endpoint, items };
}

function buildRouterOsScript(router, input = {}, serverStatus = {}) {
  if (!router) throw new Error('Router tidak ditemukan.');
  const tunnelIp = validateTunnelIp(input.tunnel_ip || router.wg_tunnel_ip);
  const listenPort = Math.max(1024, Math.min(65535, Number(input.listen_port || router.wg_listen_port || 51821) || 51821));
  const endpoint = getEndpointConfig(serverStatus);
  if (!endpoint.host) throw new Error('Alamat publik VPS WireGuard belum diatur.');
  if (!PUBLIC_KEY_RE.test(endpoint.publicKey)) throw new Error('Public key WireGuard VPS belum tersedia.');
  const iface = `wg-sickas-${Number(router.id)}`;
  const comment = `SICKAS-VPS-${Number(router.id)}`;
  return [
    `# WireGuard SICKAS untuk ${cleanText(router.name, 80)}`,
    `:local wgName "${iface}"`,
    `/interface/wireguard`,
    `:if ([:len [find where name=$wgName]] = 0) do={ add name=$wgName listen-port=${listenPort} comment="${comment}" }`,
    `/ip/address`,
    `:if ([:len [find where interface=$wgName and address~"${tunnelIp}"]] = 0) do={ add address=${tunnelIp}/32 interface=$wgName comment="${comment}" }`,
    `/interface/wireguard/peers`,
    `:if ([:len [find where interface=$wgName and comment="${comment}"]] = 0) do={ add interface=$wgName public-key="${endpoint.publicKey}" endpoint-address=${endpoint.host} endpoint-port=${endpoint.port} allowed-address=${endpoint.serverAddress}/32 persistent-keepalive=25s comment="${comment}" }`,
    `/ip/service set [find where name="api"] port=2010 disabled=no`,
    `/ip/firewall/filter`,
    `:if ([:len [find where comment="${comment}-API"]] = 0) do={ add chain=input action=accept protocol=tcp dst-port=2010 in-interface=$wgName comment="${comment}-API" place-before=0 }`,
    `:put "Salin public-key dari hasil berikut ke panel SICKAS:"`,
    `/interface/wireguard/print detail where name=$wgName`
  ].join('\n');
}

async function applyRouterPeer(routerId, input = {}) {
  const router = getRouter(routerId);
  if (!router) throw new Error('Router tidak ditemukan.');
  const tunnelIp = validateTunnelIp(input.tunnel_ip);
  const publicKey = validatePublicKey(input.public_key);
  const allowedIps = normalizeAllowedIps(input.allowed_ips);
  const listenPort = Math.max(1024, Math.min(65535, Number(input.listen_port || 51821) || 51821));

  const duplicateIp = db.prepare('SELECT id, name FROM routers WHERE id <> ? AND wg_enabled = 1 AND wg_tunnel_ip = ?').get(router.id, tunnelIp);
  if (duplicateIp) throw new Error(`IP tunnel sudah dipakai router ${duplicateIp.name}.`);
  const duplicateKey = db.prepare('SELECT id, name FROM routers WHERE id <> ? AND wg_enabled = 1 AND wg_public_key = ?').get(router.id, publicKey);
  if (duplicateKey) throw new Error(`Public key sudah dipakai router ${duplicateKey.name}.`);

  const old = {
    enabled: Number(router.wg_enabled || 0),
    publicKey: cleanText(router.wg_public_key, 80),
    tunnelIp: cleanText(router.wg_tunnel_ip, 64),
    allowedIps: cleanText(router.wg_allowed_ips, 1000)
  };

  try {
    const result = await runHelper(['upsert', String(router.id), publicKey, tunnelIp, allowedIps || '-']);
    const updateHost = String(input.update_router_host || '') === '1';
    db.prepare(`
      UPDATE routers
      SET wg_enabled=1, wg_tunnel_ip=?, wg_public_key=?, wg_listen_port=?, wg_allowed_ips=?,
          wg_last_applied_at=CURRENT_TIMESTAMP, wg_last_error='',
          host=CASE WHEN ? = 1 THEN ? ELSE host END,
          port=CASE WHEN ? = 1 THEN 2010 ELSE port END,
          os_mode=CASE WHEN ? = 1 THEN 'routeros_v7' ELSE os_mode END
      WHERE id=?
    `).run(tunnelIp, publicKey, listenPort, allowedIps, updateHost ? 1 : 0, tunnelIp, updateHost ? 1 : 0, updateHost ? 1 : 0, router.id);
    return { ...result, router: getRouter(router.id) };
  } catch (error) {
    db.prepare('UPDATE routers SET wg_last_error=? WHERE id=?').run(cleanText(error.message, 1000), router.id);
    if (old.enabled && old.publicKey && old.tunnelIp) {
      try { await runHelper(['upsert', String(router.id), old.publicKey, old.tunnelIp, old.allowedIps || '-']); } catch (_rollbackError) {}
    }
    throw error;
  }
}

async function disableRouterPeer(routerId) {
  const router = getRouter(routerId);
  if (!router) throw new Error('Router tidak ditemukan.');
  await runHelper(['remove', String(router.id)]);
  db.prepare(`UPDATE routers SET wg_enabled=0, wg_last_applied_at=CURRENT_TIMESTAMP, wg_last_error='' WHERE id=?`).run(router.id);
  return getRouter(router.id);
}

module.exports = {
  validateTunnelIp,
  validatePublicKey,
  normalizeAllowedIps,
  getServerStatus,
  getOverview,
  buildRouterOsScript,
  applyRouterPeer,
  disableRouterPeer
};
