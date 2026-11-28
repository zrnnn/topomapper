<script>
  import Layers3 from '@lucide/svelte/icons/layers-3';
  import Maximize from '@lucide/svelte/icons/maximize';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  export let preview=false;
</script>

<div class="workspace-toolbar" aria-label={preview?'Preview tools':'Map tools'}>
  <div class="workspace-toolbar-row">
    <div class="workspace-tools">
      {#if preview}
        <button id="changeOutput" type="button" class="btn-secondary" data-tooltip="Change which map layers are loaded."><Layers3 size={15} aria-hidden="true" /> Layers</button>
        <div class="workspace-zoom" aria-label="Preview zoom">
          <button id="previewZoomOut" type="button" aria-label="Zoom preview out" data-tooltip="Zoom preview out"><Minus size={17} aria-hidden="true" /></button>
          <span id="previewZoomValue" aria-live="polite">100%</span>
          <button id="previewZoomIn" type="button" aria-label="Zoom preview in" data-tooltip="Zoom preview in"><Plus size={17} aria-hidden="true" /></button>
          <button id="previewZoomFit" type="button" aria-label="Fit preview" data-tooltip="Fit the entire preview in view."><Maximize size={16} aria-hidden="true" /></button>
        </div>
        <details class="workspace-more mode-2d">
          <summary aria-label="2D preview tools" data-tooltip="Undo, redo, or refresh the 2D preview."><SlidersHorizontal size={16} aria-hidden="true" /></summary>
          <div class="workspace-tools-panel">
            <button id="undoStep2" class="btn-secondary" type="button">Undo</button>
            <button id="redoStep2" class="btn-secondary" type="button">Redo</button>
            <button id="refreshPreview" class="btn-secondary" type="button">Auto Preview On</button>
            <button id="renderPreview" class="btn-secondary" type="button" hidden>Update preview</button>
            <button id="resetStep2" class="btn-secondary" type="button">Reset design</button>
          </div>
        </details>
      {:else}
        <div class="workspace-zoom" aria-label="Map zoom">
          <button data-map-zoom="out" type="button" aria-label="Zoom map out" data-tooltip="Zoom out to include more area."><Minus size={17} aria-hidden="true" /></button>
          <button data-map-zoom="in" type="button" aria-label="Zoom map in" data-tooltip="Zoom in to include a smaller area."><Plus size={17} aria-hidden="true" /></button>
        </div>
      {/if}
    </div>
  </div>
</div>
