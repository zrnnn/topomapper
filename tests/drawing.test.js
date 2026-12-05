import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareDrawing} from '../src/lib/drawing.js';
import {renderReliefPixels} from '../src/lib/relief-raster.js';
import {createGeometry} from '../src/lib/geometry.js';

const ring=(x,y,X,Y)=>[[x,y],[X,y],[X,Y],[x,Y],[x,y]];
const state={wMm:100,hMm:100,shape:'rect',outputMode:'2d',
  renderBbox:{sw:{lat:52,lng:13},ne:{lat:52.02,lng:13.02}},
  contour:{density:12,smooth:0},minBuildingArea:.02};

test('Batched contour extraction preserves saddle connectivity and accepts a level at a cell maximum',()=>{
  const {getContourSegmentGroups}=createGeometry({...state,terrainData:{cols:2,rows:2,h:[0,2,2,0],delta:2}});
  const cells=getContourSegmentGroups([0,1,2],100,100);
  assert.deepEqual(cells[0],[]);
  assert.deepEqual(cells[1],[[[50,0],[100,50]],[[50,100],[0,50]]]);
  assert.equal(cells[2].length,2);
});

test('2D preparation preserves thousands of printable outlines and does not apply the 3D nozzle width',async()=>{
  const buildings=Array.from({length:2700},(_,i)=>{
    const x=1+(i%60)*1.5,y=1+Math.floor(i/60)*2;
    return {id:String(i),polygons:[[ring(x,y,x+.25,y+.3)]]};
  });
  const drawing=await prepareDrawing({...state,osmData:{buildings}});
  assert.equal(drawing.buildings.length,2700);
  assert.equal(drawing.buildingStats.omitted,0);
  assert.ok(drawing.buildings[0].path.includes('Z'));
});

test('The prepared drawing clips lines and labels once and preserves water holes',async()=>{
  const drawing=await prepareDrawing({...state,osmData:{
    waterAreas:[{polygons:[[ring(-20,25,90,90),ring(40,40,60,55).reverse()]]}],
    roadLines:[{points:[[-25,15],[115,15]],roadClass:'primary',scale:1.6}],
    labels:[{lat:52.01,lon:13.01,name:'München & Ufer'},{lat:51,lon:13,name:'Outside'}]
  }});
  assert.deepEqual(drawing.roads[0].points,[[0,15],[100,15]]);
  assert.equal(drawing.roads[0].roadClass,'primary');
  assert.equal(drawing.roads[0].scale,1.6);
  assert.equal(drawing.water[0].polygons[0].length,2);
  assert.deepEqual(drawing.labels.map(place=>place.name),['München & Ufer']);
});

test('2D river paths cross dry islands but avoid repeating filled water and its shoreline',async()=>{
  const drawing=await prepareDrawing({...state,osmData:{
    waterAreas:[{polygons:[[ring(20,25,80,75),ring(40,40,60,55).reverse()]]}],
    waterLines:[{points:[[5,48],[95,48]]},{points:[[10,25],[90,25]]}]
  }});
  assert.deepEqual(drawing.riversOutsideWater.map(line=>line.path),[
    'M 5.00 48.00 L 20.00 48.00','M 40.00 48.00 L 60.00 48.00','M 80.00 48.00 L 95.00 48.00',
    'M 10.00 25.00 L 20.00 25.00','M 80.00 25.00 L 90.00 25.00'
  ]);
  assert.deepEqual(drawing.rivers.map(line=>line.points),[[[5,48],[95,48]],[[10,25],[90,25]]]);
});

test('2D land contours stop at lake shores and continue on dry islands',async()=>{
  const drawing=await prepareDrawing({...state,contour:{enabled:true,density:10,smooth:0},
    terrainData:{cols:2,rows:2,h:[0,100,0,100],delta:100},osmData:{
      waterAreas:[{polygons:[[ring(22,20,78,80),ring(38,40,62,60).reverse()]]}]
    }});
  const throughIsland=drawing.contoursOutsideWater.find(group=>group.some(line=>line.points[0][0]===50));
  assert.ok(throughIsland);
  assert.deepEqual(throughIsland.map(line=>line.points),[
    [[50,0],[50,20]],[[50,40],[50,60]],[[50,80],[50,100]]
  ]);
  assert.ok(drawing.contours.flat().some(line=>line.points[0][0]===50&&line.points.length===2));
});

test('Relief fallback can yield for cancellation and shades flat terrain at the requested opacity',async()=>{
  const options={...state,terrainData:{min:0,delta:0,h:[0,0,0,0],rows:2,cols:2},png:{scheme:'terra',reliefStrength:0}};
  const image=await renderReliefPixels(options,{width:20,height:30,alpha:127});
  assert.equal(image.length,2400);
  assert.deepEqual([...image.slice(0,4)],[31,78,95,127]);
  await assert.rejects(renderReliefPixels(options,{width:20,height:30,alpha:127,pause(){throw new DOMException('Cancelled','AbortError');}}),{name:'AbortError'});
});

test('Joining two tile fragments preserves a courtyard, independent adjacent houses and the original data',async()=>{
  const roof=(id,box,tileRoofKey)=>({id,polygons:[[box]],tileRoofKey});
  const west=[[5,5],[20,5],[20,10],[15,10],[15,15],[20,15],[20,20],[5,20],[5,5]];
  const east=[[20,5],[35,5],[35,20],[20,20],[20,15],[25,15],[25,10],[20,10],[20,5]];
  const buildings=[
    roof('14/1/1/building/1/0',west,'A'),roof('14/2/1/building/3/0',east,'A'),
    roof('14/2/1/building/4/0',ring(35,5,45,20),'B'),roof('way/12',ring(45,5,50,20))
  ];
  const snapshot=structuredClone(buildings);
  const drawing=await prepareDrawing({...state,osmData:{buildings}});
  assert.equal(drawing.buildings.length,3);
  assert.equal(drawing.buildingStats.omitted,0);
  assert.equal(drawing.buildings.filter(b=>b.polygons[0].length===2).length,1);
  assert.deepEqual(buildings,snapshot);
  buildings[1].tileRoofKey='different source';
  assert.equal((await prepareDrawing({...state,osmData:{buildings}})).buildings.length,4);
});

test('A laser stroke crossing a repeated tile edge is drawn once per road class in either direction',async()=>{
  const road=(xs,roadClass='primary')=>({points:xs.map(x=>[x,20]),roadClass,scale:1});
  const result=await prepareDrawing({...state,osmData:{roadLines:[road([20,30,40]),
    road([50,40.00000001,30,20,10]),road([30,40],'residential')]}});
  assert.deepEqual(result.roads.map(r=>[r.roadClass,r.points.map(([x])=>Math.round(x))]),[
    ['primary',[20,30,40]],['primary',[50,40]],['primary',[20,10]],['residential',[30,40]]
  ]);
});
