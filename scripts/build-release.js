#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');

if (process.argv.includes('--help')) {
  console.log('Usage: npm run release:build\nMembuat arsip ZIP hanya dari commit Git yang bersih.');
  process.exit(0);
}

run(process.execPath, [path.join(__dirname, 'run-predeploy-checks.js')]);

const status = capture('git', ['status', '--porcelain']);
if (status.trim()) {
  console.error('Release dibatalkan: commit atau bersihkan seluruh perubahan tracked/untracked terlebih dahulu.');
  process.exit(1);
}

const commit = capture('git', ['rev-parse', '--short=12', 'HEAD']).trim();
const version = fs.existsSync(path.join(root, 'version.txt'))
  ? fs.readFileSync(path.join(root, 'version.txt'), 'utf8').trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
  : 'unversioned';
const archiveName = `billing-rtrw-${version || 'unversioned'}-${commit}.zip`;
const archivePath = path.join(distDir, archiveName);

fs.mkdirSync(distDir, { recursive: true });
run('git', ['archive', '--format=zip', '--prefix=billing-rtrw/', '--output', archivePath, 'HEAD']);

const digest = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
fs.writeFileSync(`${archivePath}.sha256`, `${digest}  ${archiveName}\n`, 'utf8');

console.log(`Release: ${archivePath}`);
console.log(`SHA256 : ${digest}`);

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}

function capture(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(String(result.stderr || result.stdout || `${command} gagal`).trim());
    process.exit(result.status || 1);
  }
  return String(result.stdout || '');
}
