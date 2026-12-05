// Geography caches are independent of output dimensions and colors. Storage
// denial/private mode is harmless: the bounded memory cache remains available.
import {readBounded} from './data-budget.js';
const memory=new Map();
const ENTRY_LIMIT=8*1024*1024,LIMIT=32*1024*1024,TTL=24*60*60*1000;
const fresh=time=>Number.isFinite(time)&&time>0&&time<=Date.now()&&Date.now()-time<TTL;
let bytes=0;
const remember=(key,data,time=Date.now())=>{
  if(data.byteLength>ENTRY_LIMIT)return;
  if(memory.has(key))bytes-=memory.get(key).data.byteLength;
  memory.delete(key);memory.set(key,{data,time});bytes+=data.byteLength;
  while(bytes>LIMIT||memory.size>384){const [old,item]=memory.entries().next().value;memory.delete(old);bytes-=item.data.byteLength;}
};
export async function cacheFingerprint(key){
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
}
async function storageKey(key){
  return new URL('/__topomapper_cache__/'+await cacheFingerprint(key),location.origin).href;
}
export async function cachedBytes(key,maxBytes=ENTRY_LIMIT){
  const item=memory.get(key);
  if(item&&fresh(item.time)){
    if(item.data.byteLength>maxBytes)return null;
    memory.delete(key);memory.set(key,item);return item.data;
  }
  if(item){memory.delete(key);bytes-=item.data.byteLength;}
  try{
    if(typeof caches==='undefined')return null;
    const cache=await caches.open('topomapper-geography-v1'),response=await cache.match(await storageKey(key));
    if(!response)return null;
    const savedAt=Number(response.headers.get('x-saved-at'));
    const header=response.headers.get('x-bytes'),expected=Number(header),limit=Math.min(ENTRY_LIMIT,maxBytes);
    if(!fresh(savedAt) || (header!==null && (!Number.isSafeInteger(expected)||expected<0||expected>limit))){
      void response.body?.cancel().catch(()=>{});
      return null;
    }
    const data=await readBounded(response,{maxBytes:header===null?limit:expected});
    if(header!==null && data.byteLength!==expected)return null;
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
    if(!fresh(meta.savedAt)||!Number.isSafeInteger(meta.bytes)||meta.bytes<0||meta.bytes>ENTRY_LIMIT||count>=384||retained+meta.bytes>64*1024*1024){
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
  if(data.byteLength>ENTRY_LIMIT||typeof caches==='undefined'||pendingBytes+data.byteLength>LIMIT)return;
  pendingBytes+=data.byteLength;
  writes=writes.catch(()=>{}).then(async()=>{
    const cache=await caches.open('topomapper-geography-v1'),url=await storageKey(key);
    await cache.put(url,new Response(data,{headers:{'x-saved-at':String(savedAt),'x-bytes':String(data.byteLength)}}));
    headers.set(url,{savedAt,bytes:data.byteLength});
    if(++written%24===1)await prune(cache);
  });
  try { await writes.catch(()=>{}); } finally { pendingBytes-=data.byteLength; }
}
