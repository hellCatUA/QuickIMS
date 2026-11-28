// Every scan (keyboard-mode scanner, camera, serial scanner, typed code) goes through here.
// The screen that is open registers a handler; the newest handler wins. Without one, the
// fallback handler opens the scan result page.
import { reactive } from 'vue'
import { feedback, toast } from '../ui'
import { scanSettings } from './settings'

const handlers = []
let fallback = null
let last = { value: null, time: 0 }

export const scanLog = reactive([])

/** Register a scan handler. Returns a function that removes it. */
export function onScan(fn, { allowRepeat = false } = {}) {
  const h = { fn, allowRepeat }
  handlers.push(h)
  return () => {
    const i = handlers.indexOf(h)
    if (i >= 0) handlers.splice(i, 1)
  }
}

export function setFallbackHandler(fn) {
  fallback = fn
}

export function emitScan(raw, source = 'manual', meta = {}) {
  const value = String(raw ?? '').replace(/^[\r\n\t ]+|[\r\n\t ]+$/g, '')
  if (!value) return
  const now = performance.now()
  const top = handlers[handlers.length - 1]
  // The camera de-duplicates by itself (a code must leave the view to fire again).
  const windowMs = source === 'camera' || source === 'manual' ? 0 : scanSettings.wedgeDedupeMs
  if (!top?.allowRepeat && value === last.value && now - last.time < windowMs) return
  last = { value, time: now }
  scanLog.unshift({ value, source, at: new Date().toISOString(), ...meta })
  if (scanLog.length > 40) scanLog.pop()
  const fn = top ? top.fn : fallback
  if (!fn) return
  const report = (err) => {
    console.error('Scan handler failed', err)
    feedback.error()
    toast(err?.message || 'Could not process the scan', 'err')
  }
  try {
    const result = fn({ value, source, ...meta })
    if (result && typeof result.catch === 'function') result.catch(report)
  } catch (err) {
    report(err)
  }
}
