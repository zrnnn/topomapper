<script>
  import { onMount } from 'svelte';
  import {version} from '../../package.json';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import BookOpen from '@lucide/svelte/icons/book-open';
  import X from '@lucide/svelte/icons/x';
  import sydneyMap from '$lib/images/format-artwork.webp';
  import k2Model from '$lib/images/format-relief.webp';
  import Box from '@lucide/svelte/icons/box';
  import Building2 from '@lucide/svelte/icons/building-2';
  import Circle from '@lucide/svelte/icons/circle';
  import Hexagon from '@lucide/svelte/icons/hexagon';
  import Landmark from '@lucide/svelte/icons/landmark';
  import Layers3 from '@lucide/svelte/icons/layers-3';
  import MapIcon from '@lucide/svelte/icons/map';
  import Mountain from '@lucide/svelte/icons/mountain';
  import RectangleHorizontal from '@lucide/svelte/icons/rectangle-horizontal';
  import RectangleVertical from '@lucide/svelte/icons/rectangle-vertical';
  import Search from '@lucide/svelte/icons/search';
  import Square from '@lucide/svelte/icons/square';
  import { base } from '$app/paths';
  import { describeError } from '$lib/operation-status';
  import { DESIGN_PRESETS } from '$lib/presets';
  import { MODEL_PRESETS,MODEL_LAYERS,ULTRA_MESH_RESOLUTION } from '$lib/model-settings';
  import { SAMPLE_ROUTES } from '$lib/sample-routes';
  import WorkflowChrome from '$lib/WorkflowChrome.svelte';
  import WorldBuilding from '$lib/WorldBuilding.svelte';
  import {LAYER_CHOICES} from '$lib/layer-selection.js';
  import {attachTooltips} from '$lib/tooltips.js';

  import {keyedProviders} from '$lib/map-providers.js';
  let overpassProvider='';
  let guideDialog, guideUrl='';
  function openGuide(event){
    if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||!guideDialog?.showModal)return;
    event.preventDefault();
    guideUrl=event.currentTarget.href;
    guideDialog.showModal();
  }
  function bindGuideKeyboard(event){
    const guide=event.currentTarget.contentDocument;
    guide?.documentElement.classList.add('embedded');
    // Key events inside the guide document do not bubble out to the dialog.
    guide?.addEventListener('keydown',key=>{
      if(key.key==='Escape'&&!key.defaultPrevented){
        key.preventDefault();
        guideDialog.close();
      }
    });
  }
  const steps=[
    ['area','Area','Choose the place and frame to map.'],
    ['format','Format','Choose a 2D map or a 3D print.'],
    ['layers','Layers','Choose which map features to load.'],
    ['preview','Preview','Review and adjust your map.'],
    ['export','Export','Choose a file type and download.']
  ];
  const shapes=[
    ['rect','Rectangle',RectangleHorizontal],['sq','Square',Square],['circle','Circle',Circle],
    ['din_l','Landscape',RectangleHorizontal],['din_p','Portrait',RectangleVertical],['hex','Hexagon',Hexagon]
  ];
  const examples=[
    ['berlin','Berlin','Citywide',MapIcon],['manhattan','Manhattan','Dense skyline',Building2],
    ['matterhorn','Matterhorn','Alpine relief',Mountain],['k2','K2','High mountain',Mountain],
    ['giza','Giza','Pyramid plateau',Landmark],['rome','Colosseum','Historic Rome',Landmark]
  ];
  onMount(() => {
    let cancelled = false;
    let cleanup;
    const detachTooltips=attachTooltips(document.getElementById('control-tooltip'));
    import('$lib/topomapper').then(({ initTopomapper }) => {
      if(!cancelled) cleanup = initTopomapper();
    }).catch(error => {
      if(cancelled)return;
      const report=describeError(error,'startup');
      document.getElementById('generationPanel').dataset.state='error';
      document.getElementById('generationError').hidden=false;
      document.getElementById('generationTitle').textContent=report.title;
      document.getElementById('generationErrorTitle').textContent=report.title;
      document.getElementById('generationErrorAction').textContent=report.action;
      document.getElementById('generationStatus').textContent=report.action;
      document.getElementById('generationErrorMessage').textContent=report.message;
      document.getElementById('generationErrorTechnical').textContent=report.technical;
    });
    return () => { cancelled = true; cleanup?.(); detachTooltips(); };
  });
</script>

<svelte:head>
  <title>Topomapper</title>
  <meta name="application-version" content={version} />
  <meta name="description" content="Create a 2D map for printing, plotting or laser cutting, or a color 3D terrain model with buildings, roads and water." />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@500;600;700&family=DM+Sans:wght@400;500;600;700;800&display=swap" />
</svelte:head>


<header class="top-header">
  <div class="studio-identity">
    <a class="top-brand" href={base + '/'} aria-label="Topomapper home">
      <img class="studio-wordmark" src={base+'/wordmark.svg'} width="417" height="96" alt="" />
    </a>
  </div>
  <a class="studio-help" href={base + '/guide/'} aria-haspopup="dialog" on:click={openGuide}>
    <BookOpen size={19} aria-hidden="true" /><span>User guide</span>
  </a>
</header>

<dialog class="guide-dialog" bind:this={guideDialog} aria-labelledby="guide-title" on:close={()=>guideUrl=''}>
  <header><strong id="guide-title"><BookOpen size={19} aria-hidden="true" /> User guide</strong>
    <button type="button" on:click={()=>guideDialog.close()}><X size={16} aria-hidden="true" /> Back to map</button>
  </header>
  {#if guideUrl}<iframe src={guideUrl} on:load={bindGuideKeyboard} title="Illustrated Topomapper guide and frequently asked questions"></iframe>{/if}
</dialog>

<nav class="studio-steps" aria-label="Map workflow">
  {#each steps as [key,label,help],i}
    <button type="button" data-workspace-step={key} aria-label={label} data-tooltip={label+' · '+help} aria-current={i===0?'step':undefined} disabled={i>0}>
      <svg width="34" height="34" viewBox="0 0 28 28" aria-hidden="true" focusable="false"><use href={base+'/illustrations/workflow.svg#'+key}/></svg>
      <span class="workflow-number" aria-hidden="true">{i+1}</span>
    </button>
  {/each}
</nav>

<div class="sidebar">
  <div class="scroll-content">
    <section id="selectionInputs" aria-labelledby="areaHeading">
      <div class="step-intro">
        <h1 id="areaHeading" tabindex="-1">Choose an area</h1>
        <p>Search for a place or try an example. Drag and zoom until the bright frame holds the ground you want to make.</p>
        <p class="device-notice" role="note">Topomapper is built for desktop browsers. On this device, large areas, 3D models and high-resolution downloads are limited.</p>
        <p class="use-notice">For noncommercial projects. <a href={base + '/terms.txt'} target="_blank" rel="noopener noreferrer">Use terms</a></p>
      </div>
      <div class="group">
        <label class="ui-label" for="searchInp">Location</label>
        <div class="search-container">
          <input type="text" id="searchInp" placeholder="City, region, or landmark" autocomplete="off" aria-describedby="searchStatus" disabled>
          <button id="searchButton" class="btn-secondary" type="button" aria-label="Search" aria-controls="suggestionBox" aria-expanded="false" data-tooltip="Find the place on the map." disabled><Search size={18} aria-hidden="true" /></button>
          <div id="suggestionBox" class="suggestions" role="group" aria-label="Matching places"></div>
        </div>
        <div id="searchStatus" class="status-text" role="status"></div>
      </div>

      <details class="accordion" id="advancedControls" open>
        <summary>Shape and size</summary>
        <div class="accordion-body">
          <div class="group">
            <fieldset class="shape-picker">
              <legend class="ui-label">Frame shape</legend>
              <div class="shape-grid">
                {#each shapes as [key,label,Icon]}
                  <label class="shape-option">
                    <input type="radio" name="frame-shape" value={key} checked={key==='rect'} data-frame-shape />
                    <svelte:component this={Icon} size={20} strokeWidth={1.7} aria-hidden="true" /><span>{label}</span>
                  </label>
                {/each}
              </div>
            </fieldset>
            <label class="layout-toggle"><input id="tileEnable" type="checkbox" /> Assemble multiple plates or sheets</label>
            <div id="tileOptions" hidden>
              <div class="input-grid">
                {#each [['tileCols','Columns'],['tileRows','Rows']] as [id,label]}
                  <div><label class="ui-label" for={id}>{label}</label><select {id}>{#each [1,2,3,4] as n}<option value={n} selected={n===2}>{n}</option>{/each}</select></div>
                {/each}
              </div>
              <label class="ui-label" for="tileBed">Usable plate or sheet side (mm)</label><input id="tileBed" type="number" min="50" max="300" value="200" />
              <p class="status-text">Set the usable space after printer or page margins. Larger maps can take longer. Downloads contain numbered pieces in a ZIP.</p>
            </div>
            <div class="input-grid">
              <div><label class="ui-label" for="dimW">Map width (mm)</label><input type="number" id="dimW" min="50" max="300" value="200" data-tooltip="Sets the physical width of the exported map."></div>
              <div><label class="ui-label" for="dimH">Map height (mm)</label><input type="number" id="dimH" min="50" max="300" value="140" data-tooltip="Sets the physical height of the exported map."></div>
            </div>
            <p id="tileSummary" class="status-text" aria-live="polite" hidden></p>
          </div>
        </div>
      </details>

      <details class="accordion" id="routeControls">
        <summary>Route (GPX, KML, GeoJSON)</summary>
        <div class="accordion-body">
          <div class="group">
            <p class="control-help">Add a hike, ride or race course. It is drawn above the map and printed as a raised line in 3D. The file stays in your browser.</p>
            <label class="btn-secondary route-file"><input id="routeFile" type="file" accept=".gpx,.kml,.geojson,.json,application/gpx+xml,application/vnd.google-earth.kml+xml,application/geo+json" /> Choose route file</label>
            <div class="route-samples" aria-label="Example routes">
              <span class="ui-label">Or try an example route</span>
              <div class="route-actions">
                {#each Object.entries(SAMPLE_ROUTES) as [key,sample]}
                  <button type="button" class="btn-secondary" data-sample-route={key}>{sample.name} · {sample.subtitle}</button>
                {/each}
              </div>
            </div>
            <p id="routeSummary" class="status-text" role="status" aria-live="polite"></p>
            <div class="route-actions" id="routeActions" hidden>
              <button type="button" class="btn-secondary" id="routeFit">Fit frame to route</button>
              <button type="button" class="btn-secondary" id="routeRemove">Remove route</button>
            </div>
          </div>
        </div>
      </details>

      <div class="area-examples" aria-label="Example areas">
        <span class="ui-label">Explore an example</span>
        <div class="example-grid">
          {#each examples as [key,name,subtitle,Icon],i}
            <button type="button" data-example-area={key} data-example-kind={i<2?'city':i<4?'mountain':'landmark'}>
              <svelte:component this={Icon} size={17} aria-hidden="true" /><strong>{name}</strong><span>{subtitle}</span>
            </button>
          {/each}
        </div>
      </div>

      <details class="source-details" id="providerOptions">
        <summary>Data provider options</summary>
        <div class="group">
          <label class="ui-label" for="mapDetailSource">Map detail source</label>
          <select id="mapDetailSource"><option value="auto">Automatic · OpenStreetMap and tiles</option><option value="raw">Detailed OpenStreetMap · Overpass</option></select>
          <p class="control-help">Automatic combines OpenStreetMap landmarks and footprints with city-scale Overture buildings and vector tiles. City details may take longer. Public providers are available without an account or API key.</p>
          <label class="ui-label" for="overpassProvider">Optional Overpass provider</label>
          <select id="overpassProvider" bind:value={overpassProvider}>
            <option value="">Public services or custom URL</option>
            {#each keyedProviders as [name]}<option value={name}>{name} · personal key</option>{/each}
          </select>
          {#if overpassProvider}
            <label class="ui-label" for="overpassKey">{overpassProvider} API key</label>
            {#key overpassProvider}<input id="overpassKey" type="password" autocomplete="off" placeholder="Enter your personal key">{/key}
            <p class="control-help">{overpassProvider} requires its own API key. Get one from that provider before selecting it here. Leave this field blank to use public services.</p>
          {:else}
            <label class="ui-label" for="customOverpassEndpoint">Custom HTTPS endpoint</label>
            <input id="customOverpassEndpoint" type="url" inputmode="url" placeholder="Optional">
            <p class="control-help">Public services work without a key. A custom endpoint receives detailed map requests first.</p>
          {/if}
        </div>
      </details>

    </section>

    <section id="purposeDialog" class="area-setup" hidden aria-label="Set up your map">
      <div id="formatChoice">
        <div class="step-intro"><h1 id="formatHeading" tabindex="-1">Choose a format</h1><p>Choose flat artwork for paper, pen or laser, or a solid relief model for a 3D printer.</p></div>
        <div class="purpose-grid">
          <button id="choose2d" type="button" class="purpose-card" aria-pressed="true">
            <img class="format-sample" src={sydneyMap} width="440" height="284" loading="lazy" alt="" />
            <strong>2D map</strong><span>Print a high-resolution map on paper, or use editable lines for a laser cutter or pen plotter.</span><small>SVG · DXF · PNG</small>
          </button>
          <button id="choose3d" type="button" class="purpose-card" aria-pressed="false">
            <img class="format-sample" src={k2Model} width="440" height="284" loading="lazy" alt="" />
            <strong>3D print</strong><span>Build a relief with hills, buildings and water. Download colored parts for your slicer or a single solid mesh.</span><small>3MF · STL · OBJ</small>
          </button>
        </div>
      </div>
      <div id="layerChoice" hidden>
        <div class="step-intro"><h1 id="layersHeading" tabindex="-1">Choose your layers</h1><p>Choose the features to gather. Start with terrain for a mountain or add roads and buildings for a city. Then load your preview.</p></div>
        <div class="load-layer-list">
          {#each LAYER_CHOICES as [key,label,description]}
            <label class="load-layer-row" for={'load-'+key}><span><strong>{label}</strong><small>{description}</small></span><input id={'load-'+key} data-load-layer={key} type="checkbox" role="switch" checked /></label>
          {/each}
        </div>
        <p id="areaPolicyWarning" class="inline-notice" role="status" hidden></p>
      </div>
      <p id="areaSummary" class="frame-summary"></p>
    </section>
  </div>
  <div class="generation-actions">
    <div id="generationPanel" class="operation-panel" data-state="idle">
      <div class="operation-head"><span id="generationIcon" class="operation-icon" aria-hidden="true"><Layers3 size={17}/></span><div><strong id="generationTitle">Area ready</strong><span id="generationStatus" role="status" aria-live="polite">Move the map to frame your area, then continue.</span></div><span id="generationPercent" class="operation-percent"></span></div>
      <progress id="generationProgress" max="100" hidden aria-label="Area data progress"></progress>
      <div id="generationSteps" class="operation-steps" hidden aria-label="Generation phases"><span data-phase="terrain">Elevation</span><span data-phase="map">Map layers</span><span data-phase="render">Preview</span></div>
      <div id="generationError" class="error-report" hidden role="alert"><strong id="generationErrorTitle"></strong><span id="generationErrorMessage"></span><span id="generationErrorAction" class="error-action"></span><details><summary>Technical details</summary><code id="generationErrorTechnical"></code></details></div>
    </div>
    <div class="step-actions">
      <button id="backToArea" type="button" class="btn-secondary" hidden><ArrowLeft size={16} aria-hidden="true" /> Back</button>
      <button id="btnGen" class="btn-main" disabled><span id="nextActionText">Starting map studio…</span><ArrowRight size={17} aria-hidden="true" /></button>
    </div>
    <button id="retryGeneration" class="btn-secondary" type="button" hidden>Retry loading this area</button>
    <button id="previousPreview" class="btn-secondary" type="button" hidden>Open previous preview</button>
  </div>
</div>

<div class="viewport">
  <WorkflowChrome />
  <div id="map"></div>
  <div class="viewfinder-wrapper">
    <svg id="vfSvg" width="100%" height="100%">
      <defs><mask id="vfMask"><rect width="100%" height="100%" fill="white"/><path id="vfHole" fill="black"/></mask></defs>
      <rect width="100%" height="100%" class="vf-mask" mask="url(#vfMask)"/>
      <defs><clipPath id="frameGridClip"><use href="#vfHole"/></clipPath></defs>
      <g clip-path="url(#frameGridClip)"><path id="vfGrid" fill="none" stroke="#584f42" stroke-opacity=".55" stroke-dasharray="4 4" /></g>
      <path id="vfOutline" class="vf-stroke" />
    </svg>
    <div id="vfBadge" class="vf-badge">200 x 140 mm</div>
  </div>
</div>



<dialog class="workspace-activity" aria-labelledby="activityTitle">
  <WorldBuilding />
  <h2 id="activityTitle" data-activity-title role="status">Loading map</h2>
  <p data-activity-value></p>
  <p class="activity-hint" data-activity-hint hidden></p>
  <progress max="100" aria-label="Current operation progress"></progress>
  <div class="activity-actions">
    <button id="cancelLoading" data-activity-cancel class="btn-secondary" type="button">Cancel</button>
    <button id="cancelPreviewLoad" data-activity-use-loaded class="btn-secondary" type="button" hidden>Use loaded layers &amp; open Export</button>
  </div>
</dialog>

<section class="modal-overlay" id="modal" aria-label="Preview and export">
  <div class="modal-card">
    <div class="preview-stage">
      <WorkflowChrome preview={true} />
      <div id="previewArea" class="mode-2d"></div>
      <div id="preview3d" class="mode-3d"></div>
    </div>
    <div class="export-side">
      <div class="inspector-scroll">
      <div class="step-intro preview-intro">
        <h2 id="previewHeading" tabindex="-1">Refine your map</h2>
        <p id="previewIntro">Choose a style, then check the details at your intended print size.</p>
      </div>
      <div id="previewGenerationError" class="error-report" hidden role="alert">
        <strong id="previewGenerationErrorTitle"></strong>
        <p id="previewGenerationErrorMessage"></p>
        <p class="error-action" id="previewGenerationErrorAction"></p>
        <button id="retryPreviewGeneration" class="btn-secondary" type="button">Retry loading this area</button>
      </div>
      <div class="step-content" data-step="3">
        <p class="control-help use-notice">Making maps or prints for sale requires prior written permission. <a href={base + '/terms.txt'} target="_blank" rel="noopener noreferrer">Read the use terms</a>.</p>
        <p id="exportCoverageWarning" class="coverage-warning" role="status" hidden></p>
        <section class="model-download mode-3d" aria-labelledby="modelDownloadHeading">
          <h3 id="modelDownloadHeading" class="visually-hidden">3D file formats</h3>
          <label class="ui-label" for="model-format">File format</label>
          <select id="model-format" aria-describedby="modelFormatHelp"><option value="3mf">3MF · multicolor print</option><option value="stl">STL · single mesh</option><option value="obj">OBJ · 3D editing</option></select>
          <p class="control-help" id="modelFormatHelp"></p>
          <details id="modelFilaments" class="source-details" hidden><summary id="filamentSummary">PLA spools</summary><p id="filamentFootprint" class="control-help"></p><ul id="filamentList"></ul><p class="control-help">To share one spool, give the parts the same color under Preview → Layer adjustments.</p></details>
          <button id="prepareExportModel" class="btn-main">Prepare &amp; download 3MF</button>
          <button id="exportModel" class="btn-main" hidden disabled>Download 3MF</button>
          <a id="modelFileLink" hidden download>Download again</a>
          <p id="bambuOpenHelp" class="control-help" hidden>In Bambu Studio, choose <strong>File → Open Project</strong> and select <strong id="bambuFileName"></strong> from your downloads.</p>
          <p class="control-help"><a href={base + '/guide/#bambu'} aria-haspopup="dialog" on:click={openGuide}>How to print this map in Bambu Studio</a></p>
        </section>
        <div class="mode-2d">
          <section class="inspector-section" aria-labelledby="vectorFilesHeading">
            <h3 id="vectorFilesHeading" class="inspector-heading">Vector files</h3>
            <div class="file-actions">
              <button id="btnSVG" class="btn-secondary" data-tooltip="Editable paths, strokes, and fills for drawing tools.">Download SVG</button>
              <button id="btnDXF" class="btn-main" data-tooltip="Editable outlines and named layers for CAD and laser cutting.">Download DXF</button>
            </div>
            <p class="control-help">SVG uses a transparent canvas by default. DXF contains editable outlines in millimetres.</p>
            <details class="studio-details vector-options">
              <summary>Vector file options</summary>
              <div>
                <label class="check-row"><input type="checkbox" id="vectorFrame"> Include a frame outline in SVG and DXF</label>
                <label class="check-row"><input type="checkbox" id="svgBackground"> Include the design background in SVG</label>
              </div>
            </details>
          </section>
          <section class="inspector-section" aria-labelledby="printImageHeading">
            <h3 id="printImageHeading" class="inspector-heading">Print image</h3>
            <div class="model-scale-control">
              <label class="ui-label" for="pngResRange">PNG resolution</label>
              <output id="pngResVal" for="pngResRange">300 DPI</output>
              <input type="range" id="pngResRange" min="500" max="5000" step="1" value="2363" data-unit=" px" aria-describedby="pngResSize" data-tooltip="Higher DPI adds pixels at the same print size.">
            </div>
            <p id="pngResSize" class="control-help">2,363 × 1,654 px</p>
            <button id="btnPNG" class="btn-main">Download PNG</button>
          </section>
        </div>
        <div class="export-status" id="exportStatus">
          <div class="export-status-head">
            <span class="export-status-title">Export Status</span>
            <span class="export-status-label" id="exportStatusLabel" role="status">Choose a format</span>
          </div>
          <p class="control-help" id="exportDetail"></p>
          <div class="export-timeline">
            <div class="export-step" data-export-step="prepare"><span class="export-dot"></span><span>Prepare</span></div>
            <div class="export-step" data-export-step="render"><span class="export-dot"></span><span>Create file</span></div>
            <div class="export-step" data-export-step="save"><span class="export-dot"></span><span>Download</span></div>
          </div>
          <progress id="exportProgress" max="100" value="0" aria-label="Export progress"></progress>
          <div id="exportError" class="error-report" hidden role="alert"><strong id="exportErrorTitle"></strong><span id="exportErrorMessage"></span><span id="exportErrorAction" class="error-action"></span><details><summary>Technical details</summary><code id="exportErrorTechnical"></code></details><button id="retryExport" class="btn-secondary" type="button">Retry export</button></div>
        </div>
      </div>
      <div id="modelFeedback" class="model-feedback operation-panel mode-3d" data-state="idle"><div class="operation-head"><span class="operation-icon" aria-hidden="true"><Box size={17}/></span><div><strong id="modelTitle">3D model</strong><p id="modelStatus" role="status">Choose settings, then update the model.</p></div><span id="modelPercent" class="operation-percent"></span></div><progress id="modelProgress" max="100" hidden aria-label="3D model progress"></progress><div id="modelError" class="error-report" hidden role="alert"><span id="modelErrorAction" class="error-action"></span><details><summary>Technical details</summary><code id="modelErrorTechnical"></code></details></div><details id="modelMetricsPanel" class="source-details" hidden><summary>Model details</summary><p id="modelMetrics" class="status-text"></p></details><button id="retryModel" class="btn-secondary" hidden>Retry model</button></div>
      <div id="terrainSource" class="status-text"></div>
      <p id="mapProviderNotice" class="coverage-warning" role="status" hidden></p>
      <p id="previewLoadStatus" class="control-help" role="status" hidden></p>
      <button id="retryMapLayers" class="btn-secondary" type="button" hidden>Retry map layers</button>
      <div class="step-content active" data-step="2">
        <div id="mapDataNotice" class="notice">
          <span id="mapDataNoticeText">Map data loading...</span>
          <button type="button" id="mapDataNoticeClose" aria-label="Dismiss notification">&times;</button>
        </div>
        <div class="mode-2d">
        <div class="group">
          <h3 class="inspector-heading">Map style</h3>
          <div class="preset-grid" aria-label="Map styles">
            {#each Object.entries(DESIGN_PRESETS) as [key, preset]}
              <button type="button" class="preset-card" data-preset={key} aria-pressed={key === 'topographic'}>
                <span class="preset-art" style:background={preset.background}>
                  <svg viewBox="0 0 140 45" aria-hidden="true">
                    {#if preset.contours}
                      <g fill="none" stroke={preset.line} stroke-width="0.8">
                        <path d="M-5 40 Q20 20 35 33 T75 18 T145 5 M-5 33 Q20 13 35 26 T75 11 T145 -2 M-5 26 Q20 6 35 19 T75 4 T145 -9 M-5 47 Q20 27 35 40 T75 25 T145 12 M45 48 Q65 35 85 33 T145 19 M70 49 Q100 33 145 26"/>
                      </g>
                    {:else}
                      <g fill={key === 'blueprint' ? 'none' : preset.buildings} stroke={preset.outline} stroke-width="0.8">
                        <path d="M9 7h22v12H9z M9 25h14v13H9z M29 25h19v13H29z M39 5h14v13H39z M63 7h23v30H63z M97 5h14v15H97z M97 27h32v13H97z M118 5h13v14H118z"/>
                      </g>
                      <path d="M57 0v45 M0 22h140 M91 0v45" fill="none" stroke={preset.roads} stroke-width="0.6"/>
                    {/if}
                  </svg>
                </span>
                <span class="preset-kind">{preset.kind}</span><strong>{preset.name}</strong>
              </button>
            {/each}
          </div>
          <select id="presetSel" hidden aria-label="Design preset">
            {#each Object.entries(DESIGN_PRESETS) as [key,preset]}<option value={key}>{preset.name}</option>{/each}
          </select>
          <p id="presetDescription" class="control-help"></p>
          <div id="designColors" style="margin-top:12px;">
            <div class="cust-row">
              <span style="margin:0" class="ui-label">Background</span>
              <div class="color-dot" id="bgColorDot" style="background:#141A22"><input type="color" id="bgColorPicker" value="#141A22"></div>
              <input type="text" id="bgColorText" placeholder="#141A22 or rgb(20,26,34)" style="flex:1">
            </div>
            <div class="cust-row">
              <span style="margin:0" class="ui-label">Contour Lines</span>
              <div class="color-dot" id="lineColorDot" style="background:#D7E3FF"><input type="color" id="lineColorPicker" value="#D7E3FF"></div>
              <input type="text" id="lineColorText" placeholder="#D7E3FF or rgb(215,227,255)" style="flex:1">
            </div>
          </div>
        </div>

        <div class="group" id="routeStyleGroup" hidden>
          <h3 class="inspector-heading">Route</h3>
          <p class="control-help">Drawn above every map layer.</p>
          <label class="check-row"><input id="routeShow" type="checkbox" checked /> Show route</label>
          <div class="cust-row"><span style="margin:0" class="ui-label">Color</span><div class="color-dot" id="routeColorDot" style="background:#D9480F"><input type="color" id="routeColor" value="#D9480F"></div></div>
          <div class="cust-row"><span style="margin:0" class="ui-label">Line Width (mm)</span><input type="range" id="routeWidth" min="0.2" max="3" step="0.05" value="0.8"><output id="routeWidthVal" for="routeWidth" style="font-size:11px;width:46px;text-align:right;">0.8</output></div>
          <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="routeOpacity" min="10" max="100" step="1" value="100"><output id="routeOpacityVal" for="routeOpacity" style="font-size:11px;width:46px;text-align:right;">100%</output></div>
        </div>

        <div class="group">
          <h3 class="inspector-heading">Layers and drawing order</h3>
          <p class="control-help">Layers at the top draw in front. Elevation shading sits below all layers.</p>
          <div id="layerStack" class="layer-list">
            <div class="layer-item" data-layer="labels" draggable="true">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Place Names</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="Place names" class="ios-switch" id="labelToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <div class="cust-row"><span style="margin:0" class="ui-label">Label Color</span><div class="color-dot" id="labelColorDot" style="background:#1E232B"><input type="color" id="labelColor" value="#1E232B"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Text Background</span><button type="button" role="switch" aria-checked="false" aria-label="Label background" class="ios-switch" id="labelBgToggle"></button></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Background Color</span><div class="color-dot" id="labelBgColorDot" style="background:#F5F2EB"><input type="color" id="labelBgColor" value="#F5F2EB"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="labelOpacity" min="0" max="100" step="1" value="85"><span id="labelOpacityVal" style="font-size:11px;width:46px;text-align:right;">85%</span></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Font Size (mm)</span><input type="range" id="labelSize" min="0.2" max="3" step="0.05" value="0.4"><span id="labelSizeVal" style="font-size:11px;width:56px;text-align:right;">0.40 mm</span></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Scale by Place Rank</span><button type="button" role="switch" aria-checked="false" aria-label="Scale labels by rank" class="ios-switch" id="labelScaleToggle"></button></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Typeface</span>
                  <select id="labelFont">
                    <option value="system" selected>System Sans</option>
                    <option value="serif">Serif</option>
                    <option value="mono">Mono</option>
                    <option value="rounded">Rounded</option>
                    <option value="condensed">Condensed</option>
                    <option value="display">Display</option>
                  </select>
                </div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Bold</span><button type="button" role="switch" aria-checked="false" aria-label="Bold labels" class="ios-switch" id="labelBoldToggle"></button></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Italic</span><button type="button" role="switch" aria-checked="false" aria-label="Italic labels" class="ios-switch" id="labelItalicToggle"></button></div>
              </div>
            </div>
            <div class="layer-item" data-layer="buildings" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Buildings</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="Buildings" class="ios-switch" id="buildingToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <p id="buildingCount" class="status-text">Generate a map to load building footprints.</p>
                <div class="cust-row"><label class="ui-label" for="buildingColor">Fill color</label><input type="color" id="buildingColor" value="#ABB8AD"></div>
                <div class="cust-row"><span class="ui-label">Solid footprints</span><button type="button" class="ios-switch on" id="buildingFillToggle" role="switch" aria-checked="true" aria-label="Fill building footprints"></button></div>
                <div class="cust-row"><label class="ui-label" for="buildingOutline">Outline color</label><input type="color" id="buildingOutline" value="#65796C"></div>
                <div class="cust-row"><label class="ui-label" for="buildingWidth">Outline width (mm)</label><input type="range" id="buildingWidth" min="0" max="1" step="0.01" value="0.1"><input type="number" id="buildingWidthInput" class="width-input" min="0" max="1" step="0.01" value="0.1" aria-label="Building outline width in millimetres"></div>
                <div class="cust-row"><label class="ui-label" for="buildingOpacity">Opacity</label><input type="range" id="buildingOpacity" min="0" max="100" step="1" value="100"><span id="buildingOpacityVal" class="control-value">100%</span></div>
                <div class="cust-row"><label class="ui-label" for="buildingMinArea">Minimum footprint (mm²)</label><input type="range" id="buildingMinArea" min="0" max="5" step="0.01" value="0.5"><span id="buildingMinAreaVal" class="control-value">0.5</span></div>
                <p class="control-help">Tiny footprints are omitted and complex outlines simplified at output scale. This keeps large city maps responsive. Set 0 mm² to retain all small buildings.</p>
              </div>
            </div>
            <div class="layer-item" data-layer="roads" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Roads</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="Roads" class="ios-switch" id="roadToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <div class="cust-row"><span style="margin:0" class="ui-label">Color</span><div class="color-dot" id="roadColorDot" style="background:#C9A75A"><input type="color" id="roadColor" value="#C9A75A"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Line Width (mm)</span><input type="range" id="roadWidth" min="0.05" max="2" step="0.01" value="0.2"><input type="number" id="roadWidthInput" class="width-input" min="0.05" max="2" step="0.01" value="0.2"></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="roadOpacity" min="0" max="100" step="1" value="75"><span id="roadOpacityVal" style="font-size:11px;width:46px;text-align:right;">75%</span></div>
              </div>
            </div>
            <div class="layer-item" data-layer="rivers" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Rivers</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="Rivers" class="ios-switch" id="riverToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <div class="cust-row"><span style="margin:0" class="ui-label">Line Color</span><div class="color-dot" id="riverColorDot" style="background:#7DB5D3"><input type="color" id="riverColor" value="#7DB5D3"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Line Width (mm)</span><input type="range" id="riverWidth" min="0.05" max="2" step="0.01" value="0.2"><input type="number" id="riverWidthInput" class="width-input" min="0.05" max="2" step="0.01" value="0.2"></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="riverOpacity" min="0" max="100" step="1" value="85"><span id="riverOpacityVal" style="font-size:11px;width:46px;text-align:right;">85%</span></div>
              </div>
            </div>
            <div class="layer-item" data-layer="water" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Water Areas</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="Water areas" class="ios-switch" id="waterAreaToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <p class="control-help">Shows mapped water surfaces, including lakes, wide rivers and coastal water. Use Rivers for stream and channel lines.</p>
                <div class="cust-row"><span style="margin:0" class="ui-label">Fill</span><div class="color-dot" id="waterAreaColorDot" style="background:#7DB5D3"><input type="color" id="waterAreaColor" value="#7DB5D3"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="waterAreaOpacity" min="0" max="100" step="1" value="45"><span id="waterAreaOpacityVal" style="font-size:11px;width:46px;text-align:right;">45%</span></div>
              </div>
            </div>
            <div class="layer-item" data-layer="green" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Green Areas</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="false" aria-label="green Area" class="ios-switch" id="greenAreaToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <div class="cust-row"><span style="margin:0" class="ui-label">Fill</span><div class="color-dot" id="greenAreaColorDot" style="background:#7FAE8A"><input type="color" id="greenAreaColor" value="#7FAE8A"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="greenAreaOpacity" min="0" max="100" step="1" value="15"><span id="greenAreaOpacityVal" style="font-size:11px;width:46px;text-align:right;">15%</span></div>
              </div>
            </div>
            <div class="layer-item open" data-layer="contours" draggable="true" style="margin-top:10px;">
              <div class="layer-head drag-ready">
                <div class="layer-info">
                  <span class="drag-handle" data-tooltip="Drag to change the drawing order.">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 6h8M8 12h8M8 18h8"/></svg>
                  </span>
                  <svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 9l6 6 6-6"/></svg>
                  <span>Contour Lines</span>
                </div>
                <div class="layer-actions">
                  <button class="layer-move" data-move="up" data-tooltip="Move the layer forward." aria-label="Move layer up">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6l-6 6h12z"/></svg>
                  </button>
                  <button class="layer-move" data-move="down" data-tooltip="Move the layer behind the next one." aria-label="Move layer down">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 18l6-6H6z"/></svg>
                  </button>
                  <button type="button" role="switch" aria-checked="true" aria-label="Contours" class="ios-switch on" id="contourToggle"></button>
                </div>
              </div>
              <div class="layer-body">
                <div class="cust-row"><span style="margin:0" class="ui-label">Color</span><div class="color-dot" style="background:#10141B"><input type="color" id="contourColor" value="#10141B"></div></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Line Width (mm)</span><input type="range" id="contourWidth" min="0.05" max="2" step="0.01" value="0.2"><input type="number" id="contourWidthInput" class="width-input" min="0.05" max="2" step="0.01" value="0.2"></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Bold Every Nth</span><input type="range" id="contourEmphasis" min="0" max="20" step="1" value="10"><span id="contourEmphasisVal" style="font-size:11px;width:60px;text-align:right;">10th line</span></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Density</span><input type="range" id="contourDensity" min="5" max="100" step="5" value="24"><span id="contourDensityVal" style="font-size:11px;width:40px;text-align:right;">24</span></div>
          <div class="cust-row"><span style="margin:0" class="ui-label">Opacity (%)</span><input type="range" id="contourOpacity" min="0" max="100" step="1" value="80"><span id="contourOpacityVal" style="font-size:11px;width:46px;text-align:right;">80%</span></div>
                <div class="cust-row"><span style="margin:0" class="ui-label">Smoothing</span><input type="range" id="contourSmooth" min="0" max="5" step="1" value="4"><span id="contourSmoothVal" style="font-size:11px;width:40px;text-align:right;">4</span></div>
              </div>
            </div>
          </div>
        </div>
        <details class="model-advanced">
          <summary>Elevation shading for PNG</summary>
          <div class="layer-item" style="padding: 12px 14px; display:flex; flex-direction:column; gap:10px;">
            <div class="toggle-row">
              <span style="font-weight:600; font-size:14px;">Layered Height Bands</span>
              <button type="button" role="switch" aria-checked="false" aria-label="Layered height bands" class="ios-switch" id="pngLayerToggle"></button>
            </div>
            <p style="font-size:11px; color:var(--color-text-sec); margin:0; line-height:1.4;">
              Fills each contour band with stepped colors and hillshade based on the lowest/highest points in the frame.
            </p>
            <div id="pngLayerOptions" style="display:none;">
              <div class="cust-row">
                <label class="ui-label" for="pngScheme" style="margin:0">Color Scheme</label>
                <select id="pngScheme">
                  <option value="color" selected>Topographic Color</option>
                  <option value="mono">Topographic Mono</option>
                  <option value="terra">Terra Warm</option>
                  <option value="glacier">Glacier Cool</option>
                </select>
              </div>
              <div class="cust-row">
                <label class="ui-label" for="pngBlendMode" style="margin:0">Blend Mode</label>
                <select id="pngBlendMode">
                  <option value="normal" selected>Normal</option>
                  <option value="multiply">Multiply</option>
                  <option value="color">Color</option>
                </select>
              </div>
              <div class="cust-row">
                <label class="ui-label" for="pngGradOpacity" style="margin:0">Fill Opacity (%)</label>
                <input type="range" id="pngGradOpacity" min="0" max="100" step="1" value="50">
                <span id="pngGradOpacityVal" style="font-size:11px;width:36px;text-align:right;">50%</span>
              </div>
              <div class="cust-row">
                <label class="ui-label" for="pngGradShift" style="margin:0">Gradient Shift (%)</label>
                <input type="range" id="pngGradShift" min="-80" max="80" step="1" value="0">
                <span id="pngGradShiftVal" style="font-size:11px;width:44px;text-align:right;">0%</span>
              </div>
              <div class="cust-row">
                <label class="ui-label" for="pngGradScale" style="margin:0">Gradient Scale (%)</label>
                <input type="range" id="pngGradScale" min="30" max="200" step="1" value="100">
                <span id="pngGradScaleVal" style="font-size:11px;width:44px;text-align:right;">100%</span>
              </div>
              <div class="gradient-preview" id="pngGradientPreview"></div>
              <div class="info-pill" id="pngRangeInfo" style="margin-top:10px;">Range: --</div>
            </div>
          </div>
        </details>
        </div>
        <div class="mode-3d">
          <section class="inspector-section" aria-labelledby="modelSetupHeading">
            <h3 id="modelSetupHeading" class="inspector-heading">Model setup</h3>
            <div class="model-preset-grid">{#each Object.entries(MODEL_PRESETS) as [key,preset]}<button class="preset-card" data-model-preset={key} aria-pressed={key==='landscape'}><strong>{preset.name}</strong><small>{preset.description}</small></button>{/each}</div>
            <div class="input-grid">
              <div><label class="ui-label" for="model-width">Print width (mm)</label><input id="model-width" type="number" min="50" max="300" value="200" data-tooltip="Scales the whole model while keeping its proportions."></div>
              <div>
                <label class="ui-label" for="model-resolution">Mesh quality</label>
                <select id="model-resolution" aria-describedby="modelResolutionHelp">
                  <option value="40">Draft</option>
                  <option value="100">Balanced</option>
                  <option value="160">Fine</option>
                  <option value={ULTRA_MESH_RESOLUTION}>Ultra</option>
                </select>
              </div>
            </div>
            <p class="control-help" id="modelResolutionHelp">Ultra adds terrain detail. Curved frames and dense layers can limit mesh quality.</p>
          </section>
          <section class="inspector-section" aria-labelledby="modelLayersHeading">
            <h3 id="modelLayersHeading" class="inspector-heading">Map layers</h3>
            <div class="model-layer-grid">
              {#each Object.entries(MODEL_LAYERS) as [key,layer]}<label class="check-row"><input id={'model-'+key} type="checkbox">{layer.label}</label>{/each}
            </div><p class="control-help">Turn terrain relief off for a flat base.</p>
            <details class="model-advanced model-adjustments"><summary>Layer adjustments</summary>
              <label class="ui-label" for="model-adjustment-layer">Layer to adjust</label>
              <select id="model-adjustment-layer">
                {#each Object.entries(MODEL_LAYERS) as [key,layer]}<option value={key}>{key==='terrain'?'Terrain / base':layer.label}</option>{/each}
              </select>
              <div class="model-color-control">
                <label class="ui-label" for="model-layer-color">Layer color</label>
                <input id="model-layer-color" type="color" value={MODEL_LAYERS.terrain.color} aria-describedby="model-layer-color-help">
              </div>
              <p id="model-layer-color-help" class="control-help">Used in the 3D preview and 3MF export.</p>
              {#each Object.entries(MODEL_LAYERS) as [layerKey,layer]}
                <div data-model-adjustment={layerKey} hidden={layerKey!=='terrain'}>
                  {#each layer.controls as [key,label,min,max]}
                    <div class="model-scale-control">
                      <label class="ui-label" for={'model-'+key}>{label}</label>
                      <output id={'model-'+key+'-value'} for={'model-'+key}>100%</output>
                      <input id={'model-'+key} type="range" data-unit="%" {min} {max} step="5" value="100" aria-valuetext="100%">
                    </div>
                  {/each}
                  <p class="control-help">{layer.help}</p>
                </div>
              {/each}
            </details>
          </section>
          <details class="model-advanced"><summary>Advanced model settings</summary>
            <div class="model-scale-control"><label class="ui-label" for="model-base" title="Measured from the print bed to the lowest visible terrain or water surface.">Base thickness</label><output id="model-base-value" for="model-base">2 mm</output><input id="model-base" type="range" min="1" max="10" step="0.5" value="2" data-unit=" mm"></div>
            <label class="ui-label" for="model-fallbackHeight">Typical building height (metres)</label><input id="model-fallbackHeight" type="number" min="1" max="100" value="9" aria-describedby="estimated-height-help">
            <p id="estimated-height-help" class="control-help">Estimates use each footprint, building type and nearby mapped heights. Adjust their spread under Layer adjustments → Buildings.</p>
            <label class="ui-label" for="model-minBuildingArea">Minimum building footprint (mm²)</label><input id="model-minBuildingArea" type="number" min="0" max="20" step="0.01" value="0.16">
          </details>
          <div class="model-actions">
            <button id="updateModel" class="btn-secondary" data-tooltip="Refresh the interactive view with your current settings.">Update quick preview</button>
            <button id="prepareModel" class="btn-main" data-tooltip="Build the solid now so it is ready to download in Export.">Prepare printable model</button>
          </div>

        </div>
      </div>


      <details class="source-details"><summary>Loading details</summary><p id="loadMetrics" class="status-text">Waiting for area data.</p><span class="status-text">Building and tile sources include Overture Maps Foundation, OpenFreeMap / OpenMapTiles and VersaTiles / Shortbread. Map data © OpenStreetMap contributors.</span></details>
      <details class="source-details"><summary>Data sources & credits</summary><div class="status-text">Data: <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noopener noreferrer">Mapzen terrain source credits</a> · <a href="https://mapterhorn.com/attribution/" target="_blank" rel="noopener noreferrer">Mapterhorn terrain credits</a> (also served by VersaTiles) · © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>. <a href={base + '/landmark-credits.txt'} target="_blank" rel="noopener noreferrer">Giza scan authors and licenses</a>. <a href="https://docs.overturemaps.org/attribution/" target="_blank" rel="noopener noreferrer">Overture Maps credits</a>. Place search: Nominatim, with Photon by komoot as fallback. Keep source credits with published exports.</div></details>


      </div>
      <div class="preview-next">
        <button id="closePreview" class="btn-secondary" type="button"><ArrowLeft size={16} aria-hidden="true" /> Area</button>
        <button id="backToStyle" class="btn-secondary" type="button" hidden><ArrowLeft size={16} aria-hidden="true" /> Back to preview</button>
        <button id="toExport" class="btn-main" type="button">Continue to export <ArrowRight size={17} aria-hidden="true" /></button>
      </div>
    </div>
  </div>
</section>

<div id="control-tooltip" class="control-tooltip" role="tooltip" hidden></div>
