'use strict';
const at = (obj, path) => path.split('.').reduce((node, key) => node?.[key], obj);
const value = node => node?._value;
const writable = node => node && Object.hasOwn(node, '_value') && node._writable !== false;
// Password parameters may be write-only: an explicit writable leaf is sufficient.
const passwordWritable = node => node && node._writable !== false && (Object.hasOwn(node, '_value') || (node._writable === true && node._object === false));
const entries = node => Object.entries(node || {}).filter(([key]) => /^\d+$/.test(key)).sort((a,b) => Number(a[0])-Number(b[0]));
function frequency(node) {
  const band = String(value(node?.OperatingFrequencyBand) || value(node?.['X_CT-COM_RFBand']) || value(node?.X_CT_COM_OperatingFrequencyBand) || '').toLowerCase();
  if (/2[.,]4/.test(band)) return '2.4';
  if (/5\s*g/.test(band)) return '5';
  if (/6\s*g/.test(band)) return '6';
  // Auto-channel is commonly reported as zero. Supported channel ranges still identify the radio.
  const channels = String(value(node?.PossibleChannels) || '').match(/\d+/g)?.map(Number) || [];
  if (channels.length && channels.every(channel=>channel>14)) return '5';
  if (channels.length && channels.every(channel=>channel>=1 && channel<=14)) return '2.4';
  const channel = Number(value(node?.Channel));
  if (channel > 14) return '5';
  if (channel >= 1) return '2.4';
  const standards = String(value(node?.Standard) || value(node?.OperatingStandards) || '').toLowerCase().split(/[,\s]+/);
  if (standards.includes('a') || standards.includes('ac')) return '5';
  if (standards.includes('b') || standards.includes('g')) return '2.4';
  return 'unknown';
}
function discoverWifiNetworks(device) {
  const networks = [];
  for (const [lanId, lan] of entries(device?.InternetGatewayDevice?.LANDevice)) {
    for (const [id, wlan] of entries(lan.WLANConfiguration)) {
      if (!writable(wlan.SSID)) continue;
      const prefix = `InternetGatewayDevice.LANDevice.${lanId}.WLANConfiguration.${id}`;
      const keys = entries(wlan.PreSharedKey);
      // Only the primary key instance; never change another device-specific PSK.
      const keyId = keys.find(([id])=>id==='1')?.[0] || (keys.length===1 ? keys[0][0] : null);
      const passwordPaths = [keyId && 'PreSharedKey.'+keyId+'.KeyPassphrase','KeyPassphrase',keyId && 'PreSharedKey.'+keyId+'.PreSharedKey'].filter(Boolean).map(key=>prefix+'.'+key).filter(path=>passwordWritable(at(device,path)));
      const passwordPath = passwordPaths[0];
      networks.push({id:`tr098:${lanId}:${id}`,band:frequency(wlan),ssid:String(value(wlan.SSID)||''),enabled:value(wlan.Enable)!==false && value(wlan.Enable)!==0,ssidPath:prefix+'.SSID',passwordPath,passwordPaths});
    }
  }
  if (!networks.length) for (const [id, ssid] of entries(device?.Device?.WiFi?.SSID)) {
    if (!writable(ssid.SSID)) continue;
    const reference = String(value(ssid.LowerLayers)||'').replace(/\.$/,'');
    const radio = /^Device\.WiFi\.Radio\.\d+$/.test(reference) ? at(device, reference) : null;
    const aps = entries(device.Device.WiFi.AccessPoint).filter(([,ap])=>String(value(ap.SSIDReference)||'').replace(/\.$/,'')===`Device.WiFi.SSID.${id}`);
    const passwordPaths = aps.length===1 ? ['KeyPassphrase','PreSharedKey'].map(key=>'Device.WiFi.AccessPoint.'+aps[0][0]+'.Security.'+key).filter(path=>passwordWritable(at(device,path))) : [];
    const passwordPath = passwordPaths[0];
    networks.push({id:`tr181:${id}`,band:frequency(radio),ssid:String(value(ssid.SSID)||''),enabled:value(ssid.Enable)!==false && value(ssid.Enable)!==0,ssidPath:`Device.WiFi.SSID.${id}.SSID`,passwordPath,passwordPaths});
  }
  // The first reported SSID per radio band is the primary network. Do not expose guest SSIDs.
  const seen = new Set();
  const hasKnownBand = networks.some(network=>network.band!=='unknown');
  return networks.filter(network=>{if((network.band==='unknown' && hasKnownBand) || seen.has(network.band)) return false;seen.add(network.band);return true;}).map(network=>({...network,label:network.band==='unknown'?'WiFi utama':`WiFi ${network.band==='2.4'?'2,4':network.band} GHz`}));
}
function publicWifiNetworks(device) {
  return discoverWifiNetworks(device).map(({id,band,label,ssid,enabled,passwordPath})=>({id,band,label,ssid,enabled,canChangePassword:Boolean(passwordPath)}));
}
function selectedWifiPaths(device, kind, id) {
  const network = discoverWifiNetworks(device).find(network=>network.id===id);
  const path = kind==='ssid'?network?.ssidPath:network?.passwordPath;
  return path?[path]:[];
}
module.exports={discoverWifiNetworks,publicWifiNetworks,selectedWifiPaths};
