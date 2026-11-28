// QuickIMS-side settings for the Honeywell scanner in USB Serial mode. Per device (stored in
// this browser), like ../settings.js. The scanner's own settings live in the scanner.
import { reactive, watch } from 'vue'

export const HW_DEFAULTS = {
  autoHello: true, // ask the scanner for its identity and sound settings on connect
  commandTimeoutMs: 1500,
  idleFlushMs: 100, // bytes without CR/LF become a scan after this pause
  encoding: 'auto', // auto | utf-8 | windows-1252
  triggerButton: true, // "trigger the scanner" button in scan fields when the scanner is ready
  feedback: {
    mode: 'computer', // computer | scanner | both
    patterns: { ok: 1, warn: 2, error: 3, read: 0 }, // BEL beeps per event (0 = none)
    gapMs: 150,
  },
  photo: {
    waitForTrigger: true,
    lights: true,
    beep: true,
    quality: 80,
    size: 'full', // full | half | third
    rotate: 0, // 0 | 90 | 180 | 270
    autoContrast: false,
    sharpen: false,
    instandOff: true,
    protocol: '', // '' scanner default | '0' raw | '2' none
    timeoutMs: 60000,
    storage: '.', // storage character after the photo command (Lab): '.' | '!' | ''
    prefix: true, // send the SYN M CR prefix before the photo command (Lab)
  },
}

const KEY = 'qims.honeywell'
const clone = (v) => JSON.parse(JSON.stringify(v))

function merge(defaults, stored) {
  const out = clone(defaults)
  if (!stored || typeof stored !== 'object') return out
  for (const [k, v] of Object.entries(stored)) {
    if (!(k in defaults)) continue
    const d = defaults[k]
    if (d && typeof d === 'object' && !Array.isArray(d)) out[k] = merge(d, v)
    else if (v !== null && v !== undefined && typeof v === typeof d) out[k] = v
  }
  return out
}

function load() {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY)
    return merge(HW_DEFAULTS, JSON.parse(raw || '{}'))
  } catch {
    return clone(HW_DEFAULTS)
  }
}

export const hwSettings = reactive(load())
watch(
  hwSettings,
  (v) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(v))
    } catch {
      /* private mode / no storage */
    }
  },
  { deep: true },
)

export function resetHwSettings() {
  Object.assign(hwSettings, clone(HW_DEFAULTS))
}
