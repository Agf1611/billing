// Prepare links at the transport boundary; stored messages remain usable as plain text.
function buttonLabel(url, context = '') {
  const path = url.pathname.toLowerCase();
  if (/receipt|kwitansi/.test(path) || /bukti pembayaran|kwitansi/i.test(context)) return 'Bukti Pembayaran';
  if (/download|\.apk$/i.test(path) || /download|unduh/i.test(url.hash + context)) return 'Unduh Aplikasi';
  if (/chat\.whatsapp\.com/.test(url.hostname)) return 'Gabung Grup';
  if (/wa\.me|api\.whatsapp\.com/.test(url.hostname)) return 'Hubungi Admin';
  if (/\/login\/?$/.test(path) && url.searchParams.has('username')) return 'Login WiFi';
  if (/voucher/.test(path) && !/bayar|pembayaran/i.test(context)) return 'Lihat Voucher';
  if (/bayar|pembayaran|checkout/i.test(context) || /tripay|doku|midtrans/.test(url.hostname)) return 'Bayar Sekarang';
  if (/check-billing|invoice|tagihan/.test(path) || /tagihan/i.test(context)) return 'Lihat Tagihan';
  if (/\/customer\/login/.test(path)) return 'Buka Aplikasi';
  return 'Lihat Detail';
}

function isLinkInstruction(value) {
  const text = String(value || '').replace(/[*_~]/g, '').trim();
  return /^(?:(?:cek\s*&\s*bayar|cek tagihan|cek layanan|bukti pembayaran|login portal|download aplikasi|unduh aplikasi|link(?: pembayaran)?|bayar(?: sekarang)?|status(?: voucher)?|lihat voucher|login(?: wifi)?|gabung grup|grup(?: pelanggan)?)\s*:?|silakan (?:selesaikan pembayaran melalui link berikut|klik (?:link|tautan)(?: berikut)?|buka (?:link|tautan)(?: berikut)?)\s*:?|cek status dan ambil kode voucher\s*:?)$/i.test(text);
}

function copyButtons(text) {
  if (/\bOTP\b|KODE VERIFIKASI|KODE MASUK APLIKASI/i.test(text)) {
    const match = text.match(/Kode\s+(?:Anda adalah|verifikasi(?: Anda| contoh)?|OTP|Anda)\s*:\s*\*?([0-9]{4,8})\b/i);
    return match ? [`copy|Salin OTP|${match[1]}`] : [];
  }
  if (/VOUCHER WIFI SIAP|voucher.*siap digunakan/i.test(text)) {
    const code = text.match(/^Kode\s*:\s*\*?([^\s*]{1,64})/im);
    if (code) return [`copy|Salin Kode|${code[1]}`];
    const user = text.match(/^Username\s*:\s*\*?([^\s*]{1,64})/im);
    const pass = text.match(/^Password\s*:\s*\*?([^\s*]{1,64})/im);
    if (user && pass) return [`copy|Salin Username|${user[1]}`, `copy|Salin Password|${pass[1]}`];
  }
  const caption = text.match(/^Voucher WiFi\s+([a-z0-9_-]{4,64})\s*$/im);
  return caption ? [`copy|Salin Kode|${caption[1]}`] : [];
}

function buildLinkButtonMessage(value) {
  const original = String(value || '').trim();
  if (!original) return null;
  const copies = copyButtons(original);
  if (copies.length) {
    // ponytail: keep OTP and voucher codes in plain text until copy-button delivery is verified on phones.
    return null;
  }
  if (/\bOTP\b\s*[:* -]*\d{4,8}\b/i.test(original)) return null;
  const links = new Map();
  const lines = original.split(/\r?\n/);
  let invalid = false;
  const output = [];
  for (let i = 0; i < lines.length; i += 1) {
    let found = false;
    const remaining = lines[i].replace(/https?:\/\/[^\s<>"`]+/gi, (match) => {
      // Keep sentence punctuation outside the URL, including balanced parentheses.
      let raw = match.replace(/[.,;!*]+$/, '');
      while (raw.endsWith(')') && (raw.match(/\)/g) || []).length > (raw.match(/\(/g) || []).length) raw = raw.slice(0, -1);
      let parsed;
      try { parsed = new URL(raw); } catch (_) { invalid = true; return match; }
      if (!parsed.hostname || parsed.username || parsed.password || raw.length > 2048) {
        invalid = true;
        return match;
      }
      const context = lines[i].replace(match, '').trim() || lines[i - 1] || '';
      const label = buttonLabel(parsed, context);
      // The application login and its download section share one page.
      const key = /\/customer\/login\/?$/.test(parsed.pathname) && ['', '#download-aplikasi'].includes(parsed.hash)
        ? `${parsed.origin}${parsed.pathname}${parsed.search}` : raw;
      if (!links.has(key) || label === 'Unduh Aplikasi') links.set(key, { label, url: raw });
      found = true;
      return '';
    }).trim();
    if (found && output.length && isLinkInstruction(output[output.length - 1])) output.pop();
    if (found && (!remaining.replace(/[\s*_:().,;!\-→👉🔗]/gu, '') || isLinkInstruction(remaining))) continue;
    output.push(remaining);
  }
  if (invalid || links.size + copies.length > 3) return null;
  if (!links.size) return copies.length ? { message: original, template: copies } : null;
  const text = output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const body = `${text || 'Informasi layanan Anda.'}\n\nPilih tombol di bawah.`;
  if (body.length > 4096) return null;
  return { message: body, template: [...copies, ...[...links.values()].map(({ label, url }) => `url|${label}|${url}`)] };
}

module.exports = { buildLinkButtonMessage, buttonLabel, copyButtons };
