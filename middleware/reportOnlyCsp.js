const helmet = require('helmet');

const directives = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  objectSrc: ["'none'"],
  scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https:', 'http:'],
  scriptSrcAttr: ["'unsafe-inline'"],
  styleSrc: ["'self'", "'unsafe-inline'", 'https:', 'http:'],
  imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
  fontSrc: ["'self'", 'data:', 'https:', 'http:'],
  connectSrc: ["'self'", 'https:', 'http:', 'ws:', 'wss:'],
  frameSrc: ["'self'", 'https:', 'http:'],
  mediaSrc: ["'self'", 'data:', 'blob:', 'https:', 'http:'],
  workerSrc: ["'self'", 'blob:'],
  formAction: ["'self'", 'https:', 'http:'],
  frameAncestors: ["'self'"]
};

function createReportOnlyCsp() {
  return helmet.contentSecurityPolicy({
    directives,
    reportOnly: true
  });
}

module.exports = { createReportOnlyCsp, directives };
