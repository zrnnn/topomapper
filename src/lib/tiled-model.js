import {tileArchive} from './tile-archive.js';
import {printableMesh} from './model.js';
import {filamentSlots} from './model-settings.js';
import {create3mf} from './three-mf.js';
import {exportModel} from './model-export.js';

export async function exportTiledModel(engine,model,format,layout,geometry,progress){
  const solids=format==='3mf'
    ?geometry.parts.map(part=>({...part,color:model.parts.find(material=>material.layer===part.layer)?.color??part.color}))
    :[{name:'Map',solid:geometry.fused}];
  const palette=format==='3mf'?[...filamentSlots(solids).keys()]:null;
  return await tileArchive(model.width,model.height,layout,format,async tile=>{
    const south=model.height-tile.bottom;
    const parts=[];
    for(const {solid,...part} of solids){
      const {min,max}=solid.boundingBox();
      if(max[0]<=tile.x||min[0]>=tile.right||max[1]<=south||min[1]>=model.height-tile.y)continue;
      // Intersect in project coordinates. Both neighbors share the same plane
      // and elevation datum, including where a colored insert crosses a seam.
      const cube=engine.Manifold.cube([tile.width,tile.height,max[2]-min[2]+2]);
      const bounds=cube.translate([tile.x,south,min[2]-1]);
      try{
        const cut=solid.intersect(bounds);
        try{
          if(cut.status()!=='NoError')throw new Error(`Could not cut ${part.name} on ${tile.id}.`);
          if(cut.isEmpty()||cut.volume()<=0)continue;
          const local=cut.translate([-tile.x,-south,0]);
          try{parts.push({...part,mesh:printableMesh(local,null)});}
          finally{local.delete();}
        }finally{cut.delete();}
      }finally{bounds.delete();cube.delete();}
    }
    if(!parts.length)return null;
    if(format==='3mf')return create3mf(parts,model.credits,{palette,bed:layout.bed});
    return (await exportModel({...model,mesh:parts[0].mesh},format)).blob;
  },progress);
}
