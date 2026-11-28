import {addNYCHeights,useNYCHeights,NYC_SOURCE} from './nyc-buildings.js';
import {regionalEndpoint} from './map-providers.js';
import {batchProgress} from './operation-status.js';
import {emptyMapData,buildOverpassQuery,parseMapStage} from './map-parser.js';
import {MAP_PROVIDERS,requestMapData,isCompleteMapResponse} from './map-service.js';
import {mapFailure} from './data-budget.js';
import {cachedBytes,cacheBytes} from './data-cache.js';
import {createMapTileSession,loadMapTiles} from './map-tiles.js';
import {MIN_DETAIL_MM,MAX_MODEL_LINE_POINTS,printPointBudget,detailPlan} from './area-plan.js';
import {selectionPolicy} from './selection-policy.js';
import {applyMapPointBudget,countMapPoints} from './map-lod.js';
import {loadCityTiles,vectorTilePlan} from './city-tiles.js';
import {printDetail} from './print-detail.js';
import {limitCityFootprints,mergeBuildingFootprints,prepareBuildingLod} from './buildings.js';
import {buildUrbanBlocks} from './urban-blocks.js';
import {requestedStages,filterSelectedLayers,selectedLayers,incompleteMapLayers} from './layer-selection.js';

export async function loadMapLayers(state,{deadline=Date.now()+270000,endpoints,progress=()=>{},request=requestMapData,cityLoader=loadCityTiles,roofLoader=addNYCHeights,landmarkLoader,previous=null}={}){
  let data=previous?.data??emptyMapData(),points=previous?.status.pointStats??null;
  const completed=[...(previous?.status.completed??[])];
  const initialCount=completed.length;
  const errors=[],timings=[],budget={bytes:0,maxBytes:24*1024*1024};
  const landmarkBudget={bytes:0,maxBytes:16*1024*1024};
  let landmarkNotice=previous?.status.landmarkNotice,landmarkWork;
  const policy=selectionPolicy(state.renderBbox,state.outputMode);
  const maxPoints=printPointBudget(state.wMm,state.hMm,policy.maxMapPoints);
  const detail=printDetail(state);
  const sourceCity=state.cityOverview||detail.generalized;
  let city=null,regionalUrban=null,buildingTiles=0,omittedPolygons=0,urbanBlocks=previous?.status.urbanBlocks??0,coverage=previous?.status.buildingCoverage??null;
  const requested=selectedLayers(state);
  const requestedGroups=requestedStages(state);
  if(previous){
    const pending=new Set(incompleteMapLayers(previous.status,requested));
    const remaining={...requested};
    for(const key of ['water','green','labels','roads','rivers','buildings'])remaining[key]=pending.has(key);
    state={...state,loadLayers:remaining};
  }
  const selected=selectedLayers(state);
  const labels={water:'water areas',green:'green areas',labels:'place names',areas:[selected.water?'water areas':'',selected.green?'green areas':'',selected.labels?'place names':''].filter(Boolean).join(', '),rivers:'rivers',roads:'roads',buildings:'buildings'};
  let stages=requestedStages(state);
  const individual=stages.flatMap(stage=>stage==='areas'?['water','green','labels'].filter(layer=>selected[layer]):[stage]);
  let tileError=null;
  const sources=new Set((initialCount||coverage) && previous.status.source ? previous.status.source.split(' + ') : []);
  const started=performance.now();
  const status=()=>({loaded:!stages.length||completed.length>0||!!data.buildings?.length||!!coverage||!!city?.coverage?.done,buildingCoverage:coverage,urbanBlocks,error:errors.join(' ')||null,completed:[...completed],requested:previous?requestedGroups:stages,tiles:buildingTiles+(city?.tiles||0)+(previous?.status.tiles||0),pointStats:points,source:[...sources].join(' + ')||(!stages.length?'No map layers requested':'OpenStreetMap / Overpass'),bytes:budget.bytes+landmarkBudget.bytes,landmarkNotice,timings:[...timings]});
  const publish=(stage,detail)=>progress({phase:'map',title:'Loading '+labels[stage],detail});
  function tileReporter(title){
    let last;
    return {
      onTileProgress(p){last=p;},
      progress(detail){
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
  async function loadQuery(query,signal,report,options={}) {
    const key=cacheKey(query),cached=await cachedBytes(key);
    if(cached && !(cached.byteLength>options.maxBytes)){
      let data;
      try{data=JSON.parse(new TextDecoder().decode(cached));}catch{ /* Retry the source below. */ }
      if(isCompleteMapResponse(data)){report('Reusing saved map details');return data;}
      report('Saved map details are incomplete · downloading a fresh copy');
    }
    if(budget.bytes>=budget.maxBytes)throw new Error('Map download budget reached');
    let responseBytes;
    const result=await request(query,{signal,endpoints,budget,...options,
      onBytes:bytes=>{responseBytes=bytes;},progress:report});
    void cacheBytes(key,responseBytes ?? new TextEncoder().encode(JSON.stringify(result)));
    return result;
  }
  async function fetchStage(stage,signal){
    const load=extent=>loadQuery(queryFor(stage,extent),signal,detail=>publish(stage,detail));
    const tileAreaKm2=stage==='buildings'?9:stage==='roads'&&selected.minorRoads?16:36;
    const tiled=async minSide=>{
      const session=createMapTileSession(bounds,{tileAreaKm2,minSide});
      if(session.total>64)throw new Error('Detailed map requests would exceed 64 sections. Switch to automatic tiled detail for this frame.');
      return loadMapTiles(session,{signal,request:load,maxTiles:64,progress:p=>publish(stage,`${p.done}/${p.total} map sections loaded · ${p.detail}`)});
    };
    if(stage!=='labels' && (state.rawMapDetail?policy.km2>tileAreaKm2:policy.km2>100))return tiled(1);
    try{return (await load(bounds)).elements;}
    catch(error){
      if(!(mapFailure(error)==='size' || (publicPool&&mapFailure(error)==='timeout'))||signal.aborted||budget.bytes>=budget.maxBytes)throw error;
      return tiled(2);
    }
  }
  const stageSignal=()=>AbortSignal.timeout(Math.max(1,Math.min(100000,deadline-Date.now())));
  const autoTiles=publicPool && !state.rawMapDetail;
  const urbanFallback=autoTiles && selected.buildings && sourceCity && state.outputMode==='3d';
  const localBuildings=policy.km2<=2 && !sourceCity;
  let attemptedOsmBuildings=false;
  async function preferredBuildings(signal){
    if(coverage || attemptedOsmBuildings || policy.km2>250)return null;
    attemptedOsmBuildings=true;
    const count=localBuildings?800:300;
    const query=buildOverpassQuery(state,[bounds.sw.lat,bounds.sw.lng,bounds.ne.lat,bounds.ne.lng].join(','),perimeter,'buildings',{limit:count+1,landmarks:!localBuildings});
    const report=detail=>publish('buildings',detail);
    // A ready 2D footprint layer should not wait the full allowance for an
    // optional source. Keep the longer window for heights and missing tiles.
    const readyFootprints=state.outputMode==='2d' && neighborhoodTiles && city?.data.buildings.length &&
      (!city.coverage||city.coverage.done===city.coverage.total);
    const timeout=AbortSignal.timeout(readyFootprints?3500:6500);
    try{
      const response=await loadQuery(query,AbortSignal.any([signal,timeout]),report,{maxBytes:1536*1024,firstResponseMs:readyFootprints?1500:2000});
      const parsed=parseMapStage(response.elements,state,'buildings').buildings;
      const prepared=prepareBuildingLod(parsed,{minArea:0,tolerance:.04,maxBuildings:count});
      const footprints=limitCityFootprints(prepared.buildings,12000,count).map(b=>({...b,detailSource:'osm'}));
      const complete=localBuildings && response.elements.length<=count && footprints.length===parsed.length;
      if(!complete)report('Adding bounded vector footprints around the detailed OpenStreetMap buildings');
      return {footprints,complete};
    }catch(error){
      signal.throwIfAborted();
      report('Detailed OpenStreetMap request unavailable · using vector footprints · '+(timeout.aborted?'request timed out':error.message));
      return null;
    }
  }
  const needNative=!sourceCity || selected.buildings || (selected.minorRoads && selected.roads);
  const native=autoTiles && stages.length>0 && needNative && !sourceCity &&
    vectorTilePlan(bounds,{maxZoom:14,native:true}).z===14;
  let neighborhoodTiles=false;
  // Read all requested geographic layers from the same static tiles when full
  // source zoom fits. Large selections retain the smaller overview tile plan.
  const needsDetailedRoads=!sourceCity && selected.roads && selected.minorRoads;
  const overviewStages=stages.filter(stage=>stage!=='buildings' && !(stage==='roads' && needsDetailedRoads));
  const overviewState={...state,loadLayers:{...selected,roads:selected.roads && !needsDetailedRoads,buildings:false}};
  if (Date.now()<deadline && autoTiles && (stages.some(stage=>stage!=='buildings') && (native || overviewStages.length))) {
    const tileStart=performance.now();
    const signal=stageSignal();
    const loadTiles=neighborhood=>cityLoader(neighborhood?state:overviewState,{
      signal,budget,neighborhood,urbanFallback,...tileReporter(neighborhood?'Map detail tiles':'City overview tiles')
    });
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
  if (!city && !sourceCity && policy.km2<=1 && batchStages.length>=3 && Date.now()<deadline) {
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
      if(stage==='buildings' && autoTiles){
        const detailWork=preferredBuildings(signal);
        // A complete local query can replace the footprint tiles. At city
        // scale the query only adds priority buildings, so start both sources.
        const preferred=localBuildings?await detailWork:null;
        if(preferred?.complete){
          incoming={buildings:preferred.footprints};
        }else{
          const shared=city&&neighborhoodTiles;
          const loadFootprints=async()=>{
            if(!shared && budget.bytes>=budget.maxBytes)throw new Error('Map download budget reached');
            return shared?city:cityLoader(state,{signal,budget,cityBuildings:true,continuation:coverage,...tileReporter('Building footprint tiles')});
          };
          const [detail,footprintTiles]=await Promise.allSettled([detailWork,loadFootprints()]);
          if(detail.status==='rejected')throw detail.reason;
          const footprints=detail.value?.footprints??[];
          if(footprintTiles.status==='rejected'){
            if(!footprints.length)throw footprintTiles.reason;
            return {incoming:{buildings:footprints},partial:true,advisory:'Only detailed OpenStreetMap buildings loaded. Vector footprints unavailable: '+footprintTiles.reason.message,source,stageStart};
          }
          const tiles=footprintTiles.value;
          if(tiles.blocksOnly)regionalUrban=tiles;
          const result={incoming:{buildings:tiles.data.buildings},preferred:footprints,tileCount:tiles===city?0:tiles.tiles,
            invalidPolygons:tiles===city?0:tiles.omittedPolygons,nextCoverage:tiles.coverage,issues:tiles.issues,
            source:[footprints.length?source:'',tiles.source].filter(Boolean).join(' + '),stageStart};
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
        const elements=await fetchStage(stage,signal);
        publish(stage,'Preparing '+labels[stage]);
        incoming=parseMapStage(elements,state,stage);
      }
      const result={incoming:filterSelectedLayers(incoming,state),source,stageStart,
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
        if(state.outputMode==='3d' && landmarkLoader){
          const landmarkSignal=AbortSignal.any([signal,AbortSignal.timeout(12000)]);
          landmarkWork=landmarkLoader(state,{lookup:loadQuery,signal:landmarkSignal,budget:landmarkBudget,
            progress:detail=>progress({phase:'map',title:'Loading landmark models',detail})})
            .catch(error=>({models:[],warnings:[`Landmark lookup unavailable: ${error.message}`]}));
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
      const {incoming,error,source,advisory,tileCount=0,invalidPolygons=0,nextCoverage,issues,vector,stageStart,preferred,partial}=await work;
      work=null;
      const lastDone=coverage?.done??0;
      try {
        if (error) throw error;
        const candidate={...emptyMapData(),...incoming};
        // Completed layers have already passed the print budget. Preserve their
        // geometry and allow the incoming layer only the remaining points.
        const base={...data};
        // On retry a partially covered overlay is replaced by the new pass
        // over the tile cache. Appending would double the existing geometry.
        const stageKeys={areas:['waterAreas','greenAreas','labels'],water:['waterAreas'],green:['greenAreas'],
          labels:['labels'],roads:['roadLines'],rivers:['waterLines'],buildings:['buildings']};
        for(const key of stageKeys[stage])base[key]=[];
        if(nextCoverage?.start)candidate.buildings=data.buildings.filter(b=>b.detailSource!=='urban').concat(candidate.buildings);
        if(preferred){
          const raw=candidate.buildings.filter(b=>b.detailSource==='osm').concat(preferred);
          candidate.buildings=mergeBuildingFootprints(raw,candidate.buildings.filter(b=>b.detailSource!=='osm'),state.wMm,state.hMm);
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
        const combined=emptyMapData();
        for(const key of Object.keys(combined))combined[key]=base[key].concat(bounded.data[key]);
        const ranks={city:1,town:2,village:3,suburb:4,neighbourhood:5,hamlet:6};
        combined.labels=Array.from(new Map(combined.labels.map(label=>[label.name+':'+label.lat+':'+label.lon,label])).values())
          .sort((a,b)=>(ranks[a.place]||9)-(ranks[b.place]||9)).slice(0,36);
        data=combined;
        points={...bounded.stats,originalPoints:basePoints+bounded.stats.originalPoints,
          points:basePoints+bounded.stats.points,tolerance:Math.max(points?.tolerance??0,bounded.stats.tolerance)};
        source.split(' + ').forEach(name=>sources.add(name.split(' · ')[0]));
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
          if((coverage.next==null?coverage.done>lastDone:coverage.next<coverage.total) && !buildingSignal.aborted && budget.bytes<budget.maxBytes && Date.now()<deadline){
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
  if(landmarkWork){
    const {models,warnings}=await landmarkWork;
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
