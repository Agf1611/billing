'use strict';
document.querySelectorAll('[data-expected]').forEach(input => {
  input.addEventListener('input', () => {
    const text = input.closest('.dc-account').querySelector('.dc-diff');
    const valid = /^\d+$/.test(input.value) && Number.isSafeInteger(Number(input.value));
    const diff = Number(input.value) - Number(input.dataset.expected);
    text.textContent = valid ? (diff ? 'Selisih Rp ' + diff.toLocaleString('id-ID') : 'Saldo sesuai') : 'Isi rupiah bulat tanpa titik';
    text.classList.toggle('dc-warning', valid && diff !== 0);
  });
});
