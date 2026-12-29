# brainana-viewer

NiiVue (WebGL2) viewer for per-subject `brainana` pipeline output: volumes, surfaces, atlases,
functional and longitudinal maps. Runs in Electron or a browser, backed by a loopback Node server.

## Layout

- `apps/viewer/src/`: SPA. `niivue/multiView.ts` owns both NiiVue instances (slices, surface);
  `ui/dashboard.ts` owns state and wiring; `data/` and `state/` are pure logic; `report/` is HTML export.
- `apps/viewer/server/`: manifest and FreeSurfer discovery.
- `packages/*`: shared, domain-free code. Must not import from `apps/` (`tests/core-purity_test.mjs`).
- `docs/`: start with `technical-route.md`. Read `colormap-management.md` §7 before touching color.

## Commands

Node >=22.18 (tests import `.ts` directly).

```sh
npm run lint
npm run typecheck
npm run build                   # tsc + vite
npm test                        # all tests/*_test.mjs
node tests/colormaps_test.mjs   # one test
npm start                       # serve the build and open a browser
npm run dev:desktop             # build, then Electron
```

## NiiVue rc.369 gotchas

- Import from `@niivue/niivue/webgl2`. The version is pinned exactly in the root and `apps/viewer`
  `package.json`; `packages/niivue-kit` has a `^1.0.0-rc.369` peer range. Update all three together.
- The crosshair is stored as a fraction of the combined bounds of all volumes, so adding or removing
  one moves it in mm. `MultiView` remembers the selected mm; call `#restoreCrosshair()` after each
  stack change. The dashboard calls `forgetCrosshair()` when the new scan is not in the same space
  (`sameSpace` in `state/scan.ts`).
- 2D zoom is about the slice centre (or the oblique frame centre). Pan in `setVolumeZoom` is relative to it.
- `loadVolumes([])` cancels pending additions; `removeAllVolumes()` does not.
- Selections and sliders change mid-load. Atlas and functional volume loads take a `current()`
  predicate; atlas loaders take opacity as a getter.
- Atlas and function/change maps share one surface layer (`#overlay`). Track layers by identity:
  indices shift.
- In `dashboard.ts`, recheck the token, manifest or selection after every await, before writing state
  or painting. `last*` selections are remembered; `activeAtlas` is painted;
  `funcChoice` is set before loading, so report via `shownFunction()`.
- Wrap volume, overlay and surface loads in `trackLoad`: it keeps reports closed until they settle.
  Controls that repaint the surface use `repaintSurface`: a repaint refetches a layer that failed to load.
- `scanLoaded` is false from the start of a scan load until it succeeds, or fails with the previous scan intact. Gate anything that
  labels on-screen data with the manifest on it.
- NiiVue emits no `locationChange` for a scene without volumes. Move points with `moveCrosshairToWorld`.
- LUT index 0 is the reserved masked/no-data slot.
- `getCanvasImage()` renders synchronously; read the canvas in the same task. `drawScene()` only
  queues a frame.

## Open items

- Packaged Electron, Firefox and Safari are untested with rc.369.
- A full multi-scan report export has not been run.
- Scan switching and change maps were only run with synthetic manifests over the demo files.
