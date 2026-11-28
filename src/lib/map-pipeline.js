import {addNYCHeights,useNYCHeights,NYC_SOURCE} from './nyc-buildings.js';
import {regionalEndpoint} from './map-providers.js';
import {batchProgress} from './operation-status.js';
import {emptyMapData,buildOverpassQuery,parseMapStage} from './map-parser.js';
import {MAP_PROVIDERS,requestMapData,isCompleteMapResponse} from './map-service.js';
import {mapFailure} from './data-budget.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {createMapTileSession,loadMapTiles} from './map-tiles.js';
import {MIN_DETAIL_MM,MAX_MODEL_LINE_POINTS,focusArea,printPointBudget,detailPlan,splitArea} from './area-plan.js';
import {selectionPolicy} from './selection-policy.js';
import {applyMapPointBudget,countMapPoints} from './map-lod.js';
import {loadCityTiles,stitchTileWater,vectorTilePlan} from './city-tiles.js';
import {printDetail} from './print-detail.js';
import {limitCityFootprints,mergeBuildingFootprints,prepareBuildingLod} from './buildings.js';
import {buildUrbanBlocks} from './urban-blocks.js';
import {requestedStages,filterSelectedLayers,selectedLayers,incompleteMapLayers} from './layer-selection.js';

const layerFields={water:'waterAreas',green:'greenAreas',labels:'labels',rivers:'waterLines',roads:'roadLines',buildings:'buildings'};

export async function loadMapLayers(state,{deadline=Date.now()+270000,endpoints,progress=()=>{},request=requestMapData,cityLoader=loadCityTiles,roofLoader=addNYCHeights,landmarkLoader,exactBuildingLoader,previous=null}={}){
  let data=previous?.data??emptyMapData(),points=previous?.status.pointStats??null;
  const completed=[...(previous?.status.completed??[])];
  const initialCount=completed.length;
  const rawTilePlans={...previous?.status.rawTilePlans};
  const overlayCoverage={...previous?.status.overlayCoverage};
  const errors=[],timings=[],budget={bytes:0,maxBytes:24*1024*1024};
  const detailBudget={bytes:0,maxBytes:6*1024*1024};
  const exactBuildingBudget={bytes:0,maxBytes:3*1024*1024};
  const landmarkBudget={bytes:0,maxBytes:16*1024*1024};
  const accessDenied=new Set();
  const sourceHealth=new Map();
  // Within this retry, visit each outstanding building tile at most once.
  let buildingRetries=previous?.status.buildingCoverage?.missing?.slice()??[];
  let landmarkNotice=previous?.status.landmarkNotice,landmarkWork,detailWork;
  let buildingDetailNotice=previous?.status.buildingDetailNotice;
  let retryBuildingDetails=!!previous?.status.retryBuildingDetails,retryLandmarks=!!previous?.status.retryLandmarks;
  const policy=selectionPolicy(state.renderBbox,state.outputMode);
  const maxPoints=printPointBudget(state.wMm,state.hMm,policy.maxMapPoints);
  const detail=printDetail(state);
  const sourceCity=state.cityOverview||detail.generalized;
  let city=null,regionalUrban=null,buildingTiles=0,omittedPolygons=0,urbanBlocks=previous?.status.urbanBlocks??0,coverage=previous?.status.buildingCoverage??null;
  const requested=selectedLayers(state);
  const requestedGroups=requestedStages(state);
  const upgradeOnly=!!(previous && requested.buildings && completed.includes('buildings') && !coverage && (retryBuildingDetails||retryLandmarks));
  const shouldLoadDetails=!upgradeOnly||retryBuildingDetails;
  const shouldLoadLandmarks=!upgradeOnly||retryLandmarks;
  if(previous){
    const pending=new Set(incompleteMapLayers(previous.status,requested));
    const remaining={...requested};
    for(const key of ['water','green','labels','roads','rivers','buildings'])remaining[key]=pending.has(key);
    if(upgradeOnly)remaining.buildings=true;
    state={...state,loadLayers:remaining};
  }
  const selected=selectedLayers(state);
  // Footprint downloads and lengthy building queries must never use the
  // allowance needed by a selected street layer.
  const roadBudget={bytes:0,maxBytes:selected.roads?6*1024*1024:0};
  budget.maxBytes-=roadBudget.maxBytes;
  const labels={water:'water areas',green:'green areas',labels:'place names',areas:[selected.water?'water areas':'',selected.green?'green areas':'',selected.labels?'place names':''].filter(Boolean).join(', '),rivers:'rivers',roads:'roads',buildings:'buildings'};
  let stages=requestedStages(state);
  const individual=stages.flatMap(stage=>stage==='areas'?['water','green','labels'].filter(layer=>selected[layer]):[stage]);
  let tileError=null;
  const sources=new Set(previous?.status.source && (initialCount||coverage||previous.status.loaded) ? previous.status.source.split(' + ') : []);
  const started=performance.now();
  const status=()=>({loaded:!stages.length||completed.length>0||Object.values(data).some(records=>records.length>0)||!!coverage||!!city?.coverage?.done,buildingCoverage:coverage,overlayCoverage:{...overlayCoverage},rawTilePlans:{...rawTilePlans},urbanBlocks,error:errors.join(' ')||null,completed:[...completed],requested:previous?requestedGroups:stages,tiles:buildingTiles+(city?.tiles||0)+(previous?.status.tiles||0),pointStats:points,source:[...sources].join(' + ')||(!stages.length?'No map layers requested':'OpenStreetMap / Overpass'),bytes:budget.bytes+roadBudget.bytes+detailBudget.bytes+exactBuildingBudget.bytes+landmarkBudget.bytes,landmarkNotice,buildingDetailNotice,retryBuildingDetails,retryLandmarks,accessDenied:[...accessDenied],timings:[...timings]});
  const publish=(stage,detail)=>progress({phase:'map',title:'Loading '+labels[stage],detail});
  function tileReporter(title){
    let last,lastSent=-Infinity;
    return {
      onTileProgress(p){last=p;},
      progress(detail){
        const now=performance.now();
        if(now-lastSent<120 && (!last || last.done!==last.total))return;
        lastSent=now;
        progress({phase:'map',title,detail,...(last?batchProgress(last.done,last.total,last.elapsedMs):{})});
      }
    };
  }
  const bounds=state.renderBbox;
  const perimeter=detailPlan(bounds,state.wMm,state.hMm,state.cityOverview).minPerimeter;
  function queryFor(stage,{sw,ne}) {
    return buildOverpassQuery(state,[sw.lat,sw.lng,ne.lat,ne.lng].join(','),perimeter,stage);
  }
  const publicPool=(endpoints||MAP_PROVIDERS).every(endpoint=>MAP_PROVIDERS.includes(endpoint));
  const regional=regionalEndpoint(bounds);
  // Keep any personal service first and keep the VK endpoint last.
  if(regional && (!endpoints || endpoints.some(e=>MAP_PROVIDERS.includes(e)))){
    const pool=endpoints||MAP_PROVIDERS;
    endpoints=[...pool.filter(e=>!MAP_PROVIDERS.includes(e)),regional,...pool.filter(e=>MAP_PROVIDERS.includes(e))];
  }
  const cacheKey=query=>'osm-v2:'+JSON.stringify(endpoints)+':'+query;
  async function loadQuery(query,signal,report,{budget:allowance=budget,...options}={}) {
    signal?.throwIfAborted();
    const key=cacheKey(query),cached=await cachedBytes(key);
    if(cached && !(cached.byteLength>options.maxBytes)){
      let data;
      try{data=JSON.parse(new TextDecoder().decode(cached));}catch{ /* Retry the source below. */ }
      if(isCompleteMapResponse(data)){report('Reusing saved map details');return data;}
      report('Saved map details are incomplete · downloading a fresh copy');
    }
    if(allowance.bytes>=allowance.maxBytes)throw new Error('Map download budget reached');
    let responseBytes;
    const result=await request(query,{signal,endpoints,budget:allowance,...options,
      onBytes:bytes=>{responseBytes=bytes;},onAccessDenied:host=>accessDenied.add(host),progress:report});
    void cacheBytes(key,responseBytes ?? new TextEncoder().encode(JSON.stringify(result)));
    return result;
  }
  async function fetchStage(stage,signal){
    const allowance=stage==='roads'?roadBudget:budget;
    const load=extent=>loadQuery(queryFor(stage,extent),signal,detail=>publish(stage,detail),{budget:allowance});
    const tileAreaKm2=stage==='buildings'?9:stage==='roads'&&selected.minorRoads?16:36;
    const tiled=async (minSide,oversized=false)=>{
      const session=createMapTileSession(bounds,{tileAreaKm2,minSide});
      const saved=rawTilePlans[stage];
      if(saved){
        // Replay successful leaf queries from the bytes cache before visiting
        // gaps. Keep relations intact and never resubmit a known oversized parent.
        session.pending=[...saved.ready,...saved.pending];
        session.total=session.pending.length;
      }
      if(session.total>64)throw new Error('Detailed map requests would exceed 64 sections. Switch to automatic tiled detail for this frame.');
      try{
        const concurrency=!saved && stages.length===1 && (endpoints??MAP_PROVIDERS).length>1?2:1;
        const elements=await loadMapTiles(session,{signal,request:load,concurrency,maxTiles:64,progress:p=>publish(stage,`${p.done}/${p.total} map sections loaded · ${p.detail}`)});
        delete rawTilePlans[stage];
        return {elements};
      }catch(error){
        if(saved && session.done<saved.ready.length)throw error;
        if(session.done || saved || oversized)rawTilePlans[stage]={ready:session.ready,pending:session.pending};
        if(!session.done)throw error;
        // Coastlines can require ways from multiple sections to determine
        // which side is sea. Publish complete lakes until the coast is known.
        const elements=[...session.elements.values()].filter(el=>stage!=='water'||el.tags?.natural!=='coastline');
        return {elements,partial:true,
          advisory:`${labels[stage]} sections loaded: ${session.done}/${session.total}. ${error.message}. Retry to fill the missing sections.`};
      }
    };
    if(rawTilePlans[stage])return tiled(1);
    if(stage!=='labels' && (state.rawMapDetail?policy.km2>tileAreaKm2:policy.km2>100))return tiled(1);
    try{return {elements:(await load(bounds)).elements};}
    catch(error){
      if(error.splitRecommended===false||!(mapFailure(error)==='size' || (publicPool&&mapFailure(error)==='timeout'))||signal.aborted||allowance.bytes>=allowance.maxBytes)throw error;
      return tiled(2,mapFailure(error)==='size');
    }
  }
  const stageSignal=()=>AbortSignal.timeout(Math.max(1,Math.min(100000,deadline-Date.now())));
  const autoTiles=!state.rawMapDetail;
  const urbanFallback=autoTiles && selected.buildings && sourceCity && state.outputMode==='3d'&&!upgradeOnly;
  const localBuildings=policy.km2<=2 && !sourceCity;
  async function preferredBuildings(signal){
    const is3d=state.outputMode==='3d';
    if(policy.km2>(is3d?2500:250)){
      buildingDetailNotice='This regional frame uses vector coverage. Select a smaller area to add direct OpenStreetMap building details.';
      retryBuildingDetails=false;
      return;
    }
    const bbox=({sw,ne})=>[sw.lat,sw.lng,ne.lat,ne.lng].join(',');
    const count=localBuildings?800:300;
    const region=policy.km2>250;
    const query=buildOverpassQuery(state,bbox(bounds),perimeter,'buildings',{limit:count+1,landmarks:!localBuildings,mappedHeights:!region});
    const report=detail=>publish('buildings',detail);
    const window=AbortSignal.any([signal,AbortSignal.timeout(is3d?(localBuildings?35000:75000):15000)]);
    retryBuildingDetails=true;
    const failures=[];
    async function ask(query,maxBytes,timeoutMs,retryTransient){
      const requestSignal=AbortSignal.any([window,AbortSignal.timeout(timeoutMs)]);
      try{
        const result=await loadQuery(query,requestSignal,report,{budget:detailBudget,maxBytes,firstResponseMs:8500,timeoutMs:retryTransient?30000:18000,retryTransient});
        return result.elements;
      }catch(error){
        failures.push(requestSignal.aborted?'Direct OpenStreetMap request timed out':error.message);
        return [];
      }
    }
    const priority=ask(query,1536*1024,is3d?(localBuildings?35000:60000):15000,is3d);
    const sectionLimit=140;
    // Large-building tags let a whole-city query cover broader quarters
    // without spending most of the response on sub-print-width houses.
    const sectionsToQuery=is3d&&!localBuildings?splitArea(bounds,4).map(section=>focusArea(section,region?72:18)):[];
    if(region)sectionsToQuery.unshift(focusArea(bounds,18));
    const sample=async()=>{
      const elements=[];
      for(const [index,extent] of sectionsToQuery.entries()){
        if(window.aborted||detailBudget.bytes>=detailBudget.maxBytes){
          failures.push('The remaining building sections reached the time or download limit');
          break;
        }
        report(`Checking detailed OpenStreetMap buildings in city section ${index+1} of ${sectionsToQuery.length}`);
        const q=buildOverpassQuery(state,bbox(extent),perimeter,'buildings',{
          limit:sectionLimit,buildingSample:true,largeBuildingTypes:region&&index>0
        });
        elements.push(...await ask(q,768*1024,20000,false));
      }
      return elements;
    };
    const [priorityElements,sections]=await Promise.all([priority,sample()]);
    const parsed=parseMapStage([...new Map([...priorityElements,...sections].map(el=>[`${el.type}/${el.id}`,el])).values()],state,'buildings').buildings;
    const maxBuildings=count+sectionsToQuery.length*sectionLimit;
    const prepared=prepareBuildingLod(parsed,{minArea:localBuildings?0:state.mapFeatures.buildings.minArea,
      minDimension:localBuildings?0:MIN_DETAIL_MM,tolerance:.04,maxBuildings});
    const footprints=limitCityFootprints(prepared.buildings,24000,maxBuildings).map(b=>({...b,detailSource:'osm'}));
    retryBuildingDetails=failures.length>0;
    buildingDetailNotice=failures.length?`Some direct OpenStreetMap building requests failed. ${[...new Set(failures)].slice(0,2).join(' · ')}. Available footprints were kept.`:
      footprints.length?null:'Direct OpenStreetMap found no building footprints at this print detail. Available vector footprints were kept.';
    return {footprints,complete:localBuildings&&!failures.length&&priorityElements.length<=count&&footprints.length===parsed.length};
  }
  const needNative=!sourceCity || selected.buildings || (selected.minorRoads && selected.roads);
  const native=autoTiles && stages.length>0 && needNative && !sourceCity &&
    vectorTilePlan(bounds,{maxZoom:14,native:true,width:state.wMm,height:state.hMm,shape:state.shape}).z===14;
  let neighborhoodTiles=false;
  // Read all requested geographic layers from the same static tiles when full
  // source zoom fits. Large selections retain the smaller overview tile plan.
  const needsDetailedRoads=!sourceCity && selected.roads && selected.minorRoads;
  const overviewStages=stages.filter(stage=>stage!=='buildings' && !(stage==='roads' && needsDetailedRoads));
  const overviewState={...state,loadLayers:{...selected,minorRoads:selected.minorRoads&&!needsDetailedRoads,buildings:false}};
  if (Date.now()<deadline && autoTiles && (stages.some(stage=>stage!=='buildings') && (native || overviewStages.length))) {
    const tileStart=performance.now();
    const signal=stageSignal();
    const loadTiles=neighborhood=>{
      const groups=neighborhood?stages:overviewStages;
      const layers=groups.flatMap(group=>group==='areas'?['water','green','labels'].filter(key=>selected[key]):[group]).filter(key=>key!=='buildings');
      const saved=overlayCoverage[layers[0]];
      const continuation=saved && layers.every(key=>overlayCoverage[key]===saved ||
        JSON.stringify(overlayCoverage[key])===JSON.stringify(saved))?saved:null;
      return cityLoader(neighborhood?state:overviewState,{
        signal,budget,neighborhood,urbanFallback,continuation,sourceHealth,...tileReporter(neighborhood?'Map detail tiles':'City overview tiles')
      });
    };
    try {
      try {
        city=await loadTiles(native);
        neighborhoodTiles=native;
      }catch(error){
        if(!native || !overviewStages.length || mapFailure(error)!=='size' || budget.bytes>=budget.maxBytes || signal.aborted)throw error;
        publish(stages[0],'Full detail exceeds the budget · loading lower-resolution map layers');
        city=await loadTiles(false);
      }
      timings.push({stage:'vector tiles',ms:Math.round(performance.now()-tileStart)});
    } catch(error) {
      timings.push({stage:'vector tiles',ms:Math.round(performance.now()-tileStart),failed:true});
      tileError=error.message;
      publish(stages[0],'Tile source unavailable · switching to map mirrors: '+error.message);
    }
  }
  // Buildings-only selections have no shared overview. Request its bounded
  // built-up areas in parallel with the existing high-detail building stage.
  const urbanWork=urbanFallback&&!city&&Date.now()<deadline&&budget.bytes<budget.maxBytes?
    Promise.resolve().then(()=>cityLoader(overviewState,{signal:AbortSignal.any([stageSignal(),AbortSignal.timeout(9000)]),budget,urbanFallback,
      ...tileReporter('Mapped urban areas')})).catch(()=>null):null;

  // Combine small Overpass selections only when no individual stage is cached.
  let neighborhood=null;
  const batchStages=autoTiles?stages.filter(stage=>stage!=='buildings'):stages;
  if (!previous && !city && !sourceCity && policy.km2<=1 && batchStages.length>=3 && Date.now()<deadline) {
    const hits=await Promise.all(individual.filter(stage=>!autoTiles||stage!=='buildings').map(stage=>cachedBytes(cacheKey(queryFor(stage,bounds)))));
    if (!hits.some(Boolean)) {
      const report=detail=>progress({phase:'map',title:'Loading neighborhood details',detail});
      const signal=AbortSignal.timeout(Math.max(1,Math.min(20000,deadline-Date.now())));
      const queryStart=performance.now();
      try {
        neighborhood=await loadQuery(queryFor(batchStages,bounds),signal,report,{firstResponseMs:6000});
      } catch(error) {
        report(`Combined query unavailable: ${signal.aborted?'time limit reached':error.message}. Trying individual layers.`);
      } finally {
        timings.push({stage:'combined query',ms:Math.round(performance.now()-queryStart),failed:!neighborhood});
      }
    }
  }

  // When the shared sources fail, keep expensive water relations independent of
  // small labels and green areas. Successful individual queries are reusable.
  if(!city && !neighborhood)stages=individual;

  async function enrichBuildings(result,signal){
    if(!autoTiles || !result.incoming.buildings?.length || !useNYCHeights(state) || budget.maxBytes-budget.bytes<1500000 || Date.now()>=deadline)return result;
    try{
      publish('buildings','Checking city roof heights for matching footprints');
      const roofs=await roofLoader(state,result.incoming.buildings,{budget,
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),progress:detail=>publish('buildings',detail)});
      result.incoming.buildings=roofs.buildings;
      if(roofs.count)result.source+=' + '+NYC_SOURCE;
    }catch(error){
      result.advisory='City roof heights unavailable ('+(error.name==='TimeoutError'?'time limit reached':error.message)+'). Existing building heights were kept.';
    }
    return result;
  }

  async function loadStage(stage,signal=stageSignal()) {
    const stageStart=performance.now();
    try {
      let incoming;
      let source='OpenStreetMap / Overpass';
      let partial,advisory;
      if(stage==='buildings' && upgradeOnly){
        return {incoming:{buildings:data.buildings},source:null,stageStart};
      }
      if(stage==='buildings' && autoTiles){
        // A complete local response can replace footprint tiles. City tile
        // batches can be published while direct building requests continue.
        const preferred=localBuildings?await detailWork:null;
        if(preferred?.complete){
          incoming={buildings:preferred.footprints};
        }else{
          const shared=city && neighborhoodTiles && (coverage
            ? city.coverage?.start===coverage.done && city.coverage.signature===coverage.signature
            : !city.coverage?.start);
          let tiles;
          try{
            if(!shared && budget.bytes>=budget.maxBytes)throw new Error('Map download budget reached');
            tiles=shared?city:await cityLoader(state,{signal,budget,cityBuildings:true,continuation:coverage,sourceHealth,
              retryIndices:coverage?.next>=coverage?.total?buildingRetries:undefined,...tileReporter('Building footprint tiles')});
          }catch(error){
            const footprints=(await detailWork)?.footprints??[];
            if(coverage||!footprints.length)throw error;
            return {incoming:{buildings:data.buildings},partial:true,advisory:'Vector footprints unavailable: '+error.message,source:null,stageStart};
          }
          if(coverage?.next>=coverage?.total)buildingRetries=buildingRetries.slice(tiles.coverage?.attempted??buildingRetries.length);
          if(tiles.blocksOnly)regionalUrban=tiles;
          const result={incoming:{buildings:tiles.data.buildings},tileCount:tiles===city?0:tiles.tiles,
            invalidPolygons:tiles===city?0:tiles.omittedPolygons,nextCoverage:tiles.coverage,issues:tiles.issues,
            source:tiles.source,stageStart};
          return coverage?result:await enrichBuildings(result,signal);
        }
      }else if (neighborhood) {
        incoming=parseMapStage(neighborhood.elements,state,stage);
      } else if (city && (neighborhoodTiles || overviewStages.includes(stage))) {
        source=city.source;
        incoming=emptyMapData();
        const keys=stage==='buildings'?['buildings']:stage==='areas'?['waterAreas','greenAreas','labels']:stage==='rivers'?['waterLines']:['roadLines'];
        for (const key of keys) incoming[key]=city.data[key];
      } else {
        publish(stage,'Requesting selected details');
        try{
          const result=await fetchStage(stage,signal);
          publish(stage,'Preparing '+labels[stage]);
          incoming=parseMapStage(result.elements,state,stage);
          ({partial,advisory}=result);
        }catch(error){
          if(stage!=='roads'||!city?.data.roadLines.length)throw error;
          incoming={...emptyMapData(),roadLines:city.data.roadLines};
          source=city.source;
          partial=true;
          advisory='Detailed streets unavailable. Vector street coverage was kept. '+error.message;
        }
      }
      if(stage==='buildings')incoming.buildings=incoming.buildings.map(b=>({...b,detailSource:'osm'}));
      const result={incoming:filterSelectedLayers(incoming,state),source,stageStart,partial,advisory,
        vector:stage!=='buildings'&&!!city&&(neighborhoodTiles||overviewStages.includes(stage))};
      return stage==='buildings'?await enrichBuildings(result,signal):result;
    } catch(error) {
      const message=signal.aborted?'stage time limit reached':error.message;
      return {error:new Error(message),stageStart};
    }
  }

  // Bound both simultaneous requests and completed layers waiting for an earlier one.
  const pending=new Map();
  let next=0,buildingSignal;
  for (const stage of stages) {
    while (pending.size<2 && next<stages.length && Date.now()<deadline) {
      const name=stages[next++];
      const signal=stageSignal();
      if(name==='buildings'){
        buildingSignal=signal;
        if(autoTiles && shouldLoadDetails)detailWork=preferredBuildings(signal);
        if(state.outputMode==='3d' && landmarkLoader && shouldLoadLandmarks){
          retryLandmarks=true;
          const landmarkSignal=AbortSignal.any([signal,AbortSignal.timeout(75000)]);
          const lookup=(query,signal,report,options)=>loadQuery(query,signal,report,{...options,budget:detailBudget});
          landmarkWork=landmarkLoader(state,{lookup,signal:landmarkSignal,budget:landmarkBudget,
            progress:detail=>progress({phase:'map',title:'Loading landmark models',detail})})
            .catch(error=>({models:[],warnings:[`Landmark lookup unavailable: ${error.message}`],retryable:true}));
        }
      }
      pending.set(name,loadStage(name,signal));
    }
    if (!pending.has(stage)) {
      errors.push('Remaining details skipped at the time or download budget.');
      break;
    }
    let work=pending.get(stage);
    pending.delete(stage);
    while(work){
      const {incoming,error,source,advisory,tileCount=0,invalidPolygons=0,nextCoverage,issues,vector,stageStart,partial}=await work;
      work=null;
      const lastDone=coverage?.done??0;
      try {
        if (error) throw error;
        if(stage==='buildings' && upgradeOnly)break;
        const candidate={...emptyMapData(),...incoming};
        // Completed layers have already passed the print budget. Preserve their
        // geometry and allow the incoming layer only the remaining points.
        const base={...data};
        const layers=stage==='areas'?['water','green','labels'].filter(key=>selected[key]):[stage];
        if(partial && !vector && layers.some(layer=>overlayCoverage[layer]))throw new Error(advisory);
        const fields=layers.map(layer=>layerFields[layer]);
        for(const key of fields){
          base[key]=[];
          if(vector && city.coverage?.start){
            // The provider returned only the missing spatial tiles.
            candidate[key]=data[key].concat(candidate[key]);
            if(key==='waterAreas')candidate[key]=stitchTileWater(candidate[key]);
          }
        }
        if(nextCoverage?.start)candidate.buildings=data.buildings.filter(b=>b.detailSource!=='urban').concat(candidate.buildings);
        if(stage==='roads'&&partial&&!rawTilePlans.roads&&data.roadLines.length){
          candidate.roadLines=[...new Map([...data.roadLines,...candidate.roadLines].map(line=>[JSON.stringify(line.points??line),line])).values()];
        }
        const basePoints=countMapPoints(base);
        const printableLines=state.outputMode==='3d'&&(stage==='roads'||stage==='rivers');
        // Leave room for the extra vertices added when 3D lines meet a shaped frame.
        const lineLimit=printableLines?MAX_MODEL_LINE_POINTS-5000-countMapPoints({roadLines:base.roadLines,waterLines:base.waterLines}):Infinity;
        publish(stage,'Simplifying '+labels[stage]+' · checking the remaining data budget');
        const bounded=applyMapPointBudget(candidate,{
          maxPoints:Math.max(0,Math.min(maxPoints-basePoints,lineLimit)),
          minBuildingArea:state.mapFeatures.buildings.minArea,
          maxBuildings:2500,minSize:MIN_DETAIL_MM,fitBuildings:stage==='buildings',
          fitOverlays:printableLines || (sourceCity && !!(vector&&city.coverage))
        });
        const combined={...data};
        for(const key of fields)combined[key]=bounded.data[key];
        if(fields.includes('labels')){
          const ranks={city:1,town:2,village:3,suburb:4,neighbourhood:5,hamlet:6};
          combined.labels=Array.from(new Map(combined.labels.map(label=>[label.name+':'+label.lat+':'+label.lon,label])).values())
            .sort((a,b)=>(ranks[a.place]||9)-(ranks[b.place]||9)).slice(0,36);
        }
        for(const layer of layers){
          if(vector&&city.coverage?.done<city.coverage?.total)overlayCoverage[layer]=city.coverage;
          else if(!partial)delete overlayCoverage[layer];
          if(vector && !overlayCoverage[layer])delete rawTilePlans[layer];
        }
        data=combined;
        points={...bounded.stats,originalPoints:basePoints+bounded.stats.originalPoints,
          points:basePoints+bounded.stats.points,tolerance:Math.max(points?.tolerance??0,bounded.stats.tolerance)};
        source?.split(' + ').forEach(name=>sources.add(name.split(' · ')[0]));
        buildingTiles+=tileCount;
        omittedPolygons+=invalidPolygons;
        if(advisory)errors.push(advisory);
        if(points.omittedOverlays)errors.push(points.omittedOverlays+' smaller map features omitted to fit the point budget.');
        if(points.omittedForBudget)errors.push(points.omittedForBudget+' smaller or lower-priority buildings omitted to fit the point budget.');
        if(stage==='buildings'){
          coverage=nextCoverage?.done<nextCoverage?.total?nextCoverage:null;
          urbanBlocks=0;
          if(issues?.length && coverage)tileError=issues.join(' · ');
        }
        if(stage==='buildings' && coverage){
          const more=coverage.next==null?coverage.done>lastDone:coverage.next<coverage.total||buildingRetries.length>0;
          if(more && !buildingSignal.aborted && budget.bytes<budget.maxBytes && Date.now()<deadline){
            work=loadStage(stage,buildingSignal);
          }
        }else if(vector && city.coverage?.done<city.coverage?.total){
          const {done,total}=city.coverage;
          const notice=`Map overlays cover ${done}/${total} tiles. Retry map layers to fill gaps.`;
          if(!errors.includes(notice))errors.push(notice);
          if(city.issues?.length)tileError=city.issues.join(' · ');
        }else if(!partial)completed.push(stage);
        timings.push({stage,ms:Math.round(performance.now()-stageStart)});
        progress({snapshot:{data,status:status()},phase:'map',title:labels[stage]+' ready',detail:`${points.points.toLocaleString()} retained points · ${(budget.bytes/1048576).toFixed(1)} MB downloaded`});
      }catch(error){
        errors.push(`${labels[stage]}: ${error.message}.`);
        timings.push({stage,ms:Math.round(performance.now()-stageStart),failed:true});
      }
    }
  }
  const exactWork=exactBuildingLoader&&autoTiles&&shouldLoadDetails&&selected.buildings&&
    sourceCity&&state.outputMode==='3d'&&policy.km2<=2500&&!buildingSignal?.aborted&&
    data.buildings.some(b=>b.detailSource!=='osm'&&b.detailSource!=='urban')
    ? exactBuildingLoader(state,data.buildings,{
      signal:AbortSignal.any([buildingSignal??stageSignal(),AbortSignal.timeout(45000)]),budget:exactBuildingBudget,
      lookup:(query,signal,report,options)=>loadQuery(query,signal,report,{...options,budget:exactBuildingBudget}),
      progress:detail=>publish('buildings',detail)
    }).catch(error=>({footprints:[],warning:error.message})):null;
  if(detailWork||exactWork){
    const [detail,exact]=await Promise.all([detailWork,exactWork]);
    if(exact?.warning){
      retryBuildingDetails=true;
      buildingDetailNotice=[buildingDetailNotice,'Some original building references could not be checked. '+exact.warning].filter(Boolean).join(' ');
    }
    const direct=[...(detail?.footprints??[]),...(exact?.footprints??[])];
    if(direct.length){
      if(!retryBuildingDetails)buildingDetailNotice=null;
      const existing=data.buildings.filter(b=>b.detailSource==='osm'||b.landmarkModel);
      const raw=new Map([...existing,...direct].map(b=>[b.id,b]));
      for(const model of existing.filter(b=>b.landmarkModel))raw.set(model.id,model);
      const replacements=mergeBuildingFootprints([...raw.values()],data.buildings.filter(b=>!raw.has(b.id)),state.wMm,state.hMm);
      const available=maxPoints-countMapPoints({...data,buildings:[]});
      data={...data,buildings:limitCityFootprints(replacements,available)};
      if(data.buildings.some(b=>b.detailSource==='osm'))sources.add('OpenStreetMap / Overpass');
      urbanBlocks=data.buildings.filter(b=>b.detailSource==='urban').length;
      points={...points,points:countMapPoints(data)};
      progress({snapshot:{data,status:status()},phase:'map',title:'Detailed OpenStreetMap buildings ready',
        detail:`${data.buildings.filter(b=>b.detailSource==='osm').length.toLocaleString()} direct building footprints kept`});
    }
  }
  if(landmarkWork){
    const {models,warnings,retryable}=await landmarkWork;
    retryLandmarks=!!retryable;
    if(models.length){
      const matches=new Map(data.buildings.map(b=>[b.id,b]));
      const linked=models.map(model=>{
        const original=matches.get(model.id)||model.original;
        return {...original,id:model.id,name:model.name,landmark:true,hide3d:false,
          height:original?.height&&original.height.source!=='fallback'?original.height:{source:'model',metres:model.heightMetres,estimated:false},
          polygons:original?.polygons??model.polygons,
          landmarkModel:{mesh:model.mesh,credit:model.credit}};
      });
      const ids=new Set(linked.map(b=>b.id));
      const outlines=linked.filter(b=>matches.has(b.id)||models.find(model=>model.id===b.id).original);
      const candidates=mergeBuildingFootprints(outlines,data.buildings.filter(b=>!ids.has(b.id)),state.wMm,state.hMm);
      candidates.push(...linked.filter(b=>!outlines.includes(b)));
      const available=maxPoints-countMapPoints({...data,buildings:[]});
      const prepared=prepareBuildingLod(candidates,{minArea:0,tolerance:0,maxBuildings:2500});
      data={...data,buildings:limitCityFootprints(prepared.buildings,available)};
      if(data.buildings.some(b=>b.landmarkModel))sources.add('3D Model Repository');
      if(points)points={...points,points:countMapPoints(data)};
    }
    landmarkNotice=warnings.length?`Some landmark models were unavailable. ${warnings.slice(0,3).join(' · ')}. Available footprints were kept.`:null;
  }
  if(urbanFallback){
    const overview=city??await urbanWork;
    const mapped=overview?.urbanAreas?.length?overview:regionalUrban;
    if(mapped?.urbanAreas?.length){
      const buildings=data.buildings.filter(b=>b.detailSource!=='urban');
      const available=Math.max(0,maxPoints-countMapPoints({...data,buildings:[]}));
      const maxCount=Math.min(240,2500-buildings.filter(b=>b.landmark||b.detailSource==='osm').length);
      const blocks=buildUrbanBlocks(state,mapped.urbanAreas,buildings,{
        waterAreas:[...(mapped.data.waterAreas||[]),...data.waterAreas],
        greenAreas:[...(mapped.protectedParks||[]),...(mapped.data.greenAreas||[]),...data.greenAreas],
        roadLines:mapped.data.roadLines?.length?mapped.data.roadLines:data.roadLines
      },{maxPoints:Math.min(4800,Math.floor(available*.1)),maxCount});
      if(blocks.length){
        const details=limitCityFootprints(buildings,available-countMapPoints({buildings:blocks}),2500-blocks.length);
        data={...data,buildings:details.concat(blocks)};
        urbanBlocks=blocks.length;
        points={...points,points:countMapPoints(data)};
        sources.add(mapped.source.split(' · ')[0]);
      }
    }
    if(regionalUrban&&!data.buildings.length)errors.push('The vector source did not return usable built-up areas for this frame.');
  }
  omittedPolygons+=city?.omittedPolygons??0;
  if(omittedPolygons)errors.push(`${omittedPolygons} invalid map polygons skipped. Other features are available for export.`);
  if(coverage)errors.push(`Buildings cover ${coverage.done}/${coverage.total} tiles. Retry missing tiles or export the current coverage.`);
  if(errors.length && tileError)errors.push('Vector tile sources: '+tileError+'.');
  return {data,status:{...status(),durationMs:Math.round(performance.now()-started)}};
}
