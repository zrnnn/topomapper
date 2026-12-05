export const faq = [
  {id:'faq-area',title:'Choosing an area',questions:[
    ['Can I make a map larger than my printer or paper?', 'In Area → Shape and size, enable Assemble multiple plates or sheets. Set up to four columns and four rows and enter the usable side after margins. For a square map, 4 × 4 pieces at 200 mm give 800 × 800 mm. Set 250 mm for a one-metre map. The preview grid shows the joins. Extract the ZIP and arrange R1-C1 in the northwest corner. Print each file at 100%.'],
    ['How do I leave space for a brim or prime tower?', 'Choose a usable side smaller than your physical build plate. Tiled 3MF projects start with skirt and brim off. Select your printer and check clearance in the slicer before enabling either. Keep the same orientation and filament-to-slot mapping for every piece.'],
    ['Where should I start?', 'Try Matterhorn for terrain or Colosseum for buildings. For a first city print, zoom to a few blocks so that individual streets and roofs have room on the model.'],
    ['Which part of the map will I get?', 'The bright area inside the frame is included. Drag the map to move the ground underneath it. Under Shape and size, pick the outline and its physical dimensions.'],
    ['How do I include more of a city?', 'Zoom out in Area and load the map again. Zooming or orbiting an existing preview changes your view of the same selection.'],
    ['Do I need an account or an API key?', 'The default map and elevation sources are public. If you choose a private service under Data provider options, enter the key that service supplies.']
  ]},
  {id:'faq-loading',title:'Loading and missing details',questions:[
    ['Which layers should I turn on?', 'Start with Terrain relief for mountains. Add Buildings and Roads for towns. Water areas covers lakes and broad water surfaces. Rivers adds narrower channel lines. Each additional layer can increase the wait.'],
    ['Why is the city preview missing some buildings?', 'Read the coverage notice. If the original building search paused, use Continue loading original buildings when offered. At city scale, small roofs can also merge into printable blocks. Frame fewer streets or increase the physical print width for finer detail.'],
    ['A service timed out or says I reached a limit. What now?', 'Keep the preview and check Loading details for the affected layer. Allow any indicated cooldown to pass, then use the retry action for that layer. A smaller area or fewer layers also reduces the work requested from public providers.'],
    ['Can I download a partially loaded map?', 'Yes. Inspect the available layers first. If you are happy with them, continue to Export and download. The coverage notice identifies features that may be missing.'],
    ['Why does a landmark look like an ordinary building?', 'Enable Buildings. The area needs an available, usable landmark model that is large enough at the chosen print size. A smaller selection can help. Where a model is unavailable, Topomapper uses the mapped footprint.']
  ]},
  {id:'faq-3d',title:'Terrain and buildings',questions:[
    ['How do I get a flat city or a taller mountain?', 'For a flat city, turn off Terrain relief in the 3D preview. For a mountain, keep it on and adjust Vertical scale under Terrain in Layer adjustments. At 100% the model preserves the real slope proportions.'],
    ['Why is the model taller than my base thickness?', 'Base thickness measures from the bed to the lowest visible ground or water. Terrain relief, buildings and raised features add height above it. Check the total height in Model details.'],
    ['Why do the lake and river have different shapes?', 'Lakes have a level surface, and sea surfaces use sea level. Rivers follow the terrain. Try Water areas and Rivers separately in the preview to see which layer contributes a particular feature.'],
    ['Why do some roofs have open centers?', 'A mapped courtyard can be open to the ground. On an ordinary 3D roof, small openings are simplified at the final print size so narrow perimeter walls have enough material. An actual landmark model can also contain open structures.'],
    ['How do I change a building’s color or height?', 'Open Layer adjustments and select Buildings. Set its color and height scale there. Estimated height variation affects buildings whose real heights are unknown. Prepare the model again after edits.']
  ]},
  {id:'faq-filaments',title:'Downloads and Bambu Studio',questions:[
    ['Can I sell the map or the finished print?', 'With Topomapper v0.7.2 and later versions carrying these terms, making maps or prints for sale, taking paid orders and selling digital files require prior written permission from the maintainer. Personal prints and gifts are welcome. Read the noncommercial use terms linked at the end of this guide.'],
    ['My map looks ready. Where is the download?', 'Open Export and press the button for your file type. Prepare & download 3MF builds the printable model and saves it. Afterward you can use the download link again. Check the browser’s downloads list for the filename.'],
    ['How do I open the map in Bambu Studio?', 'Save the 3MF. In Bambu Studio choose File → Open Project and select that file from Downloads. Opening it as a project preserves the named parts and virtual filament assignments.'],
    ['I only have one spool. What should I download?', 'Choose STL for a single solid shape. Open it in Studio, select your printer and loaded filament, then slice. Buildings and terrain remain raised.'],
    ['The colors disappeared. Where do I check?', 'Open the original 3MF as a project. In Prepare → Objects expand the map and check each part’s filament. Slice the plate and choose Filament in Preview’s Color Scheme. The map can use several colors even when the first printed layer uses just one.'],
    ['What if I have fewer AMS slots than map colors?', 'In Prepare → Objects, select a part and use Change Filament. For example, assign both rivers and lakes to the same blue filament. Slice again, then match the project colors to your physical slots when sending the print.'],
    ['Studio stalls while generating the prime tower. What can I check?', 'In Prepare, select your installed printer, nozzle and standard process. Check that each project filament uses the material preset for its spool. Arrange the map and tower with space between them, then slice again. In Preview, select Filament and check that every intended color appears on the map.'],
    ['The map or prime tower does not fit. How can I fix it?', 'Choose the exact printer, nozzle and plate installed. Arrange the map and tower. If there is still too little room, reduce Print width in Topomapper and export again so the small details are recalculated.'],
    ['Preparing a printable model failed. Can I recover?', 'Read the affected layer and suggested action in the error panel. Retry the model. If the same geometry fails again, lower mesh quality or turn off the named layer and prepare again. A smaller selection can isolate a complex building or shoreline.']
  ]},
  {id:'faq-artwork',title:'Paper, laser and plotter',questions:[
    ['Should I use PNG, SVG or DXF?', 'Choose PNG for a finished picture. SVG keeps paths, text and named layers editable. DXF contains outlines in millimetres for CAD and laser workflows.'],
    ['Why does the SVG background look empty?', 'A transparent canvas is the default for vector work. For a colored page, enable the SVG background in Vector file options or download a PNG of the styled map.'],
    ['Why is my paper map the wrong size?', 'Choose the frame dimensions before exporting, use sufficient PNG resolution, and print at actual size or 100%. Fit to page can shrink the map to your printer’s margins.'],
    ['How do I avoid cutting a border or engraving the wrong layer?', 'Export the frame only when you need its outline. In the laser or plotter software, inspect the imported layers, verify their dimensions, then assign each path to the intended operation. Preview the paths before starting the machine.']
  ]}
];
