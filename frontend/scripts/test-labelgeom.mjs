// node scripts/test-labelgeom.mjs - the label editor's geometry (src/lib/labels/geom.js): element boxes per kind
// (as the server's labels/render.py element_box() computes them), snapping to the grid (0.5 mm, one dot at 203
// and 300 dpi, off) and to guides (the label's edges and center lines, the other elements' edges and centers,
// 1 mm with a mouse and 1.5 mm on touch), moving, resizing and nudging with clamping to the label, the elements
// the add buttons and the add-field dialog insert on 50x25 and 32x20 labels, the free spot, the transient keys,
// the undo stack (50 steps) and the chip names. No server, no browser.
import assert from 'node:assert/strict'
import {
  changeKey, clampStart, createHistory, duplicateElement, elementBox, elementName, fieldElement, fieldToken, freeSpot,
  guideLines, handlesOf, HISTORY_LIMIT, isShrinkNote, moveElement, newElement, nudgeElement, nudgeStep, outsideWarning, qrSizeFor,
  resizeElement, round3, sameBox, snapAxis, snapEdge, snapshotOf, snapStep, snapToGrid, stripElements,
} from '../src/lib/labels/geom.js'

let failed = 0
let passed = 0
const test = (name, fn) => {
  try {
    fn()
    passed++
    console.log('ok   - ' + name)
  } catch (e) {
    failed++
    console.log('FAIL - ' + name + '\n' + (e.stack || e))
  }
}
const near = (a, b, msg, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} != ${b}`)

// "Item 32x20 - 40 mm roll" (backend/app/labels/presets.py ITEM_32x20)
const ITEM_32x20 = [
  { type: 'qr', x: 0.6, y: 0.6, size: 14.6, data: '{{qr}}', ecc: 'M', quiet: 1 },
  { type: 'text', x: 15.6, y: 0.9, w: 16, h: 8.8, text: '{{name}}', size: 7, bold: true, max_lines: 3, min_size: 6 },
  { type: 'text', x: 15.6, y: 9.9, w: 16, h: 3.6, text: '{{code}}', size: 8.5, bold: true, font: 'mono', max_lines: 1 },
  { type: 'text', x: 15.6, y: 13.8, w: 16, h: 5.4, text: '{{ident.serial}}', size: 6, font: 'mono', max_lines: 2, min_size: 6 },
  { type: 'text', x: 0.6, y: 15.7, w: 14.6, h: 3.2, text: '{{type}}', size: 6, align: 'center', max_lines: 1, min_size: 6 },
]
const W = 32
const H = 20

test('element boxes per kind, with the renderer defaults and "to the edge" text', () => {
  assert.deepEqual(elementBox(ITEM_32x20[0], W, H), { x: 0.6, y: 0.6, w: 14.6, h: 14.6 }, 'QR: the size square')
  assert.deepEqual(elementBox({ type: 'qr', x: 1, y: 2 }, W, H), { x: 1, y: 2, w: 20, h: 20 }, 'QR without a size: 20 mm')
  assert.deepEqual(elementBox(ITEM_32x20[1], W, H), { x: 15.6, y: 0.9, w: 16, h: 8.8 }, 'text: its box')
  assert.deepEqual(elementBox({ type: 'text', x: 2, y: 5, w: 0, h: 0 }, W, H), { x: 2, y: 5, w: 30, h: 15 }, 'text w/h 0: to the edges')
  assert.deepEqual(elementBox({ type: 'text', x: 2, y: 5 }, W, H), { x: 2, y: 5, w: 30, h: 15 }, 'text without w/h: to the edges')
  assert.deepEqual(elementBox({ type: 'code128', x: 1, y: 1 }, W, H), { x: 1, y: 1, w: 30, h: 8 }, 'Code 128 defaults 30 x 8')
  assert.deepEqual(elementBox({ type: 'code128', x: 1, y: 1, w: 20, h: 5 }, W, H), { x: 1, y: 1, w: 20, h: 5 }, 'Code 128')
  assert.deepEqual(elementBox({ type: 'line', x: 0.6, y: 15.8, w: 30.8, h: 0 }, W, H), { x: 0.6, y: 15.8, w: 30.8, h: 0 }, 'line')
  assert.deepEqual(elementBox({ type: 'rect', x: 0.5, y: 0.5 }, W, H), { x: 0.5, y: 0.5, w: 10, h: 10 }, 'rect defaults 10 x 10')
  assert.deepEqual(elementBox({ type: 'text', x: '1.5', y: 'x', w: 3, h: 2 }, W, H), { x: 1.5, y: 0, w: 3, h: 2 }, 'numbers as strings; a bad value is 0')
  assert.ok(sameBox({ x: 1, y: 2, w: 3, h: 4 }, { x: 1.0004, y: 2, w: 3, h: 4 }), 'sameBox within a micrometer')
  assert.ok(!sameBox({ x: 1, y: 2, w: 3, h: 4 }, { x: 1.01, y: 2, w: 3, h: 4 }), 'sameBox: 10 µm apart differ')
})

test('outside warning (client geometry while dragging)', () => {
  assert.equal(outsideWarning({ x: 1, y: 1, w: 10, h: 5 }, W, H), '')
  assert.equal(outsideWarning({ x: 23.5, y: 1, w: 10, h: 5 }, W, H), 'Outside the label – 1.5 mm past the right edge')
  assert.equal(outsideWarning({ x: -0.5, y: 17, w: 10, h: 5 }, W, H), 'Outside the label – 0.5 mm past the left edge, 2 mm past the bottom edge')
})

test('grid snapping: 0.5 mm, one dot at 203 and 300 dpi, off', () => {
  assert.equal(snapStep('0.5'), 0.5)
  assert.equal(snapStep('dot', 203), 0.125, 'one dot at 203 dpi: 8 dots per mm (203.2 dpi), as rollfit counts them')
  near(snapStep('dot', 300), 0.0847, 'one dot at 300 dpi', 0.0001)
  assert.equal(snapStep('off'), 0)
  assert.equal(snapStep(undefined), 0.5, 'unknown setting: 0.5 mm')
  assert.equal(snapToGrid(15.84, 0.5), 16)
  assert.equal(snapToGrid(15.74, 0.5), 15.5)
  assert.equal(snapToGrid(0.6, snapStep('dot', 203)), 0.625, '0.6 mm -> the 5th dot at 203 dpi')
  assert.equal(snapToGrid(0.6, snapStep('dot', 300)), 0.593, '0.6 mm -> the 7th dot at 300 dpi (3 decimals)')
  assert.equal(snapToGrid(1.23456, 0), 1.235, 'off: only rounded to 3 decimals')
  assert.equal(round3(-0.0001), 0, 'never -0')
  assert.equal(nudgeStep('0.5'), 0.5, 'arrows: the snap step')
  near(nudgeStep('dot', 203), 0.125, 'arrows with 1 dot', 0.0002)
  assert.equal(nudgeStep('off'), 0.5, 'arrows while snapping is off: 0.5 mm')
  assert.equal(nudgeStep('dot', 203, true), 2, 'Shift+arrows: 2 mm')
})

test('guides: label edges and center lines, other elements\' edges and centers (not the moving one)', () => {
  const g = guideLines(ITEM_32x20, W, H, 4)
  for (const v of [0, 16, 32]) assert.ok(g.x.includes(v), `label x ${v}`)
  for (const v of [0, 10, 20]) assert.ok(g.y.includes(v), `label y ${v}`)
  for (const v of [0.6, 7.9, 15.2]) assert.ok(g.x.includes(v), `QR x ${v}`)
  for (const v of [15.6, 23.6, 31.6]) assert.ok(g.x.includes(v), `text x ${v}`)
  for (const v of [0.6, 7.9, 15.2]) assert.ok(g.y.includes(v), `QR y ${v}`)
  assert.ok(!g.y.includes(15.7) && !g.y.includes(18.9), 'the moving element is no guide for itself')
  assert.deepEqual([...g.x].sort((a, b) => a - b), g.x, 'sorted')
  assert.equal(new Set(g.x).size, g.x.length, 'no duplicates')
})

test('snapAxis: a guide within 1 mm (mouse) or 1.5 mm (touch) wins over the grid; else the grid', () => {
  const lines = [0, 15.2, 32]
  // a 5 mm box whose start is 0.8 mm from the QR's right edge (15.2): the guide catches it
  assert.deepEqual(snapAxis(16.0, 5, lines, { step: 0.5, tol: 1 }), { start: 15.2, guide: 15.2 })
  // 1.2 mm away: no guide with a mouse (the grid), the guide on touch
  assert.deepEqual(snapAxis(16.4, 5, lines, { step: 0.5, tol: 1 }), { start: 16.5, guide: null })
  assert.deepEqual(snapAxis(16.4, 5, lines, { step: 0.5, tol: 1.5 }), { start: 15.2, guide: 15.2 })
  // the end of the box on a line: 27.4 + 5 = 32.4 -> the right edge of the label
  assert.deepEqual(snapAxis(27.4, 5, lines, { step: 0.5, tol: 1 }), { start: 27, guide: 32 })
  // the center: 13.5 + 2.5 = 16 on the label's center line
  assert.deepEqual(snapAxis(13.4, 5, [16], { step: 0.5, tol: 1 }), { start: 13.5, guide: 16 })
  // the closest anchor wins
  assert.deepEqual(snapAxis(10.1, 5, [10, 15.3], { step: 0.5, tol: 1 }), { start: 10, guide: 10 })
  assert.deepEqual(snapAxis(10.25, 5, [10, 15.3], { step: 0, tol: 1 }), { start: 10.3, guide: 15.3 })
  // no guides, snapping off: unchanged (3 decimals)
  assert.deepEqual(snapAxis(10.12345, 5, [], { step: 0, tol: 1 }), { start: 10.123, guide: null })
  // snapEdge (resize handles)
  assert.deepEqual(snapEdge(15.9, [15.2], { step: 0.5, tol: 1 }), { value: 15.2, guide: 15.2 })
  assert.deepEqual(snapEdge(16.3, [15.2], { step: 0.5, tol: 1 }), { value: 16.5, guide: null })
  assert.deepEqual(snapEdge(16.3, [15.2], { step: 0.5, tol: 1.5 }), { value: 15.2, guide: 15.2 })
})

test('clamping: a box stays on the label; a box larger than the label covers it', () => {
  assert.equal(clampStart(-3, 5, 32), 0)
  assert.equal(clampStart(30, 5, 32), 27)
  assert.equal(clampStart(10, 5, 32), 10)
  assert.equal(clampStart(5, 40, 32), 0)
  assert.equal(clampStart(-20, 40, 32), -8)
})

test('moving: 5 mm to the right snaps to 0.5 mm; guides; clamped; "to the edge" text gets its size', () => {
  const opts = { W, H, elements: ITEM_32x20, index: 4, step: 0.5, tol: 1 }
  // the type text (0.6, 15.7, 14.6 x 3.2) 5 mm right: x 5.6 - no guide within 1 mm of 5.6, 12.9 or 20.2 -> grid 5.5
  let r = moveElement(ITEM_32x20[4], 5, 0, opts)
  assert.equal(r.el.x, 5.5, 'x snapped to 0.5 mm')
  assert.ok(Math.abs(r.el.x - (0.6 + 5)) <= 0.5, 'x grew by 5 ± 0.5')
  assert.equal(r.guides.x, null, 'no x guide')
  // y did not move, but its bottom edge (18.9) is 0.3 mm from the serial text's bottom edge (19.2): the guide wins
  assert.equal(r.el.y, 16, 'y: bottom edge on the guide 19.2')
  assert.equal(r.guides.y, 19.2)
  // 14.9 mm right: the left edge 15.5 is 0.1 mm from the name text's left edge (15.6), 0.3 from the QR's (15.2)
  r = moveElement(ITEM_32x20[4], 14.9, 0, opts)
  assert.equal(r.el.x, 15.6, 'the closest guide wins')
  assert.equal(r.guides.x, 15.6)
  // with touch (1.5 mm) a guide 1.2 mm away catches it; with a mouse (1 mm) the grid does
  const lone = [{ type: 'qr', x: 0.6, y: 0.6, size: 14.6 }, { type: 'rect', x: 20, y: 2, w: 5, h: 5 }]
  assert.equal(moveElement(lone[1], -3.6, 0, { W: 50, H: 30, elements: lone, index: 1, step: 0.5, tol: 1 }).el.x, 16.5)
  r = moveElement(lone[1], -3.6, 0, { W: 50, H: 30, elements: lone, index: 1, step: 0.5, tol: 1.5 })
  assert.equal(r.el.x, 15.2, 'touch: on the QR\'s right edge')
  assert.equal(r.guides.x, 15.2)
  // with snapping off and no guide near: exactly where it was dragged (3 decimals)
  r = moveElement({ type: 'rect', x: 2, y: 2, w: 3, h: 3 }, 3.33333, 4.44444, { W: 50, H: 25, elements: [], step: 0, tol: 1 })
  assert.deepEqual([r.el.x, r.el.y], [5.333, 6.444])
  // clamped at the right and bottom edges; the edges it touches are shown as guides
  r = moveElement({ type: 'rect', x: 2, y: 2, w: 10, h: 5 }, 40, 40, { W, H, elements: [], step: 0.5, tol: 1 })
  assert.deepEqual([r.el.x, r.el.y], [22, 15], 'kept on the label')
  assert.deepEqual(r.guides, { x: 32, y: 20 }, 'it touches the right and bottom edges')
  r = moveElement({ type: 'rect', x: 2, y: 2, w: 10, h: 5 }, -40, -40, { W, H, elements: [], step: 0.5, tol: 1, clamp: false })
  assert.deepEqual([r.el.x, r.el.y], [-38, -38], 'clamp off')
  // text "to the edge" (w/h 0) gets its size the first time it moves
  r = moveElement({ type: 'text', text: 'x', x: 10, y: 10, w: 0, h: 0 }, -5, -5, { W, H, elements: [], step: 0.5, tol: 0 })
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [5, 5, 22, 10], 'explicit w/h = the box it had')
  // the element itself is not changed
  assert.equal(ITEM_32x20[4].x, 0.6)
})

test('hold: an axis the pointer has not moved along keeps its value (no edge guide eats a margin)', () => {
  // the checkers' case: a text at y 16, h 3.4 on a 20 mm label (bottom 19.4, a 0.6 mm margin) dragged to the side
  const els = [{ type: 'qr', x: 0.6, y: 0.6, size: 14.6 }, { type: 'text', text: 'x', x: 0.6, y: 16, w: 8, h: 3.4 }]
  const opts = { W, H, elements: els, index: 1, step: 0.5, tol: 1 }
  let r = moveElement(els[1], 5, 0.1, opts)
  assert.equal(r.el.y, 16.6, 'without hold: the bottom edge snaps onto the label\'s edge (19.4 -> 20)')
  r = moveElement(els[1], 5, 0.1, { ...opts, hold: { x: false, y: true } })
  assert.equal(r.el.y, 16, 'held: y stays, the margin stays')
  assert.equal(r.el.x, 5.5, 'x follows the pointer, on the grid')
  assert.equal(r.guides.y, null, 'no y guide shown')
  r = moveElement(els[1], 5, 0.1, { ...opts, tol: 1.5, hold: { x: false, y: true } })
  assert.equal(r.el.y, 16, 'held with the touch tolerance too')
  // an off-grid value is not pulled onto the grid either
  r = moveElement({ ...els[1], y: 15.7 }, 5, 0, { ...opts, hold: { x: false, y: true } })
  assert.equal(r.el.y, 15.7)
  // both held: nothing moves; a held axis is still kept on the label
  r = moveElement(els[1], 0.2, 0.2, { ...opts, hold: { x: true, y: true } })
  assert.deepEqual([r.el.x, r.el.y], [0.6, 16])
  r = moveElement({ type: 'rect', x: 30, y: 2, w: 5, h: 5 }, 0, 3, { W, H, elements: [], step: 0.5, tol: 1, hold: { x: true, y: false } })
  assert.equal(r.el.x, 27, 'a held axis is still clamped to the label')
  // resizing: a corner moved to the side keeps its other edge
  r = resizeElement(els[1], 'se', 3, 0.1, opts)
  assert.equal(r.el.h, 4, 'without hold: the bottom edge snaps onto the label\'s edge')
  r = resizeElement(els[1], 'se', 3, 0.1, { ...opts, hold: { x: false, y: true } })
  assert.deepEqual([r.el.w, r.el.h], [10.9, 3.4], 'held: only the width changes (right edge 11.6 -> grid 11.5)')
  r = resizeElement(els[1], 'nw', 0.1, -2, { ...opts, hold: { x: true, y: false } })
  assert.deepEqual([r.el.x, r.el.w], [0.6, 8], 'held x: the left edge stays')
  assert.equal(r.el.y, 14, 'the top edge follows')
  // a diagonal line's end held on one axis
  r = resizeElement({ type: 'line', x: 2, y: 2, w: 10, h: 5 }, 'end', 2, 0.2, { W, H, elements: [], step: 0.5, tol: 1, hold: { x: false, y: true } })
  assert.deepEqual([r.el.w, r.el.h], [12, 5])
})

test('nudging: by the step, no snapping, kept on the label', () => {
  assert.deepEqual(nudgeElement({ type: 'rect', x: 1.3, y: 1, w: 4, h: 4 }, 0.5, 0, { W, H }).x, 1.8)
  assert.equal(nudgeElement({ type: 'rect', x: 27.9, y: 1, w: 4, h: 4 }, 2, 0, { W, H }).x, 28, 'stops at the right edge')
  assert.equal(nudgeElement({ type: 'rect', x: 0.2, y: 1, w: 4, h: 4 }, -0.5, 0, { W, H }).x, 0, 'stops at the left edge')
  let t = nudgeElement({ type: 'text', text: 'x', x: 4, y: 4, w: 0, h: 0 }, 0, -0.5, { W, H })
  assert.deepEqual([t.y, t.w, t.h], [3.5, 28, 16], '"to the edge" text gets explicit w/h first')
  t = nudgeElement({ type: 'text', text: 'x', x: 4, y: 4, w: 0, h: 0 }, 0, 0.5, { W, H })
  assert.equal(t.y, 4, 'it reaches the bottom edge: it cannot move down')
})

test('resizing: corners and edges snap and keep a minimum; the QR stays square; lines keep their direction', () => {
  // a 50 x 30 label without other elements: the guides are 0, 25, 50 (x) and 0, 15, 30 (y)
  const base = { W: 50, H: 30, elements: [], step: 0.5, tol: 1 }
  const box = { type: 'rect', x: 2, y: 2, w: 10, h: 6 }
  let r = resizeElement(box, 'se', 3.2, 1.1, base)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [2, 2, 13, 7], 'se: right edge 15.2 -> 15, bottom 9.1 -> 9')
  assert.deepEqual(r.guides, { x: null, y: null })
  r = resizeElement(box, 'nw', 1.1, -0.6, base)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [3, 1.5, 9, 6.5], 'nw: the left and top edges move (1.4 mm from the top edge: no guide)')
  r = resizeElement(box, 'nw', 1.1, -1.3, base)
  assert.deepEqual([r.el.y, r.el.h, r.guides.y], [0, 8, 0], 'nw: the top edge 0.7 mm from the label\'s top edge snaps to it')
  r = resizeElement(box, 'e', 50, 7, base)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [2, 2, 48, 6], 'e: only the right edge, kept on the label')
  assert.equal(r.guides.x, 50, 'it touches the right edge')
  r = resizeElement(box, 'w', 50, 0, base)
  assert.deepEqual([r.el.x, r.el.w], [11.5, 0.5], 'w past the right edge: a box keeps 0.5 mm')
  r = resizeElement({ type: 'text', text: 'x', x: 2, y: 2, w: 10, h: 4 }, 'n', 0, 30, base)
  assert.deepEqual([r.el.y, r.el.h], [5, 1], 'n: a text keeps 1 mm')
  r = resizeElement(box, 'e', 12.6, 0, base)
  assert.deepEqual([r.el.w, r.guides.x], [23, 25], 'e: 24.6 -> the label\'s center line 25 (0.4 mm)')
  // guides from other elements: the type text's right edge onto the name text's left edge (0.1 mm)
  r = resizeElement(ITEM_32x20[4], 'e', 0.5, 0, { W, H, elements: ITEM_32x20, index: 4, step: 0.5, tol: 1 })
  assert.equal(r.el.w, 15, '15.7 -> 15.6')
  assert.equal(r.guides.x, 15.6)
  // "to the edge" text gets explicit w/h
  r = resizeElement({ type: 'text', text: 'x', x: 30, y: 20, w: 0, h: 0 }, 's', 0, -2, base)
  assert.deepEqual([r.el.w, r.el.h], [20, 8], 'w explicit (20), h from the moved edge (28)')
  // the QR: one corner, square, clamped to the label
  const qr = { type: 'qr', x: 0.6, y: 0.6, size: 14.6 }
  r = resizeElement(qr, 'se', 2.3, 0.4, { W, H, elements: [qr], index: 0, step: 0.5, tol: 1 })
  assert.equal(r.el.size, 16.9, 'grows with the axis that moved more (2.3): the right edge 17.5 is on the grid')
  r = resizeElement(qr, 'se', 0.6, 0.4, { W, H, elements: [qr], index: 0, step: 0.5, tol: 1 })
  assert.deepEqual([r.el.size, r.guides.x], [15.4, 16], 'right edge 15.8 -> the center line 16 (0.2 mm)')
  r = resizeElement(qr, 'se', 30, 30, { W, H, elements: [qr], index: 0, step: 0.5, tol: 1 })
  assert.equal(r.el.size, 19.4, 'at most what fits: 20 - 0.6')
  assert.equal(r.guides.y, 20, 'it touches the bottom edge')
  r = resizeElement(qr, 'se', -30, -30, { W, H, elements: [qr], index: 0, step: 0.5, tol: 1 })
  assert.equal(r.el.size, 3, 'at least 3 mm')
  // a horizontal line: the ends move horizontally only; crossing ends swap; a minimum length
  const lbase = { W, H, elements: [], step: 0.5, tol: 1 }
  const line = { type: 'line', x: 0.6, y: 15.8, w: 30.8, h: 0, thickness: 0.3 }
  r = resizeElement(line, 'end', -10.3, 4, lbase)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [0.6, 15.8, 20.4, 0], 'end: 31.4 - 10.3 = 21.1 -> 21; y unchanged')
  r = resizeElement(line, 'start', 2, 3, lbase)
  assert.deepEqual([r.el.x, r.el.w, r.el.h], [2.5, 28.9, 0], 'start: 2.6 -> 2.5')
  r = resizeElement(line, 'start', 40, 0, lbase)
  assert.deepEqual([r.el.x, r.el.w, r.el.h], [31, 1, 0], 'the start dragged past the end: a 1 mm line at the right edge')
  r = resizeElement(line, 'end', -40, 0, lbase)
  assert.deepEqual([r.el.x, r.el.w], [0, 1], 'the end dragged past the start (to 0): the ends swap, 1 mm at least')
  r = resizeElement({ type: 'line', x: 10, y: 5, w: 10, h: 0 }, 'end', -15, 0, { W: 50, H: 30, elements: [], step: 0.5, tol: 1 })
  assert.deepEqual([r.el.x, r.el.w, r.el.h], [5, 5, 0], 'the end dragged 5 mm past the start: the line runs from 5 to 10')
  const vline = { type: 'line', x: 16, y: 1, w: 0, h: 10, thickness: 0.3 }
  r = resizeElement(vline, 'end', 5, 3.1, lbase)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [16, 1, 0, 13], 'a vertical line stays vertical')
  const diag = { type: 'line', x: 1, y: 1, w: 10, h: 5 }
  r = resizeElement(diag, 'start', 2, 2, lbase)
  assert.deepEqual([r.el.x, r.el.y, r.el.w, r.el.h], [3, 3, 8, 3], 'a diagonal line: the start moves, the end stays')
  assert.deepEqual(handlesOf(box), ['nw', 'ne', 'se', 'sw'])
  assert.equal(handlesOf(box, { edges: true }).length, 8)
  assert.deepEqual(handlesOf(qr, { edges: true }), ['se'])
  assert.deepEqual(handlesOf(line), ['start', 'end'])
})

test('new elements on 50x25 and 32x20 labels (sizes, free spot)', () => {
  // an empty 50 x 25 label: everything at the top left
  assert.deepEqual(newElement('text', { W: 50, H: 25 }), { type: 'text', text: 'Text', x: 0.6, y: 0.6, w: 48.8, h: 3.6, size: 7, max_lines: 1, min_size: 6 })
  assert.deepEqual(newElement('qr', { W: 50, H: 25 }), { type: 'qr', data: '{{qr}}', x: 0.6, y: 0.6, size: 14.6, ecc: 'M', quiet: 1 })
  assert.deepEqual(newElement('code128', { W: 50, H: 25 }), { type: 'code128', data: '{{code}}', x: 0.6, y: 0.6, w: 48.8, h: 5 })
  assert.deepEqual(newElement('line', { W: 50, H: 25 }), { type: 'line', x: 0.6, y: 0.6, w: 48.8, h: 0, thickness: 0.3 })
  assert.deepEqual(newElement('rect', { W: 50, H: 25 }), { type: 'rect', x: 0.5, y: 0.5, w: 49, h: 24, thickness: 0.3, fill: false })
  // the preset 32 x 20: its lowest element ends at 19.2 (the serial text 13.8 + 5.4): no room below -> (0.6, 0.6)
  assert.deepEqual(freeSpot(ITEM_32x20, W, H, 3.6), { x: 0.6, y: 0.6 })
  assert.deepEqual(newElement('text', { W, H, elements: ITEM_32x20 }), { type: 'text', text: 'Text', x: 0.6, y: 0.6, w: 30.8, h: 3.6, size: 7, max_lines: 1, min_size: 6 })
  assert.equal(newElement('qr', { W, H }).size, 14.6, '32 x 20: 14.6 mm')
  assert.equal(qrSizeFor(32, 12), 10.8, 'a 12 mm high label: 12 - 1.2')
  assert.equal(qrSizeFor(10, 20), 8.8, 'a 10 mm wide label: 10 - 1.2')
  assert.equal(qrSizeFor(5, 5), 3.8)
  // a 32 x 40 label with the QR at the top: new elements go below it
  const qrOnly = [{ type: 'qr', x: 0.6, y: 0.6, size: 14.6 }]
  assert.deepEqual(freeSpot(qrOnly, 32, 40, 3.6), { x: 0.6, y: 15.6 }, 'below the lowest element + 0.4')
  assert.deepEqual(newElement('code128', { W: 32, H: 40, elements: qrOnly }), { type: 'code128', data: '{{code}}', x: 0.6, y: 15.6, w: 30.8, h: 5 })
  assert.deepEqual(freeSpot(qrOnly, 32, 18, 3.6), { x: 0.6, y: 0.6 }, 'no room below (15.6 + 3.6 > 18)')
  assert.deepEqual(freeSpot(qrOnly, 32, 19.2, 3.6), { x: 0.6, y: 15.6 }, 'exactly fits')
  // a frame around the label does not push new elements down
  const framed = [{ type: 'rect', x: 0.5, y: 0.5, w: 49, h: 24 }, { type: 'text', x: 1, y: 1, w: 20, h: 4 }]
  assert.deepEqual(freeSpot(framed, 50, 25, 3.6), { x: 0.6, y: 5.4 })
})

test('add-field dialog: text with "Text before", QR code, barcode', () => {
  assert.equal(fieldToken('category.short'), '{{category.short}}')
  assert.equal(fieldToken('ident.serial', 'S/N '), '{{ident.serial|before:"S/N "}}')
  assert.equal(fieldToken('f.x', 'a "b" \\c'), '{{f.x|before:"a \\"b\\" \\\\c"}}', 'quotes and backslashes escaped')
  const qrOnly = [{ type: 'qr', x: 0.6, y: 0.6, size: 14.6 }]
  assert.deepEqual(fieldElement('status.name', 'text', { W: 32, H: 40, elements: qrOnly }),
    { type: 'text', x: 0.6, y: 15.6, w: 30.8, h: 3.6, text: '{{status.name}}', size: 7, max_lines: 1, min_size: 6 })
  assert.deepEqual(fieldElement('ident.serial', 'text', { W: 32, H: 40, elements: qrOnly, before: 'S/N ' }).text, '{{ident.serial|before:"S/N "}}')
  assert.deepEqual(fieldElement('ident.serial', 'qr', { W: 32, H: 40, elements: qrOnly }),
    { type: 'qr', x: 0.6, y: 15.6, size: 14.6, data: '{{ident.serial}}', ecc: 'M', quiet: 1 })
  assert.deepEqual(fieldElement('ident.serial', 'code128', { W: 50, H: 25 }),
    { type: 'code128', x: 0.6, y: 0.6, w: 48.8, h: 5, data: '{{ident.serial}}' })
})

test('duplicate: a copy 1 mm right and down, without transient keys', () => {
  const d = duplicateElement({ _id: 7, type: 'rect', x: 1, y: 1, w: 4, h: 4 }, { W, H })
  assert.deepEqual(d, { type: 'rect', x: 2, y: 2, w: 4, h: 4 })
  assert.equal(duplicateElement({ type: 'rect', x: 28, y: 16, w: 4, h: 4 }, { W, H }).x, 28, 'kept on the label')
})

test('transient keys are stripped for saving and for the unsaved-changes check', () => {
  const t = { name: 'A', target: 'item', width_mm: 32, height_mm: 20, is_default: false, elements: [{ _id: 1, type: 'qr', x: 1, y: 1, size: 10 }] }
  assert.deepEqual(stripElements(t.elements), [{ type: 'qr', x: 1, y: 1, size: 10 }])
  assert.equal(changeKey(t), changeKey({ ...t, elements: [{ _id: 99, type: 'qr', x: 1, y: 1, size: 10 }] }), 'ids do not count as changes')
  assert.notEqual(changeKey(t), changeKey({ ...t, name: 'B' }), 'the name counts')
  assert.notEqual(changeKey(t), changeKey({ ...t, is_default: true }), 'default counts')
  assert.equal(changeKey(t), changeKey({ ...t, width_mm: '32' }), 'a number typed as text is the same size')
  assert.equal(changeKey({ ...t, id: 5, extra: 1 }), changeKey(t), 'other keys do not count')
})

test('undo stack: record, undo, redo, no duplicates, at most 50 steps', () => {
  const h = createHistory()
  assert.equal(HISTORY_LIMIT, 50)
  h.reset('s0')
  assert.equal(h.canUndo, false)
  assert.equal(h.record('s0'), false, 'the same state is no step')
  h.record('s1')
  h.record('s2')
  assert.equal(h.undo(), 's1')
  assert.equal(h.undo(), 's0')
  assert.equal(h.undo(), null, 'nothing more to undo')
  assert.equal(h.redo(), 's1')
  h.record('s3')
  assert.equal(h.canRedo, false, 'a new change clears redo')
  assert.equal(h.undo(), 's1')
  const big = createHistory()
  big.reset('0')
  for (let i = 1; i <= 60; i++) big.record(String(i))
  assert.equal(big.undoSize, 50, 'at most 50 steps')
  let last = null
  let n = 0
  for (let s = big.undo(); s !== null; s = big.undo()) {
    last = s
    n++
  }
  assert.equal(n, 50)
  assert.equal(last, '10', 'the oldest steps are dropped')
  const snap = snapshotOf({ width_mm: 32, height_mm: 20, elements: [{ _id: 3, type: 'qr' }], name: 'not in it' })
  assert.deepEqual(JSON.parse(snap), { width_mm: 32, height_mm: 20, elements: [{ _id: 3, type: 'qr' }] }, 'snapshots keep the ids (the selection follows undo)')
})

test('chip names by content', () => {
  const labels = { name: 'Name', code: 'QuickIMS code', 'ident.serial': 'Serial number', 'status.name': 'Status', 'f.manufacturer': 'Manufacturer', 'f.model': 'Model', 'f.site': 'Site' }
  const describe = (p) => (labels[p] ? { label: labels[p] } : null)
  assert.equal(elementName(ITEM_32x20[0], describe), 'QR code')
  assert.equal(elementName({ type: 'qr', data: '{{code}}' }, describe), 'QR code')
  assert.equal(elementName({ type: 'qr', data: '{{ident.serial}}' }, describe), 'QR code: Serial number')
  assert.equal(elementName({ type: 'code128' }, describe), 'Barcode')
  assert.equal(elementName({ type: 'code128', data: '{{ident.serial}}' }, describe), 'Barcode: Serial number')
  assert.equal(elementName(ITEM_32x20[1], describe), 'Name')
  assert.equal(elementName(ITEM_32x20[2], describe), 'QuickIMS code')
  assert.equal(elementName({ type: 'text', text: '{{ident.serial|before:"S/N "}}' }, describe), 'Serial number')
  assert.equal(elementName({ type: 'text', text: '{{f.manufacturer}} {{f.model}}' }, describe), 'Manufacturer + Model')
  assert.equal(elementName({ type: 'text', text: '{{f.manufacturer}} {{f.model}} {{f.site}}' }, describe), 'Manufacturer + Model …')
  assert.equal(elementName({ type: 'text', text: 'SALE' }, describe), '“SALE”')
  assert.equal(elementName({ type: 'text', text: 'A very long literal text on a label' }, describe), '“A very long literal tex…”')
  assert.equal(elementName({ type: 'text', text: '' }, describe), 'Text')
  assert.equal(elementName({ type: 'text', text: '{{f.unknown}}' }, describe), 'f.unknown', 'an unknown path shows itself')
  assert.equal(elementName({ type: 'line' }), 'Line')
  assert.equal(elementName({ type: 'rect' }), 'Box')
})

test('a text that shrank to fit and prints whole is a note, not a warning', () => {
  const shrunk = { type: 'text', shrunk: true, cut: false, font_pt: 6.4, warnings: ['Text shrunk to 6.4 pt'] }
  assert.equal(isShrinkNote(shrunk, 'Text shrunk to 6.4 pt'), true)
  const cut = { ...shrunk, cut: true, font_pt: 6, warnings: ['Text shrunk to 6 pt', 'Text is cut off'] }
  assert.equal(isShrinkNote(cut, 'Text shrunk to 6 pt'), false, 'cut off: the shrink stays a warning')
  assert.equal(isShrinkNote(cut, 'Text is cut off'), false)
  assert.equal(isShrinkNote(shrunk, 'Outside the label - 1 mm past the right edge'), false, 'other warnings stay warnings')
  assert.equal(isShrinkNote({ ...shrunk, shrunk: false }, 'Text shrunk to 6.4 pt'), false)
  assert.equal(isShrinkNote(null, 'Text shrunk to 6.4 pt'), false)
})

console.log(`labelgeom: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
