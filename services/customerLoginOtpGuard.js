'use strict';

// Coalesce requests from the same browser while WhatsApp delivery/session saving is in progress.
// A short success window also covers requests that loaded an older session snapshot.
function createOtpGuard({ now = Date.now, settleMs = 30000, maxEntries = 5000 } = {}) {
  const requests = new Map();
  function keyFor(sessionId, customerId) {
    if (!sessionId || !Number(customerId)) throw new Error('Sesi login tidak valid. Silakan muat ulang halaman.');
    return JSON.stringify([sessionId, Number(customerId)]);
  }
  function valid(pending, customerId, phone) {
    return pending && Number(pending.customerId) === Number(customerId) &&
      pending.phone === phone && Number(pending.expiry) > now();
  }
  return {
    async request({ sessionId, customerId, phone, pending, send }) {
      if (valid(pending, customerId, phone)) return { ...pending };
      const key = keyFor(sessionId, customerId);
      for (const [id, entry] of requests) {
        if (entry.expires <= now()) requests.delete(id);
      }
      const previous = requests.get(key);
      if (previous && previous.phone === phone) return { ...await previous.promise };
      if (requests.size >= maxEntries) throw new Error('Login sedang sibuk. Silakan coba beberapa saat lagi.');
      const entry = { phone, expires: Infinity };
      entry.promise = Promise.resolve().then(send).then(result => {
        if (!valid(result, customerId, phone)) throw new Error('Kode login tidak valid. Silakan coba kembali.');
        entry.expires = Math.min(Number(result.expiry), now() + settleMs);
        return { ...result };
      }).catch(error => {
        if (requests.get(key) === entry) requests.delete(key);
        throw error;
      });
      requests.set(key, entry);
      return { ...await entry.promise };
    },
    clear(sessionId, customerId) { requests.delete(keyFor(sessionId, customerId)); }
  };
}

module.exports = createOtpGuard();
module.exports.createOtpGuard = createOtpGuard;
