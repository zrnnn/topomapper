// Mapzen Terrarium: https://github.com/tilezen/joerd/blob/master/docs/formats.md
import {decodeElevationImage} from './terrain-image.js';
import {batchProgress} from './operation-status.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {readBounded,downloadDetail,downloadLedger,checkDownloadBudget,TERRAIN_TRANSFER_LIMIT} from './data-budget.js';
import {TERRAIN_MIRRORS,tileAddress} from './map-providers.js';
import {retryAfterMs,adaptiveLimit} from './request-retry.js';
import {rankProviders} from './provider-probe.js';
export const latitudeY = lat => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2;
export const yLatitude = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
export function validateBounds({sw, ne}) {
  if(![sw?.lat, sw?.lng, ne?.lat, ne?.lng].every(Number.isFinite) ||
    sw.lat >= ne.lat || sw.lng >= ne.lng || ne.lng - sw.lng > 180 ||
    sw.lng < -180 || ne.lng > 180 || sw.lat < -85 || ne.lat > 85) {
    throw new Error('Choose a smaller area between 85°S and 85°N, without crossing the date line.');
  }
}
export const decodeTerrarium = (r,g,b) => r * 256 + g + b / 256 - 32768;
export function normalizeTerrain(heights, rows, cols, source) {
  if(heights.length !== rows * cols) {
    throw new Error('The elevation service returned incomplete or invalid terrain.');
  }
  let min=Infinity, max=-Infinity;
  for(const v of heights) {
    if(!Number.isFinite(v)||v<=-12000||v>=10000)throw new Error('The elevation service returned incomplete or invalid terrain.');
    min=Math.min(min,v); max=Math.max(max,v);
  }
  return { rows, cols, min, max, delta:max-min, h:Float32Array.from(heights,v=>v-min), source };
}
async function request(url, options={}, fetchImpl=fetch) {
  const timeout=AbortSignal.timeout(25000);
  const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  const response=await fetchImpl(url,{...options,signal});
  if(!response.ok){
    void response.body?.cancel?.().catch(()=>{});
    throw Object.assign(new Error(`${new URL(url).hostname}: elevation service returned HTTP ${response.status}${[429,406].includes(response.status)?' · API rate limit exceeded':''}.`),
      {status:response.status,retryMs:retryAfterMs(response)});
  }
  return response;
}
// Per-host state survives between frames in the same worker: a mirror that
// throttled or failed is avoided during its cooldown, and timings steer new
// tiles to whichever equivalent host currently answers faster. Each host has
// its own lane cap, so failover never piles every lane onto one mirror.
const tileHosts=new Map();
export const TERRAIN_HOST_LANES=4;
const rateLimited=status=>status===429||status===406;
const hostState=host=>{
  if(!tileHosts.has(host))tileHosts.set(host,{latency:null,until:0,limitedUntil:0,
    lanes:adaptiveLimit({min:1,max:TERRAIN_HOST_LANES,initial:TERRAIN_HOST_LANES,throttled:error=>rateLimited(error.status)||error.status>=500||
      (!error.status&&!['AbortError','DataLimitError'].includes(error.name))})});
  return tileHosts.get(host);
};
function chooseMirror(mirrors,tried){
  const now=Date.now();
  const options=mirrors.map((template,index)=>({template,index,host:new URL(tileAddress(template,0,0,0)).hostname}))
    .filter(option=>!tried.has(option.template));
  const expected=({index,host})=>hostState(host).latency??(index?Infinity:0);
  const full=host=>hostState(host).lanes.active>=hostState(host).lanes.limit;
  const paused=host=>Math.max(hostState(host).until,hostState(host).limitedUntil)>now;
  options.sort((a,b)=>Number(paused(a.host))-Number(paused(b.host))||
    Number(full(a.host))-Number(full(b.host))||expected(a)-expected(b)||a.index-b.index);
  return options[0];
}
// Track only the source pixels contributing to the bilinear interpolation.
// Transparent margins outside the selected area are harmless.
function sampleAxis(start,end,count,tileSize){
  const offsets=new Map();
  const coords=Float64Array.from({length:count},(_,i)=>i===count-1?end:start+(end-start)*i/(count-1));
  for(const coord of coords){
    for(let p=Math.floor(coord);p<=Math.ceil(coord);p++){
      const tile=Math.floor(p/tileSize);
      if(!offsets.has(tile))offsets.set(tile,new Set());
      offsets.get(tile).add(p%tileSize);
    }
  }
  return {coords,offsets};
}
export async function loadTiles(bounds, {rows=160, cols=160, fetchTile, progress=()=>{},budget,tileSize=256,maxZoom=15,source='Mapzen terrain',
  mirrors=TERRAIN_MIRRORS.terrarium,canonical=mirrors[0],rank=null,fetchImpl=fetch,decode=decodeElevationImage}={}) {
  validateBounds(bounds);
  const {sw,ne}=bounds, north=latitudeY(ne.lat), south=latitudeY(sw.lat);
  const west=(sw.lng+180)/360, east=(ne.lng+180)/360;
  let zoom=Math.max(0,Math.min(maxZoom,Math.ceil(Math.log2(Math.max(cols/(east-west),rows/(south-north))/tileSize))));
  const extent=z=>{
    const n=2**z,size=n*tileSize;
    const x0=Math.min(size-1,west*size),x1=Math.min(size-1,east*size);
    const y0=north*size,y1=Math.min(size-1,south*size);
    return {x0,x1,y0,y1,left:Math.floor(x0/tileSize),right:Math.floor(Math.ceil(x1)/tileSize),
      top:Math.floor(y0/tileSize),bottom:Math.floor(Math.ceil(y1)/tileSize)};
  };
  const targetZoom=zoom;
  let frame=extent(zoom);
  // Both image sizes share the same decoded memory allowance. A 512px tile
  // uses four times as much memory as a 256px tile.
  const maxTiles=Math.min(64,Math.floor(16*1024*1024/(tileSize*tileSize*4)));
  while(zoom>0&&(frame.right-frame.left+1)*(frame.bottom-frame.top+1)>maxTiles)frame=extent(--zoom);
  if(zoom<targetZoom)progress('Using lower-resolution elevation tiles to fit this frame within the terrain memory budget');
  const {x0,x1,y0,y1,left,right,top,bottom}=frame;
  cols=Math.min(cols,Math.max(2,Math.ceil(x1-x0)+1));
  rows=Math.min(rows,Math.max(2,Math.ceil(y1-y0)+1));
  const xs=sampleAxis(x0,x1,cols,tileSize),ys=sampleAxis(y0,y1,rows,tileSize);
  const tilesAcross=right-left+1;
  const tiles=new Array(tilesAcross*(bottom-top+1)),jobs=[],cacheCandidates=[];
  const tileIndex=(x,y)=>(y-top)*tilesAcross+x-left;
  let candidateBytes=0;
  for(let y=frame.top;y<=frame.bottom;y++)for(let x=frame.left;x<=frame.right;x++)jobs.push({x,y});
  const batch=new AbortController(),signal=batch.signal;
  const started=performance.now();
  let done=0,cursor=0;
  const report=detail=>progress({phase:'terrain',title:'Elevation tiles',detail,
    ...batchProgress(done,jobs.length,performance.now()-started)});
  report(`Requesting ${jobs.length} elevation ${jobs.length===1?'tile':'tiles'}…`);
  let ranked=null;
  async function decodeTile(bytes,detail,x,y){
    detail(`Decoding terrain tile · ${done}/${jobs.length} tiles ready`);
    const pixels=await decode(new Blob([bytes],{type:tileSize===512?'image/webp':'image/png'}),tileSize);
    if(pixels?.length!==tileSize*tileSize*4)throw new Error('Invalid terrain tile.');
    for(const v of ys.offsets.get(y)??[])for(const u of xs.offsets.get(x)??[]){
      if(pixels[(v*tileSize+u)*4+3]!==255){
        throw Object.assign(new Error('Terrain coverage is incomplete in this area.'),{invalidTile:true});
      }
    }
    return pixels;
  }
  async function download(z,x,y,detail){
    // Ranking costs a request, so it waits until a tile is not in the cache.
    const order=rank?await (ranked??=rank(signal).catch(()=>mirrors)):mirrors;
    signal.throwIfAborted();
    const tried=new Set(),errors=[];
    for(;;){
      const mirror=chooseMirror(order,tried);
      // A real HTTP status explains the failure better than a later pause note.
      if(!mirror)throw errors.find(error=>error.status)??errors.at(-1);
      tried.add(mirror.template);
      const url=tileAddress(mirror.template,z,x,y),state=hostState(mirror.host);
      // Paused hosts sort last, so reaching one means every alternative was
      // tried or paused too. Only a rate limit forbids asking it anyway; an
      // outage pause must not turn a recovered network into a fallback grid.
      const pausedError=()=>new Error(`${mirror.host}: elevation service paused by rate limit · retry in ${Math.ceil((state.limitedUntil-Date.now())/1000)} s`);
      if(state.limitedUntil>Date.now()){
        errors.push(pausedError());
        continue;
      }
      try{
        const bytes=await state.lanes.run(async()=>{
          // A different lane may have received Retry-After while we waited.
          signal.throwIfAborted();
          if(state.limitedUntil>Date.now())return null;
          checkDownloadBudget(budget);
          const started=performance.now();
          detail(`Connecting to ${mirror.host} · terrain tiles`);
          const response=await request(url,{signal,credentials:'omit'},fetchImpl).catch(error=>{
            // Record the pause before releasing this lane. In-flight successes
            // may clear an outage, but never a provider's rate limit.
            if(rateLimited(error.status))state.limitedUntil=Math.max(state.limitedUntil,Date.now()+Math.max(30000,error.retryMs??0));
            throw error;
          });
          const bytes=await readBounded(response,{signal,budget,maxBytes:2*1024*1024,
            onProgress:p=>detail(downloadDetail(url,p)+` · ${done}/${jobs.length} terrain tiles ready`)});
          const elapsed=performance.now()-started;
          state.latency=state.latency==null?elapsed:state.latency*.7+elapsed*.3;
          return bytes;
        },signal);
        if(!bytes){errors.push(pausedError());continue;}
        let pixels;
        try{pixels=await decodeTile(bytes,detail,x,y);}
        catch(error){
          if(error.invalidTile)throw error;
          throw Object.assign(new Error(`${mirror.host}: Image decoding failed for elevation tile.`),{invalidTile:true});
        }
        state.until=0;
        return {bytes,pixels};
      }catch(error){
        signal.throwIfAborted();
        // A size limit applies to every mirror of the same tile.
        if(error.name==='DataLimitError')throw error;
        if(error.status>=500||!error.status)state.until=Math.max(state.until,Date.now()+Math.max(10000,error.retryMs??0));
        errors.push(error.status||error.invalidTile?error:new Error(`${mirror.host}: elevation service unreachable`));
        if(mirrors.length>1)detail(`${errors.at(-1).message} · trying an equivalent terrain mirror`);
      }
    }
  }
  const getTile=fetchTile || (async (z,x,y)=>{
    // Mirrors serve identical bytes, so the canonical address is the cache identity.
    // The previous cache could include images with unusable elevation samples.
    const key='terrain-image-v3:'+tileAddress(canonical,z,x,y);
    const cached=await cachedBytes(key,2*1024*1024);
    signal.throwIfAborted();
    const detail=text=>{if(!signal.aborted)report(text);};
    if(cached){
      detail(`Using cached terrain · ${done}/${jobs.length} tiles ready`);
      try{return await decodeTile(cached,detail,x,y);}
      catch{signal.throwIfAborted();detail('Cached elevation tile is damaged · requesting a fresh copy');}
    }
    const {bytes,pixels}=await download(z,x,y,detail);
    if(candidateBytes+bytes.byteLength<=16*1024*1024){
      cacheCandidates.push({key,bytes});
      candidateBytes+=bytes.byteLength;
    }
    return pixels;
  });
  // Each extra mirror adds two lanes, so the primary keeps most of the work
  // until it is busy or slower than its mirror. Per-host caps still apply.
  const lanes=fetchTile?4:Math.min(TERRAIN_HOST_LANES+2*(mirrors.length-1),8);
  try{
    await Promise.all(Array.from({length:Math.min(lanes,jobs.length)},async()=>{
      while(cursor<jobs.length) {
        const {x,y}=jobs[cursor++];
        const pixels=await getTile(zoom,x,y);
        signal.throwIfAborted();
        if(pixels.length!==tileSize*tileSize*4)throw new Error('Invalid terrain tile.');
        tiles[tileIndex(x,y)]=pixels;done++;report(`${done}/${jobs.length} terrain tiles ready`);
      }
    }));
  }catch(error){
    batch.abort();
    throw error;
  }
  const sample=(x,y)=>{
    const pixels=tiles[tileIndex(Math.floor(x/tileSize),Math.floor(y/tileSize))];
    const i=((y%tileSize)*tileSize+x%tileSize)*4;
    if(!pixels || pixels[i+3]!==255) throw new Error('Terrain coverage is incomplete in this area.');
    return decodeTerrarium(pixels[i],pixels[i+1],pixels[i+2]);
  };
  const heights=new Float32Array(rows*cols);
  report(`Sampling elevation on a ${cols} × ${rows} grid…`);
  for(let r=0;r<rows;r++) for(let c=0;c<cols;c++) {
    const x=xs.coords[c], y=ys.coords[r];
    const ix=Math.floor(x),iy=Math.floor(y),tx=x-ix,ty=y-iy;
    const nx=Math.ceil(x),ny=Math.ceil(y);
    heights[r*cols+c]=(sample(ix,iy)*(1-tx)+sample(nx,iy)*tx)*(1-ty)+(sample(ix,ny)*(1-tx)+sample(nx,ny)*tx)*ty;
  }
  const terrain=normalizeTerrain(heights,rows,cols,`${source} · ${cols} × ${rows} samples`);
  checkTerrainJumps(terrain,bounds);
  for(const {key,bytes} of cacheCandidates)void cacheBytes(key,bytes);
  return terrain;
}
export function loadMapterhorn(bounds,options={}){
  // Only reached after the primary source failed; one small metadata check per
  // ten minutes picks the faster of two identical hosts. The first answer is
  // enough, and a frame served from the cache sends no check at all.
  const rank=signal=>rankProviders('mapterhorn',{fetchImpl:options.fetchImpl,signal,enough:1});
  return loadTiles(bounds,{mirrors:TERRAIN_MIRRORS.mapterhorn,rank,...options,canonical:TERRAIN_MIRRORS.mapterhorn[0],tileSize:512,maxZoom:12,source:'Mapterhorn terrain'});
}
export async function loadLookup(bounds, {progress=()=>{}, fetchBatch,budget}={}) {
  validateBounds(bounds);
  const rows=64,cols=64,locations=[],heights=[];
  const north=latitudeY(bounds.ne.lat),south=latitudeY(bounds.sw.lat);
  for(let r=0;r<rows;r++) for(let c=0;c<cols;c++) locations.push({latitude:yLatitude(north+(south-north)*r/(rows-1)),longitude:bounds.sw.lng+(bounds.ne.lng-bounds.sw.lng)*c/(cols-1)});
  const lookup=fetchBatch || (async locations=>{
    const url='https://api.open-elevation.com/api/v1/lookup';
    progress('Connecting to api.open-elevation.com · fallback elevation provider');
    const response=await request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({locations})});
    const bytes=await readBounded(response,{budget,maxBytes:1024*1024,onProgress:p=>progress({phase:'terrain',detail:downloadDetail(url,p)})});
    return JSON.parse(new TextDecoder().decode(bytes));
  });
  const started=performance.now();
  for(let i=0;i<locations.length;i+=512) {
    const batch=locations.slice(i,i+512), data=await lookup(batch);
    if(!Array.isArray(data.results) || data.results.length!==batch.length) throw new Error('Incomplete elevation response.');
    data.results.forEach((point,j)=>{
      if(Math.abs(point.latitude-batch[j].latitude)>1e-4 || Math.abs(point.longitude-batch[j].longitude)>1e-4 || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) throw new Error('Elevation coordinates do not match the requested area.');
      heights.push(point.elevation);
    });
    progress({phase:'terrain',title:'Elevation lookup batches',detail:`${heights.length}/${locations.length} samples ready`,
      ...batchProgress(heights.length/512,locations.length/512,performance.now()-started)});
  }
  return normalizeTerrain(heights,rows,cols,'Open-Elevation fallback · 64 × 64 samples');
}
function checkTerrainJumps(terrain,{sw,ne}){
  const {h,rows,cols}=terrain;
  if(terrain.delta<=1500)return;
  const metresPerWorld=40075017*Math.cos((sw.lat+ne.lat)*Math.PI/360);
  const sampleWidth=(ne.lng-sw.lng)/360*metresPerWorld/(cols-1);
  const sampleHeight=(latitudeY(sw.lat)-latitudeY(ne.lat))*metresPerWorld/(rows-1);
  // Wide and coarse frames can legitimately span major cliffs or trenches.
  // Close samples with kilometre-scale jumps indicate a damaged source tile.
  const limitX=Math.max(1500,3*sampleWidth),limitY=Math.max(1500,3*sampleHeight);
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){
    const i=r*cols+c;
    if((c>0&&Math.abs(h[i]-h[i-1])>limitX)||(r>0&&Math.abs(h[i]-h[i-cols])>limitY)){
      throw new Error(`Abrupt elevation jumps in ${terrain.source}`);
    }
  }
}
export async function loadTerrain(bounds, {primary=loadTiles,secondary=primary===loadTiles?loadMapterhorn:null,fallback=loadLookup,progress=()=>{},rows=160,cols=160}={}) {
  validateBounds(bounds);
  const errors=[];
  const transfer=downloadLedger(TERRAIN_TRANSFER_LIMIT);
  const tiles=transfer.lane(12*1024*1024);
  const sources=[[primary,'Mapzen terrain'],[secondary,'Mapterhorn terrain'],[fallback,'Open-Elevation']];
  for(const [provider,name] of sources.filter(([provider])=>provider)){
    const report=value=>progress({phase:'terrain',title:name,
      ...(typeof value==='string'?{detail:value}:value),downloadedBytes:transfer.bytes});
    try{
      const budget=provider===fallback?transfer.lane(4*1024*1024):tiles.lane(8*1024*1024);
      const terrain=await provider(bounds,{progress:report,rows,cols,budget});
      if(provider!==loadTiles&&provider!==loadMapterhorn)checkTerrainJumps(terrain,bounds);
      report('Elevation grid ready');
      return terrain;
    }
    catch(error){errors.push(`${name}: ${error.message||error.name||'Unknown error'}`);report(`${errors.at(-1)} · Looking for another elevation provider…`);}
  }
  throw new Error('No elevation source returned usable terrain. '+errors.join(' · '));
}
