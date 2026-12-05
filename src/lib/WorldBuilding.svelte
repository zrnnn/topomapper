<script>
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  export let cover=false;
  let paused=false;
  $: prefix=cover?'guide-world':'loading-world';
  const cycle=16;
  // Five chapters per lap. The second lap has a fresh line for each action.
  const captions=[
    'Tracing the mountain ridges…', 'Filling the lake, one drop at a time…',
    'Putting the roofs on straight…', 'Helping the saplings put down roots…',
    'Taking in the view…', 'Counting the creases in the mountain…',
    'Showing the river the way downhill…', 'Leaving room for a little village…',
    'Growing the neighborhood canopy…', 'Checking the view from the bridge…'
  ];
  const rain=[{x:177,y:132,lag:0},{x:199,y:142,lag:.78},{x:219,y:145,lag:1.28}];
  // Coordinates are contact points on the tile, ordered from the back bank forward.
  const houses=[{x:110,y:148,size:.94,lag:0},{x:77,y:161,size:.77,lag:.82}];
  const trees=[{x:211,y:173,size:.85,pine:true,lag:0},{x:188,y:184,size:.95,pine:false,lag:.42},{x:169,y:199,size:.78,pine:true,lag:.84}];
  const tile='M26 158Q26 154 33 150L138 95Q150 89 162 95L265 146Q273 150 273 154Q273 158 266 162L163 218Q152 224 140 218L33 165Q26 162 26 158Z';
  const lake='M163 139C168 132 159 126 172 119C182 114 193 122 199 126C207 132 222 127 233 136C245 145 241 154 230 157C215 162 202 152 188 155C178 158 170 155 164 152C158 149 159 144 163 139Z';
  const river='M171 148C168 157 149 155 151 166C153 173 152 176 144 181C135 187 120 187 120 199Q120 205 109 208';
</script>

<div class="world-building" class:paused class:cover style:--cycle="{cycle}s" style:--caption-cycle="{cycle*2}s">
  {#if cover}
    <label class="cover-motion" title="Pause or resume the illustration">
      <input type="checkbox" aria-label="Pause scene animation" />
      <span class="stop-icon"><Pause size={15} aria-hidden="true"/></span><span class="play-icon"><Play size={15} aria-hidden="true"/></span>
    </label>
  {:else}
    <button class="motion-control" type="button" aria-label={paused?'Resume illustration':'Pause illustration'}
      title={paused?'Resume illustration':'Pause illustration'} on:click={()=>paused=!paused}>
      {#if paused}<Play size={15} aria-hidden="true"/>{:else}<Pause size={15} aria-hidden="true"/>{/if}
    </button>
  {/if}
  <svg class="world-scene" aria-hidden="true" viewBox="0 0 300 300" width="300" height="300" fill="none" focusable="false">
    <defs>
      <pattern id={prefix+'-specks'} width="9" height="9" patternUnits="userSpaceOnUse"><circle cx="2" cy="3" r=".65" fill="#ae9c7d" opacity=".4"/></pattern>
      <clipPath id={prefix+'-tile'}><path d={tile}/></clipPath>
      <clipPath id={prefix+'-shore'}><path d={lake}/></clipPath>
      <g id={prefix+'-walls'}>
        <path d="M-16-1V-17L-7-25 2-8V8Z" fill="#fae9c5"/>
        <path d="M2 8 16 1V-15L2-8Z" fill="#d5b68f"/>
        <path d="m-10 2 0-8 5 2v8" fill="#a37559" stroke-width="1.15"/>
        <path d="m6-4 5-2.5v5L6 1Z" fill="#839c9b" stroke-width="1.1"/>
        <path d="m-12-13 3 1.5" stroke="#b6a384" stroke-width="1"/>
      </g>
      <g id={prefix+'-roof'}>
        <path d="m-18-16 14-7 11-10-14 7Z" fill="#bb7863"/>
        <path d="M-7-26 7-33 18-15 3-7Z" fill="#d9977e"/>
        <path d="m-2-26 9 15m-4-18 9 15" stroke="#aa715c" stroke-width="1"/>
      </g>
    </defs>
    <circle cx="150" cy="147" r="115" fill="#f1e7d6"/><circle cx="150" cy="147" r="115" fill={'url(#'+prefix+'-specks)'}/>
    <g class="motion clouds" stroke="#b4a286" stroke-width="1.25" stroke-linejoin="round" fill="#fff9ed">
      <path d="M46 103c-8 0-7-9-1-10 3-10 15-10 18-1 6-1 10 2 10 6 0 3-2 5-6 5Z"/>
      <path d="M214 83c-9 0-9-9-3-11 1-8 11-11 17-5 6-2 11 2 11 6 7 0 8 10 0 10Z"/>
    </g>
    <ellipse cx="150" cy="245" rx="99" ry="13" fill="#ac9073" opacity=".19"/>
    <g stroke="#574c3d" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">
      <!-- The cut faces share the exact front edge of the top. Only the top receives water. -->
      <path d="M26 158V180Q26 184 33 187L140 240Q152 246 163 240L266 184Q273 180 273 176V154L151 216Z" fill="#d2ab86"/>
      <path d="M152 220 273 154V176Q273 180 266 184L163 240Q158 243 152 243Z" fill="#b98669" stroke="none"/>
      <path d="M31 178q1 2 6 4l101 50q12 7 23 1l104-55m-221 3 20 10m35 16 17 8m68 4 22-12m26-14 13-7" stroke="#a77d60" stroke-width="1.1"/>
      <path d={tile} fill="#c7d1aa"/>
      <g clip-path={'url(#'+prefix+'-tile)'}>
        <path d="M28 144q25-4 47-19t55-13q25 4 40 14-17-2-32 5t-38 7q-20-1-38 9t-34 7Z" fill="#dce1bd" stroke="none"/>
        <path d="M55 150q19-16 39-12m-48 18 10-4m84 47 10 4 10-5m58-32 14-4m-9 10 9-5" stroke="#95a378" stroke-width="1.15"/>
        <path d="M56 162q14 6 28 1t30 4l20 7m20 10q13 6 27 1" stroke="#efe2bc" stroke-width="5.6"/>
        <path d="M56 162q14 6 28 1t30 4l20 7m20 10q13 6 27 1" stroke="#ae9470" stroke-width=".85" stroke-dasharray="2 4"/>
        <path d={river} stroke="#a7ad88" stroke-width="4.8"/>
        <path d={lake} fill="#b7be98" stroke="#94a07c" stroke-width="1.2"/>
      </g>
      <g class="motion scene">
        <g clip-path={'url(#'+prefix+'-tile)'}>
          <path class="motion stream" d={river} stroke="#80a6ac" stroke-width="4.4" pathLength="1"/>
          <path class="motion stream" d={river} stroke="#c2dad3" stroke-width="1" pathLength="1"/>
          <g clip-path={'url(#'+prefix+'-shore)'}>
            <g transform="translate({rain[0].x} {rain[0].y})"><g class="motion water">
              <ellipse rx="76" ry="40" fill="#95b9bb" stroke="none"/>
            </g></g>
            <g class="motion water-light" fill="none">
              <path d="M160 148q10 8 24 6t27 2q17 7 30-1" stroke="#7fa4aa" stroke-width="3.6"/>
              <path d="M168 141q6-2 14 0m18-6q6-1 11 1m4 11 8 1" stroke="#d7e6db" stroke-width="1.4"/>
            </g>
            {#each rain as drop}
              <g transform="translate({drop.x} {drop.y})" style:--lag="{drop.lag}s">
                <g class="motion ripple" stroke="#e9f1df" stroke-width="1.3"><ellipse rx="9" ry="3.5" vector-effect="non-scaling-stroke"/></g>
              </g>
            {/each}
          </g>
        </g>
      </g>
      <!-- The ridge is rooted in the rear meadow, with one continuous snowline. -->
      <path d="m67 137 19-17 10-17 7 5 10-13 8 4 15-32 7 8 5-5 9 20 5-2 9 17 6-2 16 18-15 7-17-2-14 9-22-5-19 6-14-2-13 6Z" fill="#a8b49a"/>
      <path d="m136 67-4 30 9 12-1 9 7 17 14-9-9-6-4-16-8-8Zm-40 36-4 20-13 17 13-6 15-15Z" fill="#809384" stroke="none"/>
      <path d="m127 86 9-19 7 8 5-5 9 20-7-4-3 4-6-9-4 4-4-5Z" fill="#faf1d9"/>
      <path class="motion crags" d="m119 108 8-11m-20 27 10-8 5 1m21-17 5 10 7 5m9-7 9 12m-39-5 6 10" stroke="#6e826e" stroke-width="1.1" pathLength="1"/>

      <g class="motion scene">
        {#each rain as drop}
          <g transform="translate({drop.x} {drop.y})" style:--lag="{drop.lag}s">
            <path class="motion drop" d="M0 0C-4 0-5.8-3.2-4.4-6.5-3.6-8.7-1.6-10.6 0-15 1.5-10.5 4.7-7.5 4.7-4.6 4.7-1.8 2.4 0 0 0Z" fill="#a5c8c8" stroke="#668f95" stroke-width="1.1"/>
            <path class="motion splash" d="m-3-2-3-3m9 2 3-4" stroke="#779fa4" stroke-width="1.2"/>
          </g>
        {/each}
        {#each houses as house}
          <g transform="translate({house.x} {house.y}) scale({house.size})" style:--lag="{house.lag}s">
            <path class="motion house-shadow" d="m-16-1 15-7 24 12-15 7Z" fill="#748366" opacity=".23" stroke="none"/>
            <g class="motion walls"><use href={'#'+prefix+'-walls'}/></g>
            <g class="motion roof"><use href={'#'+prefix+'-roof'}/></g>
          </g>
        {/each}
        <g transform="translate(144 181)"><g class="motion bridge">
          <path d="m-13-5 20 10 7-4v3l-7 4-20-10Z" fill="#aa8261"/>
          <path d="m-13-5 7-4L14 1 7 5Z" fill="#e2c89e"/>
          <path d="m-7-3 7-4m0 7 6-4m-17-1v-5l20 10v5" stroke="#826d55" stroke-width="1.2"/>
        </g></g>
        {#each trees as tree}
          <g transform="translate({tree.x} {tree.y}) scale({tree.size})" style:--lag="{tree.lag}s">
            <ellipse class="motion tree-shadow" cx="4" cy="1" rx="9" ry="2.8" fill="#788667" opacity=".24" stroke="none"/>
            <path class="motion seed" d="M0 0q-5-1-4-6Q1-6 0 0Z" fill="#91a16f" stroke-width="1"/>
            <g class="motion tree">
              <path d="m-1 0-.7-14 3-.8L1 0Z" fill="#a58161" stroke-width="1.1"/>
              <g transform="translate(0 -10)"><g class="motion canopy">
                {#if tree.pine}
                  <path d="m0-24 7 14-3-1 7 11q-5 3-11 2-6 1-11-2l7-11-3 1Z" fill="#869e81"/>
                  <path d="m0-20 1 12 4 5m-6 0-4 2" stroke="#667f68" stroke-width="1.05"/>
                {:else}
                  <path d="M0 2c-7 1-12-3-10-9-2-4 0-8 4-9 1-7 10-10 14-4 4 2 4 6 3 9 5 6 0 13-11 13Z" fill="#a6b588"/>
                  <path d="M0 0q3-5 2-12m0 8 5-4m-6 5-4-4" stroke="#708361" stroke-width="1.15"/>
                {/if}
              </g></g>
            </g>
          </g>
        {/each}
      </g>
    </g>
  </svg>
  {#if !cover}<p class="captions" aria-hidden="true">
    {#each captions as caption,index}<span style:--caption-delay="{index*cycle/5}s">{caption}</span>{/each}
  </p>{/if}
</div>

<style>
  .world-building { --phase:0s; --play:running; position:relative; }
  .cover { --phase:-13s; }
  .cover .world-scene { width:min(340px,100%); }
  .cover-motion { position:absolute; z-index:1; right:3%; bottom:2%; cursor:pointer; }
  .cover-motion input { position:absolute; opacity:0; }
  .cover-motion span { display:grid; place-items:center; width:30px; height:30px; border:1px solid var(--color-border-strong); border-radius:50%; background:var(--color-panel); }
  .cover-motion .play-icon,.cover-motion input:checked ~ .stop-icon { display:none; }
  .cover-motion input:checked ~ .play-icon { display:grid; }
  .cover-motion input:focus-visible ~ span { outline:2px solid var(--color-ring); }
  .motion-control { position:absolute; z-index:1; top:0; right:0; display:grid; place-items:center; width:34px; height:34px; border:1px solid var(--color-border); border-radius:50%; background:var(--color-panel); color:var(--color-text-sec); cursor:pointer; }
  .motion-control:hover,.motion-control:focus-visible { background:var(--sage); color:var(--color-text); }
  .world-building.paused,.cover:has(input:checked),:global(.workspace-activity[data-background=true]) .world-building { --play:paused; }
  .world-scene { display:block; width:min(300px,100%,38dvh); height:auto; margin:0 auto; overflow:visible; }
  .motion { transform-origin:0 0; animation-duration:var(--cycle); animation-delay:calc(var(--phase) + var(--lag,0s)); animation-iteration-count:infinite; animation-fill-mode:both; animation-play-state:var(--play); }
  .scene { animation-name:detail-lap; }
  .clouds { animation-name:cloud-drift; }
  .crags { stroke-dasharray:1; animation-name:ink-ridges; }
  .drop,.seed,.ripple,.splash { opacity:0; }
  .drop { animation-name:rain-fall; }
  .splash { animation-name:impact; }
  .ripple { animation-name:surface-ring; }
  .water { animation-name:fill-basin; }
  .water-light { animation-name:lake-light; }
  .stream { stroke-dasharray:1; animation-name:downstream; }
  .house-shadow { animation-name:house-contact; }
  .walls { animation-name:place-walls; }
  .roof { animation-name:place-roof; }
  .bridge { animation-name:place-bridge; }
  .tree-shadow { animation-name:tree-contact; }
  .seed { animation-name:plant-seed; }
  .tree { animation-name:grow-stem; }
  .canopy { animation-name:open-canopy; }
  .captions { display:grid; place-items:center; min-height:2.7em; margin:0; color:var(--color-text); font:600 14px/1.35 var(--font-body); }
  .captions span { grid-area:1/1; opacity:0; animation:caption-cycle var(--caption-cycle) var(--caption-delay) linear infinite; animation-play-state:var(--play); }

  /* Hide the staggered reset behind a stationary landscape. */
  @keyframes detail-lap { 0%,8%,99%,100% { opacity:0; } 14%,93% { opacity:1; } }
  @keyframes cloud-drift { 0%,100% { transform:translateX(-2px); } 50% { transform:translateX(2px); } }
  @keyframes ink-ridges { 0%,2%,100% { stroke-dashoffset:1; opacity:0; } 15%,94% { stroke-dashoffset:0; opacity:1; } 99% { stroke-dashoffset:0; opacity:0; } }
  /* Every drop and ring uses the same local origin at the water surface. */
  @keyframes rain-fall {
    0%,13% { opacity:0; transform:translateY(-46px); } 14% { opacity:1; transform:translateY(-45px); animation-timing-function:cubic-bezier(.44,.02,.78,.5); }
    19% { opacity:1; transform:translateY(0); } 19.5%,100% { opacity:0; transform:scale(1.15,.12); }
  }
  @keyframes impact { 0%,18.9%,22.5%,100% { opacity:0; } 19% { opacity:.9; transform:scale(.5); } 22.5% { transform:translateY(-1px) scale(1.35); } }
  @keyframes surface-ring { 0%,19%,26%,100% { opacity:0; } 19% { transform:scale(.1); } 19.5% { opacity:.95; } 26% { transform:scale(1.5); } }
  @keyframes fill-basin { 0%,19% { transform:scale(0); } 33%,100% { transform:scale(1); } }
  @keyframes lake-light { 0%,30% { opacity:0; } 35%,100% { opacity:1; } }
  @keyframes downstream { 0%,28% { stroke-dashoffset:1.02; opacity:0; } 28.1% { opacity:1; } 40%,100% { stroke-dashoffset:0; opacity:1; } }
  @keyframes house-contact { 0%,39% { opacity:0; } 44%,100% { opacity:.23; } }
  @keyframes place-walls {
    0%,38% { transform:translateY(-12px); opacity:0; } 40% { transform:translateY(-11px); opacity:1; animation-timing-function:cubic-bezier(.45,.02,.77,.6); }
    44%,100% { transform:none; opacity:1; }
  }
  @keyframes place-roof {
    0%,44% { transform:translateY(-17px); opacity:0; } 46% { transform:translateY(-15px); opacity:1; animation-timing-function:cubic-bezier(.48,.02,.73,.6); }
    51%,100% { transform:none; opacity:1; }
  }
  @keyframes place-bridge { 0%,51% { transform:translateY(-5px); opacity:0; } 56%,100% { transform:none; opacity:1; } }
  @keyframes plant-seed { 0%,58% { transform:translate(-5px,-31px) rotate(-23deg); opacity:0; } 59% { opacity:1; } 63%,65% { transform:none; opacity:1; } 67%,100% { opacity:0; } }
  @keyframes tree-contact { 0%,62% { opacity:0; transform:scale(.25); } 77%,100% { opacity:.24; transform:none; } }
  @keyframes grow-stem { 0%,63% { transform:scale(.35,.03); opacity:0; } 65% { opacity:1; } 74%,100% { transform:none; opacity:1; } }
  @keyframes open-canopy { 0%,66% { transform:scale(.05); opacity:0; } 68% { opacity:1; } 78%,100% { transform:none; opacity:1; } }
  @keyframes caption-cycle { 0%,10%,100% { opacity:0; } 0.6%,9.4% { opacity:1; } }
  @media (prefers-reduced-motion:reduce) {
    .motion-control,.cover-motion,.captions { display:none; }
    .motion,.captions span { animation:none; }
  }
</style>
