const workNames={terrain:'Elevation loading',map:'Map layer loading',drawing:'2D artwork preparation','drawing-relief':'Shaded relief','drawing-sheet':'Clipping the artwork to a sheet','drawing-dxf':'DXF encoding','drawing-png':'PNG rendering','model-preview':'3D preview','model-display':'3D display buffers',model:'Printable model preparation','model-export':'Model file creation'};
const idle=new Map();
// Jobs still running at dispose time belong to an old generation. Their
// workers terminate on completion instead of parking for reuse.
let generation=0;
export function disposeWorkers(){generation++;for(const {worker,timer} of idle.values()){clearTimeout(timer);worker.terminate();}idle.clear();}
export function runWorker(type, payload, {signal,progress=()=>{},timeoutMs=180000,reuse=true,transfer=[]}={}) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted) { reject(new DOMException('Cancelled','AbortError'));return; }
    const lane=type.startsWith('model')?'model':type.startsWith('drawing')?'drawing':type;
    const parked=idle.get(lane);if(parked){clearTimeout(parked.timer);idle.delete(lane);}
    const worker=parked?.worker||new Worker(new URL('./terrain.worker.js',import.meta.url),{type:'module'});
    const work=workNames[type]||'Background processing',started=generation;
    let settled=false,lastDetail='';
    const finish=(error,result)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
      worker.onmessage=null;worker.onerror=null;worker.onmessageerror=null;
      if(!error&&reuse&&started===generation&&!idle.has(lane)){
        const cleanup=setTimeout(()=>{if(idle.get(lane)?.worker===worker)idle.delete(lane);worker.terminate();},60000);
        cleanup.unref?.();idle.set(lane,{worker,timer:cleanup});
      }else worker.terminate();
      error?reject(error):resolve(result);
    };
    const abort=()=>finish(new DOMException('Cancelled','AbortError'));
    const timer=setTimeout(()=>finish(new DOMException(
      `${work} timed out after ${Math.ceil(timeoutMs/1000)} seconds.${lastDetail?' Last activity: '+lastDetail:''}`,'TimeoutError'
    )),Math.max(1,timeoutMs));
    signal?.addEventListener('abort',abort,{once:true});
    let lastMap=type==='map'?payload.options?.previous?.data:null;
    function applyPatch({layers,status}){
      lastMap={...lastMap,...layers};
      return {data:lastMap,status};
    }
    worker.onmessage=({data})=>{
      if(data.progress){
        if(data.progress.mapPatch){
          data.progress.snapshot=applyPatch(data.progress.mapPatch);
          delete data.progress.mapPatch;
        }
        lastDetail=typeof data.progress==='string'?data.progress:data.progress.detail||lastDetail;
        try{progress(data.progress);}catch(error){finish(error);}
      }else finish(data.error?new Error(data.error):null,data.mapPatch?applyPatch(data.mapPatch):data.result);
    };
    worker.onerror=event=>finish(new Error(`${work} worker failed${event?.message?': '+event.message:'. The browser stopped the background task.'}`));
    worker.onmessageerror=()=>finish(new Error(`${work} returned data the browser could not read.`));
    try { worker.postMessage({type,payload},transfer); } catch(error) { finish(error); }
  });
}
