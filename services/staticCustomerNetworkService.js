const { isIP } = require('node:net');

function pair(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split('/');
  return parts.map(value => Math.max(0, Number(value) || 0));
}

function summarizeStaticProbe(ip, replies, queues = [], arp = []) {
  const received = replies.some(row => Number(row.received || 0) > 0 ||
    (row.time && !row.status && (row.host === ip || row.address === ip)));
  // A configured queue or an old ARP/Hotspot entry is not proof of connectivity.
  const queue = queues.find(row => String(row.target || '').split(',').some(target => target.trim() === `${ip}/32`));
  const [upload = 0, download = 0] = pair(queue?.rate);
  const [bytesIn = 0, bytesOut = 0] = pair(queue?.bytes);
  const neighbour = arp.find(row => row.address === ip);
  return {
    online: received,
    statusText: received ? 'Online' : 'Offline',
    remoteAddress: ip,
    activeAddress: received ? ip : '-',
    callerId: neighbour?.['mac-address'] || '-',
    interface: neighbour?.interface || '-',
    uptime: '-',
    uptimeNote: 'IP statik tidak memiliki sesi PPPoE. Uptime modem tersedia di Perangkat & ACS.',
    rxMbps: received ? upload / 1e6 : 0,
    txMbps: received ? download / 1e6 : 0,
    bytesIn, bytesOut,
    source: 'router-static-ping',
    checkedAt: new Date().toISOString()
  };
}

async function probeStaticCustomer(customer, config, RosClient) {
  const ip = String(customer.static_ip || '').trim();
  const unknown = {
    online: false, statusText: 'Belum terverifikasi', remoteAddress: ip || '-',
    uptime: '-', source: 'router-static-ping', checkedAt: new Date().toISOString()
  };
  if (isIP(ip) !== 4 || !config) return unknown;
  const api = new RosClient({ host: config.host, username: config.user,
    password: config.password, port: config.port, timeout: 2500 });
  // ros-client emits socket errors in addition to rejecting connect/send.
  api.on('error', () => {});
  async function send(words) {
    let timer;
    try {
      return await Promise.race([api.send(words), new Promise((_, reject) => {
        timer = setTimeout(() => {
          api.socket?.destroy();
          reject(new Error('Static customer probe timeout'));
        }, 3500);
      })]);
    } finally { clearTimeout(timer); }
  }
  try {
    await api.connect();
    const replies = await send(['/ping', `=address=${ip}`, '=count=3', '=interval=300ms']);
    if (!Array.isArray(replies) || !replies.length) return unknown;
    // ros-client has one request slot per connection; commands must be sequential.
    const queues = await send(['/queue/simple/print', '=stats=', `?target=${ip}/32`, '=.proplist=target,rate,bytes']).catch(() => []);
    const arp = await send(['/ip/arp/print', `?address=${ip}`, '=.proplist=address,mac-address,interface']).catch(() => []);
    return summarizeStaticProbe(ip, replies, queues, arp);
  } catch {
    return unknown;
  } finally {
    try { if (!api.socket?.destroyed) await api.close(); } catch {}
  }
}

module.exports = { probeStaticCustomer, summarizeStaticProbe };
