// Repeatedly checking printable rectangles against long shorelines with a
// polygon union allocates a new geometry on every probe. Index ring edges
// by latitude in print space. Only edges in the probe's y range can meet it.
import {ringBounds} from './geometry.js';

const rings=new WeakMap();
function ringIndex(ring){
  let index=rings.get(ring);
  if(index)return index;
  const box=ringBounds(ring),n=Math.min(96,Math.max(1,Math.ceil(ring.length/22)));
  const bands=Array.from({length:n},()=>[]);
  const band=y=>Math.max(0,Math.min(n-1,Math.floor(n*(y-box.minY)/(box.maxY-box.minY||1))));
  for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const [x,y]=ring[j],[u,v]=ring[i];
    if(x===u&&y===v)continue;
    const edge={x,y,u,v,minX:Math.min(x,u),maxX:Math.max(x,u),minY:Math.min(y,v),maxY:Math.max(y,v)};
    for(let k=band(edge.minY);k<=band(edge.maxY);k++)bands[k].push(edge);
  }
  index={box,bands,band};rings.set(ring,index);return index;
}
function inside(ring,x,y){
  const {box,bands,band}=ringIndex(ring);
  if(x<box.minX||x>box.maxX||y<box.minY||y>box.maxY)return false;
  let hit=false;
  for(const e of bands[band(y)]){
    if((e.y>y)!==(e.v>y) && x<(e.u-e.x)*(y-e.y)/(e.v-e.y)+e.x)hit=!hit;
  }
  return hit;
}
export function onMappedFootprint(polygons,x,y){
  return polygons.some(([outer,...holes])=>inside(outer,x,y)&&!holes.some(r=>inside(r,x,y)));
}

// Split only at shoreline crossings. Classifying each interval against the
// actual polygons keeps stretches across islands and between water bodies.
export function lineOutsideFootprints(points,lookup){
  const box=ringBounds(points),epsilon=1e-7;
  const polygons=[...lookup({minX:box.minX-epsilon,maxX:box.maxX+epsilon,minY:box.minY-epsilon,maxY:box.maxY+epsilon})]
    .flatMap(record=>record.polygons);
  if(!polygons.length)return [points];
  const paths=[];
  let current=[],masked=false;
  const append=(a,b)=>{
    const last=current.at(-1);
    if(last&&Math.hypot(last[0]-a[0],last[1]-a[1])<=epsilon)current.push(b);
    else{current=[a,b];paths.push(current);}
  };
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],dx=b[0]-a[0],dy=b[1]-a[1];
    const lengthSq=dx*dx+dy*dy;
    if(!lengthSq)continue;
    const {minX,minY,maxX,maxY}=ringBounds([a,b]);
    const cuts=[0,1],along=[];
    for(const polygon of polygons)for(const ring of polygon){
      const {box,bands,band}=ringIndex(ring);
      if(box.maxX<minX||box.minX>maxX||box.maxY<minY||box.minY>maxY)continue;
      const first=band(minY),last=band(maxY);
      for(let k=first;k<=last;k++)for(const e of bands[k]){
        if(e.maxX<minX||e.minX>maxX||e.maxY<minY||e.minY>maxY||k>Math.max(first,band(e.minY)))continue;
        const rx=e.x-a[0],ry=e.y-a[1],sx=e.u-e.x,sy=e.v-e.y;
        const det=dx*sy-dy*sx;
        if(Math.abs(det)>1e-10){
          const t=(rx*sy-ry*sx)/det,u=(rx*dy-ry*dx)/det;
          if(t>0&&t<1&&u>=-1e-10&&u<=1+1e-10)cuts.push(t);
        }else if(Math.abs(rx*dy-ry*dx)<=1e-9){
          // A centerline can run exactly along a clipped shoreline.
          const start=(rx*dx+ry*dy)/lengthSq,end=start+(sx*dx+sy*dy)/lengthSq;
          const from=Math.max(0,Math.min(start,end)),to=Math.min(1,Math.max(start,end));
          if(to>from){cuts.push(from,to);along.push([from,to]);}
        }
      }
    }
    cuts.sort((p,q)=>p-q);
    const point=t=>t===0?a:t===1?b:[a[0]+t*dx,a[1]+t*dy];
    for(let j=1;j<cuts.length;j++){
      const from=cuts[j-1],to=cuts[j];
      if(to-from<=1e-9)continue;
      const t=(from+to)/2,[x,y]=point(t);
      if(!along.some(([start,end])=>t>=start&&t<=end)&&!onMappedFootprint(polygons,x,y))append(point(from),point(to));
      else{current=[];masked=true;}
    }
  }
  return masked?paths:[points];
}

// All layout probes are convex rectangles. A boundary segment meets one
// iff its parameter interval survives clipping by each of the four sides.
export function rectangleProbe(ring){
  const box=ringBounds(ring);
  const [x,y]=ring[0];
  const axes=[ring[1],ring.at(-2)].map(([u,v])=>{
    const dx=u-x,dy=v-y,length=Math.hypot(dx,dy);
    return {dx:dx/length,dy:dy/length,length};
  });
  function meets(e){
    if(e.maxX<box.minX||e.minX>box.maxX||e.maxY<box.minY||e.minY>box.maxY)return false;
    let from=0,to=1;
    for(const axis of axes){
      const start=(e.x-x)*axis.dx+(e.y-y)*axis.dy;
      const delta=(e.u-e.x)*axis.dx+(e.v-e.y)*axis.dy;
      if(Math.abs(delta)<1e-12){
        if(start< -1e-9||start>axis.length+1e-9)return false;
      }else{
        const a=-start/delta,b=(axis.length-start)/delta;
        from=Math.max(from,Math.min(a,b));to=Math.min(to,Math.max(a,b));
        if(from>to+1e-10)return false;
      }
    }
    return true;
  }
  return polygons=>{
    for(const polygon of polygons)for(const ring of polygon){
      const index=ringIndex(ring),b=index.box;
      if(b.maxX<box.minX||b.minX>box.maxX||b.maxY<box.minY||b.minY>box.maxY)continue;
      const first=index.band(box.minY),last=index.band(box.maxY);
      for(let i=first;i<=last;i++)for(const edge of index.bands[i])if(meets(edge))return true;
    }
    return onMappedFootprint(polygons,x,y);
  };
}
