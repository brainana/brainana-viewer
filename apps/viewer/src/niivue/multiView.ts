import {
  COLORMAP_TYPE, NiiDataType, NiiVue, getVoxelValue, makeLabelLut, MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE,
  type ImageFromUrlOptions, type MeshLayerFromUrlOptions, type NVImage, type NVMesh, type NVMeshLayer,
} from '@niivue/niivue/webgl2'
import type { RuntimeClient } from '@brainana/core-client/runtimeClient.ts'
import type { Layout } from '../state/store.ts'
import { registerColormaps } from './colormaps.ts'
import { mapFunctionalDisplay, surfaceLutFromColormap, quantizeScalarToBins, maskSurfaceBinsByValue } from '../data/functional.ts'

// Surface auto-fit: instead of hand-tuned per-surface/per-view zoom constants, we measure the
// mesh's projected on-screen bounds and rescale scaleMultiplier so it fills a consistent
// fraction of the pane — independent of monitor/window shape (see #fitSurfaceToView).
const SURFACE_FIT_FRACTION = 0.9 // mesh fills 90% of the binding (limiting) pane dimension
const SURFACE_SCALE_MIN = 0.25 // clamp so a hidden/degenerate pane can't produce absurd zoom
const SURFACE_SCALE_MAX = 12

export interface SurfacePairUrls {
  left: string
  right: string
}

export interface LabelColortable {
  R: number[]
  G: number[]
  B: number[]
  A: number[]
  I: number[]
  labels: string[]
}

// Precomputed surface atlas/function layer (per-hemisphere .func.gii) + its colortable.
export interface SurfaceOverlay {
  left: string
  right: string
  table: LabelColortable
}

interface SurfaceLayer {
  kind: 'atlas' | 'function'
  key: string
  loaded: Promise<void[]>
  layers: NVMeshLayer[]
  raw: Float32Array[]
}

export type MorphologyMetric = 'curvature' | 'sulc' | 'thickness'
export type MorphologyDisplayMetric = MorphologyMetric | 'none'
export type CurvatureStyle = 'binary' | 'continuous'

// The single source of truth for per-metric default morphology colormaps (continuous shading).
// Imported by the dashboard for its state init + reset; used here as the layer fallback. Binary
// curvature always keeps its dedicated 2-tone LUT (brainana_curvature) and is not overridable.
export const MORPH_DEFAULT_COLORMAP: Record<MorphologyMetric, string> = { curvature: 'gray', sulc: 'blue2red', thickness: 'viridis' }

// The three per-hemisphere morphology shading sources (.shape.gii pairs). Any may be absent.
export interface MorphologyShapePairs {
  curvature?: SurfacePairUrls
  sulc?: SurfacePairUrls
  thickness?: SurfacePairUrls
}

export interface MorphologyDisplay {
  metric: MorphologyDisplayMetric
  curvatureStyle: CurvatureStyle
  ranges: Record<MorphologyMetric, { min: number; max: number }>
  /** Optional per-metric colormap override (binary curvature keeps its dedicated LUT). */
  colormaps?: Partial<Record<MorphologyMetric, string>>
  /** Two-sided value clip on the surface (as in function): vertices outside [lo, hi] render
   * transparent (masked to NaN), independent of the display colour range. null = open on that side. */
  clip?: { lo: number | null; hi: number | null }
}

export interface CrosshairInfo {
  mm: [number, number, number]
}

export interface SurfaceNode {
  hemi: 0 | 1
  index: number
}

/** Flat geometry arrays as NVMesh stores them (3 floats per vertex, 3 indices per face). */
export interface MeshArrays {
  pts?: ArrayLike<number>
  tris?: ArrayLike<number>
}

/** One loaded asset, as reported by MultiView.loadedAssets(). `hdr` is the raw NIfTI header for a
 *  volume; `mesh` the geometry arrays for a surface. Never both. */
export interface LoadedAsset {
  role: string
  url: string | null
  hdr: unknown | null
  mesh: MeshArrays | null
}

// Per-hemisphere vertex adjacency in CSR (compressed sparse row) form, built once per subject from
// the reference mesh triangles. Vertex v's neighbours are neighbors[offsets[v] .. offsets[v + 1]].
// `visited` is generation-stamped scratch for the drag walk (see walkNode) so no per-frame clearing
// is needed. Topology is shared across pial/white/inflated/sphere by the same index convention that
// nearestNode relies on, so one graph is valid for every displayed surface.
interface VertexAdjacency {
  offsets: Uint32Array
  neighbors: Uint32Array
  visited: Int32Array
}

function niivue(): NiiVue {
  return new NiiVue({
    backgroundColor: [0, 0, 0, 1], crosshairWidth: 1, crosshairGap: 0, isColorbarVisible: false,
    isLegendVisible: false, isDragDropEnabled: false, isOrientCubeVisible: false,
    crosshairColor: [0.545, 0.749, 0.431, 1], sliceAlignment: 'image',
  })
}

export class MultiView {
  readonly slices: NiiVue
  readonly render: NiiVue
  #client: RuntimeClient
  #baseVol: NVImage | null = null
  // Pristine copy of the base volume's raw voxels, captured lazily the first time a clip is applied.
  // Masking mutates #baseVol.img in place. Restore from this copy when the clip changes or clears.
  #baseOrig: Float32Array | null = null
  // Clip bounds the current #baseVol.img mask was built for. The mask depends ONLY on these bounds (+
  // the pristine voxels), never on the display window, so a pure calMin/calMax change can skip the
  // O(voxels) re-mask loop. undefined = no mask currently applied. Reset on each base-volume load.
  #baseClip: { lo: number | null; hi: number | null } | undefined = undefined
  #atlasVol: NVImage | null = null
  #atlasRaw: { img: NonNullable<NVImage['img']>; hdr: NVImage['hdr'] } | null = null
  // Continuous (float scalar) atlases like CortHierarchy are NOT parcellations: rendered as a
  // continuous colormap by quantizing values into 256 bins + the discrete label shader (bin 0 =
  // background, transparent), the SAME quantization the surface uses so the two stay consistent.
  #atlasContinuous = false
  #atlasValueRange: { min: number; max: number } = { min: 0, max: 1 }
  #displayMeshes: NVMesh[] = [] // [left, right] currently displayed surface (render instance)
  // No canvas or GPU resources needed for reference geometry and report sampling.
  #reference = new NiiVue()
  #adjacency: (VertexAdjacency | null)[] = [] // [left, right] vertex neighbours for the drag walk
  #walkGen = 0 // increments per walkNode call to stamp the BFS visited scratch without clearing it
  #crosshairCb: ((info: CrosshairInfo) => void) | null = null
  #selectedMm: [number, number, number] | null = null
  // Record original source URLs for report provenance.
  #urls: { base: string | null; atlas: string | null; atlasName: string | null; functional: string | null; change: SurfacePairUrls | null; changeName: string | null; surface: SurfacePairUrls | null; report: Map<string, string> } = {
    base: null,
    atlas: null,
    atlasName: null,
    functional: null,
    change: null,
    changeName: null,
    surface: null,
    report: new Map(),
  }

  /**
   * Build a MultiView. Async because attaching to a canvas is.
   *
   * Replaces `new MultiView(...)`: a constructor cannot await, and the attachment genuinely has to
   * complete before anything is configured or loaded.
   */
  static async create(slicesCanvas: HTMLCanvasElement, renderCanvas: HTMLCanvasElement, client: RuntimeClient): Promise<MultiView> {
    const slices = niivue()
    const render = niivue()
    await Promise.all([slices.attachToCanvas(slicesCanvas), render.attachToCanvas(renderCanvas)])
    slices.sliceType = SLICE_TYPE.MULTIPLANAR
    slices.showRender = SHOW_RENDER.NEVER
    render.sliceType = SLICE_TYPE.RENDER
    render.is3DCrosshairVisible = false
    registerColormaps()
    return new MultiView(slices, render, client)
  }

  /**
   * Private: instances arrive already attached and configured, from create(). Everything here is
   * pure wiring that needs no GL context.
   */
  private constructor(slices: NiiVue, render: NiiVue, client: RuntimeClient) {
    this.#client = client
    this.slices = slices
    this.render = render

    // The slice position drives the dashboard and the surface pin. A 3D pick moves it too.
    slices.addEventListener('locationChange', ({ detail: { mm } }) => {
      this.#selectedMm = [mm[0], mm[1], mm[2]]
      this.#crosshairCb?.({ mm: this.#selectedMm })
    })
    render.addEventListener('locationChange', ({ detail: { mm } }) => {
      this.moveCrosshairToWorld([mm[0], mm[1], mm[2]])
    })
  }

  onCrosshair(cb: (info: CrosshairInfo) => void): void {
    this.#crosshairCb = cb
  }

  // NiiVue stores the crosshair as a fraction of the combined volume bounds, so changing the stack
  // moves it in mm. Return to the selected point and re-emit so every readout matches it.
  #restoreCrosshair(): void {
    if (this.#selectedMm) this.slices.setCrosshairPos(this.#selectedMm)
  }

  // Coordinates do not carry into a different reconstruction's space.
  forgetCrosshair(): void {
    this.#selectedMm = null
  }

  // rc.369 gates slice lines with the same flag as the 3D crosshair.
  setCrosshairVisible(on: boolean): void {
    this.slices.is3DCrosshairVisible = on
  }

  // Show/hide the anatomical orientation letters (R/L·A/P·S/I) on the VOLUME slice montage.
  setSliceOrientationVisible(on: boolean): void {
    this.slices.isOrientationTextVisible = on
  }

  // A selection can change during either fetch or GPU upload. Only remove our own late addition.
  async #addVolume(options: ImageFromUrlOptions, current: () => boolean): Promise<NVImage | null> {
    const prepared = await this.slices.prepareVolume(options)
    if (!current()) return null
    const vol = await this.slices.addVolume(prepared)
    if (vol && !current()) {
      await this.slices.removeVolume(this.slices.volumes.indexOf(vol))
      this.#restoreCrosshair()
      return null
    }
    return vol
  }

  #baseToken = 0
  /** A null url clears the volume. False when a newer call superseded this one. */
  async setBaseVolume(url: string | null, opacity = 1): Promise<boolean> {
    const token = ++this.#baseToken
    const img = url === null ? null : await this.#addVolume({ url: this.#client.dataUrl(url), colormap: 'gray', opacity }, () => token === this.#baseToken)
    if (url !== null && !img) return false
    if (this.#baseVol) void this.slices.removeVolume(this.slices.volumes.indexOf(this.#baseVol))
    this.#baseVol = img
    this.#urls.base = url
    this.#baseOrig = null // drop the previous volume's clip cache; re-captured on first clip
    this.#baseClip = undefined // no mask applied to the freshly loaded voxels
    if (!img) return true
    const index = this.slices.volumes.indexOf(img)
    if (index > 0) await this.slices.moveVolumeToBottom(index)
    if (token !== this.#baseToken) return false
    this.#restoreCrosshair()
    return true
  }

  setVolumeOpacity(opacity: number): void {
    if (this.#baseVol) void this.slices.setVolume(0, { opacity })
  }

  // ---- underlay (base volume) display controls: intensity window + clip mask + montage zoom ----

  // The base volume's calibrated intensity extents (scaled units),
  // used to seed the display window (robust) and bound the sliders/boxes (global). null = no volume.
  baseVolumeRange(): { globalMin: number; globalMax: number; robustMin: number; robustMax: number } | null {
    const v = this.#baseVol
    if (!v) return null
    const { globalMin, globalMax, robustMin, robustMax } = v
    return { globalMin, globalMax, robustMin, robustMax }
  }

  // Apply the underlay intensity window [calLo, calHi] (colormap clamp) plus an optional value clip:
  // voxels whose scaled value falls outside [clipLo, clipHi] are masked to the volume's global minimum
  // so they clamp to the bottom (black) of the gray LUT (hidden against the black background). null
  // bound = open on that side. When the clip is fully open the pristine voxels are restored (no
  // per-voxel loop). NOTE: the mask value must stay within the volume's real [globalMin, globalMax]
  // range — a value far below (e.g. calMin-1000) overflows the normalized GPU texture and wraps to
  // the TOP of the colormap (white) instead of clamping to black.
  setVolumeWindow(calLo: number, calHi: number, clipLo: number | null, clipHi: number | null): void {
    const vol = this.#baseVol
    if (!vol?.img) return
    const { scl_slope: slope, scl_inter: inter } = vol.hdr
    const img = vol.img
    const clipping = clipLo !== null || clipHi !== null
    if (clipping) {
      // The mask is a pure function of (clip bounds, pristine voxels) — independent of the display
      // window — so a window-only change (brightness/contrast drag) whose clip bounds are unchanged
      // reuses the already-masked img and only re-uploads for the new calMin/calMax below. Skipping
      // the per-voxel loop here is the difference between an O(voxels) pass and none on every drag frame.
      const clipChanged = !this.#baseClip || this.#baseClip.lo !== clipLo || this.#baseClip.hi !== clipHi
      if (clipChanged) {
        if (!this.#baseOrig) this.#baseOrig = Float32Array.from(img) // capture pristine raw voxels once
        const orig = this.#baseOrig
        // Mask to the darkest in-range value (globalMin → colormap bottom = black), NOT a far-below
        // sentinel: staying in range avoids the texture-normalization overflow that renders as white.
        const floorScaled = vol.globalMin
        const rawFloor = (floorScaled - inter) / slope
        for (let i = 0; i < img.length; i++) {
          const val = orig[i] * slope + inter // scaled value (clip bounds are in scaled units)
          const pass = Number.isFinite(val) && (clipLo === null || val >= clipLo) && (clipHi === null || val <= clipHi)
          img[i] = pass ? orig[i] : rawFloor
        }
        vol.isDirty = true
        this.#baseClip = { lo: clipLo, hi: clipHi }
      }
    } else {
      if (this.#baseOrig) {
        vol.isDirty = true
        img.set(this.#baseOrig) // clip cleared — restore pristine voxels
        this.#baseOrig = null
      }
      this.#baseClip = undefined
    }
    void this.slices.setVolume(0, { calMin: calLo, calMax: calHi })
  }

  // Anchor the zoom at the crosshair. rc.369 zooms about the slice centre, so pan is relative to it.
  setVolumeZoom(scale: number): void {
    const { pan2Dxyzmm: pan, model: { extentsMin, extentsMax } } = this.slices
    const center = this.slices.getScreenTiles().find((t) => t.frame)?.frame?.center
    const ratio = pan[3] / scale
    const [x, y, z] = this.slices.getCrosshairPos().map((mm, i) => {
      const d = mm - (center?.[i] ?? (extentsMin[i] + extentsMax[i]) / 2)
      return ratio * (pan[i] + d) - d
    })
    this.slices.pan2Dxyzmm = [x, y, z, scale]
  }

  resetVolumeZoom(): void {
    this.slices.pan2Dxyzmm = [0, 0, 0, 1]
  }

  // ---- atlas volume overlay (colored label map on the slices) ----
  // `name` is descriptive only (the report names which atlas is overlaid); nothing renders from it.
  // Opacity is a getter because the slider can move while the data loads.
  async loadAtlasOverlay(url: string, opacity: () => number, name: string, current: () => boolean): Promise<void> {
    const vol = await this.#addVolume({ url: this.#client.dataUrl(url), opacity: opacity() }, current)
    if (!vol) return
    if (this.#atlasVol) void this.slices.removeVolume(this.slices.volumes.indexOf(this.#atlasVol))
    this.#atlasVol = vol
    this.#urls.atlas = url
    this.#urls.atlasName = name
    this.#prepareAtlasLabelState(vol)
    this.setAtlasOpacity(opacity())
    this.#restoreCrosshair()
  }

  #prepareAtlasLabelState(vol: NVImage): void {
    this.#atlasRaw = null
    this.#atlasContinuous = false
    this.#atlasValueRange = { min: 0, max: 1 }
    const { img, hdr } = vol
    if (!img) return
    let min = Infinity
    let max = -Infinity
    let minNonZero = Infinity
    let hasNonInteger = false
    for (let i = 0; i < img.length; i++) {
      const x = img[i]
      if (!Number.isFinite(x)) continue
      if (!Number.isInteger(x)) hasNonInteger = true
      if (x < min) min = x
      if (x > max) max = x
      if (x !== 0 && x < minNonZero) minNonZero = x
    }
    if (!Number.isFinite(min)) return // empty/all-non-finite
    this.#atlasRaw = { img, hdr }
    this.#atlasContinuous = hasNonInteger
    // Continuous display window spans the nonzero data (0 is background) so the ramp isn't wasted on
    // an empty 0..min gap; fall back to [min,max] when every value is 0/nonzero-absent.
    const lo = Number.isFinite(minNonZero) ? minNonZero : min
    this.#atlasValueRange = { min: lo, max: max > lo ? max : lo + 1 }
  }

  // Whether the loaded atlas is a continuous scalar map (render with a colormap, not ROI labels).
  atlasIsContinuous(): boolean {
    return this.#atlasContinuous
  }

  // The nonzero value range of the loaded atlas — the display window domain for continuous mode.
  atlasValueRange(): { min: number; max: number } {
    return { ...this.#atlasValueRange }
  }

  // Unique integer label IDs present in the loaded atlas volume, sorted ascending. Used to render
  // a categorical label table for atlases that ship no .tsv LUT sidecar (IDs derived from data).
  atlasLabelIds(): number[] {
    const img = this.#atlasRaw?.img
    if (!img) return []
    const ids = new Set<number>()
    for (let i = 0; i < img.length; i++) {
      const v = Math.round(img[i])
      if (Number.isFinite(v)) ids.add(v)
    }
    return [...ids].sort((a, b) => a - b)
  }

  setAtlasColortable(table: LabelColortable): void {
    const vol = this.#atlasVol
    if (!vol || !this.#atlasRaw) return
    // NiiVue selects the discrete shader from colormapLabel, including for signed and float IDs.
    if (vol.img !== this.#atlasRaw.img) {
      vol.img = this.#atlasRaw.img
      vol.hdr = this.#atlasRaw.hdr
      vol.isDirty = true
    }
    vol.colormapLabel = makeLabelLut(table)
    void this.slices.updateGLVolume()
  }

  // Render the atlas volume with a CONTINUOUS colormap: quantize values over [range] into u8 bins
  // 1..255 (value 0 / non-finite → bin 0, transparent) and apply a 256-entry ramp LUT via the
  // discrete label shader (bin 0 discarded). The SAME quantization + LUT feed the surface
  // (setAtlasSurfaceContinuous), so the slices and the 3D mesh stay pixel-consistent.
  setAtlasContinuous(cmapLut: ArrayLike<number>, range: { min: number; max: number }, clip?: { lo: number | null; hi: number | null }): void {
    if (!this.#atlasVol || !this.#atlasRaw) return
    let quant = quantizeScalarToBins(this.#atlasRaw.img, range.min, range.max)
    // Value clip: drop voxels outside [lo, hi] to the transparent background bin (0).
    if (clip && (clip.lo !== null || clip.hi !== null)) quant = maskSurfaceBinsByValue(quant, this.#atlasRaw.img, clip.lo, clip.hi)
    const vol = this.#atlasVol
    vol.img = Uint8Array.from(quant)
    // Bins are literal label IDs. Keep source calibration and datatype for the report.
    vol.hdr = { ...vol.hdr, datatypeCode: NiiDataType.DT_UINT8, numBitsPerVoxel: 8, scl_slope: 1, scl_inter: 0 }
    vol.colormapLabel = surfaceLutFromColormap(cmapLut)
    vol.isDirty = true
    void this.slices.updateGLVolume()
  }

  setAtlasOpacity(opacity: number): void {
    if (this.#atlasVol) void this.slices.setVolume(this.slices.volumes.indexOf(this.#atlasVol), { opacity })
  }

  removeAtlas(): void {
    if (this.#atlasVol) {
      void this.slices.removeVolume(this.slices.volumes.indexOf(this.#atlasVol))
      this.#atlasVol = null
      this.#atlasRaw = null
      this.#restoreCrosshair()
    }
    this.#urls.atlas = null
    this.#urls.atlasName = null
  }

  // ---- functional overlay (retinotopy/somatotopy 4D volume with F-threshold masking) ----
  #funcVol: NVImage | null = null
  #funcMeta: { frameSize: number; frames: number; slope: number; inter: number; originals: Map<number, Float32Array> } | null = null
  #funcSampler: NVImage | null = null // unmasked copy for the report + visual field

  async loadFunctional(url: string, colormap: string, opacity: number, current: () => boolean): Promise<number> {
    const vol = await this.#addVolume({ url: this.#client.dataUrl(url), colormap, opacity }, current)
    if (!vol?.img) return 0
    if (this.#funcVol) void this.slices.removeVolume(this.slices.volumes.indexOf(this.#funcVol))
    this.#funcVol = vol
    this.#urls.functional = url
    const { nVox3D: frameSize, nFrame4D: frames = 1, hdr } = vol
    const { scl_slope: slope, scl_inter: inter } = hdr
    this.#funcMeta = { frameSize, frames, slope, inter, originals: new Map() }
    // Sample pristine voxels after applyFunctional masks the displayed frame in place.
    this.#funcSampler = { ...vol, img: vol.img.slice() }
    this.#restoreCrosshair()
    return frames
  }

  removeFunctional(): void {
    if (!this.#funcVol) return
    void this.slices.removeVolume(this.slices.volumes.indexOf(this.#funcVol))
    this.#funcVol = null
    this.#funcMeta = null
    this.#funcSampler = null
    this.#urls.functional = null
    this.#restoreCrosshair()
  }

  setFunctionalOpacity(opacity: number): void {
    if (this.#funcVol) void this.slices.setVolume(this.slices.volumes.indexOf(this.#funcVol), { opacity })
  }

  // Scaled voxel values of one 4D frame (copy) — for computing the F-threshold slider bounds.
  scaledFrame(frameIndex: number): Float32Array {
    const meta = this.#funcMeta
    if (!meta || !this.#funcVol?.img) return new Float32Array()
    const { frameSize, slope, inter } = meta
    const img = this.#funcVol.img
    const start = frameIndex * frameSize
    const out = new Float32Array(frameSize)
    for (let i = 0; i < frameSize; i++) out[i] = img[start + i] * slope + inter
    return out
  }

  // Display `valueFrame`, masked by `fFrame` >= threshold and by the [clipLow, clipHigh] value
  // window (either bound null = unbounded) — failing voxels get a sentinel BELOW calMin → the
  // transparent index-0 of the LUT (hidden). SURVIVING voxels are remapped for DISPLAY: the window
  // [displayMin, displayMax] maps onto the colormap's opaque range so narrowing it only changes
  // contrast (voxels never disappear). calMin/calMax stay FIXED at the map's natural range.
  applyFunctional(valueFrame: number, fFrame: number | null, threshold: number, colormap: string, opacity: number, calMin: number, calMax: number, displayMin: number, displayMax: number, clipLow: number | null = null, clipHigh: number | null = null): void {
    const meta = this.#funcMeta
    const vol = this.#funcVol
    if (!meta || !vol?.img) return
    const { frameSize, slope, inter, originals } = meta
    const img = vol.img
    const toRaw = (scaled: number): number => (scaled - inter) / slope
    const rawSentinel = toRaw(calMin - 1000) // scaled sentinel below calMin → transparent index-0
    const vStart = valueFrame * frameSize
    if (!originals.has(valueFrame)) originals.set(valueFrame, Float32Array.from(img.subarray(vStart, vStart + frameSize)))
    const original = originals.get(valueFrame) as Float32Array
    const hasF = fFrame != null
    const fStart = hasF ? (fFrame as number) * frameSize : 0
    for (let i = 0; i < frameSize; i++) {
      const val = original[i] * slope + inter // scaled original value (for masking + display remap)
      let pass = Number.isFinite(val)
      if (pass && hasF) {
        const f = img[fStart + i] * slope + inter
        pass = Number.isFinite(f) && f >= threshold
      }
      if (pass && (clipLow !== null || clipHigh !== null)) {
        pass = (clipLow === null || val >= clipLow) && (clipHigh === null || val <= clipHigh)
      }
      img[vStart + i] = pass ? toRaw(mapFunctionalDisplay(val, displayMin, displayMax, calMin, calMax)) : rawSentinel
    }
    vol.isDirty = true
    void this.slices.setVolume(this.slices.volumes.indexOf(vol), { colormap, calMin, calMax, frame4D: valueFrame, opacity })
  }

  functionCrosshairVox(): [number, number, number] | null {
    if (!this.#funcVol) return null
    const v = this.slices.mm2vox(this.slices.getCrosshairPos(), this.slices.volumes.indexOf(this.#funcVol))
    return v && [Math.round(v[0]), Math.round(v[1]), Math.round(v[2])]
  }

  baseVox(mm: [number, number, number]): [number, number, number] | null {
    const v = this.#baseVol && this.slices.mm2vox(mm)
    return v && [Math.round(v[0]), Math.round(v[1]), Math.round(v[2])]
  }

  voxToWorld(ijk: [number, number, number]): [number, number, number] | null {
    return this.#baseVol && this.slices.vox2mm(ijk)
  }

  sampleFunctionFrame(vox: [number, number, number], frame: number): number {
    return this.#funcSampler ? getVoxelValue(this.#funcSampler, ...vox, frame) : NaN
  }

  functionDims(): [number, number, number] | null {
    const d = this.#funcSampler?.dimsRAS
    return d ? [d[1], d[2], d[3]] : null
  }

  // Sampling-only atlas volumes for the multi-level Atlas report (loaded but NOT displayed).
  #reportVols = new Map<string, NVImage>()
  // Whether each report volume is a continuous float map (report the raw value) vs an integer
  // parcellation (report a rounded label id). Same "any non-integer voxel" rule the display path
  // uses in #prepareAtlasLabelState.
  #reportContinuous = new Map<string, boolean>()

  async loadReportVolume(key: string, url: string): Promise<void> {
    const vol = await this.#reference.addVolume({ url: this.#client.dataUrl(url) })
    if (!vol) return
    this.#reportVols.set(key, vol)
    this.#urls.report.set(key, url)
    this.#reportContinuous.set(key, this.#imgHasNonInteger(vol))
  }

  clearReportVolumes(): void {
    void this.#reference.loadVolumes([]) // unlike removeAllVolumes, also cancels pending additions
    this.#reportVols.clear()
    this.#urls.report.clear()
    this.#reportContinuous.clear()
  }

  // True if any finite voxel is non-integer — i.e. the volume is a continuous scalar map rather
  // than an integer label parcellation. Mirrors the display-path classification.
  #imgHasNonInteger(vol: NVImage): boolean {
    const img = vol.img
    if (!img) return false
    for (let i = 0; i < img.length; i++) {
      const x = img[i]
      if (Number.isFinite(x) && !Number.isInteger(x)) return true
    }
    return false
  }

  #sampleVolume(vol: NVImage): number | null {
    const vox = this.#reference.mm2vox(this.#selectedMm ?? this.slices.getCrosshairPos(), this.#reference.volumes.indexOf(vol))
    return vox && getVoxelValue(vol, Math.round(vox[0]), Math.round(vox[1]), Math.round(vox[2]))
  }

  sampleReportVolume(key: string): number | null {
    const vol = this.#reportVols.get(key)
    return vol ? this.#sampleVolume(vol) : null
  }

  // Whether a report atlas is a continuous float map (report its value) vs an integer parcellation.
  reportVolumeContinuous(key: string): boolean {
    return this.#reportContinuous.get(key) ?? false
  }

  // Descriptive inventory of everything currently loaded, for the HTML report: each asset's role,
  // the URL it came from, and its raw NIfTI header (volumes) or geometry arrays (surfaces).
  // Deliberately returns RAW headers rather than formatted ones — report/header.ts owns the
  // formatting so it stays pure and unit-testable, and this stays a plain read of existing state.
  loadedAssets(): LoadedAsset[] {
    const out: LoadedAsset[] = []
    const vol = (role: string, image: Pick<NVImage, 'hdr'> | null, url: string | null): void => {
      if (image) out.push({ role, url, hdr: image.hdr, mesh: null })
    }
    vol('base volume', this.#baseVol, this.#urls.base)
    vol(this.#urls.atlasName ? `atlas overlay: ${this.#urls.atlasName}` : 'atlas overlay', this.#atlasRaw ?? this.#atlasVol, this.#urls.atlas)
    // The unmasked clone is the one the report samples, so it is the one worth describing.
    vol('functional map', this.#funcSampler, this.#urls.functional)
    for (const [key, image] of this.#reportVols) vol(`atlas (sampled): ${key}`, image, this.#urls.report.get(key) ?? null)
    const hemi = ['left', 'right'] as const
    this.#displayMeshes.forEach((mesh, i) => {
      if (!mesh) return
      const url = i === 0 ? this.#urls.surface?.left : this.#urls.surface?.right
      out.push({ role: `surface (${hemi[i] ?? i})`, url: url ?? null, hdr: null, mesh: { pts: mesh.positions, tris: mesh.indices } })
    })
    // Morphology shading sources are per-hemisphere .shape.gii layers on the display mesh; they
    // carry no separate geometry, so they are listed by URL alone.
    for (const [metric, pair] of Object.entries(this.#morphPairs)) {
      if (!pair) continue
      out.push({ role: `morphometry: ${metric} (left)`, url: pair.left, hdr: null, mesh: null })
      out.push({ role: `morphometry: ${metric} (right)`, url: pair.right, hdr: null, mesh: null })
    }
    // Same shape as the morphometry entries: per-hemisphere .shape.gii layers with no geometry of
    // their own. Listed so the report can name the change map it is showing.
    if (this.#urls.change) {
      const name = this.#urls.changeName ?? 'change'
      out.push({ role: `longitudinal: ${name} (left)`, url: this.#urls.change.left, hdr: null, mesh: null })
      out.push({ role: `longitudinal: ${name} (right)`, url: this.#urls.change.right, hdr: null, mesh: null })
    }
    return out
  }

  // Montage layouts: how the 3 slice planes arrange within the slice instance. The surface pane
  // is positioned alongside them by the dashboard CSS (grid = surface fills the empty 4th
  // quadrant; row/column = surface on top).
  setLayout(layout: Layout): void {
    this.slices.sliceType = SLICE_TYPE.MULTIPLANAR
    const type = layout === 'grid' ? MULTIPLANAR_TYPE.GRID : layout === 'row' ? MULTIPLANAR_TYPE.ROW : MULTIPLANAR_TYPE.COLUMN
    this.slices.multiplanarType = type
  }

  // ---- surfaces ----
  // Load the reference surface (typically pial) in WORLD space — used only to map the volume
  // crosshair to a vertex index. Not added to the render scene (won't affect framing).
  async setReference(pair: SurfacePairUrls | null): Promise<void> {
    this.#adjacency = []
    const url = (path: string) => ({ url: this.#client.dataUrl(path) })
    await this.#reference.loadMeshes(pair ? [url(pair.left), url(pair.right)] : [])
    const [left, right] = this.#reference.meshes
    // Vertex adjacency for the constrained drag walk. Built once per subject from the reference
    // triangles; shared topology means it stays valid across every display-surface swap.
    this.#adjacency = [this.#buildAdjacency(left), this.#buildAdjacency(right)]
  }

  // Build a CSR vertex-adjacency graph from a mesh's triangle list. One pass counts each vertex's
  // (over-counted) degree, a prefix sum lays out the offsets, and a second pass fills both directions
  // of every triangle edge. Duplicate directed edges from shared triangles are harmless — the walk's
  // generation-stamped visited array dedups traversal. Returns null if the mesh has no usable tris.
  #buildAdjacency(mesh: NVMesh | undefined): VertexAdjacency | null {
    const tris = mesh?.indices
    const pts = mesh?.positions
    if (!tris || tris.length < 3 || !pts) return null
    const nVerts = pts.length / 3
    const degree = new Uint32Array(nVerts)
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t]
      const b = tris[t + 1]
      const c = tris[t + 2]
      degree[a] += 2
      degree[b] += 2
      degree[c] += 2
    }
    const offsets = new Uint32Array(nVerts + 1)
    for (let v = 0; v < nVerts; v++) offsets[v + 1] = offsets[v] + degree[v]
    const neighbors = new Uint32Array(offsets[nVerts])
    const cursor = offsets.slice(0, nVerts) // running write position per vertex
    const addEdge = (from: number, to: number): void => {
      neighbors[cursor[from]++] = to
    }
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t]
      const b = tris[t + 1]
      const c = tris[t + 2]
      addEdge(a, b)
      addEdge(a, c)
      addEdge(b, a)
      addEdge(b, c)
      addEdge(c, a)
      addEdge(c, b)
    }
    return { offsets, neighbors, visited: new Int32Array(nVerts) }
  }

  // Atlas and value overlays are mutually exclusive. Keep layer identities across async loads,
  // since removing a superseded layer shifts the indices on each hemisphere independently.
  #overlay: SurfaceLayer | null = null

  #removeLayer(mesh: NVMesh, layer: NVMeshLayer): void {
    const index = this.render.meshes.indexOf(mesh)
    if (index >= 0) void this.render.removeMeshLayer(index, mesh.layers.indexOf(layer))
  }

  #clearOverlay(): void {
    this.#overlay?.layers.forEach((layer, h) => this.#removeLayer(this.#displayMeshes[h], layer))
    this.#overlay = null
  }

  async #loadOverlay(kind: SurfaceLayer['kind'], key: string, pair: SurfacePairUrls): Promise<SurfaceLayer | null> {
    if (this.#displayMeshes.length < 2) return null
    if (this.#overlay?.kind !== kind || this.#overlay.key !== key) {
      this.#clearOverlay()
      const urls = [pair.left, pair.right]
      const layers: NVMeshLayer[] = []
      const raw: Float32Array[] = []
      const loaded = Promise.all(this.#displayMeshes.map(async (mesh, h) => {
        const layer = await this.render.addMeshLayer(this.render.meshes.indexOf(mesh), {
          url: this.#client.dataUrl(urls[h]), opacity: 0, isColorbarVisible: false,
        })
        if (!layer) return
        if (this.#overlay?.layers !== layers) return this.#removeLayer(mesh, layer)
        layers[h] = layer
        raw[h] = layer.values
      }))
      this.#overlay = { kind, key, loaded, layers, raw }
    }
    const overlay = this.#overlay
    try {
      await overlay.loaded
    } catch (error) {
      if (overlay === this.#overlay) this.#clearOverlay()
      throw error
    }
    return overlay === this.#overlay ? overlay : null
  }

  async #setLayer(overlay: SurfaceLayer, options: Partial<NVMeshLayer>, values?: Float32Array[]): Promise<void> {
    if (overlay !== this.#overlay) return
    await Promise.all(overlay.layers.map((layer, h) => {
      const mesh = this.#displayMeshes[h]
      return this.render.setMeshLayerProperty(this.render.meshes.indexOf(mesh), mesh.layers.indexOf(layer), values ? { ...options, values: values[h] } : options)
    }))
  }

  // ---- morphology shading (curvature binary/continuous · sulc · thickness) ----
  // Four categorical/continuous mesh layers are loaded per hemisphere (v1.2.25 model): binary
  // curvature (FreeSurfer sign LUT), continuous curvature (gray), sulc (blue2red), thickness
  // (viridis). Switching the displayed metric only toggles layer opacities — no reload. The
  // morphology layers occupy the LOW indices; the shared overlay layer sits above.
  #morphPairs: MorphologyShapePairs = {}
  #morphDisplay: MorphologyDisplay | null = null
  #morphIndex: Partial<Record<string, number>> = {} // layer key -> layer index (same on both hemis)

  // Active colormap for a continuous morphology layer: the display override, else the shared
  // per-metric default. Binary curvature always keeps its dedicated 2-tone LUT (not overridable).
  #morphColormap(metric: MorphologyMetric): string {
    return this.#morphDisplay?.colormaps?.[metric] ?? MORPH_DEFAULT_COLORMAP[metric]
  }

  #morphSpecs(): Array<{ key: string; metric: MorphologyMetric; pair: SurfacePairUrls; colormap: string }> {
    const specs: Array<{ key: string; metric: MorphologyMetric; pair: SurfacePairUrls; colormap: string }> = []
    if (this.#morphPairs.curvature) {
      specs.push({ key: 'curvatureBinary', metric: 'curvature', pair: this.#morphPairs.curvature, colormap: 'brainana_curvature' })
      specs.push({ key: 'curvatureContinuous', metric: 'curvature', pair: this.#morphPairs.curvature, colormap: this.#morphColormap('curvature') })
    }
    if (this.#morphPairs.sulc) specs.push({ key: 'sulc', metric: 'sulc', pair: this.#morphPairs.sulc, colormap: this.#morphColormap('sulc') })
    if (this.#morphPairs.thickness) specs.push({ key: 'thickness', metric: 'thickness', pair: this.#morphPairs.thickness, colormap: this.#morphColormap('thickness') })
    return specs
  }

  #morphLayerVisible(key: string): boolean {
    const d = this.#morphDisplay
    if (!d || d.metric === 'none') return false
    if (key === 'curvatureBinary') return d.metric === 'curvature' && d.curvatureStyle === 'binary'
    if (key === 'curvatureContinuous') return d.metric === 'curvature' && d.curvatureStyle === 'continuous'
    return d.metric === key
  }

  // cal range for a morphology layer: binary curvature is forced to ±1; the rest come from the
  // display's per-metric range.
  #morphLayerCal(key: string, metric: MorphologyMetric): { min: number; max: number } {
    if (key === 'curvatureBinary') return { min: -1, max: 1 }
    const r = this.#morphDisplay?.ranges[metric]
    return r ? { min: r.min, max: r.max } : { min: -1, max: 1 }
  }

  async setSurface(pair: SurfacePairUrls | null, morphology: MorphologyShapePairs | null, display: MorphologyDisplay | null = null): Promise<void> {
    this.#overlay = null
    this.#displayMeshes = []
    this.#urls.surface = pair
    this.#morphPairs = (pair && morphology) ?? {}
    if (!pair) {
      await this.render.loadMeshes([]) // unlike removeAllMeshes, also cancels a pending load
      return
    }
    this.#morphDisplay = display
    this.#morphIndex = {}
    const u = (url: string) => this.#client.dataUrl(url)
    const specs = this.#morphSpecs()
    specs.forEach((s, i) => (this.#morphIndex[s.key] = i))
    const layersFor = (hemi: 'left' | 'right'): MeshLayerFromUrlOptions[] => specs.map((s) => {
      const cal = this.#morphLayerCal(s.key, s.metric)
      return {
        url: u(s.pair[hemi]), colormap: s.colormap, opacity: this.#morphLayerVisible(s.key) ? 1 : 0,
        calMin: cal.min, calMax: cal.max, isTransparentBelowCalMin: false, isColorbarVisible: false,
        colormapType: COLORMAP_TYPE.MIN_TO_MAX,
      }
    })
    await this.render.loadMeshes([
      { url: u(pair.left), rgba255: [172, 172, 172, 255], layers: layersFor('left') },
      { url: u(pair.right), rgba255: [172, 172, 172, 255], layers: layersFor('right') },
    ])
    // Identify the two just-loaded hemisphere meshes (exclude the marker).
    this.#displayMeshes = this.render.meshes.filter((m) => m.name !== 'selected-location').slice(-2)

    // Apply the initial clip (value masking) now that per-vertex values are loaded.
    // Read the current display: the panel can change it while the meshes load.
    if (this.#morphDisplay) this.applyMorphologyDisplay(this.#morphDisplay)
  }

  #morphOriginals = new WeakMap<NVMeshLayer, Float32Array>()

  // Live-switch the morphology shading: toggle layer opacities (only the active metric/style is
  // visible) and update cal ranges. No mesh reload.
  applyMorphologyDisplay(display: MorphologyDisplay): void {
    this.#morphDisplay = display
    if (this.#displayMeshes.length < 2) return
    for (const spec of this.#morphSpecs()) {
      const idx = this.#morphIndex[spec.key]
      if (idx == null) continue
      const cal = this.#morphLayerCal(spec.key, spec.metric)
      const visible = this.#morphLayerVisible(spec.key)
      const clip = display.clip
      const clipActive = spec.key !== 'curvatureBinary' && !!clip && (clip.lo != null || clip.hi != null)
      const lo = clip?.lo ?? -Infinity
      const hi = clip?.hi ?? Infinity
      for (const mesh of this.#displayMeshes) {
        const layer = mesh.layers[idx]
        if (!layer || (!visible && !layer.opacity)) continue
        let values = layer.values
        // Two-sided clip (only for visible continuous layers): mask out-of-[lo,hi] vertices to NaN,
        // which the mesh colouring loop renders transparent — decoupled from the display cal range.
        if (visible) {
          const orig = this.#morphOriginals.get(layer) ?? layer.values
          if (clipActive) {
            this.#morphOriginals.set(layer, orig)
            const masked = Float32Array.from(orig)
            for (let i = 0; i < masked.length; i++) {
              const v = orig[i]
              if (v < lo || v > hi) masked[i] = NaN
            }
            values = masked
          } else values = orig
        }
        void this.render.setMeshLayerProperty(this.render.meshes.indexOf(mesh), idx, {
          values, opacity: visible ? 1 : 0, calMin: cal.min, calMax: cal.max, colormap: spec.colormap,
        })
      }
    }
  }

  async setSurfaceOverlay(pair: SurfaceOverlay | null, opacity: () => number): Promise<void> {
    if (!pair) {
      if (this.#overlay?.kind === 'atlas') this.#clearOverlay()
      return
    }
    const overlay = await this.#loadOverlay('atlas', `${pair.left}|${pair.right}`, pair)
    if (overlay) await this.#setLayer(overlay, { colormapLabel: makeLabelLut(pair.table), opacity: opacity() }, overlay.raw)
  }

  async setAtlasSurfaceContinuous(pair: SurfacePairUrls, cmapLut: ArrayLike<number>, range: { min: number; max: number }, opacity: () => number, clip?: { lo: number | null; hi: number | null }): Promise<void> {
    const overlay = await this.#loadOverlay('atlas', `${pair.left}|${pair.right}`, pair)
    if (!overlay) return
    const bins = overlay.raw.map((raw) => {
      const values = quantizeScalarToBins(raw, range.min, range.max)
      return clip && (clip.lo !== null || clip.hi !== null) ? maskSurfaceBinsByValue(values, raw, clip.lo, clip.hi) : values
    })
    await this.#setLayer(overlay, { colormapLabel: surfaceLutFromColormap(cmapLut), opacity: opacity() }, bins)
  }

  setSurfaceOverlayOpacity(opacity: number): void {
    if (this.#overlay?.kind === 'atlas') void this.#setLayer(this.#overlay, { opacity })
  }

  // Longitudinal and functional maps share the same surface layer.
  async setChangeSurface(key: string, pair: SurfacePairUrls, leftBins: Float32Array, rightBins: Float32Array, lut: Uint8ClampedArray, opacity: number): Promise<void> {
    this.#urls.change = pair
    this.#urls.changeName = key
    await this.setFunctionSurface(`long:${key}`, pair, leftBins, rightBins, lut, opacity)
  }

  clearChangeSurface(): void {
    this.#urls.change = null
    this.#urls.changeName = null
    this.clearSurfaceFunctionLayers()
  }

  // Show the function-on-surface layer: load once for `key`, then swap in the F-masked bins and
  // apply the 256-entry LUT + opacity. `key` distinguishes retinotopy/somatotopy so switching
  // between them reloads the correct .func.gii; a threshold/brightness change keeps the same key
  // and only mutates values.
  async setFunctionSurface(key: string, pair: SurfacePairUrls, leftBins: Float32Array, rightBins: Float32Array, lut: Uint8ClampedArray, opacity: number): Promise<void> {
    const overlay = await this.#loadOverlay('function', key, pair)
    if (!overlay) return
    await this.#setLayer(overlay, {
      colormapLabel: { lut, min: 0, max: 255 }, frame4D: 0, nFrame4D: 1, opacity,
    }, [leftBins, rightBins])
  }

  clearSurfaceFunctionLayers(): void {
    if (this.#overlay?.kind === 'function') this.#clearOverlay()
  }

  // Frame the displayed surface to fill the pane. The 3D projection is orthographic, so the mesh's
  // projected pixel size is LINEAR in scaleMultiplier: we project every visible vertex at the
  // current zoom, measure the fraction of the pane the mesh's screen bounds fill, then rescale in a
  // single pass to hit SURFACE_FIT_FRACTION. This is aspect-/monitor-independent (unlike a fixed
  // constant) and adapts to the current view orientation, so no per-view zoom factor is needed.
  #fitSurfaceToView(): void {
    const canvas = this.render.canvas
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return
    const visible = this.#displayMeshes.filter((m) => m.visible !== false)
    if (!visible.length) return
    const m = this.#renderMvp()
    if (!m) return
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const mesh of visible) {
      const pts = mesh.positions
      for (let v = 0; v < pts.length; v += 3) {
        const sp = this.#screenPoint([pts[v], pts[v + 1], pts[v + 2]], m.mvp, m.ltwh)
        if (!(sp[3] > 0)) continue // behind the camera
        if (sp[0] < minX) minX = sp[0]
        if (sp[0] > maxX) maxX = sp[0]
        if (sp[1] < minY) minY = sp[1]
        if (sp[1] > maxY) maxY = sp[1]
      }
    }
    const pw = maxX - minX // projected mesh bounds, device px
    const ph = maxY - minY
    if (!(pw > 0) || !(ph > 0)) return
    const binding = Math.max(pw / canvas.width, ph / canvas.height) // fraction of limiting pane edge filled
    if (!(binding > 0)) return
    const cur = this.render.scaleMultiplier || 1
    const next = Math.min(SURFACE_SCALE_MAX, Math.max(SURFACE_SCALE_MIN, (cur * SURFACE_FIT_FRACTION) / binding))
    this.render.scaleMultiplier = next
  }

  fitSurface(): void {
    // Allow ResizeObserver to resize the canvas, then read the freshly drawn tile matrix.
    this.render.drawScene()
    requestAnimationFrame(() => requestAnimationFrame(() => this.#fitSurfaceToView()))
  }

  getCamera(): { azimuth: number; elevation: number; scale: number } {
    const { azimuth, elevation, scaleMultiplier } = this.render
    return { azimuth, elevation, scale: scaleMultiplier }
  }

  setCamera(cam: { azimuth: number; elevation: number; scale: number }): void {
    this.render.scaleMultiplier = cam.scale
    this.render.azimuth = cam.azimuth
    this.render.elevation = cam.elevation
  }

  // Closest reference vertex in world space.
  nearestNode(mm: [number, number, number]): SurfaceNode | null {
    if (this.#reference.meshes.length < 2) return null
    let best: SurfaceNode | null = null
    let bestDist = Infinity
    for (let hemi = 0 as 0 | 1; hemi <= 1; hemi = (hemi + 1) as 0 | 1) {
      const pts = this.#reference.meshes[hemi].positions
      for (let i = 0, v = 0; v < pts.length; i++, v += 3) {
        const dx = pts[v] - mm[0]
        const dy = pts[v + 1] - mm[1]
        const dz = pts[v + 2] - mm[2]
        const d = dx * dx + dy * dy + dz * dz
        if (d < bestDist) {
          bestDist = d
          best = { hemi, index: i }
        }
      }
    }
    return best
  }

  // World position of a node on the CURRENTLY displayed surface.
  nodeWorld(node: SurfaceNode): [number, number, number] | null {
    const mesh = this.#displayMeshes[node.hemi]
    if (!mesh) return null
    const v = node.index * 3
    return [mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]]
  }

  // World position of a node on the REFERENCE (volume-space) surface — for crosshair distance and marker drags.
  referenceVertexWorld(node: SurfaceNode): [number, number, number] | null {
    const mesh = this.#reference.meshes[node.hemi]
    if (!mesh) return null
    const v = node.index * 3
    return [mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]]
  }

  // Cheap outward normal at a node: direction from the hemisphere centroid to the vertex.
  // Good enough to orient/lift the marker off any of the display surfaces (all roughly convex
  // per hemisphere); the centroid is cached per mesh object (invalidated on surface reload).
  #centroidCache = new WeakMap<NVMesh, [number, number, number]>()
  #centroidOf(mesh: NVMesh): [number, number, number] {
    const cached = this.#centroidCache.get(mesh)
    if (cached) return cached
    const pts = mesh.positions
    let x = 0
    let y = 0
    let z = 0
    const n = pts.length / 3
    for (let v = 0; v < pts.length; v += 3) {
      x += pts[v]
      y += pts[v + 1]
      z += pts[v + 2]
    }
    const cen: [number, number, number] = [x / n, y / n, z / n]
    this.#centroidCache.set(mesh, cen)
    return cen
  }

  nodeWorldNormal(node: SurfaceNode): [number, number, number] | null {
    const mesh = this.#displayMeshes[node.hemi]
    if (!mesh) return null
    const v = node.index * 3
    const c = this.#centroidOf(mesh)
    const nx = mesh.positions[v] - c[0]
    const ny = mesh.positions[v + 1] - c[1]
    const nz = mesh.positions[v + 2] - c[2]
    const len = Math.hypot(nx, ny, nz)
    return len > 1e-6 ? [nx / len, ny / len, nz / len] : [0, 1, 0]
  }

  // ---- render-instance screen projection (for marker drag picking) ----
  #renderMvp() {
    const tile = this.render.getScreenTiles().find((t) => t.axCorSag === SLICE_TYPE.RENDER)
    if (!tile?.mvpMatrix || !tile.leftTopWidthHeight) return null
    return { mvp: tile.mvpMatrix, ltwh: tile.leftTopWidthHeight }
  }

  // Keep clip depth for front-surface picking. mmToRenderCanvas returns only x and y.
  #screenPoint([x, y, z]: [number, number, number], m: ArrayLike<number>, rect: number[]): number[] {
    const w = m[3] * x + m[7] * y + m[11] * z + m[15]
    const sx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w
    const sy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w
    const depth = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w
    return [rect[0] + (1 + sx) * 0.5 * rect[2], rect[1] + (1 - sy) * 0.5 * rect[3], depth, w]
  }

  // Project a world point to CLIENT (CSS-pixel) coordinates for the surface canvas.
  projectToScreen(world: [number, number, number], canvas: HTMLCanvasElement): { x: number; y: number; depth: number; w: number } | null {
    const m = this.#renderMvp()
    if (!m) return null
    const sp = this.#screenPoint(world, m.mvp, m.ltwh)
    const dpr = canvas.width / Math.max(1, canvas.clientWidth)
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + sp[0] / dpr, y: rect.top + sp[1] / dpr, depth: sp[2], w: sp[3] }
  }

  // Pick the displayed-surface vertex NEAREST the cursor on the visible (front-facing) sheet.
  // Use the render tile projection in top-left device pixels.
  //
  // We can't just take the frontmost vertex within a hit radius: on a folded cortical surface that
  // snaps to whichever gyral crown bulges most toward the camera, so the marker lands a few pixels
  // off from the cursor. Instead we split each (roughly convex) hemisphere into a near and far sheet
  // by projecting its centroid: a vertex is front-facing when it projects nearer the camera than the
  // centroid. Among front-facing vertices we take the one closest to the cursor in screen space —
  // that IS the point under the cursor. The centroid split reuses the convex-hemisphere assumption
  // this class already relies on for nodeWorldNormal.
  pickNodeAtScreen(clientX: number, clientY: number, canvas: HTMLCanvasElement): SurfaceNode | null {
    if (this.#displayMeshes.length < 2) return null
    const m = this.#renderMvp()
    if (!m) return null
    const dpr = canvas.width / Math.max(1, canvas.clientWidth)
    const rect = canvas.getBoundingClientRect()
    const px = (clientX - rect.left) * dpr
    const py = (clientY - rect.top) * dpr
    const R2 = (36 * dpr) * (36 * dpr)
    // Only ever consider vertices WITHIN the hit radius (d2 < R2). Two candidates are tracked, both
    // restricted to that radius so a drag never escapes to the far side of the surface:
    //   best  — the front-facing vertex NEAREST the cursor (the point actually under the cursor)
    //   front — the FRONTMOST (least-depth) vertex, always on the near sheet; used only when the
    //           front-facing test finds nothing (e.g. grazing the silhouette, where surface vertices
    //           sit right at the centroid depth). Never the nearest-of-any-depth — that could grab a
    //           back-hemisphere vertex, throwing the crosshair into the interior and hiding the pin.
    let best: SurfaceNode | null = null
    let bestDist = Infinity
    let front: SurfaceNode | null = null
    let frontDepth = Infinity
    for (let hemi = 0 as 0 | 1; hemi <= 1; hemi = (hemi + 1) as 0 | 1) {
      const mesh = this.#displayMeshes[hemi]
      if (!mesh || mesh.visible === false) continue
      // Depth of this hemisphere's centroid — the near/far divider for the convex sheet.
      const cenSp = this.#screenPoint(this.#centroidOf(mesh), m.mvp, m.ltwh)
      const cenDepth = cenSp[2]
      const pts = mesh.positions
      for (let i = 0, v = 0; v < pts.length; i++, v += 3) {
        const sp = this.#screenPoint([pts[v], pts[v + 1], pts[v + 2]], m.mvp, m.ltwh)
        if (!(sp[3] > 0)) continue // behind the camera
        const dx = sp[0] - px
        const dy = sp[1] - py
        const d2 = dx * dx + dy * dy
        if (d2 >= R2) continue // outside the hit radius — ignore entirely
        if (sp[2] < cenDepth && d2 < bestDist) {
          bestDist = d2
          best = { hemi, index: i }
        }
        if (sp[2] < frontDepth) {
          frontDepth = sp[2]
          front = { hemi, index: i }
        }
      }
    }
    // Nearest front-facing vertex under the cursor; else the frontmost vertex in range (still the near
    // sheet); else null — an off-surface drag leaves the marker where it was rather than jumping off.
    return best ?? front
  }

  // Constrained drag pick: from the marker's CURRENT vertex, walk along mesh edges to the vertex
  // nearest the cursor, staying on the same connected hemisphere. The lateral and medial walls are
  // edge-connected only the long way around the pole, so a bounded LOCAL walk can never cross the
  // (thin) cortical ribbon to the far wall — eliminating the "jump" a global screen pick suffers.
  // Returns null when the hemisphere has no adjacency, so the caller can fall back to pickNodeAtScreen.
  walkNode(fromNode: SurfaceNode, clientX: number, clientY: number, canvas: HTMLCanvasElement): SurfaceNode | null {
    const adj = this.#adjacency[fromNode.hemi]
    const mesh = this.#displayMeshes[fromNode.hemi]
    if (!adj || !mesh) return null
    const m = this.#renderMvp()
    if (!m) return null
    const dpr = canvas.width / Math.max(1, canvas.clientWidth)
    const rect = canvas.getBoundingClientRect()
    const px = (clientX - rect.left) * dpr
    const py = (clientY - rect.top) * dpr
    const pts = mesh.positions
    const { offsets, neighbors, visited } = adj
    const gen = ++this.#walkGen // stamp; visited entries equal to gen were seen this call
    // Screen-distance² from vertex i to the cursor (Infinity if the vertex is behind the camera).
    const dist2 = (i: number): number => {
      const v = i * 3
      const sp = this.#screenPoint([pts[v], pts[v + 1], pts[v + 2]], m.mvp, m.ltwh)
      if (!(sp[3] > 0)) return Infinity
      const dx = sp[0] - px
      const dy = sp[1] - py
      return dx * dx + dy * dy
    }
    // Bounded BFS. The hop + visited caps keep the walk a small patch — far short of the hop count
    // needed to wrap around the pole to the far wall — and ARRIVE2 stops early once we reach the
    // cursor. `best` is seeded with the current vertex, so a drag that can't improve stays put.
    const MAX_HOPS = 48
    const MAX_VISITS = 8000
    const ARRIVE2 = (4 * dpr) * (4 * dpr)
    let best = fromNode.index
    let bestD2 = dist2(fromNode.index)
    visited[fromNode.index] = gen
    let frontier: number[] = [fromNode.index]
    let visits = 1
    for (let hop = 0; hop < MAX_HOPS && frontier.length > 0 && visits < MAX_VISITS && bestD2 > ARRIVE2; hop++) {
      const next: number[] = []
      for (const u of frontier) {
        const end = offsets[u + 1]
        for (let e = offsets[u]; e < end; e++) {
          const w = neighbors[e]
          if (visited[w] === gen) continue
          visited[w] = gen
          visits++
          const d2 = dist2(w)
          if (d2 < bestD2) {
            bestD2 = d2
            best = w
          }
          next.push(w)
          if (visits >= MAX_VISITS) break
        }
        if (visits >= MAX_VISITS) break
      }
      frontier = next
    }
    return { hemi: fromNode.hemi, index: best }
  }

  // Move the crosshair to a world mm coordinate (slice instance) and re-emit, so the marker and
  // reports follow.
  moveCrosshairToWorld(mm: [number, number, number]): void {
    if (this.slices.volumes.length) return this.slices.setCrosshairPos(mm)
    // NiiVue emits no location for an empty scene, but a surface-only scan still has points.
    this.#selectedMm = mm
    this.#crosshairCb?.({ mm })
  }

  setView(name: 'lateral' | 'medial' | 'ventral' | 'dorsal' | 'anterior' | 'posterior', preferHemi: 0 | 1 = 0): void {
    const LEFT_SIDE = 270
    const RIGHT_SIDE = 90
    let az = 110
    let el = 0
    switch (name) {
      case 'lateral':
        az = preferHemi === 0 ? RIGHT_SIDE : LEFT_SIDE
        break
      case 'medial':
        az = preferHemi === 0 ? LEFT_SIDE : RIGHT_SIDE
        break
      case 'anterior':
        az = 180
        break
      case 'posterior':
        az = 0
        break
      case 'dorsal':
        az = 0
        el = 90
        break
      case 'ventral':
        az = 0
        el = -90
        break
    }
    this.render.azimuth = az
    this.render.elevation = el
    this.fitSurface()
  }

  setHemisphereVisible(hemi: 0 | 1, visible: boolean): void {
    const mesh = this.#displayMeshes[hemi]
    if (mesh) void this.render.setMesh(this.render.meshes.indexOf(mesh), { visible })
  }

  nudgeCrosshair(delta: [number, number, number]): void {
    if (!this.#baseVol) return
    const cur = this.slices.getCrosshairPos()
    this.moveCrosshairToWorld([cur[0] + delta[0], cur[1] + delta[1], cur[2] + delta[2]])
  }

  resize(): void {
    this.slices.drawScene()
    this.render.drawScene()
  }
}
