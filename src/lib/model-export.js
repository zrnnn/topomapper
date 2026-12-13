import {EXPORT_NOTICE, stlOrigin} from './export-origin.js';
import {create3mf} from './three-mf.js';
import {fileMeshPositions,repairMeshSeams,visitCoincidentVertices} from './mesh-seams.js';
import {meshTextBatches,meshRows,unpackPrintableMeshes} from './mesh-transfer.js';

export async function exportModel(model,format) {
  if(model.previewOnly)throw new Error('Prepare the printable model before exporting. Quick previews are not printable solids.');
  if(format==='3mf')return {blob:await create3mf(model.parts,model.credits),name:'Topomapper.3mf'};
  if(format!=='obj'&&format!=='stl')throw new Error('Unsupported 3D format.');
  let mesh=model.mesh;
  if(!mesh||!meshRows(mesh,'triangles').length)throw new Error('Build the 3D preview before exporting.');
  let points=fileMeshPositions(mesh),faces=meshRows(mesh,'triangles');
  // STL drops indices and some OBJ readers weld vertices at import.
  // Only expand the packed mesh for repair if the precise topology needs it.
  if(needsStlRepair(points,faces)){
    mesh=repairMeshSeams(unpackPrintableMeshes({mesh}).mesh,{stl:true});
    points=fileMeshPositions(mesh);
    faces=meshRows(mesh,'triangles');
  }
  const warning=mesh.precisionWarning?(mesh.unrepairedFaces?`${mesh.unrepairedFaces} zero-area face${mesh.unrepairedFaces===1?'':'s'} could not be repaired. `:'')+'Some exported edges meet at the same coordinates. Check for a repair notice in your reader or download 3MF.':'';
  if(format==='obj'){
    const credits=model.credits?'# '+model.credits.replace(/[\r\n]/g,' ')+'\n':'';
    const chunks=[`# Topomapper · millimetres · fused geometry\n# ${EXPORT_NOTICE}\n`,credits,
      ...meshTextBatches(meshRows(mesh,'vertices'),(x,y,z)=>`v ${x} ${y} ${z}\n`),
      ...meshTextBatches(meshRows(mesh,'triangles'),(a,b,c)=>`f ${a+1} ${b+1} ${c+1}\n`)];
    return {blob:new Blob(chunks,{type:'text/plain'}),name:'Topomapper.obj',warning};
  }
  const headerBuffer=new ArrayBuffer(84);
  const header=stlOrigin(model.landmarkCount, model.credits);
  new Uint8Array(headerBuffer,0,80).set(new TextEncoder().encode(header).subarray(0,80));
  const chunks=[headerBuffer],batchSize=16384;
  const batch=new DataView(new ArrayBuffer(50*Math.min(batchSize,faces.length)));
  const normal=new Float64Array(3);
  let count=0;
  for(let i=0;i<faces.length;i++){
    const a=3*faces.at(i,0),b=3*faces.at(i,1),c=3*faces.at(i,2);
    // Coincident vertices cannot be represented in a binary STL face.
    if(samePoint(points,a,b)||samePoint(points,b,c)||samePoint(points,c,a))continue;
    const length=faceNormal(points,a,b,c,normal)||1;
    let offset=50*(count%batchSize);
    for(let axis=0;axis<3;axis++){
      batch.setFloat32(offset,normal[axis]/length,true);
      offset+=4;
    }
    for(const vertex of [a,b,c])for(let axis=0;axis<3;axis++){
      batch.setFloat32(offset,points[vertex+axis],true);
      offset+=4;
    }
    count++;
    // Blob snapshots the bytes, allowing the same batch to be filled again.
    if(count%batchSize===0)chunks.push(new Blob([batch]));
  }
  if(count%batchSize)chunks.push(new Blob([new Uint8Array(batch.buffer,0,50*(count%batchSize))]));
  new DataView(headerBuffer).setUint32(80,count,true);
  return {blob:new Blob(chunks,{type:'application/sla'}),name:'Topomapper.stl',warning};
}

const samePoint=(points,a,b)=>points[a]===points[b]&&points[a+1]===points[b+1]&&points[a+2]===points[b+2];

function faceNormal(points,a,b,c,out){
  const ux=points[b]-points[a],uy=points[b+1]-points[a+1],uz=points[b+2]-points[a+2];
  const vx=points[c]-points[a],vy=points[c+1]-points[a+1],vz=points[c+2]-points[a+2];
  out[0]=uy*vz-uz*vy;
  out[1]=uz*vx-ux*vz;
  out[2]=ux*vy-uy*vx;
  return Math.hypot(out[0],out[1],out[2]);
}

function needsStlRepair(points,faces){
  if(visitCoincidentVertices(points,()=>true))return true;
  const normal=new Float64Array(3);
  for(let i=0;i<faces.length;i++){
    if(!faceNormal(points,3*faces.at(i,0),3*faces.at(i,1),3*faces.at(i,2),normal))return true;
  }
  return false;
}
