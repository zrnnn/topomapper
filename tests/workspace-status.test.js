import test from 'node:test';
import assert from 'node:assert/strict';
import {workflowAvailability,createWorkspaceStatus} from '../src/lib/workspace-status.js';
import {readBounded,downloadDetail} from '../src/lib/data-budget.js';

test('Workflow steps are unavailable until ready, and locked during work',()=>{
  let result=workflowAvailability();
  assert.equal(result.area.current,true);assert.equal(result.area.disabled,false);
  for(const key of ['layers','preview','export'])assert.equal(result[key].disabled,true);
  result=workflowAvailability({ready:true,view:'preview'});
  assert.equal(result.preview.current,true);assert.equal(result.export.disabled,false);
  result=workflowAvailability({ready:true,busy:true});
  assert.equal(result.export.disabled,true);assert.equal(result.area.disabled,false);
  result=workflowAvailability({ready:true,exportBusy:true});
  assert.ok(Object.values(result).every(item=>item.disabled));
  assert.equal(workflowAvailability({ready:true,view:'preview',step:'3'}).export.current,true);
});
test('Stream progress reports real byte counts without inventing compressed totals',async()=>{
  const updates=[];
  const response=new Response(new Uint8Array(256),{headers:{'Content-Length':'64','Content-Encoding':'gzip'}});
  await readBounded(response,{onProgress:p=>updates.push(p)});
  assert.deepEqual(updates[0],{loaded:0,total:null});
  assert.deepEqual(updates.at(-1),{loaded:256,total:null});
  assert.match(downloadDetail('https://example.org/api',updates.at(-1)),/example.org.*256 bytes loaded.*unknown/);
  const known=[];await readBounded(new Response(new Uint8Array(100),{headers:{'Content-Length':'100','Content-Encoding':'identity'}}),{onProgress:p=>known.push(p)});
  assert.deepEqual(known.at(-1),{loaded:100,total:100});
});
test('Active loading takes priority over ready previews, and context restores after navigation',()=>{
  const nodes=new Map();
  const card={dataset:{},open:false,showModal(){this.open=true;},close(){this.open=false;},
    querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{textContent:'',value:0,setAttribute(){},removeAttribute(){this.value=null;}});return nodes.get(selector);}};
  const status=createWorkspaceStatus({querySelectorAll:selector=>selector==='.workspace-activity'?[card]:[]});
  try{
    status.update('area',{title:'Downloading terrain',detail:'source.test',percent:12});
    let cancelled=0;
    status.update('area',{title:'Downloading terrain',percent:25,etaSeconds:12,cancel:()=>cancelled++});
    assert.equal(card.open,true);
    assert.match(nodes.get('[data-activity-value]').textContent,/25%.*15 s left in batch/);
    status.update('model',{state:'success',title:'Quick preview ready'});
    assert.equal(nodes.get('[data-activity-title]').textContent,'Downloading terrain');
    nodes.get('[data-activity-cancel]').onclick();
    assert.equal(cancelled,1);
    assert.equal(nodes.get('[data-activity-title]').textContent,'Cancelling…');
    status.update('area',{state:'success',title:'Area ready',percent:100});
    assert.equal(card.open,false);
    status.update('export',{state:'success',title:'Export ready',percent:100});
    status.focus('model');assert.equal(nodes.get('[data-activity-title]').textContent,'Quick preview ready');
    status.update('preview',{title:'Rendering'});assert.equal(nodes.get('progress').value,null);
    status.clear('preview');status.focus('area');assert.equal(nodes.get('[data-activity-title]').textContent,'Area ready');
  }finally{status.dispose();}
});

test('The five-step wizard exposes only reached setup and preview steps',()=>{
  const begin=workflowAvailability({wizard:'area'});
  assert.equal(begin.area.current,true);
  assert.equal(begin.format.disabled,false);
  assert.equal(begin.layers.disabled,true);
  assert.equal(begin.preview.disabled,true);
  const setup=workflowAvailability({wizard:'layers'});
  assert.equal(setup.layers.current,true);
  assert.equal(setup.format.complete,true);
  const ready=workflowAvailability({wizard:'area',ready:true,view:'preview',step:'3'});
  assert.equal(ready.export.current,true);
  assert.ok(ready.preview.complete&&!ready.preview.disabled);
});

test('Only visible work needs a once-per-second progress update',t=>{
  const start=t.mock.method(globalThis,'setInterval',()=>1234);
  const stop=t.mock.method(globalThis,'clearInterval',()=>{});
  const root=new EventTarget(),node={setAttribute(){},removeAttribute(){}};
  const card={dataset:{},open:false,querySelector:()=>node,showModal(){this.open=true;},close(){this.open=false;}};
  root.querySelectorAll=()=>[card];root.hidden=false;
  const panel=createWorkspaceStatus(root);
  assert.equal(start.mock.callCount(),0);
  panel.update('area',{title:'Terrain'});
  panel.update('area',{title:'Tiles'});
  assert.equal(start.mock.callCount(),1);
  root.hidden=true;root.dispatchEvent(new Event('visibilitychange'));
  assert.equal(stop.mock.callCount(),1);assert.equal(card.dataset.background,'true');
  root.hidden=false;root.dispatchEvent(new Event('visibilitychange'));
  assert.equal(start.mock.callCount(),2);
  panel.update('area',{state:'success',title:'Ready'});
  assert.equal(stop.mock.callCount(),2);
  panel.dispose();
});
