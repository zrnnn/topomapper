import {addRegionalHeights,regionalRoofSource} from './nyc-buildings.js';
import {regionalEndpoint,localMirror} from './map-providers.js';
import {batchProgress} from './operation-status.js';
import {buildOverpassQuery,parseMapStage} from './map-parser.js';
import {emptyMapData,NO_MAP_LAYERS} from './map-transfer.js';
import {MAP_PROVIDERS,requestMapData,isCompleteMapResponse,mapLoadAllowance} from './map-service.js';
import {surveyDenseFootprints,footprintRef} from './dense-footprints.js';
import {downloadLedger,checkDownloadBudget,MiB,mapFailure,shareRequest} from './data-budget.js';
import {cachedBytes,cacheBytes,cacheFingerprint} from './data-cache.js';
import {createMapTileSession,loadMapTiles} from './map-tiles.js';
import {MIN_DETAIL_MM,MAX_MODEL_LINE_POINTS,printCapacity,focusArea,printPointBudget,detailPlan,splitArea} from './area-plan.js';
import {selectionPolicy} from './selection-policy.js';
import {applyMapPointBudget,countMapPoints} from './map-lod.js';
import {loadCityTiles,stitchTileWater,vectorTilePlan} from './city-tiles.js';
import {printDetail,MIN_PRINT_WIDTH_MM} from './print-detail.js';
import {footprintArea,fitsPrint,limitCityFootprints,mergeBuildingFootprints,prepareBuildingLod,extraVectorFootprints} from './buildings.js';
import {locationBins,inventoryBlocks,surveyBuildingLocations} from './building-inventory.js';
import {onMappedFootprint} from './footprint-mask.js';
import {createGeometry,ringBounds} from './geometry.js';
import {citySkylineQuery,sampleCityBuildings} from './city-building-samples.js';
import {sameLandmarkSite} from './footprint-index.js';
import {simpleVectorBuilding} from './building-shapes.js';
import {buildUrbanBlocks,removeSurveyedEstimates,clearBlockedGroups,coverageClearance,roadsidePlacement,mappedRoofAt,surveyedPrintBoxes,withoutSurveyedEstimates} from './urban-blocks.js';
import {rankProviders as rankMirrors} from './provider-probe.js';
import {requestedStages,filterSelectedLayers,selectedLayers,incompleteMapLayers} from './layer-selection.js';

const layerFields={water:'waterAreas',green:'greenAreas',labels:'labels',rivers:'waterLines',roads:'roadLines',buildings:'buildings'};

export async function loadMapLayers(state,{deadline=Date.now()+mapLoadAllowance(state.outputMode,selectedLayers(state))-15000,endpoints,progress:onProgress=()=>{},request=requestMapData,cityLoader=loadCityTiles,archiveLoader=cityLoader===loadCityTiles?loadCityTiles:null,roofLoader=addRegionalHeights,landmarkLoader,exactBuildingLoader,buildingInventory=false,previous=null,initialCity=false}={}){
  let data=previous?.data??emptyMapData(),points=previous?.status.pointStats??null;
  const completed=[...(previous?.status.completed??[])];
  const initialCount=completed.length;
  const rawTilePlans={...previous?.status.rawTilePlans};
  const overlayCoverage={...previous?.status.overlayCoverage};
  const errors=[],timings=[],pendingQueries=new Map(),pendingTiles=new Map();
  // Terrain has its own reserved lane in a separate worker. Core map layers
  // and building enrichment can never spend each other's reservation.
  const transfer=downloadLedger((initialCity?48:96)*MiB);
  const core=transfer.lane(24*MiB);
  const enrichment=transfer.lane((initialCity?24:72)*MiB);
  const buildingTilesBudget=enrichment.lane((initialCity?12:24)*MiB);
  const vectorFallbackBudget=enrichment.lane(8*MiB);
  const settled=new Set();
  const tileWork=new Map();
  const activeBuildingSearches=new Map();
  let finalizing=false,finishedSearches=0;
  async function trackBuildingSearch(end,run){
    const search=Symbol();
    activeBuildingSearches.set(search,end);
    try{return await run();}
    finally{
      activeBuildingSearches.delete(search);
      finishedSearches++;
      progress({phase:'map',title:'Checking building details',detail:activeBuildingSearches.size?
        'A lookup finished · checking the remaining buildings and landmarks…':'Building and landmark lookups finished · preparing the available results…'});
    }
  }
  function progress(update){
    const done=pendingGroups.reduce((sum,stage)=>
      sum+groupWeight(stage)*(settled.has(stage)?1:.8*(tileWork.get(stage)??0)),0);
    const remainingCoverage=(completed,total,alreadyDone)=>
      completed>alreadyDone ? (completed-alreadyDone)/Math.max(1,total-alreadyDone) : 0;
    const districts=buildingSections?remainingCoverage(buildingSections.checked,buildingSections.total,previous?.status.buildingSections?.checked??0):0;
    const firstSurvey=previous?.status.footprintSurvey;
    const batches=footprintSurvey?remainingCoverage(footprintSurvey.checked,footprintSurvey.checked+footprintSurvey.pending.length,firstSurvey?.checked??0):0;
    const cityBuildings=sourceCity&&selected.buildings&&state.outputMode==='3d';
    const searchProgress=(finishedSearches+Math.max(districts,batches)*activeBuildingSearches.size)/
      Math.max(1,finishedSearches+activeBuildingSearches.size);
    const enrichmentProgress=.9*Math.min(1,searchProgress);
    const overlayShare=cityBuildings?.55:.85;
    // A continuation can skip the main layers entirely and still have many
    // original-building sections left to check.
    const fraction=finalizing?.94:totalGroups ?
      overlayShare*done/totalGroups+(.94-overlayShare)*enrichmentProgress : .85*enrichmentProgress;
    onProgress({...update,downloadedBytes:transfer.bytes,fraction,
      detailDeadline:cityBuildings?Math.max(0,...activeBuildingSearches.values()):0});
  }
  const accessDenied=new Set();
  const sourceHealth=new Map();
  // Within this retry, visit each outstanding building tile at most once.
  let buildingRetries=previous?.status.buildingCoverage?.missing?.slice()??[];
  let canReplayGaps=!buildingRetries.length && state.outputMode==='3d';
  let landmarkNotice=previous?.status.landmarkNotice,landmarkWork,detailWork,exactWork;
  let landmarkCoverage=previous?.status.landmarkCoverage;
  let referenceCoverage=previous?.status.referenceCoverage;
  let directProviderLimit=false;
  let inventory=previous?.status.buildingInventory,inventoryWork,skylineWork;
  let skylineChecked=previous?.status.skylineChecked??false,skylineNotice;
  const vectorBins=locationBins(state);
  const omittedBins=locationBins(state),omittedIds=new Set(),frameGeometry=createGeometry(state);
  function rememberOverflow(candidates,kept){
    if(state.outputMode!=='3d'||kept.length>=candidates.length)return;
    const retained=new Set(kept.map(b=>b.id));
    for(const b of candidates){
      if(retained.has(b.id)||omittedIds.has(b.id)||b.part||b.members||b.hide3d)continue;
      const ring=b.polygons[0]?.[0];
      if(!ring?.length)continue;
      const box=ringBounds(ring),x=(box.minX+box.maxX)/2,y=(box.minY+box.maxY)/2;
      // Keep an actual roof location even for a concave footprint or courtyard.
      const anchor=[[x,y],...ring.slice(0,-1).map(([px,py])=>[px*.98+x*.02,py*.98+y*.02])]
        .find(([px,py])=>frameGeometry.isInShape(px,py)&&onMappedFootprint(b.polygons,px,py));
      if(anchor){omittedBins.add(...anchor);omittedIds.add(b.id);}
    }
  }
  function savedVectorLocations(){
    // A retry may replay the same tile. Keep the denser observation in each
    // overlapping bin; a cache hit must not double neighborhood density.
    const current=new Map((previous?.status.vectorBuildingLocations??previous?.status.footprintSurvey?.overflowCells??[]).map(c=>[c[0],c]));
    for(const c of [...vectorBins.values(),...omittedBins.values()])if(!current.has(c[0])||current.get(c[0])[1]<c[1])current.set(c[0],c);
    return [...current.values()];
  }
  let buildingSections=previous?.status.buildingSections,footprintSurvey=previous?.status.footprintSurvey;
  let buildingDetailNotice=previous?.status.buildingDetailNotice;
  let retryBuildingDetails=!!previous?.status.retryBuildingDetails,retryLandmarks=!!previous?.status.retryLandmarks;
  const policy=selectionPolicy(state.renderBbox,state.outputMode);
  const requested=selectedLayers(state);
  const printBuildings=state.outputMode==='3d' && requested.buildings;
  const capacity=printCapacity(state);
  const totalPoints=printPointBudget(state.wMm,state.hMm,Math.floor(capacity*(printBuildings?140000:policy.maxMapPoints)));
  const detail=printDetail(state);
  const sourceCity=state.cityOverview||detail.generalized;
  let city=null,regionalUrban=null,buildingTiles=0,omittedPolygons=0,urbanBlocks=previous?.status.urbanBlocks??0,coverage=previous?.status.buildingCoverage??null;
  let generalizedVectors=previous?.status.generalizedVectors??false;
  let surveyedTiles=previous?.status.surveyedTiles??[];
  // Footprint simplification must leave room to represent occupied districts,
  // even when roads and individually modeled buildings use their entire share.
  const reserve=printBuildings && !state.rawMapDetail
    ?Math.floor(totalPoints*(sourceCity?Math.min(.30,Math.max(.10,detail.metresPerMm/600)):.04)):0;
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
  const autoTiles=!state.rawMapDetail;
  const needsBuildingInventory=buildingInventory&&autoTiles&&selected.buildings&&state.outputMode==='3d'&&sourceCity&&
    policy.km2<=10000&&(!inventory||inventory.pending.length);
  const canVerifyReferences=exactBuildingLoader&&autoTiles&&shouldLoadDetails&&selected.buildings&&state.outputMode==='3d'&&sourceCity&&policy.km2<=2500;
  const originalAllowance=(initialCity?12:48)*MiB;
  const referenceAllowance=canVerifyReferences?3*MiB:0;
  const inventoryAllowance=needsBuildingInventory?(initialCity?3:12)*MiB:0;
  // Keep the fallback location survey bounded and reserve capacity for
  // original IDs discovered after the first vector tiles arrive.
  const originalDetail=enrichment.lane(originalAllowance);
  const priorityDetail=originalDetail.lane(originalAllowance-referenceAllowance-inventoryAllowance);
  const inventoryBudget=originalDetail.lane(inventoryAllowance);
  const exactBuildingBudget=originalDetail.lane(referenceAllowance);
  const detailBudget=priorityDetail.lane((state.outputMode==='3d'?24:6)*MiB);
  const landmarkQueryBudget=priorityDetail.lane(3*MiB);
  const landmarkBudget=priorityDetail.lane(16*MiB);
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
  const roadBudget=core.lane(selected.roads?6*MiB:0);
  const budget=core.lane((selected.roads?18:24)*MiB);
  const labels={water:'water areas',green:'green areas',labels:'place names',areas:[selected.water?'water areas':'',selected.green?'green areas':'',selected.labels?'place names':''].filter(Boolean).join(', '),rivers:'rivers',roads:'roads',buildings:'buildings'};
  let stages=requestedStages(state);
  const individual=stages.flatMap(stage=>stage==='areas'?['water','green','labels'].filter(layer=>selected[layer]):[stage]);
  const pendingGroups=individual.filter(stage=>!completed.includes(stage)&&
    !(completed.includes('areas')&&['water','green','labels'].includes(stage)));
  const groupWeight=stage=>stage==='buildings'?3:1;
  const totalGroups=pendingGroups.reduce((sum,stage)=>sum+groupWeight(stage),0);
  let tileError=null;
  const sources=new Set(previous?.status.source && (initialCount||coverage||previous.status.loaded) ? previous.status.source.split(' + ') : []);
  const started=performance.now();
  const status=()=>({loaded:!stages.length||completed.length>0||Object.values(data).some(records=>records.length>0)||!!coverage||!!city?.coverage?.done,buildingCoverage:coverage,buildingSections,footprintSurvey,buildingInventory:previous?.status.buildingInventory,skylineChecked,overlayCoverage:{...overlayCoverage},rawTilePlans:{...rawTilePlans},urbanBlocks,generalizedVectors,surveyedTiles,referenceCoverage,error:errors.join(' ')||null,completed:[...completed],requested:previous?requestedGroups:stages,tiles:buildingTiles+(city?.tiles||0)+(previous?.status.tiles||0),pointStats:points,source:[...sources].join(' + ')||(!stages.length?NO_MAP_LAYERS:'OpenStreetMap / Overpass'),bytes:transfer.bytes,landmarkCoverage,landmarkNotice,buildingDetailNotice,retryBuildingDetails,retryLandmarks,accessDenied:[...accessDenied],timings:[...timings]});
  const publish=(stage,detail)=>progress({phase:'map',title:'Loading '+labels[stage],detail});
  function tileReporter(title,groups=[],previousDone=0){
    let last,lastSent=-Infinity;
    return {
      onTileProgress(p){
        last=p;
        // Jobs resumed from saved coverage should advance only as new sections
        // finish. A retry of gaps already reports local batch counts.
        const baseline=p.retrying?0:Math.min(previousDone,p.done);
        const portion=(p.done-baseline)/Math.max(1,p.total-baseline);
        for(const group of groups)tileWork.set(group,Math.max(tileWork.get(group)??0,portion));
      },
      progress(detail){
        const now=performance.now();
        if(now-lastSent<120 && (!last || last.done!==last.total))return;
        lastSent=now;
        const timing=last&&batchProgress(last.batchDone,last.batchTotal,last.batchElapsedMs);
        progress({phase:'map',title,detail,etaSeconds:timing?.etaSeconds});
      }
    };
  }
  const bbox=({sw,ne})=>[sw.lat,sw.lng,ne.lat,ne.lng].join(',');
  const bounds=state.renderBbox;
  const perimeter=detailPlan(bounds,state.wMm,state.hMm,state.cityOverview,state.outputMode).minPerimeter;
  function queryFor(stage,{sw,ne},options) {
    return buildOverpassQuery(state,[sw.lat,sw.lng,ne.lat,ne.lng].join(','),perimeter,stage,options);
  }
  const publicPool=(endpoints||MAP_PROVIDERS).every(endpoint=>MAP_PROVIDERS.includes(endpoint));
  const regional=regionalEndpoint(bounds);
  // Keep any personal service first and keep the VK endpoint last.
  const extraMirror=localMirror(bounds);
  if((regional||extraMirror) && (!endpoints || endpoints.some(e=>MAP_PROVIDERS.includes(e)))){
    const pool=endpoints||MAP_PROVIDERS;
    endpoints=[...new Set([...pool.filter(e=>!MAP_PROVIDERS.includes(e)),regional,extraMirror,...pool.filter(e=>MAP_PROVIDERS.includes(e))].filter(Boolean))];
  }
  // A short probe moves dead or banned mirrors back before the first real
  // query. It runs only once a query misses the cache, so tile-only and
  // cached loads never wait for it. The query waits at most 800 ms; a slow
  // round finishes in the background. Results are reused for 10 minutes.
  let probe=null;
  const probeMirrors=signal=>request===requestMapData?(probe??=new Promise(resolve=>{const timer=setTimeout(resolve,800);rankMirrors('overpass',{endpoints,signal}).catch(()=>{}).then(()=>{clearTimeout(timer);resolve();});})):null;
  const cacheKey=(query,routes=endpoints)=>'osm-v2:'+JSON.stringify(routes)+':'+query;
  async function loadQuery(query,signal,report,{budget:allowance=budget,routes=endpoints,fresh=false,...options}={}) {
    signal?.throwIfAborted();
    const key=cacheKey(query,routes),cached=fresh?null:await cachedBytes(key);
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
    const fetchQuery=async()=>{
      checkDownloadBudget(allowance);
      await probeMirrors(signal);
      let responseBytes;
      const result=await request(query,{signal,endpoints:routes,budget:allowance,...options,
        onBytes:bytes=>{responseBytes=bytes;},onAccessDenied:host=>accessDenied.add(host),progress:report});
      if(responseBytes || !options.decodeBytes)void cacheBytes(key,responseBytes ?? new TextEncoder().encode(JSON.stringify(result)));
      return result;
    };
    if(fresh||options.decodeBytes||options.onSuccess)return fetchQuery();
    const pendingKey=JSON.stringify([key,options.maxBytes??null]);
    const shared=pendingQueries.has(pendingKey);
    try{return await shareRequest(pendingQueries,pendingKey,signal,fetchQuery);}
    catch(error){
      if(!shared || signal?.aborted || !['AbortError','TimeoutError'].includes(error.name))throw error;
      return fetchQuery();
    }
  }
  async function fetchStage(stage,signal){
    const allowance=stage==='roads'?roadBudget:stage==='buildings'?detailBudget:budget;
    const priority=stage==='buildings' && state.outputMode==='3d';
    // A tile outage does not make an otherwise inexpensive water or
    // major-road layer need dozens of geographic requests.
    const overview=autoTiles&&policy.km2>100&&stage!=='labels'&&stage!=='buildings'&&
      !(stage==='roads'&&selected.minorRoads);
    const options=overview?{maxBytes:2*MiB,firstResponseMs:6000,timeoutMs:21000}:{};
    const load=extent=>loadQuery(queryFor(stage,extent,overview?{timeoutSeconds:15}:undefined),signal,detail=>publish(stage,detail),{
      budget:allowance,retryTransient:priority,retryDeadline:priority?directEnd:undefined,...options
    });
    const tileAreaKm2=stage==='buildings'?9:stage==='roads'&&selected.minorRoads?16:36;
    const tiled=async (minSide,oversized=false)=>{
      const session=createMapTileSession(bounds,{tileAreaKm2:overview?Infinity:tileAreaKm2,minSide});
      const saved=rawTilePlans[stage];
      if(saved){
        // Replay successful leaf queries from the bytes cache before visiting
        // gaps. Keep relations intact and never resubmit a known oversized parent.
        session.pending=[...saved.ready,...saved.pending];
        session.total=session.pending.length;
      }
      if(session.total>64)throw new Error('Detailed map requests would exceed 64 sections. Switch to automatic tiled detail for this frame.');
      try{
        const started=performance.now(),replayed=saved?.ready.length??0;
        const groups=stage==='areas'?['water','green','labels']:[stage];
        const concurrency=!saved && stages.length===1 && (endpoints??MAP_PROVIDERS).length>1?2:1;
        const elements=await loadMapTiles(session,{signal,request:load,concurrency,maxTiles:64,progress:p=>{
          const done=Math.max(0,p.done-replayed),total=p.total-replayed;
          for(const group of groups)tileWork.set(group,Math.max(tileWork.get(group)??0,done/Math.max(1,total)));
          const {etaSeconds}=batchProgress(done,total,performance.now()-started);
          progress({phase:'map',title:'Loading '+labels[stage],detail:`${p.done}/${p.total} map sections loaded · ${p.detail}`,etaSeconds});
        }});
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
    if(!overview&&stage!=='labels'&&(state.rawMapDetail?policy.km2>tileAreaKm2:policy.km2>100))return tiled(1);
    try{return {elements:(await load(bounds)).elements};}
    catch(error){
      if(error.splitRecommended===false||!(mapFailure(error)==='size' || (publicPool&&mapFailure(error)==='timeout'))||signal.aborted||allowance.bytes>=allowance.maxBytes)throw error;
      return tiled(2,mapFailure(error)==='size');
    }
  }
  const stageSignal=()=>AbortSignal.timeout(Math.max(1,Math.min(100000,deadline-Date.now())));
  // The caller already reserves time for the preview. Priority requests share
  // its remaining map deadline, including time spent in queues and cooldowns.
  const workEnd=deadline-4000;
  // A slow first response plus the provider's 30-second cooldown can take
  // more than 40 seconds. Leave time for one recovery pass on the first load.
  const detailEnd=initialCity?Math.max(Date.now(),Math.min(workEnd,Date.now()+55000)):workEnd;
  const directEnd=detailEnd-(initialCity?0:sourceCity?15000:6000);
  const until=end=>end>Date.now()?AbortSignal.timeout(Math.max(1,end-Date.now())):AbortSignal.abort(new DOMException('Map time allowance reached','TimeoutError'));
  async function loadBuildingLocations(allowance,end){
    inventory=await surveyBuildingLocations(state,{previous:inventory,signal:until(end),
      load:(query,signal,report,decodeBytes)=>loadQuery(query,signal,report,{decodeBytes,budget:allowance,
        maxBytes:5*MiB,firstResponseMs:26000,timeoutMs:40000,preferLastSuccessful:!regional,retryTransient:true,retryDeadline:end}),
      report:message=>publish('buildings',message)});
  }
  let vectorFallback=false;
  const urbanFallback=selected.buildings && sourceCity && state.outputMode==='3d'&&!upgradeOnly;
  const localBuildings=policy.km2<=2 && !sourceCity;
  async function loadSkyline(){
    const time=Math.min(65000,directEnd-Date.now());
    if(time>0){
      const signal=AbortSignal.timeout(time);
      try{
        const result=await loadQuery(citySkylineQuery(bounds),
          signal,m=>publish('buildings','Looking for tall buildings · '+m),
          {budget:detailBudget,maxBytes:3*1024*1024,firstResponseMs:12000,timeoutMs:27000,preferLastSuccessful:!regional,retryTransient:true,retryDeadline:Date.now()+time});
        skylineChecked=true;
        const raw=parseMapStage(result.elements,state,'buildings').buildings;
        retainDirect(prepareBuildingLod(raw,{minArea:state.mapFeatures.buildings.minArea,minDimension:MIN_DETAIL_MM,
          prominent:true}).buildings.map(b=>({...b,detailSource:'osm'})));
      }catch(error){
        const detail=signal.aborted||error.name==='TimeoutError'?'Its time allowance expired':error.message;
        skylineNotice=`The dedicated tall-building search could not finish. ${detail}. Available footprints were kept.`;
      }
    }else skylineNotice='The time allowance expired before the dedicated tall-building search.';
  }
  async function cityDistrictBuildings(){
    // The outer wizard reserves time for the preview. Also leave time here
    // for original-reference checks and the vector fallback after sampling.
    const signal=until(directEnd);
    const started=performance.now();
    const pending=new Map();
    let lastSnapshot=started,savedSections=buildingSections,published=false;
    const flush=()=>{
      // A worker snapshot must never mark a section complete before the
      // matching footprints are present, even when another layer publishes.
      const changed=savedSections!==buildingSections;
      buildingSections=savedSections;
      if(pending.size)retainDirect([...pending.values()]);
      else if(changed)progress({snapshot:{data,status:status()},phase:'map',title:'Building sections checked',
        detail:`Checked ${savedSections.checked} of ${savedSections.total} city sections`});
      pending.clear();
      lastSnapshot=performance.now();
      published=true;
    };
    retryBuildingDetails=true;
    savedSections=await sampleCityBuildings({state,perimeter,previous:buildingSections,signal,firstBatchSize:initialCity?4:8,
      load:(query,signal,report)=>loadQuery(query,signal,report,{budget:detailBudget,maxBytes:3*1024*1024,firstResponseMs:15000,timeoutMs:28000,preferLastSuccessful:!regional,retryTransient:true,retryDeadline:directEnd}),
      report:message=>publish('buildings',message),
      accept(elements,sections){
        const parsed=parseMapStage(elements,state,'buildings').buildings;
        const prepared=prepareBuildingLod(parsed,{minArea:0,minDimension:0,tolerance:.04,maxBuildings:Infinity,prominent:true});
        for(const b of prepared.buildings)pending.set(b.id,{...b,detailSource:'osm'});
        savedSections=sections;
        if(!published || !pending.size || pending.size>=200 || performance.now()-lastSnapshot>=12000)flush();
      }});
    directProviderLimit=savedSections.limited && (mapFailure(savedSections.reason)==='quota'||/HTTP (401|403|406)/.test(savedSections.reason));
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
    const window=is3d?signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]);
    retryBuildingDetails=true;
    const failures=[];
    let stopSearch=false;
    async function ask(query,maxBytes,timeoutMs,queriesLeft,canSplit=false){
      const end=is3d?Date.now()+Math.max(0,Math.floor((directEnd-Date.now())/queriesLeft)):Date.now()+timeoutMs;
      const requestSignal=AbortSignal.any([window,until(end)]);
      try{
        const result=await loadQuery(query,requestSignal,report,{budget:detailBudget,maxBytes,firstResponseMs:10000,timeoutMs,retryTransient:is3d,retryDeadline:end});
        return result.elements;
      }catch(error){
        // A district's fair share can be shorter than a provider's cooldown.
        // Use the remaining shared time when that provider can still recover.
        if(is3d && queriesLeft>1 && !window.aborted && error.retryAt>=end-500 &&
          error.retryAt+1000<directEnd && detailBudget.bytes<detailBudget.maxBytes){
          return ask(query,maxBytes,timeoutMs,1,canSplit);
        }
        const kind=mapFailure(error);
        if(canSplit && !requestSignal.aborted && detailBudget.bytes<detailBudget.maxBytes &&
          error.splitRecommended!==false && (kind==='size'||error.splitRecommended===true))return null;
        failures.push(requestSignal.aborted?'Direct OpenStreetMap request timed out':error.message);
        directProviderLimit ||= is3d&&(kind==='quota'||/HTTP (401|403|406)/.test(error.message));
        stopSearch=is3d&&(window.aborted||directProviderLimit||detailBudget.bytes>=detailBudget.maxBytes||
          (kind==='size'&&error.splitRecommended===false));
        if(stopSearch){
          report('OpenStreetMap building limit reached · using available vector footprints');
        }
        return [];
      }
    }
    const sectionLimit=140;
    let saturatedDistrict=false;
    // Small district queries can finish within public memory limits even when
    // a whole-city scan is rejected. Keep the citywide tagged query for last.
    const sectionsToQuery=is3d&&!localBuildings?splitArea(bounds,4).map(section=>focusArea(section,8)):[];
    const sample=async()=>{
      const elements=[];
      for(const [index,extent] of sectionsToQuery.entries()){
        if(stopSearch)break;
        if(window.aborted||detailBudget.bytes>=detailBudget.maxBytes){
          failures.push('The remaining building sections reached the time or download limit');
          break;
        }
        report(`Checking detailed OpenStreetMap buildings in city section ${index+1} of ${sectionsToQuery.length}`);
        const q=buildOverpassQuery(state,bbox(extent),perimeter,'buildings',{
          limit:sectionLimit,buildingSample:true
        });
        const batch=await ask(q,768*1024,24000,sectionsToQuery.length-index+1);
        saturatedDistrict ||= batch.length>=sectionLimit;
        elements.push(...batch);
      }
      return elements;
    };
    // Establish real coverage in affordable sections before asking a service
    // to scan a whole city. An expensive last lookup cannot erase those hits.
    const signature=JSON.stringify([bounds,state.shape,state.wMm,state.hMm,perimeter,state.mapFeatures.buildings.minArea]);
    const saved=is3d && footprintSurvey?.signature===signature?footprintSurvey:null;
    const sections=saved?[]:await sample();
    const priorityElements=saved||stopSearch||window.aborted||detailBudget.bytes>=detailBudget.maxBytes
      ?[]:await ask(query,1536*1024,localBuildings?35000:24000,1,is3d&&localBuildings);
    const seed=[...new Map([...(priorityElements??[]),...sections].map(el=>[footprintRef(el),el])).values()];
    const dense=!!saved || is3d && (saturatedDistrict||!priorityElements||priorityElements.length>count||
      (localBuildings && !stopSearch && !window.aborted && failures.length>0));
    const maxBuildings=Infinity;
    const pointLimit=is3d?maxPoints:Math.floor(24000*capacity);
    let footprints=saved?data.buildings.filter(b=>b.detailSource==='osm'):[];
    let eligible=saved?.eligible??0;
    function accept(elements){
      if(!elements.length)return;
      const parsed=parseMapStage(elements,state,'buildings').buildings;
      eligible+=parsed.length;
      const keepSmall=is3d||localBuildings;
      const prepared=prepareBuildingLod(parsed,{minArea:keepSmall?0:state.mapFeatures.buildings.minArea,
        minDimension:keepSmall||state.outputMode==='2d'?0:MIN_DETAIL_MM,tolerance:.04,maxBuildings,spread:state});
      const additions=prepared.buildings.map(b=>({...b,detailSource:'osm'}));
      const candidates=footprints.concat(additions);
      footprints=limitCityFootprints(candidates,pointLimit,maxBuildings,state);
      if(dense)rememberOverflow(candidates,footprints);
    }
    accept(seed);
    if(dense){
      if(!saved || saved.pending.length){
        const save=checkpoint=>{
          // Never expose a newer cursor with an older geometry snapshot.
          footprintSurvey={...checkpoint,eligible,overflowCells:savedVectorLocations()};
          retryBuildingDetails=checkpoint.pending.length>0;
          if(footprints.length)retainDirect(footprints);
          else progress({snapshot:{data,status:status()},phase:'map',title:'Surveying original buildings',detail:`${checkpoint.pending.length} batches remaining`});
        };
        const routes=endpoints??MAP_PROVIDERS;
        const checkpoint=await surveyDenseFootprints({bounds,signature,previous:saved,seed,limit:count,signal:window,budget:detailBudget,
          parallel:Math.min(2,routes.length),mirrorCount:routes.length,report,accept,
          query:(extent,limit,idPage)=>buildOverpassQuery(state,bbox(extent),perimeter,'buildings',{limit,idPage,buildingSample:!localBuildings}),
          load:async(q,rotate,tried=[])=>{
            const alternatives=routes.filter((_,index)=>!tried.includes(index));
            const pool=rotate&&alternatives.length?alternatives:routes;
            let provider=routes.indexOf(pool[0]);
            const result=await loadQuery(q,window,report,{budget:detailBudget,routes:pool,fresh:!!rotate,preferLastSuccessful:false,
              retryTransient:true,retryDeadline:directEnd,firstResponseMs:10000,timeoutMs:30000,maxBytes:2*1024*1024,
              onSuccess:url=>{provider=routes.indexOf(url);}
            });
            return {elements:result.elements,provider};
          },
          publish:save
        });
        save(checkpoint);
      }
      const remaining=footprintSurvey.pending.length;
      retryBuildingDetails=remaining>0;
      buildingDetailNotice=remaining?`${footprintSurvey.reason}. ${footprintSurvey.records.toLocaleString()} original OSM records checked. ${remaining} unfinished ${remaining===1?'batch':'batches'}. Choose Continue loading original buildings to resume.`:null;
      return {footprints,published:true,complete:localBuildings&&!remaining};
    }
    retryBuildingDetails=failures.length>0;
    buildingDetailNotice=failures.length?`Some direct OpenStreetMap building requests failed. ${[...new Set(failures)].slice(0,2).join(' · ')}. Available footprints were kept.`:
      footprints.length?null:'Direct OpenStreetMap found no building footprints at this print detail. Available vector footprints were kept.';
    return {footprints,complete:localBuildings&&!failures.length&&(is3d||priorityElements.length<=count)&&footprints.length===eligible};
  }
  if(selected.buildings && state.outputMode==='3d' && landmarkLoader && shouldLoadLandmarks && Date.now()<deadline){
    retryLandmarks=true;
    const landmarkSignal=until(detailEnd);
    const lookup=(query,signal,report,options)=>loadQuery(query,signal,report,{...options,budget:landmarkQueryBudget});
    landmarkWork=trackBuildingSearch(detailEnd,()=>landmarkLoader(state,{lookup,signal:landmarkSignal,deadline:detailEnd,budget:landmarkBudget,previous:landmarkCoverage,
      onModels:models=>retainLandmarks({models},true),
      progress:detail=>progress({phase:'map',title:'Loading landmark models',detail})})
      .then(retainLandmarks).catch(error=>retainLandmarks({models:[],warnings:[`Landmark lookup unavailable: ${error.message}`],retryable:true})));
  }
  if(buildingInventory && autoTiles && selected.buildings && state.outputMode==='3d' && sourceCity && policy.km2>25 && policy.km2<=10000 && !skylineChecked)
    skylineWork=trackBuildingSearch(detailEnd,()=>Promise.resolve().then(loadSkyline));
  // Start landmark discovery first. A slow mesh download from 3DMR must
  // not hold up independent OSM district queries or static footprint tiles.
  if(selected.buildings && state.outputMode==='3d' && autoTiles && shouldLoadDetails && Date.now()<deadline){
    detailWork=trackBuildingSearch(directEnd,()=>Promise.resolve().then(async()=>{
      if(policy.km2>250 && policy.km2<=2500)return cityDistrictBuildings();
      const result=await preferredBuildings(until(directEnd));
      if(!result?.published)retainDirect(result?.footprints??[]);
      return result;
    })).catch(error=>{
      retryBuildingDetails=true;
      buildingDetailNotice=`Direct building details were unavailable. ${error.message}. Vector footprints remain available.`;
      return {footprints:[],complete:false};
    });
  }
  if(needsBuildingInventory)inventoryWork=trackBuildingSearch(detailEnd,()=>Promise.resolve().then(()=>loadBuildingLocations(inventoryBudget,detailEnd)));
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
        signal,budget,neighborhood,urbanFallback,continuation,sourceHealth,pending:pendingTiles,
        ...tileReporter(neighborhood?'Map detail tiles':'City overview tiles',layers,continuation?.done)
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
    if(!autoTiles||state.outputMode!=='3d'||!result.incoming.buildings?.length||Date.now()>=deadline)return result;
    const withinNeighborhood=policy.km2<=.5&&!printDetail(state).generalized;
    if(archiveLoader&&withinNeighborhood&&!result.source?.includes('Overture')&&buildingTilesBudget.maxBytes-buildingTilesBudget.bytes>=MiB&&
        result.incoming.buildings.some(b=>!b.landmarkModel&&(!b.height||b.height.estimated))){
      try{
        publish('buildings','Checking mapped roof heights and building parts');
        const extra=await archiveLoader(state,{cityBuildings:true,useOverture:true,archiveOnly:true,
          budget:buildingTilesBudget.lane(4*MiB),signal:AbortSignal.any([signal,AbortSignal.timeout(4500)]),sourceHealth,pending:pendingTiles});
        if(extra.data.buildings.length){
          result.incoming.buildings=mergeBuildingFootprints(result.incoming.buildings,extra.data.buildings,state.wMm,state.hMm);
          result.source+=' + '+extra.source;
        }
      }catch(error){
        if(signal.aborted)return result;
        result.advisory='Additional roof detail unavailable ('+(error.name==='TimeoutError'?'time limit reached':error.message)+'). Existing footprints were kept.';
      }
    }
    const roofSource=regionalRoofSource(state);
    if(!roofSource||buildingTilesBudget.maxBytes-buildingTilesBudget.bytes<1500000||Date.now()>=deadline)return result;
    try{
      publish('buildings','Checking city roof heights for matching footprints');
      const roofs=await roofLoader(state,result.incoming.buildings,{budget:buildingTilesBudget,
        signal:AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(20000,deadline-Date.now())))]),progress:detail=>publish('buildings',detail)});
      result.incoming.buildings=roofs.buildings;
      if(roofs.count)result.source+=' + '+roofSource;
      if(roofs.complete===false)result.advisory=[result.advisory,'City roof heights were partly loaded. Remaining buildings use estimated heights.'].filter(Boolean).join(' ');
    }catch(error){
      result.advisory=[result.advisory,'City roof heights unavailable ('+(error.name==='TimeoutError'?'time limit reached':error.message)+'). Existing building heights were kept.'].filter(Boolean).join(' ');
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
        const sharedBuildings=state.outputMode==='3d' && neighborhoodTiles && city?.data.buildings?.length;
        const preferred=localBuildings&&!sharedBuildings?await detailWork:null;
        if(preferred?.complete){
          incoming={buildings:preferred.footprints};
        }else{
          const shared=city && neighborhoodTiles && (coverage
            ? city.coverage?.start===coverage.done && city.coverage.signature===coverage.signature
            : !city.coverage?.start);
          let tiles;
          try{
            const allowance=vectorFallback?vectorFallbackBudget:buildingTilesBudget;
            if(!shared && allowance.bytes>=allowance.maxBytes)throw new Error('Map download budget reached');
            tiles=shared?city:await cityLoader(state,{signal,budget:allowance,cityBuildings:true,useOverture:autoTiles,continuation:coverage,sourceHealth,pending:pendingTiles,
              retryIndices:coverage?.next>=coverage?.total?buildingRetries:undefined,
              ...tileReporter('Building footprint tiles',['buildings'],previous?.status.buildingCoverage?.done)});
          }catch(error){
            const footprints=(await detailWork)?.footprints??[];
            if(coverage||!footprints.length)throw error;
            return {incoming:{buildings:data.buildings},partial:true,advisory:'Vector footprints unavailable: '+error.message,source:null,stageStart};
          }
          if(coverage?.next>=coverage?.total)buildingRetries=buildingRetries.slice(tiles.coverage?.attempted??buildingRetries.length);
          for(const c of tiles.buildingLocations??[])vectorBins.merge(c);
          if(tiles.blocksOnly)regionalUrban=tiles;
          generalizedVectors=!tiles.blocksOnly&&(tiles.zoom??tiles.coverage?.zoom)<=13;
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
          buildingSignal=until(workEnd);
          pending.set(name,loadStage(name,buildingSignal));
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
            const preferred=mergeBuildingFootprints([...primary.values()].filter(b=>b.landmarkModel),
              [...primary.values()].filter(b=>!b.landmarkModel),state.wMm,state.hMm);
            candidate.buildings=mergeBuildingFootprints(preferred,records.filter(b=>!primary.has(b.id)),state.wMm,state.hMm);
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
        const lineLimit=printableLines?Math.floor(MAX_MODEL_LINE_POINTS*capacity)-5000-countMapPoints({roadLines:base.roadLines,waterLines:base.waterLines}):Infinity;
        publish(stage,'Simplifying '+labels[stage]+' · checking the remaining data budget');
        const bounded=applyMapPointBudget(candidate,{
          maxPoints:Math.max(0,Math.min(maxPoints-basePoints-buildingReserve,lineLimit)),
          minBuildingArea:stage==='buildings'&&state.outputMode==='3d'?0:state.mapFeatures.buildings.minArea,
          maxBuildings:Infinity,minSize:stage==='buildings'||state.outputMode==='2d'?0:MIN_DETAIL_MM,fitBuildings:stage==='buildings',
          spread:stage==='buildings'&&state,
          fitOverlays:buildingReserve>0 || printableLines || (sourceCity && !!(vector&&city.coverage))
        });
        const combined={...data};
        if(stage==='buildings'&&bounded.stats.omittedForBudget)rememberOverflow(candidate.buildings,bounded.data.buildings);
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
          startReferenceLookup();
        }
        if(stage==='buildings' && coverage){
          if(canReplayGaps && coverage.next>=coverage.total && coverage.missing?.length && Date.now()+2000<workEnd){
            canReplayGaps=false;
            buildingRetries=coverage.missing.slice();
            publish(stage,`Retrying ${buildingRetries.length} missing building tiles · keeping completed districts`);
          }
          const more=coverage.next==null?coverage.done>lastDone:coverage.next<coverage.total||buildingRetries.length>0;
          const allowance=vectorFallback?vectorFallbackBudget:buildingTilesBudget;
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
        progress({snapshot:{data,status:status()},phase:'map',title:labels[stage]+' ready',detail:`${points.points.toLocaleString()} retained points`});
      }catch(error){
        errors.push(`${labels[stage]}: ${error.message}.`);
        timings.push({stage,ms:Math.round(performance.now()-stageStart),failed:true});
      }
    }
    for(const layer of stage==='areas'?['water','green','labels']:[stage])settled.add(layer);
    progress({phase:'map',title:'Loading map layers',detail:errors.length?`Finished checking ${labels[stage]} · available features kept`:`Finished checking ${labels[stage]}`});
  }
  function startReferenceLookup(){
    if(exactWork||!canVerifyReferences||Date.now()>=workEnd||
      !data.buildings.some(b=>!b.landmarkModel&&b.detailSource!=='osm'&&b.detailSource!=='urban'))return;
    // The first city tile batch spans multiple districts. Verify references
    // while the remaining tiles and the broader district survey load.
    const candidates=data.buildings;
    exactWork=trackBuildingSearch(workEnd,()=>cacheFingerprint(JSON.stringify(endpoints??MAP_PROVIDERS)).catch(()=>null).then(providerScope=>exactBuildingLoader(state,candidates,{
      signal:until(workEnd),budget:exactBuildingBudget,verify:!directProviderLimit,
      previous:providerScope?referenceCoverage:undefined,providerScope,sourceHealth,pending:pendingTiles,
      lookup:(query,signal,report,options)=>{
        if(directProviderLimit)throw new Error('OpenStreetMap reached a provider limit. Retry to check the remaining references.');
        return loadQuery(query,signal,report,{...options,budget:exactBuildingBudget,retryTransient:true,retryDeadline:workEnd});
      },
      progress:detail=>publish('buildings',detail)
    })).then(exact=>{
      const completedReferences=(exact.coverage?.checked.length??0)>(referenceCoverage?.checked.length??0);
      if(exact.coverage)referenceCoverage=exact.coverage;
      if(exact.footprints?.length)retainDirect(exact.footprints);
      else if(completedReferences)progress({snapshot:{data,status:status()},phase:'map',title:'Mapped building references checked',
        detail:`${referenceCoverage.checked.length.toLocaleString()} original building references checked`});
      return exact;
    }).catch(error=>({footprints:[],warning:error.message})));
  }
  // A continuation may already have the vector geometry and skip tile work.
  startReferenceLookup();
  if(detailWork||exactWork){
    const [detail,exact]=await Promise.all([detailWork,exactWork]);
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
        data={...data,buildings:limitCityFootprints(mapped.concat(merged),available,Infinity,state)};
        if(exact.source)sources.add(exact.source.split(' · ')[0]);
        urbanBlocks=data.buildings.filter(b=>b.detailSource==='urban').length;
        points={...points,points:countMapPoints(data)};
      }
    }
    if(state.outputMode==='2d')retainDirect(detail?.footprints??[]);
  }
  function retainDirect(direct){
    if(!direct.length)return;
    const existing=data.buildings.filter(b=>b.detailSource==='osm'||b.landmarkModel);
    const linked=existing.filter(b=>b.landmarkModel);
    const raw=new Map([...existing,...direct].map(b=>[b.id,b]));
    for(const model of linked)raw.delete(model.id);
    const originals=[...raw.values()];
    const primary=mergeBuildingFootprints(linked,originals,state.wMm,state.hMm);
    const remaining=data.buildings.filter(b=>!b.landmarkModel&&b.detailSource!=='osm');
    const replacements=mergeBuildingFootprints(primary,remaining,state.wMm,state.hMm);
    const available=maxPoints-countMapPoints({...data,buildings:[]});
    data={...data,buildings:limitCityFootprints(replacements,available,Infinity,state)};
    rememberOverflow(replacements,data.buildings);
    if(data.buildings.some(b=>b.detailSource==='osm'))sources.add('OpenStreetMap / Overpass');
    urbanBlocks=data.buildings.filter(b=>b.detailSource==='urban').length;
    points={...points,points:countMapPoints(data)};
    progress({snapshot:{data,status:status()},phase:'map',title:'Detailed OpenStreetMap buildings ready',
      detail:`${data.buildings.filter(b=>b.detailSource==='osm').length.toLocaleString()} direct building footprints kept`});
  }
  function retainLandmarks({models,warnings,retryable,coverage:searchCoverage},provisional=false){
    if(!provisional){
      landmarkCoverage=searchCoverage??landmarkCoverage;
      retryLandmarks=!!retryable;
      landmarkNotice=warnings.length?`${warnings.slice(0,3).join(' · ')}. Available footprints were kept.`:null;
    }
    if(models.length){
      const matches=new Map(data.buildings.map(b=>[b.id,b]));
      const linked=models.map(model=>{
        const original=matches.get(model.id)||model.original;
        return {...original,id:model.id,name:model.name,landmark:true,hide3d:false,
          height:original?.height&&original.height.source!=='fallback'?original.height:{source:'model',metres:model.heightMetres,estimated:false},
          polygons:original?.polygons??model.polygons,
          landmarkModel:{mesh:model.mesh,credit:model.credit,assetId:model.assetId,bounds:model.bounds,source:model.source,heightMetres:model.heightMetres}};
      });
      const ids=new Set(linked.map(b=>b.id));
      const remaining=data.buildings.filter(b=>!ids.has(b.id)&&!(b.landmarkModel&&linked.some(l=>sameLandmarkSite(l.landmarkModel,b.landmarkModel))));
      const candidates=mergeBuildingFootprints(linked,remaining,state.wMm,state.hMm);
      const available=maxPoints-countMapPoints({...data,buildings:[]});
      const prepared=prepareBuildingLod(candidates,{minArea:0,tolerance:0,maxBuildings:Infinity});
      data={...data,buildings:limitCityFootprints(prepared.buildings,available,Infinity)};
      for(const model of models)if(data.buildings.some(b=>b.landmarkModel&&b.id===model.id))sources.add(model.source??'3D Model Repository');
      if(points)points={...points,points:countMapPoints(data)};
    }
    if(models.length)progress({snapshot:{data,status:status()},phase:'map',title:'Linked landmark models ready',
      detail:`${models.length} linked models loaded · checking ordinary building footprints`});
  }
  await Promise.all([inventoryWork,landmarkWork,skylineWork]);
  // The reservations protect concurrent requests. Once those requests end,
  // a budget-limited survey can resume within the unused allowance.
  const surveyEnd=Math.min(workEnd,Date.now()+(initialCity?14000:30000));
  if(needsBuildingInventory&&inventory?.pending.length&&inventoryBudget.bytes>=inventoryBudget.maxBytes&&
    originalDetail.maxBytes-originalDetail.bytes>=MiB&&Date.now()+1000<surveyEnd){
    await loadBuildingLocations(originalDetail,surveyEnd);
  }
  // Use footprint tiles for ordinary buildings. Land-use estimates belong
  // in missing tiles or street-served land where overview tiles omit detail.
  const useEstimates=urbanFallback && (coverage || generalizedVectors || regionalUrban || !completed.includes('buildings'));
  const mapped=city?.urbanAreas?.length?city:regionalUrban??(useEstimates&&Date.now()<deadline&&budget.bytes<budget.maxBytes?
    await cityLoader(overviewState,{signal:AbortSignal.any([stageSignal(),AbortSignal.timeout(9000)]),budget,urbanFallback,pending:pendingTiles,
      ...tileReporter('Mapped urban areas')}).catch(()=>null):city);
  finalizing=true;
  progress({phase:'map',title:'Finalizing map layers',detail:'Combining and checking the available map data…'});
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
        maxPoints:Math.min(4800,available),maxCount:960,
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
      const visible=buildings.filter(b=>fitsPrint(b,state.mapFeatures.buildings.minArea,.4));
      // A simple closed block needs five points. Leave some for secondary
      // clusters and extensions beside roads once all districts have a turn.
      const blockCapacity=Math.max(0,Math.floor(available/5));
      const {patches,replacements,unplaced,unplacedGroups,coveredGroups,mergedGroups,recoveredGroups,infillBlocks,infillExtensions,roadsideGroups}=inventoryBlocks(state,{cells,observed},{
        osmAnchors:new Map((inventory?.cells??[]).map(c=>[c[0],c])),
        maxPatches:Math.min(cells.length,Math.ceil(blockCapacity*.65)),
        maxBlocks:blockCapacity,maxPoints:available,hosts:visible,infill:true,roadside:roadsidePlacement(state,visible,exclusions),
        isClear:coverageClearance(state,visible,exclusions),roofAt:mappedRoofAt(state,visible)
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
