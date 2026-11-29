import {ULTRA_MESH_RESOLUTION} from './mesh.js';
import {maxModelWidth} from './area-plan.js';
import {defaultModel,modelColor,MODEL_PRESETS,MODEL_LAYERS,MODEL_SCALES} from './model.js';
import {filterSelectedLayers,incompleteMapLayers} from './layer-selection.js';
import {runWorker} from './worker-client.js';
import {describeError} from './operation-status.js';

export function initModelWorkflow(state,{runExportFlow,signal,onStatus=()=>{},onZoom=()=>{}}) {
  const $=id=>document.getElementById(id);
  let settings=defaultModel(),model=null,job=null,preview=null,disposed=false,revision=0,previewTimer=null,previewRevision=-1,prepared=null;
  let buildingsAvailable=true,availableLayers=null;
  const numeric=['width','resolution','base','fallbackHeight','minBuildingArea',...Object.keys(MODEL_SCALES)];
  const layers=Object.keys(MODEL_LAYERS);
  const layerSelect=$('model-adjustment-layer');
  const layerColor=$('model-layer-color');
  const adjustmentPanels=document.querySelectorAll('[data-model-adjustment]');
  const updateAdjustmentPanel=()=>{
    const layer=layerSelect.value;
    layerColor.value=modelColor(settings,layer);
    for(const panel of adjustmentPanels)panel.hidden=panel.dataset.modelAdjustment!==layer||!settings[layer];
  };
  layerSelect.onchange=updateAdjustmentPanel;
  const updateReadout=el=>{
    const out=$(el.id+'-value');
    if(!out)return;
    out.value=el.value+el.dataset.unit;
    el.setAttribute('aria-valuetext',out.value);
    el.style.setProperty('--range-progress',((el.value-el.min)/(el.max-el.min)*100)+'%');
  };
  function sync(){
    for(const key of layers){
      const available=availableLayers?.[key]!==false && (key!=='buildings'||buildingsAvailable);
      if(!available)settings[key]=false;
      const input=$('model-'+key);
      input.disabled=!available;
      input.checked=settings[key];
      input.title=available?'':'Use Layers in the preview to load this layer.';
    }
    for(const option of layerSelect.options)option.disabled=option.value!=='terrain'&&!settings[option.value];
    if(layerSelect.selectedOptions[0]?.disabled)layerSelect.value='terrain';
    updateAdjustmentPanel();
    for(const key of numeric){
      const el=$('model-'+key);
      el.value=settings[key];
      updateReadout(el);
    }
    document.querySelectorAll('[data-model-preset]').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.modelPreset===settings.preset)));
  }
  const formatSelect=$('model-format');
  const downloadLink=$('modelFileLink');
  function clearDownload(){
    if(downloadLink.hasAttribute('href'))URL.revokeObjectURL(downloadLink.href);
    downloadLink.removeAttribute('href');
    downloadLink.hidden=true;
  }
  const formatHelp={
    '3mf':'Open the 3MF as a project in Bambu Studio or OrcaSlicer. Each map color has a Generic PLA slot. Choose your printer and match the slots to your spools before printing.',
    'stl':'Choose STL for a single fused mesh. The file contains geometry only.',
    'obj':'Choose OBJ for a single fused mesh to open in a 3D editor.'
  };
  function syncFormat(){
    const format=formatSelect.value;
    $('modelFormatHelp').textContent=formatHelp[format];
    $('prepareExportModel').textContent='Prepare & download '+format.toUpperCase();
    $('exportModel').textContent='Download '+format.toUpperCase();
  }
  formatSelect.onchange=()=>{clearDownload();syncFormat();};
  syncFormat();
  function setState(kind,title,detail,percent=null,etaSeconds=null,summary=null){
    const prepare=$('prepareExportModel');
    prepare.hidden=!!model;
    prepare.disabled=kind==='loading';
    formatSelect.disabled=kind==='loading';
    prepare.textContent=kind==='loading'?title+'…':'Prepare & download '+formatSelect.value.toUpperCase();
    $('exportModel').hidden=!model;
    onStatus({state:kind,title,detail,percent,etaSeconds,printable:!!model,cancel:kind==='loading'?()=>job?.abort():null});$('modelFeedback').dataset.state=kind;$('modelTitle').textContent=title;$('modelStatus').textContent=summary||detail;$('modelMetricsPanel').hidden=!summary;$('modelMetrics').textContent=summary?detail:'';$('modelPercent').textContent=Number.isFinite(percent)?`${Math.round(percent)}%`:'';$('modelError').hidden=true;if(Number.isFinite(percent)){$('modelProgress').hidden=false;$('modelProgress').value=percent;}else{$('modelProgress').hidden=kind!=='loading';$('modelProgress').removeAttribute('value');}}
  function invalidate(){clearDownload();clearTimeout(previewTimer);revision++;job?.abort();job=null;model=null;$('exportModel').disabled=true;setState('idle','Preview needs an update','Settings changed. Refresh the preview, then prepare the printable model for export.');$('retryModel').hidden=true;$('updateModel').disabled=false;$('prepareModel').disabled=false;}
  layerColor.onchange=()=>{
    const layer=layerSelect.value,color=layerColor.value.toUpperCase();
    if(modelColor(settings,layer)===color)return;
    settings={...settings,colors:{...settings.colors,[layer]:color}};
    invalidate();
    scheduleQuick();
  };
  for(const key of [...numeric,...layers])$('model-'+key).addEventListener('change',()=>{settings[key]=layers.includes(key)?$('model-'+key).checked:Number($('model-'+key).value);settings.preset='custom';invalidate();sync();scheduleQuick();});
  for(const key of numeric)$('model-'+key).addEventListener('input',event=>{updateReadout(event.currentTarget);invalidate();});
  document.querySelectorAll('[data-model-preset]').forEach(el=>el.onclick=()=>{settings={...settings,...MODEL_SCALES,...MODEL_PRESETS[el.dataset.modelPreset],preset:el.dataset.modelPreset};invalidate();sync();scheduleQuick();});
  const scheduleQuick=()=>{clearTimeout(previewTimer);previewTimer=setTimeout(()=>{if(!disposed)void build(true);},350);};
  const status=(text,percent,quick,title,etaSeconds)=>setState('loading',title||(quick?'Updating quick preview':'Preparing printable model'),text,percent,etaSeconds);
  async function displayModel(next,generation){
    if(!preview){
      const {createModelPreview}=await import('./preview3d.js');
      if(disposed || generation!==revision)return;
      preview=createModelPreview($('preview3d'),onZoom);
    }
    preview.set(next);
    previewRevision=generation;
  }
  function open(deadline){
    if(previewRevision===revision || job)return;
    if(!model){void build(true,deadline);return;}
    const generation=revision;
    void displayModel(model,generation).catch(()=>{
      if(!disposed && generation===revision)setState('warning','Printable model ready','The 3D view could not be drawn. Your printable file is ready in Export.');
    });
  }
  async function build(quick=false,deadline=Date.now()+180000,display=true) {
    invalidate();const generation=revision,controller=new AbortController();job=controller;
    $('updateModel').disabled=true;$('prepareModel').disabled=true;$('retryModel').hidden=true;status(quick?'Drawing terrain and selected layers…':'Preparing the solid-modeling engine…',2,quick);
    try {
      for(const key of numeric)settings[key]=Number($('model-'+key).value);
      const incomplete=incompleteMapLayers(state.osmStatus,settings);
      const cacheKey=JSON.stringify([state.terrainVersion,state.osmDataVersion,settings]);
      const workerState={wMm:state.wMm,hMm:state.hMm,shape:state.shape,terrainData:state.terrainData,
        renderBbox:state.renderBbox,mapSource:state.osmStatus.source,
        // Building groups need the mapped corridors even when their colored
        // layers are hidden. The model still emits only the selected layers.
        osmData:filterSelectedLayers(state.osmData||{}, {loadLayers:settings.buildings?{buildings:true,labels:false}:{...settings,labels:false}})};
      const next=!quick&&prepared?.key===cacheKey?prepared.model:await runWorker(quick?'model-preview':'model',
        {state:workerState,settings,display},{signal:controller.signal,timeoutMs:Math.max(1,deadline-Date.now()),progress:p=>status(p.detail,p.percent,quick,p.title,p.etaSeconds)});
      if(disposed||generation!==revision)return;
      let displayNotice='';
      if(display){
        try{await displayModel(next,generation);}
        catch{
          displayNotice=quick?'The 3D view could not be drawn. Open Export to prepare a printable file.':'The 3D view could not be drawn. The printable file is available in Export.';
        }
      }
      if(disposed||generation!==revision)return;
      if(!quick){model=next;prepared={key:cacheKey,model:next};}
      const missing=layers.slice(1).filter(key=>settings[key]&&!incomplete.includes(key)&&!next.counts[key]);
      const omitted=next.buildingStats?.omitted||0;
      const repaired=next.footprintIssues?.repaired||0;
      const skipped=next.footprintIssues?.skipped||0;
      const geometryNotice=skipped?`${skipped.toLocaleString()} invalid building footprint${skipped===1?' was':'s were'} skipped. The remaining model can be downloaded.`:'';
      const streetsNotice=next.narrowRoads?`${next.narrowRoads.toLocaleString()} local street segments omitted below 0.4 mm.`:'';
      const notices=[displayNotice,
        incomplete.length?'Partial map coverage. The model includes the available geometry.':'',
        missing.length?'No printable features for: '+missing.join(', '):'',
        next.buildingStats?.urbanBlocks?`${next.buildingStats.urbanBlocks.toLocaleString()} estimated blocks in mapped built-up areas`:'',
        next.buildingStats?.printBlocks?`${next.buildingStats.groupedFootprints.toLocaleString()} small footprints combined into ${next.buildingStats.printBlocks.toLocaleString()} blocks at this print size`:'',
        next.buildingStats?.joinedFootprints?`${next.buildingStats.joinedFootprints.toLocaleString()} small footprints joined a neighboring roof`:'',
        next.buildingStats?.coveredFootprints?`${next.buildingStats.coveredFootprints.toLocaleString()} small footprints already inside a modeled roof`:'',
        omitted?`${omitted.toLocaleString()} footprints too small to print or group at this size`:'',
        repaired?`${repaired.toLocaleString()} building footprint${repaired===1?' was':'s were'} repaired`:'',
        geometryNotice,
        next.landmarkFallbacks?`${next.landmarkFallbacks} landmark models used footprint geometry at this print size.`:'',
        next.precisionWarning?'Some seams are at the file format’s precision limit. Inspect the downloaded mesh in your slicer.':'',
        streetsNotice?`${streetsNotice} Increase street width in Layer adjustments or use a larger print size to include more.`:''
      ].filter(Boolean);
      const reliefLabel=next.reliefHeight>0?`${next.meshSpacing.toFixed(2)} mm ${quick?'preview':'export'} grid spacing · ${settings.relief}% relief (${next.reliefHeight.toFixed(2)} mm elevation range)`:'flat base';
      const direct=next.directBuildings?` · ${next.directBuildings.toLocaleString()} direct OpenStreetMap ${next.directBuildings===1?'building':'buildings'}`:'';
      setState(notices.length?'warning':'success',quick?(displayNotice?'3D view unavailable':'Quick preview ready'):notices.length?'Model ready with notices':'Printable model ready',`${next.width.toFixed(1)} × ${next.height.toFixed(1)} mm · ${reliefLabel} · ${next.triangles.toLocaleString()} triangles · ${quick?'display surfaces · open Export to download':'validated fused solid'}. ${Object.entries(next.counts).filter(([key])=>settings[key]).map(([key,n])=>`${n} ${key}`).join(' · ')}${direct}${notices.length?'. '+notices.join('. '):''}`,
        null,null,displayNotice||`${next.width.toFixed(0)} × ${next.height.toFixed(0)} mm${settings.buildings?` · ${next.counts.buildings.toLocaleString()} buildings`:''}${next.landmarkCount?` · ${next.landmarkCount} landmark ${next.landmarkCount===1?'model':'models'}`:''}${geometryNotice?`. ${geometryNotice}`:''}${streetsNotice?`. ${streetsNotice}`:''}`);
      $('exportModel').disabled=quick;
      return model;
    } catch(error) {if(generation===revision){const report=describeError(error,'model');setState(report.kind==='cancelled'?'idle':'error',report.title,report.message);$('modelError').hidden=report.kind==='cancelled';$('modelErrorAction').textContent=report.action;$('modelErrorTechnical').textContent=report.technical;$('retryModel').hidden=report.kind==='cancelled';$('retryModel').onclick=()=>build(quick);}}
    finally {if(generation===revision){job=null;$('updateModel').disabled=false;$('prepareModel').disabled=false;if($('modelFeedback').dataset.state!=='loading')$('modelProgress').hidden=true;}}
  }
  $('updateModel').onclick=()=>build(true);
  $('prepareModel').onclick=()=>build(false);
  $('prepareExportModel').onclick=async()=>{
    if(job)return;
    const format=formatSelect.value;
    const printable=await build(false,undefined,false);
    const exportOpen=$('modal').classList.contains('open') && $('prepareExportModel').closest('.step-content').classList.contains('active');
    if(printable && printable===model && exportOpen)await downloadModel(format);
  };
  $('retryModel').onclick=()=>build(true);
  async function downloadModel(format){
    if(!model)return;
    await runExportFlow(format.toUpperCase(),async (onSave,exportSignal)=>{
      const payload=format==='3mf'?{parts:model.parts,credits:model.credits}:{mesh:model.mesh,credits:model.credits,landmarkCount:model.landmarkCount};
      const file=await runWorker('model-export',{model:payload,format},{signal:exportSignal});
      await onSave();
      if(!file.blob?.size)throw new Error('The export was empty. Please retry.');
      clearDownload();
      downloadLink.href=URL.createObjectURL(file.blob);
      downloadLink.download=file.name;
      downloadLink.textContent='Download '+format.toUpperCase()+' again';
      downloadLink.hidden=false;
      downloadLink.click();
      return file.warning;
    });
  }
  $('exportModel').onclick=()=>downloadModel(formatSelect.value);
  sync();
  function configureArea({overview,samples,minArea,buildingsAvailable:available=true,loadLayers=null}){
    buildingsAvailable=available;
    availableLayers=loadLayers;
    if(overview)settings={...settings,...MODEL_PRESETS.overview,preset:'overview'};
    else{
      if(settings.preset==='overview')Object.assign(settings,MODEL_PRESETS.landscape);
      settings.preset='custom';
      settings.resolution=samples>=240?160:100;
    }
    settings.minBuildingArea=minArea;
    settings.width=state.wMm;
    $('model-width').max=maxModelWidth(state.wMm,state.hMm);
    if(loadLayers){
      for(const key of layers)settings[key]=loadLayers[key]!==false;
      if(settings.terrain && !layers.slice(1).some(key=>settings[key]))settings.resolution=ULTRA_MESH_RESOLUTION;
      settings.preset='custom';
    }
    invalidate();sync();
  }
  return {incompleteLayers:()=>incompleteMapLayers(state.osmStatus,settings),configureArea,open,invalidate,zoom:direction=>preview?.zoom(direction),resetView:()=>preview?.reset(),dispose(){clearDownload();clearTimeout(previewTimer);disposed=true;job?.abort();preview?.dispose();}};
}
