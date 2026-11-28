const customerService = require('./customerService');
const massOutageService = require('./massOutageService');
const { resolveBranding } = require('./brandingService');
const paymentGatewayPolicy = require('./paymentGatewayPolicy');

const JAKARTA_TIME_ZONE = 'Asia/Jakarta';

function cleanText(value, fallback = '') {
  const text = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || fallback;
}

function formatCurrency(value) {
  const amount = Math.max(0, Math.round(Number(value || 0) || 0));
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(amount);
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: JAKARTA_TIME_ZONE,
    dateStyle: 'long',
    timeStyle: 'short'
  }).format(date).replace('.', ':') + ' WIB';
}

function buildSpeedLabel(pkg = {}) {
  const down = Math.max(0, Math.round((Number(pkg.speed_down || 0) || 0) / 1000));
  const up = Math.max(0, Math.round((Number(pkg.speed_up || 0) || 0) / 1000));
  if (!down && !up) return 'Hubungi admin untuk detail kecepatan';
  if (!up) return `hingga ${down} Mbps`;
  return `download hingga ${down} Mbps, upload hingga ${up} Mbps`;
}

function getPaymentDescription(settings = {}) {
  const gateway = paymentGatewayPolicy.selected(settings);
  const labels = {
    doku: 'Pembayaran online melalui DOKU Checkout. Pilihan QRIS, virtual account, atau e-wallet mengikuti kanal yang aktif saat transaksi.',
    tripay: 'Pembayaran online melalui Tripay. Kanal yang tersedia ditampilkan pada halaman pembayaran.',
    duitku: 'Pembayaran online melalui Duitku. Kanal yang tersedia ditampilkan pada halaman pembayaran.',
    midtrans: 'Pembayaran online melalui Midtrans. Kanal yang tersedia ditampilkan pada halaman pembayaran.',
    xendit: 'Pembayaran online melalui Xendit. Kanal yang tersedia ditampilkan pada halaman pembayaran.',
    static: 'QRIS Otomatis SICKAS tersedia pada halaman pembayaran.',
    none: 'Pembayaran online sedang tidak diaktifkan.'
  };
  const methods = [labels[gateway] || labels.none];
  if (cleanText(settings.manual_payment_bank)) {
    methods.push('Transfer bank manual tersedia. Rekening dan nominal pembayaran yang benar hanya mengikuti halaman pembayaran resmi.');
  }
  return methods;
}

function safePackages() {
  try {
    return customerService.getPortalPackages()
      .slice(0, 50)
      .map((pkg) => ({
        name: cleanText(pkg.name, 'Paket internet'),
        speed: buildSpeedLabel(pkg),
        price: formatCurrency(pkg.price),
        description: cleanText(pkg.description)
      }));
  } catch (_) {
    return [];
  }
}

function safeOutages() {
  try {
    return massOutageService.listOpenIncidents()
      .slice(0, 20)
      .map((incident) => ({
        area: cleanText(incident.zoneLabel, 'Area layanan'),
        detectedAt: formatDateTime(incident.detectedAt),
        duration: cleanText(incident.durationLabel)
      }));
  } catch (_) {
    return [];
  }
}

function buildFaq(brandName, links) {
  return [
    {
      question: 'Bagaimana cara mengecek tagihan?',
      answer: `Buka ${links.checkBilling}, lalu masukkan ID pelanggan atau nomor HP yang terdaftar dengan tepat.`
    },
    {
      question: 'Bagaimana cara membayar tagihan?',
      answer: 'Pilih invoice yang akan dibayar, periksa kembali nominalnya, lalu ikuti metode dan instruksi yang tampil pada halaman pembayaran resmi.'
    },
    {
      question: 'Mengapa pembayaran belum tercatat?',
      answer: 'Jangan membayar ulang terlebih dahulu. Buka kembali halaman status pembayaran dan gunakan tombol Cek Lagi. Jika status belum berubah, hubungi admin dengan menyebutkan ID pelanggan dan waktu pembayaran.'
    },
    {
      question: 'Bagaimana mengecek internet atau router?',
      answer: `Masuk ke ${links.customerPortal}, lalu buka menu Router. Status individual tidak tersedia di halaman pengetahuan umum ini.`
    },
    {
      question: 'Apa yang dilakukan ketika internet putus?',
      answer: 'Periksa listrik modem atau ONU dan router. Pastikan kabel tidak longgar. Hindari menekan tombol reset. Jika lampu LOS merah atau layanan tetap putus, buat tiket Bantuan dari portal pelanggan.'
    },
    {
      question: 'Bagaimana menghubungi bantuan?',
      answer: `Gunakan menu Bantuan pada portal pelanggan agar laporan tercatat dan dapat dipantau oleh tim ${brandName}.`
    },
    {
      question: 'Bolehkah AI menyebutkan data pelanggan?',
      answer: 'Tidak. AI harus mengarahkan pelanggan ke portal resmi untuk tagihan, pemakaian, status perangkat, alamat, dan data akun individual.'
    }
  ];
}

function buildAiKnowledge(settings = {}, options = {}) {
  const branding = resolveBranding(settings);
  const baseUrl = cleanText(options.baseUrl).replace(/\/+$/, '');
  const brandName = cleanText(branding.operator.brandName, 'SICKAS');
  const links = {
    customerPortal: `${baseUrl}/customer/login`,
    checkBilling: `${baseUrl}/customer/check-billing`
  };
  const provider = branding.provider.enabled
    ? {
        name: cleanText(branding.provider.displayName),
        address: cleanText(branding.provider.address),
        phone: cleanText(branding.provider.phone),
        email: cleanText(branding.provider.email)
      }
    : null;

  return {
    title: `Pengetahuan Layanan ${brandName}`,
    brandName,
    legalName: cleanText(branding.operator.legalName),
    provider,
    contact: {
      phone: cleanText(branding.operator.phone),
      email: cleanText(branding.operator.email),
      address: cleanText(branding.operator.address),
      operationalHours: cleanText(settings.operational_hours, 'Hubungi admin untuk jam operasional terbaru')
    },
    packages: safePackages(),
    paymentMethods: getPaymentDescription(settings),
    outages: safeOutages(),
    links,
    faq: buildFaq(brandName, links),
    lastUpdated: formatDateTime(options.now || new Date()),
    privacyNotice: 'Halaman ini hanya berisi pengetahuan layanan umum dan tidak memuat data pribadi pelanggan. Untuk tagihan, pemakaian, status perangkat, alamat, atau data akun individual, arahkan pelanggan ke portal resmi.'
  };
}

function buildAiKnowledgeText(knowledge = {}) {
  const lines = [
    knowledge.title,
    `Terakhir diperbarui: ${knowledge.lastUpdated}`,
    '',
    'IDENTITAS LAYANAN',
    `Brand layanan: ${knowledge.brandName}`,
    knowledge.legalName ? `Pengelola: ${knowledge.legalName}` : '',
    knowledge.provider?.name ? `Penyelenggara ISP: ${knowledge.provider.name}` : '',
    '',
    'KONTAK RESMI',
    knowledge.contact?.phone ? `Telepon/WhatsApp: ${knowledge.contact.phone}` : '',
    knowledge.contact?.email ? `Email: ${knowledge.contact.email}` : '',
    knowledge.contact?.address ? `Alamat: ${knowledge.contact.address}` : '',
    `Jam layanan: ${knowledge.contact?.operationalHours || '-'}`,
    '',
    'PAKET AKTIF',
    ...(knowledge.packages?.length
      ? knowledge.packages.map((pkg) => `- ${pkg.name}: ${pkg.speed}; ${pkg.price}${pkg.description ? `; ${pkg.description}` : ''}`)
      : ['- Daftar paket belum dipublikasikan. Hubungi admin untuk informasi terbaru.']),
    '',
    'PEMBAYARAN',
    ...(knowledge.paymentMethods || []).map((method) => `- ${method}`),
    `- Cek tagihan: ${knowledge.links?.checkBilling || ''}`,
    '',
    'STATUS GANGGUAN UMUM',
    ...(knowledge.outages?.length
      ? knowledge.outages.map((item) => `- ${item.area}; terdeteksi ${item.detectedAt || '-'}${item.duration ? `; durasi ${item.duration}` : ''}`)
      : ['- Tidak ada gangguan umum yang sedang tercatat pada waktu pembaruan. Status pelanggan individual tetap harus diperiksa melalui portal.']),
    '',
    'TANYA JAWAB',
    ...(knowledge.faq || []).flatMap((item) => [`T: ${item.question}`, `J: ${item.answer}`, '']),
    'BATASAN PRIVASI',
    knowledge.privacyNotice,
    '',
    `Portal pelanggan: ${knowledge.links?.customerPortal || ''}`
  ];
  return lines.filter((line, index) => line || lines[index - 1] !== '').join('\n').trim() + '\n';
}

module.exports = {
  buildAiKnowledge,
  buildAiKnowledgeText
};
