// Bound the preview bitmap on high-density and ultrawide displays. PNG
// exports use their own physical size and resolution.
export function previewSize(width,height){
  const scale=Math.min(2,8192/Math.max(width,height),Math.sqrt(8388608/(width*height)));
  return [Math.max(1,Math.floor(width*scale)),Math.max(1,Math.floor(height*scale))];
}

export function createCanvasPreview(container,{onStart=()=>{},onReady=()=>{},onError=()=>{}}={}){
  let revision=0,markup='',drawnMarkup=null,disposed=false,timer,stopDraw,resizePending=false;
  function cancel(){revision++;clearTimeout(timer);stopDraw?.();stopDraw=null;}
  const canvas=document.createElement('canvas');
  canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Map preview. Drag to move; use the wheel or zoom buttons to zoom.');
  async function draw(signal){
    signal?.throwIfAborted();
    stopDraw?.();stopDraw=null;
    const generation=++revision;
    if(disposed||!markup||!container.clientWidth||!container.clientHeight)return;
    const [width,height]=previewSize(container.clientWidth,container.clientHeight);
    if(markup===drawnMarkup && canvas.width===width && canvas.height===height && canvas.parentNode===container){onReady();return;}
    onStart();
    const svg=markup.replace(/width="[^"]+"/,`width="${width}"`).replace(/height="[^"]+"/,`height="${height}"`);
    const url=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'})),image=new Image();
    let decodeTimer,abort;
    try{
      await new Promise((resolve,reject)=>{
        abort=stopDraw=()=>reject(new DOMException('Cancelled','AbortError'));
        signal?.addEventListener('abort',abort,{once:true});
        decodeTimer=setTimeout(()=>reject(new Error('The 2D preview timed out. Choose Update preview, or disable shaded relief and try again.')),30000);
        image.onload=resolve;
        image.onerror=()=>reject(new Error('The map preview could not be rendered. Disable shaded relief or use a smaller frame.'));
        image.src=url;
      });
      signal?.throwIfAborted();
      if(disposed||generation!==revision)return;
      canvas.width=width;canvas.height=height;
      canvas.getContext('2d').drawImage(image,0,0,width,height);
      if(canvas.parentNode!==container)container.replaceChildren(canvas);
      drawnMarkup=markup;onReady();
    }catch(error){
      if(signal)throw error;
      if(!disposed&&generation===revision&&error.name!=='AbortError')onError(error);
    }finally{
      if(generation===revision){
        stopDraw=null;
        if(resizePending&&!signal?.aborted){resizePending=false;scheduleResize();}
      }
      signal?.removeEventListener('abort',abort);
      clearTimeout(decodeTimer);image.onload=null;image.onerror=null;URL.revokeObjectURL(url);
    }
  }
  function scheduleResize(){
    clearTimeout(timer);
    if(stopDraw)resizePending=true;
    else timer=setTimeout(()=>{if(stopDraw)resizePending=true;else void draw();},100);
  }
  const observer=new ResizeObserver(scheduleResize);observer.observe(container);
  return {set(svg,signal){clearTimeout(timer);resizePending=false;markup=svg;return draw(signal);},cancel,dispose(){disposed=true;cancel();observer.disconnect();}};
}
