// Preserve the full coordinate precision of indexed exports in transferable
// buffers. The renderer and the solid engine can keep their own mesh layouts.
export function packPrintableMeshes(model,transfers){
  return convertMeshes(model,({v,t,colors,precisionWarning,unrepairedFaces})=>{
    const vertices=new Float64Array(v.length*3);
    const triangles=new Uint32Array(t.length*3);
    v.forEach((point,index)=>vertices.set(point,index*3));
    t.forEach((face,index)=>triangles.set(face,index*3));
    transfers.push(vertices.buffer,triangles.buffer);
    return {vertices,triangles,colors,precisionWarning,...(unrepairedFaces?{unrepairedFaces}:{})};
  });
}

export function unpackPrintableMeshes(model){
  const triples=values=>Array.from({length:values.length/3},(_,index)=>{
    const i=index*3;
    return [values[i],values[i+1],values[i+2]];
  });
  return convertMeshes(model,mesh=>{
    if(!mesh.vertices)return mesh;
    const {vertices,triangles,colors,precisionWarning,unrepairedFaces}=mesh;
    return {v:triples(vertices),t:triples(triangles),colors,precisionWarning,...(unrepairedFaces?{unrepairedFaces}:{})};
  });
}

// A colored fused mesh already has the visible exterior. Without face colors
// the renderer uses the named parts, so it only needs those meshes.
export function displayMeshSource(mesh,parts){
  return mesh?.colors?.length||!parts?.length?{mesh}:{parts};
}

export function meshRows(mesh,kind){
  const packed=kind==='vertices'?mesh.vertices:mesh.triangles;
  const rows=kind==='vertices'?mesh.v:mesh.t;
  return packed?{
    length:packed.length/3,
    at:(row,col)=>packed[3*row+col]
  }:{
    length:rows.length,
    at:(row,col)=>rows[row][col]
  };
}

// Yield bounded strings so the 3MF writer can compress each one immediately.
export function* meshTextBatches(rows,write){
  const {at,length}=rows;
  const batchSize=4096;
  for(let start=0;start<length;start+=batchSize){
    const batch=[];
    for(let i=start;i<Math.min(start+batchSize,length);i++)batch.push(write(at(i,0),at(i,1),at(i,2)));
    yield batch.join('');
  }
}

function convertMeshes({mesh,parts,...model},convert){
  // Terrain-only models use the same mesh for the assembly and its one part.
  const fused=mesh&&convert(mesh);
  return {...model,mesh:fused,parts:parts?.map(part=>({...part,mesh:part.mesh===mesh?fused:convert(part.mesh)}))};
}
