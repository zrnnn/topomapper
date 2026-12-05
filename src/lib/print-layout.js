// Millimetres in the assembled map, with row 1 at the north edge.
export const singleSheet=Object.freeze({columns:1,rows:1,bed:300});

export function checkedLayout(layout=singleSheet){
  const {columns,rows,bed}=layout;
  if(![columns,rows].every(n=>Number.isInteger(n)&&n>=1&&n<=4) ||
     !Number.isFinite(bed)||bed<50||bed>300)throw new Error('Choose 1–4 rows and columns and a usable plate size of 50–300 mm.');
  return layout;
}

export const tiled=(layout)=>!!layout&&(layout.rows>1||layout.columns>1);

export function layoutTiles(width,height,layout=singleSheet){
  const {columns,rows,bed}=checkedLayout(layout);
  if(![width,height].every(n=>Number.isFinite(n)&&n>0)||width>columns*bed+1e-6||height>rows*bed+1e-6)
    throw new Error('The finished map exceeds the selected plates. Reduce its size or add a row or column.');
  return Array.from({length:rows*columns},(_,index)=>{
    const row=Math.floor(index/columns),column=index%columns;
    const x=width*column/columns,y=height*row/rows;
    const right=width*(column+1)/columns,bottom=height*(row+1)/rows;
    return {id:`R${row+1}-C${column+1}`,row,column,x,y,right,bottom,width:right-x,height:bottom-y};
  });
}

export function gridPath(width,height,layout){
  if(!tiled(layout))return '';
  const lines=[];
  for(let i=1;i<layout.columns;i++)lines.push(`M${width*i/layout.columns},0v${height}`);
  for(let j=1;j<layout.rows;j++)lines.push(`M0,${height*j/layout.rows}h${width}`);
  return lines.join('');
}
