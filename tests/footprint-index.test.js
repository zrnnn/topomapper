import test from 'node:test';
import assert from 'node:assert/strict';
import {footprintIndex,footprintGrid,footprintBounds} from '../src/lib/footprint-index.js';

function random(seed){return ()=>((seed=Math.imul(seed^seed>>>15,0x2c1b3c6d)+0x6d2b79f5|0)>>>0)/4294967296;}
const square=(x,y,w,h)=>({polygons:[[[[x,y],[x+w,y],[x+w,y+h],[x,y+h]]]]});

test('Grid size follows record count and footprint size, within bounds',()=>{
  const boxes=n=>Array.from({length:n},()=>({minX:0,minY:0,maxX:.5,maxY:.5}));
  assert.deepEqual(footprintGrid(boxes(10),100,100),{cols:16,rows:16});
  const dense=footprintGrid(boxes(60000),1000,1000);
  assert.ok(dense.cols*dense.rows>=60000/8 && dense.cols*dense.rows<=60000/4,JSON.stringify(dense));
  const wide=footprintGrid(boxes(60000),4000,1000);
  assert.ok(wide.cols>3*wide.rows);
  // Large records do not get cells much smaller than themselves.
  const large=footprintGrid(Array.from({length:60000},()=>({minX:0,minY:0,maxX:200,maxY:200})),1000,1000);
  assert.deepEqual(large,{cols:16,rows:16});
  assert.deepEqual(footprintGrid(Array.from({length:6000},()=>({minX:0,minY:0,maxX:0,maxY:0})),1e6,1),{cols:1024,rows:16});
  assert.deepEqual(footprintGrid([],0,0),{cols:16,rows:16});
});

test('Index queries match a full scan in input order',()=>{
  const next=random(3),records=[];
  for(let i=0;i<20000;i++)records.push(square(next()*1100-50,next()*600-50,next()*(next()<.01?300:4),next()*4));
  const lookup=footprintIndex(records,1000,500),boxes=records.map(footprintBounds);
  for(let q=0;q<400;q++){
    const x=next()*1000,y=next()*500,w=next()*(q%10?20:400),h=next()*20;
    const box={minX:x,minY:y,maxX:x+w,maxY:y+h};
    const expected=records.filter((_,i)=>{const b=boxes[i];return b.minX<box.maxX&&b.maxX>box.minX&&b.minY<box.maxY&&b.maxY>box.minY;});
    assert.deepEqual([...lookup(box)],expected);
  }
});

test('Wide footprint queries return the same records in input order',async()=>{
  const {footprintIndex}=await import('../src/lib/footprint-index.js');
  const records=Array.from({length:400},(_,i)=>({polygons:[[[[i%20*5,Math.floor(i/20)*5],[i%20*5+3,Math.floor(i/20)*5],[i%20*5+3,Math.floor(i/20)*5+3],[i%20*5,Math.floor(i/20)*5]]]]}));
  const query=footprintIndex(records,100,100);
  assert.deepEqual([...query({minX:-1,minY:-1,maxX:101,maxY:101})],records);
  assert.deepEqual([...query({minX:0,minY:0,maxX:4,maxY:4})],[records[0]]);
});
