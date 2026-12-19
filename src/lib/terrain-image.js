// Terrarium encodes metres in the RGB bytes. Canvas readback can alter even
// opaque pixels, so read the file samples directly wherever possible.
function invalidTile(){
  return new Error('Invalid terrain tile.');
}

async function pngPixels(bytes,size){
  const header=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(bytes.length<33||header.getUint32(12)!==0x49484452||
    header.getUint32(16)!==size||header.getUint32(20)!==size)throw invalidTile();
  const {decode,convertIndexedToRgb}=await import('fast-png');
  const png=decode(bytes,{checkCrc:true});
  if(png.width!==size||png.height!==size||(!png.palette&&png.depth!==8))throw invalidTile();
  const data=png.palette?convertIndexedToRgb(png):png.data;
  if(data.length===size*size*4)return data;
  if(data.length!==size*size*3)throw invalidTile();
  const pixels=new Uint8Array(size*size*4),transparent=png.transparency;
  for(let i=0,j=0;i<data.length;i+=3,j+=4){
    const r=data[i],g=data[i+1],b=data[i+2];
    pixels[j]=r;pixels[j+1]=g;pixels[j+2]=b;
    pixels[j+3]=transparent&&r===transparent[0]&&g===transparent[1]&&b===transparent[2]?0:255;
  }
  return pixels;
}

async function webpPixels(bytes,size){
  const decoder=new ImageDecoder({data:bytes,type:'image/webp',colorSpaceConversion:'none'});
  try{
    const {image}=await decoder.decode();
    try{
      if(image.codedWidth!==size||image.codedHeight!==size||!['RGBA','BGRA','RGBX','BGRX'].includes(image.format))throw invalidTile();
      const pixels=new Uint8Array(size*size*4);
      await image.copyTo(pixels,{layout:[{offset:0,stride:size*4}]});
      if(image.format.startsWith('B'))for(let i=0;i<pixels.length;i+=4){
        const b=pixels[i];pixels[i]=pixels[i+2];pixels[i+2]=b;
      }
      if(image.format.endsWith('X'))for(let i=3;i<pixels.length;i+=4)pixels[i]=255;
      return pixels;
    }finally{image.close();}
  }finally{decoder.close();}
}

export async function decodeElevationImage(blob,size){
  const bytes=new Uint8Array(await blob.arrayBuffer());
  if(blob.type==='image/png')return pngPixels(bytes,size);
  // Retain bitmap support for WebP on browsers without WebCodecs or with
  // a decoder that only exposes YUV planes.
  if(typeof ImageDecoder!=='undefined'){
    try{return await webpPixels(bytes,size);}catch{ /* Try the browser's bitmap decoder. */ }
  }
  const bitmap=await createImageBitmap(blob,{colorSpaceConversion:'none',premultiplyAlpha:'none'});
  try{
    if(bitmap.width!==size||bitmap.height!==size)throw invalidTile();
    const ctx=new OffscreenCanvas(size,size).getContext('2d',{willReadFrequently:true});
    ctx.drawImage(bitmap,0,0);
    return ctx.getImageData(0,0,size,size).data;
  }finally{bitmap.close();}
}
