// Label geometry for the label editor (design F4): where an element is, in millimeters, and what dragging,
// resizing and the arrow keys do to it - snapped to a grid (0.5 mm, one printer dot, or off) and to guides (the
// label's edges and center lines, the other elements' edges and centers), kept on the label. Also the elements
// the add buttons insert (sized to the template, at a free spot), the undo stack, the transient keys the editor
// strips before saving, and the names of the element chips.
// Element boxes follow the server's labels/render.py element_box(), so the canvas and the layout check agree.
// Pure module (relative imports only): tested by scripts/test-labelgeom.mjs.
import { parse, serialize } from '../fields/template.js'

export const MM_PER_INCH = 25.4
/** Snap settings of the editor (localStorage qims.labels.editor {snap}). */
export const SNAPS = Object.freeze(['0.5', 'dot', 'off'])
/** A guide catches an edge or center this close (mm); fingers get more room. */
export const GUIDE_MM = 1
export const GUIDE_TOUCH_MM = 1.5
/** Arrow keys move by the snap step, 0.5 mm while snapping is off; Shift+arrows by 2 mm. */
export const NUDGE_OFF_MM = 0.5
export const NUDGE_BIG_MM = 2
export const HISTORY_LIMIT = 50
/** The smallest an element can be dragged or resized to (mm). */
export const MIN_SIZE = Object.freeze({ text: 1, code128: 1, rect: 0.5, qr: 3, line: 1 })
/** The margin new elements keep from the label's edges (mm), and the gap below the lowest element. */
export const MARGIN = 0.6
export const GAP = 0.4

/** A number rounded to 3 decimals (positions are stored in mm with at most 3 decimals), never -0. */
export function round3(v) {
  const n = Math.round(Number(v) * 1000) / 1000
  return Number.isFinite(n) && n !== 0 ? n : 0
}

/** el[key] as a number (the renderer's _num(): a missing key gives the default, a bad value too). */
export function num(el, key, def = 0) {
  const v = el?.[key]
  if (v === undefined || v === null || v === '') return def
  const n = Number(v)
  return Number.isFinite(n) ? n : def
}

/**
 * [x, y, w, h] in mm of an element's area, as an object: text its box (to the label's right/bottom edge when w or
 * h is 0), a QR code its size square, Code 128, lines and boxes their geometry, with the renderer's defaults.
 */
export function elementBox(el, W, H) {
  const x = num(el, 'x')
  const y = num(el, 'y')
  let w
  let h
  if (el?.type === 'qr') w = h = num(el, 'size', 20)
  else if (el?.type === 'text') {
    w = num(el, 'w') || Number(W) - x
    h = num(el, 'h') || Number(H) - y
  } else if (el?.type === 'code128') {
    w = num(el, 'w', 30)
    h = num(el, 'h', 8)
  } else if (el?.type === 'rect') {
    w = num(el, 'w', 10)
    h = num(el, 'h', 10)
  } else {
    w = num(el, 'w')
    h = num(el, 'h')
  }
  return { x: round3(x), y: round3(y), w: round3(w), h: round3(h) }
}

/** Two boxes are the same (within 1 µm). */
export const sameBox = (a, b) => !!a && !!b && ['x', 'y', 'w', 'h'].every((k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) < 0.0015)

/** The layout check's "Text shrunk to 6.4 pt" for a text that shrank to fit and prints whole (down to its "Shrink long
 * text down to" size): a note, not a problem. With "Text is cut off" it stays a warning. */
export const isShrinkNote = (entry, warning) => !!entry?.shrunk && !entry?.cut && /^Text shrunk to /.test(String(warning || ''))

/** "Outside the label – 1.5 mm past the right edge" for a box that leaves the label, else ''. */
export function outsideWarning(box, W, H) {
  const past = [['left', -box.x], ['top', -box.y], ['right', box.x + box.w - W], ['bottom', box.y + box.h - H]]
  const parts = past.filter(([, v]) => Math.round(v * 100) / 100 > 0).map(([side, v]) => `${Math.round(v * 100) / 100} mm past the ${side} edge`)
  return parts.length ? `Outside the label – ${parts.join(', ')}` : ''
}

// ---- snapping ---------------------------------------------------------------------------------------------------------

/** The size of one printer dot in mm: 25.4 / dpi, and exactly 0.125 mm at 203 dpi - those printers print 8 dots per
 * millimeter (203.2 dpi), as lib/rollfit.js counts them. */
export const dotMm = (dpi = 203) => (Number(dpi) === 203 || !Number(dpi) ? 0.125 : MM_PER_INCH / Number(dpi))

/** The grid step in mm: '0.5' -> 0.5, 'dot' -> one printer dot (0.125 mm at 203 dpi), 'off' -> 0. */
export function snapStep(snap, dpi = 203) {
  if (snap === 'dot') return dotMm(dpi)
  if (snap === 'off') return 0
  return 0.5
}

/** The step the arrow keys move by: the snap step, 0.5 mm while snapping is off; with Shift 2 mm. */
export function nudgeStep(snap, dpi = 203, big = false) {
  if (big) return NUDGE_BIG_MM
  return snapStep(snap, dpi) || NUDGE_OFF_MM
}

/** A value on the grid (step 0: only rounded to 3 decimals). */
export function snapToGrid(v, step) {
  const n = Number(v)
  if (!(step > 0)) return round3(n)
  return round3(Math.round(n / step) * step)
}

const uniq = (list) => [...new Set(list.map(round3))].sort((a, b) => a - b)

/**
 * The lines a moving element can snap to: the label's edges and center lines and the edges and centers of the
 * other elements (not the one at index `skip`). -> {x: [mm], y: [mm]}
 */
export function guideLines(elements, W, H, skip = -1) {
  const xs = [0, W / 2, W]
  const ys = [0, H / 2, H]
  ;(elements || []).forEach((el, i) => {
    if (i === skip || !el) return
    const b = elementBox(el, W, H)
    xs.push(b.x, b.x + b.w / 2, b.x + b.w)
    ys.push(b.y, b.y + b.h / 2, b.y + b.h)
  })
  return { x: uniq(xs), y: uniq(ys) }
}

/**
 * Snap one axis of a moving box (its start and size): when its start, center or end is within `tol` of a guide
 * line, the closest one wins; else the start goes on the grid. -> {start, guide: the line it snapped to | null}
 */
export function snapAxis(start, size, lines, { step = 0, tol = GUIDE_MM } = {}) {
  let best = null
  for (const line of lines || []) {
    for (const anchor of [start, start + size / 2, start + size]) {
      const d = line - anchor
      if (Math.abs(d) <= tol + 1e-9 && (best === null || Math.abs(d) < Math.abs(best.d) - 1e-9)) best = { d, line }
    }
  }
  if (best) return { start: round3(start + best.d), guide: best.line }
  return { start: snapToGrid(start, step), guide: null }
}

/** Snap one edge (a resize handle): the closest guide within `tol`, else the grid. -> {value, guide} */
export function snapEdge(value, lines, { step = 0, tol = GUIDE_MM } = {}) {
  let best = null
  for (const line of lines || []) {
    const d = Math.abs(line - value)
    if (d <= tol + 1e-9 && (best === null || d < best.d - 1e-9)) best = { d, line }
  }
  if (best) return { value: round3(best.line), guide: best.line }
  return { value: snapToGrid(value, step), guide: null }
}

/** The start of a box of `size` kept on a label `total` long (a box larger than the label covers it). */
export function clampStart(start, size, total) {
  if (size <= total) return Math.min(Math.max(start, 0), total - size)
  return Math.min(Math.max(start, total - size), 0)
}

const clampTo = (v, lo, hi) => Math.min(Math.max(v, lo), hi)

/** The guide line one of these positions lies on (an edge or the center of what moved), else null: the canvas draws
 * it while dragging. */
export function guideAt(positions, lines) {
  for (const p of positions) {
    const hit = (lines || []).find((line) => Math.abs(line - p) < 0.0015)
    if (hit !== undefined) return hit
  }
  return null
}

// ---- moving, resizing, nudging --------------------------------------------------------------------------------------

/** Text "to the edge" (w or h 0) becomes explicit once it moves or is resized. */
function withExplicitSize(el, box) {
  if (el.type !== 'text') return { ...el }
  const out = { ...el }
  if (!num(el, 'w')) out.w = round3(box.w)
  if (!num(el, 'h')) out.h = round3(box.h)
  return out
}

/**
 * Where a dragged element lands: moved by (dx, dy) mm from where the drag started, snapped (guides first, then the
 * grid) and kept on the label. -> {el, guides: {x: line | null, y: line | null}}
 * opts: {W, H, elements (all of them; the guides), index (the dragged one), step, tol, clamp (default true),
 *        hold: {x, y} - an axis the pointer has not really moved along keeps its value: no grid, no guide, so a drag to
 *        the side never moves an element up or down (onto an edge guide, off its margin) by itself}
 */
export function moveElement(el, dx, dy, { W, H, elements = [], index = -1, step = 0, tol = GUIDE_MM, clamp = true, hold = null } = {}) {
  const b = elementBox(el, W, H)
  const lines = guideLines(elements, W, H, index)
  const sx = hold?.x ? { start: b.x } : snapAxis(b.x + dx, b.w, lines.x, { step, tol })
  const sy = hold?.y ? { start: b.y } : snapAxis(b.y + dy, b.h, lines.y, { step, tol })
  let x = sx.start
  let y = sy.start
  if (clamp) {
    x = round3(clampStart(x, b.w, W))
    y = round3(clampStart(y, b.h, H))
  }
  const out = withExplicitSize(el, b)
  out.x = round3(x)
  out.y = round3(y)
  return { el: out, guides: { x: guideAt([x, x + b.w / 2, x + b.w], lines.x), y: guideAt([y, y + b.h / 2, y + b.h], lines.y) } }
}

/**
 * Arrow keys: the element moved by (dx, dy) mm, without snapping, kept on the label.
 * -> the moved element
 */
export function nudgeElement(el, dx, dy, { W, H, clamp = true } = {}) {
  const b = elementBox(el, W, H)
  let x = b.x + dx
  let y = b.y + dy
  if (clamp) {
    x = clampStart(x, b.w, W)
    y = clampStart(y, b.h, H)
  }
  const out = withExplicitSize(el, b)
  out.x = round3(x)
  out.y = round3(y)
  return out
}

/** The handles an element has: text, barcode, box 4 corners (+ 4 edges with `edges`); QR one corner; line 2 ends. */
export function handlesOf(el, { edges = false } = {}) {
  if (el?.type === 'qr') return ['se']
  if (el?.type === 'line') return ['start', 'end']
  return edges ? ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] : ['nw', 'ne', 'se', 'sw']
}

/** A line's direction: 'h' (h is 0), 'v' (w is 0 and h is not), or 'd' (diagonal). */
export function lineAxis(el) {
  const w = num(el, 'w')
  const h = num(el, 'h')
  if (!h) return 'h'
  if (!w) return 'v'
  return 'd'
}

/**
 * Where an element ends up when a handle is dragged by (dx, dy) mm from where the drag started.
 * Handles: 'n' 's' 'e' 'w' and the corners 'nw' 'ne' 'se' 'sw' (text, barcode, box; a QR code has only 'se' and
 * stays square), 'start' / 'end' (the ends of a line; a horizontal or vertical line keeps its direction).
 * The moved edges snap to the guides, else the grid, and stay on the label; the element keeps a minimum size.
 * hold: {x, y} as for moveElement - a corner moved to the side keeps its other edge where it was.
 * -> {el, guides: {x, y}}
 */
export function resizeElement(el, handle, dx, dy, { W, H, elements = [], index = -1, step = 0, tol = GUIDE_MM, clamp = true, hold = null } = {}) {
  const b = elementBox(el, W, H)
  const lines = guideLines(elements, W, H, index)
  const min = MIN_SIZE[el?.type] ?? 1
  const opts = { step, tol }

  if (el?.type === 'qr') {
    // one corner, bottom-right; it stays square: the corner follows the axis that moved more. Its right or bottom
    // edge snaps - a guide on either axis first (the closer one), else the right edge's grid.
    const grow = Math.max(b.w + dx, b.h + dy)
    const ex = snapEdge(b.x + grow, lines.x, opts)
    const ey = snapEdge(b.y + grow, lines.y, opts)
    let size = ex.value - b.x
    if (ey.guide !== null && (ex.guide === null || Math.abs(ey.value - (b.y + grow)) < Math.abs(ex.value - (b.x + grow)))) size = ey.value - b.y
    const max = clamp ? Math.max(min, Math.min(W - b.x, H - b.y)) : Infinity
    const s = round3(clampTo(size, min, max))
    return { el: { ...el, size: s }, guides: { x: guideAt([b.x + s], lines.x), y: guideAt([b.y + s], lines.y) } }
  }

  if (el?.type === 'line') {
    const axis = lineAxis(el)
    const end = handle === 'end'
    let ax = end ? b.x + b.w : b.x // the end that moves
    let ay = end ? b.y + b.h : b.y
    const ox = end ? b.x : b.x + b.w // the end that stays
    const oy = end ? b.y : b.y + b.h
    if (axis !== 'v' && !hold?.x) ax = snapEdge(ax + dx, lines.x, opts).value
    if (axis !== 'h' && !hold?.y) ay = snapEdge(ay + dy, lines.y, opts).value
    if (clamp) {
      ax = clampTo(ax, 0, W)
      ay = clampTo(ay, 0, H)
    }
    // a horizontal (vertical) line is drawn from x to x + w (y to y + h): its length stays positive - ends that
    // cross swap - and at least `min`
    const span = (a, c, total) => {
      let lo = Math.min(a, c)
      if (Math.max(a, c) - lo >= min) return [lo, Math.max(a, c) - lo]
      if (clamp && lo + min > total) lo = Math.max(0, total - min)
      return [lo, min]
    }
    const out = { ...el }
    if (axis === 'h') {
      const [x, w] = span(ax, ox, W)
      Object.assign(out, { x: round3(x), w: round3(w), h: 0 })
    } else if (axis === 'v') {
      const [y, h] = span(ay, oy, H)
      Object.assign(out, { y: round3(y), h: round3(h), w: 0 })
    } else {
      const [x0, y0, x1, y1] = end ? [ox, oy, ax, ay] : [ax, ay, ox, oy]
      Object.assign(out, { x: round3(x0), y: round3(y0), w: round3(x1 - x0), h: round3(y1 - y0) })
    }
    return {
      el: out,
      guides: { x: axis === 'v' ? null : guideAt([ax], lines.x), y: axis === 'h' ? null : guideAt([ay], lines.y) },
    }
  }

  // text, barcode, box: the edges the handle names move
  let x0 = b.x
  let y0 = b.y
  let x1 = b.x + b.w
  let y1 = b.y + b.h
  const has = (c) => handle.includes(c) && !((c === 'w' || c === 'e') ? hold?.x : hold?.y)
  if (has('w')) {
    const v = snapEdge(x0 + dx, lines.x, opts).value
    x0 = clamp ? clampTo(v, 0, x1 - min) : Math.min(v, x1 - min)
  }
  if (has('e')) {
    const v = snapEdge(x1 + dx, lines.x, opts).value
    x1 = clamp ? clampTo(v, x0 + min, Math.max(W, x0 + min)) : Math.max(v, x0 + min)
  }
  if (has('n')) {
    const v = snapEdge(y0 + dy, lines.y, opts).value
    y0 = clamp ? clampTo(v, 0, y1 - min) : Math.min(v, y1 - min)
  }
  if (has('s')) {
    const v = snapEdge(y1 + dy, lines.y, opts).value
    y1 = clamp ? clampTo(v, y0 + min, Math.max(H, y0 + min)) : Math.max(v, y0 + min)
  }
  const out = withExplicitSize(el, b)
  Object.assign(out, { x: round3(x0), y: round3(y0), w: round3(x1 - x0), h: round3(y1 - y0) })
  const movedX = [...(has('w') ? [x0] : []), ...(has('e') ? [x1] : [])]
  const movedY = [...(has('n') ? [y0] : []), ...(has('s') ? [y1] : [])]
  return { el: out, guides: { x: guideAt(movedX, lines.x), y: guideAt(movedY, lines.y) } }
}

// ---- new elements ---------------------------------------------------------------------------------------------------

/** Frames (a box around most of the label) do not push new elements down. */
function isFrame(el, W, H) {
  if (el?.type !== 'rect') return false
  const b = elementBox(el, W, H)
  return b.w >= 0.9 * W && b.h >= 0.9 * H
}

/**
 * Where a new element `h` mm tall goes: the first y below the lowest element (+0.4 mm) where it fits, at x 0.6;
 * else (0.6, 0.6). -> {x, y}
 */
export function freeSpot(elements, W, H, h = 0) {
  const boxes = (elements || []).filter((el) => el && !isFrame(el, W, H)).map((el) => elementBox(el, W, H))
  if (!boxes.length) return { x: MARGIN, y: MARGIN }
  const bottom = Math.max(...boxes.map((b) => b.y + Math.max(b.h, 0)))
  const y = round3(bottom + GAP)
  return y + h <= H + 1e-9 ? { x: MARGIN, y } : { x: MARGIN, y: MARGIN }
}

/** The QR code size for a template: 14.6 mm, smaller on a small label. */
export const qrSizeFor = (W, H) => round3(Math.max(MIN_SIZE.qr, Math.min(14.6, H - 1.2, W - 1.2)))

/**
 * The element an add button inserts, sized to this template (W x H mm) at a free spot:
 * kind 'text' | 'qr' | 'code128' | 'line' | 'rect'.
 */
export function newElement(kind, { W, H, elements = [] } = {}) {
  if (kind === 'qr') {
    const size = qrSizeFor(W, H)
    const { x, y } = freeSpot(elements, W, H, size)
    return { type: 'qr', data: '{{qr}}', x, y, size, ecc: 'M', quiet: 1 }
  }
  if (kind === 'code128') {
    const { x, y } = freeSpot(elements, W, H, 5)
    return { type: 'code128', data: '{{code}}', x, y, w: round3(W - x - MARGIN), h: 5 }
  }
  if (kind === 'line') {
    const { y } = freeSpot(elements, W, H, 0.3)
    return { type: 'line', x: MARGIN, y, w: round3(W - 2 * MARGIN), h: 0, thickness: 0.3 }
  }
  if (kind === 'rect') return { type: 'rect', x: 0.5, y: 0.5, w: round3(W - 1), h: round3(H - 1), thickness: 0.3, fill: false }
  const { x, y } = freeSpot(elements, W, H, 3.6)
  return { type: 'text', text: 'Text', x, y, w: round3(W - x - MARGIN), h: 3.6, size: 7, max_lines: 1, min_size: 6 }
}

/** The template text of one field, with an optional text before it: {{ident.serial|before:"S/N "}}. */
export function fieldToken(path, before = '') {
  return serialize([{ kind: 'field', path, or: null, case: '', required: false, before: String(before || ''), after: '', raw: '', custom: false }])
}

/**
 * The element the add-field dialog inserts: the field `path` shown as 'text' (with `before`), 'qr' or 'code128'.
 */
export function fieldElement(path, show, { W, H, elements = [], before = '' } = {}) {
  if (show === 'qr') {
    const size = qrSizeFor(W, H)
    const { x, y } = freeSpot(elements, W, H, size)
    return { type: 'qr', x, y, size, data: fieldToken(path), ecc: 'M', quiet: 1 }
  }
  if (show === 'code128') {
    const { x, y } = freeSpot(elements, W, H, 5)
    return { type: 'code128', x, y, w: round3(W - x - MARGIN), h: 5, data: fieldToken(path) }
  }
  const { x, y } = freeSpot(elements, W, H, 3.6)
  return { type: 'text', x, y, w: round3(W - x - MARGIN), h: 3.6, text: fieldToken(path, before), size: 7, max_lines: 1, min_size: 6 }
}

/** A copy of an element 1 mm right and down (kept on the label), for Duplicate. */
export function duplicateElement(el, { W, H } = {}) {
  const copy = JSON.parse(JSON.stringify(el))
  for (const k of Object.keys(copy)) if (k.startsWith('_')) delete copy[k]
  return nudgeElement(copy, 1, 1, { W, H })
}

// ---- transient keys, snapshots and the undo stack ----------------------------------------------------------------

/** The element without the editor's transient keys (those starting with "_"). */
export function stripElement(el) {
  const out = {}
  for (const [k, v] of Object.entries(el || {})) if (!k.startsWith('_')) out[k] = v
  return out
}

/** The elements without transient keys: what is saved and what the layout check gets. */
export const stripElements = (elements) => (elements || []).map(stripElement)

/** What "changes" means for the unsaved-changes question: name, target, size, default and elements. */
export function changeKey(t) {
  if (!t) return ''
  return JSON.stringify({
    name: t.name ?? '', target: t.target ?? 'item', width_mm: Number(t.width_mm), height_mm: Number(t.height_mm),
    is_default: !!t.is_default, elements: stripElements(t.elements),
  })
}

/** An undo snapshot of the canvas: the size and the elements (with their transient ids, so the selection stays). */
export const snapshotOf = (t) => JSON.stringify({ width_mm: t?.width_mm, height_mm: t?.height_mm, elements: t?.elements || [] })

/**
 * The undo stack of the label editor: snapshots (strings) of {width_mm, height_mm, elements}, at most `limit` steps.
 *   h.reset(s)    start over at s
 *   h.record(s)   a new state (ignored when it equals the current one); clears redo
 *   h.undo()      -> the previous state, or null     h.redo() -> the next state, or null
 */
export function createHistory(limit = HISTORY_LIMIT) {
  let current = null
  const back = []
  const ahead = []
  return {
    reset(snap) {
      current = snap ?? null
      back.length = 0
      ahead.length = 0
    },
    record(snap) {
      if (snap === current) return false
      if (current !== null) {
        back.push(current)
        while (back.length > limit) back.shift()
      }
      current = snap
      ahead.length = 0
      return true
    },
    undo() {
      if (!back.length) return null
      ahead.push(current)
      current = back.pop()
      return current
    },
    redo() {
      if (!ahead.length) return null
      back.push(current)
      current = ahead.pop()
      return current
    },
    get current() {
      return current
    },
    get canUndo() {
      return back.length > 0
    },
    get canRedo() {
      return ahead.length > 0
    },
    get undoSize() {
      return back.length
    },
  }
}

// ---- chip names ---------------------------------------------------------------------------------------------------------

const KIND_NAMES = { qr: 'QR code', code128: 'Barcode', line: 'Line', rect: 'Box', text: 'Text' }
const CODE_PATHS = ['qr', 'code']

/**
 * The name of an element chip, by its content: "QR code", "Name", "Serial number", "Line", "Box", "Barcode: Serial
 * number", a literal text in quotes. `describe(path)` -> the field's label or null (the catalog's describe()).
 */
export function elementName(el, describe = () => null) {
  const kind = el?.type
  const labelOf = (path) => {
    try {
      const d = describe(path)
      return (typeof d === 'string' ? d : d?.label) || path
    } catch {
      return path
    }
  }
  const fieldsOf = (t) => parse(String(t || '')).filter((p) => p.kind === 'field')
  if (kind === 'qr' || kind === 'code128') {
    const fields = fieldsOf(el.data || '{{code}}')
    const base = KIND_NAMES[kind]
    if (!fields.length) return base
    if (fields.length === 1 && CODE_PATHS.includes(fields[0].path)) return base
    return `${base}: ${fields.map((p) => labelOf(p.path)).join(' + ')}`
  }
  if (kind === 'text') {
    const parts = parse(String(el.text || ''))
    const fields = parts.filter((p) => p.kind === 'field')
    if (fields.length) {
      const names = [...new Set(fields.map((p) => labelOf(p.path)))]
      return names.length > 2 ? `${names.slice(0, 2).join(' + ')} …` : names.join(' + ')
    }
    const text = parts.map((p) => p.text || '').join('').replace(/\s+/g, ' ').trim()
    if (!text) return 'Text'
    return `“${text.length > 24 ? text.slice(0, 23) + '…' : text}”`
  }
  return KIND_NAMES[kind] || 'Element'
}
