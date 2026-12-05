import {Zip,ZipDeflate,ZipPassThrough,strToU8} from 'fflate';
import {layoutTiles} from './print-layout.js';

export async function tileArchive(width,height,layout,format,encode,progress=()=>{}){
  const tiles=layoutTiles(width,height,layout),chunks=[];
  const zip=new Zip((error,chunk)=>{if(error)throw error;chunks.push(chunk);});
  const entries=[];
  const add=(name,bytes,compress)=>{
    const file=compress?new ZipDeflate(name,{level:3}):new ZipPassThrough(name);
    zip.add(file);file.push(bytes,true);
  };
  try{
    for(const [index,tile] of tiles.entries()){
      progress({percent:Math.round(index/tiles.length*100),detail:`Preparing ${tile.id} · piece ${index+1} of ${tiles.length}`});
      const blob=await encode(tile);
      const name=blob?`Topomapper-${tile.id}.${format}`:null;
      if(name)add(name,new Uint8Array(await blob.arrayBuffer()),['svg','obj','dxf','stl'].includes(format));
      entries.push({...tile,file:name});
    }
    if(!entries.some(entry=>entry.file))throw new Error('There are no selected features on these sheets.');
    add('assembly.json',strToU8(JSON.stringify({units:'mm',origin:'northwest',width,height,...layout,tiles:entries},null,2)));
    add('Assembly.txt',strToU8(`Finished map: ${width} × ${height} mm. Layout: ${layout.columns} across × ${layout.rows} down.\nPlace R1-C1 at the northwest corner. Columns increase eastward, rows southward. Keep all pieces at 100% and in the same orientation. Empty positions are listed in assembly.json. For printing, choose your own printer and check brim and prime tower clearance.\n`));
    zip.end();
    return {blob:new Blob(chunks,{type:'application/zip'}),name:`Topomapper-${layout.columns}x${layout.rows}-${format}.zip`};
  }catch(error){zip.terminate();throw error;}
}
