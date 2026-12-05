// Recolor the selection map while keeping the provider's label placement,
// road widths, zoom transitions, attribution, sprites and glyphs.
export function editorMapStyle(_previous, style) {
  const fills = {
    park:'#c8d3b0', water:'#a5c4c0', landcover_wood:'#b3c5a4',
    landcover_glacier:'#e1ebe4', landcover_ice_shelf:'#e4eae3',
    landuse_residential:'#e9dfcf', building:'#d5bda3'
  };
  return {...style, layers:style.layers.map(layer=>{
    const {id,type}=layer, source=layer['source-layer'];
    let paint;
    if(type==='background')paint={'background-color':'#f5efdf'};
    else if(type==='fill' && fills[id])paint={'fill-color':fills[id]};
    else if(type==='line' && source==='waterway')paint={'line-color':'#8cb3b4'};
    else if(type==='line' && /^(highway|tunnel)_/.test(id)){
      const color=id.includes('casing')?'#ba9e7d':id.includes('motorway')?'#e4c195':
        id.includes('major')?'#f2dfb6':id.includes('path')?'#b8a78c':'#fff9e9';
      paint={'line-color':color};
    }else if(type==='symbol' && layer.layout?.['text-field']){
      paint={'text-color':source?.startsWith('water')?'#405e61':'#514c40','text-halo-color':'#fff9ec'};
    }
    return paint?{...layer,paint:{...layer.paint,...paint}}:layer;
  })};
}
