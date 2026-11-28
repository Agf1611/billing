const catalog = require('../config/customer-download-releases.json');
function listApps(releases = catalog) {
  return ['pay', 'billing'].filter(tenant => releases[tenant]?.portalUrl).map((tenant, index) => {
    const item = releases[tenant];
    const portal = new URL(item.portalUrl);
    if (!['https:','http:'].includes(portal.protocol) || portal.username || portal.password) throw new Error('Tautan portal tidak valid.');
    const origin = portal.origin;
    const portalUrl = portal.href;
    const approvedRelease = portal.protocol === 'https:' && item.audit?.approved === true && item.audit?.debuggable === false;
    const url = approvedRelease ? item.downloadUrl : null;
    let downloadUrl = null;
    if (url) {
      const parsed = new URL(url);
      if (parsed.origin !== origin || !/^\/downloads\/[A-Za-z0-9._-]+\.apk$/.test(parsed.pathname) || parsed.search || parsed.hash) throw new Error('Tautan aplikasi tidak valid.');
      downloadUrl = parsed.href;
    }
    return { title: 'Aplikasi ' + (index + 1), downloadUrl, portalUrl };
  });
}
module.exports = { listApps };
