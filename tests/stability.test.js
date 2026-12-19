import { encode } from 'fast-png';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeometry, simplifyPolyline } from '../src/lib/geometry.js';
import { buildTerrainMesh } from '../src/lib/mesh.js';
import { createHillshade } from '../src/lib/hillshade.js';
import { escapeXml } from '../src/lib/xml.js';
import { decodeTerrarium, normalizeTerrain, latitudeY, yLatitude, validateBounds, loadTiles, loadLookup, loadTerrain } from '../src/lib/terrain.js';

const bounds = {sw:{lat:47.5,lng:10.7},ne:{lat:47.6,lng:10.8}};
const terrain = normalizeTerrain([0,10,20,10,20,30,20,30,40],3,3,'fixture');
const state = shape => ({wMm:200,hMm:200,shape,terrainData:terrain,contour:{density:40,width:.2}});
test('Place names and quoted font families cannot break SVG markup',()=>{
  assert.equal(escapeXml('A & B <script>'), 'A &amp; B &lt;script&gt;');
  assert.equal(escapeXml('"Roboto Mono", "SF Mono"'), '&quot;Roboto Mono&quot;, &quot;SF Mono&quot;');
  assert.equal(escapeXml("O'Brien"), 'O&apos;Brien');
});
test('Terrarium decoding includes negative heights and fractional metres',()=>{
  assert.equal(decodeTerrarium(128,0,0),0);
  assert.equal(decodeTerrarium(127,255,128),-.5);
  assert.equal(decodeTerrarium(131,232,0),1000);
});
test('Mercator projection round trips and aligns high latitude samples',()=>{
  for(const lat of [-85,-60,0,47.5,60,85]) assert.ok(Math.abs(yLatitude(latitudeY(lat))-lat)<1e-10);
});
test('Bounds validation rejects inverted, date-line and polar selections',()=>{
  validateBounds(bounds);
  for(const bad of [{sw:{lat:10,lng:170},ne:{lat:20,lng:190}},{sw:{lat:86,lng:0},ne:{lat:88,lng:1}},{sw:{lat:20,lng:1},ne:{lat:10,lng:2}},{sw:{lat:0,lng:NaN},ne:{lat:1,lng:2}}]) assert.throws(()=>validateBounds(bad));
});
test('Terrain validation rejects incomplete, null and nonfinite responses',()=>{
  for(const heights of [[1,2,3],[1,2,3,null],[1,2,3,NaN],[1,2,3,Infinity],[1,2,3,-32768]]) assert.throws(()=>normalizeTerrain(heights,2,2,'bad'));
  assert.equal(normalizeTerrain([5,5,5,5],2,2,'flat').delta,0);
});
test('Hillshade uses physical slopes and lights a plane consistently to the frame',()=>{
  const slope = (span, rise) => createHillshade({cols:3, rows:3,
    h:[0,rise,2*rise,0,rise,2*rise,0,rise,2*rise]},
    {sw:{lat:0,lng:0}, ne:{lat:.01,lng:span}});
  const local=slope(.01,300),wide=slope(.02,600),flat=slope(.01,0),opposite=slope(.01,-300);
  for(const x of [0,.27,.5,1])for(const y of [0,.44,1]){
    assert.ok(Math.abs(local(x,y)-local(.5,.5))<1e-7);
    assert.ok(Math.abs(local(x,y)-wide(x,y))<1e-7);
    assert.ok(local(x,y)>flat(x,y) && flat(x,y)>opposite(x,y));
  }
});
test('Tile sampling decodes constant terrain across tile boundaries with bounded concurrency',async()=>{
  let active=0,maxActive=0;
  const pixels=new Uint8ClampedArray(256*256*4);
  for(let i=0;i<pixels.length;i+=4) pixels.set([131,232,0,255],i);
  const result=await loadTiles(bounds,{rows:12,cols:12,fetchTile:async()=>{
    maxActive=Math.max(maxActive,++active); await Promise.resolve(); active--; return pixels;
  }});
  assert.ok(maxActive<=4); assert.equal(result.min,1000); assert.equal(result.delta,0); assert.equal(result.h.length,144);
});
test('Transparent or incomplete tiles are rejected',async()=>{
  await assert.rejects(loadTiles(bounds,{rows:4,cols:4,fetchTile:async()=>new Uint8Array(256*256*4)}));
  await assert.rejects(loadTiles(bounds,{rows:4,cols:4,fetchTile:async()=>new Uint8Array(4)}));
});
test('Fallback runs only after primary failure, and reports total failure',async()=>{
  let calls=0;
  const fallback=async()=>{calls++;return terrain;};
  assert.equal(await loadTerrain(bounds,{primary:async()=>terrain,fallback}),terrain); assert.equal(calls,0);
  assert.equal(await loadTerrain(bounds,{primary:async()=>{throw Error('offline');},fallback}),terrain); assert.equal(calls,1);
  await assert.rejects(loadTerrain(bounds,{primary:async()=>{throw Error();},fallback:async()=>{throw Error();}}),/No elevation source returned usable terrain.*Mapzen terrain.*Open-Elevation/);
});
test('Lookup fallback batches requests and validates returned coordinates',async()=>{
  const sizes=[];
  const result=await loadLookup(bounds,{fetchBatch:async locations=>{sizes.push(locations.length);return {results:locations.map(p=>({...p,elevation:10}))};}});
  assert.equal(result.h.length,4096); assert.deepEqual(sizes,Array(8).fill(512));
  await assert.rejects(loadLookup(bounds,{fetchBatch:async()=>({results:[]})}),/Incomplete/);
  await assert.rejects(loadLookup(bounds,{fetchBatch:async locations=>({results:locations.map(p=>({...p,longitude:0,elevation:10}))})}),/coordinates/);
});
test('Smoothing preserves open contour endpoints and limits point growth',()=>{
  const g=createGeometry(state('rect')),line=[[0,0],[50,20],[100,0]];
  const smoothed=g.smoothPolyline(line,5);
  assert.deepEqual(smoothed[0],line[0]); assert.deepEqual(smoothed.at(-1),line.at(-1));
  assert.ok(smoothed.length<80);
  assert.deepEqual(simplifyPolyline([[0,0],[1,0],[2,0]]),[[0,0],[2,0]]);
});
test('Polygon area includes the closing edge',()=>{
  assert.equal(createGeometry(state('rect')).polygonArea([[10,10],[20,10],[20,20],[10,20]]),100);
});
for(const shape of ['rect','circle','hex']) {
  test(`${shape}: contour crossing boundary is clipped, not discarded`,()=>{
    const g=createGeometry(state(shape)),poly=g.getClipPolygon();
    const clipped=g.clipPolylineToPolygon([[-10,100],[210,100]],poly);
    assert.equal(clipped.length,1); assert.ok(clipped[0][0][0]>=-1e-6); assert.ok(clipped[0].at(-1)[0]<=200+1e-6);
    for(const p of clipped.flat()) assert.ok(g.isInShape(...p));
  });
  for(const flat of [false,true]) test(`${shape}: ${flat?'flat':'sloped'} 3MF mesh is closed and consistently outward`,()=>{
    const data=state(shape); if(flat) data.terrainData=normalizeTerrain(Array(9).fill(10),3,3,'flat');
    const mesh=buildTerrainMesh(data,{resolution:40,targetHeight:10});
    const edges=new Map(); let volume=0;
    for(const t of mesh.t) {
      const [a,b,c]=t.map(i=>mesh.v[i]);
      const cross=[(b[1]-a[1])*(c[2]-a[2])-(b[2]-a[2])*(c[1]-a[1]),(b[2]-a[2])*(c[0]-a[0])-(b[0]-a[0])*(c[2]-a[2]),(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])];
      assert.ok(Math.hypot(...cross)>1e-9,'no serialized degenerate triangle');
      if(a[2]===0&&b[2]===0&&c[2]===0) assert.ok(cross[2]<0,'bottom faces downward');
      volume+=(a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]))/6;
      for(let i=0;i<3;i++) {
        const u=t[i],v=t[(i+1)%3],key=[Math.min(u,v),Math.max(u,v)].join(',');
        const e=edges.get(key)||{count:0,direction:0}; e.count++;e.direction+=u<v?1:-1; edges.set(key,e);
      }
    }
    for(const edge of edges.values()) { assert.equal(edge.count,2);assert.equal(edge.direction,0); }
    assert.ok(volume>0,'positive enclosed volume');
  });
}

test('A long narrow selection uses a coarser terrain zoom within its 64-tile limit',async()=>{
  const pixels=new Uint8ClampedArray(256*256*4);
  for(let i=0;i<pixels.length;i+=4)pixels.set([128,0,0,255],i);
  const calls=[];
  const result=await loadTiles({sw:{lat:47,lng:8},ne:{lat:47.001,lng:12}},{rows:160,cols:160,
    fetchTile:async(z,x,y)=>{calls.push([z,x,y]);return pixels;}});
  assert.ok(calls.length>0 && calls.length<=64);assert.equal(result.cols,160);assert.ok(result.rows>=2 && result.rows<160);assert.equal(result.h.length,result.rows*result.cols);assert.equal(result.min,0);
});

test('Larger elevation tiles share the 16 MiB decoded tile budget',async()=>{
  const pixels=new Uint8ClampedArray(512*512*4);
  for(let i=0;i<pixels.length;i+=4)pixels.set([128,0,0,255],i);
  let calls=0;
  const result=await loadTiles({sw:{lat:47,lng:8},ne:{lat:47.001,lng:12}},{rows:240,cols:900,tileSize:512,
    fetchTile:async()=>{calls++;return pixels;}});
  assert.ok(calls>0&&calls*pixels.byteLength<=16*1024*1024);
  assert.equal(result.h.length,result.rows*result.cols);
});

test('A failed terrain batch starts no new downloads and emits no progress during fallback',async()=>{
  const messages=[];
  const pixels=new Uint8ClampedArray(256*256*4);
  let calls=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const run=loadTiles({sw:{lat:47,lng:11},ne:{lat:47.01,lng:11.35}},{rows:160,cols:160,progress:m=>messages.push(m),
    fetchTile:async()=>{if(++calls===1)throw Error('tile offline');await gate;return pixels;}});
  await assert.rejects(run,/tile offline/);
  const started=calls,before=messages.length;
  release();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,started);assert.equal(messages.length,before);
});

test('A terrain server returning an HTML error with HTTP 200 cannot poison the next download',async()=>{
  const url='https://terrain-cache.fixture/edge.png';
  let calls=0;
  const fetchImpl=async()=>{calls++;return new Response('<html>temporary gateway error</html>');};
  for(let i=0;i<2;i++)await assert.rejects(loadTiles(bounds,{maxZoom:0,rows:2,cols:2,mirrors:[url],fetchImpl}),/Image decoding failed/);
  assert.equal(calls,2);
});

test('A corrupted elevation patch triggers fallback while gradual high relief survives',async()=>{
  const corrupt=normalizeTerrain([44,45,140,55,-4838,177,66,164,222],3,3,'corrupt tile');
  const gradual=normalizeTerrain([44,700,1420,640,1300,2021,1290,1940,2700],3,3,'smooth source');
  const reports=[];
  const neighborhood={sw:{lat:35,lng:135},ne:{lat:35.001,lng:135.001}};
  const result=await loadTerrain(neighborhood,{primary:async()=>corrupt,secondary:async()=>gradual,progress:update=>reports.push(update.detail)});
  assert.equal(result,gradual);
  assert.match(reports.join(' '),/Abrupt elevation jumps.*Looking for another/);
});

function pngTile(pixel,transparentCorner=false){
  const data=new Uint8Array(256*256*pixel.length);
  for(let i=0;i<data.length;i+=pixel.length)data.set(pixel,i);
  if(transparentCorner)data[3]=0;
  return encode({width:256,height:256,data,channels:pixel.length,depth:8});
}

test('Real RGB Terrarium bytes retain fractional elevations without browser canvas access',async()=>{
  const bytes=pngTile([131,232,128]);
  const result=await loadTerrain(bounds,{
    primary:(area,options)=>loadTiles(area,{...options,maxZoom:0,mirrors:['https://rgb-terrain.test/earth.png'],fetchImpl:async()=>new Response(bytes)}),
    secondary:null,fallback:null
  });
  assert.equal(result.min,1000.5);
  assert.equal(result.max,1000.5);
});

test('A decoded tile with missing elevation pixels stays out of the cache so retry can recover',async()=>{
  let calls=0;
  const options={maxZoom:0,rows:3,cols:3,mirrors:['https://incomplete-terrain-cache.test/earth.png'],
    fetchImpl:async()=>new Response(pngTile([128,10,0,++calls===1?0:255]))};
  await assert.rejects(loadTiles(bounds,options),/Terrain coverage is incomplete/);
  assert.equal((await loadTiles(bounds,options)).min,10);
  assert.equal((await loadTiles(bounds,options)).min,10);
  assert.equal(calls,2);
});

test('A missing sample retries the tile on a mirror and ignores transparent pixels outside the selection',async()=>{
  const mirrors=['https://partial-terrain.test/earth.png','https://complete-terrain.test/earth.png'];
  const calls=[];
  const options={maxZoom:0,mirrors,fetchImpl:async url=>{
    calls.push(url);
    return new Response(pngTile([128,15,0,url===mirrors[0]?254:255],true));
  }};
  assert.equal((await loadTiles(bounds,options)).min,15);
  assert.equal((await loadTiles(bounds,options)).max,15);
  assert.deepEqual(calls,mirrors);
});

test('The last pixel of a tile needs no sample from an unavailable neighboring tile at zero weight',async()=>{
  const area={sw:{lat:1,lng:-1.5},ne:{lat:1.1,lng:-360/512}};
  const calls=[];
  const result=await loadTiles(area,{maxZoom:1,fetchTile:async(z,x,y)=>{
    calls.push([z,x,y]);
    return new Uint8Array(256*256*4).fill(255).map((v,i)=>[128,20,0,255][i%4]);
  }});
  assert.equal(result.min,20);
  assert.deepEqual(calls,[[1,0,0]]);
});
