#!/usr/bin/env node

const assert = require('assert');
const express = require('express');
const { createReportOnlyCsp, directives } = require('../middleware/reportOnlyCsp');

async function main() {
  assert.deepStrictEqual(directives.objectSrc, ["'none'"]);
  assert.deepStrictEqual(directives.frameAncestors, ["'self'"]);

  const app = express();
  app.use(createReportOnlyCsp());
  app.get('/health', (_req, res) => res.json({ ok: true }));

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.strictEqual(response.status, 200);
    const header = response.headers.get('content-security-policy-report-only') || '';
    assert.ok(header.includes("object-src 'none'"));
    assert.ok(header.includes("frame-ancestors 'self'"));
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  console.log('OK security baseline');
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exit(1);
});
