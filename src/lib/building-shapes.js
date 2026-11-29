import {ringBounds} from './geometry.js';

// The longest facade supplies a local coordinate system for simple extrusions.
// Project relative to the ring to keep comparisons stable near tile boundaries.
export function facadeFrame(ring){
  let dx=1,dy=0,longest=0;
  for(let i=1;i<ring.length;i++){
    const x=ring[i][0]-ring[i-1][0],y=ring[i][1]-ring[i-1][1],length=Math.hypot(x,y);
    if(length>longest){dx=x/length;dy=y/length;longest=length;}
  }
  const [ox,oy]=ring[0];
  return {
    local:([x,y])=>[(x-ox)*dx+(y-oy)*dy,(y-oy)*dx-(x-ox)*dy],
    world:([u,v])=>[ox+u*dx-v*dy,oy+u*dy+v*dx]
  };
}

export function boxRing(left,top,right,bottom){
  return [[left,top],[right,top],[right,bottom],[left,bottom],[left,top]];
}

// For a regular outline, find an inscribed facade-aligned rectangle. Sweep
// the strip between consecutive vertex heights: its edges vary linearly, so
// their most restrictive positions are always at one of the two ends.
// Reject concavities that split the strip, courtyards, and poor area matches.
export function simpleVectorBuilding(building,minWidth){
  if(building.detailSource!=='vector'||building.vectorRectangle||building.coverageExtended||building.landmark||building.part||
    building.hide3d||building.polygons.length!==1||building.polygons[0].length!==1)return building;
  const ring=building.polygons[0][0];
  if(ring.length<4||ring.length>64)return building;
  const frame=facadeFrame(ring),points=ring.map(frame.local);
  const levels=[...new Set(points.map(p=>p[1]))].sort((a,b)=>a-b);
  const lo=levels[0],hi=levels.at(-1),span=hi-lo;
  const area=Math.abs(points.slice(1).reduce((sum,p,i)=>sum+points[i][0]*p[1]-p[0]*points[i][1],0))/2;
  if(span<minWidth||area<=0)return building;
  for(const inset of [0,.04,.09]){
    const top=lo+inset*span,bottom=hi-inset*span;
    let left=-Infinity,right=Infinity;
    for(let i=1;i<levels.length;i++){
      const a=Math.max(top,levels[i-1]),b=Math.min(bottom,levels[i]);
      if(b-a<1e-8)continue;
      const mid=(a+b)/2,edges=[];
      for(let j=1;j<points.length;j++){
        const [x,y]=points[j-1],[xx,yy]=points[j];
        if(mid<=Math.min(y,yy)||mid>=Math.max(y,yy))continue;
        const slope=(xx-x)/(yy-y);
        edges.push([x+(a-y)*slope,x+(b-y)*slope]);
      }
      if(edges.length!==2){right=-Infinity;break;}
      edges.sort((p,q)=>p[0]+p[1]-q[0]-q[1]);
      left=Math.max(left,...edges[0]);right=Math.min(right,...edges[1]);
    }
    const width=right-left,height=bottom-top;
    if(Math.min(width,height)<minWidth||!Number.isFinite(width)||width*height<area*.78)continue;
    return {...building,vectorRectangle:true,footprint:width*height,polygons:[[boxRing(left,top,right,bottom).map(frame.world)]]};
  }
  return building;
}

// Tiny source footprints still describe where a neighborhood is built up.
// Accumulate their area, direction and height while decoding a tile. Memory
// is proportional to occupied print cells, never to the number of houses.
export function smallBuildingGroups({pitch,minWidth,minArea,tileBounds,shape,id}){
  const cells=new Map();
  return {
    add(ring,area,height,box){
      const {minX,minY,maxX,maxY}=box;
      // Buffered tile copies must not add a second vote at a shared edge.
      if(minX<tileBounds.minX||maxX>tileBounds.maxX||minY<tileBounds.minY||maxY>tileBounds.maxY)return;
      const x=(minX+maxX)/2,y=(minY+maxY)/2,col=Math.floor(x/pitch),row=Math.floor(y/pitch);
      const key=col+'/'+row;
      const c=cells.get(key)??{area:0,count:0,x:0,y:0,height:0,knownArea:0,largest:0,left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
      c.count++;c.area+=area;c.x+=area*x;c.y+=area*y;
      if(height!=null){c.height+=area*height;c.knownArea+=area;}
      c.left=Math.min(c.left,minX);c.right=Math.max(c.right,maxX);
      c.top=Math.min(c.top,minY);c.bottom=Math.max(c.bottom,maxY);
      if(area>c.largest){
        c.largest=area;c.frame=facadeFrame(ring);
        const local=ringBounds(ring.map(c.frame.local));
        c.aspect=Math.max(.5,Math.min(3,(local.maxX-local.minX)/Math.max(1e-6,local.maxY-local.minY)));
      }
      cells.set(key,c);
    },
    buildings(){
      const result=[];
      for(const [key,c] of cells){
        const span=(c.right-c.left)*(c.bottom-c.top);
        if(c.count<3||c.area<minArea||c.area<span*.12)continue;
        const [col,row]=key.split('/').map(Number);
        const x=c.x/c.area,y=c.y/c.area,[u,v]=c.frame.local([x,y]);
        const w=Math.sqrt(c.area*c.aspect),h=c.area/w;
        const ring=boxRing(u-w/2,v-h/2,u+w/2,v+h/2).map(c.frame.world);
        // Fit inside the observed cluster and its own cell. Neighboring
        // clusters never overlap or extend beyond the tile or curved frame.
        const left=Math.max(col*pitch,c.left),right=Math.min((col+1)*pitch,c.right);
        const top=Math.max(row*pitch,c.top),bottom=Math.min((row+1)*pitch,c.bottom);
        const dx=Math.max(...ring.map(p=>Math.abs(p[0]-x))),dy=Math.max(...ring.map(p=>Math.abs(p[1]-y)));
        const scale=Math.min(1,(x-left)/dx,(right-x)/dx,(y-top)/dy,(bottom-y)/dy);
        if(Math.min(w,h)*scale<minWidth||c.area*scale*scale<minArea)continue;
        const points=ring.map(([px,py])=>[x+(px-x)*scale,y+(py-y)*scale]);
        if(!points.every(([px,py])=>shape.isInShape(px,py)))continue;
        result.push({id:'block/'+id+'/'+key,name:'Mapped building group',detailSource:'vector',vectorRectangle:true,
          members:c.count,footprint:c.area*scale*scale,polygons:[[points]],height:c.knownArea
            ?{metres:c.height/c.knownArea,estimated:true,source:'block'}:{metres:9,estimated:true,source:'fallback'}});
      }
      return result;
    }
  };
}
