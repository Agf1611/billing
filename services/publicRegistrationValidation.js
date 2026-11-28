const registrationTerms = require('../config/customerRegistrationTerms.json');
function validateContact(body = {}) {
  for (const field of ['name','phone','address','email']) if (body[field] != null && typeof body[field] !== 'string') throw new Error('Format data '+field+' tidak valid.');
  const name = String(body.name || '').trim();
  const phone = String(body.phone || '').replace(/[\s()+.-]/g, '');
  const address = String(body.address || '').trim();
  const email = String(body.email || '').trim();
  if (name.length < 2 || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Isi nama pelanggan/lembaga antara 2–120 karakter.');
  if (!/^(?:08\d{8,11}|628\d{8,11})$/.test(phone)) throw new Error('Isi nomor WhatsApp Indonesia yang aktif, diawali 08 atau 628.');
  if (address.length < 10 || address.length > 1000) throw new Error('Isi alamat pemasangan lengkap beserta RT/RW, desa, dan patokan.');
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new Error('Format email belum benar. Email boleh dikosongkan.');
  return {name,phone,address,email};
}
function validateInstitution(body = {}) {
  for (const field of ['registration_type','kind','pic_name','pic_role','npwp']) if (body[field] != null && typeof body[field] !== 'string') throw new Error('Format data lembaga tidak valid.');
  const registration_type = String(body.registration_type || 'individual');
  if (!['individual', 'institution'].includes(registration_type)) throw new Error('Jenis pendaftaran tidak valid.');
  let institution = null;
  if (registration_type === 'institution') {
    institution = {};
    for (const [key, label] of [['kind','Jenis lembaga/usaha'],['pic_name','Nama penanggung jawab'],['pic_role','Jabatan penanggung jawab']]) {
      const value = String(body[key] || '').trim();
      if (value.length < 2 || value.length > 120 || /[\r\n\x00-\x1f]/.test(value)) throw new Error(label + ' wajib diisi (2–120 karakter).');
      institution[key] = value;
    }
  }
  const npwp = institution ? String(body.npwp || '').trim() : '';
  if (npwp && !/^(?:\d{15,16}|\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3})$/.test(npwp)) throw new Error('NPWP harus 15 atau 16 digit. Boleh dikosongkan.');
  return {institution,npwp,registration_type};
}
function validatePublicRegistration(body = {}, packages = []) {
  if (body.terms_accepted !== '1' || body.terms_version !== registrationTerms.version) throw new Error('Silakan baca dan setujui ketentuan berlangganan yang berlaku sebelum mengirim pendaftaran.');
  const contact = validateContact(body);
  const {institution,npwp} = validateInstitution(body);
  const package_id = String(body.package_id || '').trim();
  const lat = String(body.lat || '').trim(), lng = String(body.lng || '').trim();
  if (!packages.some(pkg => String(pkg.id) === package_id)) throw new Error('Pilih paket internet yang tersedia.');
  if (!lat || !lng || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng)) || Math.abs(Number(lat)) > 90 || Math.abs(Number(lng)) > 180) throw new Error('Tandai titik rumah di peta atau gunakan lokasi GPS terlebih dahulu.');
  return {...contact,package_id,npwp,institution,lat:Number(lat).toFixed(7),lng:Number(lng).toFixed(7)};
}
function withInstitutionNotes(notes, institution) {
  const plain = String(notes || '').replace(/^\[Lembaga\] [^\n]*(?:\n|$)/, '');
  return (institution ? '[Lembaga] ' + JSON.stringify(institution) + '\n' : '') + plain;
}
// ponytail: reuse editable administration notes; use dedicated columns if institution reporting is needed.
function institutionFromNotes(notes) {
  try {
    const line = String(notes || '').split('\n')[0];
    if (!line.startsWith('[Lembaga] ')) return null;
    const value = JSON.parse(line.slice(10));
    return value && ['kind','pic_name','pic_role'].every(k => typeof value[k] === 'string' && value[k].length <= 120) ? value : null;
  } catch (_) { return null; }
}
module.exports = {validatePublicRegistration, institutionFromNotes, validateContact, validateInstitution, withInstitutionNotes};
