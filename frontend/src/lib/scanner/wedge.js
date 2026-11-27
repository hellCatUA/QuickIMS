// Keyboard-mode (HID) scanner listener for the whole page. A scanner "types" a burst of keys
// a few milliseconds apart, usually ending with Enter; people type far slower. Bursts that
// happen while no text field is focused become scans. Text fields use <ScanField>, which
// applies the same detection to what is typed into them.
import { reactive } from 'vue'
import { emitScan } from './bus'
import { charFromEvent, isEditable } from './keymap'
import { scanSettings } from './settings'

export const wedgeState = reactive({ lastScanAt: 0, focused: document.hasFocus() })

let buf = []
let timer = null

function reset() {
  buf = []
  clearTimeout(timer)
  timer = null
}

export function looksLikeScan(chars, minLength = scanSettings.wedgeMinLength) {
  if (chars.length < minLength) return false
  if (chars.length === 1) return true
  let total = 0
  for (let i = 1; i < chars.length; i++) total += chars[i].t - chars[i - 1].t
  return total / (chars.length - 1) <= scanSettings.wedgeMaxGapMs
}

function finish() {
  const chars = buf
  reset()
  if (!looksLikeScan(chars)) return false
  wedgeState.lastScanAt = Date.now()
  emitScan(chars.map((c) => c.ch).join(''), 'keyboard')
  return true
}

function onKeyDown(e) {
  if (!scanSettings.wedge || isEditable(e.target)) return
  if (e.key === 'Enter' || e.key === 'Tab') {
    if (buf.length) {
      const fresh = e.timeStamp - buf[buf.length - 1].t <= scanSettings.wedgeMaxGapMs * 3
      if (fresh && finish()) {
        e.preventDefault()
        e.stopPropagation()
      } else reset()
    }
    return
  }
  const ch = charFromEvent(e, scanSettings.wedgeLayout)
  if (ch === null) return
  const isControl = ch.charCodeAt(0) < 32
  // Ctrl+C etc. outside a burst are real shortcuts - leave them alone.
  if (isControl && !buf.length) return
  if (buf.length && e.timeStamp - buf[buf.length - 1].t > scanSettings.wedgeMaxGapMs) buf = []
  if (!buf.length && ch === ' ') return // a lone Space presses the focused button
  const inBurst = buf.length > 0
  buf.push({ ch, t: e.timeStamp })
  // Keys 2..n of a fast burst would only scroll the page or press a button: swallow them.
  // The first key passes through untouched so normal keyboard use keeps working.
  if (inBurst) e.preventDefault()
  clearTimeout(timer)
  timer = setTimeout(finish, scanSettings.wedgeEndMs)
}

export function installWedge() {
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('focus', () => (wedgeState.focused = true))
  window.addEventListener('blur', () => (wedgeState.focused = false))
}
