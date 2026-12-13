import {tiled} from './print-layout.js';
import {maxModelWidth} from './area-plan.js';
import {defaultModel,modelColor,filamentSlots,MODEL_PRESETS,MODEL_LAYERS,MODEL_SCALES,ULTRA_MESH_RESOLUTION} from './model-settings.js';
import {filterSelectedLayers,incompleteMapLayers} from './layer-selection.js';
import {runWorker} from './worker-client.js';
import {describeError} from './operation-status.js';
import {displayMeshSource} from './mesh-transfer.js';

// Unique within the page and its worker pool, including local-network previews.
let nextPlateKey=0;

export function initModelWorkflow(state,{runExportFlow,signal,onStatus=()=>{},onZoom=()=>{}}) {
  const $=id=>document.getElementById(id);
  let settings=defaultModel(),model=null,job=null,preview=null,disposed=false,revision=0,previewTimer=null,previewRevision=-1,prepared=null;
  let quickReady;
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
      const available=key==='route'?!!state.route?.lines?.length:availableLayers?.[key]!==false && (key!=='buildings'||buildingsAvailable);
      if(!available)settings[key]=false;
      const input=$('model-'+key);
      input.disabled=!available;
      input.checked=settings[key];
      input.title=available?'':key==='route'?'Add a route in the Area step.':'Use Layers in the preview to load this layer.';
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
    $('bambuOpenHelp').hidden=true;
  }
  const formatHelp={
    '3mf':'Open the 3MF as a project in Bambu Studio or OrcaSlicer. Each map color has a Generic PLA slot. Choose your printer and match the slots to your spools before printing.',
    'stl':'Choose STL for a single fused mesh. The file contains geometry only.',
    'obj':'Choose OBJ for a single fused mesh to open in a 3D editor.'
  };
  let previewParts=null;
  function showFilaments(){
    const panel=$('modelFilaments');
    panel.hidden=formatSelect.value!=='3mf';
    if(panel.hidden)return;
    const parts=model?.parts??(previewParts??layers.filter(k=>k==='terrain'||settings[k])).map(layer=>({
      name:layer==='terrain'?(settings.terrain?'Terrain':'Base'):MODEL_LAYERS[layer].label,color:modelColor(settings,layer)}));
    const slots=filamentSlots(parts);
    $('filamentSummary').textContent=(model?'':'Estimated · ')+slots.size+' PLA spool'+(slots.size===1?'':'s');
    const width=model?.width??settings.width;
    const height=model?.height??(state.wMm>0?width*state.hMm/state.wMm:NaN);
    $('filamentFootprint').textContent=(Number.isFinite(height)?'Model footprint '+width.toFixed(1)+' × '+height.toFixed(1)+' mm. ':'')+
      (tiled(settings.layout)?`Each of the ${settings.layout.columns} × ${settings.layout.rows} pieces fits within ${settings.layout.bed} mm. `:'')+
      (slots.size>1?'Leave room for the prime tower if your printer profile uses one. Check placement in your slicer.':'Check placement on your printer’s build plate.');
    $('filamentList').replaceChildren(...Array.from(slots,([color,names])=>{
      const li=document.createElement('li'),chip=document.createElement('i');
      chip.style.backgroundColor=color;chip.setAttribute('aria-hidden','true');
      li.append(chip,names.join(' + ')+' · '+color);return li;
    }));
  }
  function syncFormat(){
    const format=formatSelect.value;showFilaments();
    $('modelFormatHelp').textContent=formatHelp[format]+(tiled(settings.layout)?' Download the ZIP and open each numbered piece separately.':'');
    $('prepareExportModel').textContent='Prepare & download '+format.toUpperCase();
    $('exportModel').textContent='Download '+format.toUpperCase();
  }
  formatSelect.onchange=()=>{clearDownload();syncFormat();};
  syncFormat();
  // Rough starting estimate for the loading dialog. Solid modeling scales with
  // footprints, line features, mesh resolution and the number of plates.
  let expectedSeconds;
  function estimateModelSeconds(quick){
    const data=state.osmData??{};
    const buildings=settings.buildings?(data.buildings?.length??0):0;
    const lines=(settings.roads?(data.roadLines?.length??0):0)+(settings.rivers?(data.waterLines?.length??0):0);
    const grid=(Math.min(settings.resolution||160,quick?160:600)/160)**2;
    const plates=(settings.layout?.columns??1)*(settings.layout?.rows??1);
    return quick?4+buildings/1500+lines/4000+2*grid:(10+buildings/250+lines/1500+8*grid)*(plates>1?1+.4*plates:1);
  }
  function setState(kind,title,detail,percent=null,etaSeconds=null,summary=null){
    const prepare=$('prepareExportModel');
    prepare.hidden=!!model;
    prepare.disabled=kind==='loading';
    formatSelect.disabled=kind==='loading';
    prepare.textContent=kind==='loading'?title+'…':'Prepare & download '+formatSelect.value.toUpperCase();
    $('exportModel').hidden=!model;
    onStatus({state:kind,title,detail,percent,etaSeconds,expectedSeconds:kind==='loading'?expectedSeconds:undefined,printable:!!model,cancel:kind==='loading'?()=>job?.abort():null});$('modelFeedback').dataset.state=kind;$('modelTitle').textContent=title;$('modelStatus').textContent=summary||detail;$('modelMetricsPanel').hidden=!summary;$('modelMetrics').textContent=summary?detail:'';$('modelPercent').textContent=Number.isFinite(percent)?`${Math.round(percent)}%`:'';$('modelError').hidden=true;if(Number.isFinite(percent)){$('modelProgress').hidden=false;$('modelProgress').value=percent;}else{$('modelProgress').hidden=kind!=='loading';$('modelProgress').removeAttribute('value');}}
  function invalidate(keepQuickPreview=false){
    clearDownload();clearTimeout(previewTimer);revision++;
    job?.abort();job=null;model=null;
    if(!keepQuickPreview)previewParts=null;
    showFilaments();
    $('exportModel').disabled=true;
    if(keepQuickPreview){
      previewRevision=revision;
      setState(...quickReady);
    }else{
      quickReady=null;
      setState('idle','Preview needs an update','Settings changed. Refresh the preview, then prepare the printable model for export.');
    }
    $('retryModel').hidden=true;$('updateModel').disabled=false;$('prepareModel').disabled=false;
  }
  layerColor.onchange=()=>{
    const layer=layerSelect.value,color=layerColor.value.toUpperCase();
    if(modelColor(settings,layer)===color)return;
    settings={...settings,colors:{...settings.colors,[layer]:color}};
    const updated=quickReady&&!job&&previewRevision===revision&&preview?.recolor(layers.indexOf(layer),color);
    invalidate(updated);
    if(!updated)scheduleQuick();
  };
  $('model-route').addEventListener('change',event=>{routeHidden=!event.currentTarget.checked;});
  for(const key of [...numeric,...layers])$('model-'+key).addEventListener('change',()=>{settings[key]=layers.includes(key)?$('model-'+key).checked:Number($('model-'+key).value);settings.preset='custom';invalidate();sync();scheduleQuick();});
  for(const key of numeric)$('model-'+key).addEventListener('input',event=>{updateReadout(event.currentTarget);invalidate();});
  document.querySelectorAll('[data-model-preset]').forEach(el=>el.onclick=()=>{settings={...settings,...MODEL_SCALES,...MODEL_PRESETS[el.dataset.modelPreset],preset:el.dataset.modelPreset};invalidate();sync();scheduleQuick();});
  const scheduleQuick=()=>{clearTimeout(previewTimer);previewTimer=setTimeout(()=>{if(!disposed)void build(true);},350);};
  const status=(text,percent,quick,title,etaSeconds)=>setState('loading',title||(quick?'Updating quick preview':'Preparing printable model'),text,percent,etaSeconds);
  async function displayModel(next,generation,activeSignal=job?.signal??signal){
    if(!preview){
      const {createModelPreview}=await import('./preview3d.js');
      activeSignal?.throwIfAborted();
      if(disposed || generation!==revision)return;
      preview=createModelPreview($('preview3d'),onZoom);
    }
    if(!next.display&&next.mesh){
      const {mesh,parts}=next;
      const display=await runWorker('model-display',displayMeshSource(mesh,parts),{signal:activeSignal});
      if(disposed||generation!==revision)return;
      preview.set({display,width:next.width,height:next.height,layout:settings.layout});
    }else preview.set({...next,layout:settings.layout});
    previewRevision=generation;
  }
  function open(deadline,operation){
    if(previewRevision===revision || job)return;
    if(!model)return build(true,deadline,true,operation);
    const generation=revision;
    void displayModel(model,generation).catch(()=>{
      if(!disposed && generation===revision)setState('warning','Printable model ready','The 3D view could not be drawn. Your printable file is ready in Export.');
    });
  }
  async function build(quick=false,deadline=Date.now()+(tiled(settings.layout)?480000:180000),display=true,{signal,onProgress}={}) {
    invalidate();const generation=revision,controller=new AbortController();job=controller;
    expectedSeconds=estimateModelSeconds(quick);
    const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    let percent=2;
    const report=(detail,value,title,etaSeconds)=>{
      if(Number.isFinite(value))percent=Math.max(percent,Math.min(99,value));
      status(detail,percent,quick,title,etaSeconds);
      onProgress?.(percent,detail);
    };
    $('updateModel').disabled=true;$('prepareModel').disabled=true;$('retryModel').hidden=true;report(quick?'Drawing terrain and selected layers…':'Preparing the solid-modeling engine…',2);
    try {
      for(const key of numeric)settings[key]=Number($('model-'+key).value);
      const incomplete=incompleteMapLayers(state.osmStatus,settings);
      const geometryRevision=[state.terrainVersion,state.osmDataVersion,state.routeVersion??0,state.wMm,state.hMm,state.shape];
      const {colors,preset,format,...geometrySettings}=settings;
      const cacheKey=JSON.stringify([geometryRevision,geometrySettings]);
      const cached=!quick&&prepared?.key===cacheKey;
      let next,plateSource,plateKey;
      if(cached){
        next=prepared.model;
        if(next.parts.some(part=>part.color!==modelColor(settings,part.layer))){
          // Reuse the closed geometry. The display and 3MF material palette
          // depend on color, while STL and OBJ depend only on the fused mesh.
          next={...next,mesh:{...next.mesh,colors:undefined},display:undefined,settings:{...settings},
            parts:next.parts.map(part=>({...part,color:modelColor(settings,part.layer)}))};
        }
      }else{
        const workerState={wMm:state.wMm,hMm:state.hMm,shape:state.shape,terrainData:state.terrainData,
          renderBbox:state.renderBbox,mapSource:state.osmStatus.source,
          // Building groups need the mapped corridors even when their colored
          // layers are hidden. The model still emits only the selected layers.
          osmData:filterSelectedLayers(state.osmData||{}, {loadLayers:settings.buildings?{buildings:true,labels:false}:{...settings,rivers:settings.rivers||settings.water,labels:false}}),
          route:settings.route&&state.route?{lines:state.route.lines}:null};
        if(!quick&&tiled(settings.layout)){
          plateKey=++nextPlateKey;
          plateSource={state:workerState,settings:{...settings},geometryRevision};
        }
        next=await runWorker(quick?'model-preview':'model',
          {state:workerState,settings,display,geometryRevision,plateKey},{signal:active,timeoutMs:Math.max(1,deadline-Date.now()),
            progress:p=>report(p.detail,p.percent,p.title,p.etaSeconds)});
      }
      active.throwIfAborted();
      if(disposed||generation!==revision)return;
      let displayNotice='';
      if(display){
        report('Drawing the 3D model on screen…',95);
        try{await displayModel(next,generation,active);}
        catch{
          displayNotice=quick?'The 3D view could not be drawn. Open Export to prepare a printable file.':'The 3D view could not be drawn. The printable file is available in Export.';
        }
      }
      active.throwIfAborted();
      if(disposed||generation!==revision)return;
      if(!quick){
        model=next;
        if(!cached)prepared={key:cacheKey,model:next,plateKey,plateSource,files:new Map(),fileBytes:0};
        else if(next!==prepared.model){
          const files=new Map(prepared.files),fileBytes=prepared.fileBytes-(files.get('3mf')?.blob.size??0);
          files.delete('3mf');
          prepared={...prepared,model:next,files,fileBytes};
        }
      }
      previewParts=layers.filter(k=>k==='terrain'||next.counts[k]>0);showFilaments();
      const missing=layers.slice(1).filter(key=>settings[key]&&!incomplete.includes(key)&&!next.counts[key]);
      const omitted=next.buildingStats?.omitted||0;
      const repaired=next.footprintIssues?.repaired||0;
      const skipped=next.footprintIssues?.skipped||0;
      const geometryNotice=skipped?`${skipped.toLocaleString()} invalid building footprint${skipped===1?' was':'s were'} skipped. The remaining model can be downloaded.`:'';
      const streetsNotice=next.narrowRoads?`${next.narrowRoads.toLocaleString()} street or river segments below print scale omitted.`:'';
      const notices=[displayNotice,
        incomplete.length?'Partial map coverage. The model includes the available geometry.':'',
        missing.length?'No printable features for: '+missing.join(', '):'',
        next.buildingStats?.urbanBlocks?`${next.buildingStats.urbanBlocks.toLocaleString()} estimated blocks in mapped built-up areas`:'',
        next.buildingStats?.solidFacades?`${next.buildingStats.solidFacades.toLocaleString()} thin outlines represented by solid building blocks`:'',
        next.buildingStats?.unplacedRims?`${next.buildingStats.unplacedRims.toLocaleString()} thin outlines had no clear space for a printable block`:'',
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
      const reliefLabel=next.reliefHeight>=.005?`${next.meshSpacing.toFixed(2)} mm ${quick?'preview':'export'} grid spacing · ${settings.relief}% relief (${next.reliefHeight.toFixed(2)} mm elevation range)`:'flat base';
      const direct=next.directBuildings?` · ${next.directBuildings.toLocaleString()} direct OpenStreetMap ${next.directBuildings===1?'building':'buildings'}`:'';
      const ready=[notices.length?'warning':'success',quick?(displayNotice?'3D view unavailable':'Quick preview ready'):notices.length?'Model ready with notices':'Printable model ready',`${next.width.toFixed(1)} × ${next.height.toFixed(1)} mm · ${settings.base} mm base · ${next.totalHeight.toFixed(2)} mm total height · ${reliefLabel} · ${next.triangles.toLocaleString()} triangles · ${quick?'display surfaces · open Export to download':'validated fused solid'}. ${Object.entries(next.counts).filter(([key])=>settings[key]).map(([key,n])=>`${n} ${key}`).join(' · ')}${direct}${notices.length?'. '+notices.join('. '):''}`,
        null,null,displayNotice||`${next.width.toFixed(0)} × ${next.height.toFixed(0)} mm${settings.buildings?` · ${next.counts.buildings.toLocaleString()} buildings`:''}${next.landmarkCount?` · ${next.landmarkCount} landmark ${next.landmarkCount===1?'model':'models'}`:''}${geometryNotice?`. ${geometryNotice}`:''}${streetsNotice?`. ${streetsNotice}`:''}`];
      if(quick&&!displayNotice)quickReady=ready;
      setState(...ready);
      $('exportModel').disabled=quick;
      return quick?!displayNotice:model;
    } catch(error) {
      if(generation===revision){const report=describeError(error,'model');setState(report.kind==='cancelled'?'idle':'error',report.title,report.message);$('modelError').hidden=report.kind==='cancelled';$('modelErrorAction').textContent=report.action;$('modelErrorTechnical').textContent=report.technical;$('retryModel').hidden=report.kind==='cancelled';$('retryModel').onclick=()=>build(quick);}
      if(quick)return false;
    }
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
    const current=prepared;
    await runExportFlow(format.toUpperCase(),async (onSave,exportSignal,progress)=>{
      const {mesh,parts,credits,landmarkCount}=current.model;
      const payload=format==='3mf'?{parts,credits}:{mesh,credits,landmarkCount};
      const hit=current.files.get(format);
      const layout=tiled(settings.layout)?settings.layout:null;
      const geometry=layout?{parts:parts.map(({layer,color})=>({layer,color})),credits,landmarkCount}:payload;
      const request={model:{...geometry,width:current.model.width,height:current.model.height},format,layout,plateKey:current.plateKey};
      const options={signal:exportSignal,timeoutMs:layout?480000:120000,progress:update=>{if(layout&&update.detail)progress(update);}};
      let file=hit??await runWorker('model-export',request,options);
      // An idle worker may have released its solids. Rebuild only from the
      // exact source snapshot for this model, without requesting map data.
      if(file.needsPlateGeometry){
        file=await runWorker('model-export',{...request,source:current.plateSource},options);
      }
      if(current.model!==model)throw new DOMException('Cancelled','AbortError');
      if(!hit&&file.blob?.size){
        const limit=32*1024*1024;
        if(current.fileBytes+file.blob.size>limit){current.files.clear();current.fileBytes=0;}
        if(file.blob.size<=limit){
          current.files.set(format,file);
          current.fileBytes+=file.blob.size;
        }
      }
      await onSave();
      if(!file.blob?.size)throw new Error('The export was empty. Please retry.');
      clearDownload();
      downloadLink.href=URL.createObjectURL(file.blob);
      downloadLink.download=file.name;
      downloadLink.textContent='Download '+format.toUpperCase()+' again';
      downloadLink.hidden=false;
      if(format==='3mf' && !layout){
        $('bambuFileName').textContent=file.name;
        $('bambuOpenHelp').hidden=false;
      }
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
    settings.layout=state.layout;
    settings.width=state.wMm;
    $('model-width').max=maxModelWidth(state.wMm,state.hMm,state.layout);
    if(loadLayers){
      for(const key of layers)settings[key]=key==='route'?!!state.route?.lines?.length&&!routeHidden:loadLayers[key]!==false;
      if(settings.terrain && !layers.slice(1).some(key=>settings[key]))settings.resolution=ULTRA_MESH_RESOLUTION;
      settings.preset='custom';
    }
    invalidate();sync();syncFormat();
  }
  // A route can be added or removed after the area was loaded.
  // The 3D preview rebuilds when it is opened, so no build starts here.
  // A replaced route keeps the user's choice to hide it.
  let routeHidden=false;
  function setRoute(available){
    settings.route=!!available&&!routeHidden;
    invalidate();sync();
  }
  return {setRoute,incompleteLayers:()=>incompleteMapLayers(state.osmStatus,settings),configureArea,open,invalidate,zoom:direction=>preview?.zoom(direction),resetView:()=>preview?.reset(),dispose(){clearDownload();clearTimeout(previewTimer);disposed=true;job?.abort();preview?.dispose();}};
}
