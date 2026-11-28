const axios=require('axios');
function createModelCatalog({config,request=axios.get}={}){
  let cache=null,pending=null;
  async function list(){
    const current=config.read();
    if(!current.apiKey)throw Object.assign(new Error('Simpan API key sebelum memuat model.'),{status:400});
    const fingerprint=require('crypto').createHash('sha256').update(current.apiKey).digest('hex');
    if(cache?.fingerprint===fingerprint&&cache.until>Date.now())return cache.result;
    if(pending)throw Object.assign(new Error('Daftar model sedang dimuat. Coba sebentar lagi.'),{status:409});
    pending=(async()=>{
      try{
        const models=new Map();let token;
        for(let page=0;page<5;page++){
          const response=await request('https://generativelanguage.googleapis.com/v1beta/models',{headers:{'x-goog-api-key':current.apiKey},params:{pageSize:100,...(token?{pageToken:token}:{})},timeout:12000,maxRedirects:0,maxContentLength:512*1024});
          for(const m of response.data?.models||[]){const id=String(m.name||'').replace(/^models\//,'');if(/^gemini-[a-z0-9][a-z0-9.-]{1,79}$/.test(id)&&m.supportedGenerationMethods?.includes('generateContent')&&!/image|tts|robotics|embedding|computer-use|live|audio|video/i.test(id))models.set(id,{id,label:String(m.displayName||id).slice(0,120)});}
          token=response.data?.nextPageToken;if(!token)break;
        }
        if(config.read().apiKey!==current.apiKey)throw Error('changed');
        const result={models:[...models.values()].sort((a,b)=>a.id.localeCompare(b.id)),source:'Google Gemini Models API',note:'Daftar model teks dari Google; uji koneksi sebelum aktivasi. Dukungan alat dan kuota mengikuti model/proyek.'};
        cache={fingerprint,until:Date.now()+300000,result};return result;
      }catch(e){throw Object.assign(new Error([401,403].includes(e.response?.status)?'API key ditolak saat membaca daftar model.':'Daftar model belum dapat dimuat. Model tersimpan tetap dipertahankan.'),{status:502});}
    })();
    try{return await pending;}finally{pending=null;}
  }
  return {list};
}
module.exports={createModelCatalog};
