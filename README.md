# Topomapper

Create printable 2D maps and 3D landscape models from places around the world, directly in your browser.

[Open Topomapper](https://zrnnn.github.io/topomapper/) · [Release 0.6.1](https://github.com/zrnnn/topomapper/releases/tag/v0.6.1)

## What changed in 0.6.1?

- Retrying a missing layer keeps completed parks, water, roads and labels. The loader remembers which tiles still need work and switches mirrors when a provider repeatedly fails.
- Large city maps load buildings across districts from the first batch. Circles and hexagons skip vector tiles outside the print. Long, narrow selections split along their length.
- City models check original OpenStreetMap outlines and linked 3D landmarks. **Loading details** shows how many direct footprints, vector footprints and linked models were retained. **Retry OpenStreetMap details** can fill gaps when a provider recovers.
- A malformed building footprint can be repaired or skipped individually. The preview reports repairs and omissions, and the other printable layers remain available for export.

## What changed in 0.6.0?

- Automatic loading targets 50% more elevation samples per axis and retains finer map outlines within its existing download allowance. The initial load and preview share a 4 minute 45 second budget.
- Citywide 3D maps combine detailed OpenStreetMap buildings and vector footprints. Estimated blocks fill gaps in mapped built-up areas while staying clear of water, parks and major roads. The source summary identifies estimated blocks.
- Short buildings rise slightly above the default street relief. Water inlays close gaps below the 0.4 mm print width and keep printable islands and channels. Underground roads and culverts are left out of 3D models.
- SVG exports on a transparent canvas by default. SVG and DXF include a cut frame on request under **Export → Vector file options**. The workflow icons are larger, and mesh-quality help stays below the dropdown.

## What changed in 0.5.0?

- Follow five numbered steps from choosing an area through export. Each step has its own icon and color. A centered progress dialog shows the current stage and lets you cancel or keep completed layers.
- Automatic detail balances map coverage with the selected physical print size. It keeps more local detail for small frames and uses generalized tile data and selective OpenStreetMap requests for city-scale maps. 3D roads use class-based widths with a default printable minimum of 0.4 mm. The 2D presets keep vector detail for engraving, plotting and paper prints.
- Shaded 2D previews and downloads use the same relief lighting. Coastal water and inland water retain islands and other holes. 3D layer footprints are resolved before extrusion and their inlays follow the terrain surface.
- 3MF downloads carry the palette selected in **Layer adjustments** and a filament assignment for each part. Open the file as a project in OrcaSlicer or match the map colors to your filaments in Bambu Studio.

## What changed in 0.4.2?

3D buildings use the lowest modeled ground along their footprint. Nearby slopes no longer lift a roof. The preview and exported mesh use the same placement rule, and the building-height multiplier works without an added minimum rise. City block starts at the same 1× height scale as the other 3D presets. The 3MF writes explicit surface colors and filament slots for the named map parts. Water areas and rivers share the same blue filament slot.

## What changed in 0.4.1?

- Canceling a new selection during elevation loading preserves the previous map, its print dimensions and its output mode. Retrying an elevation failure uses the requested frame.
- The map loader crops detailed tiles and road lines before budgeting geometry. Dense building layers use the remaining budget and preserve completed roads and waterways. A malformed polygon gets a local retry and can be skipped while other features load. Abrupt jumps between nearby elevation samples trigger an automatic provider fallback.
- Location results stay tied to the search text. The 3D Fit button uses the entire model, including its height, and the zoom readout follows both the mouse wheel and toolbar buttons.

## What changed in 0.4.0?

1. **Select the area and print size.** Both 2D and 3D use the chosen frame, up to 300 × 300 mm. The setup screen shows the real-world distance covered by 0.2 mm on your print.
2. **Choose the output and layers.** For city buildings, leave the source on Automatic. Large city downloads continue in batches while time and data remain. Each completed batch is available for preview or export. For a mountain relief, select Terrain relief alone to start with Ultra mesh quality.
3. **Preview and export.** Wait for the selected layers to finish for full coverage. If a provider times out, retry the missing layers or export what is ready. SVG and DXF keep editable vector layers. PNG combines visible layers into one image and records its physical print size. A 3MF keeps printable parts individually assignable to filaments.

## What changed in 0.3.5?

For whole cities, choose **Automatic**. Topomapper builds streets locally from road lines and buildings from footprints. Within the print-size and point limits it gives priority to tagged landmarks, buildings with mapped heights, and tall features in generalized tiles. Ordinary footprints use a tile height, a floor-count estimate, or your **Fallback height** setting. Source detail varies by city.

For local areas up to **2 km²** at neighborhood scale, Automatic first requests detailed OpenStreetMap buildings. That request checks up to **800 mapped features**, plus one to detect overflow, within **1.5 MiB**. A local 3D request has up to **35 seconds**. Larger frames combine vector coverage with targeted OpenStreetMap requests for prominent buildings, up to **2,500 km² in 3D** or **250 km² in 2D**. When the local request reaches its limits, tiles fill the remaining coverage. Overlapping tile copies give way to the detailed footprints. Very large areas use tiled coverage within the existing point and download budgets.

For a landmark or city block up to **1 km²**, choose **3D print → Buildings**. Where contributors mapped ground-level building sections with individual heights, wings and towers can print at different heights. Roofs are reconstructed as flat tops. To use Overpass directly for every layer, choose **Area → Data provider options → Detailed OpenStreetMap**. In Automatic mode, New York City selections up to **0.5 km²** can also use official city roof heights for closely matching footprints. [NYC building footprints](https://data.cityofnewyork.us/d/5zhs-2jue)

With **Buildings** enabled in **3D print**, Topomapper also checks for explicit OpenStreetMap `3dmr` links. It places available models at their mapped locations and uses tagged dimensions and direction when present. The loader can include up to four models and converts open surfaces into closed printable geometry where possible. If a model fails to load, crosses the frame, or is too small to print, the available footprint is kept. Linked models use the Buildings filament, and exports credit the 3D Model Repository. [OpenStreetMap `3dmr` tag](https://wiki.openstreetmap.org/wiki/Key:3dmr) · [3D Model Repository API](https://3dmr.eu/docs)

Public regional mirrors now serve eligible European and North American frames. Under **Frame & Dimensions → Optional Overpass provider**, you can also choose a worldwide service and enter your own key. The key is used for the selected service in the current page. Changing the provider or closing the page clears that key.

## What changed in 0.3.4?

To make a city model, select your frame, choose **3D printing** and turn on **Buildings**. Use **Automatic** as the map detail source. City maps use simplified mapped footprints at print scale, with a current default minimum of 0.25 mm² and a limit of 2,500 footprints. Courtyards stay with their buildings. Heights from generalized tiles are approximate.

Topomapper loads building tiles in batches of up to 32. Each city batch samples across the frame so an interrupted load can still show buildings in multiple districts. If a budget or service interruption pauses loading, choose **Retry missing building tiles** to resume or **Export** to use the available coverage. The source summary shows how much of the frame has been covered. Frames beyond the 256-tile footprint plan fall back to mapped urban blocks.

## What changed in 0.3.3?

If a map provider times out, **Export** lists the affected layers. You can download the terrain and available features immediately. For example, a missing water layer still lets you print the roads and buildings that loaded. While map layers are loading, choose **Use loaded layers & open Export** in the centered progress dialog. This stops the remaining requests for that selection.

Choose **Retry map layers** when you want to fill the gaps. Topomapper keeps the completed layers in memory and requests the missing ones. A layer that loaded successfully with zero features counts as complete.

## What changed in 0.3.2?

From a 3D preview, open **Export**, choose **3MF**, **STL** or **OBJ**, then select **Prepare & download**. Topomapper builds the printable mesh and starts the download in one action. If you already prepared the mesh in Preview, choose **Download** to save it immediately. The Export panel explains each format and shows preparation progress or a recovery message.

## What changed in 0.3.1?

- Multicolor 3MF inlays follow the terrain and extend at most 1 mm below its surface. Thin bases retain a 0.2 mm ground-colored underside.
- Automatic loading can switch from OpenFreeMap to VersaTiles or use lower-resolution tiles for larger selections. Long, narrow frames also adapt elevation detail to fit the tile budget.
- Water, green areas and labels can recover separately after a combined request fails. **Retry map layers** keeps completed layers and uses the missing tile list when it resumes the same vector coverage. Recovered lake and ocean polygons are joined along their shared tile edges where geometry permits.
- Dense footprints, incomplete roads and malformed provider responses now have regression coverage.

## What changed in 0.3.0?

- Open DXF downloads in CAD at their designed millimetre size. Contours, buildings, water, roads, labels and the frame have named layers with their own colors.
- Edit SVG paths and text in Inkscape. The Shaded Landscape preset embeds the relief image so the drawing can travel as one file.
- Print a map in several colors. A 3MF contains one aligned assembly with named terrain or base, green areas, water, rivers, roads and buildings wherever those layers have printable geometry.
- DXF export now reads current contour settings directly, including with Auto Preview off. Successful map requests reuse the downloaded bytes for caching.

See the [current release checks](docs/RELEASE-REVIEW.md) and the [0.3.0 compatibility review](https://github.com/zrnnn/topomapper/blob/v0.3.0/docs/RELEASE-REVIEW.md).

## Workspace navigation and live progress

Follow **Area → Format → Layers → Preview → Export**. The step rail is on the left on desktop and at the bottom on phones. The controls sit beside or below the map. The current step is highlighted and steps that need more information are disabled. Returning to Area preserves the last successful preview until a new area is loaded.

The map and preview controls float over the canvas. **Layers** reopens data selection, and the sliders icon groups 2D preview tools. During loading and export, a centered dialog shows provider, transfer and progress details while the map and other controls pause. Use **Cancel** to stop, or **Use loaded layers & open Export** when terrain and partial map data are available. The dialog shows elapsed time until it has enough completed work to estimate a batch.

## What can I make?

- Paper maps and posters with terrain shading, contour lines, buildings, roads and water.
- SVG and DXF artwork for vector editing, CAD and laser preparation.
- 3D terrain and city models with raised buildings and selected map layers, downloadable as 3MF, STL or OBJ.

No account or API key is required. Internet access is needed to search for places and download elevation and map data. Rendering and file generation run in your browser.

## 1. Choose an area

Search for a location, choose a result, then move or zoom the map. Search results with an extent are fitted into the viewfinder. Try **Berlin** or **Manhattan** for cities, **Matterhorn** or **K2** for terrain, and **Giza** or the **Colosseum** for landmarks.

Open **Shape and size** to choose a frame with the shape buttons and enter its physical dimensions. The size is limited to 300 × 300 mm. Zoom changes how much geography is printed in that space.

## 2. Choose a format

Choose **2D map** for SVG, DXF and PNG, or **3D print** for multicolor 3MF, STL and OBJ.

## 3. Choose layers and load the map

Use the switches for terrain, water, green areas, rivers, roads, smaller streets, buildings and 2D place names. Buildings are available for citywide selections. Choose **Load map & preview** when ready. Turning terrain off creates a flat base. If all elevation services fail and other layers were requested, the app can continue on a flat base with an elevation warning.

### How city loading adapts

- Small selections use individual footprints from zoom 14 tiles when the frame fits in 16 tiles. Buildings, roads and other requested features share those tile downloads.
- Cities use up to 24 coarser overview tiles for water, green areas and the road network. Building footprints use the highest suitable source level within a **256-tile** plan, normally zoom 13 for a wide city. The app reads batches of 32 with up to three requests in flight. Circular and hexagonal frames skip vector tiles entirely outside the print. Detailed OpenStreetMap queries divide long, narrow selections along their long axis to reduce the number of requests. Exact geographic tile size varies with latitude.
- Successful tiles are retained when a request fails. The independent VersaTiles mirror can provide the same tile, or four smaller child tiles if its buildings start at a higher zoom. **Retry missing building tiles** resumes the missing coverage.
- Prints retain larger buildings and landmarks and can combine compact clusters of small footprints into blocks. Citywide 3D maps can also use mapped urban land-use areas to fill gaps. On wide 3D maps, local streets narrower than 0.4 mm at the final scale are skipped. Main streets stay visible with widths that reflect their road class.
- The area and point budgets, tile download limits and overall operation deadlines protect the browser. If some coverage remains missing, export the available layers or retry. Expand **Loading details** to see what loaded.

[OpenMapTiles vector tile schema](https://openmaptiles.org/docs/schema/) · [VersaTiles tilesets](https://docs.versatiles.org/basics/tilesets.html)

For a landmark or a small city block with individually mapped building parts, try **Area → Data provider options → Detailed OpenStreetMap · Overpass**. Large detailed requests are tiled before download, with smaller child requests for individual sections that exceed service limits. A custom HTTPS endpoint or personal API key can be selected here.

In **Automatic**, a citywide 3D selection checks OpenStreetMap for prominent buildings and samples direct footprints across bounded sections while vector tiles load. The app also checks for original OSM building IDs in up to nine focused high-detail tiles. It accepts a direct outline once the ID and geometry match. Direct building lookups have a separate allowance so streets can still load if other downloads use their budget. Linked landmark models are looked up separately. **Loading details** lists direct footprints, vector footprints and linked models. If a provider fails, **Retry OpenStreetMap details** can upgrade the loaded buildings while keeping completed layers.

Elevation targets about 0.33 mm sample spacing on neighborhood prints and 0.67 mm on cities. The source resolution and tile memory budget can lower the actual sample density. Vector maps retain finer outlines within print-size and geometry limits. The 3D mesh quality control changes the modeled surface resolution.

Successful geography responses are cached for up to 24 hours when browser storage is available. The in-memory cache is capped at 32 MiB and the persistent cache prunes to 64 MiB and 384 entries in batches. Retry reuses cached data wherever available. The overall loading deadline is five minutes, with a separate three-minute limit for printable-model preparation.

![Illustrated area selection workflow](docs/images/01-area.svg)

*The three illustrations in this guide explain the workflow; they are not screenshots or real geographic data.*

## 4. Preview and refine a 2D map

Choose a preset in **2D preview**:

| Preset | Suggested use |
| --- | --- |
| Alpine Atlas | Balanced topographic maps |
| Urban Figureground | Buildings and urban layout |
| Midnight Blueprint | Dark building-map artwork |
| Contour Study | Minimal elevation linework |
| Shaded Landscape | Shaded raster posters |
| Laser Linework | Vector outlines for CAD or laser preparation |

Under **Map Layers**, toggle contours, buildings, roads, rivers, water areas, green areas and place names. Expand a layer to change its appearance. Roads remain one interface layer, while motorway, trunk, primary, secondary, tertiary and local classes receive progressively thinner strokes in preview, SVG and 3D. DXF separates the road classes into named layers so CAD line weights can be adjusted. Move visual layers with arrows or drag handles; layers at the top draw above those below. Presets place contour lines above area fills. Transparent fills reveal lower layers; terrain shading stays at the bottom. The same order is used for the 2D preview, PNG and SVG. In 3D, physical height and camera position determine visibility.

Line widths use millimetres. **Bold Every Nth** emphasizes selected contours; 0 disables emphasis. Adjust density and smoothing to balance detail and readability.

Zoom the preview with the mouse wheel or **− / + / Fit**, and drag the preview to move around it. The interactive 2D preview is a raster canvas capped at twice the viewport width and height, and zoom is limited to 2×. Dragging and zooming reuse that canvas. PNG export resolution is independent, and SVG/DXF retain vector geometry. Preview zoom does not change export dimensions. Turn **Auto Preview** off while making several expensive changes, then choose **Update preview**. Undo and redo apply to design changes.

![Illustrated 2D design workflow](docs/images/02-design.svg)

### Large building datasets

**Minimum footprint (mm²)** removes buildings that would be too small in the final output. A 1 × 1 mm footprint has an area of 1 mm². Complex outlines are simplified, and dense selections retain up to 2,500 printable footprints, ranked by landmark tags, height information and footprint area. The interface reports omissions.

A threshold of 0 disables the small-footprint filter, but the count limit and outline simplification still apply. Neighbouring buildings are not merged into city blocks.

### Export a 2D map

Choose **Continue to Export** or the **Export** tab.

| Format | Purpose | Output |
| --- | --- | --- |
| PNG | Paper, posters and image editing | Raster image with physical size metadata. Defaults to about 300 DPI. The long edge can reach 5,000 px. |
| SVG | Engraving, pen plotting and scalable artwork | Transparent canvas, editable named layers, paths, stroke widths and text. Shaded Landscape embeds raster relief. |
| DXF | CAD and laser preparation | AutoCAD 2007 DXF with colored outline layers, millimetres and UTF-8 labels |

In **Export → Vector file options**, add a frame outline if you need a cut line or the full physical dimensions in CAD. You can also include the design background in SVG for artwork that uses it. PNG uses the design background for printing.

In FreeCAD, enable text import if you want place names. In laser software, assign cut or engrave operations to the imported layers and check the frame size. When printing paper maps, use the intended scale rather than automatic page fitting.

## 4. Preview and refine a 3D print

Choose **Landscape model** for terrain with map layers, **City block** for a flat base, **City overview** for a lighter whole-city model, or **Terrain study** for terrain alone.

Set print width and mesh quality, then select terrain, buildings, streets, water areas, rivers and green areas. Open **Layer adjustments** and choose a layer to edit its percentages. Terrain and buildings have height controls. Streets and rivers have separate width and height controls, and water and green areas have surface-height controls. **100% terrain relief preserves the real terrain proportion at the chosen print width.** Base thickness, estimated building height and minimum building footprint are in **Advanced model settings**.

**Mesh quality** offers Draft, Balanced, Fine and Ultra. Ultra uses a finer grid for rectangular terrain-only prints. Curved frames and models with additional layers use a capped grid to keep model preparation manageable. Model details reports the actual grid spacing in millimetres.

A **quick preview** appears automatically and updates after you change settings. It uses separate surfaces and a lighter terrain mesh, avoiding expensive solid fusion while editing. Drag to orbit, scroll or use **− / +** to zoom, and choose **Reset view** to restore the camera.

## 5. Export your model

For a multicolor print, open **Export**, choose **3MF** and click **Prepare & download 3MF**. Leave Export open while the model builds. When preparation succeeds, your browser receives the file. If the download prompt does not appear, click **Download 3MF again** to save the finished file directly. To inspect the printable mesh first, use **Prepare printable model** in **3D preview**. Then open **Export** and click **Download 3MF**. You can download another format from the same prepared model. Changing model settings requires fresh preparation.

![Illustrated 3D printing workflow](docs/images/03-print.svg)

| Format | Contents |
| --- | --- |
| 3MF | Aligned multipart model in millimetres, with the chosen color and a filament assignment for each map part |
| STL | Geometry only; choose millimetres when importing |
| OBJ | Geometry only; confirm scale in the receiving application |

In the 3D preview, open **Layer adjustments**, choose a layer, and set **Layer color**. The preview and 3MF use the same palette. Use **Terrain / base** to set the ground color on relief and flat models. Parts with the same color share a filament slot.

Open the 3MF as a project in OrcaSlicer to load its embedded filament colors. The export includes the palette and part assignments without setting a printer model or process profile.

In Bambu Studio, import the 3MF and expand **Topomapper** in the **Objects** list. Use the color import dialog to match the map palette to the loaded filaments. You can also assign each named part a filament, then slice and inspect the preview by filament. Colored features extend up to **1 mm vertically into the local terrain surface**. The depth follows hills and valleys. At least 0.2 mm of ground material covers the underside. Several parts can share a spool. Choose your printer and process profile in the slicer. STL and OBJ use one fused surface. Water and green areas are raised surfaces. Buildings use mapped height, then floor count × 3 metres, then your fallback height. Flat roofs use the lowest point where the footprint meets the modeled terrain. At the default scales, low buildings rise slightly above the street relief. Terrain and building height have separate controls. The model status reports the resulting elevation range in millimetres.

Inspect scale, minimum features, supports and colors in your slicer. These are simplified cartographic models, not survey data or detailed architectural replicas.

The 3D preview and export resolve water, green areas, rivers and streets into separate footprints before meshing. The highest selected surface takes priority where they meet. The 3D water mask closes narrow gaps below 0.4 mm and keeps printable holes and islands. The printable preview displays the outside of the fused model, and the 3MF preserves its individual inlay parts.

The layer loader uses 0.2 mm on the selected frame as its working detail floor for polygon dimensions and short line fragments. Long streams and roads survive even when they follow a single axis. The normal building area threshold is 0.25 mm², or 0.04 mm² in small neighbourhoods. For 3D, road and river widths use mapped widths when available and class estimates otherwise. Their printed lines are at least 0.4 mm wide, and 3D checks footprint dimensions at the final print size. On city maps, increasing **Streets → Width** or the print width can include more of the loaded local streets. The 2D editor has its own pen and laser stroke widths.

## Loading and troubleshooting

Loading panels show elevation, map layers and preview stages. Model generation and export show their current operation. Warnings, recovery prompts and technical error details stay inside the interface rather than opening browser popups. The floating status card labels the current operation. Tile batch estimates can change as download speeds and tile sizes vary.

- **Request failed or timed out:** retry, check your connection or select a smaller area.
- **Elevation unavailable:** the app tries alternate elevation sources. To work without elevation, turn off **Terrain relief** when choosing layers and load the area again for a flat base.
- **Map layers missing:** terrain and any successful earlier stages remain available. Use **Retry map layers** inside the preview to reload the same area. The app tries alternate services and smaller sections automatically, within the remaining shared area-generation deadline. Open **Export** to download the available layers or terrain alone. The warning lists selected layers with incomplete coverage.
- **Provider quota or rate limit:** the app shows the returned HTTP status or a summary of the Overpass error, temporarily cools down that provider, and tries another. Wait and retry, reduce detail, or enter an HTTPS Overpass-compatible endpoint under **Area → Data provider options**.
- **Provider access denied:** public providers work without an account. An optional keyed provider requires an API key issued by that provider. If its request returns HTTP 401 or 403, the app names the provider and continues with available public sources. For gateway errors or timeouts, retrying or using a smaller frame can recover detail.
- **Map download budget reached:** the selection used its Topomapper download allowance. Select a smaller area or turn off **Smaller streets** if streets exceed their allowance.
- **Selection too detailed:** increase the minimum building footprint, lower mesh quality, disable dense layers or choose a smaller area.
- **Model/export failure:** follow the displayed action and inspect technical details. The previous successful result is preserved.
- **Building geometry notice:** Topomapper repairs invalid footprints when possible and reports any footprint it skips. You can prepare and download the rest of the model.

Generation can be cancelled. Export before closing or reloading: project save/restore is not implemented.

## Coverage and limitations

Water Areas includes lakes, reservoirs, ponds, basins, lagoons and bays. Rivers is a separate layer. Multipolygons can retain courtyard and island holes.

City vector tiles include sea/ocean polygons. In detailed Overpass mode, coastal water is derived from directed shorelines, including same-edge crossings, multiple bays and island holes. Fully offshore frames without a shoreline cannot be inferred by that fallback. Incomplete or inconsistent source geometry may require a smaller selection.

Other limits include 40–240 mesh subdivisions or up to 600 in Ultra for rectangular terrain-only prints, a 300 × 300 mm maximum print frame, 2,500 retained buildings, geometry-size limits and a 4-minute 45-second area-generation budget. Printable-model preparation has its own three-minute limit. Building heights and map coverage vary by location.

## Data, privacy and credits

Search terms are sent to public Nominatim. Detailed map bounds are sent to Overpass; tile coordinates are sent to OpenFreeMap or its fallback, VersaTiles. Elevation tile requests go to Mapzen, then Mapterhorn if needed; the final fallback sends sample coordinates to Open-Elevation. These services receive normal request information, including your IP address.

The browser may retain bounded caches of the selected geography for repeat visits. The app also loads basemap tiles from OpenFreeMap or OpenTopoMap and fonts from Google Fonts. These providers receive normal browser requests. The app has no account system or application backend. Public services have no availability guarantee.

Map fallback uses the three currently documented public, no-key operators with global OpenStreetMap coverage: Private.coffee (formerly Kumi), FOSSGIS Overpass, and VK Maps. Within supported parts of Europe and North America, the regional Dresel endpoint can handle the first query. Other frames start at Private.coffee. Successful request timings rank the non-Russian public providers, with VK Maps (`maps.mail.ru`) always last. Rankings use a rolling average within the active map worker, without extra quota-consuming probes; they are not a worldwide speed guarantee. A custom endpoint always takes priority. Provider names appear during loading. When another mirror is available, a detail request that receives no headers for 12 seconds can move on. A response already transferring has the normal 45-second request deadline. If a vector tile transfer stalls for 6.5 seconds, Automatic mode tries its mirror. If all vector sources fail, Overpass can supply requested detail within the operation budget. Rate-limited providers are temporarily skipped; the app honors numeric or date-form Retry-After headers with at least a 30-second cooldown. Advanced users can put a self-hosted or API-key Overpass-compatible HTTPS endpoint first in the fallback pool under **Area → Data provider options**. [Provider coverage and usage policies](https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances).

Worldwide coverage is subject to available source data. This Web Mercator application supports selections between 85°S and 85°N and does not support date-line-crossing frames. Changing an API server does not create missing building geometry or improve the source elevation resolution. Terrain tries Mapzen, then [Mapterhorn's 512-pixel Terrarium tiles](https://mapterhorn.com/data-access/), then Open-Elevation. Mapterhorn uses globally available zoom levels up to 12; its regional higher-zoom archives are not required.

City geometry uses [OpenFreeMap](https://openfreemap.org/) and © [OpenMapTiles](https://openmaptiles.org/). Map features are © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). Basemap cartography uses OpenFreeMap Positron and [OpenTopoMap](https://opentopomap.org/about) as a fallback. UI icons are from [Lucide](https://lucide.dev/). Elevation uses [Mapzen terrain tiles](https://registry.opendata.aws/terrain-tiles/) with [source credits and licence terms](https://github.com/tilezen/joerd/blob/master/docs/attribution.md). The Mapterhorn fallback has additional [source credits and licence terms](https://mapterhorn.com/attribution/). Preserve applicable credits when sharing exports.

### Other provider options

Topomapper uses the Europe and North America extracts from one regional operator. Routing checks the entire frame against conservative interior windows. Other locations use the worldwide pool. The optional global provider menu supports NextGIS, FairwayMapper, Geofabrik, Tracestrack, Overspan, Mapsource and Overpass.ch. Each requires your own account or key and is subject to the provider’s quota and browser-access policy. A custom HTTPS endpoint is also supported. Kumi is the former name of Private.coffee. [Regional operator](https://ovp.dresel.systems/) · [OSM provider directory](https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances)

[Maptoolkit](https://www.maptoolkit.org/) was not added: its free service excludes print materials and data extraction, which conflicts with this tool's exports. Public-service capacity is finite; adding aliases or parallel retries does not remove usage limits.

## Development

Requires Node.js 22.12 or later; CI uses Node 24.

```sh
npm ci
npm run dev -- --host 127.0.0.1
```

To test and preview the production build:

```sh
npm test
npm run build
npm run preview -- --host 127.0.0.1 --port 4173
```

Open the [local production preview](http://127.0.0.1:4173/topomapper/). With the server running, use the following checks to download real files from the interface and open the CAD drawing with an independent reader. Set `CHROME_BIN` to your Chromium or Chrome executable. The browser uses repeatable terrain and map fixtures.

```sh
CHROME_BIN=/usr/bin/chromium EXPORT_DIR=/tmp/topomapper-exports npm run test:exports
python3 -m venv /tmp/topomapper-reader
/tmp/topomapper-reader/bin/pip install ezdxf==1.4.5
/tmp/topomapper-reader/bin/python scripts/check-dxf.py /tmp/topomapper-exports/map.dxf
```

## GitHub Pages

The static build is written to `build/`; the production base path is `/topomapper`. Set the repository's Pages source to **GitHub Actions**.

A push to `main` runs the unit tests, builds the site, exercises the download buttons and reopens the DXF before deploying Pages. A release commit titled `Release Topomapper <package version>` also publishes the matching tag and GitHub Release after deployment. Check the deployment job and the published URL after release. Development branches and pull requests run verification without deploying Pages.

If the repository name changes, update the base path in `svelte.config.js`.

## Code layout

- `src/routes/+page.svelte`: interface
- `src/lib/topomapper.js`: map selection, 2D design and export
- `src/lib/model*.js`: 3D workflow, geometry and export
- `src/lib/terrain*.js`: elevation processing
- `src/app.css`: shared styling
- `tests/`: geometry, worker and stability checks
- `legacy/`: historical implementation, not the current app

See [LICENSE](LICENSE) for the project licence.
