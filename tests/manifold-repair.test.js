import test from 'node:test';
import assert from 'node:assert/strict';
import init from 'manifold-3d';
import {manifoldMesh,tryManifoldMesh} from '../src/lib/mesh.js';

const engine=await init();engine.setup();

const corners=[[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
const faces=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];

test('Coincident duplicate vertices are merged into a closed solid',()=>{
  // Give every face its own corners, as imported or clipped meshes often do.
  const v=[],t=[];
  for(const face of faces){t.push(face.map(i=>{v.push([...corners[i]]);return v.length-1;}));}
  const solid=manifoldMesh(engine,{v,t});
  assert.equal(solid.status(),'NoError');
  assert.ok(Math.abs(solid.volume()-1)<1e-6);
  solid.delete();
});

test('A mesh that cannot be closed is skipped instead of aborting the model',()=>{
  const open={v:corners,t:faces.slice(0,-2)};
  assert.equal(tryManifoldMesh(engine,open),null);
  assert.throws(()=>manifoldMesh(engine,open),error=>error.name==='ManifoldError');
});
