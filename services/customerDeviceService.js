/**
 * Logika GenieACS yang dipakai portal web dan bot WhatsApp.
 */
const axios = require('axios');
const { filterCustomerDevices } = require('./connectedDeviceService');
const { getPppConnections, getDeviceSerial } = require('./acsDeviceIdentity');
const identityCatalogCache = new Map();
const identityCatalogPending = new Map();
const { getSettingsWithCache } = require('../config/settingsManager');
const auditTrail = require('./auditTrailService');
const { logger } = require('../config/logger');

const DEVICE_INFORM_COOLDOWN_MS = 60 * 1000;
const deviceInformCooldown = new Map();
const deviceListCache = new Map();

const FULL_DEVICE_LIST_PROJECTION = '_id,_tags,_lastInform,DeviceID.SerialNumber,VirtualParameters,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress,Device.PPP.Interface.1.Username,Device.PPP.Interface.1.ExternalIPAddress,InternetGatewayDevice.DeviceInfo.ModelName,InternetGatewayDevice.DeviceInfo.SoftwareVersion,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations,InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.TotalAssociations,InternetGatewayDevice.LANDevice.1.Hosts.HostNumberOfEntries,Device.WiFi.AccessPoint.1.AssociatedDeviceNumberOfEntries,Device.Hosts.HostNumberOfEntries,InternetGatewayDevice.LANDevice.1.Hosts.Host,Device.Hosts.Host';
const SUMMARY_DEVICE_LIST_PROJECTION = '_id,_tags,_lastInform,DeviceID.SerialNumber,VirtualParameters.RXPower,VirtualParameters.redaman,VirtualParameters.pppoeIP,VirtualParameters.pppIP,VirtualParameters.pppoeUsername,VirtualParameters.pppUsername,InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANOAM.RXPower,Device.Optical.Interface.1.OpticalSignalLevel,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.3.Username,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress,InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress,Device.PPP.Interface.1.Username,Device.PPP.Interface.2.Username,Device.PPP.Interface.3.Username,Device.PPP.Interface.1.ExternalIPAddress,Device.IP.Interface.1.IPv4Address.1.IPAddress,InternetGatewayDevice.DeviceInfo.ModelName,Device.DeviceInfo.ModelName,InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID,Device.WiFi.SSID.1.SSID';

function getGenieacsRuntimeConfig() {
  const settings = getSettingsWithCache();
  const baseURL = String(settings.genieacs_url || process.env.GENIEACS_URL || '').trim();
  const username = String(settings.genieacs_username || process.env.GENIEACS_USERNAME || '').trim();
  const password = String(settings.genieacs_password || process.env.GENIEACS_PASSWORD || '').trim();
  return { baseURL, username, password };
}

function getGenieacsRequestOptions(options = {}) {
  const runtime = getGenieacsRuntimeConfig();
  if (!runtime.baseURL) return null;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 10000);
  return {
    baseURL: runtime.baseURL,
    auth: runtime.username || runtime.password
      ? { username: runtime.username, password: runtime.password }
      : undefined,
    timeout: timeoutMs
  };
}

function deviceActivityTime(device) {
  const lastInform = new Date(device?._lastInform || 0).getTime();
  const registered = new Date(device?._registered || 0).getTime();
  return Math.max(
    Number.isFinite(lastInform) ? lastInform : 0,
    Number.isFinite(registered) ? registered : 0
  );
}

function selectMostRecentDevice(devices) {
  if (!Array.isArray(devices) || devices.length === 0) return null;
  return [...devices].sort((left, right) => deviceActivityTime(right) - deviceActivityTime(left))[0] || null;
}

function escapeMongoRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function checkHealth(options = {}) {
  const requestOptions = getGenieacsRequestOptions({ timeoutMs: Number(options.timeoutMs) || 4000 });
  if (!requestOptions) return { status: 'disabled', message: 'GenieACS belum dikonfigurasi' };
  try {
    const response = await axios.get(`${requestOptions.baseURL}/devices`, {
      params: { limit: 1, projection: '_id' },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout,
      validateStatus: () => true
    });
    const ok = response.status >= 200 && response.status < 300;
    return {
      status: ok ? 'online' : 'offline',
      message: ok ? `GenieACS merespons (${response.status})` : `GenieACS HTTP ${response.status}`
    };
  } catch (error) {
    return { status: 'offline', message: `GenieACS tidak terhubung: ${error.message}` };
  }
}

async function findDeviceByTag(tag, options = {}) {
  const requestOptions = getGenieacsRequestOptions(options);
  if (!requestOptions) return null;
  try {
    const response = await axios.get(`${requestOptions.baseURL}/devices`, {
      params: {
        query: JSON.stringify({ $or: [{ _id: tag }, { _tags: tag }] }),
        projection: '_id,_tags,_lastInform,_registered'
      },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout
    });
    return selectMostRecentDevice(response.data);
  } catch (e) {
    return null;
  }
}

async function findDeviceBySerial(serialNumber, options = {}) {
  const serial = String(serialNumber || '').trim();
  const requestOptions = getGenieacsRequestOptions(options);
  if (!serial || !requestOptions) return null;
  try {
    const query = {
      $or: [
        { _id: { $regex: `${escapeMongoRegex(serial)}$`, $options: 'i' } },
        { 'DeviceID.SerialNumber': serial },
        { 'InternetGatewayDevice.DeviceInfo.SerialNumber._value': serial },
        { 'Device.DeviceInfo.SerialNumber._value': serial }
      ]
    };
    const response = await axios.get(`${requestOptions.baseURL}/devices`, {
      params: {
        query: JSON.stringify(query),
        projection: '_id,_tags,_lastInform,_registered'
      },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout
    });
    return selectMostRecentDevice(response.data);
  } catch (e) {
    return null;
  }
}

async function getIdentityCatalog(options = {}) {
  const request = getGenieacsRequestOptions(options);
  if (!request) return [];
  const key = request.baseURL + "|" + (request.auth?.username || "");
  const cached = identityCatalogCache.get(key);
  if (!options.forceRefresh && cached && Date.now() - cached.at < 60000) return cached.devices;
  if (identityCatalogPending.has(key)) return identityCatalogPending.get(key);
  const pending = (async () => {
    const response = await axios.get(request.baseURL + "/devices", {
      params: { projection: "_id,_tags,_lastInform,_registered,_deviceId,DeviceID,VirtualParameters.pppoeUsername,VirtualParameters.pppUsername,InternetGatewayDevice.WANDevice,Device.PPP,InternetGatewayDevice.DeviceInfo.SerialNumber,Device.DeviceInfo.SerialNumber" },
      auth: request.auth, timeout: request.timeout
    });
    if (!Array.isArray(response.data)) throw new Error("Respons identitas ACS tidak valid");
    const devices = response.data.map(device => ({
      _id: device._id, _tags: device._tags, _lastInform: device._lastInform, _registered: device._registered,
      _acsSerialNumber: getDeviceSerial(device), _acsPppConnections: getPppConnections(device)
    }));
    identityCatalogCache.set(key, { at: Date.now(), devices });
    return devices;
  })();
  identityCatalogPending.set(key, pending);
  try { return await pending; } finally { identityCatalogPending.delete(key); }
}
async function findDeviceByPppoe(pppoeUser, options = {}) {
  const username = String(pppoeUser || "").trim();
  if (!username) return null;
  try {
    const devices = await getIdentityCatalog(options);
    const matches = devices.filter(device => getPppConnections(device).some(connection => connection.username === username));
    return selectMostRecentDevice(matches);
  } catch (error) {
    return null;
  }
}
async function fetchFullDevice(tag, options = {}) {
  const requestOptions = getGenieacsRequestOptions({ timeoutMs: Number(options.timeoutMs) || 15000 });
  if (!requestOptions) return null;
  try {
    const response = await axios.get(`${requestOptions.baseURL}/devices`, {
      params: { query: JSON.stringify({ $or: [{ _id: tag }, { _tags: tag }] }) },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout
    });
    if (response.data && response.data.length > 0) {
      return response.data[0];
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function resolveDeviceToken(input, options = {}) {
  const token = String(input || '').trim();
  if (!token) return null;

  const direct = await findDeviceByTag(token, options);
  if (direct && direct._id) return direct;

  if (token.length >= 6 && /[a-z]/i.test(token) && !token.includes('@')) {
    const bySerial = await findDeviceBySerial(token, options);
    if (bySerial && bySerial._id) return bySerial;
  }

  const byPppoe = await findDeviceByPppoe(token, options);
  if (byPppoe && byPppoe._id) return byPppoe;

  const found = await findDeviceWithTagVariants(token, options);
  if (found && found.device && found.device._id) return found.device;

  return null;
}

const parameterPaths = {
  rxPower: [
    'VirtualParameters.RXPower',
    'VirtualParameters.redaman',
    'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANOAM.RXPower',
    'Device.Optical.Interface.1.OpticalSignalLevel'
  ],
  pppoeIP: [
    'VirtualParameters.pppoeIP',
    'VirtualParameters.pppIP',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress',
    'Device.PPP.Interface.1.ExternalIPAddress',
    'Device.IP.Interface.1.IPv4Address.1.IPAddress'
  ],
  pppUsername: [
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.2.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.3.Username',
    'Device.PPP.Interface.1.Username',
    'Device.PPP.Interface.2.Username',
    'Device.PPP.Interface.3.Username'
  ],
  uptime: [
    'VirtualParameters.getdeviceuptime',
    'InternetGatewayDevice.DeviceInfo.UpTime',
    'Device.DeviceInfo.UpTime'
  ],
  userConnected: [
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations',
    'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.TotalAssociations',
    'InternetGatewayDevice.LANDevice.1.Hosts.HostNumberOfEntries',
    'Device.WiFi.AccessPoint.1.AssociatedDeviceNumberOfEntries',
    'Device.WiFi.AccessPoint.2.AssociatedDeviceNumberOfEntries',
    'Device.Hosts.HostNumberOfEntries'
  ]
};

function getParameterWithPaths(device, paths) {
  let values = [];
  for (const p of paths) {
    const parts = p.split('.');
    let value = device;
    for (const part of parts) {
      if (value && typeof value === 'object' && part in value) {
        value = value[part];
        if (value && value._value !== undefined) value = value._value;
      } else {
        value = undefined;
        break;
      }
    }
    if (value !== undefined && value !== null && value !== '' && value !== 'N/A') {
      const isCountParam = p.includes('TotalAssociations') || 
                           p.includes('AssociatedDeviceNumberOfEntries') || 
                           p.includes('HostNumberOfEntries');
                           
      if (isCountParam) {
        // Ensure we push a number
        const val = (typeof value === 'object' && value._value !== undefined) ? value._value : value;
        values.push(parseInt(val) || 0);
      } else {
        // If it's still an object, try to get _value or stringify it
        if (typeof value === 'object') {
          if (value._value !== undefined) return String(value._value);
          return 'N/A'; // Don't return raw object
        }
        return String(value);
      }
    }
  }
  
  if (values.length > 0) {
    // If it's a count parameter, sum them up (for dual band)
    return values.reduce((a, b) => a + b, 0);
  }
  
  return 'N/A';
}

function expandTagCandidates(input) {
  const t = String(input || '').trim();
  if (!t) return [];
  if (/^\d+$/.test(t)) {
    const d = t.replace(/\D/g, '');
    const set = new Set([d]);
    if (d.startsWith('62') && d.length > 2) set.add('0' + d.slice(2));
    if (d.startsWith('0')) set.add('62' + d.slice(1));
    return [...set];
  }
  return [t];
}

/** Coba beberapa varian tag (62/0 untuk nomor) sampai device ketemu */
async function findDeviceWithTagVariants(input, options = {}) {
  for (const c of expandTagCandidates(input)) {
    const dev = await findDeviceByTag(c, options);
    if (dev) return { device: dev, canonicalTag: c };
  }
  return null;
}

/** Nomor dari JID WhatsApp @s.whatsapp.net */
function phoneFromPnJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const [user, host] = jid.split('@');
  if (!user || host !== 's.whatsapp.net') return null;
  return user.replace(/\D/g, '') || null;
}

function readNodeValue(node) {
  if (node === null || node === undefined) return undefined;
  if (typeof node === 'object' && node._value !== undefined) return node._value;
  return node;
}

function toTrimmedString(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function parseDateMs(value) {
  const raw = toTrimmedString(value);
  if (!raw) return 0;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function parseInteger(value) {
  const raw = readNodeValue(value);
  if (raw === null || raw === undefined || raw === '') return 0;
  const parsed = Number.parseInt(String(raw).replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function detectConnectedUserStatus(entry, deviceLastInformMs = 0) {
  const rawActive = readNodeValue(entry?.Active);
  const normalizedActive = toTrimmedString(rawActive).toLowerCase();
  if (rawActive === true || rawActive === 1) return 'Online';
  if (rawActive === false || rawActive === 0) return 'Offline';
  if (['true', '1', 'yes', 'y', 'on', 'online', 'active', 'up', 'connected'].includes(normalizedActive)) {
    return 'Online';
  }
  if (['false', '0', 'no', 'n', 'off', 'offline', 'inactive', 'down', 'disconnected'].includes(normalizedActive)) {
    return 'Offline';
  }

  const leaseRemaining = parseInteger(entry?.LeaseTimeRemaining);
  if (leaseRemaining > 0) return 'Online';

  const hostStampMs = Math.max(
    parseDateMs(entry?._timestamp),
    parseDateMs(entry?.HostName?._timestamp),
    parseDateMs(entry?.IPAddress?._timestamp),
    parseDateMs(entry?.MACAddress?._timestamp),
    parseDateMs(entry?.InterfaceType?._timestamp)
  );

  if (hostStampMs > 0 && deviceLastInformMs > 0) {
    const ageMs = deviceLastInformMs - hostStampMs;
    if (ageMs <= 20 * 60 * 1000) return 'Online';
    if (ageMs > 20 * 60 * 1000) return 'Offline';
  }

  const hasIdentity = Boolean(
    toTrimmedString(readNodeValue(entry?.MACAddress)) ||
    toTrimmedString(readNodeValue(entry?.IPAddress)) ||
    toTrimmedString(readNodeValue(entry?.HostName))
  );
  if (hasIdentity && deviceLastInformMs > 0) return 'Online';

  return 'Offline';
}

function mapDeviceData(device, tag) {
  if (!device) return null;

  const ssid =
    device?.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value ||
    device?.Device?.WiFi?.SSID?.['1']?.SSID?._value ||
    device?.Device?.WiFi?.SSID?.['1']?.SSID ||
    '-';

  const lastInformValue = device?._lastInform
    || device?.Events?.Inform
    || device?.InternetGatewayDevice?.DeviceInfo?.['1']?.LastInform?._value
    || null;
  const lastInformMs = lastInformValue ? new Date(lastInformValue).getTime() : 0;
  const lastInformAt = Number.isFinite(lastInformMs) && lastInformMs > 0
    ? new Date(lastInformMs).toISOString()
    : null;
  const lastInform = lastInformAt ? new Date(lastInformAt).toLocaleString('id-ID') : '-';

  let status = 'Unknown';
  let deviceLastInformMs = 0;
  if (device?._lastInform) {
    deviceLastInformMs = new Date(device._lastInform).getTime();
    const diffMs = Date.now() - deviceLastInformMs;
    status = diffMs < 15 * 60 * 1000 ? 'Online' : 'Offline';
  } else if (device?.Events?.Inform) {
    deviceLastInformMs = new Date(device.Events.Inform).getTime();
    const diffMs = Date.now() - deviceLastInformMs;
    status = diffMs < 15 * 60 * 1000 ? 'Online' : 'Offline';
  }

  let connectedUsers = [];
  try {
    const hosts = device?.InternetGatewayDevice?.LANDevice?.['1']?.Hosts?.Host || device?.Device?.Hosts?.Host;
    if (hosts && typeof hosts === 'object') {
      for (const key in hosts) {
        if (!isNaN(key)) {
          const entry = hosts[key];
          connectedUsers.push({
            hostname: typeof entry?.HostName === 'object' ? entry?.HostName?._value || '-' : entry?.HostName || '-',
            ip: typeof entry?.IPAddress === 'object' ? entry?.IPAddress?._value || '-' : entry?.IPAddress || '-',
            mac: typeof entry?.MACAddress === 'object' ? entry?.MACAddress?._value || '-' : entry?.MACAddress || '-',
            iface: typeof entry?.InterfaceType === 'object' ? entry?.InterfaceType?._value || '-' : entry?.InterfaceType || entry?.Interface || '-',
            status: detectConnectedUserStatus(entry, deviceLastInformMs)
          });
        }
      }
    }
  } catch (e) {}

  const reportedHostCount = connectedUsers.length;
  connectedUsers = filterCustomerDevices(connectedUsers, getSettingsWithCache().acs_customer_excluded_subnets);
  const excludedHostCount = reportedHostCount - connectedUsers.length;

  const rxPower = getParameterWithPaths(device, parameterPaths.rxPower);
  const connections = getPppConnections(device);
  const connection = connections.find(entry => entry.username === tag)
    || connections.find(entry => /^(connected|up)$/i.test(entry.status))
    || connections[0];
  const pppoeIP = connection?.ip || getParameterWithPaths(device, parameterPaths.pppoeIP);
  const pppoeUsername = connection?.username || getParameterWithPaths(device, parameterPaths.pppUsername);
  const uptimeRaw = getParameterWithPaths(device, parameterPaths.uptime);
  let totalAssociations = getParameterWithPaths(device, parameterPaths.userConnected);

  // A modem's association counter can include its bridged hotspot SSID.
  if (excludedHostCount > 0) totalAssociations = connectedUsers.filter(u => u.status === 'Online').length;

  // Fallback: If N/A or 0, count from connectedUsers list (LAN + WLAN)
  if ((totalAssociations === 'N/A' || totalAssociations === 0 || totalAssociations === '0') && connectedUsers.length > 0) {
    totalAssociations = connectedUsers.filter(u => u.status === 'Online').length;
  }

  function formatUptime(seconds) {
    if (!seconds || isNaN(seconds) || seconds === 'N/A') return seconds || 'N/A';
    const s = parseInt(seconds, 10);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} hari ${h} jam ${m} menit`;
    if (h > 0) return `${h} jam ${m} menit`;
    return `${m} menit`;
  }
  const uptime = formatUptime(uptimeRaw);

  const serialNumber = getDeviceSerial(device) || '-';

  const productClass = device?.DeviceID?.ProductClass || 
                       device?.InternetGatewayDevice?.DeviceInfo?.ProductClass?._value || 
                       device?.Device?.DeviceInfo?.ProductClass || '-';
                       
  const softwareVersion = device?.InternetGatewayDevice?.DeviceInfo?.SoftwareVersion?._value || 
                          device?.Device?.DeviceInfo?.SoftwareVersion?._value || 
                          device?.Device?.DeviceInfo?.SoftwareVersion || '-';
                          
  const model = device?.InternetGatewayDevice?.DeviceInfo?.ModelName?._value || 
                device?.Device?.DeviceInfo?.ModelName?._value || 
                device?.Device?.DeviceInfo?.ModelName || 
                device?.ModelName || '-';

  let lokasi = device?._tags || '-';
  if (Array.isArray(lokasi)) lokasi = lokasi.join(', ');

  return {
    phone: tag,
    ssid,
    status,
    lastInform,
    lastInformAt,
    connectedUsers,
    rxPower,
    pppoeIP,
    pppoeUsername,
    serialNumber,
    productClass,
    lokasi,
    softwareVersion,
    model,
    uptime,
    totalAssociations
  };
}

async function getCustomerDeviceData(tag, options = {}) {
  const base = await resolveDeviceToken(tag, options);
  if (!base || !base._id) return null;
  const device = await fetchFullDevice(base._id, options);
  return mapDeviceData(device, tag);
}

function hasMeaningfulDeviceData(data) {
  if (!data || typeof data !== 'object') return false;
  const checks = [
    data.ssid,
    data.serialNumber,
    data.model,
    data.productClass,
    data.pppoeUsername,
    data.pppoeIP,
    data.rxPower,
    data.lastInform
  ];
  const hasCoreField = checks.some((value) => {
    const raw = String(value || '').trim();
    return raw && raw !== '-' && raw.toLowerCase() !== 'n/a' && raw.toLowerCase() !== 'unknown';
  });
  const hasConnectedUsers = Array.isArray(data.connectedUsers) && data.connectedUsers.length > 0;
  return hasCoreField || hasConnectedUsers;
}

async function requestDeviceRefresh(tag, options = {}) {
  try {
    const device = await resolveDeviceToken(tag, options);
    if (!device || !device._id) return { ok: false, message: 'device-not-found' };

    const requestOptions = getGenieacsRequestOptions({ timeoutMs: Number(options.timeoutMs) || 8000 });
    if (!requestOptions) return { ok: false, message: 'genieacs-not-configured' };
    const tasksUrl = `${requestOptions.baseURL}/devices/${encodeURIComponent(device._id)}/tasks`;
    const refreshTargets = [
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration',
      'InternetGatewayDevice.LANDevice.1.Hosts',
      'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection',
      'Device.WiFi.SSID',
      'Device.WiFi.AccessPoint',
      'Device.Hosts',
      'Device.PPP.Interface'
    ];

    const fullDevice = await fetchFullDevice(device._id, options);
    const supportedTargets = refreshTargets.filter(path => {
      const node = path.split('.').reduce((value, key) => value?.[key], fullDevice);
      return node && typeof node === 'object' && node._object !== false;
    });
    for (const objectName of supportedTargets) {
      try {
        await axios.post(tasksUrl, { name: 'refreshObject', objectName }, {
          auth: requestOptions.auth,
          timeout: requestOptions.timeout
        });
      } catch (error) {
        logger.debug(`[GenieACS] refreshObject gagal untuk ${objectName}: ${error.message}`);
      }
    }

    const inform = options.connectionRequest === false
      ? null
      : await requestDeviceInform(device._id, {
          timeoutMs: Number(options.informTimeoutMs) || 12000,
          force: Boolean(options.forceConnectionRequest)
        });

    return {
      ok: true,
      deviceId: device._id,
      connectionRequested: Boolean(inform?.ok),
      message: inform?.ok
        ? 'Perangkat merespons dan data ACS sedang diperbarui.'
        : 'Permintaan refresh sudah diantrikan. Perangkat belum merespons connection request.'
    };
  } catch (error) {
    logger.debug(`[GenieACS] requestDeviceRefresh error: ${error.message}`);
    return { ok: false, message: error.message };
  }
}

async function requestDeviceInform(tag, options = {}) {
  try {
    const device = await resolveDeviceToken(tag, options);
    if (!device || !device._id) return { ok: false, message: 'device-not-found' };

    const deviceId = String(device._id);
    const now = Date.now();
    const lastRequestedAt = Number(deviceInformCooldown.get(deviceId) || 0);
    if (!options.force && lastRequestedAt && now - lastRequestedAt < DEVICE_INFORM_COOLDOWN_MS) {
      return { ok: true, skipped: true, deviceId, message: 'Inform baru saja diminta.' };
    }

    const timeoutMs = Math.max(4000, Math.min(20000, Number(options.timeoutMs) || 12000));
    const requestOptions = getGenieacsRequestOptions({ timeoutMs });
    if (!requestOptions) return { ok: false, message: 'genieacs-not-configured' };
    const tasksUrl = `${requestOptions.baseURL}/devices/${encodeURIComponent(deviceId)}/tasks`;
    const response = await axios.post(tasksUrl, {
      name: 'getParameterValues',
      parameterNames: ['InternetGatewayDevice.DeviceInfo.UpTime']
    }, {
      params: { connection_request: '' },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout,
      validateStatus: () => true
    });

    const ok = response.status >= 200 && response.status < 300;
    if (ok) deviceInformCooldown.set(deviceId, Date.now());
    return {
      ok,
      deviceId,
      status: response.status,
      message: ok ? 'Perangkat merespons connection request.' : `Connection request mendapat HTTP ${response.status}.`
    };
  } catch (error) {
    logger.debug(`[GenieACS] requestDeviceInform error: ${error.message}`);
    return { ok: false, message: error.message };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCustomerDeviceData(tag, options = {}) {
  const maxWaitMs = Math.max(0, Number(options.maxWaitMs) || 0);
  const intervalMs = Math.max(500, Number(options.intervalMs) || 3000);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 6000);
  const requestRefresh = options.requestRefresh !== false;
  const startedAt = Date.now();
  let attempts = 0;
  let lastData = null;
  let refreshRequested = false;

  do {
    attempts += 1;
    lastData = await getCustomerDeviceData(tag, { timeoutMs });
    if (hasMeaningfulDeviceData(lastData)) {
      return {
        ok: true,
        data: lastData,
        attempts,
        waitedMs: Date.now() - startedAt,
        timedOut: false
      };
    }

    if (!refreshRequested && requestRefresh) {
      refreshRequested = true;
      await requestDeviceRefresh(tag, { timeoutMs: Math.min(timeoutMs, 5000) });
    }

    const elapsedMs = Date.now() - startedAt;
    const remainingMs = maxWaitMs - elapsedMs;
    if (remainingMs <= 0) break;
    await sleep(Math.min(intervalMs, remainingMs));
  } while (Date.now() - startedAt <= maxWaitMs);

  return {
    ok: Boolean(lastData),
    data: lastData,
    attempts,
    waitedMs: Date.now() - startedAt,
    timedOut: maxWaitMs > 0
  };
}

function fallbackCustomer(tag) {
  return {
    phone: tag,
    ssid: '-',
    status: 'Tidak ditemukan',
    lastInform: '-',
    lastInformAt: null,
    connectedUsers: [],
    rxPower: '-',
    pppoeIP: '-',
    pppoeUsername: '-',
    serialNumber: '-',
    productClass: '-',
    lokasi: '-',
    softwareVersion: '-',
    model: '-',
    uptime: '-',
    totalAssociations: '-'
  };
}

async function updateSSID(tag, newSSID, actor = null) {
  try {
    const device = await resolveDeviceToken(tag);
    if (!device) return false;
    const deviceId = encodeURIComponent(device._id);
    const requestOptions = getGenieacsRequestOptions({ timeoutMs: 15000 });
    if (!requestOptions) return false;
    const tasksUrl = `${requestOptions.baseURL}/devices/${deviceId}/tasks`;

    const trySet = async (path, value) => {
      try {
        await axios.post(tasksUrl, {
          name: 'setParameterValues',
          parameterValues: [[path, value, 'xsd:string']]
        }, { auth: requestOptions.auth, timeout: requestOptions.timeout });
        return true;
      } catch (e) {
        return false;
      }
    };

    let ok = false;
    ok = (await trySet('InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', newSSID)) || ok;
    ok = (await trySet('Device.WiFi.SSID.1.SSID', newSSID)) || ok;

    const newSSID5G = `${newSSID}-5G`;
    for (const idx of [5, 6, 7, 8]) {
      try {
        const ok5 = await trySet(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${idx}.SSID`, newSSID5G);
        if (ok5) ok = true;
        break;
      } catch (e) {}
    }

    ok = (await trySet('Device.WiFi.SSID.2.SSID', newSSID5G)) || ok;

    try {
      await axios.post(tasksUrl, { name: 'refreshObject', objectName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration' }, {
        auth: requestOptions.auth,
        timeout: requestOptions.timeout
      });
    } catch (e) {}
    try {
      await axios.post(tasksUrl, { name: 'refreshObject', objectName: 'Device.WiFi.SSID' }, {
        auth: requestOptions.auth,
        timeout: requestOptions.timeout
      });
    } catch (e) {}

    await requestDeviceInform(device._id, { timeoutMs: 12000, force: true });

    // Catat audit trail jika berhasil
    if (ok && actor) {
      auditTrail.logAuditTrail({
        action: 'UPDATE_SSID',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          oldSSID: device._id || 'unknown',
          newSSID: newSSID
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return ok;
  } catch (e) {
    return false;
  }
}

async function updatePassword(tag, newPassword, actor = null) {
  try {
    if (newPassword.length < 8) {
      logger.warn(`[updatePassword] Password too short for tag ${tag}`);
      return false;
    }
    const device = await resolveDeviceToken(tag);
    if (!device) {
      logger.warn(`[updatePassword] Device not found for tag ${tag}`);
      return false;
    }
    const deviceId = encodeURIComponent(device._id);
    const requestOptions = getGenieacsRequestOptions({ timeoutMs: 15000 });
    if (!requestOptions) return false;
    const tasksUrl = `${requestOptions.baseURL}/devices/${deviceId}/tasks`;

    logger.info(`[updatePassword] Setting password for device ${deviceId}, tag ${tag}`);

    const trySet = async (path) => {
      try {
        await axios.post(tasksUrl, {
          name: 'setParameterValues',
          parameterValues: [[path, newPassword, 'xsd:string']]
        }, { auth: requestOptions.auth, timeout: requestOptions.timeout });
        return true;
      } catch (e) {
        return false;
      }
    };

    let ok = false;

    ok = (await trySet('InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase')) || ok;
    ok = (await trySet('InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase')) || ok;
    ok = (await trySet('InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey')) || ok;

    ok = (await trySet('Device.WiFi.AccessPoint.1.Security.KeyPassphrase')) || ok;
    ok = (await trySet('Device.WiFi.AccessPoint.1.Security.PreSharedKey')) || ok;

    // Set password 5GHz (index 5-8)
    for (const idx of [5, 6, 7, 8]) {
      try {
        const ok1 = await trySet(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${idx}.KeyPassphrase`);
        const ok2 = await trySet(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${idx}.PreSharedKey.1.KeyPassphrase`);
        const ok3 = await trySet(`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${idx}.PreSharedKey.1.PreSharedKey`);
        if (ok1 || ok2 || ok3) ok = true;
        break;
      } catch (e) {
        logger.debug(`[updatePassword] 5GHz WLAN.${idx} not available or failed: ${e.message}`);
      }
    }

    ok = (await trySet('Device.WiFi.AccessPoint.2.Security.KeyPassphrase')) || ok;
    ok = (await trySet('Device.WiFi.AccessPoint.2.Security.PreSharedKey')) || ok;

    // Refresh object
    try {
      await axios.post(tasksUrl, { name: 'refreshObject', objectName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration' }, {
        auth: requestOptions.auth,
        timeout: requestOptions.timeout
      });
    } catch (e) {}
    try {
      await axios.post(tasksUrl, { name: 'refreshObject', objectName: 'Device.WiFi.AccessPoint' }, {
        auth: requestOptions.auth,
        timeout: requestOptions.timeout
      });
    } catch (e) {}

    await requestDeviceInform(device._id, { timeoutMs: 12000, force: true });

    // Catat audit trail jika berhasil
    if (ok && actor) {
      auditTrail.logAuditTrail({
        action: 'UPDATE_PASSWORD',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          device_id: deviceId
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return ok;
  } catch (e) {
    logger.error(`[updatePassword] Error: ${e.message}`, e.response?.data || '');
    return false;
  }
}

async function requestReboot(tag, actor = null) {
  const device = await resolveDeviceToken(tag);
  if (!device || !device._id) return { ok: false, message: 'Perangkat tidak ditemukan.' };
  const requestOptions = getGenieacsRequestOptions({ timeoutMs: 10000 });
  if (!requestOptions) return { ok: false, message: 'GenieACS belum dikonfigurasi.' };
  try {
    const response = await axios.post(
      `${requestOptions.baseURL}/devices/${encodeURIComponent(device._id)}/tasks`,
      { name: 'reboot', timestamp: new Date().toISOString() },
      {
        params: { connection_request: '' },
        auth: requestOptions.auth,
        timeout: Math.max(requestOptions.timeout, 15000),
        validateStatus: () => true
      }
    );

    const accepted = response.status >= 200 && response.status < 300;
    const queued = response.status === 504;
    if (!accepted && !queued) {
      return { ok: false, message: `Gagal mengirim reboot ke GenieACS (HTTP ${response.status}).` };
    }

    // Catat audit trail jika berhasil
    if (actor) {
      auditTrail.logAuditTrail({
        action: 'REBOOT_DEVICE',
        entity_type: 'device',
        entity_id: tag,
        actor_type: actor.type || 'unknown',
        actor_id: actor.id || null,
        actor_name: actor.name || null,
        details: {
          device_id: device._id
        },
        ip_address: actor.ip || null,
        user_agent: actor.userAgent || null
      });
    }

    return {
      ok: true,
      pending: queued,
      message: queued
        ? 'Perintah reboot sudah diantrikan. Modem akan menjalankannya saat kembali inform ke ACS.'
        : 'Perintah reboot terkirim langsung. Tunggu beberapa menit hingga ONU online.'
    };
  } catch (e) {
    return { ok: false, message: 'Gagal mengirim reboot ke GenieACS.' };
  }
}

/** Daftar perangkat yang punya minimal satu tag (untuk admin WA). */
async function listDevicesWithTags(limit = 250) {
  const requestOptions = getGenieacsRequestOptions({ timeoutMs: 45000 });
  if (!requestOptions) return { ok: false, devices: [], message: 'GenieACS belum dikonfigurasi.' };
  const queries = [
    { _tags: { $exists: true, $ne: [] } },
    { _tags: { $exists: true, $not: { $size: 0 } } },
    { '_tags.0': { $exists: true } }
  ];
  const projection = [
    '_id',
    '_tags',
    '_lastInform',
    'DeviceID.SerialNumber',
    'VirtualParameters.pppoeUsername',
    'VirtualParameters.pppUsername',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username',
    'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username._value'
  ].join(',');
  for (const query of queries) {
    try {
      const response = await axios.get(`${requestOptions.baseURL}/devices`, {
        params: {
          query: JSON.stringify(query),
          limit: Math.max(1, Math.min(parseInt(limit, 10) || 250, 500)),
          projection
        },
        auth: requestOptions.auth,
        timeout: requestOptions.timeout
      });
      const rows = Array.isArray(response.data) ? response.data : [];
      if (rows.length > 0) {
        return { ok: true, devices: rows.slice(0, limit) };
      }
    } catch (e) {
      /* coba query alternatif */
    }
  }
  return { ok: false, devices: [], message: 'Gagal mengambil daftar dari GenieACS.' };
}

/** Mengambil semua perangkat tanpa melihat tag. */
async function listAllDevices(limit = 500, options = {}) {
  const normalizedLimit = Math.max(1, Math.min(parseInt(limit, 10) || 500, 2000));
  const profile = options.profile === 'summary' ? 'summary' : 'full';
  const timeoutMs = Math.max(3000, Number(options.timeoutMs) || (profile === 'summary' ? 15000 : 45000));
  const cacheTtlMs = Math.max(0, Number(options.cacheTtlMs) || 0);
  const staleTtlMs = Math.max(cacheTtlMs, Number(options.staleTtlMs) || cacheTtlMs);
  const forceRefresh = options.forceRefresh === true;
  const requestOptions = getGenieacsRequestOptions({ timeoutMs });
  if (!requestOptions) return { ok: false, devices: [], message: 'GenieACS belum dikonfigurasi.' };
  const cacheKey = `${requestOptions.baseURL}|${profile}|${normalizedLimit}`;
  const cached = deviceListCache.get(cacheKey);
  const now = Date.now();
  if (!forceRefresh && cached && now - cached.fetchedAt <= cacheTtlMs) {
    return { ok: true, devices: cached.devices, cached: true, stale: false, fetchedAt: cached.fetchedAt };
  }

  if (options.cacheOnly === true) {
    const compatible = cached || [...deviceListCache.entries()]
      .filter(([key]) => key.startsWith(requestOptions.baseURL + '|' + profile + '|'))
      .map(([,entry]) => entry).sort((a,b) => b.fetchedAt-a.fetchedAt)[0];
    if (compatible && now-compatible.fetchedAt <= staleTtlMs) return { ok:true, devices:compatible.devices.slice(0,normalizedLimit), cached:true, stale:now-compatible.fetchedAt>cacheTtlMs, fetchedAt:compatible.fetchedAt };
    return { ok:false, devices:[], cached:false, message:'Data ACS tersimpan belum tersedia; peta tetap dapat digunakan.' };
  }

  try {
    const response = await axios.get(`${requestOptions.baseURL}/devices`, {
      params: {
        limit: normalizedLimit,
        projection: profile === 'summary' ? SUMMARY_DEVICE_LIST_PROJECTION : FULL_DEVICE_LIST_PROJECTION
      },
      auth: requestOptions.auth,
      timeout: requestOptions.timeout
    });
    const rows = Array.isArray(response.data) ? response.data : [];
    const catalog = await getIdentityCatalog({ timeoutMs, forceRefresh });
    const identities = new Map(catalog.map(device => [device._id, device]));
    const devices = rows.slice(0, normalizedLimit).map(device => {
      const identity = identities.get(device._id);
      return identity ? { ...device, _acsSerialNumber: identity._acsSerialNumber, _acsPppConnections: identity._acsPppConnections } : device;
    });
    const fetchedAt = Date.now();
    if (cacheTtlMs > 0 || staleTtlMs > 0) deviceListCache.set(cacheKey, { devices, fetchedAt });
    return { ok: true, devices, cached: false, stale: false, fetchedAt };
  } catch (e) {
    if (cached && staleTtlMs > 0 && now - cached.fetchedAt <= staleTtlMs) {
      return {
        ok: true,
        devices: cached.devices,
        cached: true,
        stale: true,
        fetchedAt: cached.fetchedAt,
        warning: 'Data sementara dari cache karena GenieACS belum merespons.'
      };
    }
    return { ok: false, devices: [], message: 'Gagal mengambil daftar dari GenieACS: ' + e.message };
  }
}

async function updateCustomerTag(oldTag, newTag) {
  const device = await findDeviceByTag(oldTag);
  if (!device || !device._id) return { ok: false, message: 'Perangkat tidak ditemukan.' };
  const requestOptions = getGenieacsRequestOptions({ timeoutMs: 10000 });
  if (!requestOptions) return { ok: false, message: 'GenieACS belum dikonfigurasi.' };
  try {
    const tags = Array.isArray(device._tags) ? device._tags.filter((t) => t !== oldTag) : [];
    tags.push(newTag);
    await axios.put(
      `${requestOptions.baseURL}/devices/${encodeURIComponent(device._id)}`,
      { _id: device._id, _tags: tags },
      { auth: requestOptions.auth, timeout: requestOptions.timeout }
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, message: 'Gagal mengubah tag.' };
  }
}

module.exports = {
  getIdentityCatalog,
  checkHealth,
  findDeviceByTag,
  findDeviceBySerial,
  findDeviceByPppoe,
  fetchFullDevice,
  resolveDeviceToken,
  mapDeviceData,
  getCustomerDeviceData,
  hasMeaningfulDeviceData,
  requestDeviceInform,
  requestDeviceRefresh,
  waitForCustomerDeviceData,
  fallbackCustomer,
  updateSSID,
  updatePassword,
  requestReboot,
  updateCustomerTag,
  listDevicesWithTags,
  listAllDevices,
  expandTagCandidates,
  findDeviceWithTagVariants,
  phoneFromPnJid
};
