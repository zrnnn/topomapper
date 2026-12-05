import test from 'node:test';
import assert from 'node:assert/strict';
import {createGenerationProgress} from '../src/lib/generation-progress.js';

test('Parallel elevation and map work share one percentage and count each ledger once',()=>{
  const tracker=createGenerationProgress({km2:400,layers:{terrain:true,buildings:true,roads:true},mode:'3d'},()=>0);
  const start=tracker.read();
  assert.equal(start.percent,0);
  assert.ok(start.etaSeconds>0&&start.plannedBytes[1]>start.plannedBytes[0]);
  const first=tracker.update('map',{fraction:.4,downloadedBytes:1200});
  const interleaved=tracker.update('terrain',{fraction:.9,downloadedBytes:300});
  assert.ok(interleaved.percent>first.percent);
  const retry=tracker.update('map',{fraction:.1,downloadedBytes:1200});
  assert.equal(retry.percent,interleaved.percent);
  assert.equal(retry.downloadedBytes,1500);
  tracker.update('terrain',{fraction:1});
  const render=tracker.update('map',{fraction:1,downloadedBytes:1600});
  assert.ok(render.percent<100);
  assert.equal(render.plannedBytes,null);
  assert.equal(render.downloadedBytes,1900);
  assert.ok(tracker.update('render',{fraction:.95}).percent<100);
  assert.equal(tracker.update('render',{fraction:1}).percent,100);
});

test('Estimate uses observed pace, stays positive during work and expires during a stall',()=>{
  let time=0;
  const tracker=createGenerationProgress({km2:.2,layers:{terrain:true},mode:'2d'},()=>time);
  assert.equal(tracker.read().etaSeconds,6);
  time=2000;
  assert.equal(tracker.update('terrain',{fraction:.5,etaSeconds:6}).etaSeconds,8);
  time=5000;
  assert.equal(tracker.read().etaSeconds,5);
  time=20000;
  assert.equal(tracker.read().etaSeconds,null);
  assert.ok(tracker.read().percent<100);
  const cached=tracker.update('terrain',{fraction:1});
  assert.equal(cached.downloadedBytes,0);
  assert.equal(cached.etaSeconds,2);
});

test('A fast batch cannot shorten the estimate while a city building search is active',()=>{
  let time=0;
  const tracker=createGenerationProgress({km2:400,layers:{terrain:true,buildings:true,roads:true},mode:'3d',deadline:120000},()=>time);
  tracker.update('terrain',{fraction:1});
  time=7000;
  const tiles=tracker.update('map',{fraction:.55,etaSeconds:2,detailDeadline:55000});
  assert.equal(tiles.searchSeconds,48);
  assert.equal(tiles.etaSeconds,null);
  assert.ok(tiles.percent<65);
  time=43000;
  assert.equal(tracker.read().searchSeconds,12);
  assert.equal(tracker.read().percent,tiles.percent);
  const finished=tracker.update('map',{fraction:1,detailDeadline:0});
  assert.equal(finished.searchSeconds,null);
  assert.equal(finished.etaSeconds,9);
});

test('A measured slow map batch extends the estimate until it finishes or stalls',()=>{
  let time=0;
  const tracker=createGenerationProgress({km2:.2,layers:{terrain:true,roads:true},mode:'2d'},()=>time);
  tracker.update('terrain',{fraction:1});
  time=2000;
  const working=tracker.update('map',{fraction:.4,etaSeconds:12});
  assert.equal(working.etaSeconds,14);
  assert.deepEqual(working.completedPhases,['terrain']);
  time=14000;
  assert.equal(tracker.read().etaSeconds,null);
  assert.equal(tracker.read().percent,working.percent);
  assert.equal(tracker.update('map',{fraction:1}).etaSeconds,2);
});

test('Large streamed responses earn limited progress and their byte estimate grows',()=>{
  const tracker=createGenerationProgress({km2:.2,layers:{roads:true},mode:'2d'},()=>0);
  const initial=tracker.read();
  const transfer=tracker.update('map',{downloadedBytes:2*1048576});
  assert.ok(transfer.percent>0&&transfer.percent<20);
  assert.ok(transfer.plannedBytes[0]>=2&&transfer.plannedBytes[1]>initial.plannedBytes[1]);
  const drawn=tracker.update('map',{fraction:1});
  assert.equal(drawn.plannedBytes,null);
  assert.deepEqual(drawn.completedPhases,['terrain','map']);
  assert.ok(drawn.percent<100);
});
