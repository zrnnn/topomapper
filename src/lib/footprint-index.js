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
// The grid grows with the record count (about six records per cell) but cells
// stay at least half the mean footprint size, so large records are not copied
// into many cells. Results list records in input order for any grid size.
const RECORDS_PER_CELL=6,MIN_CELLS=16,MAX_CELLS=1024;
export function footprintGrid(boxes,width,height){
  let spanX=0,spanY=0,count=0;
  for(const box of boxes){
    if(!(box.maxX>=box.minX&&box.maxY>=box.minY))continue;
    spanX+=box.maxX-box.minX;spanY+=box.maxY-box.minY;count++;
  }
  const cells=Math.max(1,count/RECORDS_PER_CELL),aspect=width>0&&height>0?width/height:1;
  const size=(ideal,span,extent)=>{
    let n=Math.round(ideal);
    if(count&&span>0&&extent>0)n=Math.min(n,Math.ceil(2*extent*count/span));
    return Math.max(MIN_CELLS,Math.min(MAX_CELLS,n||0));
  };
  return {cols:size(Math.sqrt(cells*aspect),spanX,width),rows:size(Math.sqrt(cells/aspect),spanY,height)};
}

export function footprintIndex(records,width,height) {
  const items=records.map((record,index)=>({record,box:footprintBounds(record),index,seen:0}));
  const {cols,rows}=footprintGrid(items.map(item=>item.box),width,height);
  const buckets=new Map();
  const cell=(value,span,n)=>Math.max(0,Math.min(n-1,Math.floor(n*value/span)||0));
  const range=box=>[cell(box.minX,width,cols),cell(box.maxX,width,cols),cell(box.minY,height,rows),cell(box.maxY,height,rows)];
  for(const item of items){
    const [x0,x1,y0,y1]=range(item.box);
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
      const key=cols*y+x,bucket=buckets.get(key);
      if(bucket)bucket.push(item);else buckets.set(key,[item]);
    }
  }
  let query=0;
  return box=>{
    const [x0,x1,y0,y1]=range(box);
    // A query over a large part of the map is faster as one ordered scan.
    if((x1-x0+1)*(y1-y0+1)*RECORDS_PER_CELL>items.length/4){
      const hits=new Set();
      for(const {record,box:b} of items)if(b.minX<box.maxX && b.maxX>box.minX && b.minY<box.maxY && b.maxY>box.minY)hits.add(record);
      return hits;
    }
    const found=[],stamp=++query;
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
      const bucket=buckets.get(cols*y+x);
      if(!bucket)continue;
      for(const item of bucket){
        if(item.seen===stamp)continue;
        item.seen=stamp;
        const b=item.box;
        if(b.minX<box.maxX && b.maxX>box.minX && b.minY<box.maxY && b.maxY>box.minY)found.push(item);
      }
    }
    if(x0!==x1||y0!==y1)found.sort((a,b)=>a.index-b.index);
    return new Set(found.map(item=>item.record));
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
