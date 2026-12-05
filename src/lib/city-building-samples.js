import {areaPlan,splitGrid} from './area-plan.js';
import {createGeometry} from './geometry.js';
import {mapProjection} from './map-parser.js';
import {mapFailure} from './data-budget.js';

// Reverse the order of the grid bits so successive requests visit different
// quarters of the map, even if the provider can answer only a few requests.
export function cityBuildingSections(state){
  const bounds=state.renderBbox;
  const {km2}=areaPlan(bounds);
  let side=4;
  while(side<16 && km2/(side*side)>12)side*=2;
  const cells=splitGrid(bounds,side,side);
  const offset=Math.floor(side/3);
  const ordered=cells.map((_,index)=>{
    let x=0,y=0;
    for(let bit=side/2;bit>=1;bit/=2){
      const quarter=index%4;
      if(quarter&1)x+=bit;
      if(quarter&2)y+=bit;
      index=Math.floor(index/4);
    }
    return cells[(y^offset)*side+(x^offset)];
  });
  if(state.shape!=='hex' && state.shape!=='circle')return ordered;
  const geometry=createGeometry(state),frame=geometry.getClipPolygon(),project=mapProjection(state);
  return ordered.filter(({sw,ne})=>{
    const [x0,y1]=project(sw.lat,sw.lng),[x1,y0]=project(ne.lat,ne.lng);
    const intersection=geometry.clipPolygon([[x0,y0],[x1,y0],[x1,y1],[x0,y1]],frame);
    return intersection.length>=3 && Math.abs(geometry.polygonArea(intersection))>0;
  });
}

// Reserve geometry slots for the skyline even when hundreds of apartment
// buildings meet the ordinary height threshold. Each OSM object appears once.
export function citySkylineQuery({sw,ne}){
  const bbox=[sw.lat,sw.lng,ne.lat,ne.lng].map(v=>v.toFixed(7)).join(',');
  const tall='(if:number(t["height"])>=100 || number(t["building:levels"])>=34)';
  const filters=['["height"](if:number(t["height"])>=45)','["building:levels"](if:number(t["building:levels"])>=15)'];
  const terms=filters.flatMap(filter=>['way','relation'].map(t=>t+'["building"]["building"!="no"]('+bbox+')'+filter+';'));
  return '[out:json][timeout:14];('+terms.join('')+')->.highrises;'+
    '(way.highrises'+tall+';relation.highrises'+tall+';)->.towers;.towers out geom 250;(.highrises; - .towers;);out geom 500;';
}

function sectionQuery(sections,perimeter){
  // Apply the output cap to each small area, so one dense neighborhood
  // cannot use up another's allowance. Return complete relation geometries.
  const sizeFilter=perimeter>0?'(if:length()>='+perimeter+')':'';
  const statements=sections.map(({sw,ne})=>{
    const area=[sw.lat,sw.lng,ne.lat,ne.lng].map(n=>n.toFixed(7)).join(',');
    const match='["building"]["building"!="no"]('+area+')'+sizeFilter;
    return 'way'+match+';out geom 140;relation'+match+';out geom 80;';
  });
  return '[out:json][maxsize:67108864][timeout:18];'+statements.join('');
}

export async function sampleCityBuildings({state,perimeter,previous,load,accept,report,signal,firstBatchSize=8}){
  const sections=cityBuildingSections(state);
  const signature=JSON.stringify([state.renderBbox,state.shape,state.wMm,state.hMm,perimeter,state.mapFeatures.buildings.minArea]);
  const pending=[];
  if(previous?.signature===signature){
    pending.push(...previous.pending);
  }else{
    const cells=sections.map((bounds,index)=>({bounds,index,depth:0}));
    if(cells.length)pending.push(cells.slice(0,firstBatchSize));
    for(let i=firstBatchSize;i<cells.length;i+=8)pending.push(cells.slice(i,i+8));
  }
  const deferred=[];
  const coverage=()=>{
    const remaining=pending.concat(deferred);
    const unfinished=new Set(remaining.flatMap(batch=>batch.map(cell=>cell.index)));
    return {signature,checked:sections.length-unfinished.size,total:sections.length,pending:remaining};
  };
  let reason=null,limited=false,attempts=0;
  while(pending.length && !signal.aborted && attempts<80){
    const status='Sampled '+coverage().checked+' of '+sections.length+' city sections for direct OpenStreetMap buildings';
    report(status);
    const batch=pending.shift();
    attempts++;
    let result;
    try{
      result=await load(sectionQuery(batch.map(cell=>cell.bounds),perimeter),signal,message=>report(status+' · '+message));
    }catch(error){
      const failure=mapFailure(error);
      reason=error.name==='TimeoutError'?'OpenStreetMap did not finish this building batch within its time allowance':error.message;
      const queryLimit=failure==='size' || (failure==='timeout' && error.splitRecommended===true);
      if(signal.aborted || !queryLimit || error.splitRecommended===false){
        pending.unshift(batch);
        limited=true;
        break;
      }
      // Finish other districts before revisiting a provider's expensive area.
      if(batch.length>1){
        const mid=Math.ceil(batch.length/2);
        pending.push(batch.slice(0,mid),batch.slice(mid));
      }else if(batch[0].depth<2){
        const {index,bounds,depth}=batch[0];
        for(const child of splitGrid(bounds,2,2))pending.push([{index,bounds:child,depth:depth+1}]);
      }else{
        deferred.push(batch);
      }
      continue;
    }
    accept(result.elements,coverage());
  }
  const saved=coverage();
  if(!saved.pending.length)reason=null;
  else reason=signal.aborted?'Building search time allowance reached':reason||'City request allowance reached';
  return {...saved,reason,limited:limited||signal.aborted};
}
