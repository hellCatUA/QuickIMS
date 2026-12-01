// Toasts, confirm dialogs, theme, scan feedback (sound / vibration), formatting helpers.
import { reactive, watch } from 'vue'
import { readLocal, readLocalJSON, writeLocal } from './storage'

// ---- toasts ---------------------------------------------------------------------------
export const toasts = reactive([])
let toastSeq = 0
export function toast(message, kind = '', opts = {}) {
  const id = ++toastSeq
  toasts.push({ id, message, kind, action: opts.action || null })
  setTimeout(() => dismissToast(id), opts.duration || (kind === 'err' ? 6000 : 3200))
  return id
}
export function dismissToast(id) {
  const i = toasts.findIndex((t) => t.id === id)
  if (i >= 0) toasts.splice(i, 1)
}
export const toastError = (e) => toast(e?.message || String(e), 'err')

// ---- where toasts go --------------------------------------------------------------------------
// Toasts never cover the buttons of a sticky bar at the bottom or of an open dialog. Such elements carry v-lift-toasts,
// and so does App.vue's toasts box (v-lift-toasts:box):
// - a sticky bar (scanner Save / Discard, item selection): v-lift-toasts. The toasts are lifted by the height of the
//   tallest one (--toast-lift).
// - a dialog (the .modal of Modal.vue, of the confirm dialog and of the phone menu): v-lift-toasts:dialog. While one is
//   open, the toasts go where they cover none of it: their usual place when that is clear of it, else the bottom or
//   the top of the screen, or the column beside the dialog (styles.css .toasts[data-spot]). Where none of these is free
//   (a sheet that fills a phone screen, a tall dialog in a window too narrow for a column beside it), they go to the
//   top and the dialog makes room below them: it gets shorter at its top, while its bottom stays where it is, and so
//   does what is in view at its bottom - its buttons (styles.css .modal-backdrop.toast-room).
const TOAST_GAP = 12 // px between the toasts and a dialog
const TOAST_SIDE_MIN = 240 // narrowest column beside a dialog that toasts go into
const liftBars = new Map() // sticky bar -> its height
const dialogs = new Set() // open dialogs (.modal elements)
let toastBox = null
let roomGaps = null // while dialogs make room for the toasts: dialog -> its distance from the bottom of the window
let sizeObserver = null
let placeFrame = 0

// After a size change: in the next frame, as moving the toasts changes the size of what the observer watches.
function placeLater() {
  if (placeFrame || typeof requestAnimationFrame !== 'function') return
  placeFrame = requestAnimationFrame(() => {
    placeFrame = 0
    placeToasts()
  })
}
function observeSize(el) {
  if (!sizeObserver && typeof ResizeObserver !== 'undefined') {
    sizeObserver = new ResizeObserver((entries) => {
      for (const e of entries) if (liftBars.has(e.target)) liftBars.set(e.target, e.target.offsetHeight)
      placeLater()
    })
    // another window size: the dialogs' own place first (a dialog that made room is centered again)
    window.addEventListener('resize', () => {
      endRoom()
      placeLater()
    })
  }
  sizeObserver?.observe(el)
}
// The toasts' box at a spot ('' = their usual place; 'right' / 'left' with the column width).
function setSpot(spot, side = 0) {
  if (spot) toastBox.dataset.spot = spot
  else delete toastBox.dataset.spot
  if (side) toastBox.style.setProperty('--toast-side', `${side}px`)
  else toastBox.style.removeProperty('--toast-side')
}
function toastsClearOf(r) {
  for (const t of toastBox.children) {
    const b = t.getBoundingClientRect()
    if (b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom) return false
  }
  return true
}
// Changes the dialogs' layout while what is in view at their bottom stays in place (their scroll position keeps its
// distance from the end).
function keepBottom(els, change) {
  const fromEnd = els.map((d) => d.scrollHeight - d.scrollTop - d.clientHeight)
  change()
  els.forEach((d, i) => {
    d.scrollTop = d.scrollHeight - d.clientHeight - fromEnd[i]
  })
}
// The toasts at the top, the open dialogs below them: shorter at their top, their bottom where it was.
function makeRoom(open) {
  setSpot('top')
  const room = Math.ceil(toastBox.getBoundingClientRect().bottom + TOAST_GAP)
  roomGaps ||= new Map()
  for (const d of roomGaps.keys()) if (!open.includes(d)) roomGaps.delete(d)
  for (const d of open) if (!roomGaps.has(d)) roomGaps.set(d, Math.max(0, Math.round(window.innerHeight - d.getBoundingClientRect().bottom)))
  keepBottom(open, () => {
    for (const [d, gap] of roomGaps) {
      const backdrop = d.parentElement
      if (!backdrop) continue
      backdrop.classList.add('toast-room')
      backdrop.style.setProperty('--toast-room', `${room}px`)
      backdrop.style.setProperty('--dialog-gap', `${gap}px`)
    }
  })
}
function endRoom() {
  if (!roomGaps) return
  const was = [...roomGaps.keys()]
  roomGaps = null
  keepBottom(
    was.filter((d) => d.isConnected),
    () => {
      for (const d of was) {
        const backdrop = d.parentElement
        if (!backdrop) continue
        backdrop.classList.remove('toast-room')
        backdrop.style.removeProperty('--toast-room')
        backdrop.style.removeProperty('--dialog-gap')
      }
    },
  )
}
function placeToasts() {
  if (!toastBox || typeof window === 'undefined') return
  const lift = Math.max(0, ...liftBars.values())
  if (lift) toastBox.style.setProperty('--toast-lift', `${lift}px`)
  else toastBox.style.removeProperty('--toast-lift')
  const open = [...dialogs].filter((d) => d.isConnected)
  if (!open.length || !toastBox.children.length) {
    endRoom()
    setSpot('')
    return
  }
  // Once a dialog made room it keeps doing so while toasts are shown: its own size is not known meanwhile.
  if (roomGaps) return makeRoom(open)
  const r = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity } // the dialogs, and 4 px around them
  for (const d of open) {
    const b = d.getBoundingClientRect()
    Object.assign(r, { left: Math.min(r.left, b.left - 4), top: Math.min(r.top, b.top - 4), right: Math.max(r.right, b.right + 4), bottom: Math.max(r.bottom, b.bottom + 4) })
  }
  for (const spot of ['', 'bottom', 'top']) {
    setSpot(spot)
    if (toastsClearOf(r)) return
  }
  const right = document.documentElement.clientWidth - r.right - 2 * TOAST_GAP
  const left = r.left - 2 * TOAST_GAP
  if (Math.max(right, left) >= TOAST_SIDE_MIN) {
    setSpot(right >= left ? 'right' : 'left', Math.floor(Math.min(480, Math.max(right, left))))
    if (toastsClearOf(r)) return
  }
  makeRoom(open)
}
// A toast that comes or goes: placed before the browser paints it.
watch(() => toasts.map((t) => t.id).join(), placeToasts, { flush: 'post' })

export const vLiftToasts = {
  mounted(el, { arg }) {
    if (arg === 'box') toastBox = el
    else if (arg === 'dialog') dialogs.add(el)
    else liftBars.set(el, el.offsetHeight)
    observeSize(el)
    placeToasts()
  },
  unmounted(el, { arg }) {
    sizeObserver?.unobserve(el)
    if (arg === 'box') toastBox = null
    else if (arg === 'dialog') {
      dialogs.delete(el)
      roomGaps?.delete(el)
    } else liftBars.delete(el)
    placeToasts()
  },
}

// ---- confirm dialog -------------------------------------------------------------------
// Resolves true (the confirm button) or false (the cancel button). A tap beside the dialog answers `dismiss`: false, as
// Cancel, unless the caller's cancel button is an action of its own (e.g. null = closed without a choice).
export const dialog = reactive({ open: false, title: '', message: '', confirmText: 'OK', cancelText: 'Cancel', danger: false, dismiss: false, resolve: null })
export function confirmDialog(title, message = '', { confirmText = 'OK', cancelText = 'Cancel', danger = false, dismiss = false } = {}) {
  return new Promise((resolve) => Object.assign(dialog, { open: true, title, message, confirmText, cancelText, danger, dismiss, resolve }))
}
export function closeDialog(result) {
  const r = dialog.resolve
  Object.assign(dialog, { open: false, resolve: null })
  r?.(result)
}

// ---- theme ----------------------------------------------------------------------------
export const theme = reactive({ mode: readLocal('qims.theme') || 'auto' })
export function applyTheme(mode = theme.mode) {
  theme.mode = mode
  writeLocal('qims.theme', mode)
  if (mode === 'auto') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', mode)
}

// ---- scan feedback --------------------------------------------------------------------
let audioCtx = null
function ctx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) return null
    audioCtx = new AC()
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
  return audioCtx
}
// Browsers only allow audio after a user gesture; unlock on the first tap/keypress.
const unlock = () => {
  ctx()
  window.removeEventListener('pointerdown', unlock)
  window.removeEventListener('keydown', unlock)
}
window.addEventListener('pointerdown', unlock)
window.addEventListener('keydown', unlock)

function tone(freq, ms, when = 0, type = 'square', gain = 0.06) {
  const c = ctx()
  if (!c) return false
  const o = c.createOscillator()
  const g = c.createGain()
  o.type = type
  o.frequency.value = freq
  g.gain.value = gain
  o.connect(g)
  g.connect(c.destination)
  const t = c.currentTime + when
  o.start(t)
  g.gain.setValueAtTime(gain, t)
  g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000)
  o.stop(t + ms / 1000 + 0.02)
  return true
}

/** Play one tone on the computer speaker (shared audio context). -> false without Web Audio */
export function playTone(freq, ms, when = 0, type = 'square', gain = 0.06) {
  return tone(freq, ms, when, type, gain)
}

// Optional router for scan feedback (e.g. beeps on a serial scanner): fn(kind, source) -> { computer }.
// It runs before the Sounds level below: that level (This device -> Feedback) is for the computer speaker only.
let soundRouter = null
let unrouted = false // testComputerSound(): the computer plays, whatever the router says
export function setSoundRouter(fn) {
  soundRouter = typeof fn === 'function' ? fn : null
}
function computerSound(kind, source = '') {
  if (!soundRouter || unrouted) return true
  try {
    return soundRouter(kind, source)?.computer !== false
  } catch {
    return true
  }
}

/**
 * The computer sound of an event ('ok', 'warn', 'error', 'read', 'double') at the level This device → Computer sounds
 * sets, also where the scanner plays QuickIMS confirmations instead (the Test button of that card).
 */
export function testComputerSound(kind) {
  if (typeof feedback[kind] !== 'function' || kind === 'flash') return
  unrouted = true
  try {
    feedback[kind]()
  } finally {
    unrouted = false
  }
}

// "Already scanned" (double scan): something scanned again in the same scanning session (lib/scanner/session.js).
// Its own sound, volume and the places it plays in, per device in qims.feedback.double.
export const DOUBLE_TONES = [
  { id: 'blip2', label: 'Double blip' },
  { id: 'thud', label: 'Low thud' },
  { id: 'ticks', label: 'Rapid ticks' },
  { id: 'warn', label: 'Like “Needs attention”' },
  { id: 'none', label: 'None' },
]
export const DOUBLE_VOLUMES = [
  { id: 'low', label: 'Low', factor: 0.5 },
  { id: 'medium', label: 'Medium', factor: 1 },
  { id: 'high', label: 'High', factor: 1.6 },
]
/** Where a repeat plays the double sound (the keys of qims.feedback.double.where), in the order the settings list them. */
export const DOUBLE_PLACES = [
  { id: 'receive', label: 'Receive' },
  { id: 'workflows', label: 'Status and move workflows' },
  { id: 'audit', label: 'Audit' },
  { id: 'count', label: 'Free mode' },
  { id: 'item_form', label: 'Item form' },
  { id: 'scan', label: 'Scan page' },
]
const DOUBLE_DEFAULTS = {
  tone: 'blip2',
  volume: 'medium',
  where: { receive: true, workflows: true, audit: true, count: true, item_form: true, scan: false },
}
// [frequency Hz, length ms, start s, wave] per tone; gain = base × the volume factor, at most 0.15
const DOUBLE_SOUNDS = {
  blip2: { base: 0.06, notes: [[1320, 50, 0, 'square'], [1320, 50, 0.09, 'square']] },
  thud: { base: 0.09, notes: [[330, 120, 0, 'triangle'], [247, 160, 0.13, 'triangle']] },
  ticks: { base: 0.05, notes: [[2000, 25, 0, 'square'], [2000, 25, 0.07, 'square'], [2000, 25, 0.14, 'square'], [2000, 25, 0.21, 'square']] },
  warn: { base: 0.09, notes: [[880, 160, 0, 'triangle']] },
  none: { base: 0, notes: [] },
}

/** Stored double-scan settings over the defaults, one level deep (an unknown or missing value → its default). */
function doubleSettings(saved) {
  const d = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  const w = d.where && typeof d.where === 'object' && !Array.isArray(d.where) ? d.where : {}
  const where = {}
  for (const [k, v] of Object.entries(DOUBLE_DEFAULTS.where)) where[k] = typeof w[k] === 'boolean' ? w[k] : v
  return {
    tone: Object.prototype.hasOwnProperty.call(DOUBLE_SOUNDS, d.tone) ? d.tone : DOUBLE_DEFAULTS.tone,
    volume: DOUBLE_VOLUMES.some((v) => v.id === d.volume) ? d.volume : DOUBLE_DEFAULTS.volume,
    where,
  }
}

/** Play a double-scan tone on the computer now, whatever the settings say (previews). -> false when nothing played */
export function playDoubleTone(id = DOUBLE_DEFAULTS.tone, volume = DOUBLE_DEFAULTS.volume) {
  const sound = Object.prototype.hasOwnProperty.call(DOUBLE_SOUNDS, id) ? DOUBLE_SOUNDS[id] : DOUBLE_SOUNDS[DOUBLE_DEFAULTS.tone]
  const factor = (DOUBLE_VOLUMES.find((v) => v.id === volume) || DOUBLE_VOLUMES[1]).factor
  const gain = Math.min(0.15, sound.base * factor)
  let played = false
  for (const [freq, ms, at, type] of sound.notes) played = tone(freq, ms, at, type, gain) || played
  return played
}

export function feedbackSettings() {
  const saved = readLocalJSON('qims.feedback', {})
  const s = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  return { sound: 'all', vibrate: true, ...s, double: doubleSettings(s.double) }
}
function vibrate(pattern) {
  if (feedbackSettings().vibrate && navigator.vibrate) {
    try {
      navigator.vibrate(pattern)
    } catch {
      /* not allowed (e.g. iframe) */
    }
  }
}
export const feedback = {
  /** A code was read. source: 'serial', 'keyboard', 'camera', 'manual' (the scan bus names; '' = not known), for the sound router. */
  read(source = '') {
    if (computerSound('read', source) && feedbackSettings().sound === 'all') tone(2600, 70, 0, 'square', 0.05)
    vibrate(40)
  },
  ok() {
    if (computerSound('ok') && feedbackSettings().sound === 'all') {
      tone(1760, 60)
      tone(2349, 90, 0.07)
    }
    vibrate(40)
  },
  warn() {
    if (computerSound('warn') && feedbackSettings().sound !== 'off') tone(880, 160, 0, 'triangle', 0.09)
    vibrate([60, 60, 60])
  },
  error() {
    if (computerSound('error') && feedbackSettings().sound !== 'off') {
      tone(220, 180, 0, 'sawtooth', 0.08)
      tone(180, 260, 0.2, 'sawtooth', 0.08)
    }
    vibrate([150, 80, 150])
  },
  /**
   * Already scanned: scanned again in the same session (lib/scanner/session.js doubleScan()). Routed like ok/warn/error
   * (the scanner beeps in its modes, whatever the source); on the computer the chosen tone plays at the levels All and
   * Errors only, like warn. source: the scan bus name of the repeated scan.
   */
  double(source = '') {
    const s = feedbackSettings()
    if (computerSound('double', source) && s.sound !== 'off') playDoubleTone(s.double.tone, s.double.volume)
    vibrate([30, 40, 30, 40, 30])
  },
  flash(el, ok = true) {
    if (!el) return
    const cls = ok ? 'scan-flash' : 'scan-flash-err'
    el.classList.remove('scan-flash', 'scan-flash-err')
    void el.offsetWidth
    el.classList.add(cls)
  },
}

// ---- formatting -----------------------------------------------------------------------
export function fmtDate(iso, withTime = true) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return withTime
    ? d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}
export function fmtRelative(iso) {
  if (!iso) return ''
  const diff = (Date.now() - new Date(iso).getTime()) / 1000
  if (diff < 60) return 'just now'
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} d ago`
  return fmtDate(iso, false)
}
export function fmtQty(q) {
  if (q === null || q === undefined) return ''
  return Number.isInteger(q) ? String(q) : String(Math.round(q * 10000) / 10000)
}
export function fmtValue(v) {
  if (v === true) return 'Yes'
  if (v === false) return 'No'
  if (Array.isArray(v)) return v.join(', ')
  return v === null || v === undefined ? '' : String(v)
}
export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15) >> 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}
// The asynchronous Clipboard API is refused inside a frame from another origin unless the frame has
// allow="clipboard-write" - Nextcloud's External sites frame has no allow attribute - and it does not exist
// over plain http://<server-ip>. document.execCommand('copy') still works in both, as long as it runs within
// the click that asked for the copy (every caller is a click handler).
function clipboardApiAllowed() {
  if (!window.isSecureContext || !navigator.clipboard?.writeText) return false
  const policy = document.permissionsPolicy || document.featurePolicy
  try {
    return policy?.allowsFeature ? policy.allowsFeature('clipboard-write') !== false : true
  } catch {
    return true
  }
}
function legacyCopy(text) {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '') // no on-screen keyboard on phones
  area.setAttribute('aria-hidden', 'true')
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none'
  const focused = document.activeElement
  document.body.appendChild(area)
  area.select()
  area.setSelectionRange(0, text.length)
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  if (focused && typeof focused.focus === 'function') focused.focus({ preventScroll: true })
  return ok
}
/** Copy text to the clipboard (call it from a click). -> true when copied */
export async function copyText(text) {
  if (clipboardApiAllowed()) {
    try {
      await navigator.clipboard.writeText(text)
      toast('Copied')
      return true
    } catch {
      /* refused: try the older way below */
    }
  }
  if (legacyCopy(String(text ?? ''))) {
    toast('Copied')
    return true
  }
  toast('Copy failed - select and copy manually', 'warn')
  return false
}
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}
