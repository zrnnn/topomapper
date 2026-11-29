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
