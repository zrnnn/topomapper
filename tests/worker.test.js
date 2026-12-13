import test from 'node:test';
import assert from 'node:assert/strict';
import {runWorker,disposeWorkers} from '../src/lib/worker-client.js';
import {packPrintableMeshes,unpackPrintableMeshes} from '../src/lib/mesh-transfer.js';

test('Printable worker buffers preserve indexed coordinates and share the terrain-only mesh',()=>{
  const mesh={v:[[0,0,0],[1.23456789012,0,0],[1,2,3]],t:[[0,1,2]],colors:['#618D60'],precisionWarning:false};
  const transfers=[];
  const packed=packPrintableMeshes({mesh,parts:[{mesh,name:'Terrain'}]},transfers);
  assert.equal(transfers.length,2);
  const delivered=structuredClone(packed,{transfer:transfers});
  const unpacked=unpackPrintableMeshes(delivered);
  assert.deepEqual(unpacked.mesh,mesh);
  assert.equal(unpacked.parts[0].mesh,unpacked.mesh);
  const partOnly=unpackPrintableMeshes({parts:delivered.parts});
  assert.deepEqual(partOnly.parts[0].mesh,mesh);
});

test('Worker completion, cancellation and startup failures release resources', async t => {
  let instance;
  class FakeWorker {
    constructor(){ instance=this;this.terminated=false; }
    postMessage(data){this.payload=data;}
    terminate(){this.terminated=true;}
  }
  t.mock.method(globalThis,'setTimeout',globalThis.setTimeout);
  const original=globalThis.Worker;
  globalThis.Worker=FakeWorker;
  try {
    const progress=[];
    const success=runWorker('terrain',{value:1},{progress:p=>progress.push(p)});
    instance.onmessage({data:{progress:'Loading'}});
    instance.onmessage({data:{result:42}});
    assert.equal(await success,42);assert.equal(instance.terminated,false);assert.deepEqual(progress,['Loading']);
    const reused=instance;
    const controller=new AbortController();
    const pending=runWorker('terrain',{}, {signal:controller.signal});
    assert.equal(instance,reused);
    controller.abort(); await assert.rejects(pending,{name:'AbortError'});assert.ok(instance.terminated);
    await assert.rejects(runWorker('terrain',{}, {signal:controller.signal}),{name:'AbortError'});
    const failed=runWorker('mesh',{});instance.onerror({message:'Module import returned HTTP 404'});await assert.rejects(failed,/Background processing worker failed: Module import returned HTTP 404/);assert.ok(instance.terminated);
    FakeWorker.prototype.postMessage=()=>{throw new Error('Cannot clone');};
    await assert.rejects(runWorker('mesh',{}),/Cannot clone/);assert.ok(instance.terminated);
  } finally { disposeWorkers();if(original===undefined) delete globalThis.Worker;else globalThis.Worker=original; }
});

test('Map worker sends changed layers once and rebuilds full, independently usable checkpoints',async t=>{
  const {mapChanges}=await import('../src/lib/map-transfer.js');
  let worker;
  const original=globalThis.Worker;
  globalThis.Worker=class{constructor(){worker=this;}postMessage(){}terminate(){}};
  t.after(()=>{disposeWorkers();if(original===undefined)delete globalThis.Worker;else globalThis.Worker=original;});
  const data={buildings:[],waterAreas:[{id:'lake'}]},previous={data,status:{completed:['water']}};
  const checkpoints=[];
  const promise=runWorker('map',{options:{previous}},{progress:p=>checkpoints.push(p.snapshot)});
  const updated={data:{...data,buildings:[{id:'tower'}]},status:{completed:['water','buildings']}};
  const patch=mapChanges(previous.data,updated);
  assert.deepEqual(Object.keys(patch.layers),['buildings']);
  worker.onmessage({data:structuredClone({progress:{mapPatch:patch}})});
  const last=mapChanges(updated.data,updated);
  assert.deepEqual(last.layers,{});
  worker.onmessage({data:structuredClone({mapPatch:last})});
  const result=await promise;
  assert.deepEqual(checkpoints[0],updated);
  assert.deepEqual(result,updated);
  assert.equal(result.data.waterAreas,data.waterAreas);
  assert.deepEqual(data.buildings,[]);
});

test('A job finishing after disposeWorkers terminates its worker instead of parking it',async()=>{
  const created=[];
  class FakeWorker{constructor(){this.terminated=false;created.push(this);}postMessage(){}terminate(){this.terminated=true;}}
  const original=globalThis.Worker;
  globalThis.Worker=FakeWorker;
  try{
    const running=runWorker('terrain',{});
    disposeWorkers();
    created[0].onmessage({data:{result:1}});
    assert.equal(await running,1);
    assert.ok(created[0].terminated);
    // Later jobs start a fresh worker and may park it again.
    const next=runWorker('terrain',{});
    assert.equal(created.length,2);
    created[1].onmessage({data:{result:2}});
    assert.equal(await next,2);
    assert.equal(created[1].terminated,false);
  }finally{disposeWorkers();if(original===undefined)delete globalThis.Worker;else globalThis.Worker=original;}
});
