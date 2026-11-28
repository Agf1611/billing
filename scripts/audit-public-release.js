#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const git=spawnSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8'});
if(git.status!==0){console.error('Audit memerlukan repositori Git. Tambahkan source ke staging terlebih dahulu.');process.exit(1);}
const files=git.stdout.split('\0').filter(Boolean),errors=[];
if(!files.length){console.error('Tidak ada file Git yang diaudit.');process.exit(1);}
const privatePath=/(^|\/)(?:\.git|node_modules|\.gradle|build|database|data|logs|backups|uploads|auth_info_baileys[^/]*|workspace_archive|artifacts|tmp)(\/|$)|(^|\/)settings\.local\.json(?:\.|$)|\.(?:db|sqlite|db-shm|db-wal|apk|aab|jks|keystore|p12|pem|key|zip|tgz|tar\.gz|bak|log)$/i;
const patterns=[
 ['private key',/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
 ['token GitHub',/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})\b/],
 ['access key AWS',/\bAKIA[A-Z0-9]{16}\b/],
 ['token OpenAI',/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b/],
 ['token bot Telegram',/\b\d{8,12}:[A-Za-z0-9_-]{35}\b/],
 ['skrip kredensial lokal',new RegExp(['p'+'link\\.exe','p'+'scp\\.exe'].join('|'),'i')],
 ['URL berisi kredensial',/(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s/'"<>:]+:[^\s/'"<>@]+@/]
];
for(const file of files){
 if(privatePath.test(file)||(/(^|\/)\.env(?:\.|$)/.test(file)&&file!=='.env.example'))errors.push(file+': file runtime/privat');
 const full=path.join(root,file);if(!fs.existsSync(full))continue;
 if(fs.lstatSync(full).isSymbolicLink()){errors.push(file+': symlink ditolak');continue;}
 if(!/\.(?:js|cjs|mjs|json|ejs|html|css|svg|md|txt|sh|yml|yaml|webmanifest)$/.test(file)&&path.extname(file))continue;
 const text=fs.readFileSync(full,'utf8');
 for(const [label,regex] of patterns)if(regex.test(text))errors.push(file+': '+label);
}
try{
 const s=JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8'));
 for(const [key,value] of Object.entries(s))if(/password|secret|token|api.?key|private.?key/i.test(key)&&typeof value==='string'&&value&&!/^CHANGE_ME(?:_|$)/.test(value))errors.push('settings.json: '+key+' bukan placeholder');
}catch{errors.push('settings.json tidak valid atau tidak tersedia');}
if(errors.length){console.error('Audit publik gagal (nilai rahasia tidak ditampilkan):\n'+errors.map(x=>'- '+x).join('\n'));process.exit(1);}
console.log('PASS audit publik: '+files.length+' file Git diperiksa; tidak ditemukan pola rahasia/runtime yang diblokir.');
