import test from 'node:test';
import assert from 'node:assert/strict';
import {sheetDrawing,areaOutside,lineOutside} from '../src/lib/tiled-drawing.js';
import {clipBuildings} from '../src/lib/buildings.js';
import {createGeometry} from '../src/lib/geometry.js';
import {layoutTiles} from '../src/lib/print-layout.js';

// Deterministic pseudo-random values keep failures reproducible.
function random(seed){return ()=>((seed=Math.imul(seed^seed>>>15,0x2c1b3c6d)+0x6d2b79f5|0)>>>0)/4294967296;}

function syntheticDrawing(next,width,height,count){
  const ring=()=>{
    // Snap some vertices onto the 4x4 sheet lines so edge contacts are covered.
    const snap=(v,span)=>next()<.2?Math.round(v/(span/4))*(span/4):v;
    const cx=next()*width,cy=next()*height,r=.5+next()*8;
    return [[cx-r,cy-r],[cx+r,cy-r],[cx+r*next(),cy+r],[cx-r,cy+r*next()]].map(([x,y])=>[snap(x,width),snap(y,height)]);
  };
  const line=()=>{
    const x=next()*width,y=next()*height,points=[[x,y]];
    for(let i=0;i<4;i++){const [u,v]=points.at(-1);points.push([u+(next()-.5)*20,v+(next()-.5)*20]);}
    if(next()<.2){const edge=Math.round(next()*4)*width/4;for(const p of points)p[0]=edge;}
    return {points};
  };
  const areas=()=>Array.from({length:count},()=>({polygons:[[ring()]]}));
  const lines=()=>Array.from({length:count},line);
  return {frame:[[0,0],[width,0],[width,height],[0,height]],green:areas(),water:areas(),buildings:areas(),
    roads:lines(),rivers:lines(),riversOutsideWater:lines(),contours:[lines()],contoursOutsideWater:[lines()],labels:[]};
}

test('Sheet bounding-box rejection matches clipping every record',()=>{
  const next=random(7),drawing=syntheticDrawing(next,200,160,150);
  const {clipPolylineToPolygon}=createGeometry({});
  for(const tile of layoutTiles(200,160,{columns:4,rows:4,bed:50})){
    const sheet=sheetDrawing(drawing,tile),box=[[tile.x,tile.y],[tile.right,tile.y],[tile.right,tile.bottom],[tile.x,tile.bottom]];
    for(const key of ['green','water','buildings']){
      assert.deepEqual(sheet[key].map(r=>r.polygons),clipBuildings(drawing[key],box).map(r=>r.polygons));
    }
    for(const key of ['roads','rivers','riversOutsideWater']){
      assert.deepEqual(sheet[key].map(r=>r.points),drawing[key].flatMap(r=>clipPolylineToPolygon(r.points,box)));
    }
  }
});

test('Edge contact rejects areas but keeps polylines for the inclusive clipper',()=>{
  const tile={x:0,y:0,right:10,bottom:10};
  assert.equal(areaOutside({polygons:[[[[10,0],[12,0],[12,5],[10,5]]]]},tile),true);
  assert.equal(areaOutside({polygons:[[[[9,0],[12,0],[12,5],[9,5]]]]},tile),false);
  assert.equal(areaOutside({polygons:[]},tile),false);
  assert.equal(lineOutside([[10,0],[10,5]],tile),false);
  assert.equal(lineOutside([[10.1,0],[11,5]],tile),true);
});
