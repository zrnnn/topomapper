import {footprintArea} from './buildings.js';
import {ringBounds} from './geometry.js';

// Floor counts, tile heights and heights aggregated from known roofs are
// evidence too, even when a provider labels them as estimates.
export function hasHeightEvidence(height){
  return Number.isFinite(height?.metres) && height.metres>0 &&
    height.source!=='fallback' && height.source!=='urban';
}

function stableNoise(key){
  let hash=2166136261;
  for(let i=0;i<key.length;i++)hash=Math.imul(hash^key.charCodeAt(i),16777619);
  // Mix the high and low bits so neighboring numeric IDs vary independently.
  hash=Math.imul(hash^(hash>>>16),0x85ebca6b);
  hash=Math.imul(hash^(hash>>>13),0xc2b2ae35);
  return ((hash^(hash>>>16))>>>0)/0xffffffff*2-1;
}

const lowRise=new Set(['shed','garage','garages','carport','barn','warehouse','industrial','retail']);
const multiStorey=new Set(['apartments','office','hotel','dormitory']);

// Keep a median per 120 m cell. Each estimate visits at most 25 cells, even
// when the source includes tens of thousands of measured city footprints.
export function neighborhoodHeights(buildings,metresPerMm){
  const pitch=120/metresPerMm,cells=new Map();
  for(const record of buildings){
    if(!hasHeightEvidence(record.height)||record.landmark||record.landmarkModel||record.part||
        record.members||record.height.source==='block')continue;
    for(const [outer] of record.polygons){
      const {minX,maxX,minY,maxY}=ringBounds(outer);
      const x=(minX+maxX)/2,y=(minY+maxY)/2;
      const key=Math.floor(x/pitch)+','+Math.floor(y/pitch);
      if(!cells.has(key))cells.set(key,{heights:[],x:0,y:0});
      const cell=cells.get(key);
      cell.heights.push(record.height.metres);cell.x+=x;cell.y+=y;
    }
  }
  if(!cells.size)return;
  for(const cell of cells.values()){
    const sorted=cell.heights.sort((a,b)=>a-b),n=sorted.length;
    cell.logHeight=Math.log2((sorted[(n-1)>>1]+sorted[n>>1])/2);
    cell.x/=n;cell.y/=n;cell.support=Math.min(n,6);
    delete cell.heights;
  }
  return (x,y,typical)=>{
    const col=Math.floor(x/pitch),row=Math.floor(y/pitch);
    let sum=0,support=0;
    for(let j=row-2;j<=row+2;j++)for(let i=col-2;i<=col+2;i++){
      const cell=cells.get(i+','+j);
      if(!cell)continue;
      const weight=cell.support*Math.max(0,1-Math.hypot(cell.x-x,cell.y-y)/(2*pitch));
      sum+=cell.logHeight*weight;support+=weight;
    }
    if(!support)return 0;
    const bias=Math.max(-1,Math.min(1,sum/support-Math.log2(typical)));
    return bias*Math.min(1,support/4);
  };
}

export function buildingRiseMm(building,metresPerMm,fallback,minimum,{scale=1,variation=100,nearby,polygon}={}){
  if(hasHeightEvidence(building.height)){
    return Math.max(minimum,scale*building.height.metres/metresPerMm);
  }

  const typical=scale*fallback/metresPerMm;
  if(!variation)return Math.max(minimum,typical);
  const area=polygon?footprintArea(polygon):building.footprint??building.polygons.reduce((sum,p)=>sum+footprintArea(p),0);
  const areaM2=area*metresPerMm**2/Math.max(1,building.members??1);
  const neighborhood=building.detailSource==='census'||building.detailSource==='urban';
  const size=Math.tanh(Math.log2(Math.max(1,areaM2)/(neighborhood?10000:150))/3);
  const use=lowRise.has(building.buildingUse)?-1:multiStorey.has(building.buildingUse)?1:0;
  const {minX,maxX,minY,maxY}=ringBounds((polygon??building.polygons[0])[0]);
  const x=(minX+maxX)/2,y=(minY+maxY)/2;
  const location=Math.round(x*metresPerMm*10)+'/'+Math.round(y*metresPerMm*10);
  const id=building.osmRef??building.id;
  const seed=polygon?location:(id??location);
  const noise=stableNoise(String(seed));
  const bias=.30*size+.20*use+.45*(nearby?.(x,y,fallback)??0);
  // Shift the middle of the distribution without clipping whole groups of
  // roofs to the same minimum or maximum. The factor stays within 50–150%.
  const weight=noise+(1-Math.abs(noise))*bias;
  const factor=1+.5*(variation/100)*weight;
  // Below print scale keep a small, bounded relief difference between roofs.
  const floor=minimum+(variation/100)*(.5+.5*weight)*Math.min(.08,typical/2);
  return Math.max(floor,typical*factor);
}
