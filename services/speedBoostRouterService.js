// Only ordinary PPP secrets are supported. RADIUS/static access needs a separate adapter.
const PROFILE = 'SICKAS-BOOST-30M';
const value = (row, key) => String(row?.[key] ?? row?.[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] ?? '');
const id = row => row?.['.id'] || row?.id;
const rate30 = raw => String(raw).split('/').length === 2 && String(raw).split('/').every(x => /^(30M|30000k|30000000)$/i.test(x));
function createAdapter(mikrotik = require('./mikrotikService')) {
  async function connection(routerId, action) {
    const c = await mikrotik.getConnection(routerId);
    try { return await action(c.client); } finally { await c.api.close(); }
  }
  async function secret(client, username) {
    const rows = await client.menu('/ppp/secret').where('name', username).get({ proplist: ['.id','name','profile','local-address','remote-address','routes','disabled'] });
    if (rows.length !== 1) throw new Error('Akun PPPoE lokal tidak ditemukan atau tidak unik.');
    return rows[0];
  }
  async function inspect(order) {
    return connection(order.router_id, async client => {
      const s = await secret(client, order.username);
      if (['true','yes'].includes(value(s,'disabled'))) throw new Error('Akun PPPoE dinonaktifkan.');
      if (value(s,'routes').trim()) throw new Error('Akun memiliki routing khusus; boost perlu pemeriksaan admin.');
      const profiles = await client.menu('/ppp/profile').where('name', PROFILE).get({ proplist: ['.id','name','rate-limit','local-address','remote-address','parent-queue'] });
      if (profiles.length !== 1 || !rate30(value(profiles[0],'rate-limit'))) throw new Error('Profil boost 30 Mbps belum siap di router ini.');
      return { profile: value(s,'profile'), local: value(s,'local-address'), remote: value(s,'remote-address') };
    });
  }
  async function apply(order) {
    return connection(order.router_id, async client => {
      const s = await secret(client, order.username);
      // Empty IP strings are rejected by RouterOS. Inherited addresses need no write.
      // Fixed-address subscribers are excluded before payment until an unset adapter is verified.
      if (value(s,'local-address') || value(s,'remote-address')) throw new Error('Akun memiliki IP PPPoE khusus. Boost perlu pengaturan admin.');
      await client.menu('/ppp/secret').set({ profile: PROFILE }, id(s));
      const check = await secret(client, order.username);
      if (value(check,'profile') !== PROFILE || value(check,'local-address') || value(check,'remote-address')) throw new Error('Pengaturan boost belum terverifikasi.');
      const sessions = await client.menu('/ppp/active').where('name',order.username).get({ proplist: ['.id','name'] });
      for (const s of sessions) await client.menu('/ppp/active').remove(id(s));
    });
  }
  async function verified(order) {
    return connection(order.router_id, async client => {
      const s = await secret(client, order.username);
      if (value(s,'profile') !== PROFILE || value(s,'local-address') || value(s,'remote-address')) return false;
      const active = await client.menu('/ppp/active').where('name',order.username).get({ proplist: ['.id','name','address'] });
      if (active.length !== 1) return false;
      const queues = await client.menu('/queue/simple').get({ proplist: ['name','dynamic','target','max-limit'] });
      const sessionInterface = `<pppoe-${order.username}>`;
      return queues.some(q => ['true','yes'].includes(value(q,'dynamic')) && rate30(value(q,'max-limit'))
        && value(q,'target').split(',').some(t => {
          const target=t.trim();
          return target.replace('/32','') === value(active[0],'address')
            || (target===sessionInterface && value(q,'name')===sessionInterface);
        }));
    });
  }
  async function restore(order, customer, normalProfile) {
    const snapshot = JSON.parse(order.snapshot_json || '{}');
    if (!snapshot.profile) return;
    if (customer.status !== 'active') return false;
    return connection(order.router_id, async client => {
      const s = await secret(client,order.username);
      // Preserve isolation or a subsequent admin profile change. Never reopen suspended access.
      const currentProfile = value(s,'profile');
      if (![PROFILE,normalProfile,snapshot.profile].includes(currentProfile)) throw new Error('Profil telah diubah di luar boost. Perlu pemeriksaan admin.');
      const profile = currentProfile === PROFILE ? normalProfile : currentProfile;
      if (currentProfile === PROFILE && customer.status !== 'active') throw new Error('Tunggu profil isolir diterapkan sebelum pemulihan.');
      const samePackage = Number(customer.package_id) === Number(order.package_id);
      const fields = { profile };
      for (const [key,original] of [['local-address',snapshot.local],['remote-address',snapshot.remote]]) {
        const target = samePackage ? original : '';
        if (value(s,key) === target) continue;
        if (!target) throw new Error('IP PPPoE telah diubah di luar boost. Pemulihan perlu pemeriksaan admin.');
        fields[key] = target;
      }
      await client.menu('/ppp/secret').set(fields, id(s));
      const check = await secret(client, order.username);
      if (Object.entries(fields).some(([k,v]) => value(check,k) !== v)) throw new Error('Pemulihan profil/IP belum terverifikasi.');
      const sessions = await client.menu('/ppp/active').where('name',order.username).get({ proplist: ['.id','name'] });
      for (const s of sessions) await client.menu('/ppp/active').remove(id(s));
      return true;
    });
  }
  return { inspect, apply, verified, restore };
}
module.exports = { PROFILE, createAdapter, rate30 };
