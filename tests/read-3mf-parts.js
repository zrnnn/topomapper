import JSZip from 'jszip';
import {exportModel} from '../src/lib/model-export.js';

// Read the serialized meshes so coordinate transforms and part assignment are covered.
export async function readParts(engine,result) {
  const file=await exportModel(result,'3mf');
  const zip=await JSZip.loadAsync(await file.blob.arrayBuffer());
  const xml=await zip.file('3D/3dmodel.model').async('string');
  const parts=new Map();
  for(const match of xml.matchAll(/<object id="\d+" name="([^"]+)"[^>]*><mesh>([\s\S]*?)<\/mesh><\/object>/g)){
    const vertices=[...match[2].matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g)].flatMap(v=>v.slice(1).map(Number));
    const faces=[...match[2].matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"[^>]*\/>/g)].flatMap(t=>t.slice(1).map(Number));
    parts.set(match[1],new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:Float32Array.from(vertices),triVerts:Uint32Array.from(faces)})));
  }
  return parts;
}
