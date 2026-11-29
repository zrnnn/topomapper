import {drawSvgOnCanvas,encodePng,pngPrintSize} from './png-render.js';
import * as maplibregl from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { createGeometry } from './geometry.js';
import { normalizeTerrain, latitudeY, validateBounds } from './terrain.js';
import {createHillshade} from './hillshade.js';
import { runWorker,disposeWorkers } from './worker-client.js';
import { escapeXml } from './xml.js';
import { clipBuildings, buildingPath, prepareBuildingLod } from './buildings.js';
import { DESIGN_PRESETS, applyDesignPreset } from './presets.js';

import {initModelWorkflow} from './model-workflow.js';
import {describeError,errorDetail,terrainProgress} from './operation-status.js';
import {personalEndpoint} from './map-providers.js';
import {MAP_PROVIDERS,mapLoadAllowance} from './map-service.js';
import {MAX_PRINT_MM,areaPlan,detailPlan} from './area-plan.js';
import {selectionPolicy} from './selection-policy.js';
import {LAYER_CHOICES,requestedStages,selectedLayers,layerWarning,incompleteMapLayers,mapCoverageNotice} from './layer-selection.js';
import {roadPoints} from './road-style.js';
import {createCanvasPreview} from './preview2d.js';
import {createWorkspaceStatus} from './workspace-status.js';
import {waterDrawingOutlines} from './water-outlines.js';

const PREVIEW_RESERVE_MS=30000;
const TERRAIN_CACHE_BYTES=12*1024*1024;

export function initTopomapper() {
  // --- STATE ---
    const state = {
      wMm: 200, hMm: 140, shape: 'rect',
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
        buildings: {enabled:true,color:'#ABB8AD',outline:'#65796C',width:0.1,opacity:100,filled:true,minArea:0.5,maxCount:2500},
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

    const { getZInterpolated, isInShape, getContourLineCount, getContourLevels, getShapeHeightRange, getContourSegments, buildPolylines, smoothPolyline, getShapePathD, polygonArea, getClipPolygon, clipCanvasToShape, clipSegmentToConvex, clipPolylineToPolygon, smoothPass } = createGeometry(state);
    applyDesignPreset(state,'topographic');
    const defaultDesign = structuredClone({contour:state.contour,png:state.png,theme:state.theme,mapFeatures:state.mapFeatures,layerOrder:state.layerOrder});

    let disposed = false;
    let setupStep='area';
    let activeJob = null;
    let exportBusy = false;
    const lifetime = new AbortController();
    const cachePut = (cache, key, value) => {
      if(cache.size >= 8 && !cache.has(key)) cache.delete(cache.keys().next().value);
      cache.set(key, value);
    };
    const FETCH_TIMEOUT = 12000;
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

    const linkAbort = (source, target) => {
      if(!source) return;
      if(source.aborted) {
        target.abort();
        return;
      }
      source.addEventListener('abort', () => target.abort(), { once: true });
    };

    const fetchJsonWithTimeout = async (url, options = {}, timeoutMs = FETCH_TIMEOUT) => {
      const controller = new AbortController();
      linkAbort(options.signal, controller);
      const { signal: _ignored, ...rest } = options;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { ...rest, signal: controller.signal });
        if(!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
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
        const notice=await task(onSave,signal);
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
    function parseHexColor(hex) {
      const v = hex.replace('#', '').trim();
      if(v.length === 3) {
        return {
          r: parseInt(v[0] + v[0], 16),
          g: parseInt(v[1] + v[1], 16),
          b: parseInt(v[2] + v[2], 16)
        };
      }
      if(v.length === 6) {
        return {
          r: parseInt(v.slice(0,2), 16),
          g: parseInt(v.slice(2,4), 16),
          b: parseInt(v.slice(4,6), 16)
        };
      }
      return { r: 0, g: 0, b: 0 };
    }

    const colorCache = new Map();
    function parseCssColor(color) {
      const tester = new Option().style;
      tester.color = color;
      const parsed = tester.color || '#000000';
      if(parsed.startsWith('#')) {
        return parseHexColor(parsed);
      }
      const match = parsed.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if(match) {
        return { r: parseInt(match[1], 10), g: parseInt(match[2], 10), b: parseInt(match[3], 10) };
      }
      return { r: 0, g: 0, b: 0 };
    }

    function colorToRgb(color) {
      if(!colorCache.has(color)) cachePut(colorCache, color, parseCssColor(color));
      return colorCache.get(color);
    }

    function lerp(a, b, t) { return a + (b - a) * t; }
    function clamp(val, min, max) { return Math.min(max, Math.max(min, val)); }
    const PX_TO_MM = 0.264583;
    const pxToMm = (value) => value * PX_TO_MM;
    const clampDimensionMm = (value) => {
      const parsed = parseFloat(value);
      if(Number.isNaN(parsed)) return 200;
      return clamp(parsed, 50, MAX_PRINT_MM);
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
    function smoothstep(t) {
      const clamped = clamp(t, 0, 1);
      return clamped * clamped * (3 - 2 * clamped);
    }

    function getSmoothedBandColor(zNorm, boundaries, bandColors) {
      const band = findBandIndex(zNorm, boundaries);
      let color = bandColors[band];
      const lower = boundaries[band];
      const upper = boundaries[band + 1];
      const bandSpan = Math.max(upper - lower, 1e-6);
      const blendWindow = Math.min(0.04, bandSpan * 0.35);
      if(blendWindow > 0) {
        if(band > 0) {
          const t = smoothstep((zNorm - lower) / blendWindow);
          color = mixColor(bandColors[band - 1], color, t);
        }
        if(band < bandColors.length - 1) {
          const t = smoothstep((upper - zNorm) / blendWindow);
          color = mixColor(color, bandColors[band + 1], 1 - t);
        }
      }
      return { band, color };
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

    const getHypsometricStops = (scheme) => {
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
      const waterColor = state.mapFeatures?.waterAreas?.color;
      const greenColor = state.mapFeatures?.greenAreas?.color;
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

    const getScaledGradientT = (t) => {
      const scale = Math.max(0.3, Math.min(2.0, (state.png.gradientScale ?? 100) / 100));
      const shift = Math.max(-0.8, Math.min(0.8, (state.png.gradientShift ?? 0) / 100));
      return clamp((t - 0.5) / scale + 0.5 + shift, 0, 1);
    };

    const getHypsometricBandColor = (t, scheme, bandCount) => {
      const clamped = getScaledGradientT(t);
      const bandIndex = Math.min(bandCount - 1, Math.floor(clamped * bandCount));
      const stops = getHypsometricStops(scheme);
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

    let hillshade;
    function getHillshade(){
      if(hillshade?.version!==state.terrainVersion){
        hillshade={version:state.terrainVersion,sample:createHillshade(state.terrainData,state.renderBbox)};
      }
      return hillshade.sample;
    }

    function applyReliefOverlay(baseColor, shade, elevationT) {
      const strength = clamp(state.png.reliefStrength ?? 0.45, 0, 1);
      if(strength <= 0) return baseColor;
      const warm = colorToRgb(state.png.reliefWarm);
      const shadow = colorToRgb(state.png.reliefShadow);
      const highlight = clamp((shade - 0.5) * 2, 0, 1) * strength;
      const shadowMix = clamp((0.5 - shade) * 2, 0, 1) * strength;
      const peakBoost = clamp((elevationT - 0.6) / 0.4, 0, 1) * (strength * 0.45);
      let color = mixColor(baseColor, warm, clamp(highlight + peakBoost, 0, 1));
      color = mixColor(color, shadow, shadowMix);
      return color;
    }

    function getLayeredPreviewDataUrl() {
      if(!state.terrainData) return null;
      const previewKey = JSON.stringify({
        terrainVersion: state.terrainVersion,
        wMm: state.wMm,
        hMm: state.hMm,
        contourDensity: state.contour.density,
        contourWidth: state.contour.width,
        scheme: state.png.scheme,
        gradientOpacity: state.png.gradientOpacity,
        gradientShift: state.png.gradientShift,
        gradientScale: state.png.gradientScale,
        reliefStrength: state.png.reliefStrength,
        reliefWarm: state.png.reliefWarm,
        reliefShadow: state.png.reliefShadow,
        waterColor: state.mapFeatures?.waterAreas?.color,
        greenColor: state.mapFeatures?.greenAreas?.color
      });
      if(state.pngPreviewCache?.key === previewKey && state.pngPreviewCache.dataUrl) {
        return state.pngPreviewCache.dataUrl;
      }
      const alpha = Math.round(255 * clamp(toUnitOpacity(state.png.gradientOpacity), 0, 1));
      const ratio = state.hMm / state.wMm;
      const previewEl = $('previewArea');
      const previewW = previewEl?.clientWidth || 0;
      const previewH = previewEl?.clientHeight || 0;
      const base = Math.min(previewW, previewH);
      let target = base ? Math.round(base * 0.4) : 320;
      target = clamp(target, 180, 360);
      let w = target;
      let h = Math.max(1, Math.round(target * ratio));
      if(h > target) {
        h = target;
        w = Math.max(1, Math.round(target / ratio));
      }
      const range = getShapeHeightRange();
      if(!range) return null;
      const boundaries = [range.minNorm, ...getContourLevels(range.minNorm, range.maxNorm), range.maxNorm];
      if(boundaries.length < 2) return null;
      const bandCount = Math.max(2, boundaries.length - 1);
      const bandColors = [];
      for(let i=0; i<boundaries.length - 1; i++) {
        const midNorm = (boundaries[i] + boundaries[i + 1]) / 2;
        const height = state.terrainData.min + midNorm;
        const t = range.maxZ === range.minZ ? 0 : (height - range.minZ) / (range.maxZ - range.minZ);
        bandColors.push(getHypsometricBandColor(t, state.png.scheme, bandCount));
      }
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext('2d');
      const gradientCanvas = document.createElement('canvas');
      gradientCanvas.width = w;
      gradientCanvas.height = h;
      const gradientCtx = gradientCanvas.getContext('2d');
      const imgData = gradientCtx.createImageData(w, h);
      const data = imgData.data;
      const shadeAt = getHillshade();
      for(let y=0; y<h; y++) {
        const ny = h === 1 ? 0 : y / (h - 1);
        for(let x=0; x<w; x++) {
          const nx = w === 1 ? 0 : x / (w - 1);
          const zNorm = getZInterpolated(nx, ny);
          const { color: bandColor } = getSmoothedBandColor(zNorm, boundaries, bandColors);
          const height = state.terrainData.min + zNorm;
          const elevationT = range.maxZ === range.minZ ? 0 : (height - range.minZ) / (range.maxZ - range.minZ);
          const shade = shadeAt(nx, ny);
          const color = applyReliefOverlay(bandColor, shade, elevationT);
          const idx = (y * w + x) * 4;
          data[idx] = color.r;
          data[idx + 1] = color.g;
          data[idx + 2] = color.b;
          data[idx + 3] = alpha;
        }
      }
      gradientCtx.putImageData(imgData, 0, 0);
      ctx.save();
      ctx.globalCompositeOperation = getCanvasBlendMode(state.png.blend);
      ctx.drawImage(gradientCanvas, 0, 0);
      ctx.restore();
      const dataUrl = cv.toDataURL('image/png');
      state.pngPreviewCache = { key: previewKey, dataUrl };
      return dataUrl;
    }

    function projectToSvg(lat, lon) {
      const bbox = state.renderBbox || state.bbox;
      if(!bbox) return [0, 0];
      const { sw, ne } = bbox;
      const x = ((lon - sw.lng) / (ne.lng - sw.lng)) * state.wMm;
      const y = ((latitudeY(lat) - latitudeY(ne.lat)) / (latitudeY(sw.lat) - latitudeY(ne.lat))) * state.hMm;
      return [x, y];
    }

    function pathFromCoords(coords, closePath) {
      if(!coords.length) return '';
      const d = coords.map((pt, idx) => `${idx ? 'L' : 'M'} ${pt[0].toFixed(2)} ${pt[1].toFixed(2)}`).join(' ');
      return closePath ? `${d} Z` : d;
    }

    async function fetchMapFeatures(sw,ne,signal,deadline,previous) {
      const snapshot={rawMapDetail:$('mapDetailSource').value==='raw',wMm:state.wMm,hMm:state.hMm,shape:state.shape,renderBbox:{sw,ne},cityOverview:state.cityOverview,includeBuildings:state.includeBuildings,includeMinorRoads:state.includeMinorRoads,loadLayers:state.loadLayers,mapFeatures:state.mapFeatures,outputMode};
      try{
        const mapDeadline=deadline-PREVIEW_RESERVE_MS;
        const result=await runWorker('map',{state:snapshot,options:{deadline:mapDeadline-3000,endpoints:getMapEndpoints(),previous}},{
          signal,timeoutMs:Math.max(1,mapDeadline-Date.now()),progress:update=>{
            if(update.snapshot){
              state.osmData=update.snapshot.data;state.osmStatus=update.snapshot.status;
              state.osmDataVersion=(state.osmDataVersion||0)+1;
            }
            showGenerationStatus(update);
          }
        });
        state.osmData=result.data;state.osmStatus=result.status;state.osmDataVersion=(state.osmDataVersion||0)+1;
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
          if(inventory?.infillExtensions)$('loadMetrics').textContent+=` Extended blocks toward ${inventory.infillExtensions.toLocaleString()} more occupied sites.`;
          if(inventory?.coveredGroups)$('loadMetrics').textContent+=` ${inventory.coveredGroups.toLocaleString()} other groups already contained modeled roofs.`;
          if(inventory?.unplacedGroups)$('loadMetrics').textContent+=` ${inventory.unplacedGroups.toLocaleString()} groups had no free printable footprint. Select a smaller geographic area to show more individual buildings.`;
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
      }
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
      layers:[{id:'opentopo',type:'raster',source:'opentopo'}]
    };
    maplibregl.setWorkerUrl(mapWorkerUrl);
    const map = new maplibregl.Map({
      container:'map',style:'https://tiles.openfreemap.org/styles/positron',center:DEFAULT_LOCATION.center,zoom:DEFAULT_LOCATION.zoom,
      dragRotate:false,pitchWithRotate:false,touchPitch:false,attributionControl:{compact:true}
    });
    let basemapErrors=0,basemapFallback=false;
    map.on('error',()=>{
      if(basemapFallback||(map.getStyle()?.layers?.length&&++basemapErrors<3))return;
      basemapFallback=true;
      map.setStyle(terrainBasemap);
    });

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
      Object.assign(state,{wMm:width,hMm:height,shape:'rect'});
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
    let lastSearchAt = 0;
    const searchCache = new Map();
    const search = async () => {
      const val = searchInput.value.trim();
      const box = $('suggestionBox');
      if(activeSearch || activeJob || choosingLayers) return;
      if(val.length<3){
        $('searchStatus').textContent='Enter at least three characters, or move the map.';
        return;
      }
      const key=val.toLowerCase(),cached=searchCache.get(key);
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
        const results=cached||await fetchJsonWithTimeout(
          'https://nominatim.openstreetmap.org/search?format=json&q='+encodeURIComponent(val)+'&limit=5',
          {signal:searchJob.signal},8000
        );
        if(disposed || searchJob.signal.aborted || activeJob || choosingLayers || searchInput.value.trim()!==val)return;
        if(!Array.isArray(results))throw new Error('Invalid location response');
        const matches=results.filter(item=>typeof item?.display_name==='string' &&
          Number.isFinite(Number(item.lon)) && Number.isFinite(Number(item.lat)) && item.lon!=null && item.lat!=null);
        cachePut(searchCache,key,matches);
        box.replaceChildren();
        matches.forEach(item=>{
          const button=document.createElement('button');
          button.type='button';button.className='suggestion-item';
          button.textContent=item.display_name.split(',').slice(0,3).join(',');
          button.onclick=()=>{
            // Apply the result immediately so Continue captures a stable frame.
            const [south,north,west,east]=Array.isArray(item.boundingbox)?item.boundingbox.map(Number):[];
            const sane=south>=-85&&north<=85&&west>=-180&&east<=180&&south<north&&west<east;
            if(sane&&state.framePadding){
              fitArea([[west,south],[east,north]]);
            }else map.jumpTo({center:[Number(item.lon),Number(item.lat)],zoom:14});
            updateVf();
            box.style.display='none';searchInput.value=button.textContent;
            $('searchStatus').textContent='';
          };
          box.appendChild(button);
        });
        box.style.display=matches.length?'block':'none';
        $('searchStatus').textContent=matches.length?'Choose a location below.':'No matches. Try a nearby city or move the map.';
      }catch(error){
        if(!disposed && !searchJob.signal.aborted)$('searchStatus').textContent='Search unavailable. You can still move and zoom the map.';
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
      $('suggestionBox').style.display='none';
      $('searchStatus').textContent='';
    }
    $('searchButton').onclick=search;
    searchInput.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();void search();}});
    searchInput.addEventListener('input',clearSearch);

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
      $('previewIntro').textContent=step==='3'?'Choose a file type and download.':outputMode==='3d'?'Check the relief, scale and printable layers.':'Choose a style and check the map.';
      $('toExport').hidden=step==='3';
      $('backToStyle').hidden=step!=='3';
      $('closePreview').hidden=step==='3';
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
      state.theme.background = parsed.startsWith('rgb') ? parsed : e.target.value;
      syncCustomField(parsed, 'bgColorPicker', 'bgColorText', 'bgColorDot');
      applyTheme();
    };
    $('lineColorText').onchange = (e) => {
      const parsed = parseColorInput(e.target.value);
      if(!parsed) return;
      state.theme.line = parsed.startsWith('rgb') ? parsed : e.target.value;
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
      $('buildingMinAreaVal').textContent=state.mapFeatures.buildings.minArea.toFixed(2);buildingCache.data=null;markPreviewDirty();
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
      const stops = getHypsometricStops(scheme);
      const step = 100 / stops.length;
      const segments = stops.map((color, idx) => {
        const start = (idx * step).toFixed(2);
        const end = ((idx + 1) * step).toFixed(2);
        return `${color} ${start}%, ${color} ${end}%`;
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
    function pngPixels() {
      const longMm=Math.max(state.wMm,state.hMm);
      const pixelsPerMm=Number(pngResolution.value)/longMm;
      return {w:Math.round(state.wMm*pixelsPerMm),h:Math.round(state.hMm*pixelsPerMm),dpi:Math.round(pixelsPerMm*25.4)};
    }
    function updatePngResolution(){
      if(!manualPngResolution)pngResolution.value=Math.ceil(Math.max(state.wMm,state.hMm)*300/25.4);
      const {w,h,dpi}=pngPixels();
      $('pngResVal').value=`${dpi} DPI`;
      $('pngResSize').textContent=`${w.toLocaleString()} × ${h.toLocaleString()} px`;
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

    function syncFrameInputs(){
      $('dimW').value=state.wMm;
      $('dimH').value=state.hMm;
      $('dimH').disabled=state.shape!=='rect';
      for(const input of document.querySelectorAll('[data-frame-shape]'))input.checked=input.value===state.shape;
    }
    for(const input of document.querySelectorAll('[data-frame-shape]')){
      input.addEventListener('change',()=>{state.shape=input.value;syncFrameInputs();updateVf();},{signal:lifetime.signal});
    }
    ['dimW','dimH'].forEach(id => $(id).onchange = () => {
      state[id === 'dimW' ? 'wMm' : 'hMm'] = clampDimensionMm($(id).value);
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

    function updateVf() {
      if(disposed) return;
      if(['sq','circle','hex'].includes(state.shape)) { state.hMm = state.wMm; $('dimH').value = state.wMm; }
      if(state.shape === 'din_l') { state.hMm = Math.round(state.wMm / 1.414); $('dimH').value = state.hMm; }
      if(state.shape === 'din_p') { state.wMm=Math.min(state.wMm,Math.floor(MAX_PRINT_MM/1.414)); $('dimW').value=state.wMm; state.hMm = Math.round(state.wMm * 1.414); $('dimH').value = state.hMm; }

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
      $('vfHole').setAttribute('d', d); $('vfOutline').setAttribute('d', d);
      $('vfBadge').style.left = cx+'px';
      $('vfBadge').style.top = (cy+hh)+'px';
      $('vfBadge').innerText = `${state.wMm} × ${state.hMm} mm`;
      const sw = map.unproject([cx - hw, cy + hh]);
      const ne = map.unproject([cx + hw, cy - hh]);
      state.bbox = { sw: { lat: sw.lat, lng: sw.lng }, ne: { lat: ne.lat, lng: ne.lng } };
      if(state.terrainData) {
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
      const update=typeof value==='string'?{detail:value}:value;
      const phase=update.phase||(/map|building|road|water/i.test(update.detail)?'map':'terrain');
      $('generationPanel').dataset.state=update.state||'loading';
      $('generationTitle').textContent=update.title||(phase==='terrain'?'Loading elevation':phase==='map'?'Loading map layers':'Preparing preview');
      workspaceStatus.update('area',{...update,title:$('generationTitle').textContent,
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
        el.classList.toggle('active',index===current&&update.state!=='success');
        el.classList.toggle('done',index<current||update.state==='success');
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
    const canvasPreview=createCanvasPreview($('previewArea'),{onStart:()=>{if(outputMode==='2d')workspaceStatus.update('preview',{title:'Generating 2D preview',detail:'Drawing the selected layers…',cancel:()=>{canvasPreview.cancel();workspaceStatus.clear('preview');}});},onReady:()=>{syncPreviewZoom();workspaceStatus.update('preview',{state:'success',title:'2D preview ready',detail:'Drag to move, scroll to zoom, or continue to Export.',percent:100});},onError:error=>{workspaceStatus.update('preview',{state:'error',title:'Preview failed',detail:error.message});$('previewLoadStatus').hidden=false;$('previewLoadStatus').textContent=error.message;}});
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
        if(!['2d','3d'].includes(mode)||!layers||!['rect','din_l','din_p','sq','circle','hex'].includes(frame?.shape)||
            ![frame.wMm,frame.hMm].every(mm=>Number.isFinite(mm)&&mm>=50&&mm<=MAX_PRINT_MM))return;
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
      const request={mode:draftMode,layers,bounds:structuredClone(setupBounds),frame:{wMm:state.wMm,hMm:state.hMm,shape:state.shape}};
      void generateArea(request);
    };
    $('changeOutput').onclick=()=>chooseOutput(true,'layers');
    $('retryGeneration').onclick=$('retryPreviewGeneration').onclick=()=>{if(lastRequest)void generateArea(lastRequest);};
    async function generateArea(request) {
      if(activeJob || exportBusy || disposed) return;
      lastRequest=request;
      const {mode,layers,bounds,frame,retryLayers}=request;
      const previousStep=retryLayers?workspaceStep:'2';
      let stage='frame';
      recordPendingLoad(request,stage);
      const deadline=Date.now()+mapLoadAllowance(mode,layers);
      clearSearch();
      const controller = new AbortController();
      activeJob = controller;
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
        const cityOverview=areaPlan(bounds).large;
        const detail=detailPlan(bounds,frame.wMm,frame.hMm,cityOverview,mode);
        const {rows,cols}=detail;
        stage='terrain';
        recordPendingLoad(request,stage);
        showGenerationStatus({phase:'terrain',title:'Loading elevation',detail:layers.terrain?'Connecting to the primary terrain source…':'Preparing a flat base…'});
        const wantsTerrain=layers.terrain;
        const key = `${bboxKey(bounds.sw, bounds.ne)}:${wantsTerrain?cols+'x'+rows:'flat'}`;
        let terrainNotice='';
        let terrain=terrainCache.get(key);
        if(!terrain){
          const flat=source=>normalizeTerrain([0,0,0,0],2,2,source);
          try{
            terrain=!wantsTerrain?flat('Flat base · elevation not requested'):await runWorker('terrain',{...bounds,rows,cols},{
              signal:controller.signal,timeoutMs:Math.min(85000,deadline-Date.now()-10000),
              progress:value=>{if(!disposed)showGenerationStatus(terrainProgress(value));}
            });
          }catch(error){
            if(controller.signal.aborted||!requestedStages({loadLayers:layers}).length)throw error;
            terrain=flat('Flat base · elevation unavailable');
            terrainNotice=`Elevation failed. Using a flat base. ${errorDetail(error)} Use Layers and load again to retry elevation.`;
          }
        }
        if(controller.signal.aborted || disposed) throw new DOMException('Cancelled', 'AbortError');
        if(!terrainNotice)cacheTerrain(key,terrain);
        Object.assign(state,frame,{renderBbox:bounds,cityOverview});
        outputMode=mode;
        previewScale=1;cameraZoom=1;previewPan={x:0,y:0};
        if(!retryLayers){
          state.loadLayers=layers;
          state.includeBuildings=layers.buildings;
          state.includeMinorRoads=layers.roads&&layers.minorRoads;
          for(const [layer,key] of [['water','waterAreas'],['green','greenAreas'],['rivers','rivers'],['roads','roads'],['buildings','buildings'],['labels','labels']]){
            state.mapFeatures[key].enabled=layers[layer];
          }
          state.contour.enabled=wantsTerrain;
          state.mapFeatures.buildings.minArea=detail.minArea;
          modelWorkflow.configureArea({...detail,overview:cityOverview,buildingsAvailable:layers.buildings,loadLayers:layers});
          syncUiFromState();
        }
        state.terrainData = terrain;
        $('terrainSource').classList.remove('warning');
        $('retryMapLayers').hidden=true;
        $('loadMetrics').textContent='Loading map details…';
        $('terrainSource').textContent=terrain.source;
        state.terrainVersion++;
        state.pngPreviewCache = {key:null,dataUrl:null};
        state.osmData=savedLayers?.data??{buildings:[],waterAreas:[],greenAreas:[],waterLines:[],roadLines:[],labels:[]};
        state.osmStatus={...savedLayers?.status,loaded:!!savedLayers?.status.loaded,error:null,completed:savedLayers?.status.completed??[]};
        state.osmDataVersion=(state.osmDataVersion||0)+1;
        lastFrame={wMm:state.wMm,hMm:state.hMm,shape:state.shape};
        stage='preview';
        recordPendingLoad(request,stage);
        modelWorkflow.invalidate();setStep(previousStep);openPreview(deadline);
        stage='map';
        recordPendingLoad(request,stage);
        overlayController=new AbortController();
        showGenerationStatus({phase:'map',title:'Loading map layers',detail:'The base is ready. Loading the selected layers…'});
        const mapSignal=AbortSignal.any([controller.signal,overlayController.signal]);
        const mapComplete = await fetchMapFeatures(bounds.sw, bounds.ne, mapSignal,deadline,savedLayers);
        const exportCurrent=overlayController.signal.reason==='export-current';
        if(controller.signal.aborted || disposed) throw new DOMException('Cancelled', 'AbortError');
        const mapUsable=state.osmStatus.loaded;
        const wantsDetailRetry=state.osmStatus.retryBuildingDetails||state.osmStatus.retryLandmarks;
        const accessDenied=state.osmStatus.accessDenied||[];
        state.osmStatus.ignored = !mapUsable;
        outputMode=mode;modelWorkflow.invalidate();
        stage='preview';
        recordPendingLoad(request,stage);
        showGenerationStatus({phase:'render',title:'Preparing preview',detail:outputMode==='3d'?'Opening the 3D workspace…':'Rendering the 2D artwork…'});
        if(outputMode==='2d')renderSVG();
        setStep(exportCurrent?'3':previousStep);
        const withNotices=!mapComplete||terrainNotice||wantsDetailRetry||accessDenied.length;
        showGenerationStatus({phase:'render',percent:100,state:withNotices?'warning':'success',title:withNotices?(mapUsable?'Area ready with notices':'Terrain ready with missing layers'):'Area ready',detail:(terrainNotice||terrain.source)+(mapComplete?(wantsDetailRetry?' · Some building or landmark details can be retried.':' · Map layers loaded.'):mapUsable?` · Loaded layers remain available. ${state.osmStatus.error}`:' · Map overlays unavailable; terrain-only work remains available.')});
        $('retryGeneration').hidden=mapUsable;
        lastFrame={wMm:state.wMm,hMm:state.hMm,shape:state.shape};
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
        if($('modal').classList.contains('open')&&outputMode==='3d'&&workspaceStep!=='3')modelWorkflow.open(deadline);
      } catch(error) {
        if(!disposed)showGenerationError(error,stage);
      } finally {
        overlayController=null;
        activeJob = null;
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
    let contourCache = {key:null, groups:[]};
    let buildingCache={data:null,key:null,buildings:[],stats:{original:0,shown:0,omitted:0,simplified:0}};
    function visibleBuildings() {
      const style=state.mapFeatures.buildings,key=[state.wMm,state.hMm,state.shape,style.minArea,style.maxCount].join(':');
      if(buildingCache.data!==state.osmData||buildingCache.key!==key) {
        const prepared=prepareBuildingLod(clipBuildings((state.osmData?.buildings||[]).filter(b=>!b.part || b.outline),getClipPolygon()),{minArea:style.minArea,tolerance:.06,maxBuildings:style.maxCount});
        buildingCache={data:state.osmData,key,...prepared};
      }
      return buildingCache.buildings;
    }
    function contourGroups() {
      if (!state.contour.enabled || !state.terrainData?.delta) return [];
      const {wMm, hMm} = state;
      const key = [state.terrainVersion,wMm,hMm,state.shape,state.contour.density,state.contour.smooth].join(':');
      if(contourCache.key !== key) {
        const clip = getClipPolygon();
        const groups = getContourLevels().map(level =>
          buildPolylines(getContourSegments(level,wMm,hMm)).flatMap(line =>
            clipPolylineToPolygon(smoothPolyline(line,state.contour.smooth),clip)
          )
        );
        contourCache = {key,groups};
      }
      return contourCache.groups;
    }
    function buildSvgMarkup({ includeBackground = true, includeGradient = true, includeFrame = true, vectorExport = false } = {}) {
      const {wMm, hMm} = state;
      const clip = vectorExport ? getClipPolygon() : null;
      const gradient = includeGradient && state.png.layered && state.terrainData ? getLayeredPreviewDataUrl() : null;
      const areaPaths = records => (clip ? clipBuildings(records,clip) : records).map(buildingPath);
      const linePaths = record => {
        const points = roadPoints(record);
        return (clip ? clipPolylineToPolygon(points,clip) : [points]).map(points=>pathFromCoords(points,false)).filter(Boolean);
      };
      let svg = `<svg id="prevSvg" width="${wMm}mm" height="${hMm}mm" viewBox="0 0 ${wMm} ${hMm}" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape">`;
      svg+='<desc>Topomapper. Map data © OpenStreetMap contributors.'+(state.osmStatus?.source?.includes('OpenFreeMap')?' Generalized city geometry © OpenMapTiles, served by OpenFreeMap.':state.osmStatus?.source?.includes('VersaTiles')?' Vector tiles served by VersaTiles.':'')+'</desc>';
      const clipPathD = getShapePathD();
      const clippedMarkup = !vectorExport || includeBackground || gradient;
      if(clippedMarkup) svg += `<defs><clipPath id="shapeClip"><path d="${clipPathD}"/></clipPath></defs><g clip-path="url(#shapeClip)">`;
      if(includeBackground) svg += `<path id="previewBackground" d="${clipPathD}" fill="${state.theme.background}"/>`;
      if(gradient) svg += `<image xlink:href="${gradient}" x="0" y="0" width="${wMm}" height="${hMm}" preserveAspectRatio="none"${updateBlendStyle(state.png.blend || 'normal')} />`;
      if(vectorExport && clippedMarkup) svg += `</g>`;

      const layers = {
        buildings: () => {
          const style=state.mapFeatures.buildings;
          if(!style.enabled) return '';
          return `<g id="buildings" inkscape:groupmode="layer" inkscape:label="Buildings" fill="${style.filled?style.color:'none'}" stroke="${style.width>0?style.outline:'none'}" stroke-width="${style.width}" opacity="${toUnitOpacity(style.opacity)}" fill-rule="evenodd" stroke-linejoin="miter">`+
            visibleBuildings().map(building=>`<path d="${buildingPath(building)}"/>`).join('')+'</g>';
        },
        green: () => {
          if(!state.osmData || !state.mapFeatures.greenAreas.enabled || !state.osmData.greenAreas.length) return '';
          let out = `<g id="greenAreas" inkscape:groupmode="layer" inkscape:label="Green areas" fill-rule="evenodd" fill="${state.mapFeatures.greenAreas.color}" fill-opacity="${toUnitOpacity(state.mapFeatures.greenAreas.opacity)}">`;
          areaPaths(state.osmData.greenAreas).forEach((d) => {
            if(d) out += `<path d="${d}"/>`;
          });
          return out + `</g>`;
        },
        water: () => {
          if(!state.osmData || !state.mapFeatures.waterAreas.enabled || !state.osmData.waterAreas.length) return '';
          let out = `<g id="waterAreas" inkscape:groupmode="layer" inkscape:label="Water" fill-rule="evenodd" fill="${state.mapFeatures.waterAreas.color}" fill-opacity="${toUnitOpacity(state.mapFeatures.waterAreas.opacity)}">`;
          areaPaths(waterDrawingOutlines(state.osmData.waterAreas)).forEach((d) => {
            if(d) out += `<path d="${d}"/>`;
          });
          return out + `</g>`;
        },
        rivers: () => {
          if(!state.osmData || !state.mapFeatures.rivers.enabled || !state.osmData.waterLines.length) return '';
          let out = `<g id="rivers" inkscape:groupmode="layer" inkscape:label="Rivers" stroke="${state.mapFeatures.rivers.color}" stroke-width="${state.mapFeatures.rivers.width}" stroke-opacity="${toUnitOpacity(state.mapFeatures.rivers.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
          for(const line of state.osmData.waterLines) for(const d of linePaths(line)) out += `<path d="${d}"/>`;
          return out + `</g>`;
        },
        roads: () => {
          if(!state.osmData || !state.mapFeatures.roads.enabled || !state.osmData.roadLines.length) return '';
          let out = `<g id="roads" inkscape:groupmode="layer" inkscape:label="Roads" stroke="${state.mapFeatures.roads.color}" stroke-opacity="${toUnitOpacity(state.mapFeatures.roads.opacity)}" fill="none" stroke-linecap="round" stroke-linejoin="round">`;
          for(const line of state.osmData.roadLines) for(const d of linePaths(line)) {
            out += `<path d="${d}" stroke-width="${(state.mapFeatures.roads.width*(line.scale||1)).toFixed(3)}"/>`;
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
          contourGroups().forEach((paths,index) => {
            const lineWidth = state.contour.width * (emphasisEvery > 0 && (index+1)%emphasisEvery === 0 ? 2 : 1);
            paths.forEach(path => {
              const d=path.map((pt,i)=>`${i?'L':'M'} ${pt[0].toFixed(2)} ${pt[1].toFixed(2)}`).join(' ');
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
          state.osmData.labels.forEach((place) => {
            const [x, y] = projectToSvg(place.lat, place.lon);
            if(vectorExport && !labelInFrame(x,y)) return;
            const size = getLabelSize(place);
            const stroke = haloEnabled ? ` stroke="${haloColor}" stroke-width="0.6"` : ' stroke="none" stroke-width="0"';
            out += `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" font-size="${size.toFixed(2)}"${stroke}>${escapeXml(place.name)}</text>`;
          });
          return out + `</g>`;
        }
      };

      const artwork = state.layerOrder.slice().reverse().map(key=>layers[key]?.() ?? '').join('');
      if(vectorExport && !includeFrame && !includeBackground && !gradient && !/<(?:path|text)\b/.test(artwork)) {
        throw new Error('No visible features to export.');
      }
      svg += artwork;

      if(!vectorExport) svg += `</g>`;
      if(includeFrame) {
        svg += `<path id="frameOutline" d="${clipPathD}" fill="none" stroke="#6b7280" stroke-width="0.2" />`;
      }
      svg += `</svg>`;
      return svg;
    }

    function labelInFrame(x,y) {
      return x>=0 && y>=0 && x<=state.wMm && y<=state.hMm && isInShape(x,y);
    }

    function renderSVG() {
      if(disposed) return;
      const svg = buildSvgMarkup({ includeBackground: true, includeGradient: true, includeFrame: true });
      canvasPreview.set(svg);
      syncPreviewZoom();
      const buildings=visibleBuildings();
      const stats=buildingCache.stats;
      $('buildingCount').textContent=state.osmStatus.loaded ? `${buildings.length.toLocaleString()} shown${stats.omitted?` · ${stats.omitted.toLocaleString()} tiny/dense footprints omitted`:''}${stats.simplified?` · ${stats.simplified.toLocaleString()} vertices simplified`:''} · ${buildings.filter(b=>b.height.estimated).length.toLocaleString()} estimated heights` : 'Building data unavailable. Regenerate to retry.';
      updatePngRangeInfo();
      state.previewDirty = false;
      updateAutoPreviewButton();
    }

    $('btnSVG').onclick = async()=>runExportFlow('SVG',async onSave=>{
      const svg=buildSvgMarkup({includeBackground:$('svgBackground').checked,includeFrame:$('vectorFrame').checked,vectorExport:true});
      await onSave();save(new Blob([svg],{type:'image/svg+xml'}),'Topomapper.svg');
    });

    $('btnDXF').onclick = async () => {
      await runExportFlow('DXF', async (onSave) => {
        const {createMapDrawing} = await import('./dxf.js');
        const {writePolyline, writeText, serialize,hasGeometry} = createMapDrawing(state.hMm);
        const clipPoly = getClipPolygon();
        if(polygonArea(clipPoly) < 0) clipPoly.reverse();
        for (const paths of contourGroups()) {
          for (const path of paths) writePolyline('CONTOURS', path, state.contour.color);
        }
        if(state.osmData) {
          if(state.mapFeatures.buildings.enabled) visibleBuildings().forEach(building=>building.polygons.forEach(polygon=>polygon.forEach(ring=>writePolyline('BUILDINGS',ring,state.mapFeatures.buildings.outline,true))));
          if(state.mapFeatures.greenAreas.enabled) {
            clipBuildings(state.osmData.greenAreas,clipPoly).forEach(area=>area.polygons.forEach(polygon=>polygon.forEach(ring=>writePolyline('GREEN_AREAS',ring,state.mapFeatures.greenAreas.color,true))));
          }
          if(state.mapFeatures.waterAreas.enabled) {
            clipBuildings(waterDrawingOutlines(state.osmData.waterAreas),clipPoly).forEach(area=>area.polygons.forEach(polygon=>polygon.forEach(ring=>writePolyline('WATER_AREAS',ring,state.mapFeatures.waterAreas.color,true))));
          }
          if(state.mapFeatures.rivers.enabled) {
            state.osmData.waterLines.forEach(line => {
              clipPolylineToPolygon(roadPoints(line), clipPoly).forEach(seg => writePolyline('RIVERS', seg, state.mapFeatures.rivers.color, false));
            });
          }
          if(state.mapFeatures.roads.enabled) {
            state.osmData.roadLines.forEach(line => {
              clipPolylineToPolygon(roadPoints(line), clipPoly).forEach(seg => writePolyline(`ROADS_${String(line.roadClass||'road').toUpperCase()}`, seg, state.mapFeatures.roads.color, false));
            });
          }
          if(state.mapFeatures.labels.enabled && state.osmData.labels?.length) {
            state.osmData.labels.forEach((place) => {
              const [x, y] = projectToSvg(place.lat, place.lon);
              if(!labelInFrame(x,y)) return;
              writeText('LABELS', place.name, x, y, getLabelSize(place), state.mapFeatures.labels.color);
            });
          }
        }
        const frameOnly=!hasGeometry();
        if($('vectorFrame').checked)writePolyline('FRAME',clipPoly,'#6B7280',true);
        else if(frameOnly)throw new Error('No visible features to export.');
        const dxf = serialize();
        if(onSave) await onSave();
        save(new Blob([dxf], {type:'application/dxf'}), 'Topomapper.dxf');
        if(frameOnly)return 'This DXF contains only the frame. Enable contours or a loaded vector layer in 2D Preview. Choose PNG or shaded SVG for raster relief.';
      });
    };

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

    function buildHeightMap(w, h) {
      const T = state.terrainData;
      if(!T) return null;
      const cols = T.cols;
      const rows = T.rows;
      if(cols < 2 || rows < 2) {
        const fallback = T.h[0] ?? 0;
        return new Float32Array(w * h).fill(fallback);
      }
      const maxCol = Math.max(0, cols - 2);
      const maxRow = Math.max(0, rows - 2);
      const colIndex = new Int32Array(w);
      const colT = new Float32Array(w);
      for(let x=0; x<w; x++) {
        const nx = w === 1 ? 0 : x / (w - 1);
        const cFloat = nx * (cols - 1);
        const c0 = Math.min(maxCol, Math.max(0, Math.floor(cFloat)));
        colIndex[x] = c0;
        colT[x] = cFloat - c0;
      }
      const rowIndex = new Int32Array(h);
      const rowT = new Float32Array(h);
      for(let y=0; y<h; y++) {
        const ny = h === 1 ? 0 : y / (h - 1);
        const rFloat = ny * (rows - 1);
        const r0 = Math.min(maxRow, Math.max(0, Math.floor(rFloat)));
        rowIndex[y] = r0;
        rowT[y] = rFloat - r0;
      }
      const heightMap = new Float32Array(w * h);
      for(let y=0; y<h; y++) {
        const r0 = rowIndex[y];
        const r1 = r0 + 1;
        const ty = rowT[y];
        const rowOffset0 = r0 * cols;
        const rowOffset1 = r1 * cols;
        for(let x=0; x<w; x++) {
          const c0 = colIndex[x];
          const c1 = c0 + 1;
          const tx = colT[x];
          const h00 = T.h[rowOffset0 + c0];
          const h01 = T.h[rowOffset0 + c1];
          const h10 = T.h[rowOffset1 + c0];
          const h11 = T.h[rowOffset1 + c1];
          const top = h00 * (1 - tx) + h01 * tx;
          const bottom = h10 * (1 - tx) + h11 * tx;
          heightMap[y * w + x] = top * (1 - ty) + bottom * ty;
        }
      }
      return heightMap;
    }

    const buildLayeredGradientCanvas = (w, h, alpha) => {
      if(!state.terrainData) return { canvas: null, error: 'data' };
      if(alpha <= 0) return { canvas: null, error: null };
      const range = getShapeHeightRange();
      if(!range) return { canvas: null, error: 'data' };
      const boundaries = [range.minNorm, ...getContourLevels(range.minNorm, range.maxNorm), range.maxNorm];
      if(boundaries.length < 2) return { canvas: null, error: 'range' };
      const bandCount = Math.max(2, boundaries.length - 1);
      const bandColors = [];
      for(let i=0; i<boundaries.length - 1; i++) {
        const midNorm = (boundaries[i] + boundaries[i + 1]) / 2;
        const height = state.terrainData.min + midNorm;
        const t = range.maxZ === range.minZ ? 0 : (height - range.minZ) / (range.maxZ - range.minZ);
        bandColors.push(getHypsometricBandColor(t, state.png.scheme, bandCount));
      }

      const heightMap = buildHeightMap(w, h);
      if(!heightMap) return { canvas: null, error: 'data' };
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext('2d');
      const imgData = ctx.createImageData(w, h);
      const data = imgData.data;
      const stepX = w > 1 ? 1 / (w - 1) : 0;
      const stepY = h > 1 ? 1 / (h - 1) : 0;
      const shadeAt = getHillshade();
      for(let y=0; y<h; y++) {
        const rowOffset = y * w;
        for(let x=0; x<w; x++) {
          const idx = rowOffset + x;
          const zNorm = heightMap[idx];
          const { color: bandColor } = getSmoothedBandColor(zNorm, boundaries, bandColors);
          const height = state.terrainData.min + zNorm;
          const elevationT = range.maxZ === range.minZ ? 0 : (height - range.minZ) / (range.maxZ - range.minZ);
          const shade = shadeAt(x*stepX,y*stepY);
          const color = applyReliefOverlay(bandColor, shade, elevationT);
          const pixel = idx * 4;
          data[pixel] = color.r;
          data[pixel + 1] = color.g;
          data[pixel + 2] = color.b;
          data[pixel + 3] = alpha;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return { canvas: cv, error: null };
    };

    async function exportLayeredPng(onSave) {
      if(!state.terrainData) {
        throw new Error('Generate terrain before exporting.');
      }
      const {w,h}=pngPixels();
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = state.theme.background;
      ctx.fillRect(0, 0, w, h);

      const maxEdge = Math.max(w, h);
      const targetEdge = Math.min(maxEdge, 1600);
      const scale = maxEdge > 0 ? targetEdge / maxEdge : 1;
      const gradW = Math.max(1, Math.round(w * scale));
      const gradH = Math.max(1, Math.round(h * scale));
      const alpha = Math.round(255 * clamp(toUnitOpacity(state.png.gradientOpacity), 0, 1));
      const gradientResult = buildLayeredGradientCanvas(gradW, gradH, alpha);
      if(gradientResult.error === 'data') {
        throw new Error('Elevation data missing.');
      }
      if(gradientResult.error === 'range') {
        throw new Error('Contour range too small for height band export.');
      }
      if(gradientResult.canvas) {
        ctx.save();
        clipCanvasToShape(ctx, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.globalCompositeOperation = getCanvasBlendMode(state.png.blend);
        ctx.drawImage(gradientResult.canvas, 0, 0, w, h);
        ctx.restore();
      }

      const overlaySvg = buildSvgMarkup({ includeBackground: false, includeGradient: false, includeFrame: false });
      await drawSvgOnCanvas(ctx,overlaySvg,w,h);
      const file=await pngPrintSize(await encodePng(cv),w,h,state.wMm,state.hMm);
      if(onSave)await onSave();
      save(file,'Topomapper_Layered.png');
    }

    const exportSvgPng = async (onSave) => {
      const {w,h}=pngPixels();
      const s = buildSvgMarkup({ includeBackground: true, includeGradient: true, includeFrame: false });
      const cv=document.createElement('canvas');
      cv.width=w;cv.height=h;
      const ctx=cv.getContext('2d');
      ctx.fillStyle=state.theme.background;
      ctx.fillRect(0,0,w,h);
      clipCanvasToShape(ctx,w,h);
      await drawSvgOnCanvas(ctx,s,w,h);
      const file=await pngPrintSize(await encodePng(cv),w,h,state.wMm,state.hMm);
      if(onSave)await onSave();
      save(file,'Topomapper.png');
    };

    $('btnPNG').onclick = async () => {
      if(state.png.layered) {
        if(!state.terrainData) {
          await runExportFlow('PNG',async()=>{throw new Error('Generate an area before exporting a layered PNG.');});
          return;
        }
        await runExportFlow('PNG', exportLayeredPng);
        return;
      }
      await runExportFlow('PNG', exportSvgPng);
    };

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
        chooseOutput(previewing||(!choosingLayers&&target==='layers'&&!!state.terrainData),target);return;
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
      if(choosingLayers)return;
      if(!$('modal').classList.contains('open')) return;
      if(event.key === 'Escape' && !workspaceStatus.busy()) closePreview();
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
