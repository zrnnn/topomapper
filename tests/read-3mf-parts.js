import JSZip from 'jszip';
import {exportModel} from '../src/lib/model-export.js';

// Read the serialized meshes so coordinate transforms and part assignment are covered.
export async function readPartMeshes(result) {
  const file=await exportModel(result,'3mf');
  return read3mfMeshes(await file.blob.arrayBuffer());
}

export async function read3mfMeshes(bytes) {
  const zip=await JSZip.loadAsync(bytes);
  const xml=await zip.file('3D/3dmodel.model').async('string');
  const parts=new Map();
  for(const match of xml.matchAll(/<object id="\d+" name="([^"]+)"[^>]*><mesh>([\s\S]*?)<\/mesh><\/object>/g)){
    const v=[...match[2].matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g)].map(vertex=>vertex.slice(1).map(Number));
    const t=[...match[2].matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"[^>]*\/>/g)].map(face=>face.slice(1).map(Number));
    parts.set(match[1],{v,t});
  }
  return parts;
}

export async function readParts(engine,result) {
  const meshes=await readPartMeshes(result);
  return new Map([...meshes].map(([name,{v,t}])=>[name,new engine.Manifold(new engine.Mesh({
    numProp:3,vertProperties:Float32Array.from(v.flat()),triVerts:Uint32Array.from(t.flat())
  }))]));
}
