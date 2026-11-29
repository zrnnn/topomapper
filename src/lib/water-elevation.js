// Only a surface elevation is a datum. Depth and building-style height
// attributes describe different measurements.
export function waterElevation(tags={},layer){
  const types=[layer,tags.water,tags.waterway,tags.class,tags.kind,tags.subclass,tags.natural];
  if(types.some(v=>v==='sea'||v==='ocean'||v==='coastline'))return {waterLevelM:0};
  // An inland lake may also carry place=sea (e.g. a named inland sea).
  if(!tags.water&&(tags.place==='sea'||tags.place==='ocean'))return {waterLevelM:0};
  // A spot elevation on a river cannot set the height of the whole reach.
  if(types.some(v=>v==='river'||v==='riverbank'||v==='stream'||v==='canal'))return {waterProfile:'flowing'};
  const value=String(tags.ele??'').trim().match(/^([+-]?\d+(?:\.\d+)?)\s*(m|ft)?$/i);
  if(!value)return {};
  const metres=Number(value[1])*(value[2]?.toLowerCase()==='ft' ? .3048 : 1);
  return Number.isFinite(metres)&&metres>=-500&&metres<=9000?{waterLevelM:metres}:{};
}
