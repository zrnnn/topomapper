import {readBounded} from './data-budget.js';
import {retryAfterMs} from './request-retry.js';

function coordinate(value, limit){
  if(typeof value!=='number' && (typeof value!=='string' || !value.trim()))return null;
  const number=Number(value);
  return Number.isFinite(number) && Math.abs(number)<=limit?number:null;
}

// Photon (komoot) indexes the same OpenStreetMap data. It only answers
// when Nominatim is throttled, unreachable or unreadable, so the primary
// service keeps its policy-friendly single request per search.
// A Nominatim rate limit is honoured even while Photon answers: searches
// until then go to Photon only.
let nominatimPause=null;
export async function findPlaces(query, signal, fetchImpl=fetch){
  let failure;
  if(nominatimPause && nominatimPause.until>Date.now()){
    failure=Object.assign(new Error(nominatimPause.message),{retryMs:nominatimPause.until-Date.now()});
  }else{
    nominatimPause=null;
    try{return await searchNominatim(query,signal,fetchImpl);}
    catch(error){
      signal.throwIfAborted();
      if(error.retryMs)nominatimPause={until:Date.now()+error.retryMs,message:error.message};
      failure=error;
    }
  }
  try{return await searchPhoton(query,signal,fetchImpl);}
  catch{signal.throwIfAborted();throw failure;}
}
async function searchPhoton(query,signal,fetchImpl){
  const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
  const url=new URL('https://photon.komoot.io/api/');
  url.search=new URLSearchParams({q:query,limit:'5'});
  const response=await fetchImpl(url,{signal:requestSignal,credentials:'omit'});
  if(!response.ok){void response.body?.cancel().catch(()=>{});throw new Error('HTTP '+response.status);}
  const data=JSON.parse(new TextDecoder().decode(await readBounded(response,{maxBytes:128*1024,signal:requestSignal})));
  if(!Array.isArray(data?.features))throw new Error('Unexpected reply');
  const matches=[];
  for(const feature of data.features){
    const geometry=feature?.geometry,p=feature?.properties??{};
    const [lon,lat]=Array.isArray(geometry?.coordinates)?geometry.coordinates.map((v,i)=>coordinate(v,i?85.05112878:180)):[];
    // Address points carry no name, only street and house number.
    const name=p.name??[p.street,p.housenumber].filter(v=>typeof v==='string'&&v.trim()).join(' ');
    const parts=[name,p.city!==name?p.city:null,p.state,p.country].filter(v=>typeof v==='string'&&v.trim());
    const label=[...new Set(parts)].slice(0,3).join(', ').slice(0,300);
    if(lon==null || lat==null || !label)continue;
    let bounds=null;
    // Photon extents are [west, north, east, south].
    if(Array.isArray(p.extent) && p.extent.length===4){
      const [w,n,e,s]=p.extent.map((v,i)=>coordinate(v,i%2?85.05112878:180));
      if([s,n,w,e].every(Number.isFinite) && s<n && w<e && s<=lat && lat<=n && w<=lon && lon<=e)bounds=[[w,s],[e,n]];
    }
    matches.push({label,center:[lon,lat],bounds});
    if(matches.length===5)break;
  }
  if(data.features.length && !matches.length)throw new Error('No usable coordinates');
  return matches;
}
async function searchNominatim(query, signal, fetchImpl){
  const timeout=AbortSignal.timeout(8000);
  const requestSignal=AbortSignal.any([signal,timeout]);
  const url=new URL('https://nominatim.openstreetmap.org/search');
  url.search=new URLSearchParams({format:'json',q:query,limit:'5'});
  let results;
  try{
    const response=await fetchImpl(url,{signal:requestSignal,credentials:'omit'});
    if(!response.ok){
      void response.body?.cancel().catch(()=>{});
      if(response.status===429){
        const retryMs=retryAfterMs(response)||60000;
        throw Object.assign(new Error('The place search service has reached its request limit.'),{retryMs});
      }
      throw Object.assign(new Error('The place search service returned HTTP '+response.status+'.'),{status:response.status});
    }
    const bytes=await readBounded(response,{maxBytes:128*1024,signal:requestSignal});
    results=JSON.parse(new TextDecoder().decode(bytes));
  }catch(error){
    signal.throwIfAborted();
    if(timeout.aborted)throw new Error('The place search timed out. Retry or move the map.');
    if(error.retryMs || error.status)throw error;
    if(error instanceof TypeError)throw new Error('Could not reach place search. Check your connection or move the map.');
    throw new Error('The place search reply could not be read. Retry or move the map.');
  }
  if(!Array.isArray(results))throw new Error('Unexpected place search reply. Retry or move the map.');
  const matches=[];
  for(const item of results){
    const lon=coordinate(item?.lon,180),lat=coordinate(item?.lat,85.05112878);
    const label=typeof item?.display_name==='string'?item.display_name.trim().split(',',3).join(',').slice(0,300):'';
    if(lon===null || lat===null || !label)continue;
    let bounds=null;
    if(Array.isArray(item.boundingbox) && item.boundingbox.length===4){
      const [s,n,w,e]=item.boundingbox.map((value,i)=>coordinate(value,i<2?85.05112878:180));
      if([s,n,w,e].every(Number.isFinite) && s<n && w<e && s<=lat && lat<=n && w<=lon && lon<=e)bounds=[[w,s],[e,n]];
    }
    matches.push({label,center:[lon,lat],bounds});
    if(matches.length===5)break;
  }
  if(results.length && !matches.length)throw new Error('No usable map coordinates were returned. Try a nearby place or move the map.');
  return matches;
}
