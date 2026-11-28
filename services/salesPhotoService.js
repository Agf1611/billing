const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const db=require('../config/database');
const {persistCompressedImageUpload}=require('./imageUploadService');
const directory=path.join(path.dirname(db.name),'sales-photos');
function filename(url){const name=String(url||'').replace(/^\/sales\/media\//,'');return /^sales-\d+-[a-f0-9-]+\.webp$/.test(name)?name:null;}
function filePath(url){const name=filename(url);return name?path.join(directory,name):null;}
async function store(file,owner){return persistCompressedImageUpload(file,`sales-${owner}-${crypto.randomUUID()}`,{uploadDir:directory,publicUrlPrefix:'/sales/media'});}
function remove(url){const file=filePath(url);if(file){try{fs.unlinkSync(file);}catch(error){if(error.code!=='ENOENT')console.warn('Sales photo cleanup deferred:',error.code);}}}
function customerPhotos(prospect){const result={};for(const field of ['ktp_photo_url','house_photo_url']){const url=prospect[field]||'',source=filePath(url);result[field]=url;if(source){const dest=path.join(__dirname,'../public/uploads',filename(url));fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(source,dest);result[field]='/uploads/'+filename(url);}}return result;}
module.exports={store,remove,filePath,customerPhotos};
