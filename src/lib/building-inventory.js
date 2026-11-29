// A whole-city building census needs one location per footprint, not every
// vertex of every wall. Keep only print-space bins once a section is checked.
import polygonClipping from 'polygon-clipping';
import {splitGrid,areaPlan} from './area-plan.js';
import {mapProjection} from './map-parser.js';
import {createGeometry,ringBounds} from './geometry.js';
import {mapFailure} from './data-budget.js';
import {boxRing} from './building-shapes.js';
import {completeNeighborhoods} from './neighborhood-layout.js';

// Keep the original representative plus an observed point in each quadrant.
// A street can cover the representative while the other houses sit on clear land.
export function locationBins(state){
  const pitch=Math.max(.8,Math.max(state.wMm,state.hMm)/192),cols=Math.ceil(state.wMm/pitch),rows=Math.ceil(state.hMm/pitch);
  const cells=new Map();
  function record(key,x,y){
    let bin=cells.get(key);
    if(!bin){bin=[key,0,0,0,x,y,Array(8).fill(null)];cells.set(key,bin);}
    return bin;
  }
  function consider(bin,x,y){
    const cx=(bin[0]%cols+.5)*pitch,cy=(Math.floor(bin[0]/cols)+.5)*pitch;
    const dx=x-cx,dy=y-cy;
    if(dx*dx+dy*dy<(bin[4]-cx)**2+(bin[5]-cy)**2){bin[4]=x;bin[5]=y;}
    const slot=2*(Number(dx>=0)+2*Number(dy>=0));
    const qx=cx+(dx>=0?.25:-.25)*pitch,qy=cy+(dy>=0?.25:-.25)*pitch,alternates=bin[6];
    if(alternates[slot]===null||(x-qx)**2+(y-qy)**2<(alternates[slot]-qx)**2+(alternates[slot+1]-qy)**2){
      alternates[slot]=x;alternates[slot+1]=y;
    }
  }
  function merge(c){
    const [key,n,sx,sy,x,y,other]=c,bin=record(key,x,y);
    bin[1]+=n;bin[2]+=sx;bin[3]+=sy;
    consider(bin,x,y);
    for(let i=0;i<(other?.length??0);i+=2)if(other[i]!=null)consider(bin,other[i],other[i+1]);
  }
  function add(x,y){
    if(x<0||y<0||x>state.wMm||y>state.hMm)return;
    const key=Math.min(cols-1,Math.floor(x/pitch))+cols*Math.min(rows-1,Math.floor(y/pitch)),bin=record(key,x,y);
    bin[1]++;bin[2]+=x;bin[3]+=y;consider(bin,x,y);
  }
  return {add,merge,values:()=>[...cells.values()]};
}

export function buildingLocationQuery({sw,ne}){
  const box=[sw.lat,sw.lng,ne.lat,ne.lng].map(v=>v.toFixed(7)).join(',');
  const filter='["building"]["building"!="no"]('+box+')';
  return '[out:csv(::type,::lat,::lon,::count;false)][timeout:22];(way'+filter+';relation'+filter+';);out center qt;out count;';
}

export function readBuildingLocations(bytes,state,section){
  const raw=new TextDecoder().decode(bytes).trimEnd(),footer=raw.slice(raw.lastIndexOf('\n')+1).replace(/\r$/,'');
  const count=/^count\t\t\t(\d+)$/.exec(footer);
  if(!count)throw new Error('Incomplete building-location download (missing final count)');
  const project=mapProjection(state),geometry=createGeometry(state),frame=geometry.getClipPolygon();
  const {sw,ne}=section,edge=state.renderBbox.ne;
  let cursor=0,rows=0,observed=0;
  const bins=locationBins(state);
  while(cursor<raw.length-footer.length){
    const end=raw.indexOf('\n',cursor);
    if(end<0)break;
    const line=raw.slice(cursor,end).trimEnd().split('\t');
    cursor=end+1;
    const lat=Number(line[1]),lon=Number(line[2]);
    if(!['way','relation'].includes(line[0])||!line[1]||!line[2]||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)
      throw new Error('Invalid building location in map response');
    rows++;
    // Ways can be returned in more than one bounding box. Assign each
    // centre to exactly one section, including the outermost north/east edge.
    if(lat<sw.lat||lon<sw.lng||lat>ne.lat||lon>ne.lng||(lat===ne.lat&&ne.lat!==edge.lat)||(lon===ne.lng&&ne.lng!==edge.lng))continue;
    const [x,y]=project(lat,lon);
    if(!geometry.isInShape(x,y,frame))continue;
    bins.add(x,y);
    observed++;
  }
  if(rows!==Number(count[1]))throw new Error('Incomplete building-location download (row count mismatch)');
  return {cells:bins.values(),observed};
}

export async function surveyBuildingLocations(state,{previous,load,signal,report=()=>{}}){
  const signature=JSON.stringify([state.renderBbox,state.wMm,state.hMm,state.shape]);
  const prior=previous?.signature===signature?previous:null;
  const side=Math.min(8,Math.max(1,Math.ceil(Math.sqrt(areaPlan(state.renderBbox).km2/125))));
  const sections=splitGrid(state.renderBbox,side,side);
  // Interleave quadrants so an interrupted survey reaches across the city.
  const rank=i=>{
    let x=i%side,y=Math.floor(i/side),v=0;
    for(let bit=1;bit<side;bit*=2)v=v*4+Number(!!(x&bit))+2*Number(!!(y&bit));
    return v;
  };
  const pending=prior?prior.pending.slice():sections.map((bounds,i)=>({bounds,depth:0,rank:rank(i)})).sort((a,b)=>a.rank-b.rank);
  const done=prior?.done.slice()??[],bins=locationBins(state);
  for(const c of prior?.cells??[])bins.merge(c);
  let observed=prior?.observed??0,reason=null;
  const wait=[];
  while(pending.length && !signal.aborted){
    const item=pending.shift();
    try{
      const result=await load(buildingLocationQuery(item.bounds),signal,
        message=>report(`Building locations · ${done.length}/${done.length+pending.length+1+wait.length} sections · ${message}`),
        bytes=>readBuildingLocations(bytes,state,item.bounds));
      for(const c of result.cells)bins.merge(c);
      observed+=result.observed;done.push(item.bounds);
    }catch(error){
      reason=error.message;
      if(!signal.aborted && item.depth<2 && error.splitRecommended!==false &&
        (mapFailure(error)==='size'||error.splitRecommended===true)){
        pending.push(...splitGrid(item.bounds,2,2).map(bounds=>({bounds,depth:item.depth+1})));continue;
      }
      wait.push(item);
      if(signal.aborted||error.splitRecommended===false||['quota','unavailable'].includes(mapFailure(error)))break;
    }
  }
  pending.push(...wait);
  return {signature,cells:bins.values(),observed,done,pending,reason:pending.length?(signal.aborted?'Building-location time allowance reached':reason):null};
}

// Coarsen the spatial bins together until every occupied district fits the
// geometry budget. Preserve actual sample locations as alternative anchors
// when the group's centre falls on a detailed roof, a street or open water.
export function inventoryBlocks(state,inventory,options){
  const {maxPatches,isClear,roofAt=()=>false,osmAnchors}=options;
  if(maxPatches<1||!inventory.cells.length)return {patches:[],unplaced:inventory.observed,unplacedGroups:inventory.cells.length,coveredGroups:0};
  const fine=Math.max(.8,Math.max(state.wMm,state.hMm)/192);
  let pitch=Math.max(1.3,Math.sqrt(state.wMm*state.hMm/maxPatches)*.65),groups;
  do{
    groups=new Map();
    for(const cell of inventory.cells){
      const [,n,sx,sy]=cell,x=sx/n,y=sy/n,col=Math.floor(x/pitch),row=Math.floor(y/pitch),key=col+':'+row;
      let group=groups.get(key);
      if(!group){group={key,col,row,cells:[],count:0,x:0,y:0};groups.set(key,group);}
      group.cells.push(cell);group.count+=n;group.x+=sx;group.y+=sy;
    }
    if(groups.size<=maxPatches)break;
    pitch*=Math.max(1.08,Math.sqrt(groups.size/maxPatches));
  }while(true);
  const geometry=createGeometry(state),frame=geometry.getClipPolygon();
  const placedAt=new Map();
  function occupiedKeys(ring){
    const box=ringBounds(ring),keys=[];
    for(let row=Math.floor(box.minY/pitch);row<=Math.floor(box.maxY/pitch);row++)
      for(let col=Math.floor(box.minX/pitch);col<=Math.floor(box.maxX/pitch);col++)keys.push(col+':'+row);
    return keys;
  }
  const patches=[],minWidth=Math.max(.51,Math.sqrt(state.mapFeatures.buildings.minArea||.25)+.01);
  const missing=[];
  let coveredGroups=0;
  for(const g of groups.values()){
    const cx=g.x/g.count,cy=g.y/g.count;
    let xx=0,xy=0,yy=0;
    for(const [,n,sx,sy] of g.cells){
      const dx=sx/n-cx,dy=sy/n-cy;
      xx+=n*dx*dx;xy+=n*dx*dy;yy+=n*dy*dy;
    }
    const angle=Math.atan2(2*xy,xx-yy)/2,cos=Math.cos(angle),sin=Math.sin(angle);
    const width=Math.min(pitch*.78,Math.max(minWidth,Math.sqrt(g.count)*fine*.19));
    const height=Math.min(pitch*.65,Math.max(minWidth,width*.72));
    g.cells.sort((a,b)=>b[1]-a[1]);
    let placed=false;
    // Try centred blocks first. At a kerb or frame edge, a small offset can
    // leave a printable square that still contains the observed centre.
    const shift=minWidth*.28;
    const offsets=[[0,0],[-shift,0],[shift,0],[0,-shift],[0,shift]];
    for(const [ox,oy] of offsets){
      if(placed)break;
      for(const c of g.cells){
        // The stored anchor is an observed building centre, even for concave clusters.
        const x=c[4]+ox,y=c[5]+oy;
        const sizes=(ox||oy||width===minWidth&&height===minWidth)?[[minWidth,minWidth]]:[[width,height],[minWidth,minWidth]];
        for(const [w,h] of sizes){
          if(Math.min(w,h)<minWidth)continue;
          const ring=boxRing(-w/2,-h/2,w/2,h/2).map(([u,v])=>[x+u*cos-v*sin,y+u*sin+v*cos]);
          if(ring.some(([px,py])=>px<0||py<0||px>state.wMm||py>state.hMm||!geometry.isInShape(px,py,frame)))continue;
          const patch={polygons:[[ring]]};
          const osm=osmAnchors?.get(c[0]);
          if(!isClear(patch,!!osm&&osm[4]===c[4]&&osm[5]===c[5]))continue;
          const keys=occupiedKeys(ring);
          if(keys.some(key=>placedAt.get(key)?.some(other=>polygonClipping.intersection(other,patch.polygons).length)))continue;
          for(const key of keys){
            if(!placedAt.has(key))placedAt.set(key,[]);
            placedAt.get(key).push(patch.polygons);
          }
          g.primaryCell=c[0];
          patches.push({...patch,id:'census/'+g.key,detailSource:'census',name:'Mapped neighborhood buildings',
            footprint:w*h,height:{metres:9,estimated:true,source:'fallback'}});
          placed=true;break;
        }
        if(placed)break;
      }
    }
    if(!placed){
      if(g.cells.some(c=>roofAt(c[4],c[5])))coveredGroups++;
      else missing.push(g);
    }
  }
  return completeNeighborhoods(state,{patches,missing,coveredGroups,groups,fine,pitch,minWidth,geometry,frame},options);

}
