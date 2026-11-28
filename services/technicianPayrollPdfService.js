const PDFDocument = require('pdfkit');

function money(value) {
  return `Rp${Number(value || 0).toLocaleString('id-ID')}`;
}

function periodLabel(payroll) {
  if (String(payroll.period_type || 'weekly') === 'monthly') {
    return new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' })
      .format(new Date(`${payroll.period_start}T12:00:00+07:00`));
  }
  return `${payroll.period_start} s.d. ${payroll.period_end}`;
}

function drawRow(doc, label, value, options = {}) {
  const y = doc.y;
  doc.font(options.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(options.size || 9).fillColor(options.color || '#17233e');
  doc.text(String(label || ''), 48, y, { width: 330 });
  doc.text(String(value || ''), 390, y, { width: 155, align: 'right' });
  doc.moveDown(options.gap || 0.75);
}

function streamPayrollPdf(res, payroll, settings = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Slip Gaji ${payroll.technician_name}` } });
  const filename = `slip-gaji-${payroll.technician_name || 'teknisi'}-${payroll.period_start}.pdf`
    .replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  doc.pipe(res);

  doc.fillColor('#073dcc').font('Helvetica-Bold').fontSize(20).text(String(settings.company_header || 'SICKAS'));
  doc.fillColor('#17233e').fontSize(13).text('SLIP GAJI TEKNISI', { align: 'right' });
  doc.moveTo(48, 92).lineTo(547, 92).lineWidth(2).strokeColor('#073dcc').stroke();
  doc.moveDown(2);
  drawRow(doc, 'Teknisi', payroll.technician_name, { bold: true, size: 11 });
  drawRow(doc, 'Periode', periodLabel(payroll));
  drawRow(doc, 'Status', payroll.status === 'paid' ? 'Dibayar' : payroll.status === 'finalized' ? 'Final' : 'Draft');
  if (payroll.paid_at) drawRow(doc, 'Tanggal pembayaran', String(payroll.paid_at).slice(0, 10));
  if (payroll.payment_method) drawRow(doc, 'Metode', payroll.payment_method);
  if (payroll.payment_reference) drawRow(doc, 'Referensi', payroll.payment_reference);

  doc.moveDown().font('Helvetica-Bold').fontSize(11).fillColor('#17233e').text('Rincian Penghasilan');
  doc.moveDown(0.5);
  drawRow(doc, 'Gaji pokok', money(payroll.base_salary_snapshot));
  for (const item of payroll.items || []) drawRow(doc, item.title || 'Insentif pekerjaan', money(item.approved_amount));
  for (const adjustment of payroll.adjustments || []) {
    const prefix = adjustment.adjustment_type === 'bonus' ? '+' : '-';
    drawRow(doc, `${adjustment.adjustment_type === 'bonus' ? 'Bonus' : 'Potongan'} - ${adjustment.reason}`, `${prefix}${money(adjustment.amount)}`);
  }
  doc.moveDown(0.25);
  doc.moveTo(48, doc.y).lineTo(547, doc.y).lineWidth(1).strokeColor('#ccd6eb').stroke();
  doc.moveDown(0.8);
  drawRow(doc, 'TOTAL BERSIH', money(payroll.net_total), { bold: true, size: 13, color: '#073dcc' });
  doc.moveDown(2);
  doc.font('Helvetica').fontSize(8).fillColor('#64748b')
    .text('Dokumen ini dibuat oleh sistem SICKAS. Nominal resmi berlaku setelah slip berstatus Final atau Dibayar.', { align: 'center' });
  doc.end();
}

module.exports = { streamPayrollPdf, periodLabel };
