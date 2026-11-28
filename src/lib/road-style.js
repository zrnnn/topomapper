const scales={motorway:1.8,trunk:1.6,primary:1.45,secondary:1.25,tertiary:1.08,residential:.82,unclassified:.72,service:.55};
export const roadClassScale=roadClass=>scales[roadClass]||.7;
export const isMinorRoad=roadClass=>['residential','unclassified','service'].includes(roadClass);
export const roadPoints=road=>Array.isArray(road)?road:road.points;
function mappedWidth(width,max){
  const match=String(width).trim().match(/^(\d+(?:\.\d+)?)\s*(m|ft)?$/i);
  if(!match)return {};
  const metres=Number(match[1])*(match[2]?.toLowerCase()==='ft' ? .3048 : 1);
  return metres>0&&metres<=max?{widthMetres:metres}:{};
}
function tunnelFlag({brunnel,tunnel}={}){
  // OpenMapTiles uses brunnel, Shortbread uses a boolean, and raw OSM
  // also names specific tunnel types such as culverts.
  const tag=String(tunnel??'').trim().toLowerCase();
  return brunnel==='tunnel'||!['','no','false','0'].includes(tag)?{underground:true}:{};
}
export const roadRecord=(points,roadClass='unclassified',width,tags)=>{
  return {points,roadClass,scale:roadClassScale(roadClass),...mappedWidth(width,80),...tunnelFlag(tags)};
};
export const riverRecord=(points,waterway,width,tags)=>({points,waterway,...mappedWidth(width,1000),...tunnelFlag(tags)});

export function lineRings(lines,{joinSegments}={}) {
  const rings=[];
  const joins=new Set();
  for(const {points:line,widthMm} of lines) {
    const radius=widthMm/2;
    for(let i=1;i<line.length;i++) {
      const a=line[i-1],b=line[i],dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);
      if(length<1e-5)continue;
      const nx=-dy/length*radius,ny=dx/length*radius;
      rings.push([[a[0]-nx,a[1]-ny],[b[0]-nx,b[1]-ny],[b[0]+nx,b[1]+ny],[a[0]+nx,a[1]+ny]]);
    }
    // Keep the chord error of round joins below 0.05 mm at every road width.
    const segments=joinSegments??Math.max(8,Math.ceil(Math.PI/Math.acos(1-.05/radius)));
    for(const [x,y] of line){
      const key=x+','+y+','+radius;
      if(joins.has(key))continue;
      joins.add(key);
      rings.push(Array.from({length:segments},(_,i)=>{
        const angle=2*Math.PI*i/segments;
        return [x+radius*Math.cos(angle),y+radius*Math.sin(angle)];
      }));
    }
  }
  return rings;
}
