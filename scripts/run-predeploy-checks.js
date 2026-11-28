#!/usr/bin/env node

const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const checks = [
  'audit-public-release.js',
  'check-syntax.js',
  'smoke-render.js',
  'test-sales-portal.js',
  'smoke-core.js',
  'static-scan.js',
  'test-security-baseline.js'
];

for (const script of checks) {
  console.log(`\n[predeploy] ${script}`);
  const result = spawnSync(process.execPath, [path.join(__dirname, script)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'test' }
  });
  if (result.status !== 0) process.exit(result.status || 1);
}

console.log('\nPredeploy source checks lulus.');
