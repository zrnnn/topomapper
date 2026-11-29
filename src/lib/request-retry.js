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
