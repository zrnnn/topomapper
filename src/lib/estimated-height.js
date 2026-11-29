import {footprintArea} from './buildings.js';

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

export function buildingRiseMm(building,metresPerMm,fallback,minimum){
  if(hasHeightEvidence(building.height))return Math.max(minimum,building.height.metres/metresPerMm);

  const area=building.footprint??building.polygons.reduce((sum,polygon)=>sum+footprintArea(polygon),0);
  const areaM2=area*metresPerMm**2/Math.max(1,building.members??1);
  // A survey block represents a neighborhood. Comparing its combined
  // area to a single house would make virtually every city block tall.
  const neighborhood=building.detailSource==='census'||building.detailSource==='urban';
  const referenceArea=neighborhood?10000:150;
  const size=Math.tanh(Math.log2(Math.max(1,areaM2)/referenceArea)/3);
  const [x,y]=building.polygons[0]?.[0]?.[0]??[0,0];
  const key=String(building.osmRef??building.id??`${Math.round(x*metresPerMm*10)}/${Math.round(y*metresPerMm*10)}`);
  const use=lowRise.has(building.buildingUse)?-1:multiStorey.has(building.buildingUse)?1:0;
  const factor=Math.max(.5,Math.min(1.5,1+.32*stableNoise(key)+.18*size+.1*use));

  // Once the print floor dominates, distribute the heights in the remaining
  // printable range. Clamping after variation would flatten most city roofs.
  const nominal=Math.max(minimum,fallback/metresPerMm);
  const low=Math.max(minimum,.5*nominal);
  return low+(factor-.5)*(1.5*nominal-low);
}
