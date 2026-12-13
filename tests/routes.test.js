import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRouteFile,routeBounds,projectRoutes,simplifyLine,routeStats} from '../src/lib/routes.js';

const gpx=`<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Watch" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Morning &amp; hill</name></metadata>
  <wpt lat="46.0" lon="7.7"><name>Hut</name></wpt>
  <trk><name>Track</name><trkseg>
    <trkpt lat="46.0200" lon="7.7400"><ele>1600</ele></trkpt>
    <trkpt lat='46.0210' lon='7.7410'><ele>1650</ele></trkpt>
    <trkpt lat="46.0220" lon="7.7420"><ele>1649</ele></trkpt>
  </trkseg><trkseg><trkpt lat="46.03" lon="7.75"/><trkpt lat="46.031" lon="7.751"/></trkseg></trk>
</gpx>`;

test('GPX tracks and segments are parsed with names and elevation',()=>{
  const route=parseRouteFile(gpx,'ride.gpx');
  assert.equal(route.name,'Morning & hill');
  assert.equal(route.lines.length,2);
  assert.deepEqual(route.lines[0][1],[46.021,7.741,1650]);
  assert.equal(route.lines[1][0][2],null);
  assert.equal(route.stats.climbMetres,50);
  assert.ok(route.stats.km>.2&&route.stats.km<.5);
});

test('GPX routes, KML and GeoJSON lines are accepted',()=>{
  const rte=parseRouteFile('<gpx><rte><rtept lat="1" lon="2"/><rtept lat="1.1" lon="2.1"/></rte></gpx>','course.gpx');
  assert.equal(rte.name,'course');assert.equal(rte.lines[0].length,2);
  const kml=parseRouteFile('<kml><Document><name>Lap</name><Placemark><LineString><coordinates>7.1,46.1,500 7.2,46.2,510</coordinates></LineString></Placemark></Document></kml>');
  assert.equal(kml.name,'Lap');assert.deepEqual(kml.lines[0][0],[46.1,7.1,500]);
  const geo=parseRouteFile(JSON.stringify({type:'FeatureCollection',features:[{type:'Feature',properties:{name:'Ring'},geometry:{type:'MultiLineString',coordinates:[[[7,46],[7.1,46.1]],[[8,47],[8.1,47.1]]]}}]}));
  assert.equal(geo.name,'Ring');assert.equal(geo.lines.length,2);
});

test('Files without a usable line are rejected with a clear message',()=>{
  assert.throws(()=>parseRouteFile('<gpx><wpt lat="1" lon="2"/></gpx>'),/no track/);
  assert.throws(()=>parseRouteFile('hello'),/Unsupported/);
  assert.throws(()=>parseRouteFile('<gpx><trk><trkseg><trkpt lat="91" lon="2"/><trkpt lat="1" lon="2"/></trkseg></trk></gpx>'),/no track/);
});

test('Routes are framed, simplified and clipped to the map frame',()=>{
  const {lines}=parseRouteFile(gpx);
  const bounds=routeBounds(lines);
  assert.ok(bounds.sw.lat<46.02&&bounds.ne.lat>46.031&&bounds.sw.lng<7.74&&bounds.ne.lng>7.751);
  const straight=[[0,0],[1,.001],[2,0],[3,.002],[4,0]];
  assert.deepEqual(simplifyLine(straight,.03),[[0,0],[4,0]]);
  const state={wMm:100,hMm:100,shape:'rect',renderBbox:{sw:{lat:46.02,lng:7.74},ne:{lat:46.025,lng:7.745}}};
  const projected=projectRoutes(state,[[[46.0225,7.73],[46.0225,7.75]]]);
  assert.equal(projected.length,1);
  for(const [x,y] of projected[0]){assert.ok(x>=-1e-9&&x<=100+1e-9);assert.ok(y>0&&y<100);}
  assert.deepEqual(routeStats([]),{km:0,climbMetres:0,points:0,lines:0});
});

test('Route lines are cut at sheet edges for multi-plate exports',async()=>{
  const {clipLinesToRect}=await import('../src/lib/routes.js');
  const pieces=clipLinesToRect([[[-5,5],[5,5],[15,5],[15,15]]],{x:0,y:0,width:10,height:10});
  assert.deepEqual(pieces,[[[0,5],[5,5],[10,5]]]);
  assert.deepEqual(clipLinesToRect([[[20,20],[30,30]]],{x:0,y:0,width:10,height:10}),[]);
});

test('Bundled example routes parse and keep their OSM credit',async()=>{
  const {readFile}=await import('node:fs/promises');
  const {SAMPLE_ROUTES}=await import('../src/lib/sample-routes.js');
  for(const sample of Object.values(SAMPLE_ROUTES)){
    const text=await readFile(new URL(sample.url));
    const route=parseRouteFile(String(text),sample.file);
    assert.ok(route.stats.km>3&&route.stats.km<7,sample.file);
    assert.match(String(text),/OpenStreetMap contributors/);
  }
});

test('Missing coordinates are skipped, names prefer the track and decode entities',()=>{
  const route=parseRouteFile('<gpx><wpt lat="1" lon="2"><name>Parking</name></wpt><trk><name>Z&#252;rich &#x2013; Uetliberg</name><trkseg><trkpt lon="7.7"/><trkpt lat="46" lon="7.7"><ele></ele></trkpt><trkpt lat="46.1" lon="7.8"/><!--<trkpt lat="0" lon="0"/>--></trkseg></trk></gpx>');
  assert.equal(route.name,'Zürich – Uetliberg');
  assert.deepEqual(route.lines[0],[[46,7.7,null],[46.1,7.8,null]]);
  assert.throws(()=>parseRouteFile('{"type":"LineString","coordinates":[1,2,3]}'),/no track/);
});

test('Long regular logs simplify quickly and clipping leaves no dots',async()=>{
  const {clipLinesToRect}=await import('../src/lib/routes.js');
  const saw=Array.from({length:100000},(_,i)=>[i*.01,i%2?.05:0]);
  const start=performance.now();
  simplifyLine(saw,.03);
  assert.ok(performance.now()-start<3000);
  assert.deepEqual(clipLinesToRect([[[-1,-1],[0,0],[-1,1]]],{x:0,y:0,width:10,height:10}),[]);
});
