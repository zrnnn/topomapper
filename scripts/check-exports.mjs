// Run against the production site. Only third-party map responses use fixtures.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import JSZip from 'jszip';

// The app checks Overpass mirrors with a one-node query before the first
// real request. Answer it like a healthy server so each scenario still
// exercises the responses of the real map queries.
function answerMirrorCheck(route){
  const request=route.request();
  if(request.method()!=='POST')return null;
  const query=new URLSearchParams(request.postData()||'').get('data')||'';
  return query.includes('node(1);out ids')?route.fulfill({json:{osm3s:{timestamp_osm_base:'2026-01-01T00:00:00Z'},elements:[]}}):null;
}

const url = process.env.TOPOMAPPER_URL || 'http://127.0.0.1:4173/topomapper/';
const directory = process.env.EXPORT_DIR || await mkdtemp(join(tmpdir(), 'topomapper-exports-'));
await mkdir(directory, {recursive:true});
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,
  args:['--enable-unsafe-swiftshader']});
try {
  const context = await browser.newContext({viewport:{width:1440,height:960},acceptDownloads:true});
  context.setDefaultTimeout(30000);
  const page = await context.newPage();
  const errors = [];
  const downloads = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  page.on('pageerror', error => errors.push(error.message));
  const tile = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0,0,256,256);
    gradient.addColorStop(0,'rgb(128,0,0)');
    gradient.addColorStop(1,'rgb(128,150,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0,0,256,256);
    return canvas.toDataURL().split(',')[1];
  });
  const geometry = points => points.map(([x,y])=>({lon:10.7498+x*.001,lat:47.5576+y*.001}));
  const rectangle = (x,y,w,h) => geometry([[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]]);
  const elements = [
    {type:'relation',id:1,tags:{natural:'water',type:'multipolygon'},members:[
      {type:'way',ref:20,role:'outer',geometry:rectangle(-1,-1,2,2)},
      {type:'way',ref:21,role:'inner',geometry:rectangle(-.7,-.7,.4,.5)}]},
    {type:'way',id:2,tags:{landuse:'forest'},geometry:rectangle(-2,-1,1.4,2)},
    {type:'way',id:3,tags:{highway:'primary'},geometry:geometry([[-3,0],[3,0]])},
    {type:'way',id:4,tags:{building:'yes',height:'18'},geometry:rectangle(1,.5,.6,.5)},
    {type:'way',id:5,tags:{waterway:'river'},geometry:geometry([[0,0],[2,2]])},
    {type:'node',id:6,lat:47.5576,lon:10.7498,tags:{place:'town',name:'München & <Ufer>'}}
  ];
  let waterAvailable=false;
  const retryQueries=[];
  await context.route('**/*', async route => {
    const mirrorCheck=answerMirrorCheck(route);if(mirrorCheck)return mirrorCheck;
    const request = route.request(), target = new URL(request.url());
    if(target.hostname==='3dmr.eu' && target.pathname==='/api/search/full')return route.fulfill({json:[]});
    if (target.origin === new URL(url).origin) return route.continue();
    if (request.method()==='POST') {
      const query=new URLSearchParams(request.postData()).get('data');
      if(waterAvailable)retryQueries.push(query);
      if(!waterAvailable && query.includes('coastline')){
        if(target.hostname==='overpass-api.de')return route.fulfill({status:502,body:''});
        if(target.hostname==='maps.mail.ru')return route.fulfill({status:504,body:''});
        return route.fulfill({json:{remark:'runtime error: Query timed out',elements:[]}});
      }
      return route.fulfill({json:{elements}});
    }
    if (target.pathname.endsWith('.png')) return route.fulfill({contentType:'image/png',body:Buffer.from(tile,'base64')});
    return route.abort();
  });
  await page.goto(url,{waitUntil:'networkidle'});
  const click = selector => page.locator(selector).click();
  const ready = () => page.waitForFunction(()=>document.querySelector('#modal').classList.contains('open') && !document.querySelector('#btnGen').disabled);
  const step = async target => {
    if(target==='export')return click('[data-workspace-step="export"]');
    if(await page.locator('#modal').getAttribute('data-mode')===target)return click('[data-workspace-step="preview"]');
    await click('[data-workspace-step="format"]');
    await click('#choose'+target);
    await click('#btnGen');
    if(target==='2d')await page.locator('#load-labels').check();
    await click('#btnGen');
    await ready();
  };
  await page.locator('#btnGen:enabled').waitFor({state:'visible'});
  const tooltip=page.locator('#control-tooltip');
  const rail=page.locator('.studio-steps button');
  assert.deepEqual(await rail.evaluateAll(buttons=>buttons.map(button=>[button.getAttribute('aria-label'),button.textContent.trim()])),
    [['Area','1'],['Format','2'],['Layers','3'],['Preview','4'],['Export','5']]);
  for(const button of await rail.all()){
    const key=await button.getAttribute('data-workspace-step'),icon=button.locator('svg');
    assert.ok(await icon.evaluate(el=>el.clientWidth>=27 && el.querySelector('use').getBBox().width>15));
    assert.ok((await icon.locator('use').getAttribute('href')).endsWith('/illustrations/workflow.svg#'+key));
  }
  await page.locator('[data-workspace-step="preview"]').hover();
  await tooltip.waitFor({state:'visible'});
  assert.match(await tooltip.textContent(),/Load your map layers first/);
  await page.keyboard.press('Escape');
  await tooltip.waitFor({state:'hidden'});
  await page.locator('[data-workspace-step="area"]').focus();
  await page.keyboard.press('Tab');
  await tooltip.waitFor({state:'visible'});
  assert.match(await tooltip.textContent(),/Choose a 2D map or a 3D print/);
  await click('#providerOptions > summary');
  // This fixture provides Overpass and terrain responses. Vector fallback is
  // covered separately with fixtures that include overlapping footprints.
  await page.selectOption('#mapDetailSource','raw');
  await page.selectOption('#overpassProvider','NextGIS');
  await page.fill('#overpassKey','test-only');
  await page.selectOption('#overpassProvider','Geofabrik');
  assert.equal(await page.inputValue('#overpassKey'),'');
  await page.selectOption('#overpassProvider','');
  assert.equal(await page.locator('#overpassKey').count(),0);
  await click('#providerOptions > summary');
  await click('#btnGen');
  const cards=await page.locator('#formatChoice .purpose-card').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
  assert.ok(cards[1].top>=cards[0].bottom&&cards[1].left===cards[0].left);
  const selectedFormat=await page.locator('.purpose-card[aria-pressed=true]').getAttribute('id');
  await click('.studio-help');
  const guide=page.frameLocator('.guide-dialog iframe');
  const coverMotion=guide.locator('.cover-motion');
  await coverMotion.click();
  assert.ok(await coverMotion.locator('input').isChecked());
  const guideMotion=guide.locator('.world-scene');
  assert.ok(await guideMotion.evaluate(svg=>{
    const animations=svg.getAnimations({subtree:true});
    return animations.length>0&&animations.every(a=>a.playState==='paused');
  }),'The guide illustration can pause without client-side JavaScript');
  await coverMotion.click();
  await guide.getByRole('link',{name:/Frequently asked questions/}).first().click();
  await guide.locator('#help details summary').first().click();
  assert.ok(await guide.locator('#help details[open] p').first().isVisible());
  await page.keyboard.press('Escape');
  await page.locator('.guide-dialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('.purpose-card[aria-pressed=true]').getAttribute('id'),selectedFormat);
  await click('#btnGen');
  for (const box of await page.locator('#purposeDialog input[type=checkbox]:enabled').all()) await box.check();
  await click('#btnGen');
  await ready();
  const source=page.locator('#terrainSource');
  assert.match(await source.textContent(),/water areas:.*timed out.*504/);
  assert.ok(await page.locator('#retryMapLayers').isVisible());
  async function preparePrintable(){
    await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  const zoom=page.locator('#previewZoomValue');
  await click('#previewZoomIn');
  assert.equal(await zoom.textContent(),'120%');
  await page.locator('#preview3d canvas').hover();
  await page.mouse.wheel(0,100);
  await page.waitForFunction(()=>parseInt(document.querySelector('#previewZoomValue').textContent)<120);
  await click('#previewZoomFit');
  assert.equal(await zoom.textContent(),'100%');

    await page.locator('#prepareModel').evaluate(button=>button.click());
    await page.waitForFunction(()=>!document.querySelector('#exportModel').disabled || !document.querySelector('#modelError').hidden,null,{timeout:90000});
  }
  await step('3d');
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  const orbitCanvas=page.locator('#preview3d canvas');
  const bounds=await orbitCanvas.boundingBox();
  const x=bounds.x+bounds.width/2,y=bounds.y+bounds.height/2;
  const tiltDown=async()=>{
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x,y-bounds.height*.19,{steps:5});
    await page.mouse.up();
    return orbitCanvas.screenshot();
  };
  const initialView=await orbitCanvas.screenshot(),horizon=await tiltDown();
  assert.ok(!initialView.equals(horizon),'Dragging tilts the map toward the horizon');
  assert.ok(horizon.equals(await tiltDown()),'A second downward tilt stays at the horizon');
  await click('#previewZoomFit');
  assert.deepEqual(await page.locator('#model-resolution option').allTextContents(),['Draft','Balanced','Fine','Ultra']);
  const meshQuality=page.locator('#model-resolution');
  assert.equal(await meshQuality.getAttribute('aria-describedby'),'modelResolutionHelp');
  await meshQuality.hover();
  await meshQuality.press('Space');
  assert.ok(await tooltip.isHidden());
  await page.keyboard.press('Escape');
  await page.selectOption('#model-resolution',{label:'Ultra'});
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  await step('export');
  const warning=page.locator('#exportCoverageWarning');
  assert.match(await warning.innerText(),/Incomplete map coverage for water areas\./);
  const partial=await JSZip.loadAsync(await download('#prepareExportModel','partial.3mf'));
  const partialParts=await partial.file('Metadata/model_settings.config').async('string');
  for(const name of ['Terrain','Green areas','Rivers','Roads','Buildings'])assert.ok(partialParts.includes('value="'+name+'"'));
  assert.doesNotMatch(partialParts,/value="Water"/);
  assert.ok(await warning.isVisible());
  assert.ok(await page.locator('#modelError').isHidden());
  await step('2d');
  await step('export');
  assert.match(await warning.innerText(),/water areas/);
  const partialSvg=await download('#btnSVG','partial.svg');
  assert.match(partialSvg.toString(),/<svg/);
  await step('2d');
  waterAvailable=true;
  await click('#retryMapLayers');
  await ready();
  assert.equal(await page.locator('#retryMapLayers').isVisible(),false);
  assert.doesNotMatch(await source.textContent(),/unavailable|timed out|502|504/);
  assert.equal(retryQueries.length,1,'Retry should fetch only the failed water layer');
  assert.match(retryQueries[0],/coastline/);
  async function download(selector, name) {
    const pending = page.waitForEvent('download',{timeout:90000});
    await click(selector);
    await (await pending).saveAs(join(directory,name));
    const file = await readFile(join(directory,name));
    assert.ok(file.length>0,name);
    return file;
  }
  await step('export');
  assert.ok(await warning.isHidden(),'Retry should clear the incomplete coverage warning');
  const cleanDxf=await download('#btnDXF','without-frame.dxf');
  assert.match(cleanDxf.toString(), /\n999\nGenerated by Topomapper\.[^\n]+terms\.txt\n/);
  assert.doesNotMatch(cleanDxf.toString(),/\nFRAME\r?\n/);
  await click('.vector-options > summary');
  await page.locator('#vectorFrame').check();
  await page.evaluate(()=>{
    const post=Worker.prototype.postMessage;
    window.dxfDrawingProbe={messages:[],expire:false};
    Worker.prototype.postMessage=function(message,...args){
      if(message.type==='drawing-dxf'){
        const probe=window.dxfDrawingProbe;
        probe.messages.push(message.payload.drawing?'geometry':'key');
        if(probe.expire&&!message.payload.drawing){
          message={...message,payload:{...message.payload,key:'expired drawing'}};
        }
      }
      return post.call(this,message,...args);
    };
    window.restoreDxfDrawingProbe=()=>{Worker.prototype.postMessage=post;};
  });
  let original;
  try{
    original=await download('#btnDXF','map.dxf');
    assert.deepEqual(await page.evaluate(()=>window.dxfDrawingProbe.messages),['key']);
    await page.evaluate(()=>{window.dxfDrawingProbe.expire=true;});
    const repro=await download('#btnDXF','after-drawing-cache-miss.dxf');
    assert.deepEqual(await page.evaluate(()=>window.dxfDrawingProbe.messages),['key','key','geometry']);
    assert.deepEqual(repro,original,'A worker cache miss must preserve the exported DXF');
  }finally{await page.evaluate(()=>window.restoreDxfDrawingProbe());}
  await step('2d');
  await page.locator('#refreshPreview').evaluate(button=>button.click());
  await page.locator('#contourDensity').evaluate(slider=>{
    slider.value='10';
    slider.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await step('export');
  const edited = await download('#btnDXF','edited.dxf');
  const lines = file => file.toString().split('\nLWPOLYLINE\n').length-1;
  assert.ok(lines(edited)>0 && lines(edited)<lines(original),'Export must read the edited contour density');
  const png = await download('#btnPNG','map.png');
  assert.ok(png.includes(Buffer.from('tEXtSoftware\0Generated by Topomapper. Software (c) zrnnn.')));
  assert.equal(png.readUInt32BE(0),0x89504e47);
  assert.equal(png.readUInt32BE(16),2363,'Default PNG should target 300 DPI at the chosen size');
  assert.equal(await page.locator('#pngResVal').textContent(),'300 DPI');
  const density=png.indexOf(Buffer.from('pHYs'));
  assert.ok(density>0);
  assert.ok(Math.abs(png.readUInt32BE(16)*1000/png.readUInt32BE(density+4)-200)<.05);
  assert.ok(Math.abs(png.readUInt32BE(20)*1000/png.readUInt32BE(density+8)-140)<.05);
  const fullSvg=(await download('#btnSVG','all-layers.svg')).toString();
  assert.match(fullSvg, /<metadata>.*<dc:description>Generated by Topomapper\..*terms\.txt<\/dc:description>.*<\/metadata>/);
  const riverPaths=svg=>[...(svg.match(/<g id="rivers"[^>]*>(.*?)<\/g>/s)?.[1]??'').matchAll(/<path d="([^"]+)"/g)].map(([,d])=>d);
  for(const group of ['waterAreas','greenAreas','roads','rivers','buildings'])assert.ok(fullSvg.includes('id="'+group+'"'),group);
  assert.ok(riverPaths(fullSvg).length);
  assert.match(fullSvg,/<path id="frameOutline"[^>]+fill="none"/);
  assert.doesNotMatch(fullSvg,/id="previewBackground"|clip-path=/);
  await page.locator('#vectorFrame').uncheck();
  await page.locator('#svgBackground').check();
  assert.match((await download('#btnSVG','with-background.svg')).toString(),/id="previewBackground"/);
  await page.locator('#svgBackground').uncheck();
  await step('2d');
  await page.evaluate(()=>{
    const create=URL.createObjectURL;
    URL.createObjectURL=function(blob){
      if(blob.type==='image/svg+xml')void blob.text().then(text=>{window.waterPreviewMarkup=text;});
      return create.call(URL,blob);
    };
    window.restoreWaterPreviewProbe=()=>{URL.createObjectURL=create;};
  });
  await page.locator('#waterAreaToggle').evaluate(b=>b.click());
  await page.locator('#renderPreview').evaluate(button=>button.click());
  await page.waitForFunction(old=>{
    const text=window.waterPreviewMarkup;
    if(!text)return false;
    const doc=new DOMParser().parseFromString(text,'image/svg+xml');
    const paths=[...doc.querySelectorAll('#rivers path')].map(path=>path.getAttribute('d'));
    return paths.length&&JSON.stringify(paths)!==JSON.stringify(old);
  },riverPaths(fullSvg));
  const previewRivers=riverPaths(await page.evaluate(()=>window.waterPreviewMarkup));
  await page.evaluate(()=>window.restoreWaterPreviewProbe());
  await step('export');
  const withoutWater=(await download('#btnSVG','without-water.svg')).toString();
  assert.doesNotMatch(withoutWater,/id="waterAreas"/);
  assert.ok(riverPaths(withoutWater).length);
  assert.notDeepEqual(riverPaths(withoutWater),riverPaths(fullSvg),'Hiding water restores the full river path');
  assert.deepEqual(riverPaths(withoutWater),previewRivers,'The visible river paths match the downloaded SVG');
  await download('#btnDXF','without-water.dxf');
  const dry=await download('#btnPNG','without-water.png');
  const changed=await page.evaluate(async files=>{
    const pixels=await Promise.all(files.map(async base64=>{
      const image=await createImageBitmap(await (await fetch('data:image/png;base64,'+base64)).blob());
      const canvas=new OffscreenCanvas(image.width,image.height),ctx=canvas.getContext('2d');
      ctx.drawImage(image,0,0);image.close();return ctx.getImageData(0,0,canvas.width,canvas.height).data;
    }));
    let n=0;
    for(let i=0;i<pixels[0].length;i+=4)if([0,1,2].some(c=>pixels[0][i+c]!==pixels[1][i+c]))n++;
    return n;
  },[png,dry].map(file=>file.toString('base64')));
  assert.ok(changed>10,'Water visibility must change pixels in the downloaded PNG');
  for (const preset of ['contours','buildings','shaded']) {
    await step('2d');
    await page.locator(`[data-preset="${preset}"]`).evaluate(button=>button.click());
    await step('export');
    const svg = await download('#btnSVG',preset+'.svg');
    const image = await page.evaluate(text => {
      const doc = new DOMParser().parseFromString(text,'image/svg+xml');
      return {errors:doc.getElementsByTagName('parsererror').length,width:doc.documentElement.getAttribute('width'),
        paths:doc.querySelectorAll('path').length,shading:doc.querySelector('image')?.getAttributeNS('http://www.w3.org/1999/xlink','href')?.startsWith('data:image/png')};
    },svg.toString());
    assert.equal(image.errors,0); assert.equal(image.width,'200mm'); assert.ok(image.paths>1);
    if (preset==='shaded') assert.equal(image.shading,true);
    assert.doesNotMatch(svg.toString(),/id="previewBackground"|id="frameOutline"/);
  }
  await step('2d');
  await page.locator('#roadWidth').evaluate(slider=>{
    slider.value='0.05';
    slider.dispatchEvent(new Event('input',{bubbles:true}));
  });
  if(!await page.locator('#roadToggle').evaluate(el=>el.classList.contains('on')))await page.locator('#roadToggle').evaluate(el=>el.click());
  await step('export');
  const thinSvg=(await download('#btnSVG','fine-strokes.svg')).toString();
  assert.match(thinSvg,/<g id="roads"[^>]*><path [^>]*stroke-width="0\.072"/);
  assert.match((await download('#btnDXF','fine-strokes.dxf')).toString(),/ROADS_PRIMARY/);
  await page.locator('#pngResRange').fill('5000');
  assert.equal(await page.locator('#pngResVal').textContent(),'635 DPI');
  await page.evaluate(()=>{
    const encode=HTMLCanvasElement.prototype.toBlob;
    const send=Worker.prototype.postMessage;
    const pngCheck={pageEncodes:0,disableWorker:false,restore(){
      HTMLCanvasElement.prototype.toBlob=encode;
      Worker.prototype.postMessage=send;
      delete window.pngCheck;
    }};
    window.pngCheck=pngCheck;
    HTMLCanvasElement.prototype.toBlob=function(...args){
      pngCheck.pageEncodes++;
      return Reflect.apply(encode,this,args);
    };
    Worker.prototype.postMessage=function(message,...args){
      if(pngCheck.disableWorker&&message.type==='drawing-png')throw new Error('Simulated worker canvas unavailable');
      return Reflect.apply(send,this,[message,...args]);
    };
  });
  try{
    const printPng=await download('#btnPNG','high-resolution.png');
    assert.equal(printPng.readUInt32BE(16),5000);
    assert.equal(printPng.readUInt32BE(20),3500);
    assert.equal(await page.evaluate(()=>window.pngCheck.pageEncodes),0,'Supported PNG rendering should encode in the worker');
    await page.evaluate(()=>{window.pngCheck.disableWorker=true;});
    await page.locator('#pngResRange').fill('1800');
    const fallback=await download('#btnPNG','png-fallback.png');
    assert.equal(fallback.readUInt32BE(16),1800);
    assert.equal(fallback.readUInt32BE(20),1260);
    assert.equal(await page.evaluate(()=>window.pngCheck.pageEncodes),1,'A failed worker should fall back to page canvas');
  }finally{await page.evaluate(()=>window.pngCheck.restore());}

  await step('2d');
  await page.evaluate(()=>{
    for(const id of ['contourToggle','buildingToggle','greenAreaToggle','waterAreaToggle','roadToggle','riverToggle','labelToggle','pngLayerToggle']){
      const button=document.getElementById(id);
      if(button.classList.contains('on'))button.click();
    }
  });
  await step('export');
  const emptyDrawingCount=downloads.length;
  for(const format of ['DXF','SVG']){
    await click('#btn'+format);
    await page.waitForFunction(label=>document.querySelector('#exportStatusLabel').textContent===label+' · The drawing is empty',format);
    assert.match(await page.locator('#exportErrorAction').textContent(),/Enable a layer with data/);
    assert.equal(downloads.length,emptyDrawingCount);
  }

  await step('3d');
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  assert.ok(await page.locator('#model-relief').isHidden(),'Layer adjustments should start collapsed');
  await click('.model-adjustments > summary');
  await page.selectOption('#model-adjustment-layer','roads');
  assert.ok(await page.locator('#model-relief').isHidden());
  assert.ok(await page.locator('#model-roadWidth').isVisible());
  await page.locator('#model-roadWidth').fill('150');
  assert.equal(await page.locator('#model-roadWidth-value').textContent(),'150%');
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  await page.selectOption('#model-adjustment-layer','rivers');
  assert.equal(await page.locator('#model-riverWidth-value').textContent(),'100%');
  const customColors=[
    ['terrain','Terrain','#d0bfa6'],
    ['green','Green areas','#467852'],
    ['water','Water','#356eac'],
    ['rivers','Rivers','#54a9c4'],
    ['roads','Roads','#493e37'],
    ['buildings','Buildings','#c87146']
  ];
  for(const [layer,,color] of customColors){
    await page.selectOption('#model-adjustment-layer',layer);
    await page.locator('#model-layer-color').fill(color);
  }
  await page.selectOption('#model-adjustment-layer','rivers');
  assert.equal(await page.inputValue('#model-layer-color'),'#54a9c4');
  await step('export');
  assert.ok(await page.locator('#prepareExportModel').isVisible());
  assert.equal(await page.locator('#exportStatusLabel').textContent(),'Ready to prepare');
  assert.match(await page.locator('#filamentSummary').textContent(),/Estimated.*6 PLA spools/);
  const previousDownloads=downloads.length;
  await page.locator('#prepareExportModel').evaluate(button=>{
    button.click();
    const cancel=document.querySelector('#cancelLoading');
    if(!cancel.closest('dialog').open || cancel.disabled)throw new Error('Cancel action missing during preparation');
    cancel.click();
  });
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent==='Cancelled');
  assert.equal(downloads.length,previousDownloads);
  assert.ok(await page.locator('#prepareExportModel').isEnabled());
  for (const format of ['3mf','stl','obj']) {
    await page.selectOption('#model-format',format);
    const action=format==='3mf'?'#prepareExportModel':'#exportModel';
    assert.equal(await page.locator(action).textContent(),(format==='3mf'?'Prepare & download ':'Download ')+format.toUpperCase());
    assert.equal(await page.locator('#modelFilaments').isVisible(),format==='3mf');
    if(format==='stl'){
      const completedDownloads=downloads.length;
      await page.evaluate(()=>{
        const {postMessage,terminate}=Worker.prototype;
        const probe=window.encodingCancelProbe={worker:null,terminated:false};
        Worker.prototype.postMessage=function(message,...options){
          if(message.type==='model-export'&&message.payload.format==='stl'){
            probe.worker=this;
            return;
          }
          return Reflect.apply(postMessage,this,[message,...options]);
        };
        Worker.prototype.terminate=function(){
          if(this===probe.worker)probe.terminated=true;
          return Reflect.apply(terminate,this,[]);
        };
        window.restoreEncodingCancelProbe=()=>{
          Worker.prototype.postMessage=postMessage;
          Worker.prototype.terminate=terminate;
        };
      });
      try{
        await click(action);
        await page.waitForFunction(()=>!!window.encodingCancelProbe.worker);
        await click('#cancelLoading');
        await page.waitForFunction(()=>document.querySelector('#exportStatusLabel').textContent==='Cancelled');
        assert.ok(await page.evaluate(()=>window.encodingCancelProbe.terminated));
        assert.equal(downloads.length,completedDownloads);
        assert.ok(await page.locator(action).isEnabled(),'Cancelling encoding must preserve the printable model');
      }finally{await page.evaluate(()=>window.restoreEncodingCancelProbe());}
    }
    const file = await download(action,'map.'+format);
    if (format==='stl') assert.match(file.subarray(0,80).toString('ascii'), /Topomapper mm \(c\) zrnnn/);
    if (format==='obj') assert.match(file.toString(), /^# Generated by Topomapper\..*terms\.txt$/m);
    if (format==='stl') assert.equal(file.length,84+50*file.readUInt32LE(80));
    if (format==='obj') assert.match(file.toString(),/^f \d+ \d+ \d+$/m);
    if (format==='3mf') {
      const second=await download('#modelFileLink','download-again.3mf');
      assert.ok(file.equals(second),'The download link should reuse the generated file');
      const zip = await JSZip.loadAsync(file);
      const names = await zip.file('Metadata/model_settings.config').async('string');
      const project=JSON.parse(await zip.file('Metadata/project_settings.config').async('string'));
      const palette=customColors.map(([, ,color])=>color.toUpperCase());
      assert.deepEqual(project.filament_colour,palette);
      assert.equal(await page.locator('#filamentSummary').textContent(),'6 PLA spools');
      assert.match(await page.locator('#filamentFootprint').textContent(),/mm.*prime tower/);
      assert.deepEqual(await page.locator('#filamentList li').allTextContents(),customColors.map(([,name,color])=>name+' · '+color.toUpperCase()));
      assert.deepEqual(project.default_filament_colour,palette);
      assert.deepEqual(project.filament_type,palette.map(()=>'PLA'));
      assert.deepEqual(project.filament_settings_id,palette.map(()=>'Generic PLA'));
      const xml = await zip.file('3D/3dmodel.model').async('string');
      assert.match(xml, /<metadata name="LicenseTerms" preserve="true">Generated by Topomapper\..*?terms\.txt<\/metadata>/);
      // Resolve the color by mesh ID, so a correct palette attached to the
      // wrong layer still fails the check.
      const materials=[...xml.matchAll(/<base name="([^"]+)" displaycolor="([^"]+)"\/>/g)];
      const groups=new Map([...xml.matchAll(/<m:colorgroup id="(\d+)"><m:color color="([^"]+)"\/><\/m:colorgroup>/g)].map(([,id,color])=>[id,color]));
      const objects=new Map([...xml.matchAll(/<object id="(\d+)" name="([^"]+)" type="model" pid="\d+" pindex="(\d+)"><mesh>(.*?)<\/mesh>/g)]
        .map(([,id,name,defaultIndex,mesh])=>[name,{id,defaultIndex,mesh}]));
      for(const [index,[,name,color]] of customColors.entries()){
        assert.ok(objects.has(name),name);
        const {id,defaultIndex,mesh}=objects.get(name);
        const rgba=color.toUpperCase()+'FF';
        assert.deepEqual(materials[Number(defaultIndex)].slice(1),[`Generic PLA ${color.toUpperCase()}`,rgba]);
        const faces=[...mesh.matchAll(/<triangle [^>]+ pid="(\d+)" p1="(\d+)"/g)];
        assert.ok(faces.length&&faces.every(([,group,property])=>groups.get(group)===rgba&&property==='0'),name);
        assert.ok(names.includes(`<part id="${id}" subtype="normal_part"><metadata key="name" value="${name}"/><metadata key="extruder" value="${index+1}"/>`));
      }
    }
  }
  assert.equal(downloads.length-previousDownloads,4);
  await page.evaluate(()=>{
    const send=Worker.prototype.postMessage;
    window.printableDisplayPayload=null;
    Worker.prototype.postMessage=function(message,...options){
      if(message.type==='model-display'){
        const {mesh,parts}=message.payload;
        this.addEventListener('message',({data})=>{
          window.printableDisplayPayload={
            hasFusedMesh:!!mesh,partNames:parts?.map(part=>part.name),hasDisplay:!!data.result?.indices?.length
          };
        },{once:true});
      }
      return Reflect.apply(send,this,[message,...options]);
    };
    window.restorePrintableDisplayProbe=()=>{Worker.prototype.postMessage=send;};
  });
  try{
    await step('3d');
    await page.waitForFunction(()=>window.printableDisplayPayload);
    assert.deepEqual(await page.evaluate(()=>window.printableDisplayPayload),{
      hasFusedMesh:false,partNames:customColors.map(([,name])=>name),hasDisplay:true
    },'A model prepared for download sends only the named colored parts when reopening its preview');
  }finally{await page.evaluate(()=>window.restorePrintableDisplayProbe());}
  await click('#updateModel');
  await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
  await page.evaluate(()=>{
    const send=Worker.prototype.postMessage;
    window.printableRecolorJobs=0;
    window.previewRecolorJobs=0;
    window.printableRecolorFiles=[];
    Worker.prototype.postMessage=function(message,...options){
      if(message.type==='model')window.printableRecolorJobs++;
      if(message.type==='model-preview')window.previewRecolorJobs++;
      if(message.type==='model-export')window.printableRecolorFiles.push(message.payload.format);
      return Reflect.apply(send,this,[message,...options]);
    };
    window.restorePrintableRecolorProbe=()=>{Worker.prototype.postMessage=send;};
  });
  try{
    await page.selectOption('#model-adjustment-layer','rivers');
    await click('#previewZoomIn');
    const zoomBeforeColor=await page.locator('#previewZoomValue').textContent();
    const canvas=page.locator('#preview3d canvas');
    const previewBeforeColor=await canvas.screenshot();
    await page.locator('#model-layer-color').fill('#884422');
    await page.waitForFunction(()=>document.querySelector('#modelTitle').textContent.includes('Quick preview ready'));
    assert.equal(await page.evaluate(()=>window.previewRecolorJobs),0,'A color edit should keep the quick preview geometry');
    assert.equal(await page.locator('#previewZoomValue').textContent(),zoomBeforeColor,'A color edit keeps the camera zoom');
    assert.notDeepEqual(await canvas.screenshot(),previewBeforeColor,'The selected layer changes color on screen');
    await step('export');
    await page.selectOption('#model-format','3mf');
    const recolored=await JSZip.loadAsync(await download('#prepareExportModel','recolored.3mf'));
    const original=await JSZip.loadAsync(await readFile(join(directory,'map.3mf')));
    const modelXml=zip=>zip.file('3D/3dmodel.model').async('string');
    const geometry=xml=>xml.match(/<vertex [^>]+\/>|<triangle v1="\d+" v2="\d+" v3="\d+"/g);
    const [oldXml,newXml]=await Promise.all([modelXml(original),modelXml(recolored)]);
    assert.deepEqual(geometry(newXml),geometry(oldXml),'Recoloring keeps the prepared vertices and triangles');
    const palette=JSON.parse(await recolored.file('Metadata/project_settings.config').async('string')).filament_colour;
    assert.deepEqual(palette,customColors.map(([layer,,color])=>layer==='rivers'?'#884422':color.toUpperCase()));
    assert.equal(await page.evaluate(()=>window.printableRecolorJobs),0,'A color edit should not rebuild printable solids');
    for(const format of ['stl','obj']){
      await page.selectOption('#model-format',format);
      const file=await download('#exportModel','recolored.'+format);
      assert.deepEqual(file,await readFile(join(directory,'map.'+format)));
    }
    assert.deepEqual(await page.evaluate(()=>window.printableRecolorFiles),['3mf'],'Only the color-aware file needs re-encoding');
  }finally{await page.evaluate(()=>window.restorePrintableRecolorProbe());}
  await click('[data-workspace-step="area"]');
  await page.setViewportSize({width:390,height:844});
  await click('#btnGen');
  await click('#choose3d');
  await click('#btnGen');
  for(const box of await page.locator('#purposeDialog input[type=checkbox]').all()){
    if(await box.isEnabled()&&await box.isVisible())await box.uncheck();
  }
  assert.ok(await page.locator('#btnGen').isDisabled());
  assert.match(await page.locator('#areaPolicyWarning').textContent(),/Select at least one layer/);
  await page.locator('#load-terrain').check();
  const queryCount=retryQueries.length;
  await click('#btnGen');
  await ready();
  assert.match(await source.textContent(),/No map layers requested/);
  assert.equal(await page.locator('#model-resolution option:checked').textContent(),'Ultra');
  if(await page.locator('.model-adjustments').getAttribute('open')===null){
    await click('.model-adjustments > summary');
  }
  assert.equal(await page.inputValue('#model-adjustment-layer'),'terrain');
  assert.ok(await page.locator('#model-adjustment-layer option[value="roads"]').isDisabled());
  await page.locator('#model-relief').fill('110');
  assert.equal(await page.locator('#model-relief-value').textContent(),'110%');
  assert.ok(await page.locator('#model-relief').evaluate(slider=>slider.getBoundingClientRect().right<=innerWidth));
  await preparePrintable();
  assert.equal(await page.locator('#exportModel').isDisabled(),false,await page.locator('#modelErrorTechnical').textContent());
  await step('export');
  await page.selectOption('#model-format','3mf');
  assert.ok(await page.locator('#exportModel').isVisible());
  assert.equal(await page.locator('#exportStatusLabel').textContent(),'Ready to download');
  assert.ok(await page.locator('.model-download').evaluate(card=>card.getBoundingClientRect().right<=innerWidth));
  const single=await JSZip.loadAsync(await download('#exportModel','terrain-only.3mf'));
  const parts=await single.file('Metadata/model_settings.config').async('string');
  assert.match(parts,/value="Terrain"/);
  assert.doesNotMatch(parts,/value="(?:Water|Rivers|Green areas|Roads|Buildings)"/);
  assert.equal(retryQueries.length,queryCount);
  // A fresh page has no successful query cache. Hold the roads request until
  // the user elects to export only the terrain already on screen.
  const slowContext=await browser.newContext({viewport:{width:390,height:844},acceptDownloads:true});
  slowContext.setDefaultTimeout(30000);
  const slow=await slowContext.newPage();
  slow.on('pageerror',error=>errors.push(error.message));
  await slow.addInitScript(()=>{
    const getContext=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,...args){
      if(type.startsWith('webgl') && this.dataset.engine?.startsWith('three.js'))return null;
      return getContext.call(this,type,...args);
    };
  });
  let stoppedByUser=false;
  let roadRequest;
  const pendingRoad=new Promise(resolve=>{roadRequest=resolve;});
  let releaseRoad;
  const hold=new Promise(resolve=>{releaseRoad=resolve;});
  await slowContext.route('**/*',async route=>{
    const mirrorCheck=answerMirrorCheck(route);if(mirrorCheck)return mirrorCheck;
    const req=route.request(),target=new URL(req.url());
    if(target.hostname==='3dmr.eu' && target.pathname==='/api/search/full')return route.fulfill({json:[]});
    if(target.origin===new URL(url).origin)return route.continue();
    if(req.method()==='POST'){
      if(stoppedByUser)return route.fulfill({status:429,body:'rate limit exceeded'});
      roadRequest();await hold;return route.abort().catch(()=>{});
    }
    if(target.pathname.endsWith('.png'))return route.fulfill({contentType:'image/png',body:Buffer.from(tile,'base64')});
    return route.abort();
  });
  try{
    await slow.goto(url,{waitUntil:'networkidle'});
    await slow.locator('#btnGen').click();
    await slow.locator('#choose3d').click();
    await slow.locator('#btnGen').click();
    for(const box of await slow.locator('#purposeDialog input[type=checkbox]').all())if(await box.isEnabled()&&await box.isVisible())await box.uncheck();
    await slow.locator('#load-terrain').check();
    await slow.locator('#load-roads').check();
    await slow.locator('#btnGen').click();
    await slow.locator('#cancelPreviewLoad').waitFor({state:'visible'});
    const dialog=slow.locator('dialog.workspace-activity');
    assert.equal(await dialog.count(),1);
    assert.ok(await dialog.evaluate(el=>el.matches(':modal')&&el.contains(document.activeElement)));
    const meter=dialog.locator('progress');
    const downloading=Number(await meter.getAttribute('value'));
    assert.ok(downloading>0&&downloading<100,'A finished terrain batch must not complete the overall progress bar');
    assert.match(await dialog.locator('[data-activity-value]').textContent(),/% · .*left/);
    assert.doesNotMatch(await dialog.innerText(),/\b(?:KB|MB|bytes)\b/i);
    const illustration=dialog.locator('.world-building');
    await illustration.evaluate(async element=>{
      const animation=element.querySelector('.scene').getAnimations()[0];
      await animation.ready;
      if(animation.effect.getTiming().iterations!==Infinity)throw new Error('The scene must loop');
    });
    await dialog.getByRole('button',{name:'Pause illustration'}).click();
    assert.ok(await illustration.evaluate(el=>{
      const motion=el.getAnimations({subtree:true}).filter(a=>a instanceof CSSAnimation);
      return motion.length>0&&motion.every(a=>a.playState==='paused');
    }));
    await dialog.getByRole('button',{name:'Resume illustration'}).click();
    assert.ok(await illustration.evaluate(el=>el.querySelector('.scene').getAnimations()[0].playState==='running'));
    await slow.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await illustration.evaluate(el=>el.getAnimations({subtree:true}).length),0);
    assert.ok(await illustration.locator('button').isHidden());
    assert.equal(await illustration.locator('.tree').first().evaluate(el=>getComputedStyle(el).opacity),'1');
    assert.ok(await illustration.locator('.drop,.seed,.ripple,.splash').evaluateAll(nodes=>
      nodes.every(el=>getComputedStyle(el).opacity==='0')),'Reduced motion leaves a finished landscape without suspended drops or seeds');
    await slow.emulateMedia({reducedMotion:'no-preference'});
    const loadingBox=await dialog.boundingBox();
    await slow.waitForTimeout(1100);
    assert.equal(Number(await meter.getAttribute('value')),downloading,'A stalled request must not advance the progress bar on a timer');
    assert.deepEqual(await dialog.boundingBox(),loadingBox,'Changing progress text must not move the loading window');
    await Promise.race([pendingRoad,slow.waitForTimeout(10000).then(()=>{throw Error('Road request never started');})]);
    await slow.waitForFunction(()=>document.querySelector('[data-activity-value]').textContent.includes('elapsed'));
    assert.equal(Number(await meter.getAttribute('value')),downloading,'An expired estimate leaves completed progress intact');
    assert.deepEqual(await dialog.boundingBox(),loadingBox);
    await dialog.locator('.world-scene').waitFor({state:'visible'});
    await slow.mouse.click(6,6);
    assert.ok(await dialog.isVisible(),'Clicking behind the dialog must not interrupt an active load');
    assert.equal(await slow.locator('[data-workspace-step="preview"]').getAttribute('aria-current'),'step');
    await slow.locator('#cancelPreviewLoad').click();
    await slow.locator('#prepareExportModel').waitFor({state:'visible'});
    assert.match(await slow.locator('#exportCoverageWarning').innerText(),/coverage for roads\./);
    assert.ok(await slow.locator('#retryMapLayers').isVisible());
    const stopFile=slow.waitForEvent('download',{timeout:90000});
    await slow.locator('#prepareExportModel').click();
    const path=join(directory,'stopped.3mf');
    await (await stopFile).saveAs(path);
    const stopped=await JSZip.loadAsync(await readFile(path));
    const names=await stopped.file('Metadata/model_settings.config').async('string');
    assert.match(names,/value="Terrain"/);
    assert.doesNotMatch(names,/value="Roads"/);
    stoppedByUser=true;
    releaseRoad();
    await slow.locator('#retryMapLayers').click();
    await slow.waitForFunction(()=>!document.querySelector('#btnGen').disabled && !document.querySelector('#retryMapLayers').hidden);
    await slow.locator('[data-workspace-step="export"]').click();
    assert.match(await slow.locator('#terrainSource').innerText(),/429|rate limit/i);
    assert.match(await slow.locator('#exportCoverageWarning').innerText(),/coverage for roads/);
    await slow.selectOption('#model-format','stl');
    const limitedFile=slow.waitForEvent('download',{timeout:90000});
    await slow.locator('#prepareExportModel').click();
    const stlPath=join(directory,'rate-limited.stl');
    await (await limitedFile).saveAs(stlPath);
    const mesh=await readFile(stlPath);
    assert.ok(mesh.readUInt32LE(80)>0);
    assert.equal(mesh.length,84+50*mesh.readUInt32LE(80));
    await slow.locator('[data-workspace-step="preview"]').click();
    await slow.locator('#model-width').fill('1');
    await slow.locator('#model-width').press('Tab');
    await slow.locator('#modelError').waitFor({state:'visible'});
    await slow.locator('[data-workspace-step="export"]').click();
    let invalidDownloads=0;
    slow.on('download',()=>invalidDownloads++);
    await slow.locator('#prepareExportModel').click();
    await slow.locator('#modelError').waitFor({state:'visible'});
    assert.match(await slow.locator('#modelErrorTechnical').textContent(),/Check width/);
    assert.ok(await slow.locator('#exportModel').isDisabled());
    assert.ok(await slow.locator('#modelFileLink').isHidden());
    assert.equal(invalidDownloads,0);
  }finally{releaseRoad();await slowContext.close();}
  // Check keyboard selection, malformed coordinates and rate-limit recovery
  // with deterministic replies. Cached places stay usable during a cooldown.
  const places=await browser.newPage({viewport:{width:390,height:844}});
  let placeRequests=0;
  try{
    await places.route('**/*',route=>{
      const target=new URL(route.request().url());
      if(target.origin===new URL(url).origin)return route.continue();
      if(target.hostname!=='nominatim.openstreetmap.org')return route.abort();
      placeRequests++;
      if(target.searchParams.get('q')==='Limited')return route.fulfill({status:429,headers:{'Retry-After':'60'}});
      return route.fulfill({json:[
        {display_name:'Unusable',lat:'',lon:190},
        {display_name:'Berlin, Germany',lat:52.5,lon:13.4},
        {display_name:'Berlin, USA',lat:38.3,lon:-75.2}
      ]});
    });
    await places.goto(url);
    const input=places.locator('#searchInp'),result=places.locator('#suggestionBox button');
    await input.fill('Berlin');
    await input.press('Enter');
    await result.first().waitFor();
    assert.equal(await result.count(),2);
    await input.press('ArrowDown');
    await places.keyboard.press('ArrowDown');
    assert.equal(await places.evaluate(()=>document.activeElement.textContent),'Berlin, USA');
    await places.keyboard.press('Enter');
    assert.equal(await input.inputValue(),'Berlin, USA');
    assert.ok(await input.evaluate(el=>el===document.activeElement));
    await input.fill('Berlin');
    await input.press('Enter');
    await result.first().waitFor();
    await input.press('Escape');
    assert.ok(await places.locator('#suggestionBox').isHidden());
    assert.equal(placeRequests,1);
    // The provider requires a pause between explicit place searches.
    await places.waitForTimeout(1150);
    await input.fill('Limited');
    await input.press('Enter');
    await places.getByText(/rate limit reached.*Retry in/i).waitFor();
    await input.fill('Another place');
    await input.press('Enter');
    assert.equal(placeRequests,2);
    await input.fill('Berlin');
    await input.press('Enter');
    await result.first().waitFor();
    assert.equal(placeRequests,2);
  }finally{await places.close();}
  // Hold a search and the first tile of a replacement map until the user
  // has moved on. The last successful drawing must still export at its own size.
  const recoveryContext=await browser.newContext({viewport:{width:1440,height:960},acceptDownloads:true});
  const recovery=await recoveryContext.newPage();
  recovery.on('pageerror',error=>errors.push(error.message));
  let releaseSearch,releaseElevation,searchStarted,elevationStarted;
  const searchRequest=new Promise(resolve=>{searchStarted=resolve;});
  const elevationRequest=new Promise(resolve=>{elevationStarted=resolve;});
  const searchHold=new Promise(resolve=>{releaseSearch=resolve;});
  const elevationHold=new Promise(resolve=>{releaseElevation=resolve;});
  await recoveryContext.route('**/*',async route=>{
    const mirrorCheck=answerMirrorCheck(route);if(mirrorCheck)return mirrorCheck;
    const req=route.request(),target=new URL(req.url());
    if(target.hostname==='3dmr.eu' && target.pathname==='/api/search/full')return route.fulfill({json:[]});
    if(target.origin===new URL(url).origin)return route.continue();
    if(target.hostname==='nominatim.openstreetmap.org'){
      searchStarted();
      await searchHold;
      return route.fulfill({json:[{lat:'47.55',lon:'10.75',display_name:'Old search'}]}).catch(()=>{});
    }
    if(target.pathname.includes('/terrarium/')){
      elevationStarted();
      await elevationHold;
      return route.abort().catch(()=>{});
    }
    if(req.method()==='POST')return route.fulfill({json:{elements}});
    if(target.pathname.endsWith('.png'))return route.fulfill({contentType:'image/png',body:Buffer.from(tile,'base64')});
    return route.abort();
  });
  try{
    await recovery.goto(url,{waitUntil:'networkidle'});
    const search=recovery.locator('#searchInp');
    await search.fill('Old search');
    await recovery.locator('#searchButton').click();
    await Promise.race([searchRequest,recovery.waitForTimeout(8000).then(()=>{throw Error('Search request never started');})]);
    await search.fill('New search');
    releaseSearch();
    assert.ok(await recovery.locator('#searchButton').isEnabled());
    assert.equal(await recovery.locator('#searchStatus').textContent(),'');
    assert.ok(await recovery.getByRole('radio',{name:'Circle',exact:true}).isVisible());
    await recovery.getByRole('radio',{name:'Circle',exact:true}).check();
    await recovery.locator('#btnGen').click();
    await recovery.locator('#choose2d').click();
    await recovery.locator('#btnGen').click();
    for(const box of await recovery.locator('#purposeDialog input[type=checkbox]').all())if(await box.isEnabled()&&await box.isVisible())await box.uncheck();
    await recovery.locator('#load-water').check();
    await recovery.locator('#btnGen').click();
    await recovery.waitForFunction(()=>document.querySelector('#modal').classList.contains('open')&&!document.querySelector('#btnGen').disabled);
    assert.ok(await recovery.locator('#suggestionBox').isHidden());
    await recovery.locator('#closePreview').click();
    if(await recovery.locator('#advancedControls').getAttribute('open')===null)
      await recovery.locator('#advancedControls > summary').click();
    await recovery.locator('#dimW').fill('300');
    await recovery.locator('#dimW').press('Tab');
    await recovery.locator('#btnGen').click();
    await recovery.locator('#choose3d').click();
    await recovery.locator('#btnGen').click();
    await recovery.locator('#btnGen').click();
    await Promise.race([elevationRequest,recovery.waitForTimeout(8000).then(()=>{throw Error('Elevation request never started');})]);
    await recovery.locator('#cancelLoading').click();
    releaseElevation();
    await recovery.locator('#previousPreview').click();
    assert.equal(await recovery.locator('#modal').getAttribute('data-mode'),'2d');
    await recovery.locator('[data-workspace-step="export"]').click();
    await recovery.locator('.vector-options > summary').click();
    await recovery.locator('#vectorFrame').check();
    const previousDownload=recovery.waitForEvent('download');
    await recovery.locator('#btnSVG').click();
    const previousPath=join(directory,'previous-after-cancel.svg');
    await (await previousDownload).saveAs(previousPath);
    const previousDrawing=await readFile(previousPath,'utf8');
    assert.match(previousDrawing,/width="200mm" height="200mm"/);
    assert.match(previousDrawing,/id="frameOutline" d="[^"]+ a 100,100 /);
    assert.match(previousDrawing,/id="waterAreas"/);
  }finally{releaseSearch();releaseElevation();await recoveryContext.close();}
  // Force a reload during the first elevation request, then fail and recover
  // the same terrain-only job without returning to the Area step.
  const interruptedContext=await browser.newContext({viewport:{width:390,height:844}});
  const interrupted=await interruptedContext.newPage();
  await interrupted.addInitScript(()=>{
    const post=Worker.prototype.postMessage;
    window.mapOverlayJobs=0;
    Worker.prototype.postMessage=function(message,...args){
      if(message?.type==='map')window.mapOverlayJobs++;
      return post.call(this,message,...args);
    };
  });
  interrupted.on('pageerror',error=>errors.push(error.message));
  let elevationMode='hold',releaseTile,markTileStarted;
  const heldTile=new Promise(resolve=>{releaseTile=resolve;});
  const tileStarted=new Promise(resolve=>{markTileStarted=resolve;});
  let testedCanvasNoise=false;
  await interruptedContext.route('**/*',async route=>{
    const mirrorCheck=answerMirrorCheck(route);if(mirrorCheck)return mirrorCheck;
    const target=new URL(route.request().url());
    if(target.origin===new URL(url).origin&&target.pathname.includes('/terrain.worker-')){
      // Some browser privacy settings perturb even opaque image samples.
      // The recovered elevation must come from the original PNG bytes.
      const response=await route.fetch();
      const noise=`const readCanvas=OffscreenCanvasRenderingContext2D.prototype.getImageData;
        OffscreenCanvasRenderingContext2D.prototype.getImageData=function(...args){
          const image=readCanvas.apply(this,args);
          for(let i=3;i<image.data.length;i+=256)image.data[i]=254;
          return image;
        };\n`;
      testedCanvasNoise=true;
      return route.fulfill({response,body:noise+await response.text()});
    }
    if(target.hostname==='3dmr.eu' && target.pathname==='/api/search/full')return route.fulfill({json:[]});
    if(target.origin===new URL(url).origin)return route.continue();
    if(target.pathname.includes('/terrarium/')||/mapterhorn|open-elevation/.test(target.hostname)){
      if(elevationMode==='hold'){markTileStarted();await heldTile;return route.abort().catch(()=>{});}
      if(elevationMode==='fail')return route.fulfill({status:503,body:'Fixture elevation outage'});
    }
    if(target.pathname.endsWith('.png'))return route.fulfill({contentType:'image/png',body:Buffer.from(tile,'base64')});
    return route.abort();
  });
  try{
    await interrupted.goto(url);
    await interrupted.locator('#btnGen').click();
    await interrupted.locator('#choose3d').click();
    await interrupted.locator('#btnGen').click();
    for(const box of await interrupted.locator('#layerChoice input[type=checkbox]').all()){
      if(await box.isEnabled()&&await box.isVisible())await box.uncheck();
    }
    await interrupted.locator('#load-terrain').check();
    await interrupted.locator('#btnGen').click();
    await Promise.race([tileStarted,interrupted.waitForTimeout(8000).then(()=>{throw Error('Elevation tile never started');})]);
    const layerStep=interrupted.locator('[data-workspace-step="layers"]');
    const scene=interrupted.locator('dialog.workspace-activity .world-scene');
    assert.equal(await layerStep.getAttribute('aria-current'),'step','Elevation loading must leave Layers active');
    assert.ok(await scene.isVisible(),'The map must show the loading animation while the provider is pending');
    assert.equal(await interrupted.evaluate(()=>window.mapOverlayJobs),0,'Terrain-only loading must skip the overlay worker');
    elevationMode='fail';
    await interrupted.reload();
    releaseTile();
    await interrupted.locator('#generationError').waitFor({state:'visible'});
    assert.equal(await layerStep.getAttribute('aria-current'),'step');
    assert.match(await interrupted.locator('#generationErrorMessage').innerText(),/page reloaded while loading elevation/);
    assert.ok(await interrupted.locator('#load-terrain').isChecked());
    assert.equal(await interrupted.locator('#load-water').isChecked(),false);
    await interrupted.locator('#retryGeneration').click();
    await interrupted.locator('#generationError').waitFor({state:'visible'});
    assert.match(await interrupted.locator('#generationErrorMessage').innerText(),/Mapzen terrain.*HTTP 503.*Mapterhorn terrain.*HTTP 503.*Open-Elevation.*HTTP 503/);
    assert.equal(await layerStep.getAttribute('aria-current'),'step');
    assert.ok(await scene.isHidden(),'The loading animation must stop on failure');
    elevationMode='ready';
    await interrupted.locator('#retryGeneration').click();
    await interrupted.locator('#preview3d canvas').waitFor({state:'visible'});
    assert.equal(await interrupted.locator('[data-workspace-step="preview"]').getAttribute('aria-current'),'step');
    assert.ok(await interrupted.locator('#generationError').isHidden());
    assert.ok(testedCanvasNoise,'The terrain worker must be tested with altered canvas readback');
    assert.equal(await interrupted.evaluate(()=>window.mapOverlayJobs),0,'Terrain-only recovery must skip the overlay worker');
  }finally{releaseTile();await interruptedContext.close();}
  assert.deepEqual(errors,[]);
  console.log('Verified SVG, DXF, PNG, 3MF, STL and OBJ downloads in',directory);
} finally {
  await browser.close();
}
