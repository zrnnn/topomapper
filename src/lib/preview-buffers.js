import {displayMeshSource,meshRows} from './mesh-transfer.js';

export function linearColor(hex){
  return [1,3,5].map(start=>{
    const channel=parseInt(hex.slice(start,start+2),16)/255;
    return channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4;
  });
}

// Preserve the original triangles. Vertices may share attributes only when
// the source index and the face color match.
export function previewBuffers(mesh,parts){
  const surfaces=displayMeshSource(mesh,parts).parts??[{mesh}];
  const inputs=surfaces.map(part=>({part,points:meshRows(part.mesh,'vertices'),faces:meshRows(part.mesh,'triangles')}));
  const capacity=inputs.reduce((sum,{points})=>sum+points.length,0);
  const positionBuffer=new Float32Array(3*capacity),colorBuffer=new Float32Array(3*capacity);
  const layerBuffer=mesh?.faceLayers?new Uint8Array(capacity):null;
  const overflowPositions=[],overflowColors=[],overflowLayers=[];
  const indices=new Uint32Array(3*inputs.reduce((sum,{faces})=>sum+faces.length,0));
  const palette=new Map();
  let vertices=0,nextIndex=0;
  for(const {part,points,faces} of inputs){
    const firstIndex=new Int32Array(points.length).fill(-1);
    const firstColor=new Uint32Array(points.length);
    const otherColors=new Map();
    for(let i=0;i<faces.length;i++){
      const hex=part.color||part.mesh.colors?.[i]||'#D4D6C8';
      // Separate layers even when they start with the same RGB value. A later
      // color edit can then update just one side of the shared edge.
      const layer=part.mesh.faceLayers?.[i],key=layer??hex;
      let color=palette.get(key);
      if(!color){
        color={id:palette.size,rgb:linearColor(hex)};
        palette.set(key,color);
      }
      for(let j=0;j<3;j++){
        const point=faces.at(i,j);
        const first=firstIndex[point];
        let index=first;
        let alternate;
        if(first>=0&&firstColor[point]!==color.id){
          alternate=point+'/'+color.id;
          index=otherColors.get(alternate)??-1;
        }
        if(index<0){
          index=vertices++;
          if(alternate)otherColors.set(alternate,index);
          else{
            firstIndex[point]=index;
            firstColor[point]=color.id;
          }
          if(index<capacity){
            for(let axis=0;axis<3;axis++)positionBuffer[3*index+axis]=points.at(point,axis);
            colorBuffer.set(color.rgb,3*index);
            if(layerBuffer)layerBuffer[index]=layer;
          }else{
            overflowPositions.push(points.at(point,0),points.at(point,1),points.at(point,2));
            overflowColors.push(...color.rgb);
            if(layerBuffer)overflowLayers.push(layer);
          }
        }
        indices[nextIndex++]=index;
      }
    }
  }
  if(vertices<=capacity){
    const display={positions:positionBuffer.subarray(0,3*vertices),colors:colorBuffer.subarray(0,3*vertices),indices};
    if(layerBuffer)display.layers=layerBuffer.subarray(0,vertices);
    return display;
  }
  const positions=new Float32Array(3*vertices),colors=new Float32Array(3*vertices);
  positions.set(positionBuffer);
  positions.set(overflowPositions,positionBuffer.length);
  colors.set(colorBuffer);
  colors.set(overflowColors,colorBuffer.length);
  const display={positions,colors,indices};
  if(layerBuffer){
    display.layers=new Uint8Array(vertices);
    display.layers.set(layerBuffer);
    display.layers.set(overflowLayers,layerBuffer.length);
  }
  return display;
}
