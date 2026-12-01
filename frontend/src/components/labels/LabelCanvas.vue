<script setup>
// The label editor's canvas (design F4): the label at scale, the server's image of it as the background and one box per
// element over it. A tap or click selects; dragging moves; the handles of the selected element resize it (text, barcode,
// box: 4 corners, with a mouse also 4 edges; QR code: 1 corner, it stays square; line: its 2 ends). Positions snap to the
// grid and to guides - the label's edges and center lines, the other elements' edges and centers (lib/labels/geom.js) -
// drawn as accent lines while dragging, and stay on the label. An element the image does not show where it is now (while
// it is dragged, and after a change until the next image arrives) shows a client approximation - its text in CSS at the
// scaled size, codes as a pattern - and its old place is veiled. Pointer Events; touch-action: none only on the boxes and
// handles, so the sheet still scrolls on phones (also inside the Nextcloud frame). Keyboard, with the canvas focused:
// arrows move by the snap step (0.5 mm while snapping is off), Shift+arrows by 2 mm, Delete, Ctrl/Cmd+D duplicates,
// Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z or Ctrl+Y redoes, Escape deselects - and then does not reach the dialog.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { render } from '@/lib/fields/template'
import {
  elementBox, GUIDE_MM, GUIDE_TOUCH_MM, handlesOf, lineAxis, moveElement, num, nudgeElement, nudgeStep, resizeElement,
  sameBox, snapStep,
} from '@/lib/labels/geom'

const props = defineProps({
  template: { type: Object, required: true }, // {width_mm, height_mm, elements}
  selected: { type: Number, default: -1 },
  layout: { type: Object, default: null }, // the server's layout check: {png, width_mm, height_mm, elements: [{index, type, box}]}
  snap: { type: String, default: '0.5' }, // 0.5 | dot | off
  dpi: { type: Number, default: 203 },
  printableMm: { type: Number, default: null }, // a dashed line at the printer's print width
  context: { type: Object, default: null }, // the preview's context, for the approximation's text
  names: { type: Array, default: () => [] }, // the elements' names (aria labels)
  warned: { type: Array, default: () => [] }, // per element: the layout check warns about it
  maxWidth: { type: Number, default: 560 },
})
const emit = defineEmits(['select', 'change', 'remove', 'duplicate', 'undo', 'redo'])

const wrap = ref(null)
const stageEl = ref(null)
const labelEl = ref(null)
const avail = ref(0)
const viewH = ref(typeof window !== 'undefined' ? window.innerHeight : 800)
let observer = null
/** The room for the label: the stage's width less its padding (the room around the label for the handles, larger on
 *  touch screens - see the styles). */
function measure() {
  const st = stageEl.value
  if (st) {
    const cs = getComputedStyle(st)
    avail.value = Math.max(0, st.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0))
  } else {
    avail.value = wrap.value?.clientWidth || 0
  }
  viewH.value = window.innerHeight
}
onMounted(() => {
  measure()
  if (typeof ResizeObserver !== 'undefined' && wrap.value) {
    observer = new ResizeObserver(measure)
    observer.observe(wrap.value)
  }
  window.addEventListener('resize', measure)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  window.removeEventListener('resize', measure)
  stopListening()
})

const W = computed(() => (Number(props.template.width_mm) > 0 ? Number(props.template.width_mm) : 50))
const H = computed(() => (Number(props.template.height_mm) > 0 ? Number(props.template.height_mm) : 25))
/** Pixels per millimeter: the label as wide as there is room (at most maxWidth), at most 55 % of the window tall. */
const scale = computed(() => {
  const room = Math.max(120, Math.min(props.maxWidth, avail.value || props.maxWidth))
  const tall = Math.max(220, Math.round(viewH.value * 0.55))
  return Math.max(1, Math.min(room / W.value, tall / H.value))
})
const px = (mm) => `${Math.round(mm * scale.value * 100) / 100}px`

// ---- what is shown ----------------------------------------------------------------------------------------------------
const drag = ref(null) // {mode, index, handle, pointerId, sx, sy, origin, current, moved, guides, touch}
const shownEl = (i) => (drag.value?.index === i && drag.value.moved && drag.value.current ? drag.value.current : props.template.elements[i])
const layoutEntry = (i) => props.layout?.elements?.[i] || null
const layoutBox = (entry) => (entry?.box ? { x: entry.box[0], y: entry.box[1], w: entry.box[2], h: entry.box[3] } : null)
/** The image shows element i where it is now (same kind, same box). */
function drawn(i, el = shownEl(i)) {
  const entry = layoutEntry(i)
  return !!entry && entry.type === el?.type && sameBox(layoutBox(entry), elementBox(el, W.value, H.value))
}

/** The box of an element on screen, in mm: lines get a hit strip around them; tiny elements a minimum size. */
function screenBox(el) {
  const b = elementBox(el, W.value, H.value)
  let { x, y, w, h } = b
  if (el.type === 'line') {
    if (w < 0) {
      x += w
      w = -w
    }
    if (h < 0) {
      y += h
      h = -h
    }
    const t = Math.max(num(el, 'thickness', 0.3), 0.1)
    const axis = lineAxis(el)
    if (axis === 'h') h = t
    else if (axis === 'v') w = t
  }
  const minMm = 14 / scale.value // at least 14 px to grab
  if (w < minMm) {
    x -= (minMm - w) / 2
    w = minMm
  }
  if (h < minMm) {
    y -= (minMm - h) / 2
    h = minMm
  }
  return { x, y, w, h }
}
const boxStyle = (b) => ({ left: px(b.x), top: px(b.y), width: px(b.w), height: px(b.h) })

const boxes = computed(() => props.template.elements.map((_, i) => {
  const el = shownEl(i)
  return { el, i, box: screenBox(el), fresh: drawn(i, el) }
}))
/** Veils over the image where it shows an element that has moved, changed or gone. */
const veils = computed(() => {
  const out = []
  ;(props.layout?.elements || []).forEach((entry, i) => {
    const el = shownEl(i)
    if (el && drawn(i, el)) return
    const b = layoutBox(entry)
    if (!b) return
    const pad = 0.3
    let { x, y, w, h } = b
    if (entry.type === 'line') {
      if (w < 0) {
        x += w
        w = -w
      }
      if (h < 0) {
        y += h
        h = -h
      }
      if (!h) h = 0.6
      if (!w) w = 0.6
    }
    out.push({ key: `v${i}`, x: x - pad, y: y - pad, w: w + 2 * pad, h: h + 2 * pad })
  })
  return out
})

// ---- the client approximation of an element (while the image does not show it) ---------------------------------------------
const FONTS = {
  sans: '"DejaVu Sans", Verdana, "Segoe UI", sans-serif',
  condensed: '"DejaVu Sans Condensed", "Arial Narrow", "Roboto Condensed", sans-serif',
  mono: '"DejaVu Sans Mono", ui-monospace, Menlo, Consolas, monospace',
}
function ghostText(el) {
  try {
    return render(String(el.text || ''), props.context || {}, { mode: 'label' })
  } catch {
    return String(el.text || '')
  }
}
function ghostStyle(el) {
  const s = scale.value
  if (el.type === 'text') {
    const font = FONTS[el.font] ? el.font : 'sans'
    const lines = num(el, 'max_lines', 0)
    return {
      fontFamily: FONTS[font], fontStretch: font === 'condensed' ? 'condensed' : undefined, fontWeight: el.bold ? 700 : 400,
      fontSize: `${(num(el, 'size', 8) * 25.4 / 72) * s}px`, textAlign: ['center', 'right'].includes(el.align) ? el.align : 'left',
      justifyContent: el.valign === 'middle' ? 'center' : el.valign === 'bottom' ? 'flex-end' : 'flex-start',
      '--lines': lines > 0 ? lines : 'none',
    }
  }
  if (el.type === 'qr') {
    const size = Math.max(num(el, 'size', 20), 1) * s
    const m = Math.max(3, size / 14)
    const quiet = Math.max(0, Math.round(num(el, 'quiet', 1))) * (size / 29)
    return { '--m': `${m}px`, '--q': `${quiet}px` }
  }
  if (el.type === 'line') return { '--t': `${Math.max(1, num(el, 'thickness', 0.3) * s)}px` }
  if (el.type === 'rect') return { '--t': `${Math.max(1, num(el, 'thickness', 0.3) * s)}px` }
  return {}
}

// ---- dragging ---------------------------------------------------------------------------------------------------------
const DRAG_PX = { mouse: 3, pen: 5, touch: 8 }
// An axis follows the pointer (with its grid and guides) once the pointer has moved this far along it in this drag;
// until then it keeps its value, so a drag to the side does not also snap the element up or down onto a guide
const AXIS_PX = { mouse: 6, pen: 8, touch: 12 }
// ... or this far, when the drag goes clearly along that axis (at least twice as far as along the other): a finger can
// then move an element by about 1 mm (10 px on a phone) straight up, down or to the side in one drag
const MAIN_AXIS_PX = { mouse: 6, pen: 8, touch: 8 }
function focusCanvas() {
  labelEl.value?.focus({ preventScroll: true })
}
function begin(e, d) {
  const el = props.template.elements[d.index]
  if (!el) return
  drag.value = {
    ...d, pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, origin: JSON.parse(JSON.stringify(el)), current: null,
    moved: false, guides: { x: null, y: null }, touch: e.pointerType === 'touch', slop: DRAG_PX[e.pointerType] ?? 4,
    axisPx: AXIS_PX[e.pointerType] ?? 8, mainPx: MAIN_AXIS_PX[e.pointerType] ?? 8, free: { x: false, y: false },
  }
  try {
    e.currentTarget?.setPointerCapture?.(e.pointerId)
  } catch {
    /* capture is a nicety */
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
}
function onBoxDown(e, i) {
  if (e.button !== undefined && e.button !== 0) return
  e.preventDefault() // no text selection or image drag; the canvas takes the focus itself
  focusCanvas()
  if (props.selected !== i) emit('select', i)
  begin(e, { mode: 'move', index: i, handle: null })
}
function onHandleDown(e, i, handle) {
  if (e.button !== undefined && e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  focusCanvas()
  begin(e, { mode: 'resize', index: i, handle })
}
function onStageDown(e) {
  if (e.target === labelEl.value || e.target === e.currentTarget) {
    focusCanvas()
    if (props.selected >= 0) emit('select', -1)
  }
}
function onMove(e) {
  const d = drag.value
  if (!d || e.pointerId !== d.pointerId) return
  const dx = e.clientX - d.sx
  const dy = e.clientY - d.sy
  if (!d.moved && Math.hypot(dx, dy) < d.slop) return
  d.moved = true
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (ax >= d.axisPx || (ax >= d.mainPx && ax >= 2 * ay)) d.free.x = true
  if (ay >= d.axisPx || (ay >= d.mainPx && ay >= 2 * ax)) d.free.y = true
  const opts = {
    W: W.value, H: H.value, elements: props.template.elements, index: d.index,
    step: snapStep(props.snap, props.dpi), tol: d.touch ? GUIDE_TOUCH_MM : GUIDE_MM, hold: { x: !d.free.x, y: !d.free.y },
  }
  const s = scale.value
  const r = d.mode === 'move' ? moveElement(d.origin, dx / s, dy / s, opts) : resizeElement(d.origin, d.handle, dx / s, dy / s, opts)
  d.current = r.el
  d.guides = r.guides
}
function stopListening() {
  window.removeEventListener('pointermove', onMove)
  window.removeEventListener('pointerup', onUp)
  window.removeEventListener('pointercancel', onCancel)
}
function onUp(e) {
  const d = drag.value
  if (!d || e.pointerId !== d.pointerId) return
  stopListening()
  drag.value = null
  // a drag that never got past the axis threshold changes nothing (not even "to the edge" sizes made explicit)
  if (d.moved && (d.free.x || d.free.y) && d.current && JSON.stringify(d.current) !== JSON.stringify(d.origin)) emit('change', d.index, d.current)
}
function onCancel(e) {
  if (!drag.value || e.pointerId !== drag.value.pointerId) return
  stopListening()
  drag.value = null
}
const guides = computed(() => (drag.value?.moved ? drag.value.guides : { x: null, y: null }))

// ---- handles --------------------------------------------------------------------------------------------------------
/** Handles of the selected element: [{h, left, top (in % of its box), cursor, edge}]. */
function handlesFor(el) {
  if (el.type === 'line') {
    const axis = lineAxis(el)
    const w = num(el, 'w')
    const h = num(el, 'h')
    if (axis === 'h') return [{ h: 'start', left: 0, top: 50 }, { h: 'end', left: 100, top: 50 }]
    if (axis === 'v') return [{ h: 'start', left: 50, top: 0 }, { h: 'end', left: 50, top: 100 }]
    return [{ h: 'start', left: w < 0 ? 100 : 0, top: h < 0 ? 100 : 0 }, { h: 'end', left: w < 0 ? 0 : 100, top: h < 0 ? 0 : 100 }]
  }
  const at = { nw: [0, 0], n: [50, 0], ne: [100, 0], e: [100, 50], se: [100, 100], s: [50, 100], sw: [0, 100], w: [0, 50] }
  return handlesOf(el, { edges: true }).map((h) => ({ h, left: at[h][0], top: at[h][1], edge: h.length === 1 }))
}

// ---- keyboard -----------------------------------------------------------------------------------------------------------
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
function onKey(e) {
  const mod = e.ctrlKey || e.metaKey
  const i = props.selected
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (e.key === 'Escape') {
    if (i >= 0) {
      e.preventDefault()
      e.stopPropagation() // deselect only: the dialog under the canvas stays open
      emit('select', -1)
    }
    return
  }
  if (mod && key === 'z') {
    e.preventDefault()
    emit(e.shiftKey ? 'redo' : 'undo')
    return
  }
  if (mod && key === 'y') {
    e.preventDefault()
    emit('redo')
    return
  }
  if (i < 0 || !props.template.elements[i] || drag.value) return
  if (mod && key === 'd') {
    e.preventDefault()
    emit('duplicate', i)
    return
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault()
    emit('remove', i)
    return
  }
  if (ARROWS[e.key] && !mod && !e.altKey) {
    e.preventDefault()
    const step = nudgeStep(props.snap, props.dpi, e.shiftKey)
    const [dx, dy] = ARROWS[e.key]
    // { settle: true }: arrow keys held down or pressed in a row become one undo step
    emit('change', i, nudgeElement(props.template.elements[i], dx * step, dy * step, { W: W.value, H: H.value }), { settle: true })
  }
}

defineExpose({ focus: focusCanvas, scale })
</script>

<template>
  <div ref="wrap" class="lc">
    <div ref="stageEl" class="lc-stage label-preview" @pointerdown="onStageDown">
      <div
        ref="labelEl"
        class="lc-label"
        :style="{ width: px(W), height: px(H) }"
        tabindex="0"
        role="application"
        aria-label="Label: select an element, then drag it, or move it with the arrow keys"
        data-testid="label-canvas"
        @keydown="onKey"
      >
        <img
          v-if="layout?.png"
          class="lc-img"
          :src="layout.png"
          :style="{ width: px(layout.width_mm || W), height: px(layout.height_mm || H) }"
          alt="Label preview"
          draggable="false"
        />
        <div v-for="v in veils" :key="v.key" class="lc-veil" :style="boxStyle(v)"></div>
        <div v-if="printableMm && printableMm < W" class="lc-printable" :style="{ left: px(printableMm) }" :title="`The printer prints ${printableMm} mm`">
          <span>{{ printableMm }} mm</span>
        </div>
        <div
          v-for="b in boxes"
          :key="b.el._id ?? b.i"
          class="lc-box"
          :class="[`t-${b.el.type}`, { sel: b.i === selected, warn: warned[b.i] && b.fresh, dragging: drag && drag.index === b.i && drag.moved }]"
          :style="boxStyle(b.box)"
          role="button"
          :aria-label="names[b.i] || b.el.type"
          :aria-pressed="b.i === selected"
          :data-index="b.i"
          :data-testid="`label-el-${b.i}`"
          @pointerdown="onBoxDown($event, b.i)"
        >
          <div v-if="!b.fresh" class="lc-ghost" :class="`g-${b.el.type}`" :style="ghostStyle(b.el)">
            <span v-if="b.el.type === 'text'" class="lc-ghost-text">{{ ghostText(b.el) }}</span>
          </div>
          <template v-if="b.i === selected && !(drag && drag.moved && drag.mode === 'move')">
            <span
              v-for="hd in handlesFor(b.el)"
              :key="hd.h"
              class="lc-handle"
              :class="[`h-${hd.h}`, { edge: hd.edge }]"
              :style="{ left: `${hd.left}%`, top: `${hd.top}%` }"
              :data-handle="hd.h"
              :data-testid="`label-handle-${hd.h}`"
              @pointerdown="onHandleDown($event, b.i, hd.h)"
            ></span>
          </template>
        </div>
        <div v-if="guides.x !== null" class="lc-guide v" :style="{ left: px(guides.x) }"></div>
        <div v-if="guides.y !== null" class="lc-guide h" :style="{ top: px(guides.y) }"></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lc { min-width: 0; }
.lc-stage { padding: 8px; min-height: 0; overflow: hidden; display: grid; place-items: center; }
@media (min-width: 640px) { .lc-stage { padding: 16px; } }
/* a touch screen: 30 px of stage around the label, so the handles' touch areas (which reach 30 px out of an element, see
   below) are not cut off at the label's edges by the stage, which clips */
@media (pointer: coarse) { .lc-stage { padding: 30px; } }
/* a phone: the stage runs over the dialog's side padding (1rem) to the sheet's edges, so the label stays about as wide */
@media (pointer: coarse) and (max-width: 639px) { .lc-stage { margin: 0 -1rem; border-radius: 0; } }
.lc-label {
  position: relative; background: #fff; box-shadow: var(--shadow-lg); outline: none; flex-shrink: 0;
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;
}
.lc-label:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.lc-img { position: absolute; left: 0; top: 0; max-width: none; box-shadow: none; pointer-events: none; }
.lc-veil { position: absolute; background: rgba(255, 255, 255, 0.7); pointer-events: none; }
.lc-box {
  position: absolute; box-sizing: border-box; touch-action: none; cursor: move;
  outline: 1px dashed rgba(11, 107, 203, 0.5); outline-offset: 0;
}
.lc-box:hover { outline: 1px solid var(--accent); }
.lc-box.sel { outline: 2px solid var(--accent); z-index: 2; }
.lc-box.warn { box-shadow: inset 0 0 0 2px #d92d20; }
.lc-box.dragging { z-index: 4; }
.lc-ghost { position: absolute; inset: 0; overflow: hidden; pointer-events: none; color: #000; }
.lc-ghost.g-text { display: flex; flex-direction: column; background: rgba(255, 255, 255, 0.85); line-height: 1.17; }
.lc-ghost-text {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: var(--lines); overflow: hidden;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.lc-ghost.g-qr {
  background: #fff;
  background-image: repeating-conic-gradient(#111 0 25%, #fff 0 50%);
  background-size: var(--m) var(--m); background-origin: content-box; background-clip: content-box; padding: var(--q);
}
.lc-ghost.g-code128 {
  background: repeating-linear-gradient(90deg, #111 0 2px, #fff 2px 3px, #111 3px 4px, #fff 4px 7px, #111 7px 10px, #fff 10px 12px);
}
.lc-ghost.g-line::after { content: ''; position: absolute; left: 0; right: 0; top: 50%; height: var(--t); transform: translateY(-50%); background: #111; }
.t-line.lc-box .lc-ghost.g-line { background: transparent; }
.lc-ghost.g-rect { border: var(--t) solid #111; }
.lc-handle {
  position: absolute; width: 10px; height: 10px; margin: -5px 0 0 -5px; box-sizing: border-box; border-radius: 2px;
  background: #fff; border: 2px solid var(--accent); touch-action: none; z-index: 3;
}
.lc-handle::before { content: ''; position: absolute; inset: -7px; }
.lc-handle.edge { display: none; }
.h-nw, .h-se { cursor: nwse-resize; }
.h-ne, .h-sw { cursor: nesw-resize; }
.h-n, .h-s { cursor: ns-resize; }
.h-e, .h-w { cursor: ew-resize; }
.h-start, .h-end { cursor: crosshair; border-radius: 50%; }
@media (pointer: fine) {
  .lc-handle.edge { display: block; }
}
@media (pointer: coarse) {
  /* 48 px to touch (at least 44 px), a corner's reaching 30 px out of the box and 18 px into it. The ::before is laid out
     against the handle's padding box - the 10 px square less its 2 px border, 6 px - so each inset is 3 px less than the
     reach: 3 + 27 = 30, 3 + 15 = 18. A line's ends: 24 px around the end. */
  .lc-handle::before { inset: -21px; }
  .h-nw::before { inset: -27px -15px -15px -27px; }
  .h-ne::before { inset: -27px -27px -15px -15px; }
  .h-se::before { inset: -15px -27px -27px -15px; }
  .h-sw::before { inset: -15px -15px -27px -27px; }
}
.lc-guide { position: absolute; pointer-events: none; z-index: 5; }
.lc-guide.v { top: -6px; bottom: -6px; width: 0; border-left: 1px solid var(--accent); }
.lc-guide.h { left: -6px; right: -6px; height: 0; border-top: 1px solid var(--accent); }
.lc-printable { position: absolute; top: 0; bottom: 0; width: 0; border-left: 2px dashed #d92d20; pointer-events: none; z-index: 1; }
.lc-printable span {
  position: absolute; top: 2px; left: 4px; font-size: 0.7rem; font-weight: 700; color: #d92d20; white-space: nowrap;
  background: rgba(255, 255, 255, 0.85); padding: 0 3px; border-radius: 3px;
}
</style>
