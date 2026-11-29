import {PRINT_DETAIL_MM} from './area-plan.js';
import { createGeometry } from './geometry.js';
export const ULTRA_MESH_RESOLUTION=600;
const STANDARD_MESH_LIMIT=240;
const rectangular=shape=>['rect','sq','din_l','din_p'].includes(shape);
export function meshResolution(state,setting,{layered=false,layerPoints=0}={}){
  // Cutting several shaped layers against a dense terrain grid multiplies
  // the work and creates tiny seams where source edges cross the grid.
  const layerLimit=layerPoints>35000?100:layerPoints>20000?160:STANDARD_MESH_LIMIT;
  if(setting!==ULTRA_MESH_RESOLUTION){
    const limit=layered?layerLimit:400;
    return Math.max(40,Math.min(limit,Math.round(setting)||160));
  }
  if(layered)return layerLimit;
  if(!rectangular(state.shape))return STANDARD_MESH_LIMIT;
  const target=Math.ceil(Math.max(state.wMm,state.hMm)/PRINT_DETAIL_MM);
  return Math.max(STANDARD_MESH_LIMIT,Math.min(target,ULTRA_MESH_RESOLUTION));
}

export function createTerrainSurface(state,{resolution=160,targetHeight=10,base=2,layered=false,layerPoints=0,conditionGrid}={}){
  if(!state.terrainData || !Number.isFinite(targetHeight) || targetHeight<0 || targetHeight>100000){
    throw new Error('Calculated relief height is outside the supported range.');
  }
  const {getZInterpolated,smoothPass}=createGeometry(state);
  const scale=state.terrainData.delta>0?targetHeight/state.terrainData.delta:0;
  const res=meshResolution(state,resolution,{layered,layerPoints});
  const step=Math.max(state.wMm,state.hMm)/res;
  const isRectangle=rectangular(state.shape);
  const cols=scale?(isRectangle?Math.ceil(state.wMm/step)+1:res+1):2;
  const rows=scale?(isRectangle?Math.ceil(state.hMm/step)+1:res+1):2;
  const stepX=state.wMm/(cols-1),stepY=state.hMm/(rows-1);
  let grid=new Float32Array(rows*cols);
  if(scale){
    for(let r=0;r<rows;r++)for(let c=0;c<cols;c++)grid[r*cols+c]=getZInterpolated(c/(cols-1),r/(rows-1));
    for(let i=0;i<2;i++)grid=smoothPass(grid,rows,cols);
    conditionGrid?.(grid,{rows,cols,stepX,stepY});
  }
  const heightAt=(x,y)=>{
    const gx=Math.max(0,Math.min(cols-1,x/stepX));
    const gy=Math.max(0,Math.min(rows-1,y/stepY));
    const c=Math.min(cols-2,Math.floor(gx)),r=Math.min(rows-2,Math.floor(gy));
    const u=gx-c,v=gy-r,i=r*cols+c;
    // Interpolate the same diagonal and planes that the surface is meshed with.
    const relief=u+v<=1
      ? grid[i]*(1-u-v)+grid[i+1]*u+grid[i+cols]*v
      : grid[i+cols+1]*(u+v-1)+grid[i+cols]*(1-u)+grid[i+1]*(1-v);
    return base+relief*scale;
  };
  return {rows,cols,stepX,stepY,heightAt};
}

function rectangularTerrain(surface){
  const {rows,cols,stepX,stepY,heightAt}=surface;
  const v=[],t=[];
  for(let r=0;r<rows;r++)for(let c=0;c<cols;c++){
    const a=r*cols+c;
    v.push([stepX*c,stepY*r,heightAt(stepX*c,stepY*r)]);
    if(c+1<cols && r+1<rows)t.push([a,a+1,a+cols],[a+1,a+cols+1,a+cols]);
  }
  // A flat base needs only a rim and a centre. Walk its boundary once.
  const rim=[];
  for(let c=0;c<cols;c++)rim.push(c);
  for(let r=1;r<rows;r++)rim.push(r*cols+cols-1);
  for(let c=cols-2;c>=0;c--)rim.push((rows-1)*cols+c);
  for(let r=rows-2;r>0;r--)rim.push(r*cols);
  return closeTerrain(v,t,surface,stepX*(cols-1)/2,stepY*(rows-1)/2,rim.map((a,i)=>[a,rim[(i+1)%rim.length]]));
}

export function buildTerrainMesh(state, options={}){
  const surface=createTerrainSurface(state,options);
  if(rectangular(state.shape))return rectangularTerrain(surface);
  const {getClipPolygon,clipPolygon}=createGeometry(state);
  const frame=getClipPolygon(),v=[],t=[];
  const cx=state.wMm/2,cy=state.hMm/2;
  const rim=[];
  if(surface.rows===2){
    for(const [x,y] of frame)rim.push(v.push([x,y,surface.heightAt(x,y)])-1);
    const centre=v.push([cx,cy,surface.heightAt(cx,cy)])-1;
    rim.forEach((a,i)=>t.push([centre,a,rim[(i+1)%rim.length]]));
  }else{
    const vertices=new Map(),edges=new Map();
    const outerRadius=cx,innerRadius=cx*Math.cos(Math.PI/frame.length);
    const snap=n=>Math.fround(Math.round(n*1e5)/1e5);
    function vertex([x,y]){
      x=snap(x);y=snap(y);
      const key=x+','+y;
      if(!vertices.has(key))vertices.set(key,v.push([x,y,surface.heightAt(x,y)])-1);
      return vertices.get(key);
    }
    function appendTriangle(a,b,c){
      if(a===b||a===c||b===c)return;
      const [p,q,r]=[v[a],v[b],v[c]];
      const area=(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]);
      if(!area)return;
      if(area<0)[b,c]=[c,b];
      t.push([a,b,c]);
      for(const [from,to] of [[a,b],[b,c],[c,a]]){
        const key=Math.min(from,to)+','+Math.max(from,to);
        if(edges.has(key))edges.delete(key);else edges.set(key,[from,to]);
      }
    }
    function appendPolygon(polygon){
      if(polygon.length<3)return;
      const ids=polygon.map(vertex);
      for(let i=1;i+1<ids.length;i++)appendTriangle(ids[0],ids[i],ids[i+1]);
    }
    const {rows,cols,stepX,stepY}=surface;
    for(let row=0;row+1<rows;row++)for(let col=0;col+1<cols;col++){
      const x0=col*stepX,x1=(col+1)*stepX,y0=row*stepY,y1=(row+1)*stepY;
      const nearX=Math.max(x0-cx,cx-x1,0),nearY=Math.max(y0-cy,cy-y1,0);
      if(nearX**2+nearY**2>outerRadius**2+1e-9)continue;
      const farX=Math.max(Math.abs(x0-cx),Math.abs(x1-cx)),farY=Math.max(Math.abs(y0-cy),Math.abs(y1-cy));
      const left=[x0,y0],right=[x1,y0],lower=[x0,y1],corner=[x1,y1];
      if(farX**2+farY**2<=innerRadius**2){
        const a=vertex(left),b=vertex(right),c=vertex(lower),d=vertex(corner);
        appendTriangle(a,b,c);appendTriangle(b,d,c);
      }else{
        appendPolygon(clipPolygon([left,right,lower],frame));
        appendPolygon(clipPolygon([right,corner,lower],frame));
      }
    }
    // Only the rim needs bottom vertices. Use the exact boundary edges of the
    // top, so independent clipping or rounding cannot open a seam.
    return closeTerrain(v,t,surface,cx,cy,edges.values());
  }
  return closeTerrain(v,t,surface,cx,cy,rim.map((a,i)=>[a,rim[(i+1)%rim.length]]));
}

function closeTerrain(v,t,surface,cx,cy,edges){
  const topVertices=v.length,topFaces=t.length,rim=[...edges];
  const centre=v.push([cx,cy,0])-1,bottom=new Map();
  function bottomVertex(top){
    if(!bottom.has(top))bottom.set(top,v.push([v[top][0],v[top][1],0])-1);
    return bottom.get(top);
  }
  for(const [a,b] of rim){
    const lowerA=bottomVertex(a),lowerB=bottomVertex(b);
    t.push([a,lowerA,lowerB],[a,lowerB,b],[lowerB,lowerA,centre]);
  }
  return {v,t,surface,topVertices,topFaces,rim};
}

// Both faces use the same triangulation and every side uses its exact rim.
// This keeps a color inlay shallow even where its footprint meets the frame.
export function terrainBand(terrain,upper,lower){
  const {topVertices:n,topFaces,rim}=terrain;
  const top=terrain.v.slice(0,n),faces=terrain.t.slice(0,topFaces);
  const v=top.map(([x,y,z])=>[x,y,upper(z)]).concat(top.map(([x,y,z])=>[x,y,lower(z)]));
  const t=faces.concat(faces.map(([a,b,c])=>[c+n,b+n,a+n]));
  for(const [a,b] of rim)t.push([a,a+n,b+n],[a,b+n,b]);
  return {v,t};
}

export function manifoldMesh(engine,mesh){
  const positions=new Float32Array(mesh.v.length*3),triangles=new Uint32Array(mesh.t.length*3);
  mesh.v.forEach((point,i)=>positions.set(point,i*3));
  mesh.t.forEach((face,i)=>triangles.set(face,i*3));
  return new engine.Manifold(new engine.Mesh({numProp:3,vertProperties:positions,triVerts:triangles}));
}
