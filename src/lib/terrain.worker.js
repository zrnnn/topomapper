import {mapChanges} from './map-transfer.js';
import {loadTerrain} from './terrain.js';
import {packPrintableMeshes} from './mesh-transfer.js';
import manifoldWasm from 'manifold-3d/manifold.wasm?url';
let enginePromise;
let preparedModelInput;
let savedPlates;
function replacePlates(key,geometry){
  savedPlates?.geometry.dispose();
  savedPlates=geometry?{key,geometry}:null;
}
let preparedMapDrawing,preparedContours,preparedWaterContours,preparedDrawing;
async function modelInputFor({state,settings,geometryRevision}){
  const {modelInput,modelInputKey,validateModelSettings}=await import('./model.js');
  validateModelSettings(settings);
  const key=geometryRevision==null?null:JSON.stringify([geometryRevision,modelInputKey(settings)]);
  if(key!=null&&preparedModelInput?.key===key)return preparedModelInput.input;
  const input=modelInput(state,settings);
  preparedModelInput=key==null?null:{key,input};
  return input;
}
function getEngine(){
  enginePromise??=import('manifold-3d').then(({default:init})=>init({locateFile:()=>manifoldWasm})).then(engine=>{engine.setup();return engine;});
  return enginePromise;
}
self.onmessage=async({data:{type,payload}})=>{
  try {
    let result;
    if(type==='terrain') result=await loadTerrain(payload,{rows:payload.rows??160,cols:payload.cols??160,progress:progress=>self.postMessage({progress})});
    else if(type==='map') {
      const {loadMapLayers}=await import('./map-pipeline.js');
      let lastData=payload.options?.previous?.data;
      const sendProgress=({snapshot,...progress})=>{
        if(snapshot){
          progress.mapPatch=mapChanges(lastData,snapshot);
          lastData=snapshot.data;
        }
        self.postMessage({progress});
      };
      result=await loadMapLayers(payload.state,{...payload.options,progress:sendProgress,buildingInventory:true,
        exactBuildingLoader:async (state,buildings,options)=>{
          const {loadExactCityBuildings}=await import('./osm-building-detail.js');
          return loadExactCityBuildings(state,buildings,options);
        },
        landmarkLoader:async (state,options)=>{
          const {loadLandmarkModels}=await import('./landmark-models.js');
          return loadLandmarkModels(state,{...options,getEngine});
        }});
      self.postMessage({mapPatch:mapChanges(lastData,result)});
      return;
    } else if(type==='drawing') {
      const {state,mapKey,contourKey,key}=payload;
      preparedDrawing=null;
      const {prepareMapDrawing,prepareContourDrawing,prepareWaterContours}=await import('./drawing.js');
      if(preparedMapDrawing?.key!==mapKey)preparedMapDrawing={key:mapKey,value:await prepareMapDrawing(state)};
      const needsContours=state.contour.enabled!==false;
      if(needsContours&&preparedContours?.key!==contourKey){
        preparedContours={key:contourKey,value:await prepareContourDrawing(state)};
      }
      const contours=needsContours?preparedContours.value:[],water=preparedMapDrawing.value.water;
      if(needsContours&&(preparedWaterContours?.contours!==contours||preparedWaterContours?.water!==water)){
        preparedWaterContours={contours,water,value:await prepareWaterContours(state,contours,water)};
      }
      result={...preparedMapDrawing.value,contours,contoursOutsideWater:needsContours?preparedWaterContours.value:[]};
      preparedDrawing={key,data:result};
    } else if(type==='drawing-sheet'){
      const source=payload.drawing??(preparedDrawing?.key===payload.key?preparedDrawing?.data:null);
      if(source){
        if(payload.key&&payload.drawing)preparedDrawing={key:payload.key,data:source};
        const {sheetDrawing}=await import('./tiled-drawing.js');
        result={piece:sheetDrawing(source,payload.tile)};
      }else result=null;
    } else if(type==='drawing-dxf') {
      const drawing=payload.drawing??(preparedDrawing?.key===payload.key?preparedDrawing?.data:null);
      if(drawing){
        const {writeDrawingDxf}=await import('./dxf.js');
        result=writeDrawingDxf(drawing,payload.options);
      }else result=null;
    } else if(type==='drawing-relief') {
      const {renderReliefPixels}=await import('./relief-raster.js');
      result=await renderReliefPixels(payload.state,payload.options);
    } else if(type==='drawing-png') {
      const {renderPrintPng}=await import('./png-render.js');
      try{result=await renderPrintPng(payload);}finally{payload.bitmap.close();}
    } else if(type==='model-preview') {
      self.postMessage({progress:{percent:5,detail:'Starting the 3D preview engine…'}});
      const [engine,{buildQuickModel}]=await Promise.all([getEngine(),import('./quick-model.js')]);
      self.postMessage({progress:{percent:18,detail:'Preparing terrain and printable layer geometry…'}});
      const input=await modelInputFor(payload);
      self.postMessage({progress:{percent:55,detail:'Building terrain and layer surfaces…'}});
      result=buildQuickModel(engine,payload.state,payload.settings,input,{displayOnly:true});
      self.postMessage({progress:{percent:90,detail:'Sending the finished surfaces to the 3D viewer…'}});
    } else if(type==='model') {
      self.postMessage({progress:{percent:2,detail:'Starting solid-modeling engine'}});
      const [engine,{buildModel}]=await Promise.all([getEngine(),import('./model.js')]);
      replacePlates(null,null);
      result=await buildModel(engine,payload.state,payload.settings,progress=>self.postMessage({progress}),
        {colorMesh:payload.display!==false,input:await modelInputFor(payload),plateGeometry:!!payload.plateKey});
      if(result.plateGeometry){
        replacePlates(payload.plateKey,result.plateGeometry);
        delete result.plateGeometry;
      }
    } else if(type==='model-display'){
      const {previewBuffers}=await import('./preview-buffers.js');
      result=previewBuffers(payload.mesh,payload.parts);
    } else if(type==='model-export') {
      self.postMessage({progress:'Encoding model file…'});
      if(payload.layout){
        const {exportTiledModel}=await import('./tiled-model.js');
        const engine=await getEngine();
        const restoring=!savedPlates||savedPlates.key!==payload.plateKey;
        if(restoring){
          if(!payload.source){self.postMessage({result:{needsPlateGeometry:true}});return;}
          const {buildModel}=await import('./model.js');
          const source=payload.source;
          replacePlates(null,null);
          let percent=0;
          const restoringProgress=update=>{
            if(Number.isFinite(update.percent))percent=Math.max(percent,update.percent*.45);
            self.postMessage({progress:{detail:update.detail,percent}});
          };
          const geometry=await buildModel(engine,source.state,source.settings,restoringProgress,
            {colorMesh:false,platesOnly:true,input:await modelInputFor(source)});
          replacePlates(payload.plateKey,geometry);
        }
        result=await exportTiledModel(engine,payload.model,payload.format,payload.layout,savedPlates.geometry,
          update=>self.postMessage({progress:{...update,percent:restoring?45+.55*update.percent:update.percent}}));
      }else{
        const {exportModel}=await import('./model-export.js');result=await exportModel(payload.model,payload.format);
      }
    }
    else throw new Error('Unknown operation.');
    const transfers=[];
    if(type==='drawing-relief'&&result)transfers.push(result.buffer);
    if(type==='model-display')transfers.push(result.positions.buffer,result.colors.buffer,result.indices.buffer);
    if(type==='model-preview'||(type==='model' && payload.display!==false)){
      if(!result.display){
        const {previewBuffers}=await import('./preview-buffers.js');
        result.display=previewBuffers(result.mesh,result.parts);
      }
      transfers.push(result.display.positions.buffer,result.display.colors.buffer,result.display.indices.buffer);
      if(result.display.layers)transfers.push(result.display.layers.buffer);
    }
    if(type==='model')result=packPrintableMeshes(result,transfers);
    if(type==='terrain')transfers.push(result.h.buffer);
    self.postMessage({result},transfers);
  } catch(error) {
    // WASM and library code can throw values without a message. An empty
    // error would otherwise reach the client as a successful empty result.
    self.postMessage({error:error?.message||(error!=null&&String(error))||'The background task failed.'});
  }
};
