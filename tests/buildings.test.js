import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {buildingHeight,parseBuildings,clipBuildings,buildingPath,prepareBuildingLod,coastlineAreas,hasRoofCore} from '../src/lib/buildings.js';
import {extrudeBuilding,buildBuildingMeshes} from '../src/lib/building-mesh.js';
import {create3mf} from '../src/lib/three-mf.js';
import {DESIGN_PRESETS,applyDesignPreset} from '../src/lib/presets.js';
import {createGeometry} from '../src/lib/geometry.js';

const square=[[0,0],[10,0],[10,10],[0,10],[0,0]],hole=[[3,3],[3,7],[7,7],[7,3],[3,3]];
const way=(id,ring,tags={building:'yes'})=>({type:'way',id,tags,geometry:ring.map(([lon,lat])=>({lat,lon}))});
const project=(lat,lon)=>[lon,lat];

test('A diagonal L-shaped roof keeps its printable wings in either winding',()=>{
  const roof=[[0,0],[.4,1.45],[.11,1.53],[-.21,.37],[-.88,.56],[-.96,.27],[0,0]];
  assert.ok(hasRoofCore([roof],.2));
  assert.ok(hasRoofCore([roof.toReversed()],.2));
  const slit=[[0,0],[2,0],[2,.06],[.06,.06],[.06,2],[0,2],[0,0]];
  assert.equal(hasRoofCore([slit],.2),false);
  const court=[[.05,.05],[.05,9.95],[9.95,9.95],[9.95,.05],[.05,.05]];
  assert.equal(hasRoofCore([square,court],.2),false);
});

function checkSolid(mesh) {
  const edges=new Map();let volume=0;
  for(const t of mesh.t) {
    const [a,b,c]=t.map(i=>mesh.v[i]);
    assert.ok(a.concat(b,c).every(Number.isFinite));
    const ab=b.map((v,i)=>v-a[i]),ac=c.map((v,i)=>v-a[i]);
    assert.ok(Math.hypot(ab[1]*ac[2]-ab[2]*ac[1],ab[2]*ac[0]-ab[0]*ac[2],ab[0]*ac[1]-ab[1]*ac[0])>1e-10);
    volume+=(a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]))/6;
    for(let i=0;i<3;i++) {const u=t[i],v=t[(i+1)%3],key=[Math.min(u,v),Math.max(u,v)].join(',');const e=edges.get(key)||[0,0];e[0]++;e[1]+=u<v?1:-1;edges.set(key,e);}
  }
  for(const e of edges.values()) assert.deepEqual(e,[2,0]);
  assert.ok(volume>0);return volume;
}
test('Building heights use measured metres/feet, levels, then an explicit fallback',()=>{
  assert.equal(buildingHeight({height:'12 m'}).metres,12);
  assert.ok(Math.abs(buildingHeight({height:'30 ft'}).metres-9.144)<1e-8);
  assert.deepEqual(buildingHeight({'building:levels':'3'}),{metres:9,estimated:true,source:'levels'});
  assert.equal(buildingHeight({height:'unknown','building:levels':'-2'}).source,'fallback');
  assert.equal(buildingHeight({height:'999999'}).metres,9);
});
test('Parser preserves courtyard holes and suppresses duplicate member ways',()=>{
  const outer=way(1,square),inner=way(2,hole);
  const relation={type:'relation',id:3,tags:{building:'yes'},members:[{type:'way',ref:1,role:'outer',geometry:outer.geometry},{type:'way',ref:2,role:'inner',geometry:inner.geometry}]};
  const result=parseBuildings([outer,inner,relation],project);
  assert.equal(result.length,1);assert.equal(result[0].polygons[0].length,2);
  assert.equal((buildingPath(result[0]).match(/M /g)||[]).length,2);
});
test('Parser joins reversed relation fragments and ignores incomplete/no buildings',()=>{
  const relation={type:'relation',id:7,tags:{building:'yes'},members:[{role:'outer',geometry:way(1,square.slice(0,3)).geometry},{role:'outer',geometry:way(2,square.slice(2).reverse()).geometry}]};
  assert.equal(parseBuildings([relation],project).length,1);
  assert.equal(parseBuildings([way(1,square.slice(0,3)),way(2,square,{building:'no'})],project).length,0);
});
test('Building clipping retains holes and splits disconnected concave intersections',()=>{
  const building={id:'test',polygons:[[square,hole]]};
  const clipped=clipBuildings([building],[[1,1],[9,1],[9,9],[1,9]]);
  assert.equal(clipped[0].polygons[0].length,2);
  for(const p of clipped[0].polygons.flat(2)) assert.ok(p[0]>=1&&p[0]<=9&&p[1]>=1&&p[1]<=9);
  const u=[[0,0],[10,0],[10,10],[7,10],[7,3],[3,3],[3,10],[0,10],[0,0]];
  const split=clipBuildings([{polygons:[[u]]}],[[0,5],[10,5],[10,10],[0,10]]);
  assert.equal(split[0].polygons.length,2);
});
test('Interior rings keep their courtyard and features crossing a curved frame still clip',()=>{
  const {getClipPolygon}=createGeometry({wMm:24,hMm:24,shape:'circle'});
  const interior=square.map(([x,y])=>[x+7,y+7]);
  const courtyard=hole.map(([x,y])=>[x+7,y+7]);
  const edge=square.map(([x,y])=>[x-5,y+7]);
  const outlines=clipBuildings([
    {id:'interior',polygons:[[interior,courtyard]]},
    {id:'edge',polygons:[[edge]]}
  ],getClipPolygon());
  assert.equal(outlines[0].polygons[0].length,2);
  assert.deepEqual(outlines[0].polygons[0],[interior,courtyard]);
  assert.ok(outlines[1].polygons[0][0].length>5,'The crossing acquires vertices along the curved frame');
  for(const [x,y] of outlines[1].polygons.flat(2))assert.ok(Math.hypot(x-12,y-12)<=12+1e-8);
});
for(const [name,polygon,area] of [['rectangle',[square],100],['courtyard',[square,hole],84],['concave',[[[0,0],[10,0],[10,3],[3,3],[3,10],[0,10],[0,0]]],51]]) {
  test(`${name}: extruded building has outward, closed walls and correct volume`,()=>{
    assert.ok(Math.abs(checkSolid(extrudeBuilding(polygon,0,5))-area*5)<1e-6);
  });
}
test('Height scale and fallback control raised solids, and invalid settings fail safely',()=>{
  const state={wMm:100,hMm:100,terrainData:{rows:2,cols:2,h:[0,0,0,0],delta:0},renderBbox:{sw:{lat:0,lng:0},ne:{lat:.001,lng:.001}}};
  const building={polygons:[[square]],name:'Test',height:buildingHeight({})};
  const options={targetHeight:10,resolution:40,buildingScale:1,fallbackHeight:12};
  const a=buildBuildingMeshes(state,[building],options)[0].mesh;
  const b=buildBuildingMeshes(state,[building],{...options,buildingScale:2})[0].mesh;
  assert.ok(Math.max(...b.v.map(v=>v[2]))>Math.max(...a.v.map(v=>v[2])));
  checkSolid(a);checkSolid(b);
  assert.throws(()=>buildBuildingMeshes(state,[building],{...options,buildingScale:NaN}));
});
test('3MF packages terrain/buildings as one assembly and escapes object names',async()=>{
  const blob=await create3mf([{name:'Terrain',mesh:extrudeBuilding([square],0,2)},{name:'A & "B"',mesh:extrudeBuilding([square,hole],0,5)}]);
  const zip=await JSZip.loadAsync(await blob.arrayBuffer());
  const xml=await zip.file('3D/3dmodel.model').async('string');
  assert.match(xml,/unit="millimeter"/);assert.match(xml,/A &amp; &quot;B&quot;/);
  assert.equal((xml.match(/<component objectid=/g)||[]).length,2);
  assert.match(xml,/<build><item objectid="3" transform="1 0 0 0 1 0 0 0 1 145 145 0"\/><\/build>/);
  assert.ok(zip.file('_rels/.rels'));assert.ok(zip.file('[Content_Types].xml'));
});
test('Purpose-based presets reset layer visibility and disable bold contours',()=>{
  const state={theme:{},contour:{},png:{},mapFeatures:{buildings:{},roads:{},waterAreas:{},rivers:{},greenAreas:{},labels:{background:{}}}};
  for(const key of Object.keys(DESIGN_PRESETS)) {
    applyDesignPreset(state,key);assert.equal(state.contour.emphasisEvery,0);assert.ok(state.contour.width<=.12);assert.ok(state.layerOrder.includes('buildings'));
  }
  applyDesignPreset(state,'buildings');assert.equal(state.mapFeatures.buildings.enabled,true);assert.equal(state.contour.enabled,false);
  applyDesignPreset(state,'topographic');assert.equal(state.contour.enabled,true);assert.equal(state.contour.width,.12);
});
test('Building level-of-detail removes sub-millimetre footprints and keeps largest first',()=>{
  const buildings=[{id:'large',polygons:[[square]]},{id:'tiny',polygons:[[[0,0],[.2,0],[.2,.2],[0,.2],[0,0]]]},{id:'middle',polygons:[[[0,0],[2,0],[2,2],[0,2],[0,0]]]}];
  const lod=prepareBuildingLod(buildings,{minArea:.5,maxBuildings:1});
  assert.deepEqual(lod.buildings.map(b=>b.id),['large']);assert.deepEqual([lod.stats.original,lod.stats.shown,lod.stats.omitted],[3,1,2]);
});
test('3D footprint filtering requires both printable dimensions',()=>{
  const thin={id:'thin',polygons:[[[[0,0],[3,0],[3,.19],[0,.19],[0,0]]]]};
  const printable={id:'printable',polygons:[[[[0,0],[3,0],[3,.2],[0,.2],[0,0]]]]};
  assert.deepEqual(prepareBuildingLod([thin,printable],{minArea:0,minDimension:.2,tolerance:0}).buildings.map(b=>b.id),['printable']);
});
test('Directed coastline creates coastal water and closed islands cut holes',()=>{
  const frame=[[0,0],[10,0],[10,10],[0,10]];
  const coast=coastlineAreas([[[0,5],[10,5]]],frame);assert.equal(coast.length,1);assert.ok(coast[0].polygons[0][0].length>=4);
  const island=coastlineAreas([[[3,3],[3,7],[7,7],[7,3],[3,3]]],frame);assert.equal(island[0].polygons[0].length,2);
});

test('A dense 150,000-vertex footprint fits the print dimension check and simplifies to a small ring',()=>{
  const edge=Array.from({length:150000},(_,i)=>[i/15000,0]);
  const ring=edge.concat([[10,0],[10,10],[0,10],[0,0]]);
  const result=prepareBuildingLod([{polygons:[[ring]]}],{minDimension:.2,tolerance:.08});
  assert.equal(result.stats.shown,1);
  assert.equal(result.stats.originalPoints,ring.length);
  assert.ok(result.stats.points<=6);
});

test('A self-crossing city footprint is repaired into closed printable pieces',()=>{
  const polygon=[[[1,1],[5,5],[1,5],[5,1],[1,1]]];
  const frame={wMm:100,hMm:100,renderBbox:{sw:{lat:49,lng:11},ne:{lat:49.1,lng:11.1}},
    terrainData:{rows:2,cols:2,delta:0,h:[0,0,0,0]}};
  const meshes=buildBuildingMeshes(frame,[{name:'City footprint',height:buildingHeight({}),polygons:[polygon]}]);
  assert.equal(meshes.length,2);
  for(const part of meshes)checkSolid(part.mesh);
});

test('A footprint that collapses at mesh precision leaves adjacent buildings printable',()=>{
  const collapsed=[[[60,20],[60+.0000001,20],[60+.0000001,30],[60,30],[60,20]]];
  const frame={wMm:100,hMm:100,renderBbox:{sw:{lat:49,lng:11},ne:{lat:49.1,lng:11.1}},
    terrainData:{rows:2,cols:2,delta:0,h:[0,0,0,0]}};
  const issues={repaired:0,skipped:0};
  const healthy={id:'kept',height:buildingHeight({}),polygons:[[square,hole]]};
  const meshes=buildBuildingMeshes(frame,[{id:'bad',height:buildingHeight({}),polygons:[collapsed]},healthy],{issues});
  assert.equal(meshes.length,1);
  assert.equal(meshes[0].record.id,healthy.id);
  assert.deepEqual(issues,{repaired:0,skipped:1});
  checkSolid(meshes[0].mesh);
});

test('Rectangle clips retain canonical winding in both directions and omit edge-only contacts',()=>{
  const clip=[[2,2],[8,2],[8,12],[2,12]];
  for(const ring of [square,square.toReversed(),[[10,0],[10,10],[0,10],[0,0]]]){
    assert.deepEqual(clipBuildings([{polygons:[[ring]]}],clip)[0].polygons,
      [[[[2,2],[8,2],[8,10],[2,10],[2,2]]]]);
  }
  assert.deepEqual(clipBuildings([{polygons:[[square]]}],[[10,0],[12,0],[12,6],[10,6]]),[]);
  const trapezoid=[[1,1],[9,1],[8,8],[2,8],[1,1]];
  assert.deepEqual(clipBuildings([{polygons:[[trapezoid]]}],square.slice(0,4))[0].polygons,[[trapezoid]]);
});

test('Mapped rectangular roofs are closed solids at their original ridge height; courtyards keep their opening',()=>{
  const state={wMm:100,hMm:100,terrainData:{rows:2,cols:2,h:[0,0,0,0],delta:0},renderBbox:{sw:{lat:0,lng:0},ne:{lat:.001,lng:.001}}};
  const ring=[[10,20],[26,20],[26,26],[10,26],[10,20]],roof={height:buildingHeight({height:'14'}),polygons:[[ring]]};
  const options={targetHeight:0,resolution:40,buildingScale:1,fallbackHeight:9};
  const build=b=>buildBuildingMeshes(state,[b],options)[0].mesh;
  const plain=build(roof),ridge=Math.max(...plain.v.map(v=>v[2])),volume=checkSolid(plain);
  for(const roofShape of ['gabled','hipped','pyramidal']){
    const shaped=build({...roof,roofShape,roofHeightM:3.2});
    assert.ok(checkSolid(shaped)<volume);
    assert.equal(Math.max(...shaped.v.map(v=>v[2])),ridge);
    assert.equal(new Set(shaped.v.map(v=>v[2])).size,3);
  }
  const courtyard={...roof,polygons:[[ring,[[12,21],[12,24],[23,24],[23,21],[12,21]]]]};
  assert.deepEqual(build({...courtyard,roofShape:'hipped'}),build(courtyard));
});

test('A full 300 mm map has a centered reference plate with brim clearance in both axes',async()=>{
  const ring=[[0,0],[300,0],[300,300],[0,300],[0,0]];
  const file=await create3mf([{name:'Terrain',mesh:extrudeBuilding([ring],0,2)}]);
  const zip=await JSZip.loadAsync(await file.arrayBuffer());
  const config=JSON.parse(await zip.file('Metadata/project_settings.config').async('string'));
  assert.deepEqual(config.printable_area,['0x0','316x0','316x316','0x316']);
  assert.match(await zip.file('3D/3dmodel.model').async('string'),/<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 8 8 0"\/>/);
});
