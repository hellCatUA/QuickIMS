// Toasts, confirm dialogs, theme, scan feedback (sound / vibration), formatting helpers.
import { reactive, ref } from 'vue'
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

// Toasts never cover the buttons of a sticky bar at the bottom (scanner Save / Discard, item selection): such
// bars carry v-lift-toasts, and App.vue lifts the toasts by the height of the tallest one (--toast-lift).
export const toastLift = ref(0)
const liftBars = new Map()
let liftObserver = null
function updateLift() {
  toastLift.value = Math.max(0, ...liftBars.values())
}
export const vLiftToasts = {
  mounted(el) {
    if (!liftObserver && typeof ResizeObserver !== 'undefined') {
      liftObserver = new ResizeObserver((entries) => {
        for (const e of entries) if (liftBars.has(e.target)) liftBars.set(e.target, e.target.offsetHeight)
        updateLift()
      })
    }
    liftBars.set(el, el.offsetHeight)
    liftObserver?.observe(el)
    updateLift()
  },
  unmounted(el) {
    liftObserver?.unobserve(el)
    liftBars.delete(el)
    updateLift()
  },
}

// While a modal is open (a bottom sheet on narrow screens), toasts move to the top of the screen
// (styles.css body.modal-open), so they do not cover the sheet's text and buttons. Nested modals count.
let openModals = 0
export function modalOpened() {
  openModals++
  document.body.classList.add('modal-open')
}
export function modalClosed() {
  openModals = Math.max(0, openModals - 1)
  if (!openModals) document.body.classList.remove('modal-open')
}

// ---- confirm dialog -------------------------------------------------------------------
export const dialog = reactive({ open: false, title: '', message: '', confirmText: 'OK', cancelText: 'Cancel', danger: false, resolve: null })
export function confirmDialog(title, message = '', { confirmText = 'OK', cancelText = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => Object.assign(dialog, { open: true, title, message, confirmText, cancelText, danger, resolve }))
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
 * The computer sound of an event ('ok', 'warn', 'error', 'read') at the level This device → Computer sounds sets, also
 * where the scanner plays QuickIMS confirmations instead (the Test button of that card).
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

export function feedbackSettings() {
  const saved = readLocalJSON('qims.feedback', {})
  return { sound: 'all', vibrate: true, ...(typeof saved === 'object' ? saved : {}) }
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
