// Complete the print-scale layout using only observed building locations.
// Detailed buildings can block a proposal; only generalized blocks can grow.
import polygonClipping from 'polygon-clipping';
import {ringBounds} from './geometry.js';
import {onMappedFootprint,rectangleProbe} from './footprint-mask.js';
import {boxRing} from './building-shapes.js';
import {footprintArea} from './buildings.js';

function inside(ring,x,y){
  let hit=false;
  for(let i=1;i<ring.length;i++){
    const [ax,ay]=ring[i-1],[bx,by]=ring[i];
    if((ay>y)!==(by>y) && x<(bx-ax)*(y-ay)/(by-ay)+ax)hit=!hit;
  }
  return hit;
}

const vertexCount=r=>r.polygons[0][0].length;

function neighborhoodIndex(pitch){
  const buckets=new Map();
  function visit(box,fn){
    for(let row=Math.floor(box.minY/pitch);row<=Math.floor(box.maxY/pitch);row++)
      for(let col=Math.floor(box.minX/pitch);col<=Math.floor(box.maxX/pitch);col++)fn(col+':'+row);
  }
  return {
    update(host){
      // A host can only grow. The occupied buckets never need to be removed.
      visit(ringBounds(host.record.polygons[0][0]),key=>{
        if(!buckets.has(key))buckets.set(key,new Set());
        buckets.get(key).add(host);
      });
    },
    near(box){
      const hosts=new Set();
      visit(box,key=>{for(const host of buckets.get(key)??[])hosts.add(host);});
      return hosts;
    }
  };
}

function anchors(cell,includeAlternates){
  const points=[[cell[4],cell[5]]],extra=cell[6]??[];
  if(includeAlternates)for(let i=0;i<extra.length;i+=2){
    if(extra[i]!=null&&!points.some(([x,y])=>x===extra[i]&&y===extra[i+1]))points.push([extra[i],extra[i+1]]);
  }
  return points;
}

// Choose a facade long enough to accept the full width of the addition.
// Both sides of the socket must land inside the host. A corner touch would
// leave a pinched or disconnected extrusion in the printable solid.
function connection(host,x,y,half,reach){
  const ring=host.record.polygons[0][0];
  let best;
  for(let i=1;i<ring.length;i++){
    const [ax,ay]=ring[i-1],[bx,by]=ring[i],dx=bx-ax,dy=by-ay,length=Math.hypot(dx,dy);
    if(length<2*half)continue;
    const u=Math.max(half,Math.min(length-half,((x-ax)*dx+(y-ay)*dy)/length));
    const qx=ax+dx*u/length,qy=ay+dy*u/length,dist=Math.hypot(x-qx,y-qy);
    if(dist<1e-6||dist>reach||(best&&best.dist<=dist))continue;
    const ux=(x-qx)/dist,uy=(y-qy)/dist,back=half*.9;
    const sx=qx-ux*back,sy=qy-uy*back;
    if(!inside(ring,sx-uy*half,sy+ux*half)||!inside(ring,sx+uy*half,sy-ux*half))continue;
    const ex=x+ux*half,ey=y+uy*half;
    const points=[[sx-uy*half,sy+ux*half],[ex-uy*half,ey+ux*half],
      [ex+uy*half,ey-ux*half],[sx+uy*half,sy-ux*half]];
    best={host,dist,ring:[...points,points[0]]};
  }
  return best;
}

// When an individual shed is too narrow, a short printable extension can
// represent it on an adjacent ordinary roof. Keep the host's original facade
// as the reference so subsequent sheds cannot grow a chain across open land.
export function attachSmallRoofs(hosts,small,{minWidth,allowed,pointBudget}){
  const index=neighborhoodIndex(2);
  const all=hosts.map(source=>({source,record:source}));
  for(const host of all)index.update(host);
  let joined=0,covered=0,extraPoints=0;
  for(const b of small){
    if(b.landmarkModel||b.landmark||b.part||b.height?.metres>=45)continue;
    const ring=b.polygons[0][0],box=ringBounds(ring);
    const x=(box.minX+box.maxX)/2,y=(box.minY+box.maxY)/2;
    if(!onMappedFootprint(b.polygons,x,y))continue;
    const reach=minWidth,half=minWidth/2;
    const nearby=[...index.near({minX:x-reach,minY:y-reach,maxX:x+reach,maxY:y+reach})];
    if(nearby.some(h=>onMappedFootprint(h.record.polygons,x,y)&&ring.slice(0,-1).every(p=>onMappedFootprint(h.record.polygons,...p)))){
      covered++;continue;
    }
    if(Math.max(box.maxX-box.minX,box.maxY-box.minY)>2*minWidth)continue;
    const candidates=[];
    for(const host of nearby){
      const r=host.source;
      if(r.landmarkModel||r.landmark||r.part||r.height?.metres>=45||r.polygons.length!==1||r.polygons[0].length!==1)continue;
      const link=connection({record:r},x,y,half,reach);
      if(link)candidates.push({host,dist:link.dist,ring:link.ring});
    }
    for(const link of candidates.sort((a,b)=>a.dist-b.dist)){
      const host=link.host,probe=rectangleProbe(link.ring);
      if(!allowed({polygons:[[link.ring]]},host.source)||
        [...index.near(ringBounds(link.ring))].some(h=>h!==host&&h.record!==h.source&&probe(h.record.polygons)))continue;
      let merged;
      try{merged=polygonClipping.union(host.record.polygons,[[link.ring]]);}catch{continue;}
      if(merged.length!==1||merged[0].length!==1)continue;
      const delta=merged[0][0].length-host.record.polygons[0][0].length;
      const area=footprintArea(merged[0]),growth=area-host.record.footprint;
      if(growth<=1e-6||growth>Math.max(1.8*b.footprint,1.25*minWidth*minWidth)||extraPoints+delta>pointBudget)continue;
      host.record={...host.record,polygons:merged,footprint:area};
      index.update(host);joined++;extraPoints+=delta;break;
    }
  }
  return {buildings:all.map(h=>h.record),joined,covered,extraPoints};
}

export function completeNeighborhoods(state,layout,options){
  const {groups,patches,missing,pitch,fine,minWidth,geometry,frame}=layout;
  const {isClear,roofAt=()=>false,osmAnchors,hosts=[],maxPatches}=options;
  const maxBlocks=options.maxBlocks??maxPatches,maxPoints=options.maxPoints??maxBlocks*5;
  let points=patches.reduce((n,p)=>n+vertexCount(p),0),coveredGroups=layout.coveredGroups;
  const index=neighborhoodIndex(Math.max(1,fine)),replacements=new Map();
  const edits={mergedGroups:0,recoveredGroups:0,infillBlocks:0,infillExtensions:0,roadsideGroups:0};
  let unplaced=0,unplacedGroups=0;
  const reach=Math.min(.95,fine*.85);
  const add=(record,source,i)=>{const host={record,source,i};index.update(host);};
  patches.forEach((p,i)=>add(p,null,i));
  for(const b of hosts){
    if(b.detailSource==='vector' && b.members>1 && !b.part && !b.landmark && !b.landmarkModel &&
      !b.hide3d && b.polygons.length===1 && b.polygons[0].length===1 && b.polygons[0][0].length===5)add(b,b,-1);
  }
  function admissible(ring,osm,host){
    if(ring.some(([x,y])=>x<0||y<0||x>state.wMm||y>state.hMm||!geometry.isInShape(x,y,frame)))return false;
    const polygons=[[ring]];
    if(!isClear({polygons},osm,host?.source,true))return false;
    const meets=rectangleProbe(ring);
    for(const n of index.near(ringBounds(ring))){
      if(n!==host&&meets(n.record.polygons))return false;
    }
    return true;
  }
  function extend(host,ring,osm){
    if(!admissible(ring,osm,host))return false;
    let merged;
    try{merged=polygonClipping.union(host.record.polygons,[[ring]]);}
    catch{return false;}
    if(merged.length!==1 || merged[0].length!==1)return false;
    const outline=merged[0][0],delta=outline.length-vertexCount(host.record);
    if(outline.length>24||points+delta>maxPoints)return false;
    const area=footprintArea(merged[0]);
    if(area-host.record.footprint<.08)return false;
    const b=ringBounds(outline);
    if(Math.max(b.maxX-b.minX,b.maxY-b.minY)>Math.max(3,pitch))return false;
    const record={...host.record,polygons:merged,footprint:area,coverageExtended:true};
    points+=delta;host.record=record;index.update(host);
    if(host.source){
      record.mappedPolygons=host.source.polygons;
      replacements.set(host.source,record);
    }else patches[host.i]=record;
    return true;
  }
  function fit(cell,group,missingGroup,mergeOnly=false,roadside=null){
    const observed=osmAnchors?.get(cell[0]);
    const trusted=observed?anchors(observed,true):[];
    const sites=roadside??anchors(cell,missingGroup);
    const half=minWidth/2;
    // First try attaching the observation to an existing block along a
    // short, clear facade. No displaced centre can cross a street or river.
    for(const [x,y] of sites){
      const nearby=index.near({minX:x-reach,minY:y-reach,maxX:x+reach,maxY:y+reach});
      const osm=!!roadside||trusted.some(p=>p[0]===x&&p[1]===y);
      if([...nearby].some(h=>inside(h.record.polygons[0][0],x,y))||roofAt(x,y)){
        if(missingGroup&&!roadside)group.alreadyCovered=[x,y];
        continue;
      }
      const joins=[];
      for(const h of nearby){
        const join=connection(h,x,y,Math.max(.205,half*.82),reach);
        if(join)joins.push(join);
      }
      for(const join of joins.sort((a,b)=>a.dist-b.dist)){
        if(extend(join.host,join.ring,osm))return {action:'merge',target:join.host.record.id,x,y};
      }
    }
    if(!mergeOnly&&patches.length<maxBlocks&&points+5<=maxPoints)for(const [x,y] of sites){
      const osm=!!roadside||trusted.some(p=>p[0]===x&&p[1]===y);
      if(roofAt(x,y))continue;
      const width=Math.max(minWidth,Math.min(fine*.9,Math.sqrt(cell[1])*fine*.14));
      const scales=width>minWidth+.01?[width,minWidth]:[minWidth];
      for(const w of scales){
        const h=Math.max(minWidth,w*.72);
        const offsets=missingGroup&&!roadside?[[0,0],[.38,0],[-.38,0],[0,.38],[0,-.38]]:[[0,0]];
        for(const [ox,oy] of offsets){
          const cx=x+ox*w,cy=y+oy*h,ring=boxRing(cx-w/2,cy-h/2,cx+w/2,cy+h/2);
          if(!admissible(ring,osm))continue;
          const record={id:'census/'+group.key+'/site/'+cell[0],name:'Mapped neighborhood buildings',detailSource:'census',
            height:{metres:9,estimated:true,source:'fallback'},polygons:[[ring]],footprint:w*h};
          add(record,null,patches.length);patches.push(record);points+=5;return {action:'block',target:record.id,x:cx,y:cy};
        }
      }
    }
    if(missingGroup && !roadside && options.roadside){
      const alternatives=[];
      for(const [x,y] of sites)if(trusted.some(p=>p[0]===x&&p[1]===y))
        for(const point of options.roadside(x,y,minWidth))alternatives.push([point.x,point.y]);
      if(alternatives.length){
        const outcome=fit(cell,group,true,mergeOnly,alternatives);
        if(outcome)edits.roadsideGroups++;
        return outcome;
      }
    }
    return null;
  }

  const resolutions=[];
  for(const group of missing){
    let outcome;
    for(const mergeOnly of [true,false]){
      for(const cell of group.cells){
        outcome=fit(cell,group,true,mergeOnly);
        if(outcome){group.primaryCell=cell[0];break;}
      }
      if(outcome)break;
    }
    if(outcome?.action==='merge')edits.mergedGroups++;
    else if(outcome?.action==='block')edits.recoveredGroups++;
    else if(group.alreadyCovered)coveredGroups++;
    else {unplaced+=group.count;unplacedGroups++;}
    resolutions.push({id:group.key,...(outcome??{action:group.alreadyCovered?'covered':'unplaced'})});
  }
  // The first pass formerly spent an entire district's allowance at one
  // address. Use spare vertices on other observed clusters, district by
  // district, so a dense centre cannot consume the outskirts' allowance.
  if(options.infill){
    let districts=[...groups.values()].map(group=>({group,cells:group.cells.filter(c=>c[0]!==group.primaryCell&&c[1]>=2),next:0}));
    while(districts.length&&points+5<=maxPoints){
      const remaining=[];
      for(const district of districts){
        if(points+5>maxPoints)break;
        for(let attempt=0;attempt<3&&district.next<district.cells.length;attempt++){
          const outcome=fit(district.cells[district.next++],district.group,false);
          if(outcome?.action==='merge'){edits.infillExtensions++;break;}
          if(outcome?.action==='block'){edits.infillBlocks++;break;}
        }
        if(district.next<district.cells.length)remaining.push(district);
      }
      districts=remaining;
    }
  }
  return {patches,replacements,resolutions,unplaced,unplacedGroups,coveredGroups,...edits};
}
