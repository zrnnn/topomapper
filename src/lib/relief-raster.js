import {createGeometry} from './geometry.js';
import {createHillshade} from './hillshade.js';

const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
const lerp=(a,b,t)=>a+(b-a)*t;
function findBandIndex(value, boundaries) {
  if(value <= boundaries[0]) return 0;
  if(value >= boundaries[boundaries.length - 1]) return boundaries.length - 2;
  let lo = 0;
  let hi = boundaries.length - 2;
  while(lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if(value < boundaries[mid]) {
      hi = mid - 1;
    } else if(value >= boundaries[mid + 1]) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(boundaries.length - 2, lo));
}

function colorToRgb(color){
  if(typeof color==='object'&&color)return color;
  const hex=/^#[0-9a-f]{6}$/i.test(color)?parseInt(color.slice(1),16):0;
  return {r:hex>>16,g:(hex>>8)&255,b:hex&255};
}

function gradientColor(startColor, endColor, t) {
  const s = colorToRgb(startColor);
  const e = colorToRgb(endColor);
  const tt = clamp(t, 0, 1);
  return {
    r: Math.round(lerp(s.r, e.r, tt)),
    g: Math.round(lerp(s.g, e.g, tt)),
    b: Math.round(lerp(s.b, e.b, tt))
  };
}

export function getHypsometricStops(scheme,mapFeatures) {
  if(scheme === 'mono') {
    return ['#FFFFFF', '#E6E6E6', '#CCCCCC', '#B3B3B3', '#999999', '#7F7F7F', '#666666', '#4D4D4D', '#333333'];
  }
  if(scheme === 'terra') {
    return ['#1F4E5F', '#3E6F6E', '#6A8E6D', '#9CAD68', '#C9B86A', '#D5A86A', '#C98B5E', '#B16F50', '#8C5A44'];
  }
  if(scheme === 'glacier') {
    return ['#0E2A47', '#1D4C6B', '#2F6E8E', '#4D90A8', '#7BB1C2', '#A6CAD5', '#CDE1E6', '#E5EFF2', '#F4F8FA'];
  }
  const stops = [
    '#0F3E63',
    '#1F5C83',
    '#3B7EA6',
    '#6AA1C2',
    '#9EC3D9',
    '#BFD9B3',
    '#9FBE7E',
    '#CBB878',
    '#B18D5B',
    '#8E6C45'
  ];
  const waterColor = mapFeatures?.waterAreas?.color;
  const greenColor = mapFeatures?.greenAreas?.color;
  if(waterColor && greenColor) {
    stops[0] = waterColor;
    stops[1] = gradientColor(waterColor, greenColor, 0.55);
    stops[2] = greenColor;
  } else if(waterColor) {
    stops[0] = waterColor;
    stops[1] = gradientColor(waterColor, stops[2], 0.5);
  } else if(greenColor) {
    stops[0] = gradientColor(greenColor, stops[0], 0.6);
    stops[1] = greenColor;
  }
  return stops;
};


export async function renderReliefPixels(state,{width,height,alpha,tile,pause=()=>{}}){
  const {getShapeHeightRange,getContourLevels,getZInterpolated}=createGeometry(state);
  const range=getShapeHeightRange();
  if(!range)return null;
  const strength=clamp(state.png.reliefStrength??.45,0,1);
  const warm=colorToRgb(state.png.reliefWarm),shadow=colorToRgb(state.png.reliefShadow);
  function smoothstep(t) {
    const clamped = clamp(t, 0, 1);
    return clamped * clamped * (3 - 2 * clamped);
  }

  function getSmoothedBandColor(zNorm, boundaries, bandColors) {
    const band = findBandIndex(zNorm, boundaries);
    let color = bandColors[band];
    const lower = boundaries[band];
    const upper = boundaries[band + 1];
    // Heights are metres above the grid minimum. Blend a small share of each
    // band so adjacent colors meet at 50% exactly on the contour level.
    const blendWindow = Math.max(upper - lower, 0) * 0.08;
    if(blendWindow > 0) {
      if(band > 0) {
        const t = smoothstep((zNorm - lower) / blendWindow);
        color = mixColor(bandColors[band - 1], color, 0.5 + 0.5 * t);
      }
      if(band < bandColors.length - 1) {
        const t = smoothstep((upper - zNorm) / blendWindow);
        color = mixColor(color, bandColors[band + 1], 0.5 - 0.5 * t);
      }
    }
    return { band, color };
  }

  const getScaledGradientT = (t) => {
    const scale = Math.max(0.3, Math.min(2.0, (state.png.gradientScale ?? 100) / 100));
    const shift = Math.max(-0.8, Math.min(0.8, (state.png.gradientShift ?? 0) / 100));
    return clamp((t - 0.5) / scale + 0.5 + shift, 0, 1);
  };

  const getHypsometricBandColor = (t, scheme, bandCount) => {
    const clamped = getScaledGradientT(t);
    const bandIndex = Math.min(bandCount - 1, Math.floor(clamped * bandCount));
    const stops = getHypsometricStops(scheme,state.mapFeatures);
    if(bandCount <= 1) return colorToRgb(stops[0]);
    const scaled = bandIndex / (bandCount - 1);
    const stopIndex = scaled * (stops.length - 1);
    const low = Math.floor(stopIndex);
    const high = Math.min(stops.length - 1, low + 1);
    const mixT = stopIndex - low;
    const base = gradientColor(stops[low], stops[high], mixT);
    return base;
  };

  function mixColor(base, overlay, t) {
    const tt = clamp(t, 0, 1);
    return {
      r: Math.round(lerp(base.r, overlay.r, tt)),
      g: Math.round(lerp(base.g, overlay.g, tt)),
      b: Math.round(lerp(base.b, overlay.b, tt))
    };
  }

  function applyReliefOverlay(baseColor, shade, elevationT) {
    if(strength <= 0) return baseColor;
    const highlight = clamp((shade - 0.5) * 2, 0, 1) * strength;
    const shadowMix = clamp((0.5 - shade) * 2, 0, 1) * strength;
    const peakBoost = clamp((elevationT - 0.6) / 0.4, 0, 1) * (strength * 0.45);
    let color = mixColor(baseColor, warm, clamp(highlight + peakBoost, 0, 1));
    color = mixColor(color, shadow, shadowMix);
    return color;
  }


  // Use the drawn contour levels so color steps meet the contour lines, also
  // where a circle or hexagon frame excludes the terrain extremes.
  const boundaries=[range.minNorm,...getContourLevels().filter(level=>level>range.minNorm&&level<range.maxNorm),range.maxNorm];
  const bandColors=[];
  for(let i=0;i<boundaries.length-1;i++){
    const mean=(boundaries[i]+boundaries[i+1])/2;
    const t=range.maxNorm===range.minNorm?0:(mean-range.minNorm)/(range.maxNorm-range.minNorm);
    bandColors.push(getHypsometricBandColor(t,state.png.scheme,Math.max(2,boundaries.length-1)));
  }
  const shadeAt=createHillshade(state.terrainData,state.renderBbox);
  const pixels=new Uint8ClampedArray(width*height*4);
  const dx=1/Math.max(1,width-1),dy=1/Math.max(1,height-1);
  const span=range.maxNorm-range.minNorm;
  for(let y=0;y<height;y++){
    const ny=tile?(tile.y+y*dy*tile.height)/state.hMm:y*dy;
    for(let x=0;x<width;x++){
      const nx=tile?(tile.x+x*dx*tile.width)/state.wMm:x*dx;
      const z=getZInterpolated(nx,ny);
      const {color:band}=getSmoothedBandColor(z,boundaries,bandColors);
      const color=applyReliefOverlay(band,shadeAt(nx,ny),span?(z-range.minNorm)/span:0);
      const index=(y*width+x)*4;
      pixels[index]=color.r;
      pixels[index+1]=color.g;
      pixels[index+2]=color.b;
      pixels[index+3]=alpha;
    }
    if(y%8===7)await pause();
  }
  return pixels;
}
