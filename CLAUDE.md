# Topomapper

Browser-App (SvelteKit, statisch), die aus einem gewählten Kartenausschnitt 2D-Artwork (SVG, DXF, PNG) oder 3D-Druckmodelle (3MF, STL, OBJ) erzeugt. Läuft komplett clientseitig, live unter https://zrnnn.github.io/topomapper/. Nutzerdoku: `README.md`, `src/routes/guide/`, Änderungshistorie: `docs/release-notes.md`.

## Befehle

- `npm ci` – Installation (Node >= 22.12, CI nutzt Node 24)
- `npm run dev` – Dev-Server (Base-Pfad leer)
- `npm test` – Unit-Tests (`node --test tests/*.test.js`, keine Test-Library)
- `npm run build` – statischer Build nach `build/` (Production-Base `/topomapper`)
- `npm run test:exports` – Browser-Export-Check via Playwright gegen laufenden Build; braucht `TOPOMAPPER_URL`, `CHROME_BIN`, optional `EXPORT_DIR`. `scripts/check-dxf.py` prüft das DXF mit ezdxf.

Vor jedem Push: `npm test` und `npm run build` müssen grün sein.

## Architektur

- `src/routes/+page.svelte` – UI des Editors (5-Schritt-Workflow: Area → Format → Layers → Preview → Export); `src/lib/WorkflowChrome.svelte`, `WorldBuilding.svelte` (Ladeanimation).
- `src/lib/topomapper.js` – zentrale Editor-Logik und State (`initTopomapper`), verdrahtet alle Module. Größte Datei, Vorsicht bei Änderungen.
- Daten: `map-service.js`, `map-providers.js`, `map-tiles.js`, `vector-source.js`, `city-tiles.js`, `terrain.js`, `data-cache.js`, `request-retry.js`, Gebäudequellen (`buildings.js`, `overture-buildings.js`, `nyc-buildings.js`, `osm-building-detail.js`, Landmarks `landmark-*.js` + `landmarks/*.glb`).
- Verarbeitung im Worker: `terrain.worker.js` über `worker-client.js`; Pipeline in `map-pipeline.js`.
- 2D: `drawing.js`, `tiled-drawing.js`, `preview2d.js`, `png-render.js`, `dxf.js`, `hillshade.js`, `relief-raster.js`, `presets.js`.
- 3D: `model.js`, `model-workflow.js`, `mesh*.js`, `building-mesh.js`, `water-surface.js`, `river-surface.js`, `three-mf.js`, `tiled-model.js`, `preview3d.js` (three.js), Manifold für geschlossene Meshes.
- Druck-Layout/Detailgrad: `area-plan.js`, `print-layout.js` (Kacheln bis 4×4), `print-detail.js`, `map-lod.js`.
- `export-origin.js` – nichtdruckender Herkunftshinweis in jeder Exportdatei; beibehalten.

## Workflow und Release

- Direkt auf `main` committen und pushen. Push auf `main` deployt sofort auf GitHub Pages (`.github/workflows/pages.yml`, inkl. Export-Checks).
- Release: Version in `package.json` (+ Lock) erhöhen, `docs/release-notes.md` oben ergänzen, Commit-Message exakt `Release Topomapper X.Y.Z` → Workflow erstellt Tag `vX.Y.Z` und GitHub-Release mit den Release Notes.
- Release-Commits nur auf ausdrückliche Anweisung.
- Zeilenenden LF (`.gitattributes`).

## Konventionen

- Plain JavaScript (ESM) mit JSDoc-artigen Kommentaren, Svelte 5. Kompakter Code-Stil wie im Bestand beibehalten.
- Kommentare erklären das Warum, nicht das Was.
- Neue Logik mit Tests in `tests/<modul>.test.js` absichern.
- Lizenz ab v0.7.2: Topomapper Noncommercial License (siehe `LICENSE`). Quellennachweise (OSM, Overture, Codriver, 3DBAG usw.) bei Änderungen an Datenquellen in README und App pflegen.
