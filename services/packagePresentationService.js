'use strict';

// Customer-facing labels only. Never use these values to provision a router,
// calculate an invoice, or replace a package's stored speed/price.
function presentPackage(pkg = {}) {
  const price = Number(pkg.package_price ?? pkg.price ?? 0);
  const normalMbps = Math.max(0, Number(pkg.speed_down || 0) / 1000);
  const originalName = String(pkg.package_name || pkg.name || 'Paket Internet');
  const tiers = [
    {price:120000, speeds:[3], name:'Home Mini', tier:'mini'},
    {price:150000, speeds:[5,10], name:'Home Lite', tier:'lite'},
    {price:200000, speeds:[10], name:'Home Plus', tier:'plus'},
    {price:240000, speeds:[15], name:'Home Pro', tier:'pro'}
  ];
  const match = tiers.find(t => t.price === price && t.speeds.includes(normalMbps));
  const burstMbps = match?.tier === 'lite' && normalMbps === 5 ? 10 : null;
  return {
    name:match?.name || originalName, originalName, tier:match?.tier || 'standard',
    normalMbps, maxMbps:burstMbps || normalMbps, burstMbps,
    speedText:(burstMbps || normalMbps) > 0 ? `Hingga ${burstMbps || normalMbps} Mbps` : 'Kecepatan belum tersedia',
    detailText:burstMbps
      ? `Kecepatan normal hingga ${normalMbps} Mbps. Bonus burst hingga ${burstMbps} Mbps bersifat sementara saat kapasitas tersedia.`
      : 'Kecepatan dapat berubah mengikuti pemakaian bersama dan kondisi jaringan.'
  };
}

module.exports = { presentPackage };
