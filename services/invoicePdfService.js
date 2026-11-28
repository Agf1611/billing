const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');
const { resolveBranding } = require('./brandingService');

const PUBLIC_ROOT = path.resolve(__dirname, '..', 'public');
const MONTH_NAMES = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

function formatCurrency(value) {
  return `Rp ${Math.max(0, Number(value || 0)).toLocaleString('id-ID')}`;
}

function formatDate(value) {
  if (!value) return '-';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  }).format(date);
}

function formatDateTime(value) {
  if (!value) return '-';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function invoicePeriod(invoice) {
  const month = Number(invoice?.period_month || 0);
  return `${MONTH_NAMES[month - 1] || month || '-'} ${invoice?.period_year || '-'}`;
}

function invoiceDueDate(invoice, customer) {
  const year = Number(invoice?.period_year || 0);
  const month = Number(invoice?.period_month || 0);
  if (!year || !month) return null;
  const lastDay = new Date(year, month, 0).getDate();
  const day = Math.max(1, Math.min(Number(invoice?.due_day_snapshot || customer?.isolate_day || 28), lastDay));
  return new Date(year, month - 1, day, 23, 59, 59, 999);
}

function localPublicAsset(assetUrl) {
  const raw = String(assetUrl || '').trim();
  if (!raw || /^https?:\/\//i.test(raw) || /^data:/i.test(raw)) return '';
  let clean = raw.split('?')[0].split('#')[0];
  try { clean = decodeURIComponent(clean); } catch (_) {}
  clean = clean.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_ROOT, clean);
  if (resolved !== PUBLIC_ROOT && !resolved.startsWith(`${PUBLIC_ROOT}${path.sep}`)) return '';
  return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : '';
}

async function loadCompanyLogo(logoUrl) {
  const candidates = [logoUrl, '/img/sickas-logo.png'];
  for (const candidate of candidates) {
    const filePath = localPublicAsset(candidate);
    if (!filePath) continue;
    try {
      return await sharp(filePath)
        .resize({ width: 360, height: 140, fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
    } catch (_) {}
  }
  return null;
}

function drawLabelValue(doc, label, value, x, y, width) {
  doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(8).text(String(label).toUpperCase(), x, y, { width });
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10.5).text(String(value || '-'), x, y + 14, { width });
}

function drawHorizontalLine(doc, y, color = '#dbe5f1') {
  doc.moveTo(48, y).lineTo(547, y).lineWidth(1).strokeColor(color).stroke();
}

async function createInvoicePdf({ invoice, customer, settings = {} }) {
  if (!invoice || !customer) throw new Error('Data invoice tidak lengkap');
  const branding = resolveBranding(settings);
  const operator = branding.operator || {};
  const provider = branding.provider || {};
  const issuer = provider.enabled ? provider : operator;
  const issuerName = String(issuer.legalName || issuer.brandName || 'SICKAS').trim();
  const issuerBrandName = String(issuer.brandName || issuerName).trim();
  const operatorName = String(operator.brandName || 'SICKAS').trim();
  const logo = await loadCompanyLogo(issuer.logoUrl);
  const chunks = [];
  const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: {
    Title: `Invoice INV-${invoice.id}`,
    Author: issuerName,
    Subject: `Tagihan internet ${invoicePeriod(invoice)}`
  } });
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const companyName = issuerName;
  const companyLegalName = issuerBrandName;
  const companyAddress = String(issuer.address || '').trim();
  const companyPhone = String(issuer.phone || '').trim();
  const companyEmail = String(issuer.email || '').trim();
  const paid = String(invoice.status || '').trim().toLowerCase() === 'paid';
  const statusLabel = paid ? 'LUNAS' : 'BELUM LUNAS';
  const statusColor = paid ? '#087a50' : '#b45309';
  const statusBackground = paid ? '#dcfce7' : '#fef3c7';
  const invoiceCode = `INV-${invoice.id}-${invoice.period_month}-${invoice.period_year}`;
  const dueDate = invoiceDueDate(invoice, customer);
  const packageName = String(invoice.package_name || customer.package_name || 'Paket Internet');
  const customerCode = String(customer.customer_code || customer.id || '-');
  const address = String(customer.address || customer.install_address || '-');
  const invoiceAmount = Math.max(0, Number(invoice.amount || 0));

  doc.rect(0, 0, 595.28, 16).fill('#155eef');
  if (logo) doc.image(logo, 48, 42, { fit: [92, 50], align: 'left', valign: 'center' });
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(16).text(companyName, 154, 43, { width: 250 });
  if (companyLegalName && companyLegalName !== companyName) {
    doc.fillColor('#475569').font('Helvetica').fontSize(8.5).text(companyLegalName, 154, 63, { width: 250 });
  }
  const contact = [companyAddress, companyPhone ? `Telp/WA: ${companyPhone}` : '', companyEmail].filter(Boolean).join('\n');
  doc.fillColor('#64748b').font('Helvetica').fontSize(8).text(contact || 'Informasi perusahaan tersedia di portal pelanggan.', 154, 77, { width: 260, lineGap: 2 });
  if (provider.enabled) {
    doc.fillColor('#155eef').font('Helvetica-Bold').fontSize(7.5).text(`Dikelola melalui layanan ${operatorName}`, 154, 105, { width: 260 });
  }

  doc.fillColor('#155eef').font('Helvetica-Bold').fontSize(10).text(paid ? 'INVOICE PEMBAYARAN' : 'INVOICE TAGIHAN', 430, 43, { width: 117, align: 'right' });
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(invoiceCode, 405, 61, { width: 142, align: 'right' });
  doc.roundedRect(455, 82, 92, 23, 5).fill(statusBackground);
  doc.fillColor(statusColor).font('Helvetica-Bold').fontSize(8).text(statusLabel, 455, 90, { width: 92, align: 'center' });

  drawHorizontalLine(doc, 126);
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(13).text('Informasi Pelanggan', 48, 145);
  doc.roundedRect(48, 168, 499, 84, 7).fillAndStroke('#f8fafc', '#dbe5f1');
  drawLabelValue(doc, 'Nama pelanggan', customer.name || invoice.customer_name || '-', 64, 184, 205);
  drawLabelValue(doc, 'ID pelanggan', customerCode, 296, 184, 110);
  drawLabelValue(doc, 'Nomor telepon', customer.phone || invoice.customer_phone || '-', 420, 184, 110);
  drawLabelValue(doc, 'Alamat pemasangan', address, 64, 220, 466);

  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(13).text('Rincian Invoice', 48, 278);
  doc.roundedRect(48, 301, 499, 63, 7).fillAndStroke('#ffffff', '#dbe5f1');
  drawLabelValue(doc, 'Periode', invoicePeriod(invoice), 64, 317, 120);
  drawLabelValue(doc, 'Tanggal dibuat', formatDate(invoice.created_at || new Date()), 195, 317, 125);
  drawLabelValue(doc, 'Jatuh tempo', formatDate(dueDate), 332, 317, 110);
  drawLabelValue(doc, 'Status', statusLabel, 455, 317, 76);

  const tableTop = 392;
  doc.roundedRect(48, tableTop, 499, 36, 6).fill('#0c2f5f');
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9)
    .text('LAYANAN', 64, tableTop + 13, { width: 270 })
    .text('PERIODE', 345, tableTop + 13, { width: 90 })
    .text('JUMLAH', 444, tableTop + 13, { width: 87, align: 'right' });
  doc.rect(48, tableTop + 36, 499, 57).fillAndStroke('#ffffff', '#dbe5f1');
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10.5).text(packageName, 64, tableTop + 53, { width: 270 });
  doc.fillColor('#64748b').font('Helvetica').fontSize(8.5).text('Layanan internet pelanggan', 64, tableTop + 70, { width: 270 });
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text(invoicePeriod(invoice), 345, tableTop + 56, { width: 90 });
  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(formatCurrency(invoiceAmount), 444, tableTop + 55, { width: 87, align: 'right' });

  doc.roundedRect(316, 510, 231, 76, 7).fillAndStroke('#eef4ff', '#bfd2f5');
  doc.fillColor('#475569').font('Helvetica-Bold').fontSize(9).text(paid ? 'TOTAL DIBAYAR' : 'TOTAL TAGIHAN', 332, 526, { width: 199 });
  doc.fillColor('#155eef').font('Helvetica-Bold').fontSize(21).text(formatCurrency(invoiceAmount), 332, 546, { width: 199, align: 'right' });

  doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(paid ? 'Informasi Pembayaran' : 'Informasi Tagihan', 48, 518);
  if (paid) {
    doc.fillColor('#475569').font('Helvetica').fontSize(9)
      .text(`Waktu bayar: ${formatDateTime(invoice.paid_at)}`, 48, 540, { width: 245 })
      .text(`Metode: ${invoice.payment_method || invoice.payment_gateway || invoice.paid_by_name || 'Admin'}`, 48, 557, { width: 245 });
  } else {
    doc.fillColor('#475569').font('Helvetica').fontSize(9)
      .text(`Mohon selesaikan pembayaran paling lambat ${formatDate(dueDate)}.`, 48, 540, { width: 245, lineGap: 3 })
      .text('Gunakan menu Tagihan pada portal pelanggan untuk memilih metode pembayaran.', 48, 560, { width: 245, lineGap: 3 });
  }

  drawHorizontalLine(doc, 650);
  doc.fillColor('#64748b').font('Helvetica').fontSize(8.5)
    .text('Dokumen ini dibuat secara elektronik oleh sistem billing dan dapat digunakan sebagai informasi tagihan resmi.', 48, 670, { width: 499, align: 'center', lineGap: 3 });
  doc.fillColor('#94a3b8').fontSize(8).text(`Dicetak ${formatDateTime(new Date())}`, 48, 714, { width: 499, align: 'center' });

  doc.end();
  return finished;
}

function buildInvoicePdfFilename(invoice) {
  const month = String(Number(invoice?.period_month || 0)).padStart(2, '0');
  const year = String(invoice?.period_year || 'periode');
  return `Invoice-${Number(invoice?.id || 0)}-${year}-${month}.pdf`;
}

module.exports = {
  createInvoicePdf,
  buildInvoicePdfFilename,
  invoicePeriod,
  invoiceDueDate
};
