// A native modal keeps the workflow and both workspaces inert during loading.
// A rough, honest range up front: starting estimates vary with provider
// speed, caches and building density, so show a span rather than a number.
export function expectationText(seconds){
  if(!(seconds>0)||!Number.isFinite(seconds))return 'This can take a while for large areas, cities and 3D models.';
  const label=value=>value<55?Math.max(10,Math.round(value/10)*10)+' s':Math.max(1,Math.round(value/60))+' min';
  const low=label(seconds*.6),high=label(seconds*1.8);
  if(seconds<20)return 'This usually takes a few seconds.';
  return 'This can take a while · usually '+(low===high?'about '+low:low+'–'+high)+'.';
}

export function workflowAvailability({ready=false,busy=false,exportBusy=false,view='area',step='2',wizard='area'}={}){
  const steps=['area','format','layers','preview','export'];
  const current=view==='preview'?(step==='3'?'export':'preview'):wizard;
  return Object.fromEntries(steps.map((key,index)=>[key,{
    disabled:exportBusy||(busy&&key!==current)||(key==='layers'&&wizard==='area'&&!ready)||
      (index>=3&&!ready),
    current:key===current,complete:index<steps.indexOf(current),
    reason:busy||exportBusy?'Wait for the current operation.':
      index>=3&&!ready?'Load your map layers first.':
      key==='layers'&&wizard==='area'&&!ready?'Choose a format first.':''
  }]));
}
export function createWorkspaceStatus(root=document){
  const [card]=root.querySelectorAll('.workspace-activity'),jobs=new Map();let sequence=0,last,cancelling;
  const cancel=card.querySelector('[data-activity-cancel]');
  const useLoaded=card.querySelector('[data-activity-use-loaded]');
  card.oncancel=event=>{event.preventDefault();cancel.click();};
  const priority={export:4,area:3,model:2,preview:1};
  let timer;
  function requestCancel(callback,current){
    if(!callback || cancelling===current.token)return;
    cancelling=current.token;
    callback();
    render();
  }
  function render(){
    const active=[...jobs.entries()].filter(([,j])=>j.state==='loading').sort(([a],[b])=>(priority[b]||0)-(priority[a]||0));
    if(active.length && !root.hidden){
      timer??=setInterval(render,1000);
    }else if(timer!==undefined){
      clearInterval(timer);timer=undefined;
    }
    const current=active[0]?.[1]||last;
    if(!active.length){
      if(card.open)card.close();
      cancelling=null;
    }
    if(current){
      const stopping=active.length && cancelling===current.token;
      cancel.disabled=!current.cancel || !!stopping;
      cancel.onclick=()=>requestCancel(current.cancel,current);
      useLoaded.hidden=!current.useLoaded;
      useLoaded.disabled=!!stopping;
      useLoaded.onclick=()=>requestCancel(current.useLoaded,current);
      card.dataset.activityState=current.state;
      const title=stopping?'Cancelling…':current.title||'Working';
      const heading=card.querySelector('[data-activity-title]');
      if(heading.textContent!==title)heading.textContent=title;
      const {percent,etaSeconds:eta,overall,searchSeconds}=current.readProgress?.()??current;
      const bar=card.querySelector('progress'),known=Number.isFinite(percent);
      if(known)bar.value=Math.max(0,Math.min(100,percent));else if(current.state==='loading')bar.removeAttribute('value');else bar.value=current.state==='success'?100:0;
      const now=Date.now(),seconds=Math.floor((now-current.started)/1000);
      const remaining=Number.isFinite(eta)?eta-(current.readProgress?0:(now-current.updatedAt)/1000):null;
      const timeLabel=value=>value<60?Math.max(5,Math.ceil(value/5)*5)+' s':Math.ceil(value/30)/2+' min';
      const timing=remaining>0
        ? '~'+timeLabel(remaining)+(overall?' left':' left in batch')
        : seconds+' s elapsed'+(searchSeconds?` · Building search up to ${timeLabel(searchSeconds)}`:'');
      const hint=card.querySelector('[data-activity-hint]');
      if(hint){
        const text=current.state==='loading'?expectationText(current.expectedSeconds):'';
        hint.hidden=!text;
        if(hint.textContent!==text)hint.textContent=text;
      }
      card.querySelector('[data-activity-value]').textContent=[known?`${Math.round(percent)}%`:'',current.state==='loading'?timing:''].filter(Boolean).join(' · ');
      bar.setAttribute('aria-label',(current.title||'Current operation')+(current.state==='loading'?(known?(overall?' — overall progress':' — stage progress'):' — progress unknown'):''));
    }
    if(active.length && !card.open)card.showModal();
  }
  const visibility=()=>{
    card.dataset.background=String(!!root.hidden);
    render();
  };
  root.addEventListener?.('visibilitychange',visibility);
  visibility();
  return {busy:()=>card.open,focus(key){last=jobs.get(key)||last;render();},clear(key){jobs.delete(key);last=[...jobs.values()].sort((a,b)=>b.sequence-a.sequence)[0];render();},update(key,value){
    const previous=jobs.get(key),continuing=previous?.state==='loading',now=Date.now();
    const job={...value,state:value.state||'loading',started:continuing?previous.started:now,updatedAt:now,token:continuing?previous.token:Symbol(),sequence:++sequence,
      expectedSeconds:value.expectedSeconds??(continuing?previous.expectedSeconds:undefined)};
    jobs.set(key,job);last=job;render();
  },navigation(options){
    const availability=workflowAvailability(options);
    root.querySelectorAll('[data-workspace-step]').forEach(button=>{const item=availability[button.dataset.workspaceStep];button.disabled=item.disabled;button.dataset.tooltipDetail=item.reason;button.dataset.complete=String(!!item.complete);item.current?button.setAttribute('aria-current','step'):button.removeAttribute('aria-current');});
  },dispose(){clearInterval(timer);root.removeEventListener?.('visibilitychange',visibility);if(card.open)card.close();}};
}
