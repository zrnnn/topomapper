import test from 'node:test';
import assert from 'node:assert/strict';
import polygonClipping from 'polygon-clipping';
import {boxRing} from '../src/lib/building-shapes.js';
import {createGeometry} from '../src/lib/geometry.js';
import {completeNeighborhoods} from '../src/lib/neighborhood-layout.js';
import {locationBins,inventoryBlocks} from '../src/lib/building-inventory.js';
import {coverageClearance,mappedRoofAt,roadsidePlacement} from '../src/lib/urban-blocks.js';
import {footprintArea,prepareBuildingLod} from '../src/lib/buildings.js';
import {rectangleProbe} from '../src/lib/footprint-mask.js';
import {emptyMapData} from '../src/lib/map-parser.js';

const state={wMm:20,hMm:20,shape:'rect',renderBbox:{sw:{lat:0,lng:0},ne:{lat:.18,lng:.18}},mapFeatures:{buildings:{minArea:.25}}};
const geom=createGeometry(state);
const host=(bounds,detailSource='vector')=>({id:'adjacent block',footprint:(bounds[2]-bounds[0])*(bounds[3]-bounds[1]),
  detailSource,members:8,height:{source:'fallback',metres:9},polygons:[[boxRing(...bounds)]]});
function rescue(coords,hosts=[],layers=emptyMapData(),limits={}){
  const bins=locationBins(state);
  for(const [x,y] of coords)bins.add(x,y);
  const cells=bins.values();
  const g={key:'missing',cells,count:coords.length};
  return completeNeighborhoods(state,{patches:[],missing:[g],coveredGroups:0,groups:new Map([[g.key,g]]),fine:1.25,pitch:4,minWidth:.51,geometry:geom,frame:geom.getClipPolygon()},
    {maxPatches:4,maxBlocks:4,maxPoints:60,hosts,isClear:coverageClearance(state,hosts,layers),
      roofAt:mappedRoofAt(state,hosts),roadside:roadsidePlacement(state,hosts,layers),osmAnchors:new Map(cells.map(c=>[c[0],c])),...limits});
}

test('A nearby mapped group gains a connected printable wing; source geometry and the verified join survive model simplification',()=>{
  const b=host([4,4,6,6]);
  const out=rescue([[6.35,5]],[b]);
  assert.equal(out.mergedGroups,1);assert.equal(out.patches.length,0);assert.equal(out.unplacedGroups,0);
  const newBlock=out.replacements.get(b);
  assert.equal(newBlock.polygons.length,1);assert.equal(newBlock.polygons[0].length,1);
  assert.ok(newBlock.footprint>b.footprint+.1);assert.equal(b.footprint,4);
  assert.deepEqual(newBlock.mappedPolygons,b.polygons);
  assert.deepEqual(prepareBuildingLod([newBlock],{tolerance:.35}).buildings[0].polygons,newBlock.polygons);
  assert.equal(out.resolutions[0].target,b.id);
});

test('A narrow water channel blocks a join even when both roofs have room',()=>{
  const b=host([4,4,6,6]),water=host([6.07,4,6.16,6]);
  const layers={...emptyMapData(),waterAreas:[water]};
  const out=rescue([[6.65,5]],[b],layers);
  assert.equal(out.mergedGroups,0);assert.equal(out.recoveredGroups,1);
  assert.deepEqual(polygonClipping.intersection(out.patches[0].polygons,water.polygons),[]);
});

test('A displaced roadside symbol stays on its observed side and never crosses another road, courtyard, or river',()=>{
  const layers={...emptyMapData(),roadLines:[{roadClass:'primary',points:[[10,1],[10,19]]}]};
  const out=rescue([[10.1,10]],[],layers);
  assert.equal(out.roadsideGroups,1);assert.ok(out.patches[0].polygons[0][0].every(([x])=>x>10.29));
  assert.equal(rescue([[10,10]],[],layers).unplacedGroups,1);
  assert.deepEqual(roadsidePlacement(state,[],{...layers,waterLines:[{points:[[10.3,9],[10.3,11]],waterway:'river'}]})(10.1,10,.51),[]);
  assert.deepEqual(roadsidePlacement(state,[],{...layers,roadLines:[...layers.roadLines,{roadClass:'primary',points:[[10.3,9],[10.3,11]]}]})(10.1,10,.51),[]);
  const courtyard=host([9.8,9,11.5,11],'osm');courtyard.polygons[0].push(boxRing(10,9.2,11.3,10.8));
  assert.equal(rescue([[10.1,10]],[courtyard],layers).unplacedGroups,1);
});

test('Unsuitable mapped sites stay unplaced, and a real individual building is never used as a merge host',()=>{
  const water=host([3,3,7,7]);assert.equal(rescue([[5,5],[5.1,5.2]],[],{...emptyMapData(),waterAreas:[water]}).unplacedGroups,1);
  const tower={...host([4,4,6,6],'osm'),landmark:true};
  const out=rescue([[6.6,5]],[tower]);
  assert.equal(out.replacements.size,0);assert.equal(out.recoveredGroups,1);
});

test('Alternate bin anchors are actual observations and survive a cache merge without counting extra houses',()=>{
  const points=[[.05,.1],[.62,.08],[.13,.62],[.69,.69]];
  const a=locationBins(state),b=locationBins(state);
  for(const p of points.slice(0,2))a.add(...p);
  for(const p of points.slice(2))b.add(...p);
  const merged=locationBins(state);for(const c of [...a.values(),...b.values()])merged.merge(c);
  const bin=merged.values()[0];assert.equal(bin[1],4);assert.deepEqual(bin[6],points.flat());
  const legacy=locationBins(state);legacy.merge(bin.slice(0,6));assert.equal(legacy.values()[0][1],4);
});

test('The indexed rectangle test agrees with an independent polygon intersection across concavities, holes and rotations',()=>{
  const land=[[boxRing(3,3,15,15),boxRing(6,6,12,12)]];
  const circle=Array.from({length:200},(_,i)=>[9+2*Math.cos(i*Math.PI/100),9+2*Math.sin(i*Math.PI/100)]);
  land.push([[...circle,circle[0]]]);
  let n=23;const rand=()=>((n=(n*48271)%2147483647)/2147483647);
  for(let i=0;i<200;i++){
    const x=rand()*20,y=rand()*20,angle=rand()*Math.PI,w=.1+rand()*3,h=.1+rand();
    const r=boxRing(-w,-h,w,h).map(([a,b])=>[x+a*Math.cos(angle)-b*Math.sin(angle),y+b*Math.cos(angle)+a*Math.sin(angle)]);
    assert.equal(rectangleProbe(r)(land),polygonClipping.intersection([[r]],land).length>0);
  }
});

test('Infill spends spare geometry on other observed clusters while respecting both the vertex and shape limits',()=>{
  const bins=locationBins(state);
  for(let x=1;x<19;x+=1.1)for(let y=1;y<19;y+=1.1){bins.add(x,y);bins.add(x+.01,y+.01);}
  const cells=bins.values(),base={maxPatches:15,isClear:()=>true,osmAnchors:new Map(cells.map(c=>[c[0],c]))};
  const output=inventoryBlocks(state,{cells,observed:cells.reduce((n,c)=>n+c[1],0)},{...base,maxBlocks:25,maxPoints:145,infill:true});
  assert.ok(output.infillBlocks+output.infillExtensions>0);
  assert.ok(output.patches.length<=25);
  assert.ok(output.patches.reduce((s,b)=>s+b.polygons[0][0].length,0)<=145);
  for(const b of output.patches)assert.ok(footprintArea(b.polygons[0])>=.25);
});
