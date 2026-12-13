import {EXPORT_NOTICE} from './export-origin.js';
import {createGeometry} from './geometry.js';

function svgAtPixelSize(markup,w,h){
  return new Blob([markup.replace(/<svg\b[^>]*>/,root=>root
    .replace(/\bwidth="[^"]*"/,`width="${w}"`)
    .replace(/\bheight="[^"]*"/,`height="${h}"`))],{type:'image/svg+xml;charset=utf-8'});
}

// Decode an SVG through the document's image loader before transferring its
// bitmap. Chromium's bitmap decoder rejects a direct SVG Blob.
export async function decodePngArtwork(artwork,width,height,signal){
  const image=await loadSvgImage(svgAtPixelSize(artwork,width,height),signal);
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    createImageBitmap(image).then(bitmap=>{
      if(signal?.aborted)bitmap.close();
      else resolve(bitmap);
    },reject).finally(()=>signal?.removeEventListener('abort',abort));
  });
}

// Decode before drawing. A late browser callback must never save a file
// after the export has timed out and the user has retried.
async function loadSvgImage(svg,signal){
  signal?.throwIfAborted();
  const url=URL.createObjectURL(svg);
  const image=new Image();
  let timer,abort;
  try{
    await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(new Error('PNG rendering timed out. Lower the PNG resolution or turn off shaded relief and retry.')),30000);
      image.onload=resolve;
      image.onerror=()=>reject(new Error('PNG rendering failed while reading the map artwork. Try SVG or turn off shaded relief.'));
      abort=()=>reject(signal.reason);
      signal?.addEventListener('abort',abort,{once:true});
      image.src=url;
    });
    signal?.throwIfAborted();
    return image;
  }finally{
    clearTimeout(timer);signal?.removeEventListener('abort',abort);
    image.onload=null;image.onerror=null;URL.revokeObjectURL(url);
  }
}

export async function renderPrintPng({artwork,bitmap,width,height,state,background,layered,alpha,blend,reliefEdge=1600},
    {signal,pause}={}){
  signal?.throwIfAborted();
  const makeCanvas=(w,h)=>{
    if(bitmap)return new OffscreenCanvas(w,h);
    const canvas=document.createElement('canvas');
    canvas.width=w;canvas.height=h;
    return canvas;
  };
  const canvas=makeCanvas(width,height),ctx=canvas.getContext('2d');
  if(!ctx)throw new Error('The browser could not allocate a canvas. Reduce the PNG resolution and retry.');
  const {clipCanvasToShape}=createGeometry(state);
  ctx.fillStyle=background;
  ctx.fillRect(0,0,width,height);
  if(!layered)clipCanvasToShape(ctx,width,height);
  else if(alpha){
    const scale=Math.min(1,reliefEdge/Math.max(width,height));
    const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
    const {renderReliefPixels}=await import('./relief-raster.js');
    const pixels=await renderReliefPixels(state,{width:w,height:h,alpha,pause});
    signal?.throwIfAborted();
    if(pixels){
      const relief=makeCanvas(w,h);
      relief.getContext('2d').putImageData(new ImageData(pixels,w,h),0,0);
      ctx.save();
      clipCanvasToShape(ctx,width,height);
      ctx.imageSmoothingEnabled=true;
      ctx.imageSmoothingQuality='high';
      ctx.globalCompositeOperation=blend;
      ctx.drawImage(relief,0,0,width,height);
      ctx.restore();
    }
  }
  let encoded;
  if(bitmap){
    ctx.drawImage(bitmap,0,0,width,height);
    bitmap.close();
    encoded=await canvas.convertToBlob({type:'image/png'});
  }else{
    const image=await loadSvgImage(svgAtPixelSize(artwork,width,height),signal);
    ctx.drawImage(image,0,0,width,height);
    encoded=await encodePng(canvas,undefined,signal);
  }
  signal?.throwIfAborted();
  return pngPrintSize(encoded,width,height,state.wMm,state.hMm);
}

export function encodePng(canvas,timeoutMs=30000,signal){
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    const abort=()=>{cleanup();reject(signal.reason);};
    const timer=setTimeout(()=>{
      cleanup();
      reject(new Error('PNG encoding timed out. Reduce the PNG resolution and retry.'));
    },timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    try{
      canvas.toBlob(blob=>{
        cleanup();
        if(blob)resolve(blob);
        else reject(new Error('PNG encoding failed. Reduce the PNG resolution and retry.'));
      },'image/png');
    }catch(error){cleanup();reject(error);}
  });
}


// PNG stores the payload length and a CRC over the four-byte type and payload.
function pngChunk(type, data) {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(new TextEncoder().encode(type), 4);
  chunk.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, chunk.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  view.setUint32(chunk.length - 4, (crc ^ 0xffffffff) >>> 0);
  return chunk;
}

const softwareChunk = pngChunk('tEXt', new TextEncoder().encode('Software\0' + EXPORT_NOTICE));

// Preserve selected print dimensions and add non-rendering file provenance.
// Blob slices keep the compressed pixel data intact even on large maps.
export async function pngPrintSize(blob,widthPx,heightPx,widthMm,heightMm){
  const density = new Uint8Array(9);
  const view = new DataView(density.buffer);
  view.setUint32(0, Math.round(widthPx * 1000 / widthMm));
  view.setUint32(4, Math.round(heightPx * 1000 / heightMm));
  density[8] = 1;
  let marked = false;
  for (let offset = 8; offset + 12 <= blob.size;) {
    const header = new DataView(await blob.slice(offset, offset + 8).arrayBuffer());
    const length = header.getUint32(0), type = header.getUint32(4);
    const end = offset + length + 12;
    if (end > blob.size) break;
    if (type === 0x74455874 && length + 12 === softwareChunk.length) {
      const existing = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      marked ||= existing.every((byte, i) => byte === softwareChunk[i]);
    }
    if (type === 0x70485973 || type === 0x49444154) {
      const chunks = [blob.slice(0, offset)];
      if (!marked) chunks.push(softwareChunk);
      chunks.push(pngChunk('pHYs', density), blob.slice(type === 0x70485973 ? end : offset));
      return new Blob(chunks, {type:'image/png'});
    }
    offset = end;
  }
  throw new Error('PNG encoding failed. Reduce the PNG resolution and retry.');
}
