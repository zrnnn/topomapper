# Topomapper 0.5.0

## What's new

- A five-step workspace with numbered icons, tooltips, and a warm off-white palette. The centered progress dialog identifies the current operation and offers cancellation or export with the layers already loaded.
- Automatic map detail uses the print dimensions to budget tile resolution and the number of features. Small areas keep detailed OpenStreetMap geometry where available. Larger areas combine selective OpenStreetMap requests with generalized vector tiles. Roads use class-based widths, with a default 0.4 mm minimum in 3D. Layer-specific width, height and color controls are available in the preview.
- Water polygons keep island holes and coastlines at the frame. Streets, rivers, water and green areas follow the relief. Colored 3MF parts extend up to 1 mm into the local terrain, with ground material below them. Linked landmark models use their available outlines when the model source cannot provide usable geometry.
- The shaded 2D preview, embedded SVG relief and print-resolution PNG share one slope-aware lighting calculation. SVG and DXF preserve editable vector layers. 3MF preserves named parts, surface colors and filament slots. STL and OBJ use the fused shape.

## What the release checks found

- Dense Rome meshes had collapsed faces at file precision. The exporter now repairs those seams and checks for coincident edges after STL geometry is prepared. The repaired rectangular and circular Rome samples reopened as closed meshes.
- The citywide Berlin preview loaded 1,018 buildings and 3,892 road records, but its first printable model had overlapping terrain and material volumes. When the volume check detects a mismatch, Topomapper cuts the ground using the finished color inserts. The 240 × 200 mm model exported with all six parts. In the recorded browser run, the quick preview took about 9 seconds and preparing the printable model took about 13 more seconds.

## Verification

- A clean install, 165 automated checks, and the production build passed. Chromium 158 exercised the deployment path on desktop and mobile, all six export formats, zoom and fit, partial data, cancellation, provider rate limiting and retry. It downloaded a 5,000 × 3,500 PNG at 635 DPI.
- Visual checks covered K2, Berlin, Rome, Manhattan, an Alpine valley, Sydney Harbour, Tromsø and open ocean. Checked terrain-only, flat-base, city, shaded relief and vector presets. The test set included circular and hexagonal frames and a 300 × 300 mm terrain-only mesh.
- librsvg 2.63.4 rendered the downloaded SVG drawings. ezdxf 1.4.5 audited the production fixture and live-data CAD drawings. FreeCAD 1.1.4 opened the DXF drawings and confirmed closed STL meshes for Rome, Berlin and the Alpine valley. Independent mesh checks verified closed edges and positive volumes in the 3MF, OBJ and STL samples.
- lib3mf 2.5.0 opened custom-palette downloads in strict mode and matched part and face colors to the filament palette. OrcaSlicer 2.5.2 sliced a browser download with six custom colors and generated tool changes for all six slots. The test printer's automatic wipe tower placement intersected the map, so the toolpath test disabled the tower. Leave space for your tower on the real plate and check its position before printing.

Some live OpenStreetMap landmark lookups timed out during testing. Footprints and the completed map layers remained available, and the preview identified the source failure. Bambu Studio users can match the named 3MF parts to their loaded filaments in the slicer.

[Previous release review](https://github.com/zrnnn/topomapper/blob/v0.4.2/docs/RELEASE-REVIEW.md)
