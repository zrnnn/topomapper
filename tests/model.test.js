import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import JSZip from 'jszip';
import {readParts} from './read-3mf-parts.js';
import {modelInput,buildModel,defaultModel,MODEL_PRESETS,terrainReliefHeight,validateModelSettings} from '../src/lib/model.js';
import {exportModel} from '../src/lib/model-export.js';
import {parseAreas,buildingHeight} from '../src/lib/buildings.js';
import {buildTerrainMesh,manifoldMesh} from '../src/lib/mesh.js';
import {repairMeshSeams} from '../src/lib/mesh-seams.js';
import {packPrintableMeshes} from '../src/lib/mesh-transfer.js';
import {extrudeBuilding} from '../src/lib/building-mesh.js';
const engine=await init();engine.setup();
const roof=(id,x,y,w,h)=>({id,detailSource:'osm',height:buildingHeight({height:'12'}),
  polygons:[[[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]]]]});
const ring=[[20,20],[40,20],[40,40],[20,40],[20,20]],hole=[[25,25],[25,35],[35,35],[35,25],[25,25]];
const state={wMm:100,hMm:80,shape:'rect',terrainData:{cols:2,rows:2,h:[0,10,0,10],delta:10,source:'Mapterhorn terrain'},renderBbox:{sw:{lat:0,lng:0},ne:{lat:.01,lng:.01}},osmData:{buildings:[{id:'b',polygons:[[ring,hole]],height:buildingHeight({height:'15'})}],roadLines:[[[10,5],[50,65]]],waterAreas:[{polygons:[[[[60,10],[75,10],[75,25],[60,25],[60,10]]]]}],greenAreas:[{polygons:[[[[5,45],[20,45],[20,60],[5,60],[5,45]]]]}],waterLines:[[[75,25],[85,60]]]}};
function closed(mesh){const edges=new Map();for(const tri of mesh.t){assert.equal(new Set(tri).size,3);for(let j=0;j<3;j++){const a=tri[j],b=tri[(j+1)%3],k=[a,b].sort((x,y)=>x-y).join(':');const e=edges.get(k)||[0,0];e[0]++;e[1]+=a<b?1:-1;edges.set(k,e);}}for(const e of edges.values())assert.deepEqual(e,[2,0]);}

test('Packing a city preview in batches preserves every display triangle, color and layer',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const {previewBuffers}=await import('../src/lib/preview-buffers.js');
  const buildings=Array.from({length:2000},(_,i)=>roof('block-'+i,2*(i%50)+.2,2*Math.floor(i/50)+.2,1.3,1.3));
  const area={...state,osmData:{...state.osmData,buildings}};
  const settings={...defaultModel(),width:100,resolution:80};
  const geometry=modelInput(area,settings);
  const reference=buildQuickModel(engine,area,settings,geometry);
  const result=buildQuickModel(engine,area,settings,geometry,{displayOnly:true});
  assert.ok(result.triangles>16384);
  assert.equal(result.triangles,reference.triangles);
  assert.deepEqual(result.counts,reference.counts);
  assert.equal(result.totalHeight,reference.totalHeight);
  assert.equal(result.mesh,undefined);
  assert.deepEqual(result.display,previewBuffers(reference.mesh));
});

test('Packed exports retain geometry, named materials and the fused file bytes',async()=>{
  const model=await buildModel(engine,state,{...defaultModel(),width:100,resolution:40});
  const packed=packPrintableMeshes(model,[]);
  for(const format of ['3mf','stl','obj']){
    const [normal,transfer]=await Promise.all([exportModel(model,format),exportModel(packed,format)]);
    if(format==='3mf'){
      const read=async file=>(await JSZip.loadAsync(await file.blob.arrayBuffer(),{checkCRC32:true})).file('3D/3dmodel.model').async('string');
      assert.equal(await read(normal),await read(transfer));
    }else{
      assert.deepEqual(new Uint8Array(await normal.blob.arrayBuffer()),new Uint8Array(await transfer.blob.arrayBuffer()));
    }
  }
});

test('Repairing a collinear inlay seam keeps the neighboring faces closed',async()=>{
  const mesh=repairMeshSeams({
    v:[[0,0,0],[2,0,0],[0,2,0],[0,0,2],[1,0,0]],
    t:[[0,2,4],[2,1,4],[1,0,4],[0,1,3],[1,2,3],[2,0,3]],
    colors:['#202020','#202020','#202020','#202020','#202020','#202020']
  });
  assert.equal(mesh.precisionWarning,false);
  assert.equal(mesh.t.length,4);
  assert.equal(mesh.colors.length,4);
  closed(mesh);
  const {blob}=await exportModel({mesh},'stl');
  const file=new DataView(await blob.arrayBuffer());
  assert.equal(file.getUint32(80,true),4);
  for(let i=0;i<4;i++){
    const offset=84+50*i;
    assert.ok(Math.hypot(...[0,4,8].map(j=>file.getFloat32(offset+j,true)))>.99);
  }
});

test('STL stays closed when separate solids touch along a shared edge',async()=>{
  const tetrahedron=[[0,0,0],[2,0,0],[0,2,0],[0,0,2]];
  const faces=[[0,2,1],[0,1,3],[1,2,3],[2,0,3]];
  const mesh={v:tetrahedron.concat(tetrahedron.map(([x,y,z])=>[x,-y,-z])),t:faces.concat(faces.map(face=>face.map(i=>i+4)))};
  const {blob}=await exportModel({mesh},'stl');
  const file=new DataView(await blob.arrayBuffer());
  const ids=new Map(),t=[];
  assert.equal(file.getUint32(80,true),8);
  for(let offset=96;offset<file.byteLength;offset+=50){
    t.push([0,12,24].map(i=>{
      const key=[0,4,8].map(j=>file.getFloat32(offset+i+j,true)).join(',');
      if(!ids.has(key))ids.set(key,ids.size);
      return ids.get(key);
    }));
  }
  closed({t});
});

test('Fused exports repair a base edge even when a reader rounds away its height difference',async()=>{
  const first=[[0,0,0],[2,0,0],[0,2,0],[0,0,2]];
  const second=[[0,0,0],[2,0,1e-12],[0,-2,0],[.5,-.4,1]];
  const t=[[0,2,1],[0,1,3],[1,2,3],[2,0,3]];
  const mesh={v:[...first,...second],t:[...t,...t.map(([a,b,c])=>[c+4,b+4,a+4])]};
  for(const format of ['stl','obj']){
    const {blob,warning}=await exportModel({mesh},format);
    const ids=new Map();
    const weld=point=>{
      const key=point.map(value=>Math.round(value*1e8)).join(',');
      if(!ids.has(key))ids.set(key,ids.size);
      return ids.get(key);
    };
    let faces;
    if(format==='stl'){
      const view=new DataView(await blob.arrayBuffer());
      faces=Array.from({length:view.getUint32(80,true)},(_,index)=>[0,12,24].map(offset=>
        weld([0,4,8].map(axis=>view.getFloat32(96+50*index+offset+axis,true)))));
    }else{
      const lines=(await blob.text()).split('\n');
      const vertices=lines.filter(line=>line.startsWith('v ')).map(line=>weld(line.slice(2).split(' ').map(Number)));
      faces=lines.filter(line=>line.startsWith('f ')).map(line=>line.slice(2).split(' ').map(id=>vertices[Number(id)-1]));
    }
    assert.equal(warning,'');
    assert.equal(faces.length,8);
    closed({t:faces});
  }
});

test('Seam repair drops an isolated collapsed shell and keeps the printable solid',()=>{
  const tetrahedron=[[0,0,0],[2,0,0],[0,2,0],[0,0,2]];
  const faces=[[0,2,1],[0,1,3],[1,2,3],[2,0,3]];
  const mesh=repairMeshSeams({
    v:[...tetrahedron,[4,4,1],[4,4,1],[4,4,2]],
    t:[...faces,[4,5,6],[6,5,4]]
  });
  assert.equal(mesh.precisionWarning,false);
  assert.equal(mesh.t.length,faces.length);
  assert.equal(mesh.v.length,tetrahedron.length);
  closed(mesh);
});

test('Fine circular terrain has a closed rim even on small fractional frame sizes',()=>{
  const h=Float32Array.from({length:289},(_,i)=>20*Math.sin(i%17*.5)+30*Math.sin(Math.floor(i/17)*.7)+50);
  for(const [size,resolution] of [[50,240],[73.6,600]]){
    const mesh=buildTerrainMesh({...state,shape:'circle',wMm:size,hMm:size,terrainData:{cols:17,rows:17,h,delta:100}},
      {resolution,targetHeight:65,base:1});
    const solid=new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:Float32Array.from(mesh.v.flat()),triVerts:Uint32Array.from(mesh.t.flat())}));
    try{
      assert.equal(solid.status(),'NoError');
      assert.ok(solid.volume()>0);
      assert.ok(mesh.t.filter(triangle=>triangle.every(i=>mesh.v[i][2]===0)).length<2000,'The flat bottom only needs the boundary vertices');
    }finally{solid.delete();}
  }
});

test('Sampled mountain crests choose their own diagonal without opening clipped rims',()=>{
  const n=161;
  for(const sign of [-1,1]){
    const h=Float32Array.from({length:n*n},(_,i)=>{
      const x=i%n-80,y=Math.floor(i/n)-80;
      return 40*Math.exp(-((x-sign*y)**2)/100);
    });
    const ridge={...state,wMm:100,hMm:100,terrainData:{cols:n,rows:n,h,delta:40}};
    for(const shape of ['rect','circle','hex']){
      const mesh=buildTerrainMesh({...ridge,shape},{resolution:40,targetHeight:40,base:2});
      const {surface}=mesh;
      const col=20,row=sign===1?20:19;
      assert.equal(surface.alternate(row,col),sign===1);
      const z=surface.heightAt((col+.5)*surface.stepX,(row+.5)*surface.stepY);
      assert.ok(z>40,'The coarse mesh preserves over 95% of the sampled crest');
      const a=surface.vertexHeight(row,col),b=surface.vertexHeight(row,col+1);
      const c=surface.vertexHeight(row+1,col),d=surface.vertexHeight(row+1,col+1);
      assert.ok(Math.abs(42-z)<Math.abs(42-Math.min((a+d)/2,(b+c)/2)));
      for(const tri of mesh.t.slice(0,mesh.topFaces)){
        const [p,q,r]=tri.map(i=>mesh.v[i]),mid=p.map((n,j)=>(n+q[j]+r[j])/3);
        assert.ok(Math.abs(mid[2]-surface.heightAt(mid[0],mid[1]))<.0001);
      }
      closed(mesh);
    }
  }
});

test('A road follows the ridge and the lake cuts through it at one level',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const width=100,height=80,cols=9,rows=5;
  const terrainData={cols,rows,delta:100,h:Float32Array.from({length:cols*rows},(_,i)=>i%cols===4?100:0)};
  const ridge={...state,wMm:width,hMm:height,terrainData,osmData:{
    roadLines:[[[2,39],[98,39]]],waterAreas:[{polygons:[[[[2,60],[98,60],[98,72],[2,72],[2,60]]]]}]
  }};
  const settings={...defaultModel(),width,resolution:40,water:true,buildings:false};
  const {mesh:preview}=buildQuickModel(engine,ridge,settings),surface=buildTerrainMesh(ridge,{
    resolution:settings.resolution,targetHeight:terrainReliefHeight(ridge),base:settings.base}).surface;
  const vertices=color=>preview.t.flatMap((triangle,i)=>preview.colors[i]===color?triangle.map(j=>preview.v[j]):[]);
  const roads=vertices('#536C68');
  assert.ok(roads.some(([x,y,z])=>Math.abs(x-50)<1&&z>settings.base+3));
  const heights=roads.map(([x,y,z])=>z-surface.heightAt(x,height-y));
  assert.ok(heights.every(h=>h>=-.0001&&h<=.2501));
  assert.ok(heights.some(h=>Math.abs(h)<.0001),'Road walls meet the ground');
  assert.ok(heights.some(h=>Math.abs(h-.25)<.0001),'The road keeps its configured rise');
  // The median shoreline elevation here is zero. Terrain inside the
  // water must not poke through the plane, even with a DEM spike.
  const water=vertices('#6A9EA9');
  assert.ok(water.length);
  assert.ok(water.every(([, ,z])=>Math.abs(z-settings.base)<.001));
  const result=await buildModel(engine,ridge,settings);
  const fused=manifoldMesh(engine,result.mesh);
  try{assert.ok(Math.abs(fused.rayCast([50,14,0],[50,14,30]).at(-1).position[2]-settings.base)<.0001);}
  finally{fused.delete();}
});

test('Raised preview edges reach the sloping ground on both sides of each colored layer',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const map={...state,osmData:{roadLines:[[[8,28],[45,39]]],waterLines:[[[9,65],[85,54]]],
    greenAreas:[{polygons:[[[[58,12],[82,16],[77,38],[54,34],[58,12]]]]}]}};
  const settings={...defaultModel(),width:100,resolution:40,buildings:false,green:true,rivers:true};
  const {mesh}=buildQuickModel(engine,map,settings);
  const surface=buildTerrainMesh(map,{resolution:40,targetHeight:terrainReliefHeight(map),base:settings.base}).surface;
  for(const [color,rise] of [['#536C68',.25],['#6A9EA9',.15],['#91AA85',.15]]){
    const sides=new Set();
    for(let i=0;i<mesh.t.length;i++){
      if(mesh.colors[i]!==color)continue;
      const points=mesh.t[i].map(index=>mesh.v[index]);
      const heights=points.map(([x,y,z])=>z-surface.heightAt(x,map.hMm-y));
      assert.ok(Math.max(...heights)>.0001,'No buried bottom cap');
      if(Math.max(...heights)-Math.min(...heights)<rise-.0001)continue;
      const [p,q,r]=points;
      const nx=(q[1]-p[1])*(r[2]-p[2])-(q[2]-p[2])*(r[1]-p[1]);
      if(Math.abs(nx)>.00001)sides.add(Math.sign(nx));
    }
    assert.equal(sides.size,2,color+' has walls facing in both directions');
  }
});

test('A bridge stays above level water even when loading a legacy water-height setting',async()=>{
  const flat={...state,osmData:{roadLines:[[[10,30],[90,30]]],waterAreas:[{polygons:[[[[15,20],[70,20],[70,40],[15,40],[15,20]]]]}]}};
  const settings={...defaultModel(),terrain:false,width:100,resolution:40,buildings:false,waterHeight:300};
  const result=await buildModel(engine,flat,settings,undefined,{colorMesh:false});
  assert.deepEqual(result.parts.map(part=>part.name),['Base','Water','Roads']);
  assert.equal(result.mesh.colors,undefined);
  const {previewBuffers}=await import('../src/lib/preview-buffers.js');
  const display=previewBuffers(result.mesh,result.parts);
  assert.equal(display.indices.length,3*result.parts.reduce((sum,p)=>sum+p.mesh.t.length,0));
  assert.notDeepEqual(Array.from(display.colors.slice(0,3)),Array.from(display.colors.slice(-3)));
  for(const [name,depths] of [['Base',[0,1]],['Roads',[1,2.25]],['Water',[]]]){
    const {mesh}=result.parts.find(part=>part.name===name);
    const solid=new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:Float32Array.from(mesh.v.flat()),triVerts:Uint32Array.from(mesh.t.flat())}));
    try{
      const heights=solid.rayCast([45,50,-1],[45,50,10]).map(hit=>hit.position[2]);
      assert.equal(heights.length,depths.length,name);
      assert.ok(heights.every((height,i)=>Math.abs(height-depths[i])<1e-5),name);
    }finally{solid.delete();}
  }
});

test('A clipped lake keeps its island and a shallow connected inlay on sloped relief',async()=>{
  const outline=[[0,20],[75,20],[75,80],[0,80],[0,20]];
  const island=[[36,43],[36,57],[49,57],[49,43],[36,43]];
  const sliver=[[26,43],[26,57],[26.25,57],[26.25,43],[26,43]];
  const channel=[[57,43],[57,57],[57.6,57],[57.6,43],[57,43]];
  const lake={...state,shape:'circle',hMm:100,osmData:{
    waterAreas:[{polygons:[[outline,island,sliver,channel]]}],greenAreas:[{polygons:[[outline]]}],
    waterLines:[[[20,35],[30,35]]],roadLines:[[[5,28],[98,28]]]
  }};
  const settings={...defaultModel(),width:100,base:7,resolution:40,buildings:false,green:true,rivers:true};
  const {parts,mesh}=await buildModel(engine,lake,settings);
  const water=parts.find(part=>part.name==='Water');
  closed(water.mesh);
  assert.ok(!parts.some(part=>part.name==='Rivers'),'A centerline inside the lake does not duplicate its surface');
  const solid=manifoldMesh(engine,water.mesh);
  try{
    assert.equal(solid.rayCast([40,50,0],[40,50,20]).length,0,'Island stays dry');
    assert.equal(solid.rayCast([26.125,50,0],[26.125,50,20]).length,2,'Sub-print-width slit is sealed');
    assert.equal(solid.rayCast([57.3,50,0],[57.3,50,20]).length,0,'Printable-width channel stays dry');
    const hits=solid.rayCast([30,50,0],[30,50,20]);
    assert.equal(hits.length,2);
    const zs=water.mesh.v.map(v=>v[2]),top=Math.max(...zs),floor=Math.min(...zs);
    assert.ok(Math.abs(top-floor-1)<.0001);
    assert.ok(zs.every(z=>Math.min(Math.abs(z-top),Math.abs(z-floor))<.0001));
    assert.ok(Math.abs(hits[0].position[2]-floor)<.0001 && Math.abs(hits[1].position[2]-top)<.0001);
    const {previewBuffers}=await import('../src/lib/preview-buffers.js');
    assert.equal(previewBuffers(mesh,parts).indices.length,3*mesh.t.length);
  }finally{solid.delete();}
});

let model;
test('All physical layers fuse into a closed north-up surface with layer colors',async()=>{
  model=await buildModel(engine,state,{...defaultModel(),resolution:40,green:true,rivers:true});
  closed(model.mesh);assert.ok(model.volume>200*160*2);assert.equal(model.counts.buildings,1);assert.equal(new Set(model.mesh.colors).size,5);assert.ok(model.mesh.v.every(p=>p.every(Number.isFinite)));
});
test('STL and OBJ use the fused surface and 3MF preserves six aligned materials',async()=>{
  const stl=await exportModel(model,'stl');assert.equal(stl.blob.size,84+50*model.triangles);
  const obj=await (await exportModel(model,'obj')).blob.text();assert.equal((obj.match(/^f /gm)||[]).length,model.triangles);
  const zip=await JSZip.loadAsync(await (await exportModel(model,'3mf')).blob.arrayBuffer());const xml=await zip.file('3D/3dmodel.model').async('string');assert.equal((xml.match(/<triangle /g)||[]).length,model.parts.reduce((n,p)=>n+p.mesh.t.length,0));
  assert.deepEqual(model.parts.map(p=>p.name),['Terrain','Green areas','Water','Rivers','Roads','Buildings']);
  const palette=[...new Set(model.parts.map(part=>part.color))];
  assert.deepEqual([...xml.matchAll(/<m:color color="([^"]+)"/g)].map(match=>match[1]),palette.map(color=>color+'FF'));
  const firstColorGroup=model.parts.length+3;
  assert.deepEqual([...xml.matchAll(/<m:colorgroup id="(\d+)"><m:color color="([^"]+)"\/><\/m:colorgroup>/g)].map(([,id,color])=>[Number(id),color]),
    palette.map((color,index)=>[firstColorGroup+index,color+'FF']));
  const volumeConfig=await zip.file('Metadata/model_settings.config').async('string');
  const project=JSON.parse(await zip.file('Metadata/project_settings.config').async('string'));
  assert.deepEqual(project.filament_colour,palette);
  assert.deepEqual(project.default_filament_colour,palette);
  assert.deepEqual(project.filament_type,palette.map(()=>'PLA'));
  assert.deepEqual(project.filament_settings_id,palette.map(()=>'Generic PLA'));
  assert.deepEqual(project.filament_self_index,palette.map((_,i)=>String(i+1)));
  assert.deepEqual(project.filament_extruder_variant,palette.map(()=>'Direct Drive Standard'));
  assert.deepEqual(project.filament_diameter,palette.map(()=>'1.75'));
  assert.deepEqual(project.filament_density,palette.map(()=>'1.24'));
  assert.deepEqual(project.filament_is_support,palette.map(()=>'0'));
  assert.deepEqual([...xml.matchAll(/<base name="Generic PLA (#[0-9A-F]{6})"/g)].map(m=>m[1]),palette);
  assert.match(xml,/<metadata name="BambuStudio:3mfVersion">1<\/metadata>/);
  assert.ok(volumeConfig.includes(`<model_instance><metadata key="object_id" value="${model.parts.length+1}"/>`));
  assert.match(await zip.file('_rels/.rels').async('string'), /Target="\/3D\/3dmodel\.model"/);
  for(const [index,part] of model.parts.entries()){
    const colorIndex=palette.indexOf(part.color);
    const object=xml.slice(xml.indexOf(`<object id="${index+1}"`)).split('</object>')[0];
    const faces=[...object.matchAll(/<triangle [^>]+ pid="(\d+)" p1="0" p2="0" p3="0"\/>/g)];
    assert.equal(faces.length,part.mesh.t.length);
    assert.ok(faces.every(match=>+match[1]===firstColorGroup+colorIndex));
    assert.ok(volumeConfig.includes(`value="${part.name}"/><metadata key="extruder" value="${colorIndex+1}"/>`));
  }

  const solids = model.parts.map(({name,mesh},index)=>{
    assert.ok(xml.includes(`name="${name}" type="model" pid="${model.parts.length+2}" pindex="${palette.indexOf(model.parts[index].color)}"`));
    closed(mesh);
    return new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:Float32Array.from(mesh.v.flat()),triVerts:Uint32Array.from(mesh.t.flat())}));
  });
  try {
    let sum=0;
    for (const [i,solid] of solids.entries()) {
      assert.equal(solid.status(),'NoError'); sum+=solid.volume();
      for (const other of solids.slice(i+1)) {
        const overlap=solid.intersect(other);
        try { assert.ok(Math.abs(overlap.volume()) < .01); } finally { overlap.delete(); }
      }
    }
    assert.ok(Math.abs(sum-model.volume) < .05);
    const union=engine.Manifold.union(solids);
    try { assert.ok(Math.abs(union.volume()-model.volume)<.05); } finally { union.delete(); }
  } finally { solids.forEach(s=>s.delete()); }
  assert.match(xml,/Mapterhorn terrain/);assert.doesNotMatch(xml,/Mapzen/);assert.match(xml,/<basematerials/);assert.match(xml,/unit="millimeter"/);
});

test('3D preview and named printable parts use the same custom layer palette, including a flat base',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const colors={terrain:'#1F2E3D',green:'#72b913',water:'#2166D3',rivers:'#DE8321',roads:'#332255',buildings:'#D68F4D'};
  const settings={...defaultModel(),colors,terrain:false,resolution:40,green:true,rivers:true};
  const expected=Object.values(colors).map(color=>color.toUpperCase());
  assert.deepEqual(new Set(buildQuickModel(engine,state,settings).mesh.colors),new Set(expected));
  const custom=await buildModel(engine,state,settings,undefined,{colorMesh:false});
  assert.deepEqual(custom.parts.map(({name,color})=>[name,color]),['Base','Green areas','Water','Rivers','Roads','Buildings'].map((name,i)=>[name,expected[i]]));
});
test('Flat city preset preserves a base and raised buildings',async()=>{const city=await buildModel(engine,state,{...defaultModel(),...MODEL_PRESETS.city,resolution:40});closed(city.mesh);assert.equal(city.reliefHeight,0);assert.match(city.credits,/Flat base/);assert.ok(Math.max(...city.mesh.v.map(p=>p[2]))<20);});
for(const shape of ['circle','hex'])test(`${shape}: clipped terrain and overlays fuse with no open edges`,async()=>{const result=await buildModel(engine,{...state,shape,hMm:100},{...defaultModel(),resolution:40,green:true,rivers:true});closed(result.mesh);assert.ok(result.volume>0);});
test('Invalid settings fail and dense building sets are reduced automatically',async()=>{assert.throws(()=>validateModelSettings({...defaultModel(),width:NaN}),/width/);const tiny={...state.osmData.buildings[0],polygons:[[[[20,20],[20.1,20],[20.1,20.1],[20,20.1],[20,20]]]]};const dense=await buildModel(engine,{...state,osmData:{...state.osmData,buildings:Array.from({length:2600},(_,i)=>({...tiny,id:String(i)}))}},{...defaultModel(),resolution:40});assert.equal(dense.buildingStats.shown,0);assert.equal(dense.buildingStats.omitted,2600);});
test('Terrain relief percentage preserves real proportions at 100 percent',()=>{
  const widthMetres=.01*Math.PI/180*6371008.8*Math.cos(.005*Math.PI/180);
  assert.ok(Math.abs(terrainReliefHeight(state,100)-10*100/widthMetres)<1e-9);
  assert.ok(Math.abs(terrainReliefHeight(state,500)-terrainReliefHeight(state,100)*5)<1e-9);
  assert.throws(()=>validateModelSettings({...defaultModel(),relief:9}),/relief/);
  assert.throws(()=>validateModelSettings({...defaultModel(),relief:501}),/relief/);
});
test('Landcover parsing preserves islands and incomplete relations are not fabricated',()=>{
  const geom=ring=>ring.map(([lon,lat])=>({lon,lat}));
  const relation={type:'relation',id:1,tags:{natural:'water'},members:[{type:'way',ref:1,role:'outer',geometry:geom(ring)},{type:'way',ref:2,role:'inner',geometry:geom(hole)}]};
  const result=parseAreas([relation],(lat,lon)=>[lon,lat],t=>t.natural==='water');assert.equal(result[0].polygons[0].length,2);
});

test('Binary STL omits seams whose vertices coincide at file precision',async()=>{
  const mesh={v:[[100,10,2],[100+1e-7,10,2],[0,5,2],[0,0,0]],t:[[0,1,2],[0,2,3]]};
  const file=await exportModel({mesh},'stl');
  const view=new DataView(await file.blob.arrayBuffer());
  assert.equal(view.getUint32(80,true),1);
  assert.equal(view.byteLength,134);
});

for (const source of ['Mapzen terrain','Open-Elevation fallback']) {
  test('Terrain-only 3MF credits '+source, async()=>{
    const result=await buildModel(engine,{...state,terrainData:{...state.terrainData,source}},
      {...defaultModel(),...MODEL_PRESETS.relief,resolution:40});
    assert.deepEqual(result.parts.map(part=>part.name),['Terrain']);
    assert.equal(result.credits,source);
  });
}

test('Exported 3MF inlays stop 1 mm below the local surface and meet the ground without a gap',async()=>{
  const settings={...defaultModel(),width:100,resolution:40,green:true,rivers:true,relief:500};
  const samples=[['Green areas',12,52],['Water',67,16],['Rivers',80,42.5],['Roads',14,11],['Buildings',22,29],['Buildings',38,29]];
  for(const [terrain,base] of [[true,4],[false,4],[false,1]]){
    const configured={...settings,terrain,base,roadHeight:300};
    // Compare with the finished shoreline before adding the raised overlays.
    const reference=await buildModel(engine,state,{...configured,green:false,rivers:false,roads:false,buildings:false});
    const source=await readParts(engine,reference);
    const parts=await readParts(engine,await buildModel(engine,state,configured));
    const ground=parts.values().next().value, original=engine.Manifold.union([...source.values()]);
    const lower=original.translate([0,0,-1]);
    try {
      for(const [name,part] of parts){
        if(part===ground||name==='Water')continue;
        const intrusion=part.intersect(lower);
        try { assert.ok(Math.abs(intrusion.volume())<.001,name+' enters deep ground'); }
        finally { intrusion.delete(); }
      }
      for(const [name,x,y] of samples){
        const from=[x,state.hMm-y,-1],to=[x,state.hMm-y,100];
        const hits=solid=>solid.rayCast(from,to).map(h=>h.position[2]);
        const z=hits(parts.get(name));
        const surface=name==='Water'?z.at(-1):hits(original).at(-1), boundary=Math.max(.2,surface-1);
        assert.ok(Math.abs(z[0]-boundary)<.001,`${name} starts at ${z[0]}, expected ${boundary}`);
        if(name!=='Water')assert.ok(z.at(-1)>surface,name+' retains its raised geometry');
        assert.ok(Math.abs(hits(ground).at(-1)-boundary)<.001,name+' socket');
      }
    } finally {
      lower.delete();original.delete();for(const solid of [...source.values(),...parts.values()])solid.delete();
    }
  }
});

test('Dense shallow relief shares a level inlay floor without flattening the visible layers',async()=>{
  const buildings=Array.from({length:4100},(_,i)=>roof('dense/'+i,105+i%90*1.3,90+Math.floor(i/90)*1.3,.64,.64));
  const shallow={...state,wMm:240,hMm:200,renderBbox:{sw:{lat:0,lng:0},ne:{lat:.1,lng:.1}},
    terrainData:{...state.terrainData,h:[0,16,0,16],delta:16},
    osmData:{...state.osmData,buildings:state.osmData.buildings.concat(buildings)}};
  const settings={...defaultModel(),width:240,resolution:40,green:true,rivers:true};
  const result=await buildModel(engine,shallow,settings);
  const parts=await readParts(engine,result);
  const fused=manifoldMesh(engine,result.mesh);
  const ground=parts.get('Terrain');
  const hits=(solid,x,y)=>solid.rayCast([x,shallow.hMm-y,-1],[x,shallow.hMm-y,100]).map(hit=>hit.position[2]);
  const samples=[['Green areas',12,52],['Water',67,16],['Rivers',80,42.5],['Roads',14,11],['Buildings',22,29]];
  const floor=settings.base+result.reliefHeight-1;
  try{
    assert.ok(result.reliefHeight>0 && result.reliefHeight<.5);
    assert.equal(result.counts.buildings,4101);
    for(const [name,x,y] of samples){
      const [bottom,top]=hits(parts.get(name),x,y);
      assert.ok(Math.abs(bottom-floor)<.001,`${name} floor at ${bottom}`);
      assert.ok(Math.abs(hits(ground,x,y).at(-1)-bottom)<.001,`${name} touches terrain`);
      assert.ok(Math.abs(hits(fused,x,y).at(-1)-top)<.001,`${name} keeps its exterior height`);
    }
    const [left,right]=[hits(ground,2,30).at(-1),hits(ground,235,30).at(-1)];
    assert.ok(right-left>.25,'The exposed land still slopes');
    assert.ok(Math.abs(hits(parts.get('Water'),64,16).at(-1)-hits(parts.get('Water'),70,16).at(-1))<.001,'The lake remains level');
  }finally{fused.delete();for(const solid of parts.values())solid.delete();}
});

test('Ultra scales the terrain grid and caps it for curved or layered models',async()=>{
  const {meshResolution,buildTerrainMesh,ULTRA_MESH_RESOLUTION}=await import('../src/lib/mesh.js');
  const portrait={...state,shape:'rect',wMm:100,hMm:300};
  const resolution=ULTRA_MESH_RESOLUTION;
  assert.equal(meshResolution(portrait,resolution),600);
  assert.equal(meshResolution({...portrait,wMm:100,hMm:180},resolution),360);
  assert.equal(meshResolution(portrait,resolution,{layered:true}),240);
  assert.equal(meshResolution(portrait,resolution,{layered:true,layerPoints:22000}),160);
  assert.equal(meshResolution(portrait,resolution,{layered:true,layerPoints:45000}),100);
  assert.equal(meshResolution(portrait,160,{layered:true,layerPoints:45000}),100);
  assert.equal(meshResolution({...portrait,shape:'circle',wMm:300},resolution),240);
  const capped=buildTerrainMesh(portrait,{resolution,layered:true,targetHeight:10});
  assert.equal(capped.surface.stepY,1.25);
  const flat=buildTerrainMesh(portrait,{resolution,targetHeight:0});
  closed(flat);assert.ok(flat.t.length<25);
  assert.throws(()=>modelInput(portrait,{...defaultModel(),width:110}),/fit this frame/);
});

test('Hillside roofs preserve the mapped downhill height and a printable uphill edge in preview and 3MF',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  // A 100 m frame on a 100 mm print gives a scale of 1 mm/metre.
  const east=100/6371008.8*180/Math.PI;
  const plot=[[20,20],[40,20],[40,40],[20,40],[20,20]];
  const hillside={
    ...state,wMm:100,hMm:100,
    renderBbox:{sw:{lat:-east/2,lng:0},ne:{lat:east/2,lng:east}},
    terrainData:{cols:2,rows:2,h:[0,100,0,100],delta:100,source:'Uniform slope'},
    osmData:{buildings:[{id:'slope',height:buildingHeight({height:'6'}),polygons:[[plot]]}]}
  };
  const settings={...defaultModel(),width:100,base:3,resolution:40,roads:false,water:false};
  const preview=buildQuickModel(engine,hillside,settings);
  const roofTriangles=preview.mesh.t.filter((_,i)=>preview.mesh.colors[i]==='#DDA95E');
  const vertices=roofTriangles.flat().map(i=>preview.mesh.v[i]);
  assert.ok(Math.abs(Math.max(...vertices.map(v=>v[2]))-43.5)<1e-5);
  assert.ok(vertices.some(([x,,z])=>Math.abs(x-20)<1e-5&&Math.abs(z-29)<1e-5));
  const printable=await buildModel(engine,hillside,settings);
  closed(printable.parts.find(part=>part.name==='Buildings').mesh);
  const parts=await readParts(engine,printable);
  try{
    for(const x of [20.1,24.4,29.3,36.3,39.9]){
      const hits=parts.get('Buildings').rayCast([x,70.15,0],[x,70.15,60]);
      assert.equal(hits.length,2);
      assert.ok(Math.abs(hits[1].position[2]-Math.max(29,3+x+.5))<1e-4);
    }
  }finally{for(const part of parts.values())part.delete();}
});

test('Sub-layer building heights still respond to the multiplier and the fallback setting',async()=>{
  const tiny={...state,osmData:{buildings:[{id:'a',height:buildingHeight({}),polygons:[[ring]]}]}};
  const settings={...defaultModel(),width:100,terrain:false,resolution:40,roads:false,water:false,fallbackHeight:20,buildingHeight:10};
  const model=await buildModel(engine,tiny,settings);
  const roofs=model.parts.find(part=>part.name==='Buildings').mesh.v.map(v=>v[2]);
  const rise=Math.max(...roofs)-settings.base;
  const baseline=settings.fallbackHeight*.1*terrainReliefHeight(state)/state.terrainData.delta;
  assert.ok(rise>=.5 && rise<=.58 && baseline<.5);
  const bigger=await buildModel(engine,tiny,{...settings,buildingHeight:100,heightVariation:0,fallbackHeight:40});
  const top=Math.max(...bigger.parts.find(p=>p.name==='Buildings').mesh.v.map(v=>v[2]));
  assert.ok(Math.abs(top-settings.base-20*baseline)<1e-5);
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const quick=buildQuickModel(engine,tiny,settings).mesh;
  const previewTop=Math.max(...quick.t.filter((_,i)=>quick.colors[i]==='#DDA95E').flat().map(i=>quick.v[i][2]));
  const zip=await JSZip.loadAsync(await (await exportModel(model,'3mf')).blob.arrayBuffer());
  const xml=await zip.file('3D/3dmodel.model').async('string');
  const part=xml.match(/<object [^>]*name="Buildings"[^>]*>([\s\S]*?)<\/object>/)[1];
  const exportTop=Math.max(...Array.from(part.matchAll(/<vertex [^>]*z="([^"]+)"/g),m=>Number(m[1])));
  assert.ok(Math.abs(exportTop-previewTop)<1e-5);
  assert.equal(defaultModel().buildingHeight,100);
});

test('Low buildings sit above default streets in preview and printable meshes',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const low={...state,osmData:{buildings:[{id:'low',height:buildingHeight({height:'1'}),polygons:[[ring]]}],roadLines:[[[4,5],[90,5]]]}};
  const settings={...defaultModel(),width:100,terrain:false,resolution:40,water:false};
  const quick=buildQuickModel(engine,low,settings).mesh;
  const previewTop=color=>Math.max(...quick.t.filter((_,i)=>quick.colors[i]===color).flat().map(i=>quick.v[i][2]));
  const roof=previewTop('#DDA95E'), street=previewTop('#536C68');
  assert.ok(roof>street);
  const {parts}=await buildModel(engine,low,settings);
  for(const [name,top] of [['Buildings',roof],['Roads',street]]){
    assert.ok(Math.abs(Math.max(...parts.find(p=>p.name===name).mesh.v.map(v=>v[2]))-top)<1e-6);
  }
});

test('City roofs keep distinct printable heights in the preview and downloaded 3MF',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const {readPartMeshes}=await import('./read-3mf-parts.js');
  const heights=[6,24,60,400];
  const buildings=Array.from({length:48},(_,i)=>({
    ...roof('way/'+i,8+i%8*4,8+Math.floor(i/8)*4,1,1),
    height:buildingHeight(i<heights.length?{height:heights[i]}:{})
  }));
  const area={...state,wMm:240,hMm:200,renderBbox:{sw:{lat:0,lng:0},ne:{lat:.2,lng:.41}},osmData:{buildings}};
  const settings={...defaultModel(),width:240,terrain:false,roads:false,water:false,resolution:40};
  const preview=buildQuickModel(engine,area,settings).mesh;
  const parts=await readPartMeshes(await buildModel(engine,area,settings));
  const tops=vertices=>buildings.map(({polygons:[[[[x,y]]]]})=>Math.max(...vertices.filter(
    ([px,py])=>px>=x-1e-4&&px<=x+1.0001&&py>=200-y-1.0001&&py<=200-y+1e-4
  ).map(v=>v[2])));
  const colors=preview.t.filter((_,i)=>preview.colors[i]==='#DDA95E').flat().map(i=>preview.v[i]);
  const measured=tops(parts.get('Buildings').v);
  tops(colors).forEach((z,i)=>assert.ok(Math.abs(z-measured[i])<1e-5));
  // At this regional scale true heights fall below the minimum rise. Low
  // roofs are lifted to legibility, towers are compressed by the square root.
  const rise=measured.map(z=>z-settings.base);
  const typical=1.2;
  assert.ok(rise[0]>=.5&&rise[1]>rise[0]&&rise[2]>rise[1]&&rise[3]>rise[2]);
  heights.forEach((h,i)=>assert.ok(Math.abs(rise[i]-Math.max(.5,typical*Math.sqrt(h/settings.fallbackHeight)))<1e-4));
  assert.ok(rise[3]<rise[0]*10);
  const inferred=rise.slice(heights.length);
  assert.ok(inferred.every(z=>z>=typical*Math.sqrt(.5)-1e-6&&z<=typical*Math.sqrt(1.5)+1e-6));
  assert.ok(Math.max(...inferred)-Math.min(...inferred)>.2);

});

test('A raised street clears building roofs and stays printable through a courtyard',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const crossing={...state,osmData:{
    buildings:[{id:'courtyard',height:buildingHeight({height:'1'}),polygons:[[ring,hole]]}],
    roadLines:[[[4,30],[90,30]]]
  }};
  const settings={...defaultModel(),width:100,terrain:false,resolution:40,water:false,roadHeight:300};
  const preview=buildQuickModel(engine,crossing,settings).mesh;
  const parts=await readParts(engine,await buildModel(engine,crossing,settings));
  try{
    const roads=parts.get('Roads'),buildings=parts.get('Buildings');
    const hits=(solid,x)=>solid.rayCast([x,50,-1],[x,50,5]).map(hit=>hit.position[2]);
    assert.equal(hits(roads,23).length,0,'A high street must not form a shelf over the building');
    assert.equal(hits(roads,30).length,2,'The road crosses the open courtyard');
    assert.equal(hits(buildings,23).length,2);
    assert.equal(hits(buildings,30).length,0);
    const spans=preview.t.filter((_,index)=>preview.colors[index]==='#536C68').map(face=>{
      const xs=face.map(index=>preview.v[index][0]);
      return [Math.min(...xs),Math.max(...xs)];
    });
    assert.ok(spans.some(([left,right])=>left<30&&right>30));
    assert.ok(spans.every(([left,right])=>right<23||left>23));
  }finally{for(const solid of parts.values())solid.delete();}
});

test('A road crossing two roofs leaves no detached sliver in the sub-nozzle gap',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const crossing={...state,osmData:{
    buildings:[roof('a',30,20,15,20),roof('b',45.17,20,15,20)],
    roadLines:[[[5,30],[85,30]]]
  }};
  const settings={...defaultModel(),width:100,terrain:false,resolution:40,water:false};
  const preview=buildQuickModel(engine,crossing,settings).mesh;
  const parts=await readParts(engine,await buildModel(engine,crossing,settings));
  try{
    const road=parts.get('Roads'),base=parts.get('Base');
    const hits=(solid,x)=>solid.rayCast([x,50,-1],[x,50,5]).map(hit=>hit.position[2]);
    const gap=45.085;
    assert.equal(hits(road,gap).length,0);
    assert.deepEqual(hits(base,gap),[0,2],'The terrain fills the space between the roofs');
    assert.equal(hits(road,20).length,2);
    assert.equal(hits(road,75).length,2);
    const roadVertices=preview.t.filter((_,index)=>preview.colors[index]==='#536C68').flat();
    assert.ok(roadVertices.every(index=>preview.v[index][0]<45||preview.v[index][0]>45.17));
  }finally{for(const solid of parts.values())solid.delete();}
});

test('A sub-nozzle floating landmark fragment is omitted while its grounded detail and cavity survive',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const v=[],t=[];
  function shell(x,y,width,low,high,cavity=false){
    const footprint=[[x,y],[x+width,y],[x+width,y+width],[x,y+width],[x,y]];
    const solid=extrudeBuilding([footprint],low,high),offset=v.length;
    v.push(...solid.v);
    for(const face of solid.t)t.push((cavity?[...face].reverse():face).map(id=>id+offset));
  }
  shell(20,20,5,0,2);
  shell(26,21,.08,1.3,1.4);
  shell(27,21,.08,0,.4);
  shell(22,22,.08,.6,1.4,true);
  const building={...state.osmData.buildings[0],landmarkModel:{mesh:{v,t}}};
  const area={...state,osmData:{buildings:[building]}};
  const settings={...defaultModel(),width:100,terrain:false,roads:false,green:false,water:false,rivers:false,resolution:40};
  const quick=buildQuickModel(engine,area,settings);
  const result=await buildModel(engine,area,settings);
  assert.equal(quick.landmarkCount,1);
  assert.equal(result.landmarkCount,1);
  const parts=await readParts(engine,result);
  try{
    const hits=(x,y)=>parts.get('Buildings').rayCast([x,80-y,-1],[x,80-y,6]);
    assert.equal(hits(26.04,21.04).length,0);
    assert.equal(hits(27.04,21.04).length,2);
    assert.equal(hits(22.04,22.04).length,4);
    const drawn=quick.mesh.v.filter(([x])=>x>=26&&x<26.1);
    assert.equal(drawn.length,0);
  }finally{for(const solid of parts.values())solid.delete();}
});

test('Print-scale road filtering uses final print width and street adjustment',async()=>{
  const {modelInput}=await import('../src/lib/model.js');
  const {roadRecord}=await import('../src/lib/road-style.js');
  const points=[[0,35],[100,35]];
  const city={...state,wMm:200,hMm:140,renderBbox:{sw:{lat:48,lng:11},ne:{lat:48.1,lng:11.06}}};
  const withRoads={...city,osmData:{...city.osmData,roadLines:[roadRecord(points,'primary'),roadRecord(points,'residential',6),roadRecord(points,'service',4)]}};
  const normal=modelInput(withRoads,defaultModel());
  assert.equal(normal.roads.length,1);
  assert.equal(normal.narrowRoads,2);
  assert.ok(normal.roads[0].widthMm>.4);
  const wider=modelInput(withRoads,{...defaultModel(),roadWidth:200});
  assert.equal(wider.roads.length,2);
  assert.equal(wider.narrowRoads,1);
  assert.ok(wider.roads.every(road=>road.widthMm>=.4));
  const larger=modelInput(withRoads,{...defaultModel(),width:300});
  assert.equal(larger.roads.length,3);
  const block={...withRoads,renderBbox:{sw:{lat:48,lng:11},ne:{lat:48.002,lng:11.003}}};
  const streets=modelInput(block,defaultModel()).roads;
  assert.equal(streets.length,3);
  assert.ok(streets[0].widthMm>streets[1].widthMm && streets[1].widthMm>streets[2].widthMm);
  assert.equal(modelInput(block,{...defaultModel(),roadWidth:10}).roads.at(-1).widthMm,.4);
});

test('Preview and printable parts share widths and independent layer heights',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const {roadRecord,riverRecord}=await import('../src/lib/road-style.js');
  const flat={...state,osmData:{...state.osmData,
    roadLines:[roadRecord([[10,30],[50,30]],'primary','10 m')],
    waterLines:[riverRecord([[10,36],[50,36]],'canal','5 m')]}};
  const settings={...defaultModel(),width:100,resolution:40,terrain:false,buildings:false,green:true,rivers:true,
    roadWidth:200,roadHeight:200,riverWidth:100,riverHeight:50,waterHeight:150,greenHeight:100};
  const solid=await buildModel(engine,flat,settings);
  const preview=buildQuickModel(engine,flat,settings).mesh;
  const zMax=vertices=>Math.max(...vertices.map(v=>v[2]));
  const depth=vertices=>Math.max(...vertices.map(v=>v[1]))-Math.min(...vertices.map(v=>v[1]));
  const layerVertices=name=>solid.parts.find(p=>p.name===name).mesh.v;
  const roadPreview=preview.t.flatMap((t,i)=>preview.colors[i]==='#536C68'?t.map(v=>preview.v[v]):[]);
  const width=20*terrainReliefHeight(state)/state.terrainData.delta;
  const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-5,`${actual} ≠ ${expected}`);
  near(depth(layerVertices('Roads')),width);
  near(depth(roadPreview),width);
  near(depth(layerVertices('Rivers')),width/4);
  near(zMax(roadPreview),zMax(layerVertices('Roads')));
  near(zMax(layerVertices('Roads')),settings.base+.5);
  near(zMax(layerVertices('Rivers')),settings.base+.075);
  near(zMax(layerVertices('Water')),settings.base);
  near(zMax(layerVertices('Green areas')),settings.base+.15);
});

test('At print size nearby narrow roofs group across a cell edge and stay separate on a larger print',()=>{
  const roofs=[roof('a',1.60,3.2,.28,.6),roof('b',1.94,3.2,.28,.6)];
  const settings={...defaultModel(),width:100,water:false,roads:false};
  const input=(osmData,options=settings)=>modelInput({...state,osmData},options);
  const small=input({buildings:roofs});
  assert.equal(small.buildingStats.printBlocks,1);
  assert.equal(small.buildings[0].members,2);
  assert.equal(small.buildingStats.omitted,0);
  const large=input({buildings:roofs},{...settings,width:200});
  assert.deepEqual(large.buildings.map(b=>b.id).sort(),['a','b']);
  const corridor=roof('water',1.90,2,.03,2);
  assert.equal(input({buildings:roofs,waterAreas:[corridor]}).buildings.length,0);
  assert.equal(input({buildings:roofs,roadLines:[[[1.91,2],[1.91,4]]]}).buildings.length,0);
});

test('A small annex attaches only along a clear ordinary facade and an enclosed footprint is counted once',()=>{
  const house=roof('house',5,5,2,2),shed=roof('shed',7.02,5.8,.22,.4),inside=roof('inside',5.3,5.3,.16,.18);
  const input=(osmData)=>modelInput({...state,osmData},{...defaultModel(),width:100,water:false,roads:false});
  const joined=input({buildings:[house,shed,inside]});
  assert.equal(joined.buildings.length,1);
  assert.equal(joined.buildings[0].id,house.id);
  assert.ok(joined.buildings[0].footprint>4);
  assert.equal(joined.buildingStats.joinedFootprints,1);
  assert.equal(joined.buildingStats.coveredFootprints,1);
  assert.equal(joined.buildingStats.omitted,0);
  const blocked=input({buildings:[house,shed],waterAreas:[roof('canal',7,5,.02,2)]});
  assert.equal(blocked.buildings[0].footprint,4);
  assert.equal(blocked.buildingStats.joinedFootprints,0);
  assert.equal(blocked.buildingStats.omitted,1);
  assert.equal(input({buildings:[{...house,landmark:true},shed]}).buildings[0].footprint,4);
});

test('More than three thousand printable original roofs survive the actual multipart export',async()=>{
  const buildings=Array.from({length:3060},(_,i)=>roof('osm/'+i,1+(i%60)*1.5,1+Math.floor(i/60)*1.4,.64,.64));
  const source={...state,osmData:{buildings},terrainData:{cols:2,rows:2,h:[0,0,0,0],delta:0}};
  const model=await buildModel(engine,source,{...defaultModel(),width:100,resolution:40,terrain:false,roads:false,water:false});
  assert.equal(model.directBuildings,buildings.length);
  const parts=await readParts(engine,model);
  try{
    const solids=parts.get('Buildings').decompose();
    try{assert.equal(solids.length,3060);assert.ok(solids.every(s=>s.status()==='NoError'&&s.volume()>0));}
    finally{for(const s of solids)s.delete();}
  }finally{for(const p of parts.values())p.delete();}
});

test('Unmeasured roofs packed in a vector feature vary independently in the preview and serialized model',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const {readPartMeshes}=await import('./read-3mf-parts.js');
  const footprints=Array.from({length:20},(_,i)=>roof('r'+i,3+(i%5)*8,4+Math.floor(i/5)*7,3,3).polygons[0]);
  const unknown={id:'tile/group',detailSource:'vector',height:buildingHeight({}),polygons:footprints};
  const known={...unknown,id:'tile/known',height:buildingHeight({height:24}),
    polygons:[roof('a',72,12,3,3).polygons[0],roof('b',80,12,3,3).polygons[0]]};
  const map={...state,osmData:{buildings:[unknown,known]}};
  const settings={...defaultModel(),width:state.wMm,terrain:false,water:false,roads:false,resolution:40};
  const tops=(vertices)=>[...footprints,...known.polygons].map(([[[x,y]]])=>Math.max(...vertices.filter(
    ([px,py])=>px>=x-1e-5&&px<=x+3.00001&&py>=state.hMm-y-3.00001&&py<=state.hMm-y+.00001
  ).map(v=>v[2])));
  let knownHeight;
  for(const heightVariation of [100,0]){
    const config={...settings,heightVariation};
    const preview=buildQuickModel(engine,map,config).mesh;
    const viewed=tops(preview.t.flatMap((f,i)=>preview.colors[i]==='#DDA95E'?f.map(j=>preview.v[j]):[]));
    const saved=tops((await readPartMeshes(await buildModel(engine,map,config))).get('Buildings').v);
    assert.ok(saved.every((z,i)=>Math.abs(viewed[i]-z)<1e-5));
    const distinct=new Set(saved.slice(0,20).map(z=>Math.round(z*100)));
    if(heightVariation)assert.ok(distinct.size>10);
    else assert.equal(distinct.size,1);
    knownHeight??=saved[20];
    assert.equal(saved[20],knownHeight);
    assert.equal(saved[21],knownHeight);
  }
  const quick=buildQuickModel(engine,{...map,osmData:{buildings:[{...unknown,polygons:[...footprints].reverse()},known]}},settings);
  const reopened=await readPartMeshes(await buildModel(engine,map,settings));
  const reordered=tops(quick.mesh.t.flatMap((f,i)=>quick.mesh.colors[i]==='#DDA95E'?f.map(j=>quick.mesh.v[j]):[]));
  assert.ok(tops(reopened.get('Buildings').v).every((z,i)=>Math.abs(z-reordered[i])<1e-5));
});

test('Print-scale roof bands and small light wells match in quick preview and the serialized building part',async()=>{
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const courtyard=roof('perimeter',15,15,3,3);
  const slit=roof('lightwell',23,20,4,4);
  courtyard.polygons[0].push(roof('inner',15.09,15.09,2.82,2.82).polygons[0][0].reverse());
  slit.polygons[0].push(roof('slit',24,21,.18,2).polygons[0][0].reverse());
  const area={...state,osmData:{buildings:[courtyard,slit]}};
  const source=JSON.stringify(area.osmData);
  const settings={...defaultModel(),width:100,terrain:false,water:false,roads:false,resolution:40};
  const preview=buildQuickModel(engine,area,settings).mesh;
  const roofs=preview.t.filter((f,i)=>preview.colors[i]==='#DDA95E'&&f.every(j=>preview.v[j][2]>settings.base));
  function quickCover(x,y){
    return roofs.some(f=>{
      const points=f.map(i=>preview.v[i]);
      const sides=points.map(([a,b],k)=>{
        const [c,d]=points[(k+1)%3];return (c-a)*(80-y-b)-(d-b)*(x-a);
      });
      return sides.every(v=>v>=0)||sides.every(v=>v<=0);
    });
  }
  const parts=await readParts(engine,await buildModel(engine,area,settings));
  try{
    const solid=parts.get('Buildings');
    for(const [x,y,covered] of [[15.27,16.3,true],[16.4,16.6,false],[24.09,21.7,true],[14.93,16.1,false]]){
      assert.equal(quickCover(x,y),covered,'quick roof at '+x);
      assert.equal(solid.rayCast([x,80-y,-1],[x,80-y,20]).length,covered?2:0,'3MF solid at '+x);
    }
    assert.equal(solid.status(),'NoError');
    assert.equal(JSON.stringify(area.osmData),source,'2D source footprints are preserved');
  }finally{for(const part of parts.values())part.delete();}
});

test('Off-center courts keep a printable outer wall and a web between close courtyards',async()=>{
  const shell=roof('school',5,5,12,10);
  shell.polygons[0].push(roof('west',5.04,7,3,4).polygons[0][0].reverse(),
    roof('east',8.12,7,4,4).polygons[0][0].reverse());
  const settings={...defaultModel(),width:100,terrain:false,water:false,roads:false};
  const parts=await readParts(engine,await buildModel(engine,{...state,osmData:{buildings:[shell]}},settings));
  try{
    const hit=x=>parts.get('Buildings').rayCast([x,71.3,-1],[x,71.3,25]).length;
    for(const x of [5.1,5.25,8,8.15])assert.equal(hit(x),2);
    for(const x of [6.5,10,4.95])assert.equal(hit(x),0);
  }finally{for(const part of parts.values())part.delete();}
});

test('A ribbon-shaped footprint becomes a printable facade only on clear ground',()=>{
  const ribbon={...roof('fold',10,10,2,2),polygons:[[[[10,10],[11.3,10],[11.3,11.4],[11.2,11.4],
    [11.2,10.1],[10,10.1],[10,10]]]]};
  const settings={...defaultModel(),width:100,minBuildingArea:.1};
  const input=osmData=>modelInput({...state,osmData},settings);
  const fixed=input({buildings:[ribbon]});
  assert.equal(fixed.buildingStats.solidFacades,1);
  assert.equal(fixed.buildings[0].polygons[0][0].length,5);
  const blocked=input({buildings:[ribbon],waterAreas:[roof('water',9,9,4,4)]});
  assert.equal(blocked.buildings.length,0);
  assert.equal(blocked.buildingStats.unplacedRims,1);
});

test('A multipart vector row keeps its main roof and groups printable neighbors across feature boundaries',()=>{
  const large=roof('large',8,8,1,1),a=roof('a',1.6,3.2,.28,.6),b=roof('b',1.94,3.2,.28,.6);
  const row={...large,detailSource:'vector',polygons:[...large.polygons,...a.polygons]};
  const input=osmData=>modelInput({...state,osmData},{...defaultModel(),width:100});
  assert.equal(input({buildings:[row,b]}).buildingStats.groupedFootprints,2);
  assert.equal(input({buildings:[row,b],roadLines:[[[1.91,2],[1.91,4]]]}).buildings.length,1);
});

test('Short street connectors between printed streets are kept, isolated ones are not',async()=>{
  const {bridgeStreetGaps}=await import('../src/lib/model.js');
  const main=[{line:{points:[[0,0],[10,0]]},widthMm:.6},{line:{points:[[13,0],[30,0]]},widthMm:.5}];
  const connector={line:{points:[[10,0],[11.5,0],[13,0]],roadClass:'service'},widthMm:0};
  const spur={line:{points:[[10,0],[10,5]],roadClass:'service'},widthMm:0};
  const tunnel={line:{points:[[30,0],[60,0],[90,0]],underground:true},widthMm:0};
  const kept=[...main],dropped=[connector,spur,tunnel];
  bridgeStreetGaps(kept,dropped,1);
  assert.equal(kept.length,3);
  assert.equal(kept[2].line,connector.line);assert.equal(kept[2].widthMm,.5);
  assert.deepEqual(dropped,[spur,tunnel]);
  // Chains of short pieces close the gap as a whole.
  const ends=[{line:{points:[[0,0],[10,0]]},widthMm:.6},{line:{points:[[16,0],[30,0]]},widthMm:.5}];
  const chain=[[[10,0],[12,0]],[[12,0],[14,0]],[[14,0],[16,0]]].map(points=>({line:{points},widthMm:0}));
  const keptChain=[...ends],droppedChain=[...chain];
  bridgeStreetGaps(keptChain,droppedChain,1);
  assert.equal(keptChain.length,5);assert.equal(droppedChain.length,0);
  assert.ok(keptChain.slice(2).every(entry=>entry.widthMm===.5));
  // Side alleys between two parallel streets meet them mid-way and stay off.
  const streets=[{line:{points:[[0,0],[50,0]]},widthMm:.6},{line:{points:[[0,5],[50,5]]},widthMm:.6}];
  const alleys=[10,20,30].map(x=>({line:{points:[[x,0],[x,5]]},widthMm:0}));
  const loop={line:{points:[[0,0],[2,2],[0,0]]},widthMm:0};
  const keptStreets=[...streets],droppedAlleys=[...alleys,loop];
  bridgeStreetGaps(keptStreets,droppedAlleys,1);
  assert.equal(keptStreets.length,2);assert.equal(droppedAlleys.length,4);
});

test('A loaded route prints as its own colored part above the streets',async()=>{
  const route={lines:[[[.002,.001],[.005,.006],[.008,.009]]]};
  const area={...state,route,osmData:{...state.osmData,roadLines:[{points:[[5,40],[95,40]],roadClass:'primary',scale:1.45}]}};
  const settings={...defaultModel(),width:100,resolution:40,route:true,buildings:false};
  const input=modelInput(area,settings);
  assert.equal(input.route.length,1);
  assert.ok(input.route[0].widthMm>=1.2-1e-9);
  const parts=await readParts(engine,await buildModel(engine,area,settings));
  assert.ok(parts.has('Route'));
  assert.ok(parts.get('Route').volume()>0);
  const {buildQuickModel}=await import('../src/lib/quick-model.js');
  const quick=buildQuickModel(engine,area,settings,input);
  assert.equal(quick.counts?.route??quick.summary?.counts?.route,1);
  const none=modelInput(area,{...settings,route:false});
  assert.equal(none.route.length,0);
});
