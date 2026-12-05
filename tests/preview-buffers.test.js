import test from 'node:test';
import assert from 'node:assert/strict';
import {previewBuffers} from '../src/lib/preview-buffers.js';
import {packPrintableMeshes} from '../src/lib/mesh-transfer.js';

const mesh={
  v:[[0,0,0],[1,0,0],[0,1,0],[1,1,0],[88,90,100]],
  t:[[0,1,2],[2,1,3],[0,2,1]],
  colors:['#FF0000','#0000FF','#FF0000']
};
const row=(values,index)=>Array.from(values.subarray(3*index,3*index+3));

test('Indexed preview preserves triangle coordinates and splits only color boundaries',()=>{
  const view=previewBuffers(mesh);
  assert.equal(view.positions.length/3,6);
  assert.deepEqual(Array.from(view.indices,index=>row(view.positions,index)),mesh.t.flatMap(face=>face.map(index=>mesh.v[index])));
  assert.deepEqual(Array.from(view.indices,index=>row(view.colors,index)),
    [[1,0,0],[1,0,0],[1,0,0],[0,0,1],[0,0,1],[0,0,1],[1,0,0],[1,0,0],[1,0,0]]);
  const packed=packPrintableMeshes({mesh},[]);
  assert.deepEqual(previewBuffers(packed.mesh),view);
});

test('Preview layers keep separate vertices even when they share a color',()=>{
  const view=previewBuffers({...mesh,faceLayers:[0,1,0],colors:mesh.colors.map(()=>'#FF0000')});
  assert.equal(view.positions.length/3,6);
  assert.deepEqual(Array.from(view.indices,index=>view.layers[index]),[0,0,0,1,1,1,0,0,0]);
  assert.deepEqual(Array.from(view.indices,index=>row(view.colors,index)),mesh.t.flatMap(()=>[[1,0,0],[1,0,0],[1,0,0]]));
});

test('A dense uniform terrain transfers less than 40% of its expanded preview buffers',()=>{
  const side=50,v=[],t=[];
  for(let y=0;y<side;y++)for(let x=0;x<side;x++){
    const index=y*side+x;
    v.push([x,y,x/10]);
    if(x+1<side&&y+1<side)t.push([index,index+1,index+side],[index+1,index+side+1,index+side]);
  }
  const {positions,colors,indices}=previewBuffers({v,t});
  const expandedBytes=t.length*3*3*2*Float32Array.BYTES_PER_ELEMENT;
  assert.equal(indices.length,t.length*3);
  assert.equal(positions.length,v.length*3);
  assert.ok(positions.buffer.byteLength+colors.buffer.byteLength+indices.buffer.byteLength<=expandedBytes*.4);
});
