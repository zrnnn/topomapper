export const emptyMapData=()=>({buildings:[],waterAreas:[],greenAreas:[],waterLines:[],roadLines:[],labels:[]});
export const NO_MAP_LAYERS='No map layers requested';

// Each checkpoint replaces whole layer arrays. The pipeline keeps the arrays
// of completed layers immutable, so only changed layers need a structured clone.
export function mapChanges(previous,current){
  const layers={};
  for(const [key,records] of Object.entries(current.data)){
    if(previous?.[key]!==records)layers[key]=records;
  }
  return {layers,status:current.status};
}
