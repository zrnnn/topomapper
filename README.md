# Topomapper

Turn a place into a map you can make. Draw a frame around a mountain, city or coastline, then create layered artwork for paper, a laser or a pen plotter, or a relief model for a 3D printer. Topomapper runs in your browser. The default data sources work without an account.

**[Open Topomapper](https://zrnnn.github.io/topomapper/)** · [What's new in 0.7.0](docs/release-notes.md) · [All releases](https://github.com/zrnnn/topomapper/releases)

## 1. Choose your area

Search for a place, pick a suggestion, or try an example such as Rome, Berlin or K2. Pan and zoom the map to choose the ground you want to include. Under **Shape and size**, choose the frame and its physical dimensions. Everything inside the bright outline is in the selection.

![Area selection in Rome, with a 220 mm circular frame and the shape controls open](docs/images/area-rome.webp)

## 2. Choose a format

Choose **2D map** for a paper print, engraving, cut drawing or plot. Choose **3D print** for a terrain model or a flat architectural base. The numbered rail shows your current step and lets you return to earlier choices.

## 3. Choose what to load

Switch on the layers your map needs, then select **Load map & preview**. **Water areas** includes wide river surfaces, lakes and coastal water. **Rivers** adds channel lines. Streets, smaller streets, buildings, green areas and terrain have separate switches. Place names are available in 2D.

![Layer selection for a 3D map, showing the terrain, water, roads and building switches](docs/images/layers.webp)

For a mountain relief, start with terrain alone. For a city, enable buildings and the street classes you want. Automatic loading looks for linked landmarks and original OpenStreetMap buildings. It can fill the remaining coverage with mapped vector footprints or simplified building groups. A city overview represents several small structures as one printable block. Coverage and measured heights vary by location.

## 4. Refine the preview

### 2D maps

Start with **Alpine Atlas** for a general map, **Shaded Landscape** for a poster, or **Laser Linework** for outlines. **Urban Figureground**, **Midnight Blueprint** and **Contour Study** offer other starting points. Adjust line widths in millimetres, colors, contour density and layer order. Use the preview zoom and drag to inspect a shoreline or street junction.

![Sydney Harbour in the 2D preview, showing the shoreline, roads, parks and map presets](docs/images/sydney-map.webp)

**Shaded Landscape** adds elevation colors and lighting. Choose PNG for a finished image. In SVG the shading is embedded as an image and the map paths remain editable.

![Alpine terrain in the 2D Shaded Landscape preset with elevation colors and relief lighting](docs/images/alpine-shading.webp)

### 3D prints

Set the finished print width, up to a **300 × 300 mm** footprint. **100% terrain relief** preserves the real height-to-distance ratio at that scale. Adjust it from 10% to 500% to soften or exaggerate slopes. Under **Layer adjustments**, select a layer to set its color and available dimensions. Choose **Prepare printable model** to inspect the finished geometry before downloading.

![Close-up of the Berlin city model with colored buildings, streets, parks and water in the 3D preview](docs/images/berlin-buildings.webp)

Rivers follow the terrain. Each lake or reservoir stays level at its mapped elevation or an estimate from its shoreline. Identified seas and oceans use mean sea level. Colored features extend up to 1 mm into the ground. Measured building heights take priority. Where heights are missing, estimates vary with the building footprint and use. **Model details** shows what the model contains.

## 5. Export

Open **Export**, choose a format and use its download button. In 3D, **Prepare & download 3MF** can build and save the printable model in one action. You can download it again after preparation.

| File | Best for | What the file contains |
| --- | --- | --- |
| SVG | Illustration, engraving, pen plotting | Editable paths, named layers and text. The background and frame are optional. |
| DXF | CAD, laser cutting and engraving | Colored layers and outlines in millimetres, with an optional frame cut line. |
| PNG | Paper prints and posters | A raster image with print-size metadata, up to 5,000 pixels on its long edge. |
| 3MF | Multicolor 3D printing | One aligned model with named parts, layer colors and matching virtual PLA slots. |
| STL | Single-material printing | One fused mesh. Set the import units to millimetres if your software asks. |
| OBJ | Mesh editing | The fused surface for use in a 3D editor. |

![K2 terrain model in the export step, with the 3MF download controls visible](docs/images/k2-export.webp)

**For a multicolor print**, open the 3MF as a project in Bambu Studio or OrcaSlicer. Select your printer and print profile, match the virtual PLA colors to your loaded spools, then slice and check the filament preview. For a laser or plotter, assign operations to the imported drawing layers and check the physical dimensions before sending the job.

## If a layer is missing

- **Provider timeout or rate limit.** Use **Retry map layers** for missing coverage, or **Retry OpenStreetMap details** for available building upgrades. Completed layers stay available. The export step warns about partial coverage and lets you download it.
- **Loading a whole city takes too long.** Turn off smaller streets or use a smaller selection for individual buildings. Zooming into an already generated preview only magnifies the map. Change the selected area and load again to request finer data.
- **A landmark has an ordinary roof.** A detailed model requires a usable linked 3D asset. Otherwise Topomapper uses the mapped footprint and available height.
- **Need a different data service.** Open **Area → Data provider options** to configure a supported provider or your own endpoint. A commercial or private provider may require its own key.

## Data and credits

Your browser requests map and elevation data for the selected area, caches reusable geographic data locally and generates the download. Keep the applicable source credits with published maps. The app lists the providers used under **Data sources & credits**.

Map data and cartography come from [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), [OpenFreeMap](https://openfreemap.org/), [OpenMapTiles](https://openmaptiles.org/), [VersaTiles](https://versatiles.org/) and [OpenTopoMap](https://opentopomap.org/about). Elevation sources include [Mapzen terrain and its source credits](https://github.com/tilezen/joerd/blob/master/docs/attribution.md), [Mapterhorn](https://mapterhorn.com/attribution/) and [Open-Elevation](https://open-elevation.com/). Interface icons are from [Lucide](https://lucide.dev/). The application code uses the [MIT license](LICENSE).
