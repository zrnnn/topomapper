import {singleSheet,tiled,checkedLayout,gridPath,layoutTiles} from './print-layout.js';
import {EXPORT_NOTICE} from './export-origin.js';
import {editorMapStyle} from './editor-map-style.js';
import {getHypsometricStops} from './relief-raster.js';
import * as maplibregl from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { createGeometry } from './geometry.js';
import { normalizeTerrain, validateBounds } from './terrain.js';
import { runWorker,disposeWorkers } from './worker-client.js';
import { escapeXml } from './xml.js';
import { DESIGN_PRESETS, applyDesignPreset } from './presets.js';

import {initModelWorkflow} from './model-workflow.js';
import {describeError,errorDetail,terrainProgress} from './operation-status.js';
import {findPlaces} from './place-search.js';
import {personalEndpoint} from './map-providers.js';
import {MAP_PROVIDERS,mapLoadAllowance,PREVIEW_RESERVE_MS} from './map-service.js';
import {MAX_PRINT_MM,areaPlan,detailPlan} from './area-plan.js';
import {selectionPolicy} from './selection-policy.js';
import {LAYER_CHOICES,requestedStages,selectedLayers,layerWarning,incompleteMapLayers,mapCoverageNotice} from './layer-selection.js';
import {createCanvasPreview} from './preview2d.js';
import {createWorkspaceStatus} from './workspace-status.js';
import {createGenerationProgress} from './generation-progress.js';
import {emptyMapData,NO_MAP_LAYERS} from './map-transfer.js';
import {parseRouteFile,routeBounds,projectRoutes,routePath,clipLinesToRect,DEFAULT_ROUTE_STYLE} from './routes.js';
import {SAMPLE_ROUTES} from './sample-routes.js';

const TERRAIN_CACHE_BYTES=12*1024*1024;

export function initTopomapper() {
  // --- STATE ---
    const state = {
      wMm: 200, hMm: 140, shape: 'rect', layout:singleSheet,
      contour: {
        enabled: true,
        density: 40,
        width: 0.2,
        color: '#000000',
        smooth: 4,
        opacity: 100,
        emphasisEvery: 10
      },
      png: {
        layered: false,
        scheme: 'color',
        blend: 'normal',
        gradientOpacity: 50,
        gradientShift: 0,
        gradientScale: 100,
        reliefStrength: 0.48,
        reliefWarm: '#F3A15F',
        reliefShadow: '#0A1624'
      },
      theme: {
        preset: 'bright',
        background: '#FFFFFF',
        line: '#000000'
      },
      mapFeatures: {
        buildings: {enabled:true,color:'#ABB8AD',outline:'#65796C',width:0.1,opacity:100,filled:true,minArea:0.5},
        waterAreas: { enabled: true, color: '#7A7A7A', opacity: 100 },
        rivers: { enabled: true, color: '#7A7A7A', width: 0.2, opacity: 100 },
        greenAreas: { enabled: false, color: '#7FAE8A', opacity: 15 },
        roads: { enabled: true, color: '#4A4A4A', width: 0.2, opacity: 100 },
        labels: {
          enabled: false,
          color: '#1E232B',
          size: 0.4,
          font: 'system',
          opacity: 85,
          background: { enabled: true, color: '#F5F2EB' },
          weight: 'normal',
          style: 'normal',
          scaleByRank: true
        }
      },
      layerOrder: ['labels', 'buildings', 'roads', 'rivers', 'contours', 'water', 'green'],
      bbox: null,
      renderBbox: null,
      terrainData: null,
      osmData: null,
      osmStatus: { loaded: false, error: null, tiles: 1, ignored: false },
      previewDirty: false,
      autoPreview: true,
      terrainVersion: 0,
      cityOverview: false,
      includeBuildings:true,
      includeMinorRoads:true,
      pngPreviewCache: { key: null, dataUrl: null }
    };

    const { getContourLineCount, getShapeHeightRange, getShapePathD, getClipPolygon } = createGeometry(state);
    applyDesignPreset(state,'topographic');
    const defaultDesign = structuredClone({contour:state.contour,png:state.png,theme:state.theme,mapFeatures:state.mapFeatures,layerOrder:state.layerOrder});

    let disposed = false;
    let drawingCache,previewDrawingRevision=0;
    let setupStep='area';
    let activeJob = null, generationProgress;
    let exportBusy = false;
    const lifetime = new AbortController();
    const cachePut = (cache, key, value) => {
      if(cache.size >= 8 && !cache.has(key)) cache.delete(cache.keys().next().value);
      cache.set(key, value);
    };
    const terrainCache = new Map();
    const cacheTerrain = (key,terrain) => {
      cachePut(terrainCache,key,terrain);
      let bytes=0;
      for(const item of terrainCache.values())bytes+=item.h.byteLength;
      for(const [old,item] of terrainCache){
        if(bytes<=TERRAIN_CACHE_BYTES)break;
        terrainCache.delete(old);
        bytes-=item.h.byteLength;
      }
    };
    const bboxKey = (sw, ne) => {
      if(!sw || !ne) return '';
      return `${sw.lat.toFixed(6)},${sw.lng.toFixed(6)}:${ne.lat.toFixed(6)},${ne.lng.toFixed(6)}`;
    };
    const getMapEndpoints = () => {
      const provider=$('overpassProvider').value;
      const custom=provider?personalEndpoint(provider,$('overpassKey').value):$('customOverpassEndpoint')?.value?.trim();
      if(!custom)return MAP_PROVIDERS;
      try{
        const url=new URL(custom);
        if(url.protocol!=='https:')throw new Error('HTTPS required');
        return [url.href,...MAP_PROVIDERS.filter(endpoint=>endpoint!==url.href)];
      }catch{return MAP_PROVIDERS;}
    };

    const $ = id => document.getElementById(id);
    const workspaceStatus=createWorkspaceStatus();
    let workspaceStep='2',modelBusy=false;
    function syncWorkspaceNavigation(){
      const preview=$('modal').classList.contains('open');
      document.body.dataset.workflowStep=preview?(workspaceStep==='3'?'export':'preview'):setupStep;
      document.querySelector('.sidebar').dataset.step=setupStep;
      workspaceStatus.navigation({ready:!!state.terrainData,busy:!!activeJob||modelBusy,exportBusy,view:preview?'preview':'area',step:workspaceStep,wizard:setupStep});
      $('changeOutput').disabled=!!activeJob||modelBusy||exportBusy;
      $('toExport').disabled=!!activeJob||modelBusy||exportBusy;
      $('closePreview').disabled=!!activeJob||modelBusy||exportBusy;
    }
    const refreshPreviewBtn = $('refreshPreview');
    const undoStep2Btn = $('undoStep2');
    const redoStep2Btn = $('redoStep2');
    const mapDataNotice = $('mapDataNotice');
    const mapDataNoticeText = $('mapDataNoticeText');
    const mapDataNoticeClose = $('mapDataNoticeClose');
    const exportStatus = $('exportStatus');
    const exportStatusLabel = $('exportStatusLabel');
    const exportProgress = $('exportProgress');
    const exportError = $('exportError');
    const exportStatusSteps = exportStatus ? Array.from(exportStatus.querySelectorAll('[data-export-step]')) : [];
    const exportPhaseOrder = ['prepare', 'render', 'save'];
    const exportPhaseLabels = {
      prepare: 'Preparing',
      render: 'Creating file',
      save: 'Starting download',
      done: 'Download started'
    };
    let exportStatusTimer = null;
    let modelStatus=null;
    function updateExportCoverage(){
      const active=selectedLayers(state);
      const features=state.mapFeatures;
      const visible={water:features.waterAreas.enabled,green:features.greenAreas.enabled,rivers:features.rivers.enabled,
        roads:features.roads.enabled,buildings:features.buildings.enabled,labels:features.labels.enabled};
      const missing=outputMode==='3d'?modelWorkflow.incompleteLayers():
        incompleteMapLayers(state.osmStatus,Object.fromEntries(Object.entries(visible).filter(([key,value])=>value && active[key])));
      const notice=$('exportCoverageWarning');
      notice.textContent=missing.includes('buildings') && state.osmStatus.buildingCoverage
        ? `Building tiles loaded: ${state.osmStatus.buildingCoverage.done}/${state.osmStatus.buildingCoverage.total}. Download the current coverage or choose Retry missing building tiles. `+mapCoverageNotice(missing.filter(key=>key!=='buildings'))
        : mapCoverageNotice(missing);
      if(active.buildings && (state.osmStatus.retryBuildingDetails||state.osmStatus.retryLandmarks)){
        notice.textContent+=state.osmStatus.footprintSurvey?.pending.length
          ? ' Some original building details are still missing. Download this model now, or choose Continue loading original buildings in Preview.'
          : ' Some direct building or landmark requests did not finish. Download the available model or return to Preview and retry OpenStreetMap details.';
      }
      notice.hidden=!notice.textContent.trim();
    }
    function showExportReadiness(){
      if(exportBusy || exportStatus.classList.contains('active'))return;
      const status=outputMode==='3d'?modelStatus:null;
      const showModelStatus=status && (status.state==='loading'||status.state==='error'||status.title==='Cancelled');
      exportStatusLabel.textContent=showModelStatus?status.title:
        outputMode==='3d'?(status?.printable?'Ready to download':'Ready to prepare'):'Choose a format';
      $('exportDetail').textContent=showModelStatus?status.detail:
        outputMode==='3d'?(status?.printable?'The printable mesh is ready. Choose a format to download it.':'Your download starts automatically after the printable mesh is ready.'):'Choose an export below to start the download.';
      if(status?.state==='loading' && !Number.isFinite(status.percent))exportProgress.removeAttribute('value');
      else exportProgress.value=status?.state==='loading'?status.percent:0;
    }
    const nextFrame=()=>new Promise(resolve=>{
      // A hidden tab may suspend animation frames while an export is pending.
      const timer=setTimeout(resolve,150);
      requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(timer);resolve();}));
    });
    const setExportStatus = (phase, label, cancel) => {
      if(!exportStatus) return;
      exportStatus.classList.add('active');
      exportStatus.classList.toggle('done', phase === 'done');
      exportStatus.classList.remove('error');
      exportError.hidden = true;
      const labelText = exportPhaseLabels[phase] ?? 'Working';
      exportStatusLabel.innerText = label ? `${label} · ${labelText}` : labelText;
      $('exportDetail').textContent=phase==='done'?'Check your browser’s downloads.':phase==='save'?'Sending the file to your browser…':phase==='render'?'Creating the file…':'Checking the export settings…';
      const currentIndex = exportPhaseOrder.indexOf(phase);
      exportProgress.value = phase==='prepare'?12:phase==='render'?55:phase==='save'?88:phase==='done'?100:0;
      workspaceStatus.update('export',{state:phase==='done'?'success':'loading',title:phase==='done'?'Export ready':`${labelText} ${label||'export'}`,detail:phase==='done'?'Your file has been sent to the browser download.':phase==='save'?'Encoding complete · preparing the file download…':phase==='render'?'Generating export geometry / artwork at the selected quality…':'Checking output settings and preparing export data…',percent:phase==='done'?100:null,cancel});
      syncWorkspaceNavigation();
      exportStatusSteps.forEach((step) => {
        const stepIndex = exportPhaseOrder.indexOf(step.dataset.exportStep);
        if(phase === 'done') {
          step.classList.add('is-done');
          step.classList.remove('is-active');
          return;
        }
        step.classList.toggle('is-active', stepIndex === currentIndex);
        step.classList.toggle('is-done', stepIndex > -1 && currentIndex > stepIndex);
      });
    };
    const clearExportStatus = () => {
      if(!exportStatus) return;
      if(exportStatusTimer) {
        clearTimeout(exportStatusTimer);
        exportStatusTimer = null;
      }
      exportStatus.classList.remove('active', 'done', 'error');
      exportError.hidden = true;
      showExportReadiness();
      exportStatusSteps.forEach(step => step.classList.remove('is-active', 'is-done'));
    };
    const runExportFlow = async (label, task) => {
      if(!task || exportBusy || activeJob) return;
      if(exportStatusTimer) {
        clearTimeout(exportStatusTimer);
        exportStatusTimer = null;
      }
      exportBusy = true;
      const controller=new AbortController(),cancel=()=>controller.abort();
      const signal=AbortSignal.any([lifetime.signal,controller.signal]);
      setExportStatus('prepare',label,cancel);
      const onSave = async () => {
        signal.throwIfAborted();
        setExportStatus('save',label,cancel);
        await nextFrame();
        signal.throwIfAborted();
      };
      const controls = Array.from(document.querySelectorAll('#modal input, #modal select, #modal button'));
      const disabled = controls.map(el => el.disabled);
      controls.forEach(el => el.disabled = true);
      try {
        await nextFrame();
        signal.throwIfAborted();
        setExportStatus('render',label,cancel);
        const notice=await task(onSave,signal,({percent,detail})=>{
          signal.throwIfAborted();
          if(Number.isFinite(percent))exportProgress.value=percent;
          $('exportDetail').textContent=detail;
          workspaceStatus.update('export',{state:'loading',title:'Creating '+label,detail,percent,cancel});
        });
        signal.throwIfAborted();
        setExportStatus('done', label);
        if(typeof notice==='string' && notice){
          $('exportDetail').textContent=notice;
          workspaceStatus.update('export',{state:'warning',title:'Download started with a notice',detail:notice});
        }else exportStatusTimer = setTimeout(clearExportStatus, 2200);
      } catch(error) {
        const report=describeError(error,'export');
        if(report.kind==='cancelled'){
          workspaceStatus.clear('export');
          exportStatus.classList.remove('active','done','error');
          $('exportDetail').textContent='Export cancelled. You can download again when ready.';
          exportProgress.value=0;
          exportStatusLabel.textContent='Cancelled';
          return;
        }
        exportStatus.classList.remove('done'); exportStatus.classList.add('error');
        exportStatusLabel.textContent = `${label} · ${report.title}`;
        workspaceStatus.update('export',{state:'error',title:report.title,detail:report.message});
        $('exportDetail').textContent=report.message;
        exportProgress.value=0; exportError.hidden=false;
        $('exportErrorTitle').textContent=report.title;
        $('exportErrorMessage').textContent=report.message;
        $('exportErrorAction').textContent=report.action;
        $('exportErrorTechnical').textContent=report.technical;
        $('retryExport').onclick=()=>runExportFlow(label,task);
      } finally {
        exportBusy = false;
        controls.forEach((el,i) => el.disabled = disabled[i]);
        syncWorkspaceNavigation();
      }
    };

    // --- HELPERS: SCALING & INTERPOLATION ---
    function clamp(val, min, max) { return Math.min(max, Math.max(min, val)); }
    const clampDimensionMm = (value,max) => {
      const parsed = parseFloat(value);
      if(Number.isNaN(parsed)) return 200;
      return clamp(parsed, 50, max);
    };
    const formatWidthInput = (value) => {
      const rounded = Math.round(value * 100) / 100;
      return `${rounded}`.replace(/\.0$/, '').replace(/(\.\d)0$/, '$1');
    };
    const clampLineWidth = (value) => {
      const parsed = parseFloat(value);
      if(Number.isNaN(parsed)) return 0.2;
      return clamp(parsed, 0.05, 2);
    };
    const formatMm = (value) => `${value.toFixed(2)} mm`;
    function drawingPause(signal) {
      let checkpoint=performance.now();
      return async()=>{
        signal.throwIfAborted();
        if(performance.now()-checkpoint<12)return;
        await new Promise(resolve=>setTimeout(resolve,0));
        checkpoint=performance.now();
        signal.throwIfAborted();
      };
    }

    function reliefState() {
      return {terrainData:state.terrainData,renderBbox:state.renderBbox,wMm:state.wMm,hMm:state.hMm,
        shape:state.shape,contour:{...state.contour},png:{...state.png},mapFeatures:{
          waterAreas:{color:state.mapFeatures.waterAreas.color},greenAreas:{color:state.mapFeatures.greenAreas.color}
        }};
    }

    async function reliefCanvas(width,height,alpha,signal,tile) {
      if(!state.terrainData||!alpha)return null;
      const snapshot=reliefState(),options={width,height,alpha,tile};
      let pixels;
      try{pixels=await runWorker('drawing-relief',{state:snapshot,options},{signal});}
      catch(error){
        signal.throwIfAborted();
        const {renderReliefPixels}=await import('./relief-raster.js');
        pixels=await renderReliefPixels(snapshot,{...options,pause:drawingPause(signal)});
      }
      signal.throwIfAborted();
      if(!pixels)return null;
      const canvas=document.createElement('canvas');
      canvas.width=width;
      canvas.height=height;
      canvas.getContext('2d').putImageData(new ImageData(pixels,width,height),0,0);
      return canvas;
    }

    // Relief detail is limited by the elevation grid. Twice its sample count
    // keeps shading smooth at print size without oversized embedded images.
    function reliefEdge(){
      const {rows=0,cols=0}=state.terrainData??{};
      return clamp(2*Math.max(rows,cols),600,2400);
    }
    async function exportReliefDataUrl(signal,tile){
      const wMm=tile?.width??state.wMm,hMm=tile?.height??state.hMm;
      const share=Math.max(wMm,hMm)/Math.max(state.wMm,state.hMm);
      const scale=Math.max(600,reliefEdge()*share)/Math.max(wMm,hMm);
      const relief=await reliefCanvas(Math.max(2,Math.round(wMm*scale)),Math.max(2,Math.round(hMm*scale)),
        Math.round(255*toUnitOpacity(state.png.gradientOpacity)),signal,tile);
      return relief?.toDataURL('image/png')??null;
    }

    async function getLayeredPreviewDataUrl(signal=lifetime.signal) {
      if(!state.terrainData)return null;
      const preview=document.getElementById('previewArea');
      const available=Math.min(preview.clientWidth,preview.clientHeight);
      const edge=available?clamp(Math.round(available*.4),180,360):320;
      const scale=edge/Math.max(state.wMm,state.hMm);
      const width=Math.max(1,Math.round(state.wMm*scale)),height=Math.max(1,Math.round(state.hMm*scale));
      const {scheme,gradientOpacity,gradientShift,gradientScale,reliefStrength,reliefWarm,reliefShadow}=state.png;
      const key=JSON.stringify([state.terrainVersion,state.shape,width,height,state.contour.density,
        scheme,gradientOpacity,gradientShift,gradientScale,reliefStrength,reliefWarm,reliefShadow,
        state.mapFeatures.waterAreas.color,state.mapFeatures.greenAreas.color]);
      if(state.pngPreviewCache?.key===key)return state.pngPreviewCache.dataUrl;
      const canvas=await reliefCanvas(width,height,Math.round(255*toUnitOpacity(gradientOpacity)),signal);
      const dataUrl=canvas?.toDataURL('image/png')??null;
      state.pngPreviewCache={key,dataUrl};
      return dataUrl;
    }

    function beginMapLoad(request,signal,deadline,previous,onEarlyProgress) {
      const {mode,layers,bounds,frame,retryLayers}=request;
      const cityOverview=areaPlan(bounds).large;
      const initialCity=cityOverview&&!retryLayers&&!tiled(frame.layout);
      const snapshot={...frame,rawMapDetail:$('mapDetailSource').value==='raw',renderBbox:bounds,cityOverview,
        includeBuildings:layers.buildings,includeMinorRoads:layers.roads&&layers.minorRoads,
        loadLayers:layers,mapFeatures:{buildings:{...state.mapFeatures.buildings,
          minArea:retryLayers?state.mapFeatures.buildings.minArea:detailPlan(bounds,frame.wMm,frame.hMm,cityOverview,mode).minArea}},
        outputMode:mode};
      const mapDeadline=deadline-PREVIEW_RESERVE_MS;
      let checkpoint,lastProgress,listener;
      const done=runWorker('map',{state:snapshot,options:{deadline:mapDeadline-3000,endpoints:getMapEndpoints(),previous,initialCity}},{
          signal,timeoutMs:Math.max(1,mapDeadline-Date.now()),progress:update=>{
            if(update.snapshot)checkpoint=update.snapshot;
            lastProgress=update;
            if(listener)listener(update);
            else onEarlyProgress(update);
          }
        });
      // Terrain and the map worker start together. Publish only after the
      // matching frame and elevation have been committed to the workspace.
      void done.catch(()=>{});
      return {done,subscribe(updates){
        listener=updates;
        if(lastProgress)updates({...lastProgress,snapshot:checkpoint});
        return ()=>{listener=undefined;};
      }};
    }

    async function fetchMapFeatures(load,signal) {
      const unsubscribe=load.subscribe(update=>{
        if(disposed||signal.aborted)return;
        if(update.snapshot){
          state.osmData=update.snapshot.data;
          state.osmStatus=update.snapshot.status;
          state.osmDataVersion=(state.osmDataVersion||0)+1;
        }
        generationProgress.update('map',update);
        showGenerationStatus(update);
      });
      try{
        const result=await load.done;
        signal.throwIfAborted();
        if(disposed)throw new DOMException('Cancelled','AbortError');
        state.osmData=result.data;state.osmStatus=result.status;state.osmDataVersion=(state.osmDataVersion||0)+1;
        generationProgress.update('map',{downloadedBytes:result.status.bytes});
        const timing=(result.status.timings||[]).map(t=>t.stage+': '+(t.ms/1000).toFixed(1)+' s'+(t.failed?' (unavailable)':'')).join(' · ');
        $('loadMetrics').textContent=`${result.status.source} · ${(result.status.durationMs/1000).toFixed(1)} s map layers · ${(result.status.bytes/1048576).toFixed(2)} MB downloaded · ${result.status.pointStats?.points?.toLocaleString()||0} retained points.${timing?' '+timing+'. Cached requests do not add download bytes.':''}`;
        const osmBuildings=result.data.buildings.filter(b=>b.detailSource==='osm').length;
        if(state.loadLayers?.buildings){
          const tileBuildings=result.data.buildings.filter(b=>b.detailSource!=='osm'&&b.detailSource!=='urban'&&b.detailSource!=='census'&&!b.landmarkModel).length;
          const linked=result.data.buildings.filter(b=>b.landmarkModel).length;
          const rectangles=result.data.buildings.filter(b=>b.vectorRectangle&&!b.members).length;
          const groups=result.data.buildings.filter(b=>b.members);
          const grouped=groups.reduce((sum,b)=>sum+b.members,0);
          $('loadMetrics').textContent+=` Buildings kept · ${osmBuildings.toLocaleString()} direct OpenStreetMap footprints · ${tileBuildings.toLocaleString()} vector footprints${rectangles?` (${rectangles.toLocaleString()} simplified rectangles)`:''} · ${linked.toLocaleString()} 3D landmark ${linked===1?'model':'models'}.`;
          const inventory=result.status.buildingInventory;
          if(inventory)$('loadMetrics').textContent+=` Checked ${inventory.observed.toLocaleString()} mapped building locations in ${inventory.done.length}/${inventory.done.length+inventory.pending.length} sections. Added ${(inventory.patches||0).toLocaleString()} neighborhood blocks around the detailed buildings.`;
          if(inventory?.mergedGroups)$('loadMetrics').textContent+=` ${inventory.mergedGroups.toLocaleString()} constrained groups joined a nearby block.`;
          if(inventory?.recoveredGroups)$('loadMetrics').textContent+=` ${inventory.recoveredGroups.toLocaleString()} groups fit at another mapped position or orientation.`;
          if(inventory?.infillExtensions)$('loadMetrics').textContent+=` Extended blocks toward ${inventory.infillExtensions.toLocaleString()} more occupied ${inventory.infillExtensions===1?'site':'sites'}.`;
          if(inventory?.coveredGroups)$('loadMetrics').textContent+=` ${inventory.coveredGroups.toLocaleString()} other building ${inventory.coveredGroups===1?'group':'groups'} already contained modeled roofs.`;
          if(inventory?.unplacedGroups)$('loadMetrics').textContent+=` ${inventory.unplacedGroups.toLocaleString()} building ${inventory.unplacedGroups===1?'group':'groups'} had no free printable footprint. Select a smaller geographic area to show more individual buildings.`;
          const survey=result.status.buildingSections;
          if(survey)$('loadMetrics').textContent+=` Sampled ${survey.checked} of ${survey.total} city sections for print-scale OpenStreetMap footprints.`;
          if(groups.length)$('loadMetrics').textContent+=` ${grouped.toLocaleString()} small mapped footprints are represented by ${groups.length.toLocaleString()} printable groups.`;
        }
        if(result.status.landmarkCoverage?.percent===100){
          const found=result.status.landmarkCoverage.found;
          $('loadMetrics').textContent+=` Landmark search covered the full frame. ${found} OpenStreetMap model ${found===1?'link':'links'} found.`;
        }
        if(result.status.landmarkCoverage?.nearby)$('loadMetrics').textContent+=' Found '+result.status.landmarkCoverage.nearby+' catalog entries in the selected frame.';
        const footprintSurvey=result.status.footprintSurvey;
        if(footprintSurvey)$('loadMetrics').textContent+=` Original building survey · ${footprintSurvey.records.toLocaleString()} OSM records checked · ${footprintSurvey.pending.length?footprintSurvey.pending.length+' batches remaining':'all batches complete'}. The model keeps the footprints that fit the print budget.`;
        if(result.status.buildingDetailNotice)$('loadMetrics').textContent+=' '+result.status.buildingDetailNotice;
        if(result.status.landmarkNotice)$('loadMetrics').textContent+=' '+result.status.landmarkNotice;
        if(result.status.urbanBlocks)$('loadMetrics').textContent+=` ${result.status.urbanBlocks.toLocaleString()} estimated blocks in built-up areas with coarse or missing footprint tiles.`;
        if(result.status.pointStats?.tolerance>0.2){
          $('loadMetrics').textContent+=` Dense geometry simplified to ${result.status.pointStats.tolerance.toFixed(2)} mm. Choose a smaller frame for finer boundaries.`;
        }
        updateMapDataStatus({announce:true});return !result.status.error;
      }catch(error){
        const stopped=signal?.reason==='export-current'||signal?.reason==='keep-current';
        if(signal?.aborted && !stopped)throw error;
        // Never restore unbounded raw geometry after a rejected layer. The last
        // published snapshot has already passed the combined display budget.
        state.osmStatus.error=stopped?'Loading stopped at your request.':describeError(error,'map').message;
        $('loadMetrics').textContent=state.osmStatus.error;
        updateMapDataStatus({announce:true});return false;
      }finally{unsubscribe();}
    }

    // --- MAP & SEARCH ---
    const DEFAULT_LOCATION = {
      name: 'Schloss Neuschwanstein, Germany',
      center: [10.7498, 47.5576],
      zoom: 13
    };
    const terrainBasemap={
      version:8,
      sources:{opentopo:{type:'raster',
        tiles:['https://a.tile.opentopomap.org/{z}/{x}/{y}.png','https://b.tile.opentopomap.org/{z}/{x}/{y}.png'],
        maxzoom:15,tileSize:256,attribution:'© OpenTopoMap · © OpenStreetMap contributors'}},
      layers:[{id:'opentopo',type:'raster',source:'opentopo',paint:{'raster-saturation':-.3,'raster-contrast':-.05}}]
    };
    maplibregl.setWorkerUrl(mapWorkerUrl);
    const map = new maplibregl.Map({
      container:'map',center:DEFAULT_LOCATION.center,zoom:DEFAULT_LOCATION.zoom,
      dragRotate:false,pitchWithRotate:false,touchPitch:false,attributionControl:{compact:true}
    });
    let basemapErrors=0,basemapFallback=false;
    // Single tile failures are normal on a flaky connection. Switch the
    // basemap only when the style or a whole source cannot be loaded.
    map.on('error',event=>{
      if(basemapFallback)return;
      const tileError=!!event?.tile||(event?.sourceId&&map.getStyle()?.layers?.length);
      if(tileError||(map.getStyle()?.layers?.length&&++basemapErrors<3))return;
      basemapFallback=true;
      map.setStyle(terrainBasemap);
    });

    map.setStyle('https://tiles.openfreemap.org/styles/positron',{transformStyle:editorMapStyle});

    const searchInput = $('searchInp');
    const examples={
      berlin:{name:'Berlin, Germany',bounds:[[13.088,52.338],[13.762,52.676]],width:240,height:200},
      manhattan:{name:'Manhattan, New York',bounds:[[-74.03,40.69],[-73.905,40.825]],width:200,height:240},
      matterhorn:{name:'Matterhorn, Alps',bounds:[[7.565,45.925],[7.752,46.024]],width:240,height:180},
      k2:{name:'K2, Karakoram',bounds:[[76.414,35.817],[76.608,35.948]],width:240,height:200},
      giza:{name:'Giza Pyramid Complex, Egypt',bounds:[[31.123,29.967],[31.146,29.985]],width:220,height:180},
      rome:{name:'Colosseum, Rome',bounds:[[12.482,41.884],[12.501,41.896]],width:220,height:190}
    };
    const fitArea=bounds=>map.fitBounds(bounds,{padding:state.framePadding||0,maxZoom:14,duration:0});
    document.querySelectorAll('[data-example-area]').forEach(button=>button.addEventListener('click',()=>{
      const {bounds,name,width,height}=examples[button.dataset.exampleArea];
      clearSearch();
      const scale=tiled(state.layout)?Math.min(state.layout.columns*state.layout.bed/width,state.layout.rows*state.layout.bed/height):1;
      Object.assign(state,{wMm:Math.round(width*scale),hMm:Math.round(height*scale),shape:'rect'});
      syncFrameInputs();
      searchInput.value=name;
      updateVf();fitArea(bounds);updateVf();
    },{signal:lifetime.signal}));


    document.querySelectorAll('[data-map-zoom]').forEach(button=>button.addEventListener('click',()=>{if(!activeJob)button.dataset.mapZoom==='in'?map.zoomIn():map.zoomOut();},{signal:lifetime.signal}));
    map.on('load', () => {
      map.resize();
      updateVf();
    });

    let timer;
    let activeSearch = null;
    let lastSearchAt = 0, searchRetryAt = 0;
    const resultBox=$('suggestionBox');
    const searchButton=$('searchButton');
    const searchStatus=$('searchStatus');
    const waitMessage=()=>`Place search rate limit reached. Retry in ${Math.max(1,Math.ceil((searchRetryAt-Date.now())/1000))} s or move the map.`;
    const searchCache = new Map();
    const search = async () => {
      const val = searchInput.value.trim();
      const box=resultBox;
      if(activeSearch || activeJob || choosingLayers) return;
      if(val.length<3){
        $('searchStatus').textContent='Enter at least three characters, or move the map.';
        return;
      }
      const key=val.replace(/\s+/g,' ').toLowerCase(),cached=searchCache.get(key);
      if(!cached && Date.now()<searchRetryAt){
        searchStatus.textContent=waitMessage();
        return;
      }
      if(!cached && Date.now()-lastSearchAt<1100){
        $('searchStatus').textContent='Wait a moment before searching again.';
        return;
      }
      const searchJob=new AbortController();
      activeSearch=searchJob;
      $('searchButton').disabled=true;
      $('searchStatus').textContent='Searching…';
      try {
        if(!cached)lastSearchAt=Date.now();
        const matches=cached || await findPlaces(val,searchJob.signal);
        if(disposed || searchJob.signal.aborted || activeJob || choosingLayers || searchInput.value.trim()!==val)return;
        cachePut(searchCache,key,matches);
        box.replaceChildren();
        matches.forEach(item=>{
          const button=document.createElement('button');
          button.type='button';button.className='suggestion-item';
          button.textContent=item.label;
          button.onclick=()=>{
            // Apply the result immediately so Continue captures a stable frame.
            if(item.bounds && state.framePadding)fitArea(item.bounds);
            else map.jumpTo({center:item.center,zoom:14});
            updateVf();
            searchInput.value=item.label;
            clearSearch();
            searchInput.focus();
          };
          box.appendChild(button);
        });
        box.style.display=matches.length?'block':'none';
        searchButton.setAttribute('aria-expanded',String(matches.length>0));
        searchStatus.textContent=matches.length?'Choose a location below. Use the arrow keys to browse.':'No matches. Try a nearby city or move the map.';
      }catch(error){
        if(!disposed && !searchJob.signal.aborted){
          if(error.retryMs)searchRetryAt=Date.now()+error.retryMs;
          searchStatus.textContent=error.retryMs?waitMessage():error.status?error.message+' Retry or move the map.':error.message;
        }
      }finally{
        if(activeSearch===searchJob){
          activeSearch=null;
          if(!disposed && !activeJob)$('searchButton').disabled=false;
        }
      }
    };
    function clearSearch(){
      activeSearch?.abort();
      activeSearch=null;
      if(!activeJob)$('searchButton').disabled=false;
      resultBox.style.display='none';
      resultBox.replaceChildren();
      searchButton.setAttribute('aria-expanded','false');
      searchStatus.textContent='';
    }
    $('searchButton').onclick=search;
    const searchKeys=event=>{
      if(event.key==='Escape'){
        clearSearch();
        searchInput.focus();
      }else if(event.key==='ArrowDown' || event.key==='ArrowUp'){
        const results=Array.from(resultBox.children);
        if(!results.length)return;
        const index=results.indexOf(document.activeElement);
        const next=event.key==='ArrowDown'?(index+1)%results.length:(index<=0?results.length-1:index-1);
        results[next].focus();
      }else if(event.key==='Enter' && event.target===searchInput){
        void search();
      }else return;
      event.preventDefault();
    };
    searchInput.closest('.search-container').addEventListener('keydown',searchKeys,{signal:lifetime.signal});
    searchInput.addEventListener('input',clearSearch,{signal:lifetime.signal});

    // --- UI CONSTRUCTION ---
    document.querySelectorAll('.layer-head').forEach((head) => {
      head.onclick = (e) => {
        const item = e.currentTarget.closest('.layer-item');
        if(item?.classList.contains('dragging')) return;
        item.classList.toggle('open');
      };
    });
    document.querySelectorAll('.layer-head .ios-switch').forEach((toggle) => {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    });

    const syncLayerOrder = (container) => {
      if(!container) return;
      const orderedItems = Array.from(container.children).filter(el => el.dataset.layer);
      state.layerOrder = orderedItems.map(el => el.dataset.layer);
      orderedItems.forEach((item, idx) => {
        const upBtn = item.querySelector('[data-move="up"]');
        const downBtn = item.querySelector('[data-move="down"]');
        if(upBtn) upBtn.disabled = idx === 0;
        if(downBtn) downBtn.disabled = idx === orderedItems.length - 1;
      });
    };

    const moveLayerItem = (item, direction) => {
      const container = item?.closest('.layer-list');
      if(!container) return;
      const siblings = Array.from(container.children).filter(el => el.dataset.layer);
      const index = siblings.indexOf(item);
      const nextIndex = index + direction;
      if(index === -1 || nextIndex < 0 || nextIndex >= siblings.length) return;
      if(direction < 0) {
        container.insertBefore(item, siblings[nextIndex]);
      } else {
        container.insertBefore(item, siblings[nextIndex].nextSibling);
      }
      syncLayerOrder(container);
      markPreviewDirty();
      pushHistoryState();
    };

    const setupLayerReorder = (container) => {
      if(!container) return;
      let draggedItem = null;
      let dragPreview = null;
      const insertIndicator = document.createElement('div');
      insertIndicator.className = 'layer-insert-indicator';
      container.appendChild(insertIndicator);
      const items = Array.from(container.querySelectorAll('[draggable="true"]'));
      items.forEach((item) => {
        let handleActive = false;
        const dragHandle = item.querySelector('.drag-handle');
        if(dragHandle) {
          dragHandle.addEventListener('pointerdown', () => { handleActive = true; });
          dragHandle.addEventListener('pointerup', () => { handleActive = false; });
          dragHandle.addEventListener('pointercancel', () => { handleActive = false; });
        }
        item.querySelectorAll('[data-move]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const direction = btn.dataset.move === 'up' ? -1 : 1;
            moveLayerItem(item, direction);
          });
        });
        item.addEventListener('dragstart', (e) => {
          if(!handleActive) {
            e.preventDefault();
            return;
          }
          draggedItem = item;
          item.classList.add('dragging');
          insertIndicator.style.display = 'none';
          if(e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            dragPreview = item.cloneNode(true);
            dragPreview.classList.add('drag-ghost');
            dragPreview.style.width = `${item.offsetWidth}px`;
            document.body.appendChild(dragPreview);
            const handleRect = dragHandle?.getBoundingClientRect();
            const itemRect = item.getBoundingClientRect();
            const offsetX = handleRect ? handleRect.left - itemRect.left + handleRect.width / 2 : 20;
            const offsetY = handleRect ? handleRect.top - itemRect.top + handleRect.height / 2 : 20;
            e.dataTransfer.setDragImage(dragPreview, offsetX, offsetY);
          }
        });
        item.addEventListener('dragend', () => {
          item.classList.remove('dragging');
          draggedItem = null;
          handleActive = false;
          if(dragPreview) {
            dragPreview.remove();
            dragPreview = null;
          }
          insertIndicator.style.display = 'none';
        });
        item.addEventListener('dragover', (e) => {
          e.preventDefault();
          if(!draggedItem) return;
          const target = e.currentTarget;
          if(!target || target === draggedItem) return;
          const rect = target.getBoundingClientRect();
          const insertBefore = e.clientY < rect.top + rect.height / 2;
          insertIndicator.style.display = 'block';
          container.insertBefore(insertIndicator, insertBefore ? target : target.nextSibling);
        });
        item.addEventListener('drop', (e) => {
          e.preventDefault();
          if(!draggedItem || draggedItem === item) return;
          // Honor the same before/after position shown by the drop indicator.
          const rect=item.getBoundingClientRect();
          container.insertBefore(draggedItem,e.clientY<rect.top+rect.height/2?item:item.nextSibling);
          syncLayerOrder(container);
          markPreviewDirty();
          pushHistoryState();
          insertIndicator.style.display = 'none';
        });
      });
    };

    const layerStack = $('layerStack');
    setupLayerReorder(layerStack);

    const stepButtons = document.querySelectorAll('[data-step-target]');
    const stepContents = document.querySelectorAll('.step-content');
    const setStep = (step) => {
      if(step==='3' && workspaceStep!==step && !exportBusy)clearExportStatus();
      workspaceStep=step;
      if(step==='3'){
        updateExportCoverage();
        updatePngResolution();
      }
      $('previewHeading').textContent=step==='3'?'Download your map':'Refine your map';
      $('previewIntro').textContent=step==='3'
        ? outputMode==='3d'?'Choose 3MF for a colored print or STL for a single material. Use the download button to save your model.':'Save editable lines as SVG or DXF, or choose PNG resolution for a paper print.'
        : outputMode==='3d'?'Orbit the model to check roofs and slopes. Set its finished print width and layer colors before exporting.':'Choose a style, then zoom in to check line weights and labels at the size you plan to print.';
      $('toExport').hidden=step==='3';
      $('backToStyle').hidden=step!=='3';
      $('closePreview').hidden=step==='3';
      if(tiled(state.layout))$('previewIntro').textContent+=step==='3'
        ? ` Download the ZIP for your ${state.layout.columns} × ${state.layout.rows} layout. R1-C1 is the northwest piece.`
        : ' The grid marks the joins between pieces.';
      $('modal').dataset.step=step;
      $('modal').querySelector('.inspector-scroll').scrollTop=0;
      stepButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.stepTarget === step));
      stepContents.forEach(section => section.classList.toggle('active', section.dataset.step === step));
      syncWorkspaceNavigation();
    };
    stepButtons.forEach(btn => btn.addEventListener('click', () => setStep(btn.dataset.stepTarget)));
    const toExport = $('toExport');
    if(toExport) toExport.addEventListener('click', () => {setStep('3');$('previewHeading').focus();});
    const backToStyle = $('backToStyle');
    if(backToStyle) backToStyle.addEventListener('click', () => {setStep('2');$('previewHeading').focus();});
    $('renderPreview').onclick = () => { if(state.terrainData) renderSVG(); };
    if(refreshPreviewBtn) {
      refreshPreviewBtn.addEventListener('click', () => {
        if(!state.terrainData) return;
        state.autoPreview = !state.autoPreview;
        updateAutoPreviewButton();
        if(state.autoPreview && state.previewDirty) {
          renderSVG();
        }
      });
    }
    if(undoStep2Btn) {
      undoStep2Btn.addEventListener('click', () => {
        if(historyState.past.length <= 1) return;
        const current = historyState.past.pop();
        historyState.future.push(current);
        applyHistorySnapshot(historyState.past[historyState.past.length - 1]);
      });
    }
    if(redoStep2Btn) {
      redoStep2Btn.addEventListener('click', () => {
        const snapshot = historyState.future.pop();
        if(!snapshot) return;
        historyState.past.push(snapshot);
        applyHistorySnapshot(snapshot);
      });
    }
    if(mapDataNoticeClose) {
      mapDataNoticeClose.addEventListener('click', () => {
        hideMapNotice();
      });
    }
    const resetStep2Btn = $('resetStep2');
    if(resetStep2Btn) {
      resetStep2Btn.addEventListener('click', () => {
        state.contour = { ...defaultDesign.contour };
        state.png = { ...defaultDesign.png };
        state.theme = { ...defaultDesign.theme };
        state.mapFeatures = {
          buildings: { ...defaultDesign.mapFeatures.buildings },
          waterAreas: { ...defaultDesign.mapFeatures.waterAreas },
          rivers: { ...defaultDesign.mapFeatures.rivers },
          greenAreas: { ...defaultDesign.mapFeatures.greenAreas },
          roads: { ...defaultDesign.mapFeatures.roads },
          labels: {
            ...defaultDesign.mapFeatures.labels,
            background: { ...defaultDesign.mapFeatures.labels.background }
          }
        };
        state.layerOrder = [...defaultDesign.layerOrder];
        applyAreaDesign();
        syncUiFromState();
        markPreviewDirty();
        pushHistoryState();
      });
    }

    const parseColorInput = (value) => {
      const v = value.trim();
      if(!v) return null;
      const tester = new Option().style;
      tester.color = v;
      return tester.color ? tester.color : null;
    };

    const rgbToHex = (rgb) => {
      const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if(!match) return null;
      const toHex = (n) => n.toString(16).padStart(2, '0');
      return `#${toHex(parseInt(match[1], 10))}${toHex(parseInt(match[2], 10))}${toHex(parseInt(match[3], 10))}`.toUpperCase();
    };

    const toPercent = (value) => {
      const parsed = parseFloat(value);
      if(Number.isNaN(parsed)) return 0;
      return Math.min(100, Math.max(0, parsed));
    };

    const formatPercent = (value) => `${Math.round(value)}%`;
    const toUnitOpacity = (value) => Math.min(1, Math.max(0, value / 100));
    const formatSignedPercent = (value) => {
      const rounded = Math.round(value);
      return `${rounded > 0 ? '+' : ''}${rounded}%`;
    };
    const formatNthLineLabel = (value) => {
      const n = Math.max(0, Math.round(value));
      if(n <= 0) return 'Off';
      if(n === 1) return 'Every line';
      return `${n}th line`;
    };
    const getBlendMode = (mode) => {
      const allowed = ['normal', 'multiply', 'color'];
      return allowed.includes(mode) ? mode : 'normal';
    };
    const getCanvasBlendMode = (mode) => (getBlendMode(mode) === 'normal' ? 'source-over' : getBlendMode(mode));
    const updateBlendStyle = (mode) => {
      const blendMode = getBlendMode(mode);
      return blendMode === 'normal' ? '' : ` style="mix-blend-mode:${blendMode};"`;
    };

    let previewTimer = null;
    const historyState = { past: [], future: [] };
    // Design values that follow from the loaded area rather than the style.
    let areaDesign=null;
    const applyAreaDesign = () => {
      if(!areaDesign)return;
      const {layers,contour,minArea}=areaDesign;
      for(const [layer,key] of [['water','waterAreas'],['green','greenAreas'],['rivers','rivers'],['roads','roads'],['buildings','buildings'],['labels','labels']]){
        state.mapFeatures[key].enabled=layers[layer];
      }
      state.contour.enabled=contour;
      state.mapFeatures.buildings.minArea=minArea;
    };
    const historyLimit = 30;
    let isRestoringHistory = false;

    const getDesignSnapshot = () => JSON.stringify({
      theme: state.theme,
      contour: state.contour,
      png: state.png,
      mapFeatures: state.mapFeatures,
      layerOrder: state.layerOrder
    });

    const updateHistoryButtons = () => {
      if(undoStep2Btn) undoStep2Btn.disabled = historyState.past.length <= 1;
      if(redoStep2Btn) redoStep2Btn.disabled = historyState.future.length === 0;
    };

    const pushHistoryState = () => {
      if(isRestoringHistory) return;
      const snapshot = getDesignSnapshot();
      const last = historyState.past[historyState.past.length - 1];
      if(snapshot === last) return;
      historyState.past.push(snapshot);
      if(historyState.past.length > historyLimit) historyState.past.shift();
      historyState.future = [];
      updateHistoryButtons();
    };

    const applyHistorySnapshot = (snapshot) => {
      if(!snapshot) return;
      isRestoringHistory = true;
      const parsed = JSON.parse(snapshot);
      state.theme = parsed.theme;
      state.contour = parsed.contour;
      state.png = parsed.png;
      state.mapFeatures = parsed.mapFeatures;
      state.layerOrder = parsed.layerOrder;
      syncUiFromState();
      isRestoringHistory = false;
      updateHistoryButtons();
    };

    const updateAutoPreviewButton = () => {
      if(!refreshPreviewBtn) return;
      const label = state.autoPreview ? 'Auto Preview On' : 'Auto Preview Off';
      const dirtyHint = !state.autoPreview && state.previewDirty ? ' - Needs Refresh' : '';
      refreshPreviewBtn.textContent = `${label}${dirtyHint}`;
      refreshPreviewBtn.classList.toggle('is-on', state.autoPreview);
      $('renderPreview').hidden = state.autoPreview || !state.previewDirty;
      refreshPreviewBtn.disabled = !state.terrainData;
    };

    let mapNoticeTimer = null;
    const showMapNotice = (text, { sticky = false } = {}) => {
      if(!mapDataNotice || !mapDataNoticeText) return;
      mapDataNotice.hidden=false;
      mapDataNoticeText.textContent = text;
      mapDataNotice.classList.add('show');
      if(mapNoticeTimer) clearTimeout(mapNoticeTimer);
      if(!sticky) {
        mapNoticeTimer = setTimeout(() => {
          mapDataNotice.classList.remove('show');
        }, 5000);
      }
    };
    const hideMapNotice = () => {
      if(mapNoticeTimer) clearTimeout(mapNoticeTimer);
      if(mapDataNotice) mapDataNotice.classList.remove('show');
    };

    const schedulePreviewRender = () => {
      if(!state.terrainData || !state.autoPreview) return;
      if(previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        if(state.previewDirty) {
          renderSVG();
        }
      }, 120);
    };

    const markPreviewDirty = () => {
      if(!state.terrainData) return;
      previewDrawingRevision++;
      state.previewDirty = true;
      updateAutoPreviewButton();
      schedulePreviewRender();
    };

    const applyTheme = () => {
      $('previewArea').style.background = state.theme.background;
      state.contour.color = state.theme.line;
      $('contourColor').value = state.contour.color;
      $('contourColor').parentElement.style.background = state.contour.color;
      const previewBg = $('previewArea')?.querySelector('#previewBackground');
      if(previewBg) {
        previewBg.setAttribute('fill', state.theme.background);
      }
      markPreviewDirty();
    };

    const syncWaterColors = (color) => {
      state.mapFeatures.waterAreas.color = color;
      state.mapFeatures.rivers.color = color;
      $('waterAreaColor').value = color;
      $('waterAreaColorDot').style.background = color;
      $('riverColor').value = color;
      $('riverColorDot').style.background = color;
    };

    const getLabelSize = (place) => {
      const base = state.mapFeatures.labels.size;
      if(!state.mapFeatures.labels.scaleByRank || !(place?.place || place?.kind)) return base;
      const scaleMap = {
        city: 3,
        town: 2.6,
        village: 2.3,
        suburb: 2.2,
        neighbourhood: 2.1,
        hamlet: 2,
        peak: 2.4,
        river: 1.8
      };
      const key = place.place || place.kind;
      return base * (scaleMap[key] || 1);
    };

    const updateMapDataStatus = ({ announce = false, loading = false } = {}) => {
      if(disposed) return;
      if(!announce) return;
      if(loading) {
        showMapNotice('Map data loading...', { sticky: true });
        return;
      }
      if(state.osmStatus?.loaded && state.osmData) {
        if(state.osmStatus.error)showMapNotice(state.osmStatus.error,{sticky:true});
        else {
          mapDataNotice.classList.remove('show');
          mapDataNotice.hidden=true;
        }
        return;
      }
      if(state.osmStatus?.error) {
        const suffix = state.osmStatus.ignored ? ' (ignored)' : '';
        showMapNotice(`Map data missing${suffix}: ${state.osmStatus.error}`, { sticky: true });
      }
    };

    const syncCustomField = (value, pickerId, textId, dotId) => {
      const parsed = parseColorInput(value);
      if(!parsed) return;
      const hex = parsed.startsWith('rgb') ? rgbToHex(parsed) : parsed;
      if(hex) $(pickerId).value = hex;
      $(textId).value = value;
      $(dotId).style.background = parsed;
    };

    const selectPreset = key => {
      applyDesignPreset(state,key);
      if(!state.includeBuildings)state.mapFeatures.buildings.enabled=false;
      syncUiFromState();
      pushHistoryState();
    };
    $('presetSel').onchange = event => selectPreset(event.target.value);
    document.querySelectorAll('[data-preset]').forEach(button=>button.addEventListener('click',()=>selectPreset(button.dataset.preset)));

    $('bgColorPicker').oninput = (e) => {
      state.theme.background = e.target.value;
      $('bgColorDot').style.background = state.theme.background;
      $('bgColorText').value = state.theme.background;
      applyTheme();
    };
    $('lineColorPicker').oninput = (e) => {
      state.theme.line = e.target.value;
      $('lineColorDot').style.background = state.theme.line;
      $('lineColorText').value = state.theme.line;
      applyTheme();
    };
    $('bgColorText').onchange = (e) => {
      const parsed = parseColorInput(e.target.value);
      if(!parsed) return;
      state.theme.background = parsed.startsWith('rgb') ? (rgbToHex(parsed) ?? parsed) : parsed;
      syncCustomField(parsed, 'bgColorPicker', 'bgColorText', 'bgColorDot');
      applyTheme();
    };
    $('lineColorText').onchange = (e) => {
      const parsed = parseColorInput(e.target.value);
      if(!parsed) return;
      state.theme.line = parsed.startsWith('rgb') ? (rgbToHex(parsed) ?? parsed) : parsed;
      syncCustomField(parsed, 'lineColorPicker', 'lineColorText', 'lineColorDot');
      applyTheme();
    };

    $('contourColor').oninput = (e) => {
      state.contour.color = e.target.value;
      e.target.parentElement.style.background = state.contour.color;
      state.theme.line = state.contour.color;
      $('lineColorPicker').value = state.contour.color;
      $('lineColorText').value = state.contour.color;
      $('lineColorDot').style.background = state.contour.color;
      markPreviewDirty();
    };

    const setContourWidth = (value) => {
      if(value === '') return;
      const width = clampLineWidth(value);
      state.contour.width = width;
      $('contourWidth').value = width;
      $('contourWidthInput').value = formatWidthInput(width);
      markPreviewDirty();
    };
    $('contourWidth').oninput = (e) => setContourWidth(e.target.value);
    $('contourWidthInput').onchange = (e) => setContourWidth(e.target.value);
    $('contourEmphasis').oninput = (e) => {
      const raw = parseInt(e.target.value, 10);
      const val = Math.min(20, Math.max(0, Number.isNaN(raw) ? 0 : raw));
      state.contour.emphasisEvery = val;
      $('contourEmphasisVal').innerText = formatNthLineLabel(val);
      markPreviewDirty();
    };

    $('contourDensity').oninput = (e) => {
      state.contour.density = parseInt(e.target.value, 10);
      $('contourDensityVal').innerText = getContourLineCount();
      markPreviewDirty();
    };

    $('contourOpacity').oninput = (e) => {
      state.contour.opacity = toPercent(e.target.value);
      $('contourOpacityVal').innerText = formatPercent(state.contour.opacity);
      markPreviewDirty();
    };

    $('contourSmooth').oninput = (e) => {
      state.contour.smooth = parseInt(e.target.value, 10);
      $('contourSmoothVal').innerText = state.contour.smooth;
      markPreviewDirty();
    };

    $('contourToggle').onclick = function() {
      state.contour.enabled = !state.contour.enabled;
      this.classList.toggle('on', state.contour.enabled);
      markPreviewDirty();
    };

    $('buildingToggle').onclick = function() {
      state.mapFeatures.buildings.enabled=!state.mapFeatures.buildings.enabled;
      this.classList.toggle('on',state.mapFeatures.buildings.enabled);markPreviewDirty();
    };
    $('buildingFillToggle').onclick = function() {
      state.mapFeatures.buildings.filled=!state.mapFeatures.buildings.filled;
      this.classList.toggle('on',state.mapFeatures.buildings.filled);markPreviewDirty();
    };
    for(const [id,key] of [['buildingColor','color'],['buildingOutline','outline']]) $(id).oninput=event=>{state.mapFeatures.buildings[key]=event.target.value;markPreviewDirty();};
    const setBuildingWidth=value=>{
      if(value==='') return;
      const width=Math.max(0,Math.min(1,Number(value)||0));
      state.mapFeatures.buildings.width=width;
      $('buildingWidth').value=width;$('buildingWidthInput').value=width;syncSliders();markPreviewDirty();
    };
    $('buildingWidth').oninput=event=>setBuildingWidth(event.target.value);
    $('buildingWidthInput').onchange=event=>setBuildingWidth(event.target.value);
    $('buildingOpacity').oninput=event=>{
      state.mapFeatures.buildings.opacity=toPercent(event.target.value);
      $('buildingOpacityVal').textContent=state.mapFeatures.buildings.opacity+'%';markPreviewDirty();
    };
    $('buildingMinArea').oninput=event=>{
      state.mapFeatures.buildings.minArea=Math.max(0,Math.min(5,Number(event.target.value)||0));
      $('buildingMinAreaVal').textContent=state.mapFeatures.buildings.minArea.toFixed(2);markPreviewDirty();
    };

    $('waterAreaToggle').onclick = function() {
      state.mapFeatures.waterAreas.enabled = !state.mapFeatures.waterAreas.enabled;
      this.classList.toggle('on', state.mapFeatures.waterAreas.enabled);
      markPreviewDirty();
    };
    $('waterAreaColor').oninput = (e) => {
      syncWaterColors(e.target.value);
      markPreviewDirty();
    };
    $('waterAreaOpacity').oninput = (e) => {
      state.mapFeatures.waterAreas.opacity = toPercent(e.target.value);
      $('waterAreaOpacityVal').innerText = formatPercent(state.mapFeatures.waterAreas.opacity);
      markPreviewDirty();
    };
    $('riverToggle').onclick = function() {
      state.mapFeatures.rivers.enabled = !state.mapFeatures.rivers.enabled;
      this.classList.toggle('on', state.mapFeatures.rivers.enabled);
      markPreviewDirty();
    };
    $('riverColor').oninput = (e) => {
      syncWaterColors(e.target.value);
      markPreviewDirty();
    };
    const setRiverWidth = (value) => {
      if(value === '') return;
      const width = clampLineWidth(value);
      state.mapFeatures.rivers.width = width;
      $('riverWidth').value = width;
      $('riverWidthInput').value = formatWidthInput(width);
      markPreviewDirty();
    };
    $('riverWidth').oninput = (e) => setRiverWidth(e.target.value);
    $('riverWidthInput').onchange = (e) => setRiverWidth(e.target.value);
    $('riverOpacity').oninput = (e) => {
      state.mapFeatures.rivers.opacity = toPercent(e.target.value);
      $('riverOpacityVal').innerText = formatPercent(state.mapFeatures.rivers.opacity);
      markPreviewDirty();
    };
    $('greenAreaToggle').onclick = function() {
      state.mapFeatures.greenAreas.enabled = !state.mapFeatures.greenAreas.enabled;
      this.classList.toggle('on', state.mapFeatures.greenAreas.enabled);
      markPreviewDirty();
    };
    $('greenAreaColor').oninput = (e) => {
      state.mapFeatures.greenAreas.color = e.target.value;
      $('greenAreaColorDot').style.background = state.mapFeatures.greenAreas.color;
      markPreviewDirty();
    };
    $('greenAreaOpacity').oninput = (e) => {
      state.mapFeatures.greenAreas.opacity = toPercent(e.target.value);
      $('greenAreaOpacityVal').innerText = formatPercent(state.mapFeatures.greenAreas.opacity);
      markPreviewDirty();
    };
    $('roadToggle').onclick = function() {
      state.mapFeatures.roads.enabled = !state.mapFeatures.roads.enabled;
      this.classList.toggle('on', state.mapFeatures.roads.enabled);
      markPreviewDirty();
    };
    $('roadColor').oninput = (e) => {
      state.mapFeatures.roads.color = e.target.value;
      $('roadColorDot').style.background = state.mapFeatures.roads.color;
      markPreviewDirty();
    };
    const setRoadWidth = (value) => {
      if(value === '') return;
      const width = clampLineWidth(value);
      state.mapFeatures.roads.width = width;
      $('roadWidth').value = width;
      $('roadWidthInput').value = formatWidthInput(width);
      markPreviewDirty();
    };
    $('roadWidth').oninput = (e) => setRoadWidth(e.target.value);
    $('roadWidthInput').onchange = (e) => setRoadWidth(e.target.value);
    $('roadOpacity').oninput = (e) => {
      state.mapFeatures.roads.opacity = toPercent(e.target.value);
      $('roadOpacityVal').innerText = formatPercent(state.mapFeatures.roads.opacity);
      markPreviewDirty();
    };
    $('labelToggle').onclick = function() {
      state.mapFeatures.labels.enabled = !state.mapFeatures.labels.enabled;
      this.classList.toggle('on', state.mapFeatures.labels.enabled);
      markPreviewDirty();
    };
    $('labelColor').oninput = (e) => {
      state.mapFeatures.labels.color = e.target.value;
      $('labelColorDot').style.background = state.mapFeatures.labels.color;
      markPreviewDirty();
    };
    $('labelBgToggle').onclick = function() {
      state.mapFeatures.labels.background.enabled = !state.mapFeatures.labels.background.enabled;
      this.classList.toggle('on', state.mapFeatures.labels.background.enabled);
      markPreviewDirty();
    };
    $('labelBgColor').oninput = (e) => {
      state.mapFeatures.labels.background.color = e.target.value;
      $('labelBgColorDot').style.background = state.mapFeatures.labels.background.color;
      markPreviewDirty();
    };
    $('labelOpacity').oninput = (e) => {
      state.mapFeatures.labels.opacity = toPercent(e.target.value);
      $('labelOpacityVal').innerText = formatPercent(state.mapFeatures.labels.opacity);
      markPreviewDirty();
    };
    $('labelSize').oninput = (e) => {
      state.mapFeatures.labels.size = parseFloat(e.target.value);
      $('labelSizeVal').innerText = formatMm(state.mapFeatures.labels.size);
      markPreviewDirty();
    };
    $('labelScaleToggle').onclick = function() {
      state.mapFeatures.labels.scaleByRank = !state.mapFeatures.labels.scaleByRank;
      this.classList.toggle('on', state.mapFeatures.labels.scaleByRank);
      markPreviewDirty();
    };
    $('labelFont').onchange = (e) => {
      state.mapFeatures.labels.font = e.target.value;
      markPreviewDirty();
    };
    $('labelBoldToggle').onclick = function() {
      state.mapFeatures.labels.weight = state.mapFeatures.labels.weight === 'bold' ? 'normal' : 'bold';
      this.classList.toggle('on', state.mapFeatures.labels.weight === 'bold');
      markPreviewDirty();
    };
    $('labelItalicToggle').onclick = function() {
      state.mapFeatures.labels.style = state.mapFeatures.labels.style === 'italic' ? 'normal' : 'italic';
      this.classList.toggle('on', state.mapFeatures.labels.style === 'italic');
      markPreviewDirty();
    };
    const buildHypsometricPreview = (scheme) => {
      const stops = getHypsometricStops(scheme,state.mapFeatures);
      const step = 100 / stops.length;
      const segments = stops.map((color, idx) => {
        const start = (idx * step).toFixed(2);
        const end = ((idx + 1) * step).toFixed(2);
        const css=typeof color==='string'?color:`rgb(${color.r}, ${color.g}, ${color.b})`;
        return `${css} ${start}%, ${css} ${end}%`;
      });
      return `linear-gradient(90deg, ${segments.join(', ')})`;
    };

    const updateGradientPreview = () => {
      $('pngGradientPreview').style.background = buildHypsometricPreview(state.png.scheme);
    };

    const updatePngRangeInfo = () => {
      const range = getShapeHeightRange();
      if(!range) {
        $('pngRangeInfo').innerText = 'Range: --';
        return;
      }
      $('pngRangeInfo').innerText = `Range: ${Math.round(range.minZ)} m - ${Math.round(range.maxZ)} m`;
    };

    const pngResolution=$('pngResRange');
    let manualPngResolution=false;
    // Mobile Safari fails silently above about 16.7 megapixels per canvas.
    // Touch-only devices, tablets in landscape included, share the Safari canvas limit.
    const limitedDevice=matchMedia('(pointer: coarse)').matches&&!matchMedia('(hover: hover)').matches;
    const MOBILE_CANVAS_PIXELS=16e6;
    function pngPixels() {
      const sheetW=state.wMm/state.layout.columns,sheetH=state.hMm/state.layout.rows;
      const longMm=Math.max(sheetW,sheetH);
      let pixelsPerMm=Number(pngResolution.value)/longMm;
      const limited=limitedDevice&&sheetW*sheetH*pixelsPerMm**2>MOBILE_CANVAS_PIXELS;
      if(limited)pixelsPerMm=Math.sqrt(MOBILE_CANVAS_PIXELS/(sheetW*sheetH));
      return {w:Math.round(sheetW*pixelsPerMm),h:Math.round(sheetH*pixelsPerMm),dpi:Math.round(pixelsPerMm*25.4),limited};
    }
    function updatePngResolution(){
      if(!manualPngResolution)pngResolution.value=Math.ceil(Math.max(state.wMm/state.layout.columns,state.hMm/state.layout.rows)*300/25.4);
      const {w,h,dpi,limited}=pngPixels();
      $('pngResVal').value=`${dpi} DPI`;
      $('pngResSize').textContent=`${w.toLocaleString()} × ${h.toLocaleString()} px${tiled(state.layout)?' per sheet':''}${limited?' · limited on this device':''}`;
      syncSliders();
    }
    pngResolution.oninput=()=>{manualPngResolution=true;updatePngResolution();};

    $('pngLayerToggle').onclick = function() {
      state.png.layered = !state.png.layered;
      this.classList.toggle('on', state.png.layered);
      $('pngLayerOptions').style.display = state.png.layered ? 'block' : 'none';
      updateGradientPreview();
      updatePngRangeInfo();
      markPreviewDirty();
    };

    $('pngScheme').onchange = (e) => {
      state.png.scheme = e.target.value;
      updateGradientPreview();
      if(state.png.layered) markPreviewDirty();
    };
    $('pngBlendMode').onchange = (e) => {
      state.png.blend = getBlendMode(e.target.value);
      if(state.png.layered) markPreviewDirty();
    };
    $('pngGradOpacity').oninput = (e) => {
      state.png.gradientOpacity = toPercent(e.target.value);
      $('pngGradOpacityVal').innerText = formatPercent(state.png.gradientOpacity);
      if(state.png.layered) markPreviewDirty();
    };
    $('pngGradShift').oninput = (e) => {
      state.png.gradientShift = parseFloat(e.target.value);
      $('pngGradShiftVal').innerText = formatSignedPercent(state.png.gradientShift);
      if(state.png.layered) markPreviewDirty();
    };
    $('pngGradScale').oninput = (e) => {
      state.png.gradientScale = parseFloat(e.target.value);
      $('pngGradScaleVal').innerText = formatPercent(state.png.gradientScale);
      if(state.png.layered) markPreviewDirty();
    };

    function syncLayoutFields(){
      const layout=state.layout;
      $('dimW').max=layout.columns*layout.bed;
      $('dimH').max=layout.rows*layout.bed;
      const enabled=layout!==singleSheet && (tiled(layout)||$('tileEnable').checked);
      $('tileEnable').checked=enabled;
      $('tileOptions').hidden=!enabled;
      $('tileSummary').hidden=!enabled;
      if(enabled){
        $('tileCols').value=layout.columns;$('tileRows').value=layout.rows;$('tileBed').value=layout.bed;
        $('tileSummary').textContent=layout.columns+' × '+layout.rows+' layout · '+ +(state.wMm/layout.columns).toFixed(2)+' × '+ +(state.hMm/layout.rows).toFixed(2)+' mm per piece';
      }
    }
    function updateLayout(){
      const enabled=$('tileEnable').checked;
      const bed=clampDimensionMm($('tileBed').value,MAX_PRINT_MM);
      const layout=enabled?checkedLayout({columns:Number($('tileCols').value),rows:Number($('tileRows').value),bed}):singleSheet;
      const factor=Math.min(layout.columns*layout.bed/state.wMm,layout.rows*layout.bed/state.hMm);
      const scale=enabled?factor:Math.min(1,factor);
      state.wMm=Math.max(50,Math.round(state.wMm*scale));state.hMm=Math.max(50,Math.round(state.hMm*scale));
      state.layout=layout;syncFrameInputs();updateVf();
    }
    for(const id of ['tileEnable','tileCols','tileRows','tileBed'])$(id).onchange=updateLayout;
    function syncFrameInputs(){
      syncLayoutFields();
      $('dimW').value=state.wMm;
      $('dimH').value=state.hMm;
      $('dimH').disabled=state.shape!=='rect';
      for(const input of document.querySelectorAll('[data-frame-shape]'))input.checked=input.value===state.shape;
    }
    for(const input of document.querySelectorAll('[data-frame-shape]')){
      input.addEventListener('change',()=>{state.shape=input.value;syncFrameInputs();updateVf();},{signal:lifetime.signal});
    }
    ['dimW','dimH'].forEach(id => $(id).onchange = () => {
      state[id === 'dimW' ? 'wMm' : 'hMm'] = clampDimensionMm($(id).value,Number($(id).max));
      $(id).value = state[id === 'dimW' ? 'wMm' : 'hMm'];
      updateVf();
    });

    const syncUiFromState = () => {
      const available=selectedLayers(state);
      for(const [layer,key,id] of [['water','waterAreas','waterAreaToggle'],['green','greenAreas','greenAreaToggle'],['rivers','rivers','riverToggle'],['roads','roads','roadToggle'],['buildings','buildings','buildingToggle'],['labels','labels','labelToggle']]){
        if(!available[layer])state.mapFeatures[key].enabled=false;
        $(id).disabled=!available[layer];$(id).title=available[layer]?'':'Not requested. Use Edit layers to load this layer.';
      }
      if(!available.terrain){state.contour.enabled=false;state.png.layered=false;}
      $('contourToggle').disabled=!available.terrain;
      $('pngLayerToggle').disabled=!available.terrain;
      document.querySelectorAll('[data-preset]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.preset===state.theme.preset)));
      $('presetDescription').textContent=DESIGN_PRESETS[state.theme.preset]?.description || 'Custom design';
      const buildings=state.mapFeatures.buildings;
      $('buildingToggle').classList.toggle('on',buildings.enabled);
      $('buildingFillToggle').classList.toggle('on',buildings.filled);
      $('buildingColor').value=buildings.color;
      $('buildingOutline').value=buildings.outline;
      $('buildingWidth').value=buildings.width;
      $('buildingWidthInput').value=buildings.width;
      $('buildingOpacity').value=buildings.opacity;
      $('buildingOpacityVal').textContent=buildings.opacity+'%';
      $('buildingMinArea').value=buildings.minArea;
      $('buildingMinAreaVal').textContent=buildings.minArea.toFixed(2);

      $('presetSel').value = state.theme.preset;
      $('bgColorText').value = state.theme.background;
      $('lineColorText').value = state.theme.line;
      $('bgColorDot').style.background = state.theme.background;
      $('lineColorDot').style.background = state.theme.line;
      $('bgColorPicker').value = state.theme.background;
      $('lineColorPicker').value = state.theme.line;
      $('contourToggle').classList.toggle('on', state.contour.enabled);
      $('contourColor').value = state.contour.color;
      $('contourColor').parentElement.style.background = state.contour.color;
      $('contourWidth').value = state.contour.width;
      $('contourWidthInput').value = formatWidthInput(state.contour.width);
      $('contourEmphasis').value = state.contour.emphasisEvery ?? 0;
      $('contourEmphasisVal').innerText = formatNthLineLabel(state.contour.emphasisEvery);
      $('contourDensity').value = state.contour.density;
      $('contourDensityVal').innerText = getContourLineCount();
      $('contourOpacity').value = state.contour.opacity;
      $('contourOpacityVal').innerText = formatPercent(state.contour.opacity);
      $('contourSmooth').value = state.contour.smooth;
      $('contourSmoothVal').innerText = state.contour.smooth;
      $('waterAreaToggle').classList.toggle('on', state.mapFeatures.waterAreas.enabled);
      $('waterAreaColor').value = state.mapFeatures.waterAreas.color;
      $('waterAreaColorDot').style.background = state.mapFeatures.waterAreas.color;
      $('waterAreaOpacity').value = state.mapFeatures.waterAreas.opacity;
      $('waterAreaOpacityVal').innerText = formatPercent(state.mapFeatures.waterAreas.opacity);
      $('riverToggle').classList.toggle('on', state.mapFeatures.rivers.enabled);
      $('riverColor').value = state.mapFeatures.rivers.color;
      $('riverColorDot').style.background = state.mapFeatures.rivers.color;
      $('riverWidth').value = state.mapFeatures.rivers.width;
      $('riverWidthInput').value = formatWidthInput(state.mapFeatures.rivers.width);
      $('riverOpacity').value = state.mapFeatures.rivers.opacity;
      $('riverOpacityVal').innerText = formatPercent(state.mapFeatures.rivers.opacity);
      $('greenAreaToggle').classList.toggle('on', state.mapFeatures.greenAreas.enabled);
      $('greenAreaColor').value = state.mapFeatures.greenAreas.color;
      $('greenAreaColorDot').style.background = state.mapFeatures.greenAreas.color;
      $('greenAreaOpacity').value = state.mapFeatures.greenAreas.opacity;
      $('greenAreaOpacityVal').innerText = formatPercent(state.mapFeatures.greenAreas.opacity);
      $('roadToggle').classList.toggle('on', state.mapFeatures.roads.enabled);
      $('roadColor').value = state.mapFeatures.roads.color;
      $('roadColorDot').style.background = state.mapFeatures.roads.color;
      $('roadWidth').value = state.mapFeatures.roads.width;
      $('roadWidthInput').value = formatWidthInput(state.mapFeatures.roads.width);
      $('roadOpacity').value = state.mapFeatures.roads.opacity;
      $('roadOpacityVal').innerText = formatPercent(state.mapFeatures.roads.opacity);
      $('labelToggle').classList.toggle('on', state.mapFeatures.labels.enabled);
      $('labelColor').value = state.mapFeatures.labels.color;
      $('labelColorDot').style.background = state.mapFeatures.labels.color;
      $('labelBgToggle').classList.toggle('on', state.mapFeatures.labels.background.enabled);
      $('labelBgColor').value = state.mapFeatures.labels.background.color;
      $('labelBgColorDot').style.background = state.mapFeatures.labels.background.color;
      $('labelOpacity').value = state.mapFeatures.labels.opacity;
      $('labelOpacityVal').innerText = formatPercent(state.mapFeatures.labels.opacity);
      $('labelSize').value = state.mapFeatures.labels.size;
      $('labelSizeVal').innerText = formatMm(state.mapFeatures.labels.size);
      $('labelScaleToggle').classList.toggle('on', state.mapFeatures.labels.scaleByRank);
      $('labelFont').value = state.mapFeatures.labels.font;
      $('labelBoldToggle').classList.toggle('on', state.mapFeatures.labels.weight === 'bold');
      $('labelItalicToggle').classList.toggle('on', state.mapFeatures.labels.style === 'italic');
      $('pngScheme').value = state.png.scheme;
      $('pngBlendMode').value = state.png.blend;
      $('pngGradOpacity').value = state.png.gradientOpacity;
      $('pngGradOpacityVal').innerText = formatPercent(state.png.gradientOpacity);
      $('pngGradShift').value = state.png.gradientShift;
      $('pngGradShiftVal').innerText = formatSignedPercent(state.png.gradientShift);
      $('pngGradScale').value = state.png.gradientScale;
      $('pngGradScaleVal').innerText = formatPercent(state.png.gradientScale);
      $('pngLayerToggle').classList.toggle('on', state.png.layered);
      $('pngLayerOptions').style.display = state.png.layered ? 'block' : 'none';
      if(layerStack) {
        state.layerOrder.forEach((key) => {
          const item = layerStack.querySelector(`[data-layer="${key}"]`);
          if(item) layerStack.appendChild(item);
        });
        syncLayerOrder(layerStack);
      }
      updateGradientPreview();
      applyTheme();
      updateAutoPreviewButton();
      syncSliders();
    };
    function syncSliders() {
      document.querySelectorAll('input[type="range"]').forEach(input=>{
        const min=Number(input.min)||0,max=Number(input.max)||100,value=Number(input.value);
        input.style.setProperty('--range-progress',((value-min)/(max-min)*100)+'%');
        input.setAttribute('aria-valuetext',input.dataset.unit?input.value+input.dataset.unit:input.id.toLowerCase().includes('width')?value.toFixed(2)+' millimetres':input.value);
      });
    }
    document.querySelectorAll('input[type="range"]').forEach(input=>{
      const row=input.closest('.cust-row');
      if(!input.getAttribute('aria-label')&&!input.labels?.length) input.setAttribute('aria-label',row?.querySelector('.ui-label')?.textContent||input.id);
      input.addEventListener('input',syncSliders);
    });

    syncUiFromState();
    pushHistoryState();
    updateHistoryButtons();

    const step2Content = document.querySelector('.step-content[data-step="2"]');
    if(step2Content) {
      step2Content.querySelectorAll('input, select').forEach((control) => {
        control.addEventListener('change', () => {
          pushHistoryState();
        });
      });
      step2Content.addEventListener('click', (event) => {
        if(event.target?.classList?.contains('ios-switch')) {
          pushHistoryState();
        }
      });
    }

    let lastViewfinderFrame='';
    function updateVf() {
      if(disposed) return;
      const ratioLimit={sq:1,circle:1,hex:1,din_l:1/1.414,din_p:1.414}[state.shape];
      if(ratioLimit)state.wMm=Math.min(state.wMm,Math.floor(state.layout.rows*state.layout.bed/ratioLimit));
      if(['sq','circle','hex'].includes(state.shape)) { state.hMm = state.wMm; $('dimH').value = state.wMm; }
      if(state.shape === 'din_l') { state.hMm = Math.round(state.wMm / 1.414); $('dimH').value = state.hMm; }
      if(state.shape === 'din_p') {  $('dimW').value=state.wMm; state.hMm = Math.round(state.wMm * 1.414); $('dimH').value = state.hMm; }

      syncLayoutFields();$('dimW').value=state.wMm;
      const workspace=document.querySelector('.viewport');
      if(workspace.inert)return;
      const pad=18;
      const left=pad,right=workspace.clientWidth-pad;
      const top=(workspace.querySelector('.workspace-toolbar')?.offsetHeight||36)+pad*1.1;
      const bottom=workspace.clientHeight-(window.innerWidth<=820?36:pad*1.4);
      const availW=Math.max(1,right-left),availH=Math.max(1,bottom-top);
      const cx=(left+right)/2,cy=(top+bottom)/2;
      const ratio = state.hMm / state.wMm;
      const targetW = availW * 0.78, targetH = availH * 0.78;
      let pxW, pxH;
      if(targetW*ratio <= targetH) { pxW=targetW; pxH=pxW*ratio; } else { pxH=targetH; pxW=pxH/ratio; }
      const hw = pxW/2, hh = pxH/2;
      state.framePadding={left:cx-hw,right:workspace.clientWidth-cx-hw,
        top:cy-hh,bottom:workspace.clientHeight-cy-hh};
      let d = '';
      if(['rect','din_l','din_p','sq'].includes(state.shape)) d = `M ${cx-hw},${cy-hh} H ${cx+hw} V ${cy+hh} H ${cx-hw} Z`;
      else if(state.shape === 'circle') d = `M ${cx},${cy} m -${hw},0 a ${hw},${hw} 0 1,0 ${pxW},0 a ${hw},${hw} 0 1,0 -${pxW},0`;
      else if(state.shape === 'hex') {
        const r = hw, pts = [];
        for(let i=0;i<6;i++){ const a = i*Math.PI/3 - Math.PI/6; pts.push([cx+r*Math.cos(a), cy+r*Math.sin(a)]); }
        d = `M ${pts[0][0]},${pts[0][1]} ` + pts.slice(1).map(p=>`L ${p[0]},${p[1]}`).join(' ') + ' Z';
      }
      $('vfGrid').setAttribute('d',gridPath(pxW,pxH,state.layout));
      $('vfGrid').setAttribute('transform',`translate(${cx-hw} ${cy-hh})`);
      $('vfHole').setAttribute('d', d); $('vfOutline').setAttribute('d', d);
      $('vfBadge').style.left = cx+'px';
      $('vfBadge').style.top = (cy+hh)+'px';
      $('vfBadge').innerText = `${state.wMm} × ${state.hMm} mm`;
      const sw = map.unproject([cx - hw, cy + hh]);
      const ne = map.unproject([cx + hw, cy - hh]);
      state.bbox = { sw: { lat: sw.lat, lng: sw.lng }, ne: { lat: ne.lat, lng: ne.lng } };
      // Panning and zooming move only the selection frame. The loaded preview
      // depends on its shape and size, so skip the full-grid height scan and
      // the hidden preview render unless those changed.
      const frameKey=state.terrainVersion+'/'+state.shape+'/'+state.wMm+'/'+state.hMm;
      if(state.terrainData && frameKey!==lastViewfinderFrame) {
        lastViewfinderFrame=frameKey;
        updatePngRangeInfo();
        markPreviewDirty();
      }
      updateMapDataStatus();
    }
    window.addEventListener('resize', () => { map.resize(); updateVf(); }, {signal:lifetime.signal});
    const frameObserver = new ResizeObserver(updateVf);
    frameObserver.observe(document.querySelector('.viewport'));
    frameObserver.observe(document.querySelector('.viewport .workspace-toolbar'));
    map.on('move', updateVf);
    map.on('zoom', updateVf);
    map.on('resize', updateVf);
    const frameTimer = setTimeout(updateVf,500);

    // --- GENERATION PIPELINE ---
    const generationPhases=['terrain','map','render'];
    const showGenerationStatus = value => {
      const event=typeof value==='string'?{detail:value}:value;
      const update=!event.state&&generationProgress?{...event,...generationProgress.read()}:event;
      const phase=update.phase||(/map|building|road|water/i.test(update.detail)?'map':'terrain');
      $('generationPanel').dataset.state=update.state||'loading';
      $('generationTitle').textContent=update.title||(phase==='terrain'?'Loading elevation':phase==='map'?'Loading map layers':'Preparing preview');
      workspaceStatus.update('area',{...update,title:$('generationTitle').textContent,readProgress:!update.state?generationProgress?.read:undefined,expectedSeconds:generationProgress?.plannedSeconds,
        cancel:()=>overlayController?overlayController.abort('keep-current'):activeJob?.abort(),
        useLoaded:phase==='map'&&overlayController?()=>overlayController?.abort('export-current'):null});
      syncWorkspaceNavigation();
      $('generationStatus').textContent=update.detail;
      $('previewLoadStatus').hidden=true;
      $('generationError').hidden=true;
      $('previewGenerationError').hidden=true;
      $('retryGeneration').hidden=true;
      $('generationSteps').hidden=false;
      const current=generationPhases.indexOf(phase);
      $('generationSteps').querySelectorAll('[data-phase]').forEach((el,index)=>{
        const done=update.completedPhases?.includes(generationPhases[index])??index<current;
        el.classList.toggle('active',!done&&(phase==='render'?index===current:index<=1)&&!update.state);
        el.classList.toggle('done',done||update.state==='success'||update.state==='warning');
      });
      if(Number.isFinite(update.percent)){$('generationProgress').value=update.percent;$('generationPercent').textContent=`${Math.round(update.percent)}%`;}
      else {$('generationProgress').removeAttribute('value');$('generationPercent').textContent='';}
    };
    const showGenerationError = (error,stage) => {
      const report=describeError(error,stage), cancelled=report.kind==='cancelled';
      const phase=stage==='map'?'map':stage==='preview'?'render':'terrain';
      const inPreview=$('modal').classList.contains('open');
      showGenerationStatus({phase,state:cancelled?'idle':'error',title:report.title,detail:report.message});
      $('generationSteps').hidden=true;
      if(cancelled)return;
      if(inPreview){
        $('previewGenerationErrorTitle').textContent=report.title;
        $('previewGenerationErrorMessage').textContent=report.message;
        $('previewGenerationErrorAction').textContent=report.action;
        $('previewGenerationError').hidden=false;
      }else{
        $('generationErrorTitle').textContent=report.title;
        $('generationErrorMessage').textContent=report.message;
        $('generationErrorAction').textContent=report.action;
        $('generationErrorTechnical').textContent=report.technical;
        $('generationError').hidden=false;
        $('retryGeneration').hidden=false;
      }
    };
    const openPreview = (deadline) => {
      if(lastFrame) {
        Object.assign(state,lastFrame);
        syncFrameInputs();
        if(outputMode==='2d' && !activeJob)renderSVG();
      }
      $('modal').classList.add('open');
      document.querySelector('.sidebar').inert = true;
      document.querySelector('.viewport').inert = true;
      $('modal').dataset.mode=outputMode;
      if(outputMode==='3d')workspaceStatus.clear('preview');
      if(outputMode==='3d' && workspaceStep!=='3' && !activeJob)modelWorkflow.open(deadline);
      workspaceStatus.focus(outputMode==='3d'?'model':'preview');
      syncPreviewZoom();
      $('previewHeading').focus();
      syncWorkspaceNavigation();
    };
    $('previousPreview').onclick = () => { if(state.terrainData) openPreview(); };
    let overlayController=null;
    let outputMode='2d',lastRequest=null;
    const modelWorkflow=initModelWorkflow(state,{runExportFlow,signal:lifetime.signal,onZoom:value=>{cameraZoom=value;syncPreviewZoom();},onStatus:update=>{modelStatus=update;modelBusy=update.state==='loading';if(workspaceStep==='3')showExportReadiness();workspaceStatus.update('model',update);syncWorkspaceNavigation();}});
    let previewScale=1, cameraZoom=1,previewPan={x:0,y:0};
    const canvasPreview=createCanvasPreview($('previewArea'),{onStart:()=>{if(outputMode==='2d'&&!activeJob)workspaceStatus.update('preview',{title:'Generating 2D preview',detail:'Drawing the selected layers…',cancel:()=>{canvasPreview.cancel();workspaceStatus.clear('preview');}});},onReady:()=>{syncPreviewZoom();workspaceStatus.update('preview',{state:'success',title:'2D preview ready',detail:'Drag to move, scroll to zoom, or continue to Export.',percent:100});},onError:error=>{workspaceStatus.update('preview',{state:'error',title:'Preview failed',detail:error.message});$('previewLoadStatus').hidden=false;$('previewLoadStatus').textContent=error.message;}});
    const syncPreviewZoom=()=>{
      if(outputMode==='2d') {
        const artwork=$('previewArea').firstElementChild;
        if(artwork) artwork.style.transform=`translate(${previewPan.x}px,${previewPan.y}px) scale(${previewScale})`;
        $('previewZoomValue').textContent=`${Math.round(previewScale*100)}%`;
      } else $('previewZoomValue').textContent=`${Math.round(cameraZoom*100)}%`;
    };
    const zoomPreview=direction=>{
      if(outputMode==='3d')modelWorkflow.zoom(direction);
      else previewScale=Math.max(.5,Math.min(2,previewScale*(direction>0?1.2:1/1.2)));
      syncPreviewZoom();
    };
    $('previewZoomIn').onclick=()=>zoomPreview(1);
    $('previewZoomOut').onclick=()=>zoomPreview(-1);
    $('previewZoomFit').onclick=()=>{previewScale=1;cameraZoom=1;previewPan={x:0,y:0};modelWorkflow.resetView();syncPreviewZoom();};
    $('previewArea').addEventListener('wheel',event=>{if(outputMode!=='2d')return;event.preventDefault();zoomPreview(event.deltaY<0?1:-1);},{passive:false,signal:lifetime.signal});
    let previewDrag=null;
    $('previewArea').addEventListener('pointerdown',event=>{if(outputMode!=='2d'||event.button!==0)return;previewDrag={x:event.clientX,y:event.clientY,pan:{...previewPan}};$('previewArea').setPointerCapture(event.pointerId);$('previewArea').classList.add('panning');},{signal:lifetime.signal});
    $('previewArea').addEventListener('pointermove',event=>{if(!previewDrag)return;previewPan={x:previewDrag.pan.x+event.clientX-previewDrag.x,y:previewDrag.pan.y+event.clientY-previewDrag.y};syncPreviewZoom();},{signal:lifetime.signal});
    const stopPreviewPan=()=>{previewDrag=null;$('previewArea').classList.remove('panning');};
    $('previewArea').addEventListener('pointerup',stopPreviewPan,{signal:lifetime.signal});
    $('previewArea').addEventListener('pointercancel',stopPreviewPan,{signal:lifetime.signal});
    let choosingLayers=false,draftMode='2d',setupBounds=null,setupInteractions=[];
    const pendingLoadKey='topomapper-pending-load-v1';
    function recordPendingLoad(request,stage){
      try{
        if(request){
          const {mode,layers,bounds,frame}=request;
          sessionStorage.setItem(pendingLoadKey,JSON.stringify({request:{mode,layers,bounds,frame},stage}));
        }else sessionStorage.removeItem(pendingLoadKey);
      }catch{ /* Loading remains available when browser storage is disabled. */ }
    }
    function restoreInterruptedLoad(){
      let pending;
      try{
        pending=JSON.parse(sessionStorage.getItem(pendingLoadKey));
        if(!pending)return;
        const {mode,layers,bounds,frame}=pending.request;
        validateBounds(bounds);
        frame.layout=checkedLayout(frame.layout);layoutTiles(frame.wMm,frame.hMm,frame.layout);
        if(!['2d','3d'].includes(mode)||!layers||!['rect','din_l','din_p','sq','circle','hex'].includes(frame?.shape)||
            ![frame.wMm,frame.hMm].every(mm=>Number.isFinite(mm)&&mm>=50))return;
      }catch{return;}
      const {request,stage}=pending;
      lastRequest=request;
      Object.assign(state,request.frame);
      syncFrameInputs();
      updateVf();
      const {sw,ne}=request.bounds;
      fitArea([[sw.lng,sw.lat],[ne.lng,ne.lat]]);
      chooseOutput(false,'layers',request);
      const activity={frame:'checking the selected area',terrain:'loading elevation',map:'loading map layers',preview:'drawing the preview'}[stage]||'loading the map';
      $('generationPanel').hidden=false;
      showGenerationError(new Error(`The page reloaded while ${activity}. Your area and layer choices were restored.`),stage);
      $('generationTitle').textContent='Map loading interrupted by a reload';
      $('generationErrorTitle').textContent='Map loading interrupted by a reload';
      $('generationErrorAction').textContent='Retry loading this area to continue.';
    }
    const readLoadLayers=()=>Object.fromEntries(LAYER_CHOICES.map(([key])=>[key,$('load-'+key).checked]));
    function updateLayerNotice(){
      const layers=readLoadLayers();
      $('load-minorRoads').disabled=!layers.roads;
      $('load-labels').closest('label').hidden=draftMode==='3d';
      const warning=layerWarning(setupBounds,draftMode,layers,state.wMm);
      const any=Object.entries(layers).some(([key,on])=>on&&key!=='minorRoads'&&(draftMode==='2d'||key!=='labels'));
      $('areaPolicyWarning').hidden=!warning&&any;
      $('areaPolicyWarning').textContent=any?warning:'Select at least one layer to continue.';
      $('btnGen').disabled=setupStep==='layers'&&!any;
    }
    function finishLayerChoice(){
      if(!activeJob)recordPendingLoad();
      choosingLayers=false;setupStep='area';
      $('purposeDialog').hidden=true;$('selectionInputs').hidden=false;
      $('backToArea').hidden=true;
      $('generationPanel').hidden=false;$('previousPreview').hidden=!state.terrainData;
      setupInteractions.forEach(([control,enabled])=>{if(enabled)control.enable();});setupInteractions=[];
      document.querySelectorAll('[data-map-zoom]').forEach(button=>button.disabled=!!activeJob);
      $('nextActionText').textContent='Continue to format';$('btnGen').disabled=!!activeJob;
      syncWorkspaceNavigation();
    }
    function showSetupStep(step){
      setupStep=step;
      $('formatChoice').hidden=step!=='format';
      $('layerChoice').hidden=step!=='layers';
      $('nextActionText').textContent=step==='format'?'Continue to layers':'Load map & preview';
      updateLayerNotice();
      document.querySelector('.sidebar .scroll-content').scrollTop=0;
      workspaceStatus.clear('area');
      syncWorkspaceNavigation();
      $(step==='format'?'formatHeading':'layersHeading').focus();
    }
    function chooseOutput(reuse=false,step='format',draft=null) {
      if(activeJob||modelBusy||exportBusy)return;
      if(choosingLayers){showSetupStep(step);return;}
      clearSearch();
      if(reuse)closePreview();else {map.stop();updateVf();}
      setupBounds=structuredClone(draft?.bounds??(reuse?state.renderBbox:state.bbox));
      setupInteractions=[map.dragPan,map.scrollZoom,map.boxZoom,map.doubleClickZoom,map.touchZoomRotate,map.keyboard].map(control=>[control,control.isEnabled()]);
      setupInteractions.forEach(([control])=>control.disable());
      document.querySelectorAll('[data-map-zoom]').forEach(button=>button.disabled=true);
      const plan=areaPlan(setupBounds);
      draftMode=draft?.mode??outputMode;
      const policy=selectionPolicy(setupBounds,draftMode);
      const layers=draft?.layers??(reuse?selectedLayers(state):{terrain:true,water:true,green:true,rivers:true,roads:true,labels:true,buildings:true,minorRoads:policy.minorRoadsRecommended});
      for(const [key] of LAYER_CHOICES)$('load-'+key).checked=layers[key];
      for(const mode of ['2d','3d'])$('choose'+mode).setAttribute('aria-pressed',String(mode===draftMode));
      $('areaSummary').textContent=`${plan.km2.toLocaleString(undefined,{maximumFractionDigits:2})} km² selected · ${state.wMm} × ${state.hMm} mm`;
      choosingLayers=true;$('selectionInputs').hidden=true;$('purposeDialog').hidden=false;
      $('generationPanel').hidden=true;$('previousPreview').hidden=true;$('backToArea').hidden=false;
      showSetupStep(step);
    }
    $('backToArea').onclick=()=>{
      if(setupStep==='layers')showSetupStep('format');
      else{finishLayerChoice();$('areaHeading').focus();}
    };
    for(const [key] of LAYER_CHOICES)$('load-'+key).onchange=updateLayerNotice;
    for(const mode of ['2d','3d'])$('choose'+mode).onclick=()=>{
      draftMode=mode;
      for(const choice of ['2d','3d'])$('choose'+choice).setAttribute('aria-pressed',String(choice===mode));
      updateLayerNotice();
    };
    $('btnGen').onclick=()=>{
      if(!choosingLayers){chooseOutput(false);return;}
      if(setupStep==='format'){showSetupStep('layers');return;}
      const layers=readLoadLayers();
      if(draftMode==='3d')layers.labels=false;
      const request={mode:draftMode,layers,bounds:structuredClone(setupBounds),frame:{wMm:state.wMm,hMm:state.hMm,shape:state.shape,layout:state.layout}};
      void generateArea(request);
    };
    $('changeOutput').onclick=()=>chooseOutput(true,'layers');
    $('retryGeneration').onclick=$('retryPreviewGeneration').onclick=()=>{if(lastRequest)void generateArea(lastRequest);};
    async function generateArea(request) {
      if(activeJob || exportBusy || disposed) return;
      previewDrawingRevision++;
      lastRequest=request;
      const {mode,layers,bounds,frame,retryLayers}=request;
      const previousStep=retryLayers?workspaceStep:'2';
      let stage='frame';
      recordPendingLoad(request,stage);
      const {large:dense,km2}=areaPlan(bounds);
      const deadline=Date.now()+mapLoadAllowance(mode,layers,{dense,continuation:retryLayers||tiled(frame.layout)});
      clearSearch();
      const controller = new AbortController();
      activeJob = controller;
      const tracker=createGenerationProgress({km2,layers,mode,continuation:retryLayers,deadline});
      generationProgress=tracker;
      const mapController=new AbortController();
      const mapSignal=AbortSignal.any([controller.signal,mapController.signal]);
      const savedLayers=retryLayers?{data:state.osmData,status:state.osmStatus}:null;
      const controls = Array.from(document.querySelectorAll('.sidebar input, .sidebar select, #btnGen, #backToArea, #choose2d, #choose3d, #previousPreview, #searchButton, [data-map-zoom], [data-example-area]'));
      const disabled = controls.map(el => el.disabled);
      controls.forEach(el => el.disabled = true);
      const interactions = [map.dragPan, map.scrollZoom, map.boxZoom, map.doubleClickZoom, map.touchZoomRotate, map.keyboard];
      const enabled = interactions.map(control => control.isEnabled());
      interactions.forEach(control => control.disable());
      $('generationPanel').hidden=false;
      $('retryMapLayers').hidden=true;
      $('mapProviderNotice').hidden=true;
      $('generationProgress').hidden=false;
      showGenerationStatus({phase:'terrain',title:'Checking the selected area',detail:'Validating the map frame…'});
      $('suggestionBox').style.display='none';
      try {
        validateBounds(bounds);
        const cityOverview=dense;
        const detail=detailPlan(bounds,frame.wMm,frame.hMm,cityOverview,mode);
        const {rows,cols}=detail;
        stage='terrain';
        recordPendingLoad(request,stage);
        showGenerationStatus({phase:'terrain',title:'Loading elevation',detail:layers.terrain?'Connecting to the primary terrain source…':'Preparing a flat base…'});
        const wantsMap=requestedStages({loadLayers:layers}).length>0;
        const mapLoad=wantsMap?beginMapLoad(request,mapSignal,deadline,savedLayers,update=>{
          if(disposed||mapSignal.aborted||activeJob!==controller)return;
          tracker.update('map',update);
          showGenerationStatus({...update,phase:'terrain',title:'Loading elevation and map layers'});
        }):null;
        void mapLoad?.done.then(result=>{
          if(activeJob===controller)tracker.update('map',{fraction:1,downloadedBytes:result.status.bytes});
        },()=>{});
        const wantsTerrain=layers.terrain;
        const key = `${bboxKey(bounds.sw, bounds.ne)}:${wantsTerrain?cols+'x'+rows:'flat'}`;
        let terrainNotice='';
        let terrain=terrainCache.get(key);
        if(!terrain){
          const flat=source=>normalizeTerrain([0,0,0,0],2,2,source);
          try{
            terrain=!wantsTerrain?flat('Flat base · elevation not requested'):await runWorker('terrain',{...bounds,rows,cols},{
              signal:controller.signal,timeoutMs:Math.min(85000,deadline-Date.now()-10000),
              progress:value=>{
                if(disposed||controller.signal.aborted)return;
                const update=terrainProgress(value);
                tracker.update('terrain',{...update,fraction:Number.isFinite(update.percent)?.9*update.percent/100:undefined});
                showGenerationStatus(update);
              }
            });
          }catch(error){
            if(controller.signal.aborted||!wantsMap)throw error;
            terrain=flat('Flat base · elevation unavailable');
            terrainNotice=`Elevation failed. Using a flat base. ${errorDetail(error)} Use Layers and load again to retry elevation.`;
          }
        }
        tracker.update('terrain',{fraction:1});
        if(controller.signal.aborted || disposed) throw new DOMException('Cancelled', 'AbortError');
        if(!terrainNotice)cacheTerrain(key,terrain);
        Object.assign(state,frame,{renderBbox:bounds,cityOverview});
        outputMode=mode;
        previewScale=1;cameraZoom=1;previewPan={x:0,y:0};
        if(!retryLayers){
          state.loadLayers=layers;
          state.includeBuildings=layers.buildings;
          state.includeMinorRoads=layers.roads&&layers.minorRoads;
          areaDesign={layers,contour:wantsTerrain,minArea:detail.minArea};
          applyAreaDesign();
          modelWorkflow.configureArea({...detail,overview:cityOverview,buildingsAvailable:layers.buildings,loadLayers:layers});
          syncUiFromState();
          // A new area starts a new design history. Undo must not restore the
          // layer switches or footprint detail of the previous area.
          historyState.past=[];historyState.future=[];
          pushHistoryState();
        }
        state.terrainData = terrain;
        $('terrainSource').classList.remove('warning');
        $('retryMapLayers').hidden=true;
        $('loadMetrics').textContent=wantsMap?'Loading map details…':NO_MAP_LAYERS;
        $('terrainSource').textContent=terrain.source;
        state.terrainVersion++;
        state.pngPreviewCache = {key:null,dataUrl:null};
        state.osmData=savedLayers?.data??emptyMapData();
        state.osmStatus={...savedLayers?.status,loaded:!wantsMap||!!savedLayers?.status.loaded,error:null,
          source:wantsMap?savedLayers?.status.source:NO_MAP_LAYERS,completed:savedLayers?.status.completed??[]};
        state.osmDataVersion=(state.osmDataVersion||0)+1;
        lastFrame={wMm:state.wMm,hMm:state.hMm,shape:state.shape,layout:state.layout};
        stage='preview';
        recordPendingLoad(request,stage);
        modelWorkflow.invalidate();setStep(previousStep);openPreview(deadline);
        let mapComplete=true;
        if(mapLoad){
          stage='map';
          recordPendingLoad(request,stage);
          overlayController=mapController;
          showGenerationStatus({phase:'map',title:'Loading map layers',detail:'The base is ready. Loading the selected layers…'});
          mapComplete=await fetchMapFeatures(mapLoad,mapSignal);
        }
        const exportCurrent=overlayController?.signal.reason==='export-current';
        overlayController=null;
        tracker.update('map',{fraction:1});
        if(controller.signal.aborted || disposed) throw new DOMException('Cancelled', 'AbortError');
        const mapUsable=state.osmStatus.loaded;
        const wantsDetailRetry=state.osmStatus.retryBuildingDetails||state.osmStatus.retryLandmarks;
        const accessDenied=state.osmStatus.accessDenied||[];
        state.osmStatus.ignored = !mapUsable;
        outputMode=mode;modelWorkflow.invalidate();
        stage='preview';
        recordPendingLoad(request,stage);
        const preparing=(percent,detail)=>{
          tracker.update('render',{fraction:percent/100});
          showGenerationStatus({phase:'render',title:'Preparing preview',detail});
        };
        preparing(0,outputMode==='3d'?'Opening the 3D workspace…':'Preparing 2D artwork…');
        setStep(exportCurrent?'3':previousStep);
        let previewUnavailable=false;
        if(outputMode==='2d')await renderSVG(controller.signal,preparing);
        else if(workspaceStep!=='3')previewUnavailable=await modelWorkflow.open(deadline,{signal:controller.signal,onProgress:preparing})===false;
        controller.signal.throwIfAborted();
        tracker.update('render',{fraction:1});
        const withNotices=!mapComplete||terrainNotice||wantsDetailRetry||accessDenied.length||previewUnavailable;
        showGenerationStatus({phase:'render',percent:100,state:withNotices?'warning':'success',title:withNotices?(mapUsable?'Area ready with notices':'Terrain ready with missing layers'):'Area ready',detail:(terrainNotice||terrain.source)+(mapComplete?(wantsDetailRetry?' · Some building or landmark details can be retried.':wantsMap?' · Map layers loaded.':''):mapUsable?` · Loaded layers remain available. ${state.osmStatus.error}`:' · Map overlays unavailable; terrain-only work remains available.')+(previewUnavailable?' · The 3D preview did not finish. You can retry it or open Export.':'')});
        $('retryGeneration').hidden=mapUsable;
        lastFrame={wMm:state.wMm,hMm:state.hMm,shape:state.shape,layout:state.layout};
        $('terrainSource').textContent = (terrainNotice?terrainNotice+' ':'')+(mapComplete ? [terrain.source,state.osmStatus.source].filter(Boolean).join(' · ') : `${terrain.source} · ${state.osmStatus.error}${mapUsable?' Loaded layers were preserved.':' Use Retry map layers below.'}`)+(state.cityOverview?' · Adaptive city detail. Use Edit layers to change the requested data.':'');
        if(state.osmStatus.landmarkNotice)$('terrainSource').textContent+=' '+state.osmStatus.landmarkNotice;
        const missing=incompleteMapLayers(state.osmStatus,selectedLayers(state));
        const providerNotice=$('mapProviderNotice');
        const credentials=accessDenied.length
          ? `${accessDenied.join(', ')} denied access. Check that provider’s account and API key under Area → Data provider options. Public providers work without an account.`
          : (wantsDetailRetry&&!state.osmStatus.footprintSurvey?.pending.length)||(!mapComplete&&/HTTP (429|502|503|504)|timed out|retry in/i.test(state.osmStatus.error??''))
            ? 'Public map providers work without an account. Retry to request missing details, or configure an optional provider key under Area → Data provider options.'
            : '';
        providerNotice.textContent=[state.osmStatus.buildingDetailNotice,credentials].filter(Boolean).join(' ');
        providerNotice.hidden=!providerNotice.textContent;
        if(!mapComplete && missing.length && !state.osmStatus.buildingCoverage && !exportCurrent && !mapSignal.aborted){
          $('terrainSource').textContent+=' '+describeError(state.osmStatus.error,'map').action;
        }
        const terrainPitch=Math.max(state.wMm/(terrain.cols-1),state.hMm/(terrain.rows-1));
        if(wantsTerrain && !terrainNotice && terrainPitch>1.05){
          $('terrainSource').textContent+=` Elevation samples are ${terrainPitch.toFixed(1)} mm apart on this print. Select a smaller geographic area for finer terrain.`;
        }
        $('terrainSource').classList.toggle('warning',!!terrainNotice || !mapComplete || !!state.osmStatus.landmarkNotice || (wantsTerrain && terrainPitch>1.05));
        $('retryMapLayers').textContent=state.osmStatus.buildingCoverage?'Retry missing building tiles':
          state.osmStatus.footprintSurvey?.pending.length?'Continue loading original buildings':wantsDetailRetry&&!missing.length?'Retry OpenStreetMap details':'Retry map layers';
        $('retryMapLayers').hidden=!(missing.length||wantsDetailRetry);
      } catch(error) {
        if(!disposed)showGenerationError(error,stage);
      } finally {
        mapController.abort();
        overlayController=null;
        activeJob = null;
        generationProgress=undefined;
        if(!disposed) {
          recordPendingLoad();
          controls.forEach((el,i) => el.disabled = disabled[i]);
          interactions.forEach((control,i) => { if(enabled[i]) control.enable(); });
          $('generationProgress').hidden=['idle','error'].includes($('generationPanel').dataset.state);
          if(choosingLayers&&$('modal').classList.contains('open'))finishLayerChoice();
          if(choosingLayers)updateLayerNotice();
          $('previousPreview').hidden = !state.terrainData;
          updateMapDataStatus();
          syncWorkspaceNavigation();
        }
      }
    };

    let lastFrame = null;
    async function preparedDrawing(signal=lifetime.signal) {
      const frame=[state.wMm,state.hMm,state.shape];
      const mapKey=JSON.stringify([frame,state.osmDataVersion,state.mapFeatures.buildings.minArea]);
      const contourKey=JSON.stringify([frame,state.terrainVersion,state.contour.density,state.contour.smooth]);
      const key=JSON.stringify([mapKey,state.contour.enabled?contourKey:null]);
      if(drawingCache?.key===key)return drawingCache.drawing;
      const snapshot={wMm:state.wMm,hMm:state.hMm,shape:state.shape,renderBbox:state.renderBbox,
        terrainData:state.terrainData,osmData:state.osmData,contour:{...state.contour},
        minBuildingArea:state.mapFeatures.buildings.minArea,outputMode:'2d'};
      if(drawingCache?.pending && drawingCache.key!==key)drawingCache.controller.abort();
      const controller=new AbortController();
      const active=AbortSignal.any([signal,controller.signal]);
      const cache={key,controller,pending:true};
      const drawing=(async()=>{
        try{
          const data=await runWorker('drawing',{state:snapshot,mapKey,contourKey,key},{signal:active});
          return {data,workerKey:key};
        }
        catch(error){
          active.throwIfAborted();
          const {prepareDrawing}=await import('./drawing.js');
          return {data:await prepareDrawing(snapshot,{pause:drawingPause(active)}),workerKey:null};
        }
      })();
      cache.drawing=drawing;
      drawingCache=cache;
      try{return await drawing;}
      catch(error){if(drawingCache===cache)drawingCache=null;throw error;}
      finally{cache.pending=false;}
    }

    // --- ROUTE (GPX / KML / GeoJSON) ---
    let routeCache=null;
    function projectedRoute(){
      if(!state.route||!state.renderBbox)return [];
      const key=JSON.stringify([state.routeVersion,state.renderBbox,state.wMm,state.hMm,state.shape]);
      if(routeCache?.key!==key)routeCache={key,lines:projectRoutes(state,state.route.lines)};
      return routeCache.lines;
    }
    function routeDxf(tile){
      if(!state.route?.style.enabled)return null;
      const lines=projectedRoute();
      return {color:state.route.style.color,lines:tile?clipLinesToRect(lines,tile):lines};
    }
    function routeGeoJson(){
      return {type:'FeatureCollection',features:(state.route?.lines??[]).map(line=>({type:'Feature',properties:{},
        geometry:{type:'LineString',coordinates:line.map(([lat,lon])=>[lon,lat])}}))};
    }
    // isStyleLoaded() also stays false while tiles load, so try first and
    // retry once the map settles if the style itself is not ready yet.
    let routeRetry=false;
    function syncRouteOnMap(){
      try{drawRouteOnMap();}
      catch{
        if(routeRetry)return;
        routeRetry=true;
        map.once('idle',()=>{routeRetry=false;try{drawRouteOnMap();}catch{}});
      }
    }
    // Large tracks are expensive to resend, so only new geometry goes out.
    let mapRouteVersion=-1;
    function drawRouteOnMap(){
      const style=state.route?.style??DEFAULT_ROUTE_STYLE,source=map.getSource('user-route');
      if(!source){map.addSource('user-route',{type:'geojson',data:routeGeoJson()});mapRouteVersion=state.routeVersion;}
      else if(mapRouteVersion!==state.routeVersion){source.setData(routeGeoJson());mapRouteVersion=state.routeVersion;}
      if(!map.getLayer('user-route-casing'))map.addLayer({id:'user-route-casing',type:'line',source:'user-route',
        layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':'#ffffff','line-width':6,'line-opacity':.85}});
      if(!map.getLayer('user-route'))map.addLayer({id:'user-route',type:'line',source:'user-route',
        layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':style.color,'line-width':3.5}});
      map.setPaintProperty('user-route','line-color',style.color);
    }
    function updateRouteUi(){
      const route=state.route;
      $('routeActions').hidden=!route;
      $('routeStyleGroup').hidden=!route;
      if(!route){$('routeSummary').textContent='';return;}
      const {km,climbMetres,points}=route.stats;
      $('routeSummary').textContent=`${route.name} · ${km.toLocaleString(undefined,{maximumFractionDigits:1})} km`+
        (climbMetres?` · ${climbMetres.toLocaleString()} m climb`:'')+` · ${points.toLocaleString()} points`;
      $('routeShow').checked=route.style.enabled;
      $('routeColor').value=route.style.color;$('routeColorDot').style.background=route.style.color;
      $('routeWidth').value=route.style.width;$('routeWidthVal').value=route.style.width.toFixed(2);
      $('routeOpacity').value=route.style.opacity;$('routeOpacityVal').value=route.style.opacity+'%';
    }
    function routeChanged({geometry=false,color=false}={}){
      if(geometry){state.routeVersion=(state.routeVersion??0)+1;routeCache=null;modelWorkflow.setRoute(!!state.route);}
      updateRouteUi();
      if(geometry||color)syncRouteOnMap();
      if(state.terrainData)markPreviewDirty();
    }
    function fitRoute(){
      const bounds=state.route&&routeBounds(state.route.lines);
      // Short courses such as race tracks need more zoom than the example areas.
      if(bounds)map.fitBounds([[bounds.sw.lng,bounds.sw.lat],[bounds.ne.lng,bounds.ne.lat]],{padding:state.framePadding||0,maxZoom:16.5,duration:0});
    }
    // A running area job reads the route; changing it would cancel the job.
    function useRoute(text,fileName,{frame=false}={}){
      if(activeJob)throw new Error('Wait until the current area has finished loading.');
      const parsed=parseRouteFile(text,fileName);
      state.route={...parsed,style:{...(state.route?.style??DEFAULT_ROUTE_STYLE),enabled:true}};
      routeChanged({geometry:true});
      // Without a loaded area, frame the route right away. Otherwise keep
      // the loaded map and let the user choose Fit frame to route.
      if((frame||!state.terrainData)&&!choosingLayers)fitRoute();
    }
    $('routeFile').addEventListener('change',async event=>{
      const file=event.currentTarget.files?.[0];
      event.currentTarget.value='';
      if(!file)return;
      try{
        if(file.size>25*1024*1024)throw new Error('The route file is larger than 25 MB.');
        useRoute(await file.text(),file.name);
      }catch(error){
        $('routeSummary').textContent=error.message;
      }
    },{signal:lifetime.signal});
    document.querySelectorAll('[data-sample-route]').forEach(button=>button.addEventListener('click',async()=>{
      const sample=SAMPLE_ROUTES[button.dataset.sampleRoute];
      button.disabled=true;
      try{
        const response=await fetch(sample.url,{signal:lifetime.signal});
        if(!response.ok)throw new Error('The example route could not be loaded.');
        // An example picks its own area, so always frame it.
        useRoute(await response.text(),sample.file,{frame:true});
      }catch(error){
        if(error.name!=='AbortError')$('routeSummary').textContent=error.message||'The example route could not be loaded.';
      }finally{button.disabled=false;}
    },{signal:lifetime.signal}));
    $('routeFit').onclick=()=>{if(!activeJob&&!choosingLayers)fitRoute();};
    $('routeRemove').onclick=()=>{if(activeJob)return;state.route=null;routeChanged({geometry:true});};
    $('routeShow').onchange=event=>{if(state.route){state.route.style.enabled=event.currentTarget.checked;routeChanged();}};
    $('routeColor').oninput=event=>{if(state.route){state.route.style.color=event.currentTarget.value;routeChanged({color:true});}};
    $('routeWidth').oninput=event=>{if(state.route){state.route.style.width=Number(event.currentTarget.value);routeChanged();}};
    $('routeOpacity').oninput=event=>{if(state.route){state.route.style.opacity=Number(event.currentTarget.value);routeChanged();}};
    map.on('styledata',()=>{if(state.route)syncRouteOnMap();});

    function buildSvgMarkup(drawing,{ includeBackground = true, gradient = null, includeFrame = true, vectorExport = false, guides=false, tile=null } = {}) {
      const {wMm,hMm}=state;
      let svg = `<svg id="prevSvg" width="${tile?.width??wMm}mm" height="${tile?.height??hMm}mm" viewBox="${tile?.x??0} ${tile?.y??0} ${tile?.width??wMm} ${tile?.height??hMm}" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape">`;
      if (vectorExport) svg += `<metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:Description rdf:about=""><dc:description>${EXPORT_NOTICE}</dc:description></rdf:Description></rdf:RDF></metadata>`;
      svg+='<desc>Topomapper. Map data © OpenStreetMap contributors.'+(state.osmStatus?.source?.includes('OpenFreeMap')?' Generalized city geometry © OpenMapTiles, served by OpenFreeMap.':state.osmStatus?.source?.includes('VersaTiles')?' Vector tiles served by VersaTiles.':'')+'</desc>';
      const clipPathD = tile&&vectorExport?drawing.sheetOutline:getShapePathD();
      const clippedMarkup = !vectorExport || includeBackground || gradient;
      if(clippedMarkup) svg += `<defs><clipPath id="shapeClip"><path d="${clipPathD}"/></clipPath></defs><g clip-path="url(#shapeClip)">`;
      if(includeBackground) svg += `<path id="previewBackground" d="${clipPathD}" fill="${state.theme.background}"/>`;
      if(gradient) svg += `<image xlink:href="${gradient}" x="${tile?.x??0}" y="${tile?.y??0}" width="${tile?.width??wMm}" height="${tile?.height??hMm}" preserveAspectRatio="none"${updateBlendStyle(state.png.blend || 'normal')} />`;
      if(vectorExport && clippedMarkup) svg += `</g>`;
      const waterStyle=state.mapFeatures.waterAreas,waterVisible=waterStyle.enabled&&waterStyle.opacity>0;

      const layers = {
        buildings: () => {
          const style=state.mapFeatures.buildings;
          if(!style.enabled) return '';
          return `<g id="buildings" inkscape:groupmode="layer" inkscape:label="Buildings" fill="${style.filled?style.color:'none'}" stroke="${style.width>0?style.outline:'none'}" stroke-width="${style.width}" opacity="${toUnitOpacity(style.opacity)}" fill-rule="evenodd" stroke-linejoin="miter">`+
            (drawing.outlines ? (style.filled?drawing.buildings.map(building=>`<path d="${building.path}" stroke="none"/>`).join(''):'')+
              (style.width>0?drawing.outlines.buildings.map(line=>`<path d="${line.path}" fill="none"/>`).join(''):'') :
              drawing.buildings.map(building=>`<path d="${building.path}"/>`).join(''))+'</g>';
        },
        green: () => {
          if(!state.osmData || !state.mapFeatures.greenAreas.enabled || !state.osmData.greenAreas.length) return '';
          let out = `<g id="greenAreas" inkscape:groupmode="layer" inkscape:label="Green areas" fill-rule="evenodd" fill="${state.mapFeatures.greenAreas.color}" fill-opacity="${toUnitOpacity(state.mapFeatures.greenAreas.opacity)}">`;
          drawing.green.forEach(({path:d}) => {
            if(d) out += `<path d="${d}"/>`;
          });
          return out + `</g>`;
        },
        water: () => {
          if(!state.osmData || !state.mapFeatures.waterAreas.enabled || !state.osmData.waterAreas.length) return '';
          let out = `<g id="waterAreas" inkscape:groupmode="layer" inkscape:label="Water" fill-rule="evenodd" fill="${state.mapFeatures.waterAreas.color}" fill-opacity="${toUnitOpacity(state.mapFeatures.waterAreas.opacity)}">`;
          drawing.water.forEach(({path:d}) => {
            if(d) out += `<path d="${d}"/>`;
          });
          return out + `</g>`;
        },
        rivers: () => {
          if(!state.osmData || !state.mapFeatures.rivers.enabled || !state.osmData.waterLines.length) return '';
          const rivers=waterVisible?drawing.riversOutsideWater:drawing.rivers;
          let out = `<g id="rivers" inkscape:groupmode="layer" inkscape:label="Rivers" stroke="${state.mapFeatures.rivers.color}" stroke-width="${state.mapFeatures.rivers.width}" stroke-opacity="${toUnitOpacity(state.mapFeatures.rivers.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
          for(const {path:d} of rivers) out += `<path d="${d}"/>`;
          return out + `</g>`;
        },
        roads: () => {
          if(!state.osmData || !state.mapFeatures.roads.enabled || !state.osmData.roadLines.length) return '';
          let out = `<g id="roads" inkscape:groupmode="layer" inkscape:label="Roads" stroke="${state.mapFeatures.roads.color}" stroke-opacity="${toUnitOpacity(state.mapFeatures.roads.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
          for(const {path:d,scale} of drawing.roads) {
            out += `<path d="${d}" stroke-width="${(state.mapFeatures.roads.width*scale).toFixed(3)}"/>`;
          }
          return out + `</g>`;
        },
        contours: () => {
          if(!state.contour.enabled) return '';
          if(state.terrainData?.delta === 0) return '';
          if(!state.terrainData) {
            if(vectorExport) return '';
            const cx = wMm / 2;
            const cy = hMm / 2;
            return `<text x="${cx}" y="${cy}" text-anchor="middle" font-family="SF Pro Text, Segoe UI, Roboto, sans-serif" font-size="6" fill="#9AA3B2">Elevation data missing. Try generating again.</text>`;
          }
          const emphasisEvery = Math.max(0,Math.round(state.contour.emphasisEvery || 0));
          let out = `<g id="contours" inkscape:groupmode="layer" inkscape:label="Contours" stroke="${state.contour.color}" stroke-opacity="${toUnitOpacity(state.contour.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
          const contours=waterVisible?drawing.contoursOutsideWater:drawing.contours;
          contours.forEach((paths,index) => {
            const lineWidth = state.contour.width * (emphasisEvery > 0 && (index+1)%emphasisEvery === 0 ? 2 : 1);
            paths.forEach(({path:d}) => {
              out += `<path d="${d}" stroke-width="${lineWidth}" />`;
            });
          });
          return out + `</g>`;
        },
        labels: () => {
          if(!state.osmData || !state.mapFeatures.labels.enabled || !state.osmData.labels.length) return '';
          const fontFamilies = {
            system: 'Inter, SF Pro Text, Segoe UI, Roboto, sans-serif',
            serif: 'Merriweather, Georgia, Times New Roman, serif',
            mono: '"Roboto Mono", "SF Mono", Menlo, Consolas, monospace',
            rounded: 'Nunito, "Arial Rounded MT Bold", "Trebuchet MS", sans-serif',
            condensed: '"Roboto Condensed", "Arial Narrow", "Helvetica Neue Condensed", sans-serif',
            display: '"Bebas Neue", "Impact", "Haettenschweiler", "Franklin Gothic Heavy", sans-serif'
          };
          const fontFamily = fontFamilies[state.mapFeatures.labels.font] || fontFamilies.system;
          const haloEnabled = state.mapFeatures.labels.background.enabled;
          const haloColor = state.mapFeatures.labels.background.color || state.theme.background;
          const fontWeight = state.mapFeatures.labels.weight || 'normal';
          const fontStyle = state.mapFeatures.labels.style || 'normal';
          let out = `<g id="placeLabels" inkscape:groupmode="layer" inkscape:label="Place names" font-family="${escapeXml(fontFamily)}" text-anchor="middle" fill="${state.mapFeatures.labels.color}" fill-opacity="${toUnitOpacity(state.mapFeatures.labels.opacity)}" paint-order="stroke" font-weight="${fontWeight}" font-style="${fontStyle}">`;
          drawing.labels.forEach((place) => {
            const {x,y}=place;
            const size = getLabelSize(place);
            const stroke = haloEnabled ? ` stroke="${haloColor}" stroke-width="0.6"` : ' stroke="none" stroke-width="0"';
            out += `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-size="${size.toFixed(2)}"${stroke}>${escapeXml(place.name)}</text>`;
          });
          out+='</g>';
          return tile && vectorExport?`<defs><clipPath id="labelSheet"><path d="${clipPathD}"/></clipPath></defs><g clip-path="url(#labelSheet)">${out}</g>`:out;
        }
      };

      layers.route = () => {
        const route=state.route;
        if(!route?.style.enabled)return '';
        // Sheets of a multi-plate SVG get only their own piece of the route.
        const lines=tile&&vectorExport?clipLinesToRect(projectedRoute(),tile):projectedRoute();
        if(!lines.length)return '';
        let out=`<g id="route" inkscape:groupmode="layer" inkscape:label="Route" stroke="${route.style.color}" stroke-width="${route.style.width}" stroke-opacity="${toUnitOpacity(route.style.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
        for(const line of lines)out+=`<path d="${routePath(line)}"/>`;
        return out+'</g>';
      };
      // The route draws above every map layer and below place names when
      // those are on top.
      const order=state.layerOrder.slice().reverse();
      order.splice(order.at(-1)==='labels'?order.length-1:order.length,0,'route');
      const artwork = order.map(key=>layers[key]?.() ?? '').join('');
      if(!tile && vectorExport && !includeFrame && !includeBackground && !gradient && !/<(?:path|text)\b/.test(artwork)) {
        throw new Error('No visible features to export.');
      }
      svg += artwork;
      if(guides && tiled(state.layout))svg+=`<path d="${gridPath(wMm,hMm,state.layout)}" fill="none" stroke="#514b40" stroke-opacity=".55" stroke-width="${Math.max(wMm,hMm)/950}" stroke-dasharray="3 2"/>`;

      if(!vectorExport) svg += `</g>`;
      if(includeFrame) {
        const outline=drawing.frameLines?drawing.frameLines.map(line=>line.path).join(' '):clipPathD;
        svg += `<path id="frameOutline" d="${outline}" fill="none" stroke="#6b7280" stroke-width="0.2" />`;
      }
      svg += `</svg>`;
      return svg;
    }

    async function renderSVG(signal,onProgress) {
      if(disposed||!state.terrainData||outputMode!=='2d')return;
      const revision=++previewDrawingRevision;
      try{
        const {data:drawing}=await preparedDrawing(signal);
        onProgress?.(55,state.png.layered?'Shading the terrain…':'Drawing the prepared layers…');
        const gradient=state.png.layered?await getLayeredPreviewDataUrl(signal):null;
        if(disposed||revision!==previewDrawingRevision||outputMode!=='2d')return;
        onProgress?.(80,'Rendering the 2D preview…');
        await canvasPreview.set(buildSvgMarkup(drawing,{gradient,guides:true}),signal);
        if(disposed||revision!==previewDrawingRevision||outputMode!=='2d')return;
        syncPreviewZoom();
        const {shown,omitted,simplified,estimated}=drawing.buildingStats;
        $('buildingCount').textContent=state.osmStatus.loaded
          ? `${shown.toLocaleString()} shown${omitted?` · ${omitted.toLocaleString()} tiny/dense footprints omitted`:''}${simplified?` · ${simplified.toLocaleString()} vertices simplified`:''} · ${estimated.toLocaleString()} estimated heights`
          : 'Building data unavailable. Regenerate to retry.';
        updatePngRangeInfo();
        state.previewDirty=false;
        updateAutoPreviewButton();
      }catch(error){
        if(signal)throw error;
        if(!disposed&&revision===previewDrawingRevision&&error.name!=='AbortError'){
          const report=describeError(error,'preview');
          workspaceStatus.update('preview',{state:'error',title:report.title,detail:report.message});
        }
      }
    }

    async function exportSheets(format,{data:drawing,workerKey},onSave,signal,progress){
      const [{tileArchive},{sheetDrawing,sheetFrame}]=await Promise.all([import('./tile-archive.js'),import('./tiled-drawing.js')]);
      const {blob,name}=await tileArchive(state.wMm,state.hMm,state.layout,format,async tile=>{
        signal.throwIfAborted();await nextFrame();signal.throwIfAborted();
        let piece;
        if(format==='png'){
          if(!sheetFrame(drawing,tile))return null;
        }else{
          try{
            let reply=workerKey?await runWorker('drawing-sheet',{key:workerKey,tile},{signal}):null;
            reply??=await runWorker('drawing-sheet',{drawing,key:workerKey,tile},{signal});
            piece=reply.piece;
          }catch(error){
            signal.throwIfAborted();piece=sheetDrawing(drawing,tile);
          }
          if(!piece)return null;
        }
        if(format==='dxf'){
          const {writeDrawingDxf}=await import('./dxf.js');
          const file=writeDrawingDxf(piece,{height:tile.height,tile,frame:$('vectorFrame').checked,contours:state.contour,
            styles:state.mapFeatures,labels:state.mapFeatures.labels.enabled?piece.labels.map(place=>({...place,size:getLabelSize(place)})):[],route:routeDxf(tile)});
          return file.frameOnly&&!$('vectorFrame').checked?null:new Blob([file.dxf]);
        }
        let gradient=null;
        if(state.png.layered)gradient=await exportReliefDataUrl(signal,tile);
        if(format==='svg'){
          const options={tile,gradient,vectorExport:true,includeBackground:$('svgBackground').checked,includeFrame:$('vectorFrame').checked};
          // A label can straddle the join. Keep both clipped portions as
          // editable text in SVG. CAD assigns one entity to its anchor sheet.
          const labelMargin=place=>getLabelSize(place)*(String(place.name).length+2);
          const labels=state.mapFeatures.labels.enabled?drawing.labels.filter(place=>{
            const margin=labelMargin(place);
            return place.x+margin>=tile.x&&place.x-margin<=tile.right&&
              place.y+getLabelSize(place)>=tile.y&&place.y-getLabelSize(place)*2<=tile.bottom;
          }):[];
          const svg=buildSvgMarkup({...piece,labels},options);
          return new Blob([svg],{type:'image/svg+xml'});
        }
        // Render the assembled artwork through a sheet-sized viewport. Text,
        // stroke caps and polygon outlines remain continuous across PNG seams.
        const artwork=buildSvgMarkup(drawing,{tile,gradient,includeFrame:false});
        const {renderPrintPng}=await import('./png-render.js');
        const {w,h}=pngPixels();
        return renderPrintPng({artwork,width:w,height:h,state:{shape:'rect',wMm:tile.width,hMm:tile.height},
          background:state.theme.background,layered:false},{signal,pause:drawingPause(signal)});
      },progress);
      await onSave();save(blob,name);
    }

    $('btnSVG').onclick=()=>runExportFlow('SVG',async(onSave,signal,progress)=>{
      if(tiled(state.layout))return exportSheets('svg',await preparedDrawing(signal),onSave,signal,progress);
      const {data:drawing}=await preparedDrawing(signal);
      const gradient=state.png.layered?await exportReliefDataUrl(signal):null;
      const svg=buildSvgMarkup(drawing,{gradient,includeBackground:$('svgBackground').checked,
        includeFrame:$('vectorFrame').checked,vectorExport:true});
      await onSave();
      save(new Blob([svg],{type:'image/svg+xml'}),'Topomapper.svg');
    });

    $('btnDXF').onclick=()=>runExportFlow('DXF',async(onSave,signal,progress)=>{
      if(tiled(state.layout))return exportSheets('dxf',await preparedDrawing(signal),onSave,signal,progress);
      const {data:drawing,workerKey}=await preparedDrawing(signal);
      const options={height:state.hMm,frame:$('vectorFrame').checked,contours:state.contour,styles:state.mapFeatures,
        labels:state.mapFeatures.labels.enabled?drawing.labels.map(place=>({...place,size:getLabelSize(place)})):[],route:routeDxf()};
      let file;
      try{
        // The worker that prepared the drawing normally still has it. Send
        // the cached page copy only if that worker expired or was replaced.
        if(workerKey)file=await runWorker('drawing-dxf',{key:workerKey,options},{signal});
        if(!file)file=await runWorker('drawing-dxf',{drawing,options},{signal});
      }
      catch(error){
        signal.throwIfAborted();
        const {writeDrawingDxf}=await import('./dxf.js');
        file=writeDrawingDxf(drawing,options);
      }
      await onSave();
      save(new Blob([file.dxf],{type:'application/dxf'}),'Topomapper.dxf');
      if(file.frameOnly)return 'This DXF contains only the frame. Enable contours or a loaded vector layer in 2D Preview. Choose PNG or shaded SVG for raster relief.';
    });

    $('btnPNG').onclick=()=>runExportFlow('PNG',async(onSave,signal,progress)=>{
      if(tiled(state.layout))return exportSheets('png',await preparedDrawing(signal),onSave,signal,progress);
      const {w:width,h:height}=pngPixels();
      const layered=state.png.layered;
      if(layered&&!state.terrainData)throw new Error('Generate an area before exporting a layered PNG.');
      const {data:drawing}=await preparedDrawing(signal);
      const artwork=buildSvgMarkup(drawing,{includeBackground:!layered,includeFrame:false});
      const payload={width,height,state:reliefState(),background:state.theme.background,layered,reliefEdge:reliefEdge(),
        alpha:Math.round(255*toUnitOpacity(state.png.gradientOpacity)),blend:getCanvasBlendMode(state.png.blend)};
      const {decodePngArtwork,renderPrintPng}=await import('./png-render.js');
      let file,bitmap;
      try{
        if(typeof OffscreenCanvas!=='function')throw new Error('Worker canvas is unavailable.');
        bitmap=await decodePngArtwork(artwork,width,height,signal);
        file=await runWorker('drawing-png',{...payload,bitmap},{signal,timeoutMs:60000,transfer:[bitmap]});
      }
      catch(error){
        signal.throwIfAborted();
        if(error.name==='TimeoutError')throw error;
        file=await renderPrintPng({...payload,artwork},{signal,pause:drawingPause(signal)});
      }finally{bitmap?.close();}
      await onSave();
      save(file,layered?'Topomapper_Layered.png':'Topomapper.png');
    });

    const closePreview = () => {
      if(exportBusy||activeJob||modelBusy) return;
      $('modal').classList.remove('open');
      document.querySelector('.sidebar').inert = false;
      document.querySelector('.viewport').inert = false;
      updateVf();
      $('areaHeading').focus();
      workspaceStatus.focus('area');
      syncWorkspaceNavigation();
    };
    $('closePreview').onclick = closePreview;
    document.querySelectorAll('[data-workspace-step]').forEach(button=>button.addEventListener('click',()=>{
      const target=button.dataset.workspaceStep;
      if(button.disabled||exportBusy||activeJob||modelBusy)return;
      const previewing=$('modal').classList.contains('open');
      if(target==='area'){
        if(previewing)closePreview();
        finishLayerChoice();$('areaHeading').focus();return;
      }
      if(target==='format'||target==='layers'){
        // From the area view, keep the loaded layer choice but use the area
        // and frame currently on the map, as the Format and Continue steps do.
        const keepLayers=!previewing&&!choosingLayers&&target==='layers'&&!!state.terrainData;
        chooseOutput(previewing,target,keepLayers?{mode:outputMode,layers:selectedLayers(state)}:null);return;
      }
      if(!state.terrainData)return;
      if(choosingLayers)finishLayerChoice();
      setStep(target==='export'?'3':'2');openPreview();
      syncWorkspaceNavigation();
    },{signal:lifetime.signal}));
    syncWorkspaceNavigation();
    $('retryMapLayers').onclick=()=>{
      const request={mode:outputMode,layers:selectedLayers(state),bounds:state.renderBbox,frame:lastFrame,retryLayers:true};
      void generateArea(request);
    };
    document.addEventListener('keydown', event => {
      if(choosingLayers||event.key!=='Escape'||event.defaultPrevented)return;
      if(!$('modal').classList.contains('open')) return;
      // Escape belongs to an open dialog or menu before it closes the preview.
      if(document.querySelector('dialog[open]'))return;
      const menu=document.querySelector('details.workspace-more[open]');
      if(menu){menu.open=false;menu.querySelector('summary')?.focus();return;}
      if(!workspaceStatus.busy()) closePreview();
    }, {signal:lifetime.signal});
    function save(b, n) {
      if(!b || b.size === 0) throw new Error('The export was empty. Please retry.');
      const a=document.createElement('a'), url=URL.createObjectURL(b);
      a.href=url; a.download=n; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    const syncSwitchAccessibility = () => document.querySelectorAll('.ios-switch').forEach(el => el.setAttribute('aria-checked',String(el.classList.contains('on'))));
    const switchObserver = new MutationObserver(syncSwitchAccessibility);
    document.querySelectorAll('.ios-switch').forEach(el => {
      switchObserver.observe(el,{attributes:true,attributeFilter:['class']});
      el.addEventListener('click',()=>queueMicrotask(()=>{if(!disposed) pushHistoryState();}));
    });
    syncSwitchAccessibility();
    document.querySelectorAll('.layer-head .layer-info').forEach(el => {
      el.tabIndex=0; el.setAttribute('role','button');
      el.setAttribute('aria-label','Expand '+el.textContent.trim()+' options');
      el.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();el.click();}});
    });
    searchInput.disabled=false;
    searchButton.disabled=false;
    $('btnGen').disabled=false;$('nextActionText').textContent='Continue to format';
    restoreInterruptedLoad();
    return () => {
      workspaceStatus.dispose();
      modelWorkflow.dispose();
      disposed = true; activeJob?.abort(); activeSearch?.abort(); lifetime.abort();
      clearTimeout(timer); clearTimeout(frameTimer); clearTimeout(exportStatusTimer); clearTimeout(previewTimer); clearTimeout(mapNoticeTimer);
      disposeWorkers();
      canvasPreview.dispose();
      frameObserver.disconnect(); switchObserver.disconnect(); map.remove();
    };
}
