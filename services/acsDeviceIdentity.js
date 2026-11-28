// TR-098/TR-181 instance numbers are assigned by each modem, not fixed at 1.
function value(node) {
  const raw = node && typeof node === 'object' ? node._value : node;
  return typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
}

function instances(node) {
  return Object.entries(node || {}).filter(([key, child]) => /^\d+$/.test(key) && child && typeof child === 'object').map(([, child]) => child);
}

function getPppConnections(device) {
  const connections = [];
  function add(connection) {
    const username = value(connection.Username);
    if (username) connections.push({ username, ip: value(connection.ExternalIPAddress), status: value(connection.ConnectionStatus || connection.Status) });
  }
  for (const wan of instances(device?.InternetGatewayDevice?.WANDevice)) {
    for (const connection of instances(wan.WANConnectionDevice)) {
      for (const ppp of instances(connection.WANPPPConnection)) add(ppp);
    }
  }
  for (const ppp of instances(device?.Device?.PPP?.Interface)) add(ppp);
  for (const key of ['pppoeUsername', 'pppUsername']) {
    const username = value(device?.VirtualParameters?.[key]);
    if (username && !connections.some((entry) => entry.username === username)) {
      connections.push({ username, ip: value(device?.VirtualParameters?.pppoeIP || device?.VirtualParameters?.pppIP), status: '' });
    }
  }
  // Catalog entries contain only identity fields, never WAN passwords.
  for (const entry of device?._acsPppConnections || []) {
    if (entry.username && !connections.some((connection) => connection.username === entry.username)) connections.push(entry);
  }
  return connections;
}

function getDeviceSerial(device) {
  return value(device?.DeviceID?.SerialNumber)
    || value(device?._deviceId?._SerialNumber)
    || value(device?.InternetGatewayDevice?.DeviceInfo?.SerialNumber)
    || value(device?.Device?.DeviceInfo?.SerialNumber)
    || value(device?._acsSerialNumber);
}

module.exports = { getPppConnections, getDeviceSerial };
