import test from 'node:test';
import assert from 'node:assert/strict';
import {PbfWriter} from 'pbf';
import {decodeCityTile,stitchTileWater} from '../src/lib/city-tiles.js';
import {yLatitude} from '../src/lib/terrain.js';
import {previewBuffers} from '../src/lib/preview-buffers.js';
function polygonTile(rings,name='water',kind,field='class'){
  const commands=[];let px=0,py=0;const zig=n=>n<0?-n*2-1:n*2;
  for(const ring of rings){
    commands.push(9,zig(ring[0][0]-px),zig(ring[0][1]-py));[px,py]=ring[0];
    commands.push(((ring.length-1)<<3)|2);
    for(const [x,y] of ring.slice(1)){commands.push(zig(x-px),zig(y-py));px=x;py=y;}
    commands.push(15);
  }
  const pbf=new PbfWriter();
  pbf.writeMessage(3,(_unused,layer)=>{
    layer.writeStringField(1,name);layer.writeVarintField(5,4096);layer.writeVarintField(15,2);
    const properties=typeof kind==='object'&&kind!==null?Object.entries(kind):kind?[[field,kind]]:[];
    for(const [key,value] of properties){
      layer.writeStringField(3,key);
      layer.writeMessage(4,(_unused,writer)=>{
        if(typeof value==='number')writer.writeVarintField(5,value);
        else writer.writeStringField(1,value);
      },null);
    }
    layer.writeMessage(2,(_unused,feature)=>{
      if(properties.length)feature.writePackedVarint(2,properties.flatMap((_,i)=>[i,i]));
      feature.writeVarintField(3,3);feature.writePackedVarint(4,commands);
    },null);
  },null);return pbf.finish();
}
const state={wMm:100,hMm:100,shape:'rect',includeMinorRoads:false,renderBbox:{sw:{lat:0,lng:0},ne:{lat:yLatitude(.25),lng:90}}};
test('Built-up polygons feed 3D estimates without appearing as individual footprints or in 2D',()=>{
  const ring=[[100,100],[900,100],[900,900],[100,900]];
  const bytes=polygonTile([ring],'landuse','residential');
  const tile={x:2,y:1,z:2};
  const model=decodeCityTile(bytes,tile,{...state,outputMode:'3d'},{urbanFallback:true});
  assert.equal(model.urbanAreas.length,1);
  assert.deepEqual(model.data.buildings,[]);
  assert.deepEqual(model.data.greenAreas,[]);
  assert.deepEqual(decodeCityTile(bytes,tile,{...state,outputMode:'2d'},{urbanFallback:true}).urbanAreas,[]);
});
test('Vector water tiles preserve island holes and clip buffered geometry to the tile edge',()=>{
  const bytes=polygonTile([[[-10,-10],[4106,-10],[4106,4106],[-10,4106]],[[1024,1024],[1024,3072],[3072,3072],[3072,1024]]]);
  const result=decodeCityTile(bytes,{x:2,y:1,z:2},state);
  assert.equal(result.data.waterAreas.length,1);
  assert.equal(result.data.waterAreas[0].polygons[0].length,2);
  for(const [x,y] of result.data.waterAreas[0].polygons.flat(2)){assert.ok(x>=-1e-6&&x<=100.000001);assert.ok(y>=-1e-6&&y<=100.000001);}
});
test('Adjacent ocean tiles merge into one outline and keep dry islands',()=>{
  const rect=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1],[x0,y0]];
  const merged=stitchTileWater([
    {polygons:[[rect(0,0,50,100),rect(18,20,32,40).reverse()]]},
    {polygons:[[rect(50.000001,0,100,100)]]}
  ]);
  assert.equal(merged.length,1);
  const [outer,island]=merged[0].polygons[0];
  assert.equal(outer.length,5);
  assert.equal(island.length,5);
  assert.ok(outer.every(([x])=>x===0||x===100));
});

test('Vector river areas keep their profile and a Shortbread glacier is excluded from water',()=>{
  const ring=[[[30,30],[4000,30],[4000,4000],[30,4000]]],tile={x:2,y:1,z:2};
  const standard=decodeCityTile(polygonTile(ring,'water','river'),tile,state);
  assert.equal(standard.data.waterAreas[0].waterProfile,'flowing');
  const source={layers:{water_polygons:'water',ocean:'water'}};
  for(const [layer,kind] of [['water_polygons','river'],['water_polygons','glacier'],['ocean',null]]){
    const bytes=polygonTile(ring,layer,kind,'kind');
    const result=decodeCityTile(bytes,tile,state,{source}).data.waterAreas;
    if(kind==='river')assert.equal(result[0].waterProfile,'flowing');
    else if(kind==='glacier')assert.equal(result.length,0);
    else assert.equal(result[0].waterLevelM,0);
  }
});
test('Worker preview packing retains triangle positions and finite colors',()=>{
  const result=previewBuffers({v:[[0,0,0],[1,0,0],[0,1,0]],t:[[0,1,2]],colors:['#ffffff']});
  assert.deepEqual(Array.from(result.positions),[0,0,0,1,0,0,0,1,0]);
  assert.deepEqual(Array.from(result.colors),Array(9).fill(1));
});

test('An unresponsive city tile source releases the stage for its detailed fallback',async()=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const fetchImpl=(_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  await assert.rejects(loadCityTiles(state,{fetchImpl,stallMs:5}),/stalled/);
});

test('Native building tiles preserve holes and height fallback, and honor the building switch',()=>{
  const bytes=polygonTile([[[30,30],[4000,30],[4000,4000],[30,4000]],[[1000,1000],[1000,3000],[3000,3000],[3000,1000]]],'building');
  const tile={x:2,y:1,z:2};
  const {data}=decodeCityTile(bytes,tile,state,{neighborhood:true});
  assert.equal(data.buildings.length,1);
  assert.equal(data.buildings[0].polygons[0].length,2);
  assert.deepEqual(data.buildings[0].height,{metres:9,estimated:true,source:'fallback'});
  assert.equal(decodeCityTile(bytes,tile,{...state,loadLayers:{buildings:false}},{neighborhood:true}).data.buildings.length,0);
  assert.equal(decodeCityTile(bytes,tile,state).data.buildings.length,0);
});

test('OpenMapTiles default render heights use the fallback without overriding tagged heights',()=>{
  const rings=[[[100,100],[900,100],[900,900],[100,900]]],tile={x:2,y:1,z:2};
  const height=properties=>decodeCityTile(polygonTile(rings,'building',properties),tile,state,
    {neighborhood:true}).data.buildings[0].height;
  assert.equal(height({render_height:5,render_min_height:0}).source,'fallback');
  assert.deepEqual(height({render_height:5,height:5}),{metres:5,estimated:false,source:'height'});
  assert.equal(height({render_height:5,'building:levels':2}).metres,6);
  assert.equal(height({render_height:5,render_min_height:1}).source,'tile');
  assert.equal(height({render_height:24}).metres,24);
});

test('Gateway failure switches to independent Shortbread tiles, including inland and ocean water',async()=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const ring=[[[32,32],[2000,32],[2000,2000],[32,2000]]];
  const bytes=Buffer.concat(['water_polygons','ocean','buildings'].map(name=>polygonTile(ring,name)));
  const bounds={sw:{lat:49.377,lng:11.21},ne:{lat:49.378,lng:11.211}};
  const calls=[];
  // Use a full native tile frame so both polygon fixtures are in bounds.
  const {vectorTilePlan}=await import('../src/lib/city-tiles.js');
  const {x,y,z}=vectorTilePlan(bounds,{maxZoom:14,native:true}).tiles[0],n=2**z;
  const frame={sw:{lat:yLatitude((y+1)/n)+1e-8,lng:x/n*360-180+1e-8},ne:{lat:yLatitude(y/n)-1e-8,lng:(x+1)/n*360-180-1e-8}};
  const options={neighborhood:true,fetchImpl:async url=>{
    calls.push(url);
    if(url.includes('openfreemap'))return new Response(null,{status:502});
    if(url.endsWith('tiles.json'))return Response.json({tiles:['/tiles/osm/{z}/{x}/{y}'],maxzoom:14,vector_layers:[{id:'buildings',minzoom:14}]});
    assert.equal(url,`https://tiles.versatiles.org/tiles/osm/${z}/${x}/${y}`);
    return new Response(bytes);
  }};
  const result=await loadCityTiles({...state,renderBbox:frame},options);
  assert.equal(calls.length,3);
  assert.match(result.source,/VersaTiles/);
  assert.equal(result.data.waterAreas.length,1);assert.equal(result.data.buildings.length,1);
});

test('City-size features split into individual printable footprints, preserving holes',()=>{
  const bytes=polygonTile([[[200,200],[1200,200],[1200,1200],[200,1200]],
    [[400,400],[400,700],[700,700],[700,400]],[[2800,2800],[3800,2800],[3800,3800],[2800,3800]],
    [[2500,100],[2501,100],[2501,101],[2500,101]]],'building');
  const decoded=decodeCityTile(bytes,{x:2,y:1,z:2},{...state,mapFeatures:{buildings:{minArea:.5}}},{cityBuildings:true});
  assert.equal(decoded.data.buildings.length,2);
  assert.deepEqual(decoded.data.buildings.map(b=>b.polygons[0].length).sort(),[1,2]);
  assert.equal(new Set(decoded.data.buildings.map(b=>b.id)).size,2);
});
test('Geometry outside a cropped detail tile does not consume its vertex budget',()=>{
  const quadrant=[[10,20],[1600,20],[1600,1600],[10,1600]];
  const denseRing=Array.from({length:180004},(_,i)=>quadrant[i%4]);
  const cropped={...state,renderBbox:{...state.renderBbox,sw:{lat:0,lng:45}}};
  const bytes=polygonTile([denseRing],'water');
  const result=decodeCityTile(bytes,{x:2,y:1,z:2},cropped,{neighborhood:true});
  assert.equal(result.vertices,0);
  assert.deepEqual(result.data.waterAreas,[]);
});

test('A malformed polygon cannot discard another polygon in the same feature',async()=>{
  const {clipBuildings}=await import('../src/lib/buildings.js');
  const ring=[[1,1],[4,1],[4,4],[1,4],[1,1]];
  let omitted=0;
  const clipped=clipBuildings([{id:'mixed',polygons:[[[]],[ring]]}],[[0,0],[8,0],[8,8],[0,8]],()=>omitted++);
  assert.equal(omitted,1);
  assert.equal(clipped[0].id,'mixed');
  assert.deepEqual(clipped[0].polygons,[[ring]]);
});

test('Only the failed XYZ request uses the mirror, and unsuccessful tiles can resume',async()=>{
  const {loadCityTiles,vectorTilePlan}=await import('../src/lib/city-tiles.js');
  const n=2**14;
  const bounds={sw:{lat:yLatitude(5701/n)+1e-8,lng:8400/n*360-180+1e-8},
    ne:{lat:yLatitude(5700/n)-1e-8,lng:8403/n*360-180-1e-8}};
  const plan=vectorTilePlan(bounds,{native:true,maxZoom:14});
  const lostX=plan.tiles[1].x, calls=[];
  let recovered=false;
  const bytes=polygonTile([[[32,32],[2000,32],[2000,2000],[32,2000]]]);
  const options={neighborhood:true,fetchImpl:async url=>{
    const parsed=new URL(url);
    const primary=parsed.hostname.includes('openfreemap');
    if(url.endsWith('planet')||url.endsWith('tiles.json'))return Response.json({
      tiles:[(primary?'/partial-test-primary/':'/partial-test-mirror/')+'{z}/{x}/{y}'],maxzoom:14
    });
    const x=Number(parsed.pathname.split('/').at(-2));
    calls.push([primary,x]);
    if(!recovered&&x===lostX)return new Response(null,{status:502});
    return new Response(primary?bytes:polygonTile([[[32,32],[2000,32],[2000,2000],[32,2000]]],'water_polygons'));
  }};
  const frame={...state,renderBbox:bounds};
  const initial=await loadCityTiles(frame,options);
  assert.equal(initial.coverage.done,2);
  assert.equal(initial.coverage.total,3);
  assert.equal(initial.data.waterAreas.length,2);
  assert.deepEqual(calls.filter(([primary])=>!primary),[[false,lostX]]);
  assert.match(initial.issues.join(' '),/502/);
  recovered=true;
  calls.length=0;
  const retry=await loadCityTiles(frame,{...options,continuation:initial.coverage});
  assert.deepEqual(calls,[[true,lostX]]);
  assert.equal(retry.coverage.done,3);
  assert.equal(retry.data.waterAreas.length,1);
});

test('City plans preserve Berlin footprint coverage and fall back to mapped urban areas for regions',async()=>{
  const {adaptiveCityPlan,CITY_TILE_LIMIT}=await import('../src/lib/city-tiles.js');
  const source={buildings:'building'},metadata={maxzoom:14,vector_layers:[{id:'building',minzoom:13}]};
  const berlin={...state,wMm:240,hMm:240,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const plan=adaptiveCityPlan(berlin,metadata,source,false,true);
  assert.equal(plan.z,13);
  assert.equal(plan.tiles.length,238);
  assert.ok(plan.tiles.length<=CITY_TILE_LIMIT);
  const regional=adaptiveCityPlan({...state,renderBbox:{sw:{lat:45,lng:6},ne:{lat:53,lng:18}}},metadata,source,false,true);
  assert.equal(regional.blocksOnly,true);
  assert.ok(regional.tiles.length<=48);
});

test('Shaped vector plans exclude off-print tiles and retain every sampled edge and interior tile',async()=>{
  const {vectorTilePlan}=await import('../src/lib/city-tiles.js');
  const {createGeometry}=await import('../src/lib/geometry.js');
  const n=2**13;
  const bounds={sw:{lat:yLatitude(3200/n),lng:4000/n*360-180},ne:{lat:yLatitude(3184/n),lng:4016/n*360-180}};
  for(const shape of ['circle','hex']){
    const frame={wMm:200,hMm:200,shape};
    const options={native:true,maxZoom:13,maxTiles:300,width:200,height:200};
    const full=vectorTilePlan(bounds,options), shaped=vectorTilePlan(bounds,{...options,shape});
    assert.equal(shaped.z,13);assert.ok(shaped.tiles.length<full.tiles.length);
    const keys=new Set(shaped.tiles.map(t=>t.x+'/'+t.y));
    const geometry=createGeometry(frame);
    for(let y=.5;y<200;y+=1)for(let x=.5;x<200;x+=1){
      if(geometry.isInShape(x,y))assert.ok(keys.has(Math.floor(4000+x/200*16)+'/'+Math.floor(3184+y/200*16)));
    }
    assert.equal(vectorTilePlan(bounds,{...options,shape,maxTiles:shaped.tiles.length}).z,13);
  }
});

test('City recovery caps each retry batch and changes mirrors after repeated gateway failures',async()=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const n=2**14,x=6000,y=6000;
  const targetTiles=Array.from({length:42},(_,i)=>({x:x+i,y,z:14}));
  const frame={...state,outputMode:'3d',renderBbox:{sw:{lat:yLatitude((y+1)/n),lng:x/n*360-180},ne:{lat:yLatitude(y/n),lng:(x+42)/n*360-180}}};
  const signature=[false,...targetTiles.map(t=>[t.z,t.x,t.y].join('/'))].join(':');
  const missing=targetTiles.map((_,i)=>i).slice(1);
  const coverage={signature,done:1,total:42,next:42,missing};
  let primary=0,mirror=0;
  const sourceHealth=new Map();
  const options={targetTiles,cityBuildings:true,sourceHealth,fetchImpl:async url=>{
    const host=new URL(url).hostname;
    if(url.endsWith('planet')||url.endsWith('tiles.json'))return Response.json({tiles:['/recovery-test/{z}/{x}/{y}'],maxzoom:14});
    if(host.includes('openfreemap')){primary++;return new Response(null,{status:502});}
    mirror++;return new Response(new Uint8Array());
  }};
  const first=await loadCityTiles(frame,{...options,continuation:coverage});
  assert.equal(mirror,32);assert.equal(first.coverage.done,33);
  assert.ok(primary>=2&&primary<=5,'The unhealthy primary should yield subsequent requests to the mirror');
  const second=await loadCityTiles(frame,{...options,continuation:first.coverage});
  assert.equal(mirror,41);assert.equal(second.coverage.done,42);
  assert.deepEqual(second.coverage.missing,[]);
});

test('The first city batch covers every district and the full plan visits each footprint tile once',async()=>{
  const {adaptiveCityPlan,vectorTilePlan}=await import('../src/lib/city-tiles.js');
  const frame={...state,wMm:240,hMm:200,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const meta={maxzoom:14,vector_layers:[{id:'building',minzoom:13}]};
  const plan=adaptiveCityPlan(frame,meta,{buildings:'building'},false,true);
  const raster=vectorTilePlan(frame.renderBbox,{native:true,maxZoom:13,maxTiles:256});
  const key=t=>t.x+'/'+t.y;
  assert.deepEqual(plan.tiles.map(key).sort(),raster.tiles.map(key).sort());
  const first=raster.tiles[0],last=raster.tiles.at(-1);
  const district=t=>Math.floor((t.x-first.x)*4/(last.x-first.x+1))+4*Math.floor((t.y-first.y)*4/(last.y-first.y+1));
  assert.equal(new Set(plan.tiles.slice(0,32).map(district)).size,16);
  assert.deepEqual(adaptiveCityPlan(frame,meta,{buildings:'building'},false,true).tiles,plan.tiles);
});

test('Tiny mapped houses survive a city tile as a bounded printable group; 2D and exact-ID lookups keep their own policy',()=>{
  const frame={...state,shape:'rect',outputMode:'3d',mapFeatures:{buildings:{minArea:.25}},
    renderBbox:{sw:{lng:0,lat:yLatitude(.5)},ne:{lng:90,lat:yLatitude(.25)}}};
  const tile={z:2,x:2,y:1};
  const houses=[];
  for(let row=0;row<4;row++)for(let col=0;col<4;col++){
    const x=12+col*14,y=15+row*13;
    houses.push([[x,y],[x+10,y],[x+10,y+8],[x,y+8]]);
  }
  const bytes=polygonTile(houses,'building');
  const decode=(s,opt)=>decodeCityTile(bytes,tile,s,{cityBuildings:true,...opt}).data.buildings;
  const groups=decode(frame,{});
  assert.equal(groups.length,1);assert.equal(groups[0].members,16);
  assert.equal(groups[0].height.source,'fallback');
  assert.equal(groups[0].polygons[0][0].length,5);
  assert.ok(groups[0].footprint<=16*10*8*(100/4096)**2+1e-6);
  assert.deepEqual(decode({...frame,outputMode:'2d'},{}),[]);
  assert.deepEqual(decode(frame,{exactRefs:true}),[]);
});

// Each replay needs its own manifest generation while sharing the ordinary byte cache.
async function isolateTileManifests(t){
  const {cacheBytes,cachedBytes}=await import('../src/lib/data-cache.js');
  const keys=['https://tiles.openfreemap.org/planet','https://tiles.versatiles.org/tiles/osm/tiles.json'].map(url=>'vector-v2:'+url);
  const old=await Promise.all(keys.map(key=>cachedBytes(key)));
  let now=Date.now()+2*86400000;
  const clock=t.mock.method(Date,'now',()=>now);
  t.after(async()=>{
    clock.mock.restore();
    for(const [i,data] of old.entries())if(data)await cacheBytes(keys[i],data);
  });
  return {expire:()=>{now+=2*86400000;}};
}

test('A mixed-provider city reopens offline with its saved roofs and confirmed empty district', async t=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const {cacheBytes}=await import('../src/lib/data-cache.js');
  await isolateTileManifests(t);
  const sources=[
    ['https://tiles.openfreemap.org/planet','building','primary'],
    ['https://tiles.versatiles.org/tiles/osm/tiles.json','buildings','mirror']
  ];
  const keys=sources.map(([url])=>'vector-v2:'+url);
  for(const [i,[,layer,host]] of sources.entries()){
    await cacheBytes(keys[i],new TextEncoder().encode(JSON.stringify({
      tiles:['https://'+host+'.city-replay.test/{z}/{x}/{y}'],
      maxzoom:14,vector_layers:[{id:layer,minzoom:13}]
    })));
  }
  const n=2**13,frame={...state,outputMode:'3d',wMm:240,hMm:200,renderBbox:{
    sw:{lat:yLatitude(2691/n)+1e-8,lng:4395/n*360-180+1e-8},
    ne:{lat:yLatitude(2690/n)-1e-8,lng:4398/n*360-180-1e-8}}};
  const roof=[[[500,500],[2600,500],[2600,2700],[500,2700]]];
  let offline=false;
  const calls=[];
  const options={cityBuildings:true,fetchImpl:async url=>{
    const parsed=new URL(url),x=Number(parsed.pathname.split('/')[2]);
    calls.push(url);
    if(offline || (parsed.hostname.startsWith('primary')&&x!==4395))return new Response(null,{status:502});
    const data=x===4397?new Uint8Array():polygonTile(roof,parsed.hostname.startsWith('primary')?'building':'buildings');
    return new Response(data);
  }};
  const cold=await loadCityTiles(frame,options);
  assert.equal(cold.coverage.total,3);
  assert.equal(cold.coverage.done,3);
  assert.equal(cold.data.buildings.length,2);
  offline=true;
  calls.length=0;
  const warm=await loadCityTiles(frame,options);
  assert.deepEqual(warm.data,cold.data);
  assert.equal(warm.coverage.done,3);
  assert.deepEqual(calls,[],'Previously validated fallback tiles should reopen without a network attempt');
});

test('A Berlin continuation keeps completed districts when its mirror uses a finer building grid',async t=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const cache=await isolateTileManifests(t);
  const primary='https://tiles.openfreemap.org/planet',mirror='https://tiles.versatiles.org/tiles/osm/tiles.json';
  let resumed=false;
  const visited=[];
  const frame={...state,outputMode:'3d',wMm:240,hMm:200,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const fetchImpl=async url=>{
    if(url===primary && resumed)return new Response(null,{status:503});
    if(url===primary || url===mirror){
      const backup=url===mirror;
      return Response.json({tiles:['https://district-replay.test/'+(backup?'mirror':'first')+'/{z}/{x}/{y}'],
        maxzoom:14,vector_layers:[{id:backup?'buildings':'building',minzoom:backup?14:13}]});
    }
    const [,source,z,x,y]=new URL(url).pathname.split('/');
    visited.push([source,+z,+x,+y]);
    return new Response(new Uint8Array());
  };
  const first=await loadCityTiles(frame,{cityBuildings:true,fetchImpl});
  assert.equal(first.coverage.zoom,13);
  assert.equal(first.coverage.done,32);
  const complete=new Set(visited.map(([,,x,y])=>x+'/'+y));
  visited.length=0;
  resumed=true;cache.expire();
  const second=await loadCityTiles(frame,{cityBuildings:true,fetchImpl,continuation:first.coverage});
  assert.equal(second.coverage.signature,first.coverage.signature);
  assert.equal(second.coverage.start,32);
  assert.ok(second.coverage.done>first.coverage.done);
  assert.ok(visited.length>0);
  for(const [source,z,x,y] of visited){
    assert.equal(source,'mirror');assert.equal(z,14);
    assert.ok(!complete.has((x>>1)+'/'+(y>>1)),'No visit to a previously completed district');
  }
});

test('2D city coverage can use a footprint source when the first manifest offers only land use',async t=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  await isolateTileManifests(t);
  const frame={...state,outputMode:'2d',wMm:240,hMm:200,renderBbox:{sw:{lat:52.34,lng:13.09},ne:{lat:52.68,lng:13.76}}};
  const districts=new Set();
  const result=await loadCityTiles(frame,{cityBuildings:true,fetchImpl:async url=>{
    if(url.endsWith('/planet'))return Response.json({tiles:['https://land.fixture/{z}/{x}/{y}'],
      maxzoom:12,vector_layers:[{id:'landuse'}]});
    if(url.endsWith('/tiles.json'))return Response.json({tiles:['https://roofs.fixture/{z}/{x}/{y}'],
      maxzoom:14,vector_layers:[{id:'buildings',minzoom:13}]});
    assert.ok(url.startsWith('https://roofs.fixture/13/'));
    districts.add(url);
    return new Response(polygonTile([[[512,512],[3520,512],[3520,3520],[512,3520]]],'buildings'));
  }});
  assert.equal(result.coverage.done,32);
  assert.equal(districts.size,32);
  assert.ok(result.data.buildings.length>0);
  assert.equal(result.blocksOnly,false);
  assert.match(result.source,/VersaTiles/);
});

test('Detailed Overture tiles preserve parent IDs, measured heights and grounded parts',async()=>{
  const {overtureSource}=await import('../src/lib/overture-buildings.js');
  const tile={x:8800,y:5400,z:14},n=2**14;
  const frame={...state,outputMode:'3d',renderBbox:{sw:{lng:8800/n*360-180,lat:yLatitude(5401/n)},ne:{lng:8801/n*360-180,lat:yLatitude(5400/n)}}};
  const shape=[[[250,200],[750,200],[750,550],[250,550]]];
  const decode=(layer,properties)=>decodeCityTile(polygonTile(shape,layer,properties),tile,frame,{source:overtureSource,cityBuildings:true}).data.buildings;
  const parent=decode('building',{id:'g-parent',height:27,roof_shape:'gabled',sources:JSON.stringify([{dataset:'OpenStreetMap',record_id:'w845@7'}])})[0];
  assert.equal(parent.osmRef,'way/845');assert.equal(parent.overtureId,'g-parent');assert.equal(parent.roofShape,'gabled');
  const wing=decode('building_part',{id:'g-wing',building_id:'g-parent',height:13})[0];
  assert.equal(wing.part,true);assert.equal(wing.overtureParent,'g-parent');assert.equal(wing.height.metres,13);
  assert.deepEqual(decode('building_part',{height:13,min_height:4}),[]);
  assert.deepEqual(decode('building_part',{building_id:'g-parent'}),[]);
});

test('City tile lanes grow while tiles arrive quickly and never exceed six requests',async t=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const {cacheBytes}=await import('../src/lib/data-cache.js');
  await isolateTileManifests(t);
  for(const [url,layer] of [['https://tiles.openfreemap.org/planet','building'],['https://tiles.versatiles.org/tiles/osm/tiles.json','buildings']]){
    await cacheBytes('vector-v2:'+url,new TextEncoder().encode(JSON.stringify({
      tiles:['https://lanes-'+layer+'.city.test/{z}/{x}/{y}'],maxzoom:14,vector_layers:[{id:layer,minzoom:13}]})));
  }
  const n=2**13,frame={...state,outputMode:'3d',wMm:240,hMm:60,renderBbox:{
    sw:{lat:yLatitude(2691/n)+1e-8,lng:4390/n*360-180+1e-8},
    ne:{lat:yLatitude(2690/n)-1e-8,lng:4402/n*360-180-1e-8}}};
  let active=0,peak=0;
  const result=await loadCityTiles(frame,{cityBuildings:true,fetchImpl:async()=>{
    active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,5));
    active--;
    return new Response(polygonTile([[[500,500],[2600,500],[2600,2700],[500,2700]]],'building'));
  }});
  assert.ok(result.coverage.done>=12,'fixture covers a dozen tiles');
  assert.ok(peak>3 && peak<=6,'peak '+peak);
});

test('A throttled primary absorbed by the fallback still slows the tile lanes down',async t=>{
  const {loadCityTiles}=await import('../src/lib/city-tiles.js');
  const {cacheBytes}=await import('../src/lib/data-cache.js');
  await isolateTileManifests(t);
  for(const [url,layer] of [['https://tiles.openfreemap.org/planet','building'],['https://tiles.versatiles.org/tiles/osm/tiles.json','buildings']]){
    await cacheBytes('vector-v2:'+url,new TextEncoder().encode(JSON.stringify({
      tiles:['https://absorb-'+layer+'.city.test/{z}/{x}/{y}'],maxzoom:14,vector_layers:[{id:layer,minzoom:13}]})));
  }
  const n=2**13,frame={...state,outputMode:'3d',wMm:240,hMm:60,renderBbox:{
    sw:{lat:yLatitude(2691/n)+1e-8,lng:4390/n*360-180+1e-8},
    ne:{lat:yLatitude(2690/n)-1e-8,lng:4402/n*360-180-1e-8}}};
  let active=0;const starts=[];
  const result=await loadCityTiles(frame,{cityBuildings:true,fetchImpl:async url=>{
    const host=new URL(url).hostname;
    if(host==='absorb-building.city.test')return new Response(null,{status:429,headers:{'Retry-After':'60'}});
    active++;starts.push(active);
    await new Promise(resolve=>setTimeout(resolve,5));
    active--;
    return new Response(polygonTile([[[500,500],[2600,500],[2600,2700],[500,2700]]],'buildings'));
  }});
  assert.equal(result.coverage.done,12);
  // Without the penalty the quick fallback successes grow the lanes to five.
  assert.ok(Math.max(...starts.slice(3))<=3,'concurrency '+starts.join(','));
});
