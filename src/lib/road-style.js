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
export const roadRecord=(points,roadClass='unclassified',width)=>{
  return {points,roadClass,scale:roadClassScale(roadClass),...mappedWidth(width,80)};
};
export const riverRecord=(points,waterway,width)=>({points,waterway,...mappedWidth(width,1000)});
