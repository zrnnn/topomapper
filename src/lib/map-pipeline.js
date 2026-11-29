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
import {printDetail,MIN_PRINT_WIDTH_MM,MAX_NEIGHBORHOOD_BLOCKS,MAX_NEIGHBORHOOD_GROUPS} from './print-detail.js';
import {footprintArea,limitCityFootprints,mergeBuildingFootprints,prepareBuildingLod,extraVectorFootprints} from './buildings.js';
import {locationBins,inventoryBlocks,surveyBuildingLocations} from './building-inventory.js';
import {citySkylineQuery,sampleCityBuildings} from './city-building-samples.js';
import {simpleVectorBuilding} from './building-shapes.js';
import {buildUrbanBlocks,removeSurveyedEstimates,clearBlockedGroups,coverageClearance,roadsidePlacement,mappedRoofAt,surveyedPrintBoxes,withoutSurveyedEstimates} from './urban-blocks.js';
import {requestedStages,filterSelectedLayers,selectedLayers,incompleteMapLayers} from './layer-selection.js';

const layerFields={water:'waterAreas',green:'greenAreas',labels:'labels',rivers:'waterLines',roads:'roadLines',buildings:'buildings'};

export async function loadMapLayers(state,{deadline=Date.now()+270000,endpoints,progress=()=>{},request=requestMapData,cityLoader=loadCityTiles,roofLoader=addNYCHeights,landmarkLoader,exactBuildingLoader,buildingInventory=false,previous=null}={}){
  let data=previous?.data??emptyMapData(),points=previous?.status.pointStats??null;
  const completed=[...(previous?.status.completed??[])];
  const initialCount=completed.length;
  const rawTilePlans={...previous?.status.rawTilePlans};
  const overlayCoverage={...previous?.status.overlayCoverage};
  const errors=[],timings=[],budget={bytes:0,maxBytes:24*1024*1024};
  const detailBudget={bytes:0,maxBytes:6*1024*1024};
  const vectorFallbackBudget={bytes:0,maxBytes:8*1024*1024};
  const exactBuildingBudget={bytes:0,maxBytes:3*1024*1024};
  const landmarkQueryBudget={bytes:0,maxBytes:3*1024*1024};
  const landmarkBudget={bytes:0,maxBytes:16*1024*1024};
  const accessDenied=new Set();
  const sourceHealth=new Map();
  // Within this retry, visit each outstanding building tile at most once.
  let buildingRetries=previous?.status.buildingCoverage?.missing?.slice()??[];
  let landmarkNotice=previous?.status.landmarkNotice,landmarkWork,detailWork;
  let landmarkCoverage=previous?.status.landmarkCoverage;
  let directLimit=false;
  const inventoryBudget={bytes:0,maxBytes:32*1024*1024};
  let inventory=previous?.status.buildingInventory,inventoryWork,skylineWork;
  let skylineChecked=previous?.status.skylineChecked??false,skylineNotice;
  const vectorBins=locationBins(state);
  function savedVectorLocations(){
    // A retry may replay the same tile. Keep the denser observation in each
    // overlapping bin; a cache hit must not double neighborhood density.
    const current=new Map((previous?.status.vectorBuildingLocations??[]).map(c=>[c[0],c]));
    for(const c of vectorBins.values())if(!current.has(c[0])||current.get(c[0])[1]<c[1])current.set(c[0],c);
    return [...current.values()];
  }
  let buildingSections=previous?.status.buildingSections;
  let buildingDetailNotice=previous?.status.buildingDetailNotice;
  let retryBuildingDetails=!!previous?.status.retryBuildingDetails,retryLandmarks=!!previous?.status.retryLandmarks;
  const policy=selectionPolicy(state.renderBbox,state.outputMode);
  const totalPoints=printPointBudget(state.wMm,state.hMm,policy.maxMapPoints);
  const detail=printDetail(state);
  const sourceCity=state.cityOverview||detail.generalized;
  let city=null,regionalUrban=null,buildingTiles=0,omittedPolygons=0,urbanBlocks=previous?.status.urbanBlocks??0,coverage=previous?.status.buildingCoverage??null;
  let generalizedVectors=previous?.status.generalizedVectors??false;
  let surveyedTiles=previous?.status.surveyedTiles??[];
  const requested=selectedLayers(state);
  // Footprint simplification must leave room to represent occupied districts,
  // even when roads and individually modeled buildings use their entire share.
  const reserve=buildingInventory && requested.buildings && state.outputMode==='3d' && sourceCity && !state.rawMapDetail
    ?Math.min(MAX_NEIGHBORHOOD_GROUPS*5,Math.floor(totalPoints*.13)):0;
  const maxPoints=totalPoints-reserve;
  const requestedGroups=requestedStages(state);
  const retryRaw=previous && state.rawMapDetail && state.outputMode==='3d' && requested.buildings && retryBuildingDetails;
  const upgradeOnly=!retryRaw && !!(previous && requested.buildings && completed.includes('buildings') && !coverage && (retryBuildingDetails||retryLandmarks));
  const shouldLoadDetails=!upgradeOnly||retryBuildingDetails;
  const shouldLoadLandmarks=!landmarkCoverage||retryLandmarks;
  if(previous){
    const pending=new Set(incompleteMapLayers(previous.status,requested));
    const remaining={...requested};
    for(const key of ['water','green','labels','roads','rivers','buildings'])remaining[key]=pending.has(key);
    if(upgradeOnly||retryRaw)remaining.buildings=true;
    state={...state,loadLayers:remaining};
  }
  const selected=selectedLayers(state);
  if(requested.buildings && previous){
    // Retry with the original vector footprints; then recompute all additions
    // against the new roads, shorelines and detailed buildings.
    data={...data,buildings:data.buildings.filter(b=>b.detailSource!=='census').map(b=>{
      if(!b.mappedPolygons)return b;
      const {mappedPolygons,coverageExtended,...original}=b;
      return {...original,polygons:mappedPolygons,footprint:mappedPolygons.reduce((sum,p)=>sum+footprintArea(p),0)};
    })};
  }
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
  const status=()=>({loaded:!stages.length||completed.length>0||Object.values(data).some(records=>records.length>0)||!!coverage||!!city?.coverage?.done,buildingCoverage:coverage,buildingSections,buildingInventory:previous?.status.buildingInventory,skylineChecked,overlayCoverage:{...overlayCoverage},rawTilePlans:{...rawTilePlans},urbanBlocks,generalizedVectors,surveyedTiles,error:errors.join(' ')||null,completed:[...completed],requested:previous?requestedGroups:stages,tiles:buildingTiles+(city?.tiles||0)+(previous?.status.tiles||0),pointStats:points,source:[...sources].join(' + ')||(!stages.length?'No map layers requested':'OpenStreetMap / Overpass'),bytes:inventoryBudget.bytes+budget.bytes+roadBudget.bytes+detailBudget.bytes+exactBuildingBudget.bytes+vectorFallbackBudget.bytes+landmarkBudget.bytes+landmarkQueryBudget.bytes,landmarkCoverage,landmarkNotice,buildingDetailNotice,retryBuildingDetails,retryLandmarks,accessDenied:[...accessDenied],timings:[...timings]});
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
  const bbox=({sw,ne})=>[sw.lat,sw.lng,ne.lat,ne.lng].join(',');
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
      if(options.decodeBytes){
        try {const value=options.decodeBytes(cached);report('Reusing saved building locations');return value;}
        catch{ /* A failed count check requires a new response. */ }
      }
      let data;
      try{data=JSON.parse(new TextDecoder().decode(cached));}catch{ /* Retry the source below. */ }
      if(isCompleteMapResponse(data)){report('Reusing saved map details');return data;}
      report('Saved map details are incomplete · downloading a fresh copy');
    }
    if(allowance.bytes>=allowance.maxBytes)throw new Error('Map download budget reached');
    let responseBytes;
    const result=await request(query,{signal,endpoints,budget:allowance,...options,
      onBytes:bytes=>{responseBytes=bytes;},onAccessDenied:host=>accessDenied.add(host),progress:report});
    if(responseBytes || !options.decodeBytes)void cacheBytes(key,responseBytes ?? new TextEncoder().encode(JSON.stringify(result)));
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
  let vectorFallback=false;
  const autoTiles=!state.rawMapDetail;
  const urbanFallback=selected.buildings && sourceCity && state.outputMode==='3d'&&!upgradeOnly;
  const localBuildings=policy.km2<=2 && !sourceCity;
  async function loadSkyline(){
    const time=Math.min(22000,deadline-Date.now()-30000);
    if(time>0){
      const signal=AbortSignal.timeout(time);
      try{
        const result=await loadQuery(citySkylineQuery(bounds),
          signal,m=>publish('buildings','Looking for tall buildings · '+m),
          {budget:detailBudget,maxBytes:3*1024*1024,firstResponseMs:20000,timeoutMs:22000,preferLastSuccessful:!regional});
        skylineChecked=true;
        const raw=parseMapStage(result.elements,state,'buildings').buildings;
        retainDirect(prepareBuildingLod(raw,{minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_DETAIL_MM,
          prominent:true}).buildings.map(b=>({...b,detailSource:'osm'})));
      }catch(error){
        skylineNotice=`The dedicated tall-building search could not finish. ${signal.aborted?'Its time allowance expired':error.message}. Available footprints were kept.`;
      }
    }else skylineNotice='The time allowance expired before the dedicated tall-building search.';
  }
  async function cityDistrictBuildings(){
    // The outer wizard reserves time for the preview. Also leave time here
    // for original-reference checks and the vector fallback after sampling.
    const timeLeft=deadline-Date.now()-50000;
    const signal=timeLeft>0?AbortSignal.timeout(Math.min(180000,timeLeft)):AbortSignal.abort();
    const started=performance.now();
    detailBudget.maxBytes=18*1024*1024;
    const pending=new Map();
    let lastSnapshot=started,savedSections=buildingSections;
    const flush=()=>{
      // A worker snapshot must never mark a section complete before the
      // matching footprints are present, even when another layer publishes.
      buildingSections=savedSections;
      if(pending.size)retainDirect([...pending.values()]);
      pending.clear();
      lastSnapshot=performance.now();
    };
    retryBuildingDetails=true;
    savedSections=await sampleCityBuildings({state,perimeter,previous:buildingSections,signal,
      load:(query,signal,report)=>loadQuery(query,signal,report,{budget:detailBudget,maxBytes:3*1024*1024,firstResponseMs:15000,timeoutMs:28000,preferLastSuccessful:!regional,retryTransient:false}),
      report:message=>publish('buildings',message),
      accept(elements,sections){
        const parsed=parseMapStage(elements,state,'buildings').buildings;
        const prepared=prepareBuildingLod(parsed,{minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_DETAIL_MM,tolerance:.04,prominent:true});
        for(const b of prepared.buildings)pending.set(b.id,{...b,detailSource:'osm'});
        savedSections=sections;
        if(pending.size>=200 || performance.now()-lastSnapshot>=12000)flush();
      }});
    directLimit=savedSections.limited;
    retryBuildingDetails=savedSections.checked<savedSections.total;
    buildingDetailNotice=retryBuildingDetails?savedSections.reason+'. Available footprints were kept. Retry OpenStreetMap details to check the remaining sections.':null;
    flush();
    timings.push({stage:'district buildings',ms:Math.round(performance.now()-started)});
    return {footprints:data.buildings.filter(b=>b.detailSource==='osm'),complete:false};
  }
  async function preferredBuildings(signal){
    const is3d=state.outputMode==='3d';
    if(policy.km2>(is3d?2500:250)){
      buildingDetailNotice='This regional frame uses vector coverage. Select a smaller area to add direct OpenStreetMap building details.';
      retryBuildingDetails=false;
      return;
    }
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
        if(is3d && (requestSignal.aborted || ['quota','size','timeout'].includes(mapFailure(error)) ||
          /budget reached|HTTP (401|403|406|502|503|504)/i.test(error.message))){
          directLimit=true;
          report('OpenStreetMap building limit reached · using available vector footprints');
        }
        return [];
      }
    }
    const sectionLimit=140;
    // Small district queries can finish within public memory limits even when
    // a whole-city scan is rejected. Keep the citywide tagged query for last.
    const sectionsToQuery=is3d&&!localBuildings?splitArea(bounds,4).map(section=>focusArea(section,8)):[];
    const sample=async()=>{
      const elements=[];
      for(const [index,extent] of sectionsToQuery.entries()){
        if(directLimit)break;
        if(window.aborted||detailBudget.bytes>=detailBudget.maxBytes){
          failures.push('The remaining building sections reached the time or download limit');
          break;
        }
        report(`Checking detailed OpenStreetMap buildings in city section ${index+1} of ${sectionsToQuery.length}`);
        const q=buildOverpassQuery(state,bbox(extent),perimeter,'buildings',{
          limit:sectionLimit,buildingSample:true
        });
        elements.push(...await ask(q,768*1024,20000,false));
      }
      return elements;
    };
    // Establish real coverage in affordable sections before asking a service
    // to scan a whole city. An expensive last lookup cannot erase those hits.
    const sections=await sample();
    const priorityElements=directLimit||window.aborted?[]:await ask(query,1536*1024,localBuildings?35000:20000,false);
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
  if(selected.buildings && state.outputMode==='3d' && landmarkLoader && shouldLoadLandmarks && Date.now()<deadline){
    retryLandmarks=true;
    const landmarkSignal=AbortSignal.any([stageSignal(),AbortSignal.timeout(75000)]);
    const lookup=(query,signal,report,options)=>loadQuery(query,signal,report,{...options,budget:landmarkQueryBudget});
    landmarkWork=landmarkLoader(state,{lookup,signal:landmarkSignal,budget:landmarkBudget,previous:landmarkCoverage,
      progress:detail=>progress({phase:'map',title:'Loading landmark models',detail})})
      .then(retainLandmarks).catch(error=>retainLandmarks({models:[],warnings:[`Landmark lookup unavailable: ${error.message}`],retryable:true}));
  }
  if(buildingInventory && autoTiles && selected.buildings && state.outputMode==='3d' && sourceCity && policy.km2>25 && policy.km2<=10000 && !skylineChecked)
    skylineWork=Promise.resolve(landmarkWork).then(loadSkyline);
  // Landmark discovery and model downloads get the provider slots first. Overlay tiles can still load
  // while this chain runs. A late vector batch may only fill unmatched places.
  if(selected.buildings && state.outputMode==='3d' && autoTiles && shouldLoadDetails && Date.now()<deadline){
    detailWork=Promise.resolve(skylineWork??landmarkWork).then(async()=>{
      if(policy.km2>250 && policy.km2<=2500)return cityDistrictBuildings();
      const result=await preferredBuildings(stageSignal());
      retainDirect(result?.footprints??[]);
      return result;
    }).catch(error=>{
      retryBuildingDetails=true;
      buildingDetailNotice=`Direct building details were unavailable. ${error.message}. Vector footprints remain available.`;
      return {footprints:[],complete:false};
    });
  }
  if(buildingInventory && autoTiles && selected.buildings && state.outputMode==='3d' && sourceCity && policy.km2<=10000 &&
      (!inventory||inventory.pending.length)){
    inventoryWork=Promise.resolve(skylineWork??landmarkWork).then(async()=>{
      const time=Math.min(190000,deadline-Date.now()-24000);
      const signal=time>0?AbortSignal.timeout(time):AbortSignal.abort();
      inventory=await surveyBuildingLocations(state,{previous:inventory,signal,
        load:(query,signal,report,decodeBytes)=>loadQuery(query,signal,report,{decodeBytes,budget:inventoryBudget,
          maxBytes:5*1024*1024,firstResponseMs:26000,timeoutMs:40000,preferLastSuccessful:!regional,retryTransient:true}),
        report:message=>publish('buildings',message)});
    });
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
      if(stage==='buildings' && !autoTiles && !vectorFallback && !neighborhood && state.outputMode==='3d'){
        try{
          const raw=await fetchStage(stage,signal);
          const footprints=parseMapStage(raw.elements,state,stage).buildings.map(b=>({...b,detailSource:'osm'}));
          if(!raw.partial){
            retryBuildingDetails=false;buildingDetailNotice=null;generalizedVectors=false;
            return {incoming:{buildings:footprints},source,stageStart};
          }
          retainDirect(footprints);
          buildingDetailNotice=raw.advisory;
        }catch(error){buildingDetailNotice=error.message;}
        vectorFallback=true;retryBuildingDetails=true;
        buildingDetailNotice+=' Using vector footprints for the remaining buildings.';
        publish(stage,buildingDetailNotice);
        signal=buildingSignal=stageSignal();
      }
      if(stage==='buildings' && (autoTiles||vectorFallback)){
        // A complete local response already supplies the building layer.
        const preferred=localBuildings?await detailWork:null;
        if(preferred?.complete){
          incoming={buildings:preferred.footprints};
        }else{
          const shared=city && neighborhoodTiles && (coverage
            ? city.coverage?.start===coverage.done && city.coverage.signature===coverage.signature
            : !city.coverage?.start);
          let tiles;
          try{
            const allowance=vectorFallback?vectorFallbackBudget:budget;
            if(!shared && allowance.bytes>=allowance.maxBytes)throw new Error('Map download budget reached');
            tiles=shared?city:await cityLoader(state,{signal,budget:allowance,cityBuildings:true,continuation:coverage,sourceHealth,
              retryIndices:coverage?.next>=coverage?.total?buildingRetries:undefined,...tileReporter('Building footprint tiles')});
          }catch(error){
            const footprints=(await detailWork)?.footprints??[];
            if(coverage||!footprints.length)throw error;
            return {incoming:{buildings:data.buildings},partial:true,advisory:'Vector footprints unavailable: '+error.message,source:null,stageStart};
          }
          if(coverage?.next>=coverage?.total)buildingRetries=buildingRetries.slice(tiles.coverage?.attempted??buildingRetries.length);
          for(const c of tiles.buildingLocations??[])vectorBins.merge(c);
          if(tiles.blocksOnly)regionalUrban=tiles;
          generalizedVectors=!tiles.blocksOnly&&(tiles.zoom??tiles.coverage?.zoom)===13;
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
        if(state.outputMode==='3d'){
          pending.set(name,Promise.all([detailWork,landmarkWork]).then(()=>{
            buildingSignal=stageSignal();
            return loadStage(name,buildingSignal);
          }));
          continue;
        }
        buildingSignal=signal;
        if(autoTiles && shouldLoadDetails)detailWork=preferredBuildings(signal);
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
        if(stage==='buildings'){
          const retained=data.buildings.filter(b=>b.landmarkModel||b.detailSource==='osm');
          const secondary=nextCoverage?.start?data.buildings.filter(b=>!b.landmarkModel&&b.detailSource!=='osm'&&b.detailSource!=='urban'):[];
          const records=secondary.concat(candidate.buildings);
          if(retained.length){
            const primary=new Map(retained.map(b=>[b.id,b]));
            for(const b of records)if(b.detailSource==='osm'&&!primary.get(b.id)?.landmarkModel)primary.set(b.id,b);
            candidate.buildings=mergeBuildingFootprints([...primary.values()],records.filter(b=>!primary.has(b.id)),state.wMm,state.hMm);
          }else candidate.buildings=records;
        }
        if(stage==='roads'&&partial&&!rawTilePlans.roads&&data.roadLines.length){
          candidate.roadLines=[...new Map([...data.roadLines,...candidate.roadLines].map(line=>[JSON.stringify(line.points??line),line])).values()];
        }
        const basePoints=countMapPoints(base);
        const buildingReserve=state.outputMode==='3d' && selected.buildings && stage!=='buildings'
          ?Math.max(0,Math.min(18000,Math.floor(maxPoints/4))-countMapPoints({buildings:base.buildings})):0;
        const printableLines=state.outputMode==='3d'&&(stage==='roads'||stage==='rivers');
        // Leave room for the extra vertices added when 3D lines meet a shaped frame.
        const lineLimit=printableLines?MAX_MODEL_LINE_POINTS-5000-countMapPoints({roadLines:base.roadLines,waterLines:base.waterLines}):Infinity;
        publish(stage,'Simplifying '+labels[stage]+' · checking the remaining data budget');
        const bounded=applyMapPointBudget(candidate,{
          maxPoints:Math.max(0,Math.min(maxPoints-basePoints-buildingReserve,lineLimit)),
          minBuildingArea:state.mapFeatures.buildings.minArea,
          maxBuildings:2500,minSize:MIN_DETAIL_MM,fitBuildings:stage==='buildings',
          spread:stage==='buildings'&&state.outputMode==='3d'&&sourceCity?state:null,
          fitOverlays:buildingReserve>0 || printableLines || (sourceCity && !!(vector&&city.coverage))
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
          const allowance=vectorFallback?vectorFallbackBudget:budget;
          if(more && !buildingSignal.aborted && allowance.bytes<allowance.maxBytes && Date.now()<deadline){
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
  await landmarkWork;
  const detailResult=await detailWork;
  const exactWork=exactBuildingLoader&&autoTiles&&shouldLoadDetails&&selected.buildings&&
    sourceCity&&state.outputMode==='3d'&&policy.km2<=2500&&!buildingSignal?.aborted&&
    data.buildings.some(b=>!b.landmarkModel&&b.detailSource!=='osm'&&b.detailSource!=='urban')
    ? exactBuildingLoader(state,data.buildings,{
      signal:AbortSignal.any([buildingSignal??stageSignal(),AbortSignal.timeout(45000)]),budget:exactBuildingBudget,verify:!directLimit,
      lookup:(query,signal,report,options)=>loadQuery(query,signal,report,{...options,budget:exactBuildingBudget}),
      progress:detail=>publish('buildings',detail)
    }).catch(error=>({footprints:[],warning:error.message})):null;
  if(detailWork||exactWork){
    const detail=detailResult,exact=await exactWork;
    if(exact?.surveyedTiles?.length){
      const all=new Map([...surveyedTiles,...exact.surveyedTiles].map(t=>[`${t.z}/${t.x}/${t.y}`,t]));
      surveyedTiles=[...all.values()];
      const buildings=removeSurveyedEstimates(state,data.buildings,exact.surveyedTiles);
      if(buildings.length!==data.buildings.length){
        data={...data,buildings};urbanBlocks=buildings.filter(b=>b.detailSource==='urban').length;
        points={...points,points:countMapPoints(data)};
      }
    }
    if(exact?.warning){
      retryBuildingDetails=true;
      buildingDetailNotice=[buildingDetailNotice,'Some original building references could not be checked. '+exact.warning].filter(Boolean).join(' ');
    }
    if(exact?.vectors?.length){
      const extra=extraVectorFootprints(data.buildings,exact.vectors,state.wMm,state.hMm);
      if(extra.length){
        const mapped=data.buildings.filter(b=>b.detailSource!=='urban');
        const estimates=data.buildings.filter(b=>b.detailSource==='urban');
        const available=maxPoints-countMapPoints({...data,buildings:[]});
        const merged=mergeBuildingFootprints(extra,estimates,state.wMm,state.hMm);
        data={...data,buildings:limitCityFootprints(mapped.concat(merged),available,2500,state)};
        if(exact.source)sources.add(exact.source.split(' · ')[0]);
        urbanBlocks=data.buildings.filter(b=>b.detailSource==='urban').length;
        points={...points,points:countMapPoints(data)};
      }
    }
    retainDirect([...(state.outputMode==='3d'?[]:detail?.footprints??[]),...(exact?.footprints??[])]);
  }
  function retainDirect(direct){
    if(!direct.length)return;
    if(!retryBuildingDetails)buildingDetailNotice=null;
    const existing=data.buildings.filter(b=>b.detailSource==='osm'||b.landmarkModel);
    const linked=existing.filter(b=>b.landmarkModel);
    const raw=new Map([...existing,...direct].map(b=>[b.id,b]));
    for(const model of linked)raw.delete(model.id);
    const originals=buildingSections?limitCityFootprints([...raw.values()],40000,2500):[...raw.values()];
    const primary=mergeBuildingFootprints(linked,originals,state.wMm,state.hMm);
    const remaining=data.buildings.filter(b=>!b.landmarkModel&&b.detailSource!=='osm');
    const replacements=mergeBuildingFootprints(primary,remaining,state.wMm,state.hMm);
    const available=maxPoints-countMapPoints({...data,buildings:[]});
    data={...data,buildings:limitCityFootprints(replacements,available,2500,state.outputMode==='3d'&&sourceCity?state:null)};
    if(data.buildings.some(b=>b.detailSource==='osm'))sources.add('OpenStreetMap / Overpass');
    urbanBlocks=data.buildings.filter(b=>b.detailSource==='urban').length;
    points={...points,points:countMapPoints(data)};
    progress({snapshot:{data,status:status()},phase:'map',title:'Detailed OpenStreetMap buildings ready',
      detail:`${data.buildings.filter(b=>b.detailSource==='osm').length.toLocaleString()} direct building footprints kept`});
  }
  function retainLandmarks({models,warnings,retryable,coverage:searchCoverage}){
    landmarkCoverage=searchCoverage??landmarkCoverage;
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
    landmarkNotice=warnings.length?`${warnings.slice(0,3).join(' · ')}. Available footprints were kept.`:null;
    if(models.length)progress({snapshot:{data,status:status()},phase:'map',title:'Linked landmark models ready',
      detail:`${models.length} linked models loaded · checking ordinary building footprints`});
  }
  await skylineWork;
  await inventoryWork;
  // Use footprint tiles for ordinary buildings. Land-use estimates belong
  // in missing tiles or street-served land where overview tiles omit detail.
  const useEstimates=urbanFallback && (coverage || generalizedVectors || regionalUrban || !completed.includes('buildings'));
  const mapped=city?.urbanAreas?.length?city:regionalUrban??(useEstimates&&Date.now()<deadline&&budget.bytes<budget.maxBytes?
    await cityLoader(overviewState,{signal:AbortSignal.any([stageSignal(),AbortSignal.timeout(9000)]),budget,urbanFallback,
      ...tileReporter('Mapped urban areas')}).catch(()=>null):city);
  if(state.outputMode==='3d' && requested.buildings){
    const linesTogether=(a=[],b=[])=>a===b?a:[...new Map([...a,...b].map(line=>[JSON.stringify(line),line])).values()];
    const exclusions={
      waterAreas:[...(mapped?.data.waterAreas||[]),...data.waterAreas],
      greenAreas:[...(mapped?.protectedParks||[]),...(mapped?.data.greenAreas||[]),...data.greenAreas],
      waterLines:linesTogether(data.waterLines,mapped?.data.waterLines),
      roadLines:linesTogether(data.roadLines,mapped?.data.roadLines)
    };
    data={...data,buildings:clearBlockedGroups(state,data.buildings.filter(b=>b.detailSource!=='census'),exclusions)};
    if(useEstimates && mapped?.urbanAreas?.length){
      const buildings=data.buildings.filter(b=>b.detailSource!=='urban');
      const available=maxPoints-countMapPoints({...data,buildings});
      const blocks=buildUrbanBlocks(state,mapped.urbanAreas,buildings,exclusions,{
        maxPoints:Math.min(4800,available),maxCount:Math.min(960,2500-buildings.length),
        gaps:generalizedVectors?undefined:coverage?.gaps,surveyedTiles,generalized:generalizedVectors});
      data={...data,buildings:buildings.concat(blocks)};
      urbanBlocks=blocks.length;
      if(blocks.length)sources.add(mapped.source.split(' · ')[0]);
    }
    const vectorLocations=savedVectorLocations();
    if(inventory || vectorLocations.length){
      const done=inventory?.done??[];
      const sections=surveyedPrintBoxes(state,done),all=locationBins(state);
      for(const cell of inventory?.cells??[])all.merge(cell);
      for(const cell of vectorLocations){
        const x=cell[4],y=cell[5];
        if(!sections.some(b=>x>=b.minX&&x<=b.maxX&&y>=b.minY&&y<=b.maxY))all.merge(cell);
      }
      const cells=all.values(),observed=cells.reduce((sum,c)=>sum+c[1],0);
      const buildings=withoutSurveyedEstimates(state,data.buildings,done);
      urbanBlocks=buildings.filter(b=>b.detailSource==='urban').length;
      const available=totalPoints-countMapPoints({...data,buildings});
      const {patches,replacements,unplaced,unplacedGroups,coveredGroups,mergedGroups,recoveredGroups,infillBlocks,infillExtensions,roadsideGroups}=inventoryBlocks(state,{cells,observed},{
        osmAnchors:new Map((inventory?.cells??[]).map(c=>[c[0],c])),
        maxPatches:Math.min(MAX_NEIGHBORHOOD_GROUPS,Math.floor(available/5)),
        maxBlocks:MAX_NEIGHBORHOOD_BLOCKS,maxPoints:available,hosts:buildings,infill:true,roadside:roadsidePlacement(state,buildings,exclusions),
        isClear:coverageClearance(state,buildings,exclusions),roofAt:mappedRoofAt(state,buildings)
      });
      data={...data,buildings:buildings.map(b=>replacements?.get(b)??b).concat(patches)};
      if(inventory)inventory={...inventory,patches:patches.length,unplaced,unplacedGroups,coveredGroups,mergedGroups,recoveredGroups,infillBlocks,infillExtensions,roadsideGroups};
      if(inventory?.done.length)sources.add('OpenStreetMap / Overpass');
      if(inventory?.pending.length){
        retryBuildingDetails=true;
        buildingDetailNotice=[buildingDetailNotice,`Building locations checked in ${inventory.done.length} of ${inventory.done.length+inventory.pending.length} sections. ${inventory.reason||'Some sections are missing'}. Retry OpenStreetMap details to fill the gaps.`].filter(Boolean).join(' ');
      }
    }
    if(regionalUrban&&!data.buildings.length)errors.push('The vector source did not return usable built-up areas for this frame.');
    data={...data,buildings:data.buildings.map(b=>simpleVectorBuilding(b,MIN_PRINT_WIDTH_MM))};
    points={...points,points:countMapPoints(data)};
  }
  omittedPolygons+=city?.omittedPolygons??0;
  if(omittedPolygons)errors.push(`${omittedPolygons} invalid map polygons skipped. Other features are available for export.`);
  if(skylineNotice){
    retryBuildingDetails=true;
    buildingDetailNotice=[buildingDetailNotice,skylineNotice,'Retry OpenStreetMap details to check the skyline again.'].filter(Boolean).join(' ');
  }
  if(coverage)errors.push(`Buildings cover ${coverage.done}/${coverage.total} tiles. Retry missing tiles or export the current coverage.`);
  if(errors.length && tileError)errors.push('Vector tile sources: '+tileError+'.');
  return {data,status:{...status(),buildingInventory:inventory,vectorBuildingLocations:savedVectorLocations(),durationMs:Math.round(performance.now()-started)}};
}
