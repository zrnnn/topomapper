import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import JSZip from 'jszip';
import {layoutTiles,gridPath} from '../src/lib/print-layout.js';
import {detailPlan} from '../src/lib/area-plan.js';
import {printedLineWidth} from '../src/lib/print-detail.js';
import {exportTiledModel} from '../src/lib/tiled-model.js';
import {defaultModel,modelInput} from '../src/lib/model.js';
import {sheetDrawing} from '../src/lib/tiled-drawing.js';

test('physical size controls the tile limits, terrain detail and minimum modeled line width',()=>{
  const layout={columns:4,rows:4,bed:250},tiles=layoutTiles(1000,1000,layout);
  assert.equal(tiles.length,16);
  assert.deepEqual([tiles.at(-1).id,tiles.at(-1).x,tiles.at(-1).y],['R4-C4',750,750]);
  assert.throws(()=>layoutTiles(1000,1000,{...layout,bed:200}),/exceeds/);
  assert.throws(()=>layoutTiles(100,100,{...layout,rows:5}),/1–4/);
  assert.equal(gridPath(800,800,layout).split('M').length-1,6);
  const city={sw:{lat:52,lng:13},ne:{lat:52.3,lng:13.6}};
  assert.ok(detailPlan(city,800,800).cols>detailPlan(city,200,200).cols);
  for(const layer of ['rivers','roads']){
    const feature={widthMetres:4,roadClass:'primary'};
    assert.equal(printedLineWidth(feature,layer,{metresPerMm:41},100),0);
    assert.ok(printedLineWidth(feature,layer,{metresPerMm:10.25},100)>=.4);
  }
});

test('a roof that is too small on a single plate becomes printable at the assembled scale',()=>{
  const state={shape:'sq',wMm:200,hMm:200,renderBbox:{sw:{lat:52,lng:13},ne:{lat:52.02,lng:13.03}},
    terrainData:{cols:2,rows:2,delta:0,h:[0,0,0,0]},osmData:{buildings:[{id:'one-roof',detailSource:'osm',
      height:{metres:8},polygons:[[[[40,40],[40.2,40],[40.2,40.2],[40,40.2],[40,40]]]]}]}};
  const settings={...defaultModel(),width:200,roads:false,water:false};
  assert.equal(modelInput(state,settings).buildings.length,0);
  assert.equal(modelInput(state,{...settings,width:800,layout:{columns:4,rows:4,bed:200}}).buildings.length,1);
});

test('drawing sheets trim crossing paths, assign labels once and retain holes',()=>{
  const frame=[[0,0],[100,0],[100,60],[0,60]],empty=[];
  const ring=[[35,10],[65,10],[65,45],[35,45],[35,10]];
  const hole=[[37,15],[37,25],[42,25],[42,15],[37,15]];
  const drawing={frame,water:[{polygons:[[ring,hole]]}],green:empty,buildings:empty,
    roads:[{points:[[10,15],[90,25]]}],rivers:empty,riversOutsideWater:empty,contours:empty,contoursOutsideWater:empty,
    labels:[{name:'On seam',x:50,y:10}]};
  const sheets=layoutTiles(100,60,{columns:2,rows:1,bed:60}).map(t=>sheetDrawing(drawing,t));
  assert.deepEqual(sheets[0].roads[0].points.at(-1),sheets[1].roads[0].points[0]);
  assert.ok(sheets.every(s=>s.frameLines.every(l=>l.points.some(([x])=>x!==50))));
  assert.equal(sheets[0].water[0].polygons[0].length,2);
  assert.equal(sheets[0].labels.length,0);assert.equal(sheets[1].labels.length,1);
});

test('sixteen separate 3MF projects reconstruct the sloping source with a common color order',async()=>{
  const engine=await init();engine.setup();
  const base=engine.Manifold.cube([80,80,2]).transform([1,0,.1,0,0,1,0,0,0,0,1,0,0,0,0,1]);
  const roofBox=engine.Manifold.cube([12,12,2]),roof=roofBox.translate([4,64,15]);
  const parts=[{layer:'terrain',name:'Terrain',color:'#779966',solid:base},{layer:'buildings',name:'Buildings',color:'#D37140',solid:roof}];
  const layout={columns:4,rows:4,bed:50};
  try{
    const archive=await exportTiledModel(engine,{width:80,height:80,parts},'3mf',layout,{parts});
    const zip=await JSZip.loadAsync(await archive.blob.arrayBuffer(),{checkCRC32:true});
    const manifest=JSON.parse(await zip.file('assembly.json').async('string'));
    let volume=0;
    for(const tile of manifest.tiles){
      const nested=await JSZip.loadAsync(await zip.file(tile.file).async('uint8array'),{checkCRC32:true});
      const project=JSON.parse(await nested.file('Metadata/project_settings.config').async('string'));
      assert.deepEqual(project.filament_colour,['#779966','#D37140']);
      const xml=await nested.file('3D/3dmodel.model').async('string');
      assert.equal(xml.includes('name="Buildings"'),tile.id==='R1-C1');
      for(const [,body] of xml.matchAll(/<mesh>(.*?)<\/mesh>/gs)){
        const vertices=Array.from(body.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g),v=>v.slice(1).map(Number)).flat();
        const faces=Array.from(body.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/g),v=>v.slice(1).map(Number)).flat();
        const solid=new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:new Float32Array(vertices),triVerts:new Uint32Array(faces)}));
        try{
          assert.equal(solid.status(),'NoError');
          assert.ok(solid.volume()>0);volume+=solid.volume();
          const bounds=solid.boundingBox();
          assert.ok(bounds.min[0]>=0&&bounds.min[1]>=0&&bounds.max[0]<=20&&bounds.max[1]<=20);
        }finally{solid.delete();}
      }
    }
    assert.ok(Math.abs(volume-base.volume()-roof.volume())<.001);
  }finally{base.delete();roof.delete();roofBox.delete();}
});
