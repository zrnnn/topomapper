import {footprintIndex} from './footprint-index.js';
import {onMappedFootprint} from './footprint-mask.js';
import {facadeFrame} from './building-shapes.js';
import {ringBounds} from './geometry.js';
import {footprintArea} from './buildings.js';

// Pool uphill DEM noise between consecutive stations. Descending steps at a
// waterfall already satisfy the constraint and retain their original height.
function gradeProfile(points,threshold){
  const first=points[0][2],last=points.at(-1)[2];
  if(Math.abs(last-first)<=threshold)return;
  const direction=last>first?1:-1,blocks=[];
  for(const point of points){
    blocks.push({sum:direction*Math.max(Math.min(first,last),Math.min(Math.max(first,last),point[2])),count:1});
    while(blocks.length>1){
      const a=blocks.at(-2),b=blocks.at(-1);
      if(a.sum/a.count<=b.sum/b.count)break;
      a.sum+=b.sum;a.count+=b.count;blocks.pop();
    }
  }
  let i=0;
  for(const b of blocks)for(let k=0;k<b.count;k++)points[i++][2]=direction*b.sum/b.count;
}

function inferredAxis(polygon){
  const frame=facadeFrame(polygon[0]),bounds=ringBounds(polygon[0].map(frame.local));
  const {minX,maxX,minY,maxY}=bounds,w=maxX-minX,h=maxY-minY;
  if(Math.max(w,h)<3*Math.min(w,h)||footprintArea(polygon)<.8*w*h)return;
  const x=(minX+maxX)/2,y=(minY+maxY)/2;
  return (w>h?[[minX,y],[maxX,y]]:[[x,minY],[x,maxY]]).map(frame.world);
}

// A bounding-box tree gives a grid vertex the nearest point along a reach
// without scanning every river segment for every terrain vertex.
function segmentTree(segments){
  const box={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};
  for(const [a,b] of segments){
    box.minX=Math.min(box.minX,a[0],b[0]);box.maxX=Math.max(box.maxX,a[0],b[0]);
    box.minY=Math.min(box.minY,a[1],b[1]);box.maxY=Math.max(box.maxY,a[1],b[1]);
  }
  if(segments.length<=8)return {...box,segments};
  const axis=box.maxX-box.minX>=box.maxY-box.minY?0:1;
  segments.sort(([a,b],[c,d])=>a[axis]+b[axis]-c[axis]-d[axis]);
  const middle=segments.length>>1;
  return {...box,left:segmentTree(segments.slice(0,middle)),right:segmentTree(segments.slice(middle))};
}
function distanceToBox(x,y,b){
  return Math.max(b.minX-x,0,x-b.maxX)**2+Math.max(b.minY-y,0,y-b.maxY)**2;
}
function stationHeight(root,x,y,limit){
  let best=limit,z;
  function visit(node){
    if(node.segments){
      for(const [a,b] of node.segments){
        const dx=b[0]-a[0],dy=b[1]-a[1];
        const t=Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy)));
        const d=(x-a[0]-t*dx)**2+(y-a[1]-t*dy)**2;
        if(d<=best){best=d;z=a[2]+t*(b[2]-a[2]);}
      }
    }else{
      const dl=distanceToBox(x,y,node.left),dr=distanceToBox(x,y,node.right);
      if(Math.min(dl,dr)<=best)visit(dl<=dr?node.left:node.right);
      if(Math.max(dl,dr)<=best)visit(dl<=dr?node.right:node.left);
    }
  }
  visit(root);return z;
}

export function gradeRiverGrid(grid,{rows,cols,stepX,stepY},polygons,lines,sample,scale){
  if(!polygons.length||!scale)return;
  const step=Math.max(stepX,stepY);
  const bodies=polygons.map(polygon=>({polygons:[polygon],paths:[],length:0}));
  const lookup=footprintIndex(bodies,(cols-1)*stepX,(rows-1)*stepY);
  function collect(line,only){
    let body,path;
    for(let i=1;i<line.length;i++){
      const [x,y]=line[i-1],[u,v]=line[i];
      const length=Math.hypot(u-x,v-y);
      if(!length)continue;
      if(!only && !lookup({minX:Math.min(x,u)-1e-6,maxX:Math.max(x,u)+1e-6,
        minY:Math.min(y,v)-1e-6,maxY:Math.max(y,v)+1e-6}).size){body=null;continue;}
      const n=Math.max(1,Math.ceil(length/step));
      for(let j=0;j<n;j++){
        const mx=x+(u-x)*(j+.5)/n,my=y+(v-y)*(j+.5)/n;
        const candidates=only?[only]:lookup({minX:mx-1e-6,maxX:mx+1e-6,minY:my-1e-6,maxY:my+1e-6});
        let current;
        for(const candidate of candidates)if(onMappedFootprint(candidate.polygons,mx,my)){current=candidate;break;}
        if(!current){body=null;continue;}
        if(body!==current){
          body=current;path=[];body.paths.push(path);
          const ax=x+(u-x)*j/n,ay=y+(v-y)*j/n;path.push([ax,ay,sample(ax,ay)]);
        }
        const bx=x+(u-x)*(j+1)/n,by=y+(v-y)*(j+1)/n;
        path.push([bx,by,sample(bx,by)]);body.length+=length/n;
      }
    }
  }
  for(const line of lines)collect(line);
  for(const body of bodies){
    const polygon=body.polygons[0];
    if(!body.length){
      const axis=inferredAxis(polygon);
      if(axis)collect(axis,body);
    }
    if(!body.length)continue;
    const radius=Math.max(2*step,1.3*footprintArea(polygon)/body.length);
    const box=ringBounds(polygon[0]);
    // Bound broad estuaries with only a short fragment of mapped centerline.
    // Outside the supported corridor the original terrain remains available.
    const reach=Math.min(radius,Math.max(4*step,body.length/2));
    const segments=[];
    for(const path of body.paths){
      gradeProfile(path,.15/scale);
      for(let i=1;i<path.length;i++)segments.push([path[i-1],path[i]]);
    }
    const root=segmentTree(segments),limit=reach*reach;
    const c0=Math.max(0,Math.ceil(box.minX/stepX)),c1=Math.min(cols-1,Math.floor(box.maxX/stepX));
    const r0=Math.max(0,Math.ceil(box.minY/stepY)),r1=Math.min(rows-1,Math.floor(box.maxY/stepY));
    for(let r=r0;r<=r1;r++)for(let c=c0;c<=c1;c++){
      const x=c*stepX,y=r*stepY;
      if(!onMappedFootprint(body.polygons,x,y))continue;
      const z=stationHeight(root,x,y,limit);
      if(z!==undefined)grid[r*cols+c]=z;
    }
  }
}
