import {latitudeY} from './terrain.js';

const light=[-.62,-.48,.6];
const lightLength=Math.hypot(...light);
const ambient=.36;
const relief=1.65;

export function createHillshade({cols,rows,h},bounds){
  const {sw,ne}=bounds;
  const worldMetres=2*Math.PI*6371008.8*Math.cos((sw.lat+ne.lat)*Math.PI/360);
  const dx=(ne.lng-sw.lng)/360*worldMetres/(cols-1);
  const dy=(latitudeY(sw.lat)-latitudeY(ne.lat))*worldMetres/(rows-1);
  const lastCol=cols-1,lastRow=rows-1,shade=new Float32Array(h.length);
  for(let row=0;row<rows;row++){
    const north=Math.max(0,row-1),south=Math.min(lastRow,row+1);
    for(let col=0;col<cols;col++){
      const west=Math.max(0,col-1),east=Math.min(lastCol,col+1);
      // The normal uses metres on all three axes. One-sided differences at
      // the frame keep a sloping surface lit consistently up to its edges.
      const x=(h[row*cols+west]-h[row*cols+east])*relief/((east-west)*dx);
      const y=(h[north*cols+col]-h[south*cols+col])*relief/((south-north)*dy);
      const lit=(x*light[0]+y*light[1]+light[2])/(Math.hypot(x,y,1)*lightLength);
      shade[row*cols+col]=ambient+Math.max(0,lit)*(1-ambient);
    }
  }

  return (nx,ny)=>{
    const x=nx*lastCol,y=ny*lastRow;
    const col=Math.min(lastCol-1,Math.floor(x)),row=Math.min(lastRow-1,Math.floor(y));
    const tx=x-col,ty=y-row,i=row*cols+col;
    const top=shade[i]*(1-tx)+shade[i+1]*tx;
    const bottom=shade[i+cols]*(1-tx)+shade[i+cols+1]*tx;
    return top*(1-ty)+bottom*ty;
  };
}
