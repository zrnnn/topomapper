// Starting estimates for uncached jobs. Provider fallback and cache hits can
// change the actual cost substantially, especially for dense building layers.
export function createGenerationProgress({km2,layers,mode,continuation,deadline},now=Date.now){
  const dense=km2>25,wide=km2>400;
  const core=Number(!!(layers.water||layers.green||layers.labels))+Number(!!layers.rivers)+
    Number(!!layers.roads)+Number(!!(layers.roads&&layers.minorRoads));
  const terrain=layers.terrain&&!continuation;
  const buildings=layers.buildings;
  const map=core||buildings;
  const estimates={
    terrain:terrain?(wide?14:dense?8:4):0,
    map:map?2+core*(dense?2.5:1)+(buildings?(dense?(continuation?105:45):5):0):0,
    render:mode==='3d'?(buildings?(dense?9:5):3):2
  };
  const expectedMiB={terrain:terrain?(wide?2.5:dense?1:.4):0,
    map:core*(dense?.65:.12)+(buildings?(dense?(continuation?12:6):.8):0)};
  const weight=Object.values(estimates).reduce((sum,value)=>sum+value,0);
  const part=()=>({fraction:0,bytes:0,started:now(),observedAt:null,expected:null});
  const phases={terrain:part(),map:part(),render:part()};
  let percent=0,renderStarted=false,buildingSearchEnd=0;
  function creditedFraction(key){
    const {fraction,bytes}=phases[key];
    const baseline=expectedMiB[key];
    if(!baseline)return fraction;
    // Streaming a large response counts as work before the first tile can be
    // decoded. Keep the credit small until complete data is available.
    return Math.max(fraction,.18*Math.min(1,bytes/(baseline*1048576)));
  }
  const remaining=(key,time)=>{
    const phase=phases[key],planned=estimates[key];
    if(!planned||phase.fraction===1)return 0;
    const observed=phase.observedAt??phase.started;
    const elapsed=(time-observed)/1000;
    const guess=phase.expected??planned;
    // Let an expired estimate become unknown while the stage waits.
    return elapsed>=guess?null:guess-elapsed;
  };
  function transferEstimate(){
    const miB=1048576;
    let remainingMiB=0;
    for(const key of ['terrain','map']){
      const {fraction,bytes}=phases[key];
      if(fraction===1||!expectedMiB[key])continue;
      // Early in the job, use the selection to estimate size. Once enough
      // work has cleared, let measured bytes shift the range in either direction.
      const observed=bytes/miB;
      const baseline=expectedMiB[key];
      const projected=fraction>=.25?(baseline+observed/fraction)/2:Math.max(baseline,observed);
      remainingMiB+=projected*(1-fraction);
    }
    if(!remainingMiB)return null;
    const downloadedMiB=(phases.terrain.bytes+phases.map.bytes)/miB;
    const lower=Math.floor((downloadedMiB+.5*remainingMiB)*10)/10;
    const upper=Math.ceil((downloadedMiB+2*remainingMiB)*10)/10;
    return [Math.max(.1,lower),Math.max(.2,upper)];
  }
  function read(){
    const time=now(),elevation=remaining('terrain',time),overlays=remaining('map',time);
    const searchWindow=phases.map.fraction<1?Math.max(0,(buildingSearchEnd-time)/1000):0;
    const searchSeconds=searchWindow>0&&searchWindow>=(overlays??0)?searchWindow:null;
    const preview=renderStarted?remaining('render',time):estimates.render;
    let etaSeconds=searchSeconds!==null||elevation===null||overlays===null||preview===null
      ?null:Math.max(elevation,overlays)+preview;
    if(etaSeconds!==null&&(time+etaSeconds*1000>deadline||percent===100))etaSeconds=null;
    const downloadedBytes=phases.terrain.bytes+phases.map.bytes;
    return {percent,etaSeconds,searchSeconds,overall:true,downloadedBytes,plannedBytes:transferEstimate(),
      completedPhases:Object.keys(phases).filter(key=>!estimates[key]||phases[key].fraction===1)};
  }
  function update(key,{fraction,downloadedBytes,etaSeconds,detailDeadline}={}){
    const phase=phases[key];
    if(key==='map'&&Number.isFinite(detailDeadline))buildingSearchEnd=detailDeadline;
    if(key==='render'&&!renderStarted){renderStarted=true;phase.started=now();}
    if(Number.isFinite(downloadedBytes))phase.bytes=Math.max(phase.bytes,downloadedBytes);
    if(Number.isFinite(fraction)&&fraction>phase.fraction){
      phase.fraction=Math.min(1,fraction);
      phase.observedAt=now();
      const observed=(phase.observedAt-phase.started)/1000,planned=estimates[key];
      // Once enough work has finished, blend the initial estimate with the
      // observed pace. Individual tile batches supply a more direct estimate.
      const pace=fraction>=.25&&observed>=1 ? (planned+observed/fraction)/2 : planned;
      const batchEstimate=Number.isFinite(etaSeconds)&&etaSeconds>0?etaSeconds:0;
      const remainingEstimate=pace*(1-phase.fraction);
      // Tile completion estimates only cover their own batch. The rest of the
      // map can still include other layers, more tiles and geometry processing.
      phase.expected=key==='terrain'&&batchEstimate?batchEstimate:Math.max(batchEstimate,remainingEstimate);
    }
    const completed=Object.keys(phases).reduce((sum,name)=>sum+estimates[name]*creditedFraction(name),0);
    percent=phases.render.fraction===1?100:Math.max(percent,Math.min(99,Math.floor(100*completed/weight)));
    return read();
  }
  return {read,update,plannedSeconds:weight};
}
