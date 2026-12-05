<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.svg">
    <img src="static/wordmark.svg" width="270" alt="Topomapper">
  </picture>
</h1>

Turn a place into a map you can make. Draw a frame around a mountain, city or coastline, then create layered artwork for paper, a laser or a pen plotter, or a relief model for a 3D printer. Topomapper runs in your browser. The default data sources work without an account.

**[Open Topomapper](https://zrnnn.github.io/topomapper/)** · [Illustrated beginner’s guide](https://zrnnn.github.io/topomapper/guide/) · [What's new in 0.7.4](docs/release-notes.md) · [All releases](https://github.com/zrnnn/topomapper/releases)

**Making your first map?** Try the Matterhorn example with terrain relief, or frame a few streets in your own neighborhood. The **User guide** button opens a separate tab so you can follow along while keeping your place in the editor. It includes a Bambu Studio walkthrough, a two-spool color example, paper and plotter instructions, and answers to common loading, export and printing questions.

## Can I sell maps or prints?

Starting with **v0.7.2**, you can use Topomapper to make a gift, teach a class or share a free hobby project. Selling digital maps, engravings or 3D prints made with this version, taking paid commissions, or offering the editor as a commercial service requires **prior written permission** from the maintainer. You can [request permission through the project](https://github.com/zrnnn/topomapper/issues/new).

These terms cover the use of Topomapper and its project-owned materials. Keep the applicable map and landmark credits when sharing your work. Earlier releases through v0.7.1 retain their MIT permissions. [Read the full license](LICENSE)

Every download contains a nonprinting Topomapper origin notice in its file metadata, header or comments. It contains no user identifier. The artwork, model surfaces and print colors carry no visible mark. Editing or converting a file can remove the notice.

## 1. Choose your area

Search for a place, pick a suggestion, or try an example such as Rome, Berlin or K2. Pan and zoom the map to choose the ground you want to include. Under **Shape and size**, choose the frame and its physical dimensions. Everything inside the bright outline is in the selection.

![Area selection in Rome, with a 220 mm circular frame and the shape controls open](docs/images/area-rome.webp)

## 2. Choose a format

Choose **2D map** for a paper print, engraving, cut drawing or plot. Choose **3D print** for a terrain model or a flat architectural base. The numbered rail shows your current step and lets you return to earlier choices.

## 3. Choose what to load

Switch on the layers your map needs, then select **Load map & preview**. **Water areas** includes wide river surfaces, lakes and coastal water. **Rivers** adds channel lines. Streets, smaller streets, buildings, green areas and terrain have separate switches. Place names are available in 2D.

The loading dialog builds an animated little world while Topomapper gathers elevation and map layers and renders your preview. The progress bar shows how far the job has come and an approximate time remaining when available. Large city searches may show a time allowance while checking original buildings and landmarks.

![Layer selection for a 3D map, showing the terrain, water, roads and building switches](docs/images/layers.webp)

For a mountain relief, start with terrain alone. For a city, enable buildings and the street classes you want. Automatic loading looks for landmark meshes by OSM link and geographic location, alongside original OpenStreetMap buildings. It can fill the remaining coverage with mapped vector footprints or simplified building groups. At the finished print size, individual roofs that meet the 0.4 mm width and selected minimum area keep their outlines. Closely spaced smaller roofs can share a printable block or join an adjacent ordinary roof where mapped streets, water and other buildings leave room. Thin courtyard walls are thickened inward and small light wells can close. If a folded outline has no room for a 0.2 mm line, the model tries a solid block along its mapped facade. Model details reports any outlines that have no clear space. Changing the print width recalculates these groups. Model details reports how many footprints were grouped, joined or too small to place. Complex maps share a geometry budget based on footprint vertices. Coverage and measured heights vary by location.

## 4. Refine the preview

### 2D maps

Start with **Alpine Atlas** for a general map, **Shaded Landscape** for a poster, or **Laser Linework** for outlines. **Urban Figureground**, **Midnight Blueprint** and **Contour Study** offer other starting points. Adjust line widths in millimetres, colors, contour density and layer order. Use the preview zoom and drag to inspect a shoreline or street junction.

![Sydney Harbour in the 2D preview, showing the shoreline, roads, parks and map presets](docs/images/sydney-map.webp)

**Shaded Landscape** adds elevation colors and lighting. Choose PNG for a finished image. In SVG the shading is embedded as an image and the map paths remain editable.

![Alpine terrain in the 2D Shaded Landscape preset with elevation colors and relief lighting](docs/images/alpine-shading.webp)

### 3D prints

Set the finished print width, up to a **300 × 300 mm** footprint. **100% terrain relief** preserves the real height-to-distance ratio at that scale. Adjust it from 10% to 500% to soften or exaggerate slopes. **Base thickness** sets the distance from the print bed to the lowest visible ground or water surface. Model details show the base and the total height, including buildings and raised features. Choose **City block** for a flat city or enable terrain relief to retain real elevation differences. Under **Layer adjustments**, select a layer to set its color and available dimensions. Choose **Prepare printable model** to inspect the finished geometry before downloading.

![Close-up of the Berlin city model with colored buildings, streets, parks and water in the 3D preview](docs/images/berlin-buildings.webp)

Rivers follow the terrain. Each lake or reservoir stays level at its mapped elevation or an estimate from its shoreline. Identified seas and oceans use mean sea level. In the 3D preview and export, a narrow strip of terrain blends toward level water to reduce steps where elevation samples cross the shoreline. Colored features extend up to 1 mm into the ground. Measured building heights take priority. Where heights are missing, each footprint gets a repeatable estimate based on its size, building use and nearby mapped roofs. Under **Layer adjustments → Buildings**, set **Estimated height variation** to 0% for uniform estimates or 100% for estimates from 50–150% of the typical real-world height. At the finished print scale, ordinary buildings rise at least 0.5 mm above local ground. Low roofs follow steep terrain where a level roof would disappear into a hillside. **Model details** shows what the model contains.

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

### Your first Bambu print

1. Download **3MF** from Topomapper. In Bambu Studio, use **File → Open Project** to keep the map parts and their colors.
2. In **Prepare**, choose the printer, installed nozzle, build plate and print profile you will use. Arrange the map and leave room for the prime tower if Studio adds one.
3. For an AMS print, expand the map under **Objects**. Each part has a project filament. Use **Change Filament** on a part to assign it to another color. With one spool, you can start with the **STL** download and a single-filament project instead.
4. Choose **Slice plate → Preview**. Set **Color Scheme** to **Filament** and move the layer slider to check the ground, water and rooftops. Review the print time and filament estimate.
5. Choose **Print plate**, select your connected printer, and match the project filaments to the spools actually loaded before confirming.

[Follow the illustrated Bambu Studio walkthrough](https://zrnnn.github.io/topomapper/guide/#bambu) · [Get Bambu Studio](https://github.com/bambulab/BambuStudio/releases)

### Laser and plotter files

For a laser or plotter, assign operations to the imported drawing layers and check the physical dimensions before sending the job.

## If a layer is missing

- **Provider timeout or rate limit.** Topomapper tries other OpenStreetMap mirrors for building footprints and landmark links. It also retries interrupted model downloads from the 3D Model Repository. For citywide selections, elevation and map layers load together and the first pass reserves time for a usable preview within two minutes. If original buildings or landmarks are still missing, use the existing retry action. An explicit 3D building continuation can use up to eight minutes. In dense areas Topomapper lists original OSM building IDs, skips duplicates, and fetches missing geometry in batches. If the survey pauses, **Continue loading original buildings** resumes the outstanding work. The loading details distinguish the number of OSM records checked from the buildings retained at print scale. Completed areas stay available while it checks gaps. Once loading finishes, use **Retry map layers** for missing coverage, or **Retry OpenStreetMap details** for another pass. The export step warns about partial coverage and lets you download it.
- **Loading a whole city takes too long.** Turn off smaller streets or use a smaller selection for individual buildings. Zooming into an already generated preview only magnifies the map. Change the selected area and load again to request finer data.
- **A landmark has an ordinary roof.** In 3D mode, enable **Buildings**. Topomapper checks OSM model links and two location-based catalogs. Available printable models keep their modeled roofs, arches, towers and courtyards. A whole-city print can be too small to show a particular landmark. Select a smaller area for more detail. Where no usable model exists, the map uses the building footprint and available height.
- **Need a different data service.** Open **Area → Data provider options** to configure a supported provider or your own endpoint. A commercial or private provider may require its own key.

## Landmark models and credits

The 3D preview and 3MF use the same landmark mesh. Model details show how many meshes made it into the print. Tall landmarks can be widened to the 0.4 mm minimum at city scale while keeping their scaled height. The map checks up to eight printable models per selection within its mesh and download budgets.

The Giza example includes printable photogrammetry of Khufu, Khafre and Menkaure. Enable **Buildings** in 3D mode to see the scanned faces in the preview and print files. The scans load from the site before ordinary buildings and work for a custom selection around the same monuments. Other landmarks depend on available model coverage. [Scan authors, sources and licenses](static/landmark-credits.txt)

The location index covers 576 building models from **Codriver / 9570-6198 Québec inc.** The app downloads the low-poly models for the selected area and adapts them for printing. The source models are © 2026 Codriver and contributors, licensed under CC BY 4.0. Geographic placement is © OpenStreetMap contributors (ODbL). Individual model credits are included in the 3MF. [Model library](https://3d-assets.codriver.io/) · [Source manifests and coordinates](https://github.com/codriver-io/codriver-3d-assets/tree/e9619339dd3d74d81cb87302e4692082e0c3dbff/public/models/buildings) · [Model license](https://creativecommons.org/licenses/by/4.0/) · [OpenStreetMap copyright](https://www.openstreetmap.org/copyright)

## Data and credits

Your browser requests map and elevation data for the selected area, caches reusable geographic data locally and generates the download. Keep the applicable source credits with published maps. The app lists the providers used under **Data sources & credits**.

Map data and cartography come from [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), [OpenFreeMap](https://openfreemap.org/), [OpenMapTiles](https://openmaptiles.org/), [VersaTiles](https://versatiles.org/) and [OpenTopoMap](https://opentopomap.org/about). Elevation sources include [Mapzen terrain and its source credits](https://github.com/tilezen/joerd/blob/master/docs/attribution.md), [Mapterhorn](https://mapterhorn.com/attribution/) and [Open-Elevation](https://open-elevation.com/). Interface icons are from [Lucide](https://lucide.dev/).
