import {mapChanges} from './map-transfer.js';
import {loadTerrain} from './terrain.js';
import {packPrintableMeshes,unpackPrintableMeshes} from './mesh-transfer.js';
import manifoldWasm from 'manifold-3d/manifold.wasm?url';
let enginePromise;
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
    } else if(type==='model-preview') {
      const [engine,{buildQuickModel}]=await Promise.all([getEngine(),import('./quick-model.js')]);
      result=buildQuickModel(engine,payload.state,payload.settings);
    } else if(type==='model') {
      self.postMessage({progress:{percent:2,detail:'Starting solid-modeling engine'}});
      const [engine,{buildModel}]=await Promise.all([getEngine(),import('./model.js')]);
      result=await buildModel(engine,payload.state,payload.settings,progress=>self.postMessage({progress}));
    } else if(type==='model-export') {
      self.postMessage({progress:'Encoding model file…'});
      const {exportModel}=await import('./model-export.js');result=await exportModel(unpackPrintableMeshes(payload.model),payload.format);
    }
    else throw new Error('Unknown operation.');
    const transfers=[];
    if(type==='model-preview'||(type==='model' && payload.display!==false)){
      const {previewBuffers}=await import('./preview-buffers.js');
      result.display=previewBuffers(result.mesh,result.parts);
      transfers.push(result.display.positions.buffer,result.display.colors.buffer);
      if(type==='model-preview')delete result.mesh;
    }
    if(type==='model')result=packPrintableMeshes(result,transfers);
    if(type==='terrain')transfers.push(result.h.buffer);
    self.postMessage({result},transfers);
  } catch(error) { self.postMessage({error:error.message}); }
};
