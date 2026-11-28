# Topomapper 0.6.1

## What's new

- Missing water, road and building tiles can be retried while completed layers stay available. A provider outage no longer triggers a cascade of smaller requests. Loading messages distinguish service timeouts from user cancellation.
- The first city building batch covers multiple districts. Circular and hexagonal frames skip tiles outside the print, and long selections use a grid that fits their proportions. The background worker sends only changed layers as results arrive.
- City maps check original OpenStreetMap building references and linked landmark assets. The source summary reports which details made it into the map. Public providers work without an account. An access error from a configured provider points to its optional key settings.
- Printable model generation repairs malformed footprints where possible. If an individual footprint still fails, the model reports the omission and exports the remaining geometry.

## Verification

- All 188 automated checks passed. The production browser checks covered SVG, DXF, PNG, 3MF, STL and OBJ downloads, desktop and mobile layouts, cancellation, missing layers and retries.
- Berlin's 240 × 200 mm preview loaded in 31 seconds in one live run. It retained 85 direct OSM footprints and exported a closed six-part 3MF in another 19 seconds. During provider outages an earlier run retained 15 direct footprints. Vector footprints remained available in both runs.
- The Eiffel Tower test followed the link from OSM way 5013364 to the 3D Model Repository, loaded the asset and exported it as printable geometry. Other live checks covered Manhattan, K2, Sydney Harbour, Tromsø and the Alps.
- Sydney reloaded all 22,118 retained map points with external providers blocked after the first load. Its SVG, DXF and PNG downloads matched the online files byte for byte.
- Independent readers checked closed 3MF parts and their assigned colors, reopened STL and OBJ geometry, rendered SVG, and audited the DXF drawings.

[Previous release review](https://github.com/zrnnn/topomapper/blob/v0.6.0/docs/RELEASE-REVIEW.md)
