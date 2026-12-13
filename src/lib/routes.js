// Routes are user files: GPS tracks from a hike, a ride or a race course.
// They are drawn above the map in 2D and printed as a raised colored inlay
// in 3D. Parsing stays tolerant: devices write GPX 1.0/1.1 with or without
// namespaces, routes (rte) instead of tracks, or GeoJSON/KML exports.
import {mapProjection} from './map-parser.js';
import {createGeometry} from './geometry.js';

export const MAX_ROUTE_BYTES=25*1024*1024;
export const MAX_ROUTE_POINTS=500000;
export const DEFAULT_ROUTE_STYLE={enabled:true,color:'#D9480F',width:.8,opacity:100};

// Number('') and Number(null) are 0, which would put a point on the equator.
const number=value=>{if(value==null||(typeof value==='string'&&!value.trim()))return null;const n=Number(value);return Number.isFinite(n)?n:null;};
const validPoint=(lat,lon)=>lat!==null&&lon!==null&&Math.abs(lat)<=90&&Math.abs(lon)<=180;

function attribute(tag,name){
  const match=tag.match(new RegExp('\\s'+name+'\\s*=\\s*["\']([^"\']*)["\']','i'));
  return match?match[1]:null;
}
function decode(text){
  return text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
    .replace(/&#x([0-9a-f]+);/gi,(_,hex)=>String.fromCodePoint(parseInt(hex,16))).replace(/&#(\d+);/g,(_,dec)=>String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&').trim();
}
// Prefer the file or track name over the name of the first waypoint.
function firstName(xml){
  const scopes=[/<(?:\w+:)?metadata\b[\s\S]*?<\/(?:\w+:)?metadata>/i,/<(?:\w+:)?(?:trk|rte|Document|Folder)\b[\s\S]*/i,/[\s\S]*/];
  for(const scope of scopes){
    const block=xml.match(scope)?.[0];
    const match=block?.match(/<(?:\w+:)?name>([\s\S]*?)<\/(?:\w+:)?name>/i);
    if(match&&decode(match[1]))return decode(match[1]).slice(0,120);
  }
  return '';
}

function parseGpx(xml){
  const lines=[];
  // Each trkseg or rte is one continuous line. Waypoints alone are ignored.
  const blocks=xml.match(/<(?:\w+:)?(trkseg|rte)\b[\s\S]*?<\/(?:\w+:)?\1>/gi)??[];
  for(const block of blocks){
    const points=[];
    const pattern=/<(?:\w+:)?(?:trkpt|rtept)\b([^>]*?)(\/>|>([\s\S]*?)<\/(?:\w+:)?(?:trkpt|rtept)>)/gi;
    for(const match of block.matchAll(pattern)){
      const lat=number(attribute(match[1],'lat')),lon=number(attribute(match[1],'lon'));
      if(!validPoint(lat,lon))continue;
      const ele=match[3]?number(match[3].match(/<(?:\w+:)?ele>([^<]*)</i)?.[1]):null;
      points.push([lat,lon,ele]);
    }
    if(points.length>1)lines.push(points);
  }
  return lines;
}

function parseKml(xml){
  const lines=[];
  for(const match of xml.matchAll(/<(?:\w+:)?LineString\b(?:(?!<\/(?:\w+:)?LineString>)[\s\S])*?<(?:\w+:)?coordinates>([\s\S]*?)<\/(?:\w+:)?coordinates>/gi)){
    const points=match[1].trim().split(/\s+/).map(tuple=>{
      const [lon,lat,ele]=tuple.split(',').map(number);
      return validPoint(lat,lon)?[lat,lon,ele??null]:null;
    }).filter(Boolean);
    if(points.length>1)lines.push(points);
  }
  // Google Earth and many sport apps export tracks as gx:Track.
  for(const match of xml.matchAll(/<(?:\w+:)?Track\b[\s\S]*?<\/(?:\w+:)?Track>/gi)){
    const points=[...match[0].matchAll(/<(?:\w+:)?coord>([^<]*)</gi)].map(([,text])=>{
      const [lon,lat,ele]=text.trim().split(/\s+/).map(number);
      return validPoint(lat,lon)?[lat,lon,ele??null]:null;
    }).filter(Boolean);
    if(points.length>1)lines.push(points);
  }
  return lines;
}

function parseGeoJson(data){
  const lines=[];
  const line=coordinates=>{
    if(!Array.isArray(coordinates))return;
    const points=coordinates.map(c=>Array.isArray(c)&&validPoint(number(c[1]),number(c[0]))?[Number(c[1]),Number(c[0]),number(c[2])]:null).filter(Boolean);
    if(points.length>1)lines.push(points);
  };
  const visit=node=>{
    if(!node||typeof node!=='object')return;
    if(node.type==='FeatureCollection')node.features?.forEach(visit);
    else if(node.type==='Feature')visit(node.geometry);
    else if(node.type==='GeometryCollection')node.geometries?.forEach(visit);
    else if(node.type==='LineString')line(node.coordinates);
    else if(node.type==='MultiLineString')node.coordinates?.forEach(line);
  };
  visit(data);
  const name=data?.name??data?.features?.find(f=>f?.properties?.name)?.properties?.name;
  return {lines,name:typeof name==='string'?name.slice(0,120):''};
}

export function parseRouteFile(text,fileName=''){
  if(typeof text!=='string'||!text.trim())throw new Error('The route file is empty.');
  if(text.length>MAX_ROUTE_BYTES)throw new Error('The route file is larger than 25 MB.');
  const fallbackName=String(fileName).replace(/\.[^.]+$/,'').slice(0,120)||'Route';
  // Commented-out segments are not part of the route.
  const trimmed=text.replace(/^\uFEFF/,'').trimStart().replace(/<!--[\s\S]*?-->/g,'');
  let lines,name='';
  if(trimmed.startsWith('{')){
    let data;
    try{data=JSON.parse(trimmed);}catch{throw new Error('The route file is not valid GeoJSON.');}
    ({lines,name}=parseGeoJson(data));
  }else if(/<(?:\w+:)?gpx\b/i.test(trimmed)){
    lines=parseGpx(trimmed);name=firstName(trimmed);
  }else if(/<(?:\w+:)?kml\b/i.test(trimmed)){
    lines=parseKml(trimmed);name=firstName(trimmed);
  }else throw new Error('Unsupported route file. Use GPX, KML or GeoJSON.');
  if(!lines.length)throw new Error('The file contains no track or route line.');
  const total=lines.reduce((sum,line)=>sum+line.length,0);
  if(total>MAX_ROUTE_POINTS)throw new Error('The route has more than 500,000 points.');
  return {name:name||fallbackName,lines,stats:routeStats(lines)};
}

const EARTH_RADIUS_M=6371008.8;
function haversine([lat1,lon1],[lat2,lon2]){
  const rad=Math.PI/180,dLat=(lat2-lat1)*rad,dLon=(lon2-lon1)*rad;
  const a=Math.sin(dLat/2)**2+Math.cos(lat1*rad)*Math.cos(lat2*rad)*Math.sin(dLon/2)**2;
  return 2*EARTH_RADIUS_M*Math.asin(Math.min(1,Math.sqrt(a)));
}

export function routeStats(lines){
  let metres=0,climb=0,points=0;
  for(const line of lines){
    points+=line.length;
    for(let i=1;i<line.length;i++){
      metres+=haversine(line[i-1],line[i]);
      const a=line[i-1][2],b=line[i][2];
      // Ignore GPS jitter below 2 m between samples when summing the ascent.
      if(a!==null&&b!==null&&b-a>2)climb+=b-a;
    }
  }
  return {km:metres/1000,climbMetres:Math.round(climb),points,lines:lines.length};
}

export function routeBounds(lines,marginRatio=.08){
  let south=90,north=-90,west=180,east=-180;
  for(const line of lines)for(const [lat,lon] of line){
    south=Math.min(south,lat);north=Math.max(north,lat);west=Math.min(west,lon);east=Math.max(east,lon);
  }
  if(south>north)return null;
  const padLat=Math.max((north-south)*marginRatio,.002),padLon=Math.max((east-west)*marginRatio,.002);
  return {sw:{lat:Math.max(-85,south-padLat),lng:west-padLon},ne:{lat:Math.min(85,north+padLat),lng:east+padLon}};
}

// Douglas–Peucker in print millimetres. GPS logs often sample every second;
// detail far below the drawn line width only inflates SVG, DXF and meshes.
// The algorithm is quadratic on regular input such as repeated laps, so
// long logs are simplified in overlapping chunks.
export function simplifyLine(points,tolerance=.03,chunk=512){
  if(points.length<=chunk)return simplifyChunk(points,tolerance);
  const out=[];
  for(let i=0;i<points.length-1;i+=chunk-1){
    const part=simplifyChunk(points.slice(i,i+chunk),tolerance);
    for(let j=out.length?1:0;j<part.length;j++)out.push(part[j]);
  }
  return out;
}
function simplifyChunk(points,tolerance){
  if(points.length<3)return points;
  const keep=new Uint8Array(points.length);keep[0]=keep[points.length-1]=1;
  const stack=[[0,points.length-1]],sq=tolerance*tolerance;
  while(stack.length){
    const [first,last]=stack.pop();
    const [ax,ay]=points[first],[bx,by]=points[last],dx=bx-ax,dy=by-ay,len=dx*dx+dy*dy;
    let index=-1,max=sq;
    for(let i=first+1;i<last;i++){
      const [px,py]=points[i];
      const t=len?Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/len)):0;
      const d=(px-ax-t*dx)**2+(py-ay-t*dy)**2;
      if(d>max){max=d;index=i;}
    }
    if(index>0){keep[index]=1;stack.push([first,index],[index,last]);}
  }
  return points.filter((_,i)=>keep[i]);
}

// Clipping at an edge or corner can leave a run without length. With round
// caps it would draw a dot.
const degenerate=points=>points.every(([x,y])=>Math.abs(x-points[0][0])<1e-6&&Math.abs(y-points[0][1])<1e-6);

// Project to map millimetres for the loaded area and clip to the frame shape.
export function projectRoutes(state,lines,{tolerance=.03}={}){
  if(!state?.renderBbox||!lines?.length)return [];
  const project=mapProjection(state);
  const geometry=createGeometry(state),frame=geometry.getClipPolygon();
  const result=[];
  for(const line of lines){
    const projected=simplifyLine(line.map(([lat,lon])=>project(lat,lon)),tolerance);
    for(const points of geometry.clipPolylineToPolygon(projected,frame))if(points.length>1&&!degenerate(points))result.push(points);
  }
  return result;
}

export const routePath=points=>points.map(([x,y],i)=>(i?'L':'M')+x.toFixed(3)+' '+y.toFixed(3)).join('');

// Liang–Barsky per segment. Sheets of a multi-plate layout are rectangles.
export function clipLinesToRect(lines,{x,y,width,height}){
  const x1=x+width,y1=y+height,result=[];
  for(const line of lines){
    let run=[];
    const flush=()=>{if(run.length>1&&!degenerate(run))result.push(run);run=[];};
    for(let i=1;i<line.length;i++){
      const [ax,ay]=line[i-1],[bx,by]=line[i],dx=bx-ax,dy=by-ay;
      let t0=0,t1=1,inside=true;
      for(const [p,q] of [[-dx,ax-x],[dx,x1-ax],[-dy,ay-y],[dy,y1-ay]]){
        if(p===0){if(q<0){inside=false;break;}continue;}
        const r=q/p;
        if(p<0){if(r>t1){inside=false;break;}if(r>t0)t0=r;}
        else{if(r<t0){inside=false;break;}if(r<t1)t1=r;}
      }
      if(!inside){flush();continue;}
      const start=[ax+t0*dx,ay+t0*dy],end=[ax+t1*dx,ay+t1*dy];
      const last=run.at(-1);
      if(!last||Math.abs(last[0]-start[0])>1e-9||Math.abs(last[1]-start[1])>1e-9){flush();run.push(start);}
      run.push(end);
      if(t1<1)flush();
    }
    flush();
  }
  return result;
}

