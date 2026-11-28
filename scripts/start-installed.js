#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
try {
  const settings = {...JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8')),
    ...JSON.parse(fs.readFileSync(path.join(root,'settings.local.json'),'utf8'))};
  require('../config/security').assertCriticalSecuritySettings(settings);
  if (!require('../config/security').isStrongAdminApiKey(settings.admin_api_key)) throw Error('admin_api_key belum aman.');
} catch (error) {
  console.error('Konfigurasi awal belum siap. Jalankan npm run setup. Detail: ' + (error.code === 'ENOENT' ? 'settings.local.json belum tersedia.' : error.message));
  process.exit(1);
}
process.chdir(root);
process.env.NODE_ENV ||= 'production';
require('../app-customer');
