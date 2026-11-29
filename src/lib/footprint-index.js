import {ringBounds} from './geometry.js';

export function footprintBounds(record) {
  const bounds={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};
  for(const [ring] of record.polygons){
    const box=ringBounds(ring);
    bounds.minX=Math.min(bounds.minX,box.minX);bounds.maxX=Math.max(bounds.maxX,box.maxX);
    bounds.minY=Math.min(bounds.minY,box.minY);bounds.maxY=Math.max(bounds.maxY,box.maxY);
  }
  return bounds;
}

// Both inputs use the same projected map coordinates. Index only occupied
// cells so matching a city block does not compare every pair of polygons.
export function footprintIndex(records,width,height) {
  const buckets=new Map();
  const cell=(value,span)=>Math.max(0,Math.min(15,Math.floor(16*value/span)));
  function visit(box,fn){
    for(let y=cell(box.minY,height);y<=cell(box.maxY,height);y++)
      for(let x=cell(box.minX,width);x<=cell(box.maxX,width);x++)fn(16*y+x);
  }
  for(const record of records){
    const box=footprintBounds(record),item={record,box};
    visit(box,key=>{
      if(!buckets.has(key))buckets.set(key,[]);
      buckets.get(key).push(item);
    });
  }
  return box=>{
    const hits=new Set();
    visit(box,key=>{
      for(const item of buckets.get(key)||[]){
        const b=item.box;
        if(b.minX<box.maxX && b.maxX>box.minX && b.minY<box.maxY && b.maxY>box.minY)hits.add(item.record);
      }
    });
    return hits;
  };
}

// Independent catalogs can place the same monument several metres apart.
// Compare the modeled extents, which stay meaningful at any map print scale.
export function sameLandmarkSite(a,b){
  const x=a.bounds,y=b.bounds;
  if(!x||!y)return false;
  const area=p=>(p.maxX-p.minX)*(p.maxY-p.minY);
  const small=Math.min(area(x),area(y)),large=Math.max(area(x),area(y));
  if(small<=0 || small<large*.6)return false;
  const overlap=Math.max(0,Math.min(x.maxX,y.maxX)-Math.max(x.minX,y.minX))*
    Math.max(0,Math.min(x.maxY,y.maxY)-Math.max(x.minY,y.minY));
  if(overlap<small*.76)return false;
  if(a.assetId!=null && a.assetId===b.assetId)return true;
  if(a.source===b.source)return false;
  return Math.min(a.heightMetres,b.heightMetres)>.75*Math.max(a.heightMetres,b.heightMetres);
}
