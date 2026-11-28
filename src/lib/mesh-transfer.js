// Preserve the full coordinate precision of indexed exports in transferable
// buffers. The renderer and the solid engine can keep their own mesh layouts.
export function packPrintableMeshes(model,transfers){
  return convertMeshes(model,({v,t,colors,precisionWarning})=>{
    const vertices=new Float64Array(v.length*3);
    const triangles=new Uint32Array(t.length*3);
    v.forEach((point,index)=>vertices.set(point,index*3));
    t.forEach((face,index)=>triangles.set(face,index*3));
    transfers.push(vertices.buffer,triangles.buffer);
    return {vertices,triangles,colors,precisionWarning};
  });
}

export function unpackPrintableMeshes(model){
  const triples=values=>Array.from({length:values.length/3},(_,index)=>{
    const i=index*3;
    return [values[i],values[i+1],values[i+2]];
  });
  return convertMeshes(model,mesh=>{
    if(!mesh.vertices)return mesh;
    const {vertices,triangles,colors,precisionWarning}=mesh;
    return {v:triples(vertices),t:triples(triangles),colors,precisionWarning};
  });
}

function convertMeshes({mesh,parts,...model},convert){
  // Terrain-only models use the same mesh for the assembly and its one part.
  const fused=mesh&&convert(mesh);
  return {...model,mesh:fused,parts:parts?.map(part=>({...part,mesh:part.mesh===mesh?fused:convert(part.mesh)}))};
}
