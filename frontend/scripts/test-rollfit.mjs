// node scripts/test-rollfit.mjs - src/lib/rollfit.js must decide like the server (backend/app/labels/escpos.py
// orientation(), tests test_tall_label_with_rotate / test_wide_label_with_rotate): the print dialog's notes
// ("turned to fit", "prints upright", "too wide") describe what the printer really gets. Also stillCalibrated():
// which edits in Administration -> Printers keep the "calibrated" mark.
import assert from 'node:assert/strict'
import { orientation, rollFit, rollLayout, stillCalibrated, tilt } from '../src/lib/rollfit.js'

let failed = 0
const test = (name, fn) => {
  try {
    fn()
    console.log('ok   - ' + name)
  } catch (e) {
    failed++
    console.log('FAIL - ' + name + '\n' + (e.stack || e))
  }
}
const srp = (options = {}, kind = 'escpos_tcp') => ({ kind, dpi: 203, options: { paper_mm: 40, print_width_dots: 256, rotate: 0, auto_rotate: true, ...options } })
const tpl = (w, h) => ({ width_mm: w, height_mm: h })

test('tilt', () => {
  assert.deepEqual([0, 90, 180, 270, 360, -90].map(tilt), [0, 90, 180, 90, 0, 90])
})

test('Item 32x40 (256 x 320 dots) with Rotate 0/90/180/270, auto-rotate on and off', () => {
  // [rotate, auto, expected total rotation (null = too wide)], the backend's table
  for (const [rotate, autoRotate, want] of [
    [0, true, 0], [90, true, 0], [180, true, 180], [270, true, 0],
    [0, false, 0], [90, false, null], [180, false, 180], [270, false, null],
  ]) {
    assert.equal(orientation(256, 320, { rotate, autoRotate, printable: 256 }), want, `rotate ${rotate}, auto ${autoRotate}`)
  }
})

test('Item 50x25 (400 x 200 dots): the turn it always had', () => {
  for (const [rotate, autoRotate, want] of [
    [0, true, 90], [90, true, 90], [180, true, 270], [270, true, 270],
    [0, false, null], [90, false, 90], [180, false, null], [270, false, 270],
  ]) {
    assert.equal(orientation(400, 200, { rotate, autoRotate, printable: 256 }), want, `rotate ${rotate}, auto ${autoRotate}`)
    assert.equal(orientation(400, 400, { rotate, autoRotate, printable: 256 }), null)
  }
})

test('rollLayout: what the print dialog says', () => {
  assert.deepEqual(rollLayout(tpl(32, 40), srp({ rotate: 90 })), { rotate: 90, printableMm: 32, paperMm: 40, fit: 'upright', rotation: 0 })
  assert.equal(rollFit(tpl(32, 40), srp({ rotate: 270 })), 'upright')
  assert.equal(rollFit(tpl(32, 40), srp({ rotate: 180 })), 'fits')
  assert.equal(rollFit(tpl(32, 20), srp()), 'fits')
  assert.deepEqual(rollLayout(tpl(50, 25), srp()), { rotate: 0, printableMm: 32, paperMm: 40, fit: 'turned', rotation: 90 })
  assert.equal(rollLayout(tpl(50, 25), srp({ rotate: 180 })).rotation, 270)
  assert.equal(rollFit(tpl(50, 25), srp({ rotate: 90 })), 'fits') // Rotate 90 already makes it fit
  const sideways = rollLayout(tpl(32, 40), srp({ rotate: 90, auto_rotate: false }))
  assert.equal(sideways.fit, 'too_wide')
  assert.equal(sideways.sideways, true) // only the printer's Rotate makes it too wide
  assert.equal(rollLayout(tpl(50, 25), srp({ auto_rotate: false })).sideways, false)
  assert.equal(rollFit(tpl(50, 50), srp()), 'too_wide')
  assert.equal(rollFit(tpl(50, 25), srp({}, 'escpos_sdk')), 'turned')
  assert.equal(rollFit(tpl(50, 25), { kind: 'zpl_tcp', options: {} }), null)
  assert.equal(rollFit(null, srp()), null)
  // 80 mm paper: 576-dot window
  assert.equal(rollFit(tpl(72, 30), srp({ paper_mm: 80, print_width_dots: 576 })), 'fits')
  assert.equal(rollLayout(tpl(72, 30), srp({ paper_mm: 80, print_width_dots: 576 })).printableMm, 72)
})

test('stillCalibrated: a fine-tune keeps the calibration, a new paper, print line or resolution does not', () => {
  const saved = { kind: 'escpos_tcp', dpi: 203, options: { paper_mm: 40, head_dots: 576, print_width_dots: 256, offset_x_dots: 154, calibrated: true } }
  const edit = (dpi, o) => ({ ...saved, dpi, options: { ...saved.options, ...o } })
  assert.equal(stillCalibrated(saved, edit(203, {})), true, 'nothing changed')
  assert.equal(stillCalibrated(saved, edit(203, { offset_x_dots: 162 })), true, '+1 mm')
  assert.equal(stillCalibrated(saved, edit(203, { offset_x_dots: 0 })), true, 'a typed offset')
  assert.equal(stillCalibrated(saved, edit(203, { print_width_dots: 240, offset_x_dots: 162 })), true, 'a narrower window')
  assert.equal(stillCalibrated(saved, edit(203, { cut: 'full', feed_mm: 2.5 })), true, 'cut settings')
  assert.equal(stillCalibrated(saved, edit(203, { paper_mm: 58 })), false, 'another paper width')
  assert.equal(stillCalibrated(saved, edit(203, { head_dots: 512 })), false, 'another print line')
  assert.equal(stillCalibrated(saved, edit(180, {})), false, 'another resolution')
  // the form clears calibrated when it puts the window back to a default (paper preset 58 -> 40, connection type)
  assert.equal(stillCalibrated(saved, edit(203, { offset_x_dots: 160, calibrated: false })), false, 'window reset by the form')
  assert.equal(stillCalibrated({ ...saved, options: { ...saved.options, calibrated: false } }, edit(203, {})), false, 'never calibrated')
  assert.equal(stillCalibrated(null, saved), false, 'a new printer')
  assert.equal(stillCalibrated(saved, edit('203', { paper_mm: '40', head_dots: '576' })), true, 'numbers as strings')
})

console.log(`rollfit: ${failed} failed`)
process.exit(failed ? 1 : 0)
