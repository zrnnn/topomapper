# Topomapper 0.6.0

## What's new

- Default elevation loading targets 50% more samples per axis when the source supports it. Finer map outlines fit the existing download allowance. The initial load and preview share a 4 minute 45 second budget, and decoded elevation tiles are capped at 16 MiB.
- Citywide 3D maps combine detailed OpenStreetMap buildings with vector footprints. Estimated blocks fill gaps in mapped built-up areas. Water, parks and major roads are excluded where the source supplies that geometry. The preview reports how many estimated blocks it used.
- Low buildings are easier to distinguish from streets. The 3D water mask closes gaps below 0.4 mm and keeps printable islands and channels. The terrain-following color inlays still extend up to 1 mm into the surface.
- SVG defaults to a transparent canvas. SVG and DXF offer an optional frame outline and keep editable geometry. Downloads with no drawable content show an inline message explaining how to enable a layer or add a frame. Larger workflow icons and inline mesh-quality help make the controls easier to read.

## Verification

- A clean install, all 171 automated tests and the production build passed. Desktop and mobile Chromium tests covered all six download formats, browser cancellation and recovery, partial data, provider errors, and the empty SVG and DXF messages.
- Berlin's 240 × 200 mm preview loaded in about 14 seconds in the recorded run, with a 361 × 301 elevation grid and 1,430 buildings, including 62 estimated blocks. Preparing and downloading its six-part 3MF took about 18 more seconds. A landmark lookup timed out during the run and the available footprints were used.
- Geographic checks also covered a circular K2 relief, Sydney Harbour with an alternate terrain provider, and a hexagonal 2D map of Tromsø on a mobile viewport. These samples use live map and elevation responses. Load times vary with providers and network conditions.
- FreeCAD 1.1.4 opened DXF downloads with and without a frame. ezdxf 1.4.5 audited fixture and real-data DXF downloads. librsvg 2.63.4 rendered contour, building, shaded and combined SVGs, with expected transparency and physical sizes.
- Independent readers checked closed STL and OBJ surfaces and the model assemblies. lib3mf 2.5.0 verified the six custom-colored parts. OrcaSlicer 2.5.2 sliced that same download and generated tool changes for all six filament slots using a 0.2 mm test profile with the wipe tower disabled.

[Previous release review](https://github.com/zrnnn/topomapper/blob/v0.5.0/docs/RELEASE-REVIEW.md)
