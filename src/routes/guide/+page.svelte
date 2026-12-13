<script>
  import { base } from '$app/paths';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import BookOpen from '@lucide/svelte/icons/book-open';
  import rome from '../../../docs/images/area-rome.webp';
  import k2 from '../../../docs/images/k2-export.webp';
  import sydney from '../../../docs/images/sydney-map.webp';
  import WorldBuilding from '$lib/WorldBuilding.svelte';
  import { faq } from './faq.js';

  const art = base + '/illustrations/svg/';
  const chapters = [
    ['make', 'Make a map'], ['bambu', 'Print with Bambu Studio'],
    ['paper', 'Paper, laser & pen'], ['help', 'Frequently asked questions']
  ];
</script>

<svelte:head>
  <title>Make your first map · Topomapper user guide</title>
  <meta name="description" content="An illustrated guide to choosing a place, downloading a map, and printing it in one or more colors with Bambu Studio. Includes paper, laser and pen plotter exports." />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@500;600;700&family=DM+Sans:wght@400;500;600;700;800&display=swap" />
</svelte:head>

<div class="guide">
  <header class="masthead standalone-only">
    <a class="wordmark" href={base + '/'}><img src={base+'/wordmark.svg'} width="417" height="96" alt="Topomapper" /></a>
    <a class="editor-link" href={base + '/'}>Map editor <ArrowRight size={17} aria-hidden="true" /></a>
  </header>

  <main>
    <div class="guide-cover">
      <div>
        <p class="guide-label"><BookOpen size={16} aria-hidden="true" /> User guide</p>
        <h1>Make your<br />first map</h1>
        <p class="lead">Pick a place you know. Turn it into a relief you can hold, a print for your wall, or a drawing for your laser or plotter.</p>
      </div>
      <div class="hero-art"><WorldBuilding cover={true} /></div>
    </div>

    <nav class="chapters" aria-label="Guide chapters">
      {#each chapters as [id,label]}
        <a href={'#'+id}>{label}<span aria-hidden="true">↓</span></a>
      {/each}
    </nav>

    <section id="make" aria-labelledby="make-title">
      <div class="section-title"><img src={art+'selection-frame.svg'} alt="" width="65" height="65" /><h2 id="make-title">Make a map in Topomapper</h2></div>
      <div class="spread">
        <ol class="steps">
          <li><h3>Frame your place</h3><p>In <strong>Area</strong>, type a place and choose a suggestion, or pick <strong>Matterhorn</strong> for a first mountain print. Drag the map and zoom until the bright frame surrounds what you want. Choose the frame under <strong>Shape and size</strong>.</p></li>
          <li><h3>Pick what you’re making</h3><p>Choose <strong>Continue to format → 3D print</strong>. Under <strong>Layers</strong>, start with <strong>Terrain relief</strong> for mountains. For a neighborhood, add <strong>Buildings</strong> and <strong>Roads</strong>. Add <strong>Water areas</strong> for lakes and <strong>Rivers</strong> for channel lines. Select <strong>Load map &amp; preview</strong>.</p></li>
          <li><h3>Choose the size and colors</h3><p>In <strong>Preview</strong>, try a <strong>Print width</strong> of 100 mm for a first test. At <strong>100%</strong> terrain relief, the slopes keep their real proportions. Under <strong>Layer adjustments</strong>, pick a feature and its color. Zoom in to check a roof or shoreline.</p></li>
          <li><h3>Save the model to your computer</h3><p>Choose <strong>Continue to export → 3MF · multicolor print</strong>, then <strong>Prepare &amp; download 3MF</strong>. If you already prepared the model, choose <strong>Download 3MF</strong>. Look in your browser’s downloads for the <strong>.3mf</strong> file.</p></li>
        </ol>
        <div class="photos">
          <figure><a class="photo" href={rome} target="_blank" rel="noopener" aria-label="Open full-size area selection screenshot"><img src={rome} width="1440" height="945" alt="The circular selection surrounds central Rome. The map outside the circle is dimmed." /></a><figcaption>The bright part of the frame becomes your map.</figcaption></figure>
          <figure><a class="photo" href={k2} target="_blank" rel="noopener" aria-label="Open full-size 3D export screenshot"><img loading="lazy" src={k2} width="1440" height="945" alt="K2 in the export step, with a solid terrain model and the Download 3MF button." /></a><figcaption>A finished K2 map, ready to download.</figcaption></figure>
        </div>
      </div>
    </section>

    <section id="bambu" aria-labelledby="bambu-title">
      <div class="section-title"><img src={art+'filament-spool.svg'} alt="" width="65" height="65" /><h2 id="bambu-title">Print with Bambu Studio</h2></div>
      <p class="intro">The 3MF holds the map and its colors. Bambu Studio is the <em>slicer</em> that turns it into printing instructions for your particular printer. <a href="https://github.com/bambulab/BambuStudio/releases" target="_blank" rel="noopener">Download Bambu Studio from Bambu Lab</a>.</p>
      <div class="spread bambu-spread">
        <ol class="steps print-steps">
          <li><h3>Open the 3MF as a project</h3><p>In Bambu Studio, use <strong>File → Open Project</strong> and choose your download. If asked how to open it, choose the project option to keep the parts and their assigned colors together.</p></li>
          <li><h3>Match your printer and plate</h3><p>In <strong>Prepare</strong>, select your Bambu printer, the nozzle size installed on it, the plate you’ll use, and a standard process for that nozzle. The project includes a reference plate. Arrange the map flat on your actual plate, with room for the small <strong>prime tower</strong> that the printer may use during color changes.</p></li>
          <li><h3>Match map parts to spools</h3><p><strong>With an AMS</strong> (Bambu’s automatic filament system), load the PLA colors you want. In <strong>Prepare → Project Filaments</strong>, choose the installed material profile for each spool and keep its map color. Then expand the map in <strong>Objects</strong> to see its parts. To change one, right-click the part, choose <strong>Change Filament</strong>, and pick a project filament. Parts can share a filament.</p><p><strong>With one spool</strong>, the easiest option is to download <strong>STL · single mesh</strong> from Topomapper and open it in a new Studio project. Choose your printer and the filament you loaded. The roads, buildings and relief keep their shapes in one color.</p></li>
          <li><h3>Inspect the slice</h3><p>Click <strong>Slice plate</strong>. In <strong>Preview</strong>, choose <strong>Filament</strong> under <strong>Color Scheme</strong>. Move the vertical layer slider from the base toward the rooftops. Check where each color will print, plus the time and filament estimates.</p></li>
          <li><h3>Send it to your printer</h3><p>With the correct plate installed and clear, click <strong>Print plate</strong> and select your connected printer. Match each project color to its physical AMS slot, or select your external spool for a single-color job. Confirm the matches before starting the print.</p></li>
        </ol>
        <div class="print-examples">
        <aside class="spool-example" aria-labelledby="spool-title">
          <h3 id="spool-title">Two spools, three parts</h3>
          <p>For a cream village by a blue lake, assign the parts like this. At the printer, choose the slots where you loaded those spools.</p>
          <table>
            <thead><tr><th scope="col">Map part</th><th scope="col">PLA spool</th></tr></thead>
            <tbody>
              <tr><td>Terrain</td><td><i class="cream" aria-hidden="true"></i> Cream</td></tr>
              <tr><td>Buildings</td><td><i class="cream" aria-hidden="true"></i> Cream</td></tr>
              <tr><td>Water</td><td><i class="blue" aria-hidden="true"></i> Blue</td></tr>
            </tbody>
          </table>
        </aside>

        </div>
      </div>
    </section>

    <section id="paper" aria-labelledby="paper-title">
      <div class="section-title"><img src={art+'folded-map.svg'} alt="" width="65" height="65" /><h2 id="paper-title">Paper, laser &amp; pen</h2></div>
      <p class="intro">Choose <strong>2D map</strong> in Format. Turn on the layers you want, choose <strong>Load map &amp; preview</strong>, then pick a style. Your next step depends on what you’ll make.</p>
      <div class="spread">
        <dl class="formats">
          <dt>Paper or poster <span>PNG</span></dt><dd>Try <strong>Shaded Landscape</strong>. In Export, choose a PNG resolution around 300 DPI for your intended paper size. Download the PNG, then print at <strong>actual size / 100%</strong> to keep the dimensions you chose.</dd>
          <dt>Pen plotter or drawing editor <span>SVG</span></dt><dd>Try <strong>Laser Linework</strong> for clean paths. Download SVG and open it in your drawing or plotter software. Choose the paths you want the pen to follow.</dd>
          <dt>Laser or CAD <span>DXF</span></dt><dd>Download DXF and set the import units to <strong>millimetres</strong>. Turn on the frame in <strong>Vector file options</strong> only if you want its outline. In the laser software, assign cut or engrave to the desired layers and preview the paths before running the job.</dd>
        </dl>
        <figure><a class="photo" href={sydney} target="_blank" rel="noopener" aria-label="Open full-size Sydney map screenshot"><img loading="lazy" src={sydney} width="1360" height="850" alt="Sydney Harbour in a 2D map preview, with pale blue water, streets and editable style presets." /></a><figcaption>Sydney Harbour in the 2D editor.</figcaption></figure>
      </div>
    </section>

    <section id="help" class="help" aria-labelledby="help-title">
      <h2 id="help-title">Frequently asked questions</h2>
      <nav class="faq-index" aria-label="FAQ topics">
        {#each faq as group}<a href={'#'+group.id}>{group.title}</a>{/each}
      </nav>
      {#each faq as group}
        <div class="faq-group" id={group.id}>
          <h3>{group.title}</h3>
          {#each group.questions as [question,answer]}
            <details><summary>{question}</summary><p>{answer}</p></details>
          {/each}
        </div>
      {/each}
    </section>
  </main>

  <footer><span>Topomapper user guide · <a href={base + '/terms.txt'} target="_blank" rel="noopener">Noncommercial use terms</a></span><a class="standalone-only" href={base + '/'}>Open the map editor <span aria-hidden="true">→</span></a></footer>
</div>

<style>
  /* The guide is prerendered without client scripts. The editor marks the
     document it embeds in its dialog, so the links back to it are hidden. */
  :global(html.embedded) .standalone-only { display:none; }
  :global(body:has(.guide)) { display:block; height:auto; overflow:visible; }
  .guide { max-width:1100px; margin:0 auto; padding:0 clamp(20px,5vw,68px); font:400 1rem/1.6 var(--font-body); }
  .guide a { text-decoration-thickness:1px; }
  .guide a:hover { color:#81442f; }
  .guide :is(a,summary):focus-visible { outline:3px solid #6f5741; outline-offset:3px; }
  .masthead, footer { display:flex; align-items:center; justify-content:space-between; gap:14px; padding:18px 0; border-bottom:1px solid var(--color-border); }
  .wordmark,.editor-link,.guide-label { display:inline-flex; align-items:center; gap:9px; }
  .wordmark img { width:auto; height:38px; max-width:100%; }
  .wordmark { font:700 21px/1 var(--font-display); letter-spacing:-.7px; text-decoration:none; }
  .editor-link { font-weight:700; font-size:.88rem; text-decoration:none; border:1px solid var(--color-border-strong); border-radius:9px; padding:7px 12px; }
  .editor-link:hover { background:var(--sand); }
  .guide-cover { display:grid; grid-template-columns:1.15fr 1fr; gap:14px; align-items:center; padding:clamp(28px,5vw,62px) 0 30px; }
  .guide-label { margin:0 0 12px; color:var(--color-primary); font-size:.88rem; font-weight:700; }
  h1,h2,h3,dt { font-family:var(--font-display); color:var(--color-text); }
  h1 { font-size:clamp(3.2rem,7vw,5.25rem); letter-spacing:-.06em; line-height:.96; margin:0; }
  .lead { max-width:40ch; line-height:1.5; font-size:1.13rem; margin:18px 0 0; }
  .hero-art { position:relative; z-index:2; }
  .chapters { display:flex; flex-wrap:wrap; gap:5px 20px; padding:12px 0; border-block:1px solid var(--color-border-strong); }
  .chapters a { font-size:.94rem; font-weight:700; text-decoration:none; padding:5px 0; }
  .chapters span { color:var(--color-accent); padding-left:6px; }
  section { padding:clamp(30px,5vw,56px) 0; border-bottom:1px solid var(--color-border); scroll-margin-top:12px; }
  .section-title { display:flex; align-items:center; gap:12px; margin:0 0 20px; }
  .section-title img { border-radius:16px; background:var(--step-area); width:60px; height:60px; flex:none; }
  #bambu .section-title img { background:var(--clay); }
  #paper .section-title img { background:var(--sage); }
  h2 { font-size:clamp(1.7rem,3.8vw,2.55rem); line-height:1.08; letter-spacing:-.045em; margin:0; }
  h3,dt { margin:0; font-size:1.18rem; line-height:1.3; letter-spacing:-.025em; }
  p,dd,figcaption { color:#554d43; }
  .intro { max-width:69ch; margin:0 0 24px; }
  .spread { display:grid; grid-template-columns:minmax(0,1.12fr) minmax(0,1fr); align-items:start; gap:clamp(20px,4vw,48px); }
  .steps { padding:0; margin:0; list-style:none; counter-reset:step; }
  .steps li { position:relative; counter-increment:step; padding-left:39px; margin-bottom:22px; }
  .steps li:last-child { margin-bottom:0; }
  .steps li::before { content:counter(step); position:absolute; top:0; left:0; width:27px; height:27px; display:grid; place-items:center; border-radius:50%; background:var(--step-area); font:700 .88rem var(--font-display); }
  .print-steps li::before { background:var(--clay); }
  .steps p { margin:6px 0 0; }
  .photos { display:grid; gap:22px; }
  figure { margin:0; }
  .photo { display:block; border:1px solid var(--color-border-strong); border-radius:12px; overflow:hidden; background:var(--color-panel); cursor:zoom-in; }
  .photo:hover { box-shadow:var(--shadow-soft); }
  figure img { display:block; width:100%; height:auto; }
  figcaption { font-size:.84rem; line-height:1.45; margin-top:7px; }
  .print-examples { display:grid; gap:20px; }
  .spool-example { padding:clamp(14px,2.4vw,24px); background:var(--color-panel); border:1px solid var(--color-border); border-radius:15px; }
  .spool-example p { font-size:.95rem; margin:6px 0 12px; }
  .spool-example table { width:100%; border-collapse:collapse; text-align:left; font-size:.94rem; }
  .spool-example th { font-size:.83rem; color:var(--color-primary); }
  .spool-example td,.spool-example th { padding:5px 0; border-bottom:1px solid var(--color-border); }
  .spool-example i { display:inline-block; width:.9em; height:.9em; border:1px solid #736d60; border-radius:50%; vertical-align:-.05em; }
  .cream { background:#eee2bc; } .blue { background:#6a9ea9; }
  .formats { margin:0; }
  dt { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  dt span { background:var(--sage); color:#48553e; font:700 .78rem var(--font-mono); border-radius:5px; padding:3px 6px; }
  dd { margin:5px 0 18px; } dd:last-child { margin-bottom:0; }
  .faq-index { display:flex; flex-wrap:wrap; gap:5px 16px; margin:12px 0 22px; }
  .faq-index a { font-size:.92rem; color:#4d5b41; font-weight:600; }
  .faq-group { margin:26px 0 0; scroll-margin-top:16px; }
  .faq-group h3 { margin:0 0 8px; }
  .help h2 { margin-bottom:16px; }
  .help details { border-top:1px solid var(--color-border); padding:12px 0; }
  .help summary { cursor:pointer; font-weight:700; }
  .help details p { margin:6px 0 0; max-width:75ch; }
  footer { border:0; font-size:.88rem; padding:22px 0 32px; }
  @media(max-width:720px) {
    .spread { grid-template-columns:1fr; }
    .photos { grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }
    .guide-cover { grid-template-columns:1.25fr 1fr; }
    .lead { font-size:1rem; }
    .chapters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:2px 10px; }
    .chapters a { font-size:.87rem; }
  }
  @media(max-width:500px) {
    .guide-cover { display:block; position:relative; }
    .guide-cover > div:first-child { position:relative; z-index:1; }
    .guide-cover h1 { font-size:clamp(2.6rem,10vw,3.25rem); max-width:64%; }
    .wordmark img { height:32px; }
    .hero-art { position:absolute; top:23px; right:0; width:32%; }
    .lead { margin-top:20px; }
    .photos { grid-template-columns:1fr; }
    .section-title { gap:8px; }
    .section-title img { width:50px; height:50px; }
  }
</style>
