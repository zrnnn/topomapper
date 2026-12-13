import test from 'node:test';
import assert from 'node:assert/strict';
import {buildingRiseMm,neighborhoodHeights} from '../src/lib/estimated-height.js';
import {buildingUse,parseBuildings} from '../src/lib/buildings.js';
import {aggregateBuildingBlocks} from '../src/lib/print-detail.js';
import {boxRing,smallBuildingGroups} from '../src/lib/building-shapes.js';

const building={id:'way/1234',polygons:[[boxRing(1,2,11,17)]],footprint:150};
const rise=(b)=>buildingRiseMm(b,1,9,0);

test('Missing heights depend on stable identity, footprint and building use, within 50–150%',()=>{
  const values=new Set();
  for(let i=0;i<200;i++){
    const b={...building,id:'way/'+i};
    assert.equal(rise(b),rise({...b}));
    values.add(rise(b));
    for(const footprint of [.01,150,1e8])for(const buildingUse of ['garage','hotel',undefined]){
      const ratio=rise({...b,footprint,buildingUse})/9;
      assert.ok(ratio>=.5 && ratio<=1.5);
    }
  }
  assert.equal(values.size,200);
  assert.ok(rise({...building,footprint:40})<rise({...building,footprint:400}));
  assert.ok(rise({...building,buildingUse:'shed'})<rise({...building,buildingUse:'apartments'}));
  assert.equal(rise({...building,id:'tile/123',osmRef:building.id}),rise(building));
  assert.equal(rise({...building,members:10,footprint:1500}),rise(building));
  const anonymous={...building,id:null,footprint:undefined};
  const enlarged={...anonymous,polygons:[[boxRing(2,4,22,34)]]};
  assert.equal(buildingRiseMm(enlarged,.5,9,0),2*rise(anonymous));
});

test('City print floors preserve visible height variation, while known heights and levels keep their original rise',()=>{
  const types=['height','levels','tile','nyc-roof','model','block',undefined];
  for(const source of types){
    const b={...building,height:{source,metres:9}};
    assert.equal(buildingRiseMm(b,1,75,.75),9);
    // Far below print scale a known height is lifted to legibility by the
    // square root of its ratio to a typical building, not clamped to the floor.
    assert.ok(Math.abs(buildingRiseMm(b,200,1,.75)-1.2*Math.sqrt(9))<1e-9);
  }
  for(const source of ['fallback','urban']){
    const heights=Array.from({length:80},(_,i)=>buildingRiseMm(
      {...building,id:source+'/'+i,detailSource:'census',height:{source,metres:9}},200,9,.75));
    assert.ok(heights.every(h=>h>=1.2*Math.sqrt(.5)-1e-9 && h<=1.2*Math.sqrt(1.5)+1e-9));
    assert.ok(Math.max(...heights)-Math.min(...heights)>.2);
  }
  const osm={type:'way',id:1,tags:{building:'yes','building:use':'garage'},
    geometry:building.polygons[0][0].map(([lon,lat])=>({lon,lat}))};
  assert.equal(parseBuildings([osm],(lat,lon)=>[lon,lat])[0].buildingUse,'garage');
  assert.deepEqual(buildingUse({class:'building',subclass:'office'}),{buildingUse:'office'});
});

test('Both city grouping paths retain supplied roof heights and recognize all-unknown groups',()=>{
  function grouped(heights){
    const g=smallBuildingGroups({pitch:10,minWidth:.2,minArea:.2,
      tileBounds:{minX:0,minY:0,maxX:10,maxY:10},shape:{isInShape:()=>true},id:'tile'});
    const records=heights.map((height,i)=>{
      const x=.45*i,ring=boxRing(x,0,x+.35,.8);
      g.add(ring,.28,height,{minX:x,minY:0,maxX:x+.35,maxY:.8});
      return {id:String(i),footprint:.28,polygons:[[ring]],height:height==null?
        {metres:9,source:'fallback'}:{metres:height,source:'tile'}};
    });
    const options={blockSize:2,minDimension:.5};
    const result=aggregateBuildingBlocks(records,options)[0];
    assert.equal(result.id,aggregateBuildingBlocks(records.reverse(),options)[0].id);
    return [result,g.buildings()[0]];
  }
  for(const b of grouped([null,null,null]))assert.equal(b.height.source,'fallback');
  for(const known of [9,18])for(const b of grouped([null,known,null])){
    assert.equal(b.height.source,'block');
    assert.ok(Math.abs(b.height.metres-known)<1e-10);
  }
});

test('Local roof medians guide estimates without letting a landmark or one outlier set the neighborhood',()=>{
  const mapped=(x,y,metres)=>({polygons:[[boxRing(x,y,x+2,y+2)]],height:{metres,source:'height'}});
  const houses=[0,5,10,15].map(x=>mapped(10+x,15,4));
  const offices=[0,5,10,15].map(x=>mapped(610+x,15,24));
  const records=[...houses,...offices,mapped(25,25,270),
    {...mapped(20,25,800),landmark:true},{...mapped(20,20,900),height:{metres:900,source:'fallback'}}];
  const nearby=neighborhoodHeights(records,1);
  assert.ok(nearby(20,18,9)<-.9);
  assert.ok(nearby(620,18,9)>.9);
  assert.equal(nearby(320,400,9),0);
  assert.equal(neighborhoodHeights([records.at(-1)],1),undefined);
  assert.ok(neighborhoodHeights([mapped(20,18,300)],1)(20,18,9)<.25);
  assert.equal(neighborhoodHeights(records.reverse(),1)(20,18,9),nearby(20,18,9));
  const estimate=(x,variation)=>buildingRiseMm({...building,polygons:[[boxRing(x,14,x+10,29)]]},1,9,0,{nearby,variation});
  assert.ok(estimate(610,100)>estimate(10,100));
  assert.equal(estimate(610,0),9);
  assert.equal(estimate(10,50),(9+estimate(10,100))/2);
});

test('Legible heights lift low roofs, compress towers and leave city scale unchanged',async()=>{
  const {legibleRiseMm}=await import('../src/lib/estimated-height.js');
  // City scale: a typical building is already legible.
  assert.equal(legibleRiseMm(30,3),30);
  // Regional scale (50 m/mm): 9 m house, 300 m tower.
  const typical=9/50;
  assert.ok(Math.abs(legibleRiseMm(typical,typical)-1.2)<1e-9);
  const tower=legibleRiseMm(300/50,typical);
  assert.ok(tower<1.2*Math.sqrt(300/9)+1e-9&&tower>=300/50);
  assert.ok(tower<10);
});

test('Legible lift has no jump where typical buildings reach the legible height',async()=>{
  const {legibleRiseMm,LEGIBLE_TYPICAL_MM}=await import('../src/lib/estimated-height.js');
  const below=legibleRiseMm(.6,LEGIBLE_TYPICAL_MM-1e-6),at=legibleRiseMm(.6,LEGIBLE_TYPICAL_MM);
  assert.ok(Math.abs(below-at)<1e-3);
  let last=0;for(let t=.05;t<20;t+=.05){const v=legibleRiseMm(t,.5);assert.ok(v>=last&&v>=t);last=v;}
});
