export class DataLimitError extends Error {
  constructor(message){super(message);this.name='DataLimitError';this.code='size';}
}
export const MiB=1024*1024;
export const TERRAIN_TRANSFER_LIMIT=16*MiB;

// Each lane has its own cap and shares its parent's remaining allowance.
// Charging happens synchronously as the response reader accepts each chunk.
export function downloadLedger(limit, parent){
  let bytes=0;
  return {
    get bytes(){return bytes;},
    set bytes(total){
      if(parent)parent.bytes+=total-bytes;
      bytes=total;
    },
    get maxBytes(){return parent?Math.min(limit,bytes+parent.maxBytes-parent.bytes):limit;},
    lane(cap){return downloadLedger(cap,this);}
  };
}

export function checkDownloadBudget(budget){
  if(budget&&budget.bytes>=budget.maxBytes){
    const error=new DataLimitError('Map download budget reached');
    error.splitRecommended=false;
    throw error;
  }
}

// Share only concurrent identical work. A rejected request never becomes
// a cached result, and a waiter can stop without cancelling another caller.
export function shareRequest(pending,key,signal,load){
  signal?.throwIfAborted();
  let work=pending.get(key);
  if(!work){
    work=Promise.resolve().then(load).finally(()=>pending.delete(key));
    pending.set(key,work);
  }
  if(!signal)return work;
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(signal.reason);
    signal.addEventListener('abort',stop,{once:true});
    work.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
  });
}
// Bound decoded response bytes before parsing; Content-Length may be compressed.
export async function readBounded(response,{maxBytes=8*1024*1024,budget,signal,onProgress=()=>{}}={}) {
  signal?.throwIfAborted();
  const reader=response.body?.getReader();let size=0;
  // Content-Length can describe compressed wire bytes, not the decoded stream.
  const length=Number(response.headers?.get?.('Content-Length'));
  const total=response.headers?.get?.('Content-Encoding')==='identity'&&length>0?length:null;
  let reportedAt=0;
  const report=(force=false)=>{const now=Date.now();if(force||now-reportedAt>=120){reportedAt=now;onProgress({loaded:size,total:total>=size?total:null});}};
  report(true);
  const accept=bytes=>{
    size+=bytes;if(budget)budget.bytes=(budget.bytes||0)+bytes;
    if(size>maxBytes||(budget&&budget.bytes>budget.maxBytes)){
      const error=new DataLimitError('Map download exceeds the data budget. Reduce detail or choose a smaller area.');
      error.splitRecommended=!budget||budget.bytes<budget.maxBytes;
      throw error;
    }
    if(signal?.aborted)throw new DOMException('Cancelled','AbortError');
    report();
  };
  if(!reader){const data=new Uint8Array(await response.arrayBuffer());accept(data.length);report(true);return data;}
  const chunks=[];
  const abort=()=>{void reader.cancel(signal.reason).catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  try{
    for(;;){
      signal?.throwIfAborted();
      const {done,value}=await reader.read();
      signal?.throwIfAborted();
      if(done)break;
      accept(value.byteLength);chunks.push(value);
    }
  }
  catch(error){await reader.cancel().catch(()=>{});throw error;}
  finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
  report(true);
  if(chunks.length===1 && chunks[0].byteLength===chunks[0].buffer.byteLength)return chunks[0];
  const result=new Uint8Array(size);let offset=0;
  for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}return result;
}
export function downloadDetail(url,{loaded=0,total=null}={}){
  return `Downloading from ${new URL(url).hostname} · ${loaded.toLocaleString()}${total?'/'+total.toLocaleString():''} bytes loaded${total?'':' (total size unknown)'}`;
}
export function mapFailure(error){
  if(error?.name==='TimeoutError')return 'timeout';
  if(typeof error?.code==='string')return error.code;
  const text=String(error?.message||error);
  if(/429|quota|rate.?limit/i.test(text))return 'quota';
  if(/maxsize|out of memory|too large|exceeds|exceeded.*memory/i.test(text))return 'size';
  if(/timed out|timeout/i.test(text))return 'timeout';
  return 'unavailable';
}
