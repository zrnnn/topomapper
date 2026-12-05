import {readBounded,downloadDetail,mapFailure} from './data-budget.js';
import {retryAfterMs,waitForRetry} from './request-retry.js';
import {areaPlan,splitArea} from './area-plan.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {mapProjection} from './map-parser.js';
import {buildingHeight,parseBuildings} from './buildings.js';
import {footprintBounds,sameLandmarkSite} from './footprint-index.js';
import {createGeometry,ringBounds} from './geometry.js';
import {metresPerPrintMm,MIN_PRINT_WIDTH_MM} from './print-detail.js';
import {nearbyLandmarks,landmarkAsset} from './landmark-catalog.js';
import {manifoldMesh} from './mesh.js';
import {printableLandmark} from './landmark-solid.js';

const MAX_ASSETS=8;
const MAX_CANDIDATES=32;
const MAX_TOTAL_TRIANGLES=64000;
const MAX_SECTION_REQUESTS=21;
const MAX_SECTION_DEPTH=3;
const MAX_TRIANGLES=16000;
const MAX_SOURCE_TRIANGLES=100000;
const MAX_ASSET_BYTES=12*1024*1024;
const JSON_CHUNK=0x4e4f534a, BIN_CHUNK=0x004e4942;

export function landmarkQuery(bounds){
  const {sw,ne}=bounds;
  const bbox=[sw.lat,sw.lng,ne.lat,ne.lng].join(',');
  // In a dense city, a bbox-first scan can exhaust Overpass memory even for
  // an empty result. Filter its rare tag index before applying the large bbox.
  const selector=areaPlan(bounds).km2>4?'nwr["3dmr"]->.linked;nwr.linked':'nwr["3dmr"]';
  return `[out:json][maxsize:33554432][timeout:18];${selector}(${bbox});out geom;`;
}

// Parse only the geometry in a self-contained GLB. Texture data can dominate
// download size and has no role in a single-filament landmark.
function geometryGlb(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(bytes.byteLength<28||view.getUint32(0,true)!==0x46546c67||view.getUint32(4,true)!==2||view.getUint32(8,true)!==bytes.byteLength)throw new Error('Model is not a GLB 2 file');
  const jsonLength=view.getUint32(12,true),binOffset=20+jsonLength;
  if(jsonLength>1024*1024||binOffset+8>bytes.byteLength||view.getUint32(16,true)!==JSON_CHUNK||view.getUint32(binOffset+4,true)!==BIN_CHUNK||
     view.getUint32(binOffset,true)+binOffset+8!==bytes.byteLength)throw new Error('Unsupported GLB chunks');
  const gltf=JSON.parse(new TextDecoder().decode(bytes.subarray(20,binOffset)));
  const meshopt='EXT_meshopt_compression';
  if(!gltf.buffers?.length||gltf.buffers.length>2||gltf.buffers.some((b,i)=>b.uri!=null||(i>0&&!b.extensions?.[meshopt]?.fallback))||
     gltf.nodes?.length>1200||gltf.skins?.length||gltf.extensionsRequired?.some(e=>!['KHR_mesh_quantization',meshopt].includes(e)))throw new Error('Model needs unsupported geometry or external resources');
  let expanded=0;
  for(const view of gltf.bufferViews??[]){
    const compressed=view.extensions?.[meshopt];
    if(!compressed)continue;
    const size=compressed.count*compressed.byteStride;
    if(!Number.isSafeInteger(size)||size<=0||size!==view.byteLength||compressed.buffer!==0||
      (expanded+=size)>32*1024*1024)throw new Error('Compressed landmark exceeds the decoding budget');
  }
  let triangles=0,vertices=0;
  for(const node of gltf.nodes||[]){
    for(const primitive of gltf.meshes?.[node.mesh]?.primitives||[]){
      const positions=gltf.accessors?.[primitive.attributes?.POSITION];
      const indices=primitive.indices==null?positions:gltf.accessors?.[primitive.indices];
      if((primitive.mode??4)!==4||!Number.isInteger(positions?.count)||positions.count<3||
         !Number.isInteger(indices?.count)||indices.count<3||indices.count%3||primitive.targets?.length)throw new Error('Unsupported landmark geometry');
      triangles+=indices.count/3;
      vertices+=positions.count;
      if(triangles>MAX_SOURCE_TRIANGLES||vertices>MAX_SOURCE_TRIANGLES*3)throw new Error('Landmark model exceeds the triangle budget');
      delete primitive.material;
      primitive.attributes={POSITION:primitive.attributes.POSITION};
    }
  }
  if(!triangles)throw new Error('No landmark triangles found');
  for(const key of ['images','materials','textures','samplers','animations','extensions'])delete gltf[key];
  gltf.extensionsUsed=gltf.extensionsRequired||[];
  const json=new TextEncoder().encode(JSON.stringify(gltf));
  const padded=Math.ceil(json.length/4)*4;
  const output=new Uint8Array(20+padded+bytes.byteLength-binOffset),header=new DataView(output.buffer);
  output.set(bytes.subarray(0,20));
  header.setUint32(8,output.byteLength,true);
  header.setUint32(12,padded,true);
  output.fill(32,20,20+padded);
  output.set(json,20);
  output.set(bytes.subarray(binOffset),20+padded);
  return output.buffer;
}

export async function decodeLandmarkMesh(bytes,getEngine){
  const glb=geometryGlb(bytes);
  const [{GLTFLoader},{Vector3}]=await Promise.all([import('three/addons/loaders/GLTFLoader.js'),import('three')]);
  const loader=new GLTFLoader();
  const {MeshoptDecoder}=await import('three/addons/libs/meshopt_decoder.module.js');
  loader.setMeshoptDecoder(MeshoptDecoder);
  const {scene}=await loader.parseAsync(glb,'');
  scene.updateMatrixWorld(true);
  const positions=[],faces=[],point=new Vector3(),welded=new Map();
  scene.traverse(object=>{
    if(!object.isMesh)return;
    const {geometry,matrixWorld}=object,attribute=geometry.getAttribute('position');
    const indices=geometry.getIndex(),remap=[];
    if(object.isSkinnedMesh||object.isInstancedMesh||!attribute)throw new Error('Unsupported landmark mesh');
    for(let i=0;i<attribute.count;i++){
      point.fromBufferAttribute(attribute,i).applyMatrix4(matrixWorld);
      // GLB uses Y up and 3DMR places geographic south along Z.
      const coords=[point.x,point.z,point.y].map(n=>Math.round(n*1e5)/1e5);
      if(coords.some(n=>!Number.isFinite(n)||Math.abs(n)>3000))throw new Error('Landmark dimensions are outside supported bounds');
      const key=coords.join(',');
      if(!welded.has(key)){welded.set(key,positions.length);positions.push(coords);}
      remap.push(welded.get(key));
    }
    const reverse=matrixWorld.determinant()>0;
    for(let i=0;i<(indices?.count??attribute.count);i+=3){
      const [a,b,c]=[0,1,2].map(j=>remap[indices?indices.getX(i+j):i+j]);
      if([a,b,c].includes(undefined))throw new Error('Invalid landmark index');
      if(a!==b && a!==c && b!==c)faces.push(reverse?[a,c,b]:[a,b,c]);
      if(faces.length>MAX_SOURCE_TRIANGLES)throw new Error('Landmark model exceeds the triangle budget');
    }
  });
  if(!faces.length)throw new Error('Landmark mesh is empty');
  const engine=await getEngine(),mesh=printableLandmark(engine,positions,faces,MAX_TRIANGLES);
  // Project the actual roofs and courtyards before matching a mapped block.
  const solid=manifoldMesh(engine,mesh);
  try{
    const section=solid.project();
    try{
      const pieces=section.decompose();
      try{mesh.outline=pieces.map(piece=>piece.toPolygons().filter(r=>r.length>=3).map(r=>r.concat([r[0]]))).filter(p=>p.length);}
      finally{for(const piece of pieces)piece.delete();}
    }finally{section.delete();}
  }finally{solid.delete();}
  return mesh;
}

function positionedModel(element,mesh,state){
  const project=mapProjection(state);
  const original=parseBuildings([{...element,tags:{...element.tags,building:'yes'},
    members:element.members?.map(member=>member?.role==='outline'?{...member,role:'outer'}:member)}],project)[0];
  const bounds=element.bounds;
  const center=Number.isFinite(element.lat)&&Number.isFinite(element.lon)?[element.lat,element.lon]:bounds&&[(bounds.minlat+bounds.maxlat)/2,(bounds.minlon+bounds.maxlon)/2];
  let location;
  if(original){
    const {minX,minY,maxX,maxY}=footprintBounds(original);
    location=[(minX+maxX)/2,(minY+maxY)/2];
  }else if(center?.every(Number.isFinite))location=project(...center);
  else throw new Error('The linked landmark has no usable map location');
  const [cx,cy]=location;
  const asset=ringBounds(mesh.v),bottom=mesh.v.reduce((lowest,v)=>Math.min(lowest,v[2]),Infinity);
  const sourceHeight=mesh.v.reduce((highest,p)=>Math.max(highest,p[2]-bottom),0);
  const dimensions=[
    [element.tags.height,sourceHeight],
    [element.tags.width,asset.maxX-asset.minX],
    [element.tags.length,asset.maxY-asset.minY]
  ];
  let size=1;
  for(const [value,span] of dimensions){
    const measured=buildingHeight({height:value});
    if(measured.source==='height'&&span>0){size=measured.metres/span;break;}
  }
  const radians=Number(element.tags.direction)*Math.PI/180;
  const direction={N:0,NE:45,E:90,SE:135,S:180,SW:225,W:270,NW:315}[element.tags.direction];
  const angle=Number.isFinite(radians)?radians:Number.isFinite(direction)?direction*Math.PI/180:Math.PI;
  // Geographic assets already face south. A tagged direction overrides that orientation.
  const cos=Math.cos(angle-Math.PI),sin=Math.sin(angle-Math.PI),metres=metresPerPrintMm(state.renderBbox,state.wMm);
  const xOrigin=original?(asset.minX+asset.maxX)/2:0,yOrigin=original?(asset.minY+asset.maxY)/2:0;
  const xy=([x,y])=>{
    x-=xOrigin;y-=yOrigin;
    return [cx+(x*cos-y*sin)*size/metres,cy+(x*sin+y*cos)*size/metres];
  };
  const v=mesh.v.map(point=>[...xy(point),(point[2]-bottom)*size/metres]);
  const footprint=ringBounds(v),{minX,minY,maxX,maxY}=footprint;
  const ring=[[minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY],[minX,minY]];
  const geometry=createGeometry(state);
  if(ring.some(([x,y])=>x<0||x>state.wMm||y<0||y>state.hMm||!geometry.isInShape(x,y)))throw new Error('Landmark crosses the selected frame');
  if(Math.max(Math.min(maxX-minX,maxY-minY),sourceHeight*size/metres)<MIN_PRINT_WIDTH_MM)throw new Error('Landmark is below the print detail limit');
  return {id:element.type==='scan'?element.osmId:`${element.type}/${element.id}`,original,polygons:mesh.outline?.length?mesh.outline.map(p=>p.map(r=>r.map(xy))):[[ring]],mesh:{v,t:mesh.t},heightMetres:sourceHeight*size,reconstructed:mesh.reconstructed};
}

// A response counts as coverage only after the provider returns the complete
// query. The byte limit also applies to uncapped queries in dense sections.
async function discoverLandmarks(bounds,{lookup,signal,progress,previous,recoveryEnd}){
  const frame=landmarkQuery(bounds);
  const saved=previous?.frame===frame?previous:null;
  const queue=saved?[...saved.pending]:[{bounds,depth:0}];
  const missing=[],elements=[...(saved?.elements??[])],seen=new Set(saved?.ids);
  const search=AbortSignal.any([signal,AbortSignal.timeout(recoveryEnd?Math.max(1,recoveryEnd-Date.now()):50000)]);
  let reason='',requests=0,stop=false,canResume=false;
  while(queue.length && !stop && !search.aborted && requests<MAX_SECTION_REQUESTS){
    const batch=queue.splice(0,Math.min(2,MAX_SECTION_REQUESTS-requests));
    requests+=batch.length;
    const results=await Promise.all(batch.map(async tile=>{
      const root=tile.depth===0 && areaPlan(tile.bounds).km2>64;
      // Reserve time for smaller queries and the actual models.
      const probe=root&&!recoveryEnd?AbortSignal.timeout(16000):null;
      const attempt=probe?AbortSignal.any([search,probe]):search;
      try{
        const data=await lookup(landmarkQuery(tile.bounds),attempt,progress,
          {maxBytes:512*1024,timeoutMs:18000,firstResponseMs:6500,retryTransient:!!recoveryEnd||(!root && tile.depth===0),retryDeadline:recoveryEnd});
        return {data};
      }catch(error){
        return {error,probeExpired:probe?.aborted};
      }
    }));
    for(const [i,tile] of batch.entries()){
      const {data,error,probeExpired}=results[i];
      if(data){
        for(const el of data.elements){
          if(!/^[1-9]\d{0,8}$/.test(el.tags?.['3dmr']??''))continue;
          const id=el.type+'/'+el.id;
          if(seen.has(id))continue;
          seen.add(id);
          if(elements.length<MAX_CANDIDATES)elements.push(el);
        }
        continue;
      }
      const kind=mapFailure(error);
      const exhausted=/download budget reached/i.test(error.message) || (kind==='size' && error.splitRecommended===false);
      const areaLimit=!exhausted && error.splitRecommended!==false && ['size','timeout'].includes(kind);
      // A gateway timeout on the wide probe merits one geographic retry.
      // Quotas, access errors and service outages affect the entire frame.
      const wideTimeout=tile.depth===0 && areaPlan(tile.bounds).km2>64 && (probeExpired || /HTTP 504/.test(error.message));
      const globalLimit=exhausted || kind==='quota' || /HTTP (401|403|406)/.test(error.message);
      if(!search.aborted && !globalLimit && tile.depth<MAX_SECTION_DEPTH && areaPlan(tile.bounds).km2>1 && (areaLimit||wideTimeout)){
        queue.push(...splitArea(tile.bounds,4).map(bounds=>({bounds,depth:tile.depth+1})));
        progress('Landmark lookup hit a limit · checking this area in four smaller sections');
      }else{
        missing.push(tile);
        reason=error.message;
        if(!exhausted && (error.retryEndpoints?.length||probeExpired))canResume=true;
        if(globalLimit)stop=true;
      }
    }
    const remaining=[...missing,...queue].reduce((sum,tile)=>sum+4**(-tile.depth),0);
    progress('Landmark search · '+Math.floor((1-remaining)*100)+'% of the selected frame checked');
  }
  canResume ||= queue.length>0 || search.aborted;
  missing.push(...queue);
  const percent=Math.floor(100*(1-missing.reduce((sum,tile)=>sum+4**(-tile.depth),0)));
  if(search.aborted)reason=search.reason?.name==='TimeoutError'?'The landmark search reached its time limit':'The landmark search was interrupted';
  if(!reason && missing.length)reason='The request limit for this pass was reached';
  return {frame,pending:missing,percent,elements,ids:[...seen],reason,canResume};
}

export async function loadLandmarkModels(state,{lookup,getEngine,signal,deadline,budget,progress=()=>{},fetchImpl=fetch,previous,nearbySearch=nearbyLandmarks,onModels}){
  progress('Checking OpenStreetMap for linked landmark models');
  const searchOptions={lookup,signal,progress,previous};
  const assets=new Map(),models=[],settled=new Set(),issues=new Map(),retryAssets=new Set();
  let triangles=0;
  const cooldown=new Map(),assetHosts=new Map();
  async function place(element,publish){
    const key=element.type+'/'+element.id;
    if(settled.has(key))return;
    const {id,url,source,credit}=landmarkAsset(element),name=String(element.tags.name||`Landmark ${id}`).slice(0,120);
    assetHosts.set(key,source);
    try{
      if(!assets.has(id)){
        const bundled=element.type==='scan';
        const cacheKey=bundled||element.type==='codriver'?url:'3dmr-glb:'+id;
        let bytes=await cachedBytes(cacheKey),downloaded=false;
        if(!bytes){
          if(!bundled&&budget.bytes>=budget.maxBytes)throw new Error('Landmark download budget reached');
          if(Date.now()<(cooldown.get(source)??0))throw Object.assign(new Error(source+' is cooling down'),{transient:true});
          progress(`Loading landmark model for ${name}`);
          const transfer=AbortSignal.any([signal,AbortSignal.timeout(25000)]);
          let response;
          try{response=await fetchImpl(url,{signal:transfer,credentials:'omit',redirect:'error'});}
          catch(error){throw Object.assign(new Error('Landmark download interrupted'),{transient:true,cause:error});}
          if(!response.ok){
            const transient=[408,429,500,502,503,504].includes(response.status);
            if(transient)cooldown.set(source,Date.now()+Math.max(retryAfterMs(response),response.status===429?30000:1500));
            void response.body?.cancel().catch(()=>{});
            throw Object.assign(new Error(`${source} returned HTTP ${response.status}`),{transient});
          }
          try{bytes=await readBounded(response,{maxBytes:bundled?160*1024:MAX_ASSET_BYTES,budget:bundled?undefined:budget,signal:transfer,onProgress:p=>progress(downloadDetail(url,p))});}
          catch(error){
            if(error instanceof TypeError)throw Object.assign(new Error('Landmark transfer interrupted'),{transient:true,cause:error});
            throw error;
          }
          downloaded=true;
        }
        assets.set(id,await decodeLandmarkMesh(bytes,getEngine));
        if(downloaded)void cacheBytes(cacheKey,bytes);
      }
      const model=positionedModel(element,assets.get(id),state);
      const candidate={...model,assetId:id,name,credit,source,bounds:ringBounds(model.mesh.v)};
      const duplicate=models.findIndex(other=>sameLandmarkSite(other,candidate));
      // Prefer the OSM-authored placement if it recovers after a catalog
      // download. Other placements in the neighborhood stay independent.
      const mapped=element.type==='way'||element.type==='relation'||element.type==='node';
      if(duplicate<0 || (mapped && /^(codriver|repository)\//.test(models[duplicate].id))){
        const total=triangles+model.mesh.t.length-(models[duplicate]?.mesh.t.length??0);
        if(total>MAX_TOTAL_TRIANGLES)throw new Error('Combined landmark print detail limit reached');
        if(duplicate<0)models.push(candidate);
        else models[duplicate]=candidate;
        triangles=total;
        if(publish)onModels?.(models.slice());
      }
      settled.add(key);issues.delete(key);retryAssets.delete(key);
    }catch(error){
      const transient=error.transient || ['AbortError','TimeoutError'].includes(error.name);
      if(transient)retryAssets.add(key);
      else{settled.add(key);retryAssets.delete(key);}
      issues.set(key,`${name}: ${error.message}`);
    }
  }
  async function placeCandidates(elements,publish=false){
    for(const element of elements){
      if(signal.aborted||models.length>=MAX_ASSETS)break;
      await place(element,publish);
    }
  }
  // The bundled index is available before either remote discovery request.
  // Publish local scans first, then start two remote catalog candidates.
  let earlyModels;
  const [firstSearch,nearby]=await Promise.all([
    discoverLandmarks(state.renderBbox,searchOptions),
    nearbySearch(state,{signal,budget,fetchImpl,onCatalog:elements=>{
      const scans=elements.filter(el=>el.type==='scan');
      const remote=elements.filter(el=>el.type!=='scan').slice(0,2);
      earlyModels=placeCandidates([...scans,...remote],true);
    }})
  ]);
  await earlyModels;
  let search=firstSearch;
  async function placeAvailable(){
    await placeCandidates([...search.elements,...nearby.elements.slice(0,MAX_CANDIDATES)]);
  }
  await placeAvailable();
  // A first survey leaves room for early downloads. Continue unfinished
  // sections while the map operation still has time for the resulting assets.
  const recoveryEnd=deadline-15000;
  while(search.pending.length && search.canResume && !signal.aborted && models.length<MAX_ASSETS &&
    budget.bytes<budget.maxBytes && Date.now()+2000<recoveryEnd){
    const before=search;
    progress(`Resuming landmark lookup at ${before.percent}% coverage`);
    search=await discoverLandmarks(state.renderBbox,{...searchOptions,previous:before,recoveryEnd});
    await placeAvailable();
    if(search.percent===before.percent && JSON.stringify(search.pending)===JSON.stringify(before.pending))break;
  }
  for(let round=0;retryAssets.size && !signal.aborted && models.length<MAX_ASSETS && budget.bytes<budget.maxBytes;round++){
    const earliest=Math.min(...[...retryAssets].map(key=>cooldown.get(assetHosts.get(key))??0));
    const delay=Math.max(earliest-Date.now(),Math.min(30000,1500*2**Math.min(round,5)));
    if(!Number.isFinite(deadline)||Date.now()+delay+1000>=deadline)break;
    progress(`Retrying ${retryAssets.size} unfinished landmark download(s) in ${Math.ceil(delay/1000)} s`);
    try{await waitForRetry(delay,signal);}catch{break;}
    await placeAvailable();
  }
  const warnings=[...issues.values()];
  if(nearby.warning)warnings.push(nearby.warning);
  if(search.pending.length)warnings.unshift(`Landmark search covered ${search.percent}% of the frame. ${search.reason}. Retry OpenStreetMap details to finish the remaining sections`);
  if(models.length>=MAX_ASSETS && nearby.elements.some(el=>!settled.has(el.type+'/'+el.id)))warnings.push('The eight-model limit was reached. Choose a smaller area to load other landmarks');
  if(nearby.elements.length>MAX_CANDIDATES && models.length<MAX_ASSETS)warnings.push('Catalog search limited to '+MAX_CANDIDATES+' local candidates. Choose a smaller area for more detail');
  const checked=search.elements.filter(el=>settled.has(el.type+'/'+el.id)||retryAssets.has(el.type+'/'+el.id)).length;
  if(search.ids.length>checked)warnings.push(`Checked ${checked} of ${search.ids.length} linked landmarks within the detail budget`);
  const retryable=!!(nearby.warning||search.pending.length||retryAssets.size||signal.aborted||budget.bytes>=budget.maxBytes&&issues.size);
  const coverage={percent:search.percent,found:search.ids.length};
  if(nearby.elements.length)coverage.nearby=nearby.elements.length;
  if(retryable)Object.assign(coverage,{frame:search.frame,pending:search.pending,elements:search.elements,ids:search.ids});
  return {models,warnings,retryable,coverage};
}
