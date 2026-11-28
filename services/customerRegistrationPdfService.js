'use strict';
const PDFDocument = require('pdfkit');
const terms = require('../config/customerRegistrationTerms.json');
const {institutionFromNotes} = require('./publicRegistrationValidation');

function createPdf({ customer:c, settings = {}, requestStatus = null, requestId = null, blank = false, institution = false }) {
  if (!c) throw new Error('Data pelanggan tidak tersedia.');
  const doc = new PDFDocument({ size:'A4', margin:44, bufferPages:true, info:{Title:`Formulir berlangganan ${c.customer_code || ''}`,Author:settings.company_header || 'SICKAS'} });
  const chunks = [], result = new Promise((resolve,reject) => { doc.on('data', chunk => chunks.push(chunk));doc.on('end', () => resolve(Buffer.concat(chunks)));doc.on('error',reject); });
  const width = doc.page.width - 88, bottom = doc.page.height - 70;
  const organization = institutionFromNotes(c.notes);
  institution = institution || !!organization;
  const text = value => String(value ?? '').trim().slice(0,2000) || '-';
  const money = value => 'Rp ' + Math.max(0,Number(value || 0)).toLocaleString('id-ID');
  const date = value => /^\d{4}-\d{2}-\d{2}/.test(String(value || '')) ? String(value).slice(0,10).split('-').reverse().join('/') : '-';
  function heading(title) { doc.font('Helvetica-Bold').fontSize(12).fillColor('#087f94').text(title,44,doc.y + 14,{width});doc.moveDown(.6); }
  function row(label,value) {
    const content=text(value);doc.font('Helvetica').fontSize(10);
    const height=Math.max(blank ? 30 : 24,doc.heightOfString(content,{width:width-158})+14);
    if(doc.y+height>bottom)doc.addPage();
    const y=doc.y;doc.rect(44,y,width,height).lineWidth(.5).strokeColor('#d5dfe7').stroke();
    doc.fillColor('#536376').text(label,54,y+7,{width:138});doc.fillColor('#17243d').text(content,202,y+7,{width:width-168});doc.y=y+height;
  }
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#17243d').text(text(settings.company_header || 'SICKAS'),{width});
  doc.font('Helvetica').fontSize(10).fillColor('#536376').text(text(settings.company_address),{width});
  doc.moveDown();doc.font('Helvetica-Bold').fontSize(17).fillColor('#17243d').text(institution ? 'Formulir berlangganan lembaga / usaha' : 'Formulir berlangganan perorangan');
  doc.font('Helvetica').fontSize(10).text(blank ? 'Formulir kosong | Diisi pelanggan, diverifikasi admin sebelum aktivasi.' : 'ID pelanggan: '+text(c.customer_code)+'   |   Tanggal daftar: '+date(c.created_at));
  if(requestStatus && requestStatus!=='approved') {
    doc.moveDown();doc.fillColor('#73521d').text((requestStatus==='pending'?'Menunggu persetujuan admin':'Pengajuan perlu perbaikan')+' - Pengajuan #'+requestId+'. Formulir ini belum menyatakan layanan aktif.',{width});
  }
  heading('01  Identitas pelanggan');
  for(const pair of [[institution ? 'Nama lembaga / usaha' : 'Nama lengkap',c.name],['WhatsApp'+(institution ? ' PIC' : ''),c.phone],['Alamat pemasangan',c.address],[institution ? 'NPWP (opsional)' : 'NIK',institution ? c.npwp : c.nik]])row(...pair);
  if (institution) for (const pair of [['Jenis lembaga / usaha',organization?.kind],['Nama penanggung jawab',organization?.pic_name],['Jabatan',organization?.pic_role],['NIK penanggung jawab',c.nik]]) row(...pair);
  row('Email (opsional)',c.email);
  heading('02  Paket dan pemasangan');
  const price=Number(c.package_price || 0),discount=Number(c.discount_enabled)===1?Math.min(price,Math.max(0,Number(c.discount_amount || 0))):0;
  for(const pair of [['Paket internet',c.package_name],['Biaya per bulan',blank ? '' : money(price-discount)],['Jatuh tempo',blank ? '' : c.customer_type==='survey'?'Belum berlaku (survei)':'Tanggal '+text(c.isolate_day)+' setiap bulan'],['Tanggal pemasangan',date(c.install_date)],['Petugas pemasang',c.installer_name],['Akun internet',c.pppoe_username || c.hotspot_username]])row(...pair);
  if(doc.y+120>bottom)doc.addPage();
  doc.moveDown(1.3);const y=doc.y;
  doc.font('Helvetica').fontSize(10).fillColor('#17243d').text(institution ? 'Penanggung jawab & stempel lembaga' : 'Pelanggan',44,y,{width:230,align:'center'}).text('Petugas pemasang',320,y,{width:230,align:'center'});
  doc.text(text(organization?.pic_name || c.name),44,y+60,{width:230,align:'center'}).text(text(c.installer_name),320,y+60,{width:230,align:'center'});
  doc.y=y+90;doc.fontSize(9).fillColor('#536376').text('Arsip administrasi, bukan bukti pembayaran atau bukti persetujuan digital. Ketentuan layanan tercantum pada halaman berikutnya.',44,doc.y,{width});
  doc.addPage();doc.font('Helvetica-Bold').fontSize(17).fillColor('#17243d').text('Syarat dan ketentuan berlangganan');
  doc.font('Helvetica').fontSize(9).fillColor('#536376').text('Versi '+terms.version+' | ID '+text(c.customer_code));
  terms.sections.forEach((section,index) => {
    if(doc.y+95>bottom)doc.addPage();heading((index+1)+'. '+section.title);
    for(const item of [...section.paragraphs,...section.items]) {
      const value='- '+item;doc.font('Helvetica').fontSize(10);
      const height=doc.heightOfString(value,{width});if(doc.y+height+10>bottom)doc.addPage();
      doc.fillColor('#17243d').text(value,44,doc.y,{width,lineGap:3});doc.moveDown(.45);
    }
  });
  const pages=doc.bufferedPageRange();for(let i=0;i<pages.count;i++){doc.switchToPage(i);const margin=doc.page.margins.bottom;doc.page.margins.bottom=0;doc.font('Helvetica').fontSize(8).fillColor('#536376').text('SICKAS | '+text(c.customer_code)+' | '+(i+1)+' / '+pages.count,44,doc.page.height-35,{width,align:'center',lineBreak:false});doc.page.margins.bottom=margin;}
  doc.end();return result;
}

async function sendPdf(res, data, next) {
  try {
    const buffer=await createPdf(data);
    const code=String(data.customer.customer_code || data.requestId || 'pelanggan').replace(/[^a-z0-9_-]/gi,'').slice(0,80);
    res.set({'Cache-Control':'private, no-store','Content-Type':'application/pdf','Content-Disposition':`attachment; filename="formulir-berlangganan-${code}.pdf"`});
    return res.send(buffer);
  } catch(error) { return next(error); }
}
module.exports={createPdf,sendPdf};
