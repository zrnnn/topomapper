import {readBounded,downloadDetail,mapFailure} from './data-budget.js';
import {areaPlan,splitArea} from './area-plan.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {mapProjection} from './map-parser.js';
import {buildingHeight,parseBuildings} from './buildings.js';
import {footprintBounds} from './footprint-index.js';
import {createGeometry,ringBounds} from './geometry.js';
import {metresPerPrintMm,MIN_PRINT_WIDTH_MM} from './print-detail.js';
import {printableLandmark} from './landmark-solid.js';

const REPOSITORY='https://3dmr.eu';
const MAX_ASSETS=4;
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
  if(gltf.buffers?.length!==1||gltf.buffers[0].uri!=null||gltf.nodes?.length>1200||gltf.skins?.length||
     gltf.extensionsRequired?.some(extension=>extension!=='KHR_mesh_quantization'))throw new Error('Model needs unsupported geometry or external resources');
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
  const {scene}=await new GLTFLoader().parseAsync(glb,'');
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
  return printableLandmark(await getEngine(),positions,faces,MAX_TRIANGLES);
}

function positionedModel(element,mesh,state){
  const project=mapProjection(state);
  const original=parseBuildings([{...element,tags:{...element.tags,building:'yes'},
    members:element.members?.map(member=>member?.role==='outline'?{...member,role:'outer'}:member)}],project)[0];
  const bounds=element.bounds;
  const center=element.type==='node'?[element.lat,element.lon]:bounds&&[(bounds.minlat+bounds.maxlat)/2,(bounds.minlon+bounds.maxlon)/2];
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
  const v=mesh.v.map(([x,y,z])=>{
    x-=xOrigin;y-=yOrigin;
    return [cx+(x*cos-y*sin)*size/metres,cy+(x*sin+y*cos)*size/metres,(z-bottom)*size/metres];
  });
  const footprint=ringBounds(v),{minX,minY,maxX,maxY}=footprint;
  const ring=[[minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY],[minX,minY]];
  const geometry=createGeometry(state);
  if(ring.some(([x,y])=>x<0||x>state.wMm||y<0||y>state.hMm||!geometry.isInShape(x,y)))throw new Error('Landmark crosses the selected frame');
  if(Math.min(maxX-minX,maxY-minY)<MIN_PRINT_WIDTH_MM)throw new Error('Landmark is below the print detail limit');
  return {id:`${element.type}/${element.id}`,original,polygons:[[ring]],mesh:{v,t:mesh.t},heightMetres:sourceHeight*size,reconstructed:mesh.reconstructed};
}

// A response counts as coverage only after the provider returns the complete
// query. The byte limit also applies to uncapped queries in dense sections.
async function discoverLandmarks(bounds,{lookup,signal,progress,previous}){
  const frame=landmarkQuery(bounds);
  const saved=previous?.frame===frame?previous:null;
  const queue=saved?[...saved.pending]:[{bounds,depth:0}];
  const missing=[],elements=[...(saved?.elements??[])],seen=new Set(saved?.ids);
  const search=AbortSignal.any([signal,AbortSignal.timeout(50000)]);
  let reason='',requests=0,stop=false;
  while(queue.length && !stop && !search.aborted && requests<MAX_SECTION_REQUESTS){
    const batch=queue.splice(0,Math.min(2,MAX_SECTION_REQUESTS-requests));
    requests+=batch.length;
    const results=await Promise.all(batch.map(async tile=>{
      const root=tile.depth===0 && areaPlan(tile.bounds).km2>64;
      // Reserve time for smaller queries and the actual models.
      const probe=root?AbortSignal.timeout(16000):null;
      const attempt=probe?AbortSignal.any([search,probe]):search;
      try{
        const data=await lookup(landmarkQuery(tile.bounds),attempt,progress,
          {maxBytes:512*1024,timeoutMs:18000,firstResponseMs:6500,retryTransient:!root && tile.depth===0});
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
          if(elements.length<MAX_ASSETS*2)elements.push(el);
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
        if(globalLimit)stop=true;
      }
    }
    const remaining=[...missing,...queue].reduce((sum,tile)=>sum+4**(-tile.depth),0);
    progress('Landmark search · '+Math.floor((1-remaining)*100)+'% of the selected frame checked');
  }
  missing.push(...queue);
  const percent=Math.floor(100*(1-missing.reduce((sum,tile)=>sum+4**(-tile.depth),0)));
  if(search.aborted)reason=search.reason?.name==='TimeoutError'?'The landmark search reached its time limit':'The landmark search was interrupted';
  if(!reason && missing.length)reason='The request limit for this pass was reached';
  return {frame,pending:missing,percent,elements,ids:[...seen],reason};
}

export async function loadLandmarkModels(state,{lookup,getEngine,signal,budget,progress=()=>{},fetchImpl=fetch,previous}){
  progress('Checking OpenStreetMap for linked landmark models');
  const search=await discoverLandmarks(state.renderBbox,{lookup,signal,progress,previous});
  const assets=new Map(),models=[],warnings=[];
  let attempts=0,retryable=search.pending.length>0;
  if(retryable)warnings.push(`Landmark search covered ${search.percent}% of the frame. ${search.reason}. Retry OpenStreetMap details to finish the remaining sections`);
  for(const element of search.elements){
    if(signal.aborted||models.length===MAX_ASSETS)break;
    attempts++;
    const id=element.tags['3dmr'],name=String(element.tags.name||`Landmark ${id}`).slice(0,120);
    const url=`${REPOSITORY}/api/model/${id}`;
    try{
      if(!assets.has(id)){
        progress(`Loading landmark model for ${name}`);
        const key='3dmr-glb:'+id;
        let bytes=await cachedBytes(key);
        if(!bytes){
          if(budget.bytes>=budget.maxBytes)throw new Error('Landmark download budget reached');
          const transfer=AbortSignal.any([signal,AbortSignal.timeout(12000)]);
          const response=await fetchImpl(url,{signal:transfer,credentials:'omit',redirect:'error'});
          if(!response.ok){
            retryable ||= [429,502,503,504].includes(response.status);
            throw new Error(`3D Model Repository returned HTTP ${response.status}`);
          }
          bytes=await readBounded(response,{maxBytes:MAX_ASSET_BYTES,budget,signal:transfer,onProgress:p=>progress(downloadDetail(url,p))});
          const mesh=await decodeLandmarkMesh(bytes,getEngine);
          assets.set(id,mesh);
          void cacheBytes(key,bytes);
        }else assets.set(id,await decodeLandmarkMesh(bytes,getEngine));
      }
      const model=positionedModel(element,assets.get(id),state);
      const position=footprintBounds(model);
      // Area and node references sometimes identify the same placed model.
      const duplicate=models.some(existing=>existing.assetId===id &&
        Math.abs(footprintBounds(existing).minX-position.minX)<1 && Math.abs(footprintBounds(existing).minY-position.minY)<1);
      if(!duplicate)models.push({...model,assetId:id,name,credit:`${name} (${REPOSITORY}/model/${id}, adapted for printing)`});
    }catch(error){
      retryable ||= ['AbortError','TimeoutError','TypeError'].includes(error.name);
      warnings.push(`${name}: ${error.message}`);
    }
  }
  if(search.ids.length>attempts)warnings.push(`Checked ${attempts} of ${search.ids.length} linked landmarks within the detail budget`);
  retryable ||= signal.aborted;
  const coverage={percent:search.percent,found:search.ids.length};
  if(retryable)Object.assign(coverage,{frame:search.frame,pending:search.pending,elements:search.elements,ids:search.ids});
  return {models,warnings,retryable,coverage};
}
