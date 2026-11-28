// Work at the common binary STL coordinate precision. Indexed formats can
// distinguish edges with equal coordinates, while STL readers weld them.
function coincidentEdges(positions,triangles){
  const groups=new Map(),canonical=new Int32Array(positions.length/3),duplicates=new Set();
  for(let i=0;i<canonical.length;i++){
    const j=i*3,key=positions[j]+','+positions[j+1]+','+positions[j+2];
    if(groups.has(key)){
      canonical[i]=groups.get(key);
      duplicates.add(canonical[i]);
    }else{
      groups.set(key,i);
      canonical[i]=i;
    }
  }
  if(!duplicates.size)return [];
  const seen=new Map(),contacts=[];
  for(const face of triangles)if(face)for(let i=0;i<3;i++){
    let a=face[i],b=face[(i+1)%3];
    if(canonical[a]>canonical[b])[a,b]=[b,a];
    if(!duplicates.has(canonical[a])&&!duplicates.has(canonical[b]))continue;
    const key=canonical[a]*canonical.length+canonical[b],edge=seen.get(key);
    if(!edge)seen.set(key,[a,b]);
    else if(edge[0]!==a||edge[1]!==b)contacts.push([a,b,...edge]);
  }
  return contacts;
}

export function repairMeshSeams(mesh,{stl=false}={}){
  const {v,t,colors}=mesh;
  const positions=new Float32Array(v.length*3);
  for(let i=0;i<v.length;i++)positions.set(v[i],i*3);
  const collapsed=([a,b,c])=>{
    a*=3;b*=3;c*=3;
    const ux=positions[b]-positions[a],uy=positions[b+1]-positions[a+1],uz=positions[b+2]-positions[a+2];
    const vx=positions[c]-positions[a],vy=positions[c+1]-positions[a+1],vz=positions[c+2]-positions[a+2];
    return uy*vz===uz*vy && uz*vx===ux*vz && ux*vy===uy*vx;
  };
  const distance=(a,b)=>{
    a*=3;b*=3;
    return (positions[a]-positions[b])**2+(positions[a+1]-positions[b+1])**2+(positions[a+2]-positions[b+2])**2;
  };
  const incident=new Map(),pending=[];
  for(let i=0;i<t.length;i++)if(collapsed(t[i])){
    pending.push(i);
    for(const id of t[i])if(!incident.has(id))incident.set(id,new Set());
  }
  const contacts=stl?coincidentEdges(positions,t):[];
  if(!pending.length&&!contacts.length)return mesh;
  for(const edge of contacts)for(const id of edge)if(!incident.has(id))incident.set(id,new Set());
  const faces=t.slice();
  const moved=new Map();
  for(let i=0;i<faces.length;i++)for(const id of faces[i])incident.get(id)?.add(i);
  function star(id){
    if(!incident.has(id)){
      const indexes=new Set();
      for(let i=0;i<faces.length;i++)if(faces[i]?.includes(id))indexes.add(i);
      incident.set(id,indexes);
    }
    return incident.get(id);
  }
  function setFace(index,face){
    for(const id of faces[index])incident.get(id)?.delete(index);
    faces[index]=face;
    if(!face)return;
    for(const id of face)incident.get(id)?.add(index);
    if(collapsed(face))pending.push(index);
  }
  function collapseEdge(a,b){
    const first=star(a),second=star(b);
    const shared=[...second].filter(index=>first.has(index));
    if(shared.length!==2)return false;
    // The common neighbors must be exactly the opposite vertices of the two
    // incident faces. Otherwise collapsing this edge could pinch the mesh.
    const common=new Set(shared.flatMap(index=>faces[index].filter(id=>id!==a&&id!==b)));
    if(common.size!==2)return false;
    const neighbors=new Set([...first].flatMap(index=>faces[index].filter(id=>id!==a&&id!==b)));
    for(const index of second)for(const id of faces[index]){
      if(id!==a&&id!==b&&neighbors.has(id)&&!common.has(id))return false;
    }
    for(const index of [...second])setFace(index,first.has(index)?null:faces[index].map(id=>id===b?a:id));
    return true;
  }
  function flipEdge(index,a,b,c){
    const next=[...star(a)].find(other=>other!==index&&faces[other].includes(b));
    if(next===undefined)return false;
    const face=faces[next],position=face.indexOf(b),d=face[(position+2)%3];
    if(face[(position+1)%3]!==a||d===c||[...star(c)].some(other=>faces[other].includes(d)))return false;
    const first=[c,a,d],second=[b,c,d];
    if(collapsed(first)||collapsed(second))return false;
    setFace(index,first);setFace(next,second);
    return true;
  }
  function removeFlatFan(index,a,b,c){
    const fan=[...star(c)];
    if(fan.length!==3)return false;
    const across=fan.find(other=>other!==index&&faces[other].includes(b));
    const d=faces[across]?.find(id=>id!==b&&id!==c);
    if(d===undefined||[...star(a)].some(other=>other!==index&&faces[other].includes(b)&&faces[other].includes(d)))return false;
    for(const other of fan)if(other!==index)setFace(other,null);
    setFace(index,[a,b,d]);
    return true;
  }
  function normal([x,y,z]){
    x*=3;y*=3;z*=3;
    const ux=positions[y]-positions[x],uy=positions[y+1]-positions[x+1],uz=positions[y+2]-positions[x+2];
    const vx=positions[z]-positions[x],vy=positions[z+1]-positions[x+1],vz=positions[z+2]-positions[x+2];
    return [uy*vz-uz*vy,uz*vx-ux*vz,ux*vy-uy*vx];
  }
  function nudge(id,direction,adjacent,face,step=.00006){
    const i=id*3,point=positions.slice(i,i+3);
    const vector=direction.slice();
    if(!point[2])vector[2]=0;
    const length=Math.hypot(...vector);
    if(!length)return false;
    const before=adjacent.map(normal);
    const next=point.map((n,j)=>Math.fround(n+step*vector[j]/length));
    if(next.some((n,j)=>Math.abs(n-v[id][j])>.00015))return false;
    positions.set(next,i);
    const valid=(!face||!collapsed(face))&&adjacent.every((triangle,index)=>{
      const after=normal(triangle),previous=before[index];
      return previous.some(Boolean)?after.reduce((sum,n,j)=>sum+n*previous[j],0)>0:!!face||after.some(Boolean);
    });
    if(valid)moved.set(id,Array.from(next));
    else positions.set(point,i);
    return valid;
  }
  function separateContact(a,b){
    if(distance(a,b)!==0)return false;
    const adjacent=[...star(b)].map(index=>faces[index]);
    if(adjacent.length<3)return false;
    const shared=new Set([...star(a)].flatMap(index=>faces[index]));
    const neighbors=new Set(adjacent.flat().filter(id=>id!==b&&!shared.has(id)));
    if(!neighbors.size)return false;
    const i=b*3,point=positions.slice(i,i+3),direction=[0,0,0];
    for(const neighbor of neighbors){
      const d=point.map((n,j)=>positions[neighbor*3+j]-n),length=Math.hypot(...d);
      if(length)for(let j=0;j<3;j++)direction[j]+=d[j]/length;
    }
    // At a point contact that cannot be joined without pinching, move toward
    // the vertex's own neighbors by a few float32 steps, preserving winding.
    return nudge(b,direction,adjacent)||directions.some(vector=>nudge(b,vector,adjacent));
  }
  const directions=[];
  for(const x of [-1,0,1])for(const y of [-1,0,1])for(const z of [-1,0,1]){
    if(x||y||z)directions.push([x,y,z]);
  }
  function openCollapsedFace(face){
    for(const id of face){
      const adjacent=[...star(id)].map(index=>faces[index]);
      if(adjacent.length<3)continue;
      const neighbors=new Set(adjacent.flat().filter(other=>!face.includes(other)));
      const localDirections=[...neighbors].map(other=>[0,1,2].map(j=>positions[other*3+j]-positions[id*3+j]));
      for(const step of [.000008,.00002,.00006,.00012]){
        for(const direction of [...localDirections,...directions]){
          if(nudge(id,direction,adjacent,face,step))return;
        }
      }
    }
  }
  function removeCollapsedShell(index,[a,b,c]){
    const around=star(a);
    if(around.size!==2||star(b).size!==2||star(c).size!==2)return false;
    const other=[...around].find(i=>i!==index),face=faces[other];
    const j=face.indexOf(a);
    if(j<0||face[(j+1)%3]!==c||face[(j+2)%3]!==b)return false;
    // Two opposite faces with no other incident faces enclose zero volume.
    setFace(index,null);setFace(other,null);
    return true;
  }
  const maxRepairs=Math.min(2400,20*pending.length+20);
  for(let i=0;i<pending.length&&i<maxRepairs;i++){
    const index=pending[i],face=faces[index];
    if(!face||!collapsed(face))continue;
    if(removeCollapsedShell(index,face))continue;
    const edges=face.map((a,j)=>[a,face[(j+1)%3],face[(j+2)%3]]).sort((p,q)=>distance(p[0],p[1])-distance(q[0],q[1]));
    if(edges.some(([a,b])=>distance(a,b)<=.003**2&&collapseEdge(a,b)))continue;
    if(edges.some(edge=>removeFlatFan(index,...edge)))continue;
    const [a,b,c]=edges[2];
    if(flipEdge(index,a,b,c))continue;
    const [first,second]=edges[0];
    if(!separateContact(first,second)&&!separateContact(second,first))openCollapsedFace(face);
  }
  let precisionWarning=false;
  if(stl){
    // Collapsing a degenerate face can expose a new shared edge. Check the
    // repaired faces, and check again for contacts created by a displacement.
    let remaining=pending.length?coincidentEdges(positions,faces):contacts;
    for(let pass=0;pass<2&&remaining.length;pass++){
      for(const [a,b,c,d] of remaining){
        if(distance(a,c)!==0||distance(b,d)!==0)continue;
        separateContact(c,a)||separateContact(a,c)||separateContact(d,b)||separateContact(b,d);
      }
      remaining=coincidentEdges(positions,faces);
    }
    precisionWarning=remaining.length>0;
  }
  const vertices=[],triangles=[],palette=[],ids=new Int32Array(v.length).fill(-1);
  faces.forEach((face,i)=>{
    if(!face)return;
    precisionWarning ||= collapsed(face);
    triangles.push(face.map(id=>{
      if(ids[id]===-1)ids[id]=vertices.push(moved.get(id)??v[id])-1;
      return ids[id];
    }));
    if(colors)palette.push(colors[i]);
  });
  return {...mesh,v:vertices,t:triangles,colors:colors?palette:undefined,precisionWarning};
}
