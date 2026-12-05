// Models authored for a screen can have cracks and intersecting surfaces.
// Sample those surfaces on a small grid, fill enclosed space, and reconstruct
// a closed solid. Use the original mesh whenever it already forms a solid.
function sampleSolid(engine,vertices,triangles,resolution){
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for(const point of vertices)for(let axis=0;axis<3;axis++){
    min[axis]=Math.min(min[axis],point[axis]);
    max[axis]=Math.max(max[axis],point[axis]);
  }
  const step=Math.max(...max.map((n,i)=>n-min[i]))/resolution;
  if(!(step>0))throw new Error('The landmark mesh is flat');
  const start=min.map(n=>n-2*step);
  const [nx,ny,nz]=max.map((n,i)=>Math.ceil((n-start[i])/step)+3);
  const plane=nx*ny,grid=new Uint8Array(plane*nz);
  const index=(x,y,z)=>x+y*nx+z*plane;
  const mark=point=>{
    const [x,y,z]=point.map((n,i)=>Math.floor((n-start[i])/step));
    grid[index(x,y,z)]=1;
  };
  const distance=(a,b)=>(a[0]-b[0])**2+(a[1]-b[1])**2+(a[2]-b[2])**2;
  const maxEdge=step*step*.64;
  let visits=0;
  for(const triangle of triangles){
    const pending=[triangle.map(i=>vertices[i])];
    while(pending.length){
      if(++visits>900000)return null;
      const piece=pending.pop(),[a,b,c]=piece;
      const edges=[distance(a,b),distance(b,c),distance(c,a)];
      const longest=Math.max(...edges);
      if(longest<=maxEdge){mark(a);mark(b);mark(c);continue;}
      const i=edges.indexOf(longest),j=(i+1)%3,k=(i+2)%3;
      const middle=piece[i].map((n,axis)=>(n+piece[j][axis])/2);
      pending.push([piece[i],middle,piece[k]],[middle,piece[j],piece[k]]);
    }
  }
  const queue=new Int32Array(grid.length);
  let tail=1;
  grid[0]=2;
  const visit=i=>{if(!grid[i]){grid[i]=2;queue[tail++]=i;}};
  for(let cursor=0;cursor<tail;cursor++){
    const i=queue[cursor],x=i%nx,y=Math.floor(i/nx)%ny,z=Math.floor(i/plane);
    if(x>0)visit(i-1);
    if(x<nx-1)visit(i+1);
    if(y>0)visit(i-nx);
    if(y<ny-1)visit(i+nx);
    if(z>0)visit(i-plane);
    if(z<nz-1)visit(i+plane);
  }
  const sample=([x,y,z])=>{
    const gx=Math.floor((x-start[0])/step),gy=Math.floor((y-start[1])/step),gz=Math.floor((z-start[2])/step);
    return gx>=0&&gy>=0&&gz>=0&&gx<nx&&gy<ny&&gz<nz&&grid[index(gx,gy,gz)]!==2?step:-step;
  };
  const end=[nx,ny,nz].map((n,i)=>start[i]+n*step);
  return engine.Manifold.levelSet(sample,{min:start,max:end},step);
}

// Keep the full landmark mesh connected to its datum, including narrow
// antennas. An isolated positive shell above the datum needs its own print
// support and cannot be resolved when its footprint is below the nozzle width.
export function pruneLandmarkFragments(mesh,minWidth){
  const {v,t}=mesh;
  const parents=Uint32Array.from({length:v.length},(_,i)=>i);
  function root(i){
    while(parents[i]!==i){parents[i]=parents[parents[i]];i=parents[i];}
    return i;
  }
  for(const [a,b,c] of t){
    const r=root(a);
    parents[root(b)]=r;
    parents[root(c)]=r;
  }
  const components=new Map();
  for(const face of t){
    const r=root(face[0]);
    if(!components.has(r))components.set(r,[]);
    components.get(r).push(face);
  }
  if(components.size<2)return mesh;
  const datum=v.reduce((z,point)=>Math.min(z,point[2]),Infinity);
  for(const [r,faces] of components){
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity,lowest=Infinity;
    for(const face of faces)for(const id of face){
      const [x,y,z]=v[id];
      left=Math.min(left,x);top=Math.min(top,y);
      right=Math.max(right,x);bottom=Math.max(bottom,y);lowest=Math.min(lowest,z);
    }
    if(lowest<=datum+.001||Math.min(right-left,bottom-top)>=minWidth)continue;
    // An inward-facing shell is a cavity. Filtering it would fill a void
    // in the actual landmark, so remove only positive islands.
    let volume=0;
    for(const [a,b,c] of faces){
      const [ax,ay,az]=v[a], [bx,by,bz]=v[b], [cx,cy,cz]=v[c];
      const x=bx-left,y=by-top,z=bz-lowest,u=cx-left,w=cy-top,h=cz-lowest;
      volume+=(ax-left)*(y*h-z*w)+(ay-top)*(z*u-x*h)+(az-lowest)*(x*w-y*u);
    }
    if(volume>1e-10)components.delete(r);
  }
  const faces=t.filter(face=>components.has(root(face[0])));
  if(faces.length===t.length)return mesh;
  const vertices=[],ids=new Map();
  return {v:vertices,t:faces.map(face=>face.map(id=>{
    if(!ids.has(id))ids.set(id,vertices.push(v[id])-1);
    return ids.get(id);
  }))};
}

export function printableLandmark(engine,v,t,maxTriangles){
  let solid,joined,simplified;
  try{
    let reconstructed=false;
    try{
      const mesh=new engine.Mesh({numProp:3,vertProperties:Float32Array.from(v.flat()),triVerts:Uint32Array.from(t.flat())});
      solid=new engine.Manifold(mesh);
    }catch(error){
      if(error.name!=='ManifoldError')throw error;
    }
    if(!solid || solid.status()!=='NoError'||!(solid.volume()>0)){
      solid?.delete();
      solid=undefined;
      // Large architectural models can exceed the sampling budget at full
      // resolution. Try one coarser closed reconstruction before the footprint.
      solid=sampleSolid(engine,v,t,56)??sampleSolid(engine,v,t,28);
      if(!solid)throw new Error('Landmark repair exceeds the print detail budget');
      reconstructed=true;
    }
    if(solid.status()!=='NoError'||!(solid.volume()>0))throw new Error('The landmark could not be made into a closed solid');
    // A GLB can contain several closed shells that overlap or meet at a
    // shared face. A valid mesh can still contain these internal boundaries.
    // Unite the shells before placement so the slicer sees their connection.
    const components=solid.decompose();
    try{
      if(components.length>1){
        joined=engine.Manifold.union(components);
        if(joined.status()!=='NoError'||!(joined.volume()>0))throw new Error('The landmark shells could not be joined');
      }
    }finally{for(const component of components)component.delete();}
    let prepared=joined??solid;
    if(!reconstructed&&!joined&&prepared.numTri()<=maxTriangles)return {v,t,reconstructed};
    if(reconstructed||prepared.numTri()>maxTriangles){
      const {min,max}=prepared.boundingBox(),span=Math.max(...max.map((n,i)=>n-min[i]));
      for(const factor of [.001,.0025,.005,.008,.012]){
        simplified?.delete();
        simplified=undefined;
        simplified=prepared.simplify(span*factor);
        if(simplified.numTri()<=maxTriangles)break;
      }
      if(simplified.numTri()>maxTriangles||simplified.status()!=='NoError'||!(simplified.volume()>0))throw new Error('Landmark exceeds the printable detail budget');
      prepared=simplified;
    }
    const mesh=prepared.getMesh(),vertices=[],triangles=[];
    for(let i=0;i<mesh.vertProperties.length;i+=mesh.numProp)vertices.push(Array.from(mesh.vertProperties.subarray(i,i+3)));
    for(let i=0;i<mesh.triVerts.length;i+=3)triangles.push(Array.from(mesh.triVerts.subarray(i,i+3)));
    return {v:vertices,t:triangles,reconstructed};
  }finally{simplified?.delete();joined?.delete();solid?.delete();}
}
