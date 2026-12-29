import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { NiiVue, SHOW_RENDER, SLICE_TYPE, createNiftiHeader, hdrToArrayBuffer } from '@niivue/niivue/webgl2'
import { MultiView } from '../apps/viewer/src/niivue/multiView.ts'

const slices = Promise.withResolvers()
const render = Promise.withResolvers()
const attach = mock.method(NiiVue.prototype, 'attachToCanvas', (canvas) => canvas.promise)
mock.method(NiiVue.prototype, 'drawScene', () => {})

const pending = MultiView.create(slices, render, { dataUrl: (url) => url })
slices.resolve()
await Promise.resolve()
assert.equal(attach.mock.callCount(), 2)
assert.equal(attach.mock.calls[0].this.showRender, SHOW_RENDER.AUTO)
assert.equal(attach.mock.calls[1].this.sliceType, SLICE_TYPE.MULTIPLANAR)
render.resolve()
const view = await pending
assert.equal(view.slices.showRender, SHOW_RENDER.NEVER)
assert.equal(view.slices.sliceType, SLICE_TYPE.MULTIPLANAR)
assert.equal(view.render.sliceType, SLICE_TYPE.RENDER)
assert.equal(view.render.is3DCrosshairVisible, false)
assert.ok(view.render.hasColormap('brainana_curvature'))
console.log('  ok - both canvases attach before the slice and surface settings diverge')

const hdr = createNiftiHeader([1, 1, 1], [1, 1, 1], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 16)
hdr.dims[0] = 4
hdr.dims[4] = 2
const file = new File([hdrToArrayBuffer(hdr), new Uint8Array(4), Float32Array.of(1, 11)], 'map.nii')
await view.setBaseVolume(file)
let selected = true
const loading = view.loadAtlasOverlay(file, () => 1, 'atlas', () => selected)
selected = false
view.removeAtlas()
await loading
assert.equal(view.slices.volumes.length, 1)
console.log('  ok - a late atlas cannot reappear after deselection')

await view.loadFunctional(file, 'brainana_eccentricity', 1, () => true)
view.applyFunctional(1, 0, 2, 'brainana_eccentricity', 1, 0, 20, 0, 20)
await view.slices.whenUpdatesSettle()
const overlay = view.slices.volumes[1]
assert.equal(overlay.frame4D, 1)
assert.ok(overlay.img[1] < 0)
assert.equal(view.sampleFunctionFrame([0, 0, 0], 1), 11)
console.log('  ok - thresholding a displayed frame preserves its unmasked report value')

// A 3-voxel, 1 mm grid centred on the origin, and a 5-voxel one that widens the scene bounds.
const cube = (n, name, value = 1) => {
  const h = createNiftiHeader([n, n, n], [1, 1, 1], [1, 0, 0, -(n >> 1), 0, 1, 0, -(n >> 1), 0, 0, 1, -(n >> 1), 0, 0, 0, 1], 16)
  return new File([hdrToArrayBuffer(h), new Uint8Array(4), new Float32Array(n ** 3).fill(value)], name)
}
const near = (actual, expected) => actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-4, `${actual} != ${expected}`))
view.removeFunctional()
await view.setBaseVolume(cube(3, 'small.nii'))
view.moveCrosshairToWorld([1, 0, -1])
await view.loadAtlasOverlay(cube(5, 'wide.nii'), () => 1, 'wide', () => true)
near(view.slices.getCrosshairPos(), [1, 0, -1])
view.removeAtlas()
near(view.slices.getCrosshairPos(), [1, 0, -1])
await view.setBaseVolume(cube(5, 'wide.nii'))
near(view.slices.getCrosshairPos(), [1, 0, -1])
console.log('  ok - the selected point survives changes to the scene bounds')

const first = view.loadReportVolume('ARM1', cube(3, 'a.nii', 4))
view.clearReportVolumes()
await Promise.all([first, view.loadReportVolume('ARM1', cube(3, 'b.nii', 9))])
assert.equal(view.sampleReportVolume('ARM1'), 9)
view.clearReportVolumes()
const late = view.loadReportVolume('ARM1', cube(3, 'a.nii', 4))
view.clearReportVolumes()
await late
assert.equal(view.sampleReportVolume('ARM1'), null)
console.log('  ok - a late report atlas cannot reach the next scan')

const lateBase = view.setBaseVolume(cube(3, 'late.nii'))
await view.setBaseVolume(null)
assert.equal(await lateBase, false)
assert.deepEqual(view.loadedAssets(), [])
assert.equal(view.slices.volumes.length, 0)
let emitted
view.onCrosshair(({ mm }) => (emitted = mm))
view.moveCrosshairToWorld([1, 2, 3])
assert.deepEqual(emitted, [1, 2, 3])
console.log('  ok - clearing the base volume cancels a pending one and leaves points selectable')
mock.restoreAll()
