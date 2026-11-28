// Geography caches are independent of output dimensions and colors. Storage
// denial/private mode is harmless: the bounded memory cache remains available.
const memory=new Map();
const LIMIT=32*1024*1024,TTL=24*60*60*1000;
let bytes=0;
const remember=(key,data,time=Date.now())=>{
  if(data.byteLength>8*1024*1024)return;
  if(memory.has(key))bytes-=memory.get(key).data.byteLength;
  memory.delete(key);memory.set(key,{data,time});bytes+=data.byteLength;
  while(bytes>LIMIT||memory.size>384){const [old,item]=memory.entries().next().value;memory.delete(old);bytes-=item.data.byteLength;}
};
async function storageKey(key){
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  return new URL('/__topomapper_cache__/'+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join(''),location.origin).href;
}
export async function cachedBytes(key){
  const item=memory.get(key);
  if(item&&Date.now()-item.time<TTL){memory.delete(key);memory.set(key,item);return item.data;}
  if(item){memory.delete(key);bytes-=item.data.byteLength;}
  try{
    if(typeof caches==='undefined')return null;
    const cache=await caches.open('topomapper-geography-v1'),response=await cache.match(await storageKey(key));
    if(!response)return null;
    const savedAt=Number(response.headers.get('x-saved-at'));
    if(!(savedAt>0)||Date.now()-savedAt>=TTL)return null;
    const data=new Uint8Array(await response.arrayBuffer());
    remember(key,data,savedAt);
    return data;
  }catch{return null;}
}
// Cache.keys is enough to find entries added or removed by other workers.
// Remember header metadata so a sweep need not open every tile body again.
const headers=new Map();
let writes=Promise.resolve();
let pendingBytes=0,written=0;
async function prune(cache){
  const keys=await cache.keys();
  const present=new Set(keys.map(request=>request.url));
  for(const url of headers.keys())if(!present.has(url))headers.delete(url);
  let retained=0,count=0;
  for(const request of keys.reverse()){
    let meta=headers.get(request.url);
    if(!meta || Date.now()-meta.savedAt>=TTL){
      const entry=await cache.match(request);
      if(!entry)continue;
      meta={bytes:Number(entry.headers.get('x-bytes')),savedAt:Number(entry.headers.get('x-saved-at'))};
      headers.set(request.url,meta);
    }
    if(!(meta.savedAt>0)||Date.now()-meta.savedAt>=TTL||count>=384||retained+meta.bytes>64*1024*1024){
      await cache.delete(request);
      headers.delete(request.url);
    }else{
      count++;
      retained+=meta.bytes;
    }
  }
}

export async function cacheBytes(key,data){
  const savedAt=Date.now();
  remember(key,data,savedAt);
  if(data.byteLength>8*1024*1024||typeof caches==='undefined'||pendingBytes+data.byteLength>LIMIT)return;
  pendingBytes+=data.byteLength;
  writes=writes.catch(()=>{}).then(async()=>{
    const cache=await caches.open('topomapper-geography-v1'),url=await storageKey(key);
    await cache.put(url,new Response(data,{headers:{'x-saved-at':String(savedAt),'x-bytes':String(data.byteLength)}}));
    headers.set(url,{savedAt,bytes:data.byteLength});
    if(++written%24===1)await prune(cache);
  });
  try { await writes.catch(()=>{}); } finally { pendingBytes-=data.byteLength; }
}
