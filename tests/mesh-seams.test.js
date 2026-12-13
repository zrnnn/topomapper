import test from 'node:test';
import assert from 'node:assert/strict';
import {repairMeshSeams} from '../src/lib/mesh-seams.js';

// Each pair is two opposite zero-area faces on collinear points, which the
// repair removes. Filler triangles only make the mesh larger.
function mesh(pairs,filler){
  const v=[],t=[];
  for(let i=0;i<pairs;i++){
    const n=v.length;v.push([i,0,1],[i+.25,0,1],[i+.5,0,1]);
    t.push([n,n+1,n+2],[n,n+2,n+1]);
  }
  for(let i=0;i<filler;i++){
    const n=v.length;v.push([i,1,0],[i+.5,1,0],[i,2,0]);
    t.push([n,n+1,n+2]);
  }
  return {v,t};
}

test('Seam repair scales its repair budget with the mesh size',()=>{
  const repaired=repairMeshSeams(mesh(2000,96000));
  assert.equal(repaired.unrepairedFaces,0);
  assert.equal(repaired.precisionWarning,false);
  assert.equal(repaired.t.length,96000);
});

test('Seam repair reports faces it could not reach within its budget',()=>{
  const repaired=repairMeshSeams(mesh(1500,0));
  // A small mesh keeps the fixed 2400-step budget: 1200 pairs are removed.
  assert.equal(repaired.unrepairedFaces,600);
  assert.equal(repaired.t.length,600);
  assert.equal(repaired.precisionWarning,true);
});
