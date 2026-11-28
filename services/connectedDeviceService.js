const { isIP } = require('node:net');

function ipv4Number(ip) {
  return isIP(ip) === 4 ? ip.split('.').reduce((n, part) => n * 256 + Number(part), 0) : null;
}

// Network ranges come from the operator's verified hotspot configuration, not hostnames.
function filterCustomerDevices(users, excludedSubnets = []) {
  const ranges = (Array.isArray(excludedSubnets) ? excludedSubnets : []).flatMap(cidr => {
    const parts = String(cidr).trim().split('/');
    const address = ipv4Number(parts[0]);
    const bits = Number(parts[1]);
    if (parts.length !== 2 || address === null || !/^\d+$/.test(parts[1]) || bits < 1 || bits > 32) return [];
    const size = 2 ** (32 - bits);
    const start = Math.floor(address / size) * size;
    return [{ start, end: start + size - 1 }];
  });
  return (Array.isArray(users) ? users : []).filter(item => {
    if (!item || typeof item !== 'object') return false;
    const ip = ipv4Number(String(item.ip || '').trim());
    return ip === null || !ranges.some(range => ip >= range.start && ip <= range.end);
  });
}

// Read-only presentation of the host list reported by ACS. No access decisions or DB writes.
function listConnectedDevices(users = []) {
  const seen = new Set();
  return (Array.isArray(users) ? users : []).slice(0, 256).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const hostname = String(item.hostname || 'Perangkat tanpa nama').trim().slice(0, 80) || 'Perangkat tanpa nama';
    const rawMac = String(item.mac || '').trim();
    const hex = rawMac.replace(/[:-]/g, '').toUpperCase();
    const mac = /^(?:[0-9a-f]{12}|(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})$/i.test(rawMac) && !/^0{12}$/.test(hex) && !(parseInt(hex.slice(0, 2), 16) & 1)
      ? hex.match(/.{2}/g).join(':') : '';
    const rawIp = String(item.ip || '').trim();
    const ip = isIP(rawIp) && !['0.0.0.0', '::'].includes(rawIp) ? rawIp : '';
    const key = mac || `${ip}|${hostname}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const iface = String(item.iface || item.connection || '').trim().slice(0, 80);
    const connection = /wifi|wi-fi|wlan|wireless|802\.11|ssid/i.test(iface) ? 'WiFi'
      : /ether|eth|lan|cable|kabel/i.test(iface) ? 'Kabel LAN' : 'Jaringan Lokal';
    const status = String(item.status || '').toLowerCase();
    return [{ hostname, mac, ip, iface, connection, status: ['online', 'offline'].includes(status) ? status : 'unknown' }];
  }).map((item, index) => ({ id: index + 1, ...item }));
}

module.exports = { listConnectedDevices, filterCustomerDevices };
