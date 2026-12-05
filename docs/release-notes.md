# Topomapper 0.8.0

- **Make a map larger than one build plate or sheet.** Choose up to four rows and four columns in **Area → Shape and size**. The preview shows the joins. Each 3D piece or 2D sheet has a row and column number in the download. Assemble the pieces at 100% scale.
- **Cleaner multicolor prints.** Terrain, green areas, water, rivers, roads and buildings meet along shared boundaries. Roads stay visible across parks and water. Lakes and seas keep a level surface, and mapped river channels follow the terrain. Each numbered 3MF uses the same filament order.
- **Detail follows the finished size.** A larger assembled map can retain features that would be too small on a single plate. The 2D artwork keeps its own line widths for paper, laser and plotter work.
- **More sources for city buildings.** The editor can use Overture building tiles alongside OpenStreetMap and other vector sources. Small 3D selections can use surveyed building heights in Berlin, New York and the European Netherlands when footprints match. Existing building data remains available if an additional source is busy.
- **Reliable repeat downloads.** If the browser releases a prepared tiled model, the editor can rebuild it from the loaded map and finish the download without fetching the area again.

## Topomapper 0.7.4

- Buildings use the finished map scale. Ordinary roofs have a 0.5 mm minimum rise above local terrain. Hillside prints keep their uphill walls, and dense cities keep a clearer distinction between low blocks and towers.
- Narrow courtyard walls are checked locally. Small roofs in a multipart vector feature can join adjacent printable blocks where roads and water leave space. Larger courtyards stay open.
- The Giza example includes printable scans of Khufu, Khafre and Menkaure. Their source credits travel with the 3MF. Other mapped pyramids with a suitable footprint can use tapered sides.
- The 3D viewer has a warm horizon and a softer shadow below the map. Use terms remain available at area selection, export and in the guide.

## Topomapper 0.7.3

- City previews reuse completed map tiles across mirrors and retries. When a provider stalls, the available layers can still be previewed and exported. Continue loading original buildings to fill missing districts.
- The 2D preview and vector exports share prepared artwork. Dense city maps retain building footprints across the selection, and lakes, islands and river outlines have dedicated geometry checks.
- Printable maps reuse prepared mesh data for the preview and downloads. The 3MF keeps named parts and the selected PLA colors. The user guide explains printer setup, checking filament toolpaths and leaving room for the prime tower.
- The editor has illustrated format cards, a loading animation with a pause control and an integrated beginner guide for print, laser and plotter workflows.

- Every export identifies the Topomapper generator in nonprinting file data. The notice carries no personal identifier and adds nothing to the map artwork or print geometry.
- The editor links to the noncommercial use terms throughout the workflow. The Alpine Bend logo now shows a village church and cottage beside a river, with a craggy alpine ridge and layers of earth beneath the meadow.

## Topomapper 0.7.2

- **Noncommercial use.** You can make maps for yourself, share free hobby projects and give prints as gifts. Using this version for paid commissions or selling maps, files or physical prints made with it requires prior written permission from the maintainer. The editor links to the terms at area selection and download.
- **Alpine Bend is the official logo.** Its mountain, village and river appear in the editor header, browser tab and GitHub README.

Earlier releases through v0.7.1 retain their MIT permissions. Map data and landmark models retain their source licenses. [Full terms](../LICENSE)

## Topomapper 0.7.1

- **Smoother shorelines on sloped terrain.** The 3D preview and exports blend a narrow strip of terrain into level lakes and coastal water. Rivers still follow the terrain, islands remain land, and the water color stays in a shallow inlay.
- **More complete city prints.** The 3D building limit now accounts for footprint complexity and print dimensions. Small footprints can share a block or join a neighboring roof where mapped roads and water leave room.
- **More original buildings and landmarks.** The OpenStreetMap survey checks smaller areas and can resume unfinished batches. Additional location-based landmark catalogs provide detailed meshes where available.

[Open Topomapper](https://zrnnn.github.io/topomapper/) · [Read the illustrated guide](https://github.com/zrnnn/topomapper#readme)
