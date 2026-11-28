// Build GPU arrays off the UI thread, then transfer their ownership to the
// renderer. Quick previews do not need a second copy of nested mesh arrays.
export function previewBuffers(mesh,parts){
  // The fused surface excludes the shared internal faces of the print parts.
  const surfaces=mesh?.colors?.length||!parts?.length?[{mesh}]:parts;
  const positions=new Float32Array(surfaces.reduce((n,part)=>n+part.mesh.t.length*9,0));
  const colors=new Float32Array(positions.length),palette=new Map();
  let offset=0;
  for(const part of surfaces)for(let i=0;i<part.mesh.t.length;i++){
    const hex=part.color||part.mesh.colors?.[i]||'#D4D6C8';
    if(!palette.has(hex))palette.set(hex,[1,3,5].map(start=>{
      const channel=parseInt(hex.slice(start,start+2),16)/255;
      return channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4;
    }));
    const color=palette.get(hex);
    for(const index of part.mesh.t[i]){
      positions.set(part.mesh.v[index],offset);
      colors.set(color,offset);
      offset+=3;
    }
  }
  return {positions,colors};
}
