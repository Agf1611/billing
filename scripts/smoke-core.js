const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
process.chdir(root);

function listRoutePaths(router) {
  return (router.stack || [])
    .filter((layer) => layer && layer.route && layer.route.path)
    .map((layer) => String(layer.route.path));
}

(async () => {
try {
  const publicLinkService = require('../services/publicLinkService');
  const runtimeSafety = require('../config/runtimeSafety');
  const customerRouter = require('../routes/customerPortal');
  const adminRouter = require('../routes/adminPortal');
  const techRouter = require('../routes/techPortal');
  const techService = require('../services/techService');
  const { compressImageToTarget } = require('../services/imageUploadService');
  const sharp = require('sharp');

  const base = publicLinkService.resolveRequestBaseUrl({
    protocol: 'http',
    headers: {
      origin: '',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'billing.example.com'
    },
    get(name) {
      return name === 'host' ? 'localhost:3001' : '';
    }
  });

  assert.strictEqual(base, 'https://billing.example.com');
  assert.ok(
    publicLinkService.buildCustomerCheckBillingLink({ phone: '08123' }, { baseUrl: base })
      .startsWith('https://billing.example.com/customer/check-billing?q=')
  );
  assert.strictEqual(
    runtimeSafety.resolveSafeBackRedirect({
      protocol: 'https',
      headers: {},
      get(name) {
        if (name === 'host') return 'billing.example.com';
        if (name === 'Referrer') return 'https://billing.example.com/admin/customers';
        if (name === 'Referer') return 'https://billing.example.com/admin/customers';
        return '';
      }
    }, '/admin'),
    '/admin/customers'
  );

  const customerPaths = listRoutePaths(customerRouter);
  assert.ok(customerPaths.includes('/login'));
  assert.ok(customerPaths.includes('/check-billing'));
  assert.ok(customerPaths.includes('/payment/static/:invoiceId'));

  const adminPaths = listRoutePaths(adminRouter);
  assert.ok(adminPaths.includes('/billing/:id/whatsapp'));
  assert.ok(adminPaths.includes('/update'));
  assert.ok(adminPaths.includes('/settings'));

  const techPaths = listRoutePaths(techRouter);
  assert.ok(techPaths.includes('/profile'));
  assert.throws(
    () => techService.updateTechnicianProfile(0, { name: 'Teknisi', phone: '' }),
    /Akun teknisi tidak valid/
  );

  const smallAvatar = await sharp({
    create: { width: 320, height: 320, channels: 3, background: '#073dcc' }
  }).png().toBuffer();
  const optimizedAvatar = await compressImageToTarget({
    buffer: smallAvatar,
    size: smallAvatar.length,
    mimetype: 'image/png'
  }, { maxBytes: 500 * 1024, maxDimension: 720 });
  assert.ok(optimizedAvatar.size <= 500 * 1024);
  assert.strictEqual(optimizedAvatar.mimeType, 'image/webp');

  for (const mimetype of ['image/jpg', 'application/octet-stream']) {
    const optimizedAndroidPhoto = await compressImageToTarget({
      buffer: smallAvatar,
      size: smallAvatar.length,
      mimetype,
      originalname: 'bukti-lapangan.jpg'
    }, { maxBytes: 500 * 1024, maxDimension: 720 });
    assert.ok(optimizedAndroidPhoto.size <= 500 * 1024, `Foto Android ${mimetype} harus dapat dikompres.`);
    assert.strictEqual(optimizedAndroidPhoto.mimeType, 'image/webp');
  }

  const techDashboardSource = fs.readFileSync(path.join(root, 'views', 'tech', 'dashboard.ejs'), 'utf8');
  assert.ok(/action="\/tech\/tasks\/<%= task\.id %>\/complete" enctype="multipart\/form-data"/.test(techDashboardSource));
  assert.ok(/data-tech-evidence-upload-url="\/tech\/tasks\/<%= task\.id %>\/evidence"/.test(techDashboardSource));
  assert.ok(/router\.post\('\/tasks\/:id\/evidence', requireTechSession, taskEvidenceUpload/.test(fs.readFileSync(path.join(root, 'routes', 'techPortal.js'), 'utf8')));
  assert.ok(/name="evidence"/.test(techDashboardSource));
  assert.ok(/buildRouteHref\(task\.customer_lat, task\.customer_lng/.test(techDashboardSource));
  assert.ok(/dir_action=navigate/.test(techDashboardSource));
  const techTicketSource = fs.readFileSync(path.join(root, 'views', 'tech', 'ticket_detail.ejs'), 'utf8');
  assert.ok(/data-tech-evidence-upload-url="\/tech\/tasks\/<%= ticket\.technician_task_id %>\/evidence"/.test(techTicketSource));
  assert.ok(/ticket\.customer_lat/.test(techTicketSource));

  const browserCompressorSource = fs.readFileSync(path.join(root, 'public', 'js', 'image-upload-compressor.js'), 'utf8');
  assert.ok(browserCompressorSource.includes('const DISPLAY_LIMIT_BYTES = 500 * 1024;'));
  assert.ok(browserCompressorSource.includes("canvasToBlob(canvas, 'image/webp', quality)"));
  assert.ok(browserCompressorSource.includes("event.stopImmediatePropagation();"));
  const sharedUploadShells = [
    path.join(root, 'views', 'dashboard.ejs'),
    path.join(root, 'views', 'admin', 'partials', 'sidebar.ejs'),
    path.join(root, 'views', 'tech', 'partials', 'header.ejs'),
    path.join(root, 'views', 'sales', 'portal.ejs')
  ];
  sharedUploadShells.forEach((filePath) => {
    assert.ok(fs.readFileSync(filePath, 'utf8').includes('/js/image-upload-compressor.js'), `${filePath} harus memuat kompresor gambar.`);
  });
  [
    path.join(root, 'routes', 'adminPortal.js'),
    path.join(root, 'routes', 'collectorPortal.js'),
    path.join(root, 'routes', 'salesPortal.js'),
    path.join(root, 'routes', 'admin', 'registerWhatsappRoutes.js')
  ].forEach((filePath) => {
    assert.ok(!/maxBytes\s*:\s*(?:650|900)\s*\*\s*1024/.test(fs.readFileSync(filePath, 'utf8')), `${filePath} masih menyimpan gambar di atas 500 KB.`);
  });

  const appSource = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
  assert.ok(appSource.includes("app.post('/api/webhook/v1/payment-notif'"));
  assert.ok(appSource.includes("app.get('/health'"));

  console.log('OK core smoke checks');
  setImmediate(() => process.exit(0));
} catch (error) {
  console.error(error.stack || error.message || error);
  setImmediate(() => process.exit(1));
}
})();
