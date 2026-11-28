// A native modal keeps the workflow and both workspaces inert during loading.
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
  function requestCancel(callback,current){
    if(!callback || cancelling===current.token)return;
    cancelling=current.token;
    callback();
    render();
  }
  function render(){
    const active=[...jobs.entries()].filter(([,j])=>j.state==='loading').sort(([a],[b])=>(priority[b]||0)-(priority[a]||0));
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
      card.querySelector('[data-activity-title]').textContent=current.title||'Working';
      card.querySelector('[data-activity-detail]').textContent=stopping?'Cancelling…':current.detail||'Please wait…';
      const bar=card.querySelector('progress'),known=Number.isFinite(current.percent);
      if(known)bar.value=Math.max(0,Math.min(100,current.percent));else if(current.state==='loading')bar.removeAttribute('value');else bar.value=current.state==='success'?100:0;
      const seconds=Math.floor((Date.now()-current.started)/1000);
      const eta=current.etaSeconds;
      const timing=Number.isFinite(eta)?(eta<=5?'~5 s':eta<60?'~'+Math.ceil(eta/5)*5+' s':'~'+Math.ceil(eta/60)+' min')+' left in batch':seconds+' s elapsed';
      card.querySelector('[data-activity-value]').textContent=[known?`${Math.round(current.percent)}%`:'',current.state==='loading'?timing:''].filter(Boolean).join(' · ');
      bar.setAttribute('aria-label',(current.title||'Current operation')+(current.state==='loading'?(known?' — stage progress':' — progress unknown'):''));
    }
    if(active.length && !card.open)card.showModal();
  }
  const timer=setInterval(render,1000);
  return {busy:()=>card.open,focus(key){last=jobs.get(key)||last;render();},clear(key){jobs.delete(key);last=[...jobs.values()].sort((a,b)=>b.sequence-a.sequence)[0];render();},update(key,value){
    const previous=jobs.get(key),continuing=previous?.state==='loading';
    const job={...value,state:value.state||'loading',started:continuing?previous.started:Date.now(),token:continuing?previous.token:Symbol(),sequence:++sequence};
    jobs.set(key,job);last=job;render();
  },navigation(options){
    const availability=workflowAvailability(options);
    root.querySelectorAll('[data-workspace-step]').forEach(button=>{const item=availability[button.dataset.workspaceStep];button.disabled=item.disabled;button.dataset.tooltipDetail=item.reason;button.dataset.complete=String(!!item.complete);item.current?button.setAttribute('aria-current','step'):button.removeAttribute('aria-current');});
  },dispose(){clearInterval(timer);if(card.open)card.close();}};
}
