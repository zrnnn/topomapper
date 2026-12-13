// Retry-After can be seconds or an HTTP date. All callers compare it with
// their existing deadline before waiting.
export function retryAfterMs(response){
  const value=response.headers?.get?.('Retry-After');
  if(!value)return 0;
  const delay=/^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-Date.now();
  return Number.isFinite(delay)?Math.max(0,delay):0;
}

export function waitForRetry(delay,signal){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},delay);
    signal?.addEventListener('abort',abort,{once:true});
  });
}

// Additive increase, multiplicative decrease: a lane is added after `limit`
// quick successes in a row; a throttling or stall signal halves the lanes.
// `penalize` reports throttling that a task absorbed (e.g. via a fallback
// host); tasks running meanwhile do not count as quick successes.
export function adaptiveLimit({min=1,max=6,initial=3,slowMs=4000,throttled=()=>false}={}){
  let limit=Math.max(min,Math.min(max,initial)),active=0,streak=0,penalized=0;
  const waiting=[];
  const pump=()=>{while(active<limit&&waiting.length){active++;waiting.shift().resolve();}};
  const penalize=()=>{streak=0;penalized++;limit=Math.max(min,Math.floor(limit/2));};
  return {
    get limit(){return limit;},
    get active(){return active;},
    penalize,
    async run(task,signal){
      signal?.throwIfAborted();
      if(active<limit)active++;
      else await new Promise((resolve,reject)=>{
        const entry={resolve:()=>{signal?.removeEventListener('abort',abort);resolve();}};
        const abort=()=>{waiting.splice(waiting.indexOf(entry),1);reject(signal.reason);};
        waiting.push(entry);
        signal?.addEventListener('abort',abort,{once:true});
      });
      const started=performance.now(),penalties=penalized;
      try{
        const result=await task();
        if(penalized===penalties&&performance.now()-started<slowMs){if(++streak>=limit&&limit<max){limit++;streak=0;}}
        else streak=0;
        return result;
      }catch(error){
        streak=0;
        if(throttled(error))penalize();
        throw error;
      }finally{active--;pump();}
    }
  };
}
