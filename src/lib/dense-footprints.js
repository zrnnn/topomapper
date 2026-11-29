import {splitArea,areaPlan} from './area-plan.js';
import {mapFailure} from './data-budget.js';

// Signed references keep way and relation IDs distinct in worker checkpoints.
export const footprintRef=el=>el.type==='way'?el.id:-el.id;
const PAGE=1024, BATCH=160, MAX_REQUESTS=96;
const validRef=el=>['way','relation'].includes(el.type)&&Number.isSafeInteger(el.id)&&el.id>0;
const hasGeometry=el=>el.type==='way'?el.geometry?.length>0:el.members?.some(member=>member.geometry?.length);
const geometryQuery=refs=>{
  const ways=refs.filter(id=>id>0),relations=refs.filter(id=>id<0).map(id=>-id);
  const byId=(type,ids)=>ids.length?`${type}(id:${ids.join(',')});`:'';
  return '[out:json][timeout:25];('+byId('way',ways)+byId('relation',relations)+');out geom;';
};

export async function surveyDenseFootprints({bounds,signature,previous,seed,limit,query,load,accept,publish,report,signal,budget,parallel,mirrorCount}){
  const saved=previous?.signature===signature?previous:null;
  if(saved&&!saved.pending.length)return saved;
  const seen=new Set(saved?.seen??seed.filter(el=>validRef(el)&&hasGeometry(el)).map(footprintRef));
  // A checkpoint is published together with the corresponding retained geometry.
  const queue=saved?saved.pending.map(({tried,...task})=>task):splitArea(bounds,4).map(bounds=>({kind:'area',bounds}));
  const scheduled=new Set(queue.flatMap(task=>task.refs??[]));
  const deferred=[];
  let checked=saved?.checked??0,requests=saved?.requests??0,attempts=0,reason='',halt=false;
  const checkpoint=()=>({signature,checked,requests,records:seen.size,pending:[...queue,...deferred],
    seen:queue.length||deferred.length?[...seen]:[],reason});
  async function fetchTask(task){
    if(task.kind==='geometry'){
      const refs=task.refs.filter(ref=>!seen.has(ref));
      if(!refs.length)return {elements:[],refs};
      return {...await load(geometryQuery(refs),task.retry,task.tried),refs};
    }
    const listing=task.kind==='ids';
    const q=query(task.bounds,listing?PAGE+1:limit+1,listing?task.cursor:undefined);
    return load(q,task.retry,task.tried);
  }
  function retryPartial(task,provider,message){
    const tried=[...new Set([...(task.tried??[]),provider])];
    const gap={...task,retry:true,tried};
    if(tried.length<mirrorCount||!task.retry)queue.push(gap);
    else{deferred.push(gap);reason=message;}
  }
  function addGeometry(refs){
    const missing=refs.filter(id=>!seen.has(id)&&!scheduled.has(id));
    for(const id of missing)scheduled.add(id);
    for(let i=0;i<missing.length;i+=BATCH)queue.push({kind:'geometry',refs:missing.slice(i,i+BATCH)});
  }
  function record(elements){
    const fresh=[];
    for(const el of elements){
      if(!validRef(el)||!hasGeometry(el))continue;
      const ref=footprintRef(el);
      if(!seen.has(ref)){seen.add(ref);fresh.push(el);}
    }
    if(fresh.length)accept(fresh);
  }
  if(!saved)addGeometry(seed.filter(el=>validRef(el)&&!hasGeometry(el)).map(footprintRef));
  function splitOrDefer(task,error){
    const kind=mapFailure(error);
    const canSplit=!signal.aborted&&budget.bytes<budget.maxBytes&&error.splitRecommended!==false&&
      (kind==='size'||error.splitRecommended===true);
    if(canSplit && task.kind==='geometry' && task.refs.length>1){
      const mid=Math.ceil(task.refs.length/2);
      queue.push({...task,refs:task.refs.slice(0,mid)},{...task,refs:task.refs.slice(mid)});
    }else if(canSplit && task.kind==='area'){
      queue.push({kind:'ids',bounds:task.bounds,cursor:{way:0,relation:0}});
    }else if(canSplit && task.kind==='ids' && areaPlan(task.bounds).km2>.001){
      queue.push(...splitArea(task.bounds,4).map(bounds=>({kind:'ids',bounds,cursor:task.cursor})));
    }else{
      reason=error.message;deferred.push(task);
      if(kind==='quota'||/HTTP (401|403|406)|download budget reached/i.test(reason))halt=true;
    }
  }
  publish(checkpoint());
  let lastSnapshot=performance.now();
  while(queue.length && !halt && !signal.aborted && budget.bytes<budget.maxBytes && attempts<MAX_REQUESTS){
    const batch=queue.splice(0,Math.min(parallel,MAX_REQUESTS-attempts));
    attempts+=batch.length;requests+=batch.length;
    report(`Original buildings · ${seen.size.toLocaleString()} records checked · ${queue.length+batch.length} batches queued`);
    const results=await Promise.allSettled(batch.map(fetchTask));
    for(const [i,task] of batch.entries()){
      const result=results[i];
      if(result.status==='rejected'){splitOrDefer(task,result.reason);continue;}
      const {elements,refs,provider}=result.value;
      if(task.kind==='ids'){
        // A lagging mirror can report success with an empty or truncated list
        // for a section whose first geometry query already proved it was dense.
        if(elements.some(el=>!validRef(el)||task.cursor[el.type]==null||el.id<=task.cursor[el.type])||
          (task.minimum && new Set(elements.map(footprintRef)).size<task.minimum)){
          retryPartial(task,provider,'The responding mirrors returned an inconsistent building ID page');
          continue;
        }
        const next={};
        for(const type of ['way','relation']){
          if(task.cursor[type]==null)continue;
          const ids=[...new Set(elements.filter(el=>el.type===type).map(el=>el.id))].sort((a,b)=>a-b);
          addGeometry(ids.slice(0,PAGE).map(id=>type==='way'?id:-id));
          if(ids.length>PAGE)next[type]=ids[PAGE-1];
        }
        if(Object.keys(next).length)queue.push({kind:'ids',bounds:task.bounds,cursor:next});
        else checked++;
      }else{
        if(task.kind==='area'){
          record(elements);
          addGeometry(elements.filter(el=>validRef(el)&&!hasGeometry(el)).map(footprintRef));
          if(elements.length>limit)queue.push({kind:'ids',bounds:task.bounds,cursor:{way:0,relation:0},
            minimum:new Set(elements.filter(validRef).map(footprintRef)).size});
          else checked++;
        }else{
          const requested=new Set(refs);
          record(elements.filter(el=>requested.has(footprintRef(el))));
          const missing=refs.filter(id=>!seen.has(id));
          if(missing.length)retryPartial({...task,refs:missing},provider,'Some building geometries were absent from the responding mirrors');
        }
      }
    }
    if(performance.now()-lastSnapshot>=8000){
      publish(checkpoint());
      lastSnapshot=performance.now();
    }
  }
  if(queue.length||deferred.length){
    if(signal.aborted)reason=signal.reason?.name==='TimeoutError'?'The loading time allowance was used':'The building survey was interrupted';
    else if(budget.bytes>=budget.maxBytes)reason='The footprint download allowance was used';
    else if(attempts>=MAX_REQUESTS)reason='The request allowance for this pass was used';
  }else reason='';
  return checkpoint();
}
