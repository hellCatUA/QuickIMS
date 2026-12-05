// QuickIMS-side settings for the Honeywell scanner in USB Serial mode. Per device (stored in
// this browser), like ../settings.js. The scanner's own settings live in the scanner.
import { reactive, watch } from 'vue'

// Version of the stored settings (localStorage 'qims.honeywell'); see migrate() below.
export const HW_SETTINGS_VERSION = 2

export const HW_DEFAULTS = {
  version: HW_SETTINGS_VERSION,
  autoHello: true, // ask the scanner for its identity and sound settings on connect
  commandTimeoutMs: 1500,
  idleFlushMs: 100, // bytes without CR/LF become a scan after this pause
  encoding: 'auto', // auto | utf-8 | windows-1252
  triggerButton: true, // "trigger the scanner" button in scan fields when the scanner is ready
  feedback: {
    mode: 'computer', // computer | scanner | both
    patterns: { ok: 1, warn: 2, error: 3, read: 0, double: 4 }, // BEL beeps per event (0 = none)
    gapMs: 150, // the shared pause between the beeps of a pattern
    // an event's own pause (0 = the shared one): "Already scanned" is a fast trill, so it differs from the others in
    // rhythm as well as in count. merge() below fills both into settings stored before they existed.
    gapsMs: { double: 50 },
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
    // IMGSHP transfer protocol (User Guide p. 225), always sent: '2' none (the USB default) | '0' raw data |
    // '' no P modifier (the scanner's own setting - in USB Serial mode the guide does not say which default applies)
    protocol: '2',
    timeoutMs: 60000, // wait for the trigger at most
    immediateTimeoutMs: 10000, // a photo taken at once: wait for the picture at most
    // storage character after the photo command (Lab): '!' the volatile table | '.' the non-volatile one | '' none
    storage: '!',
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

/**
 * Settings stored by older versions. Version 1 (no version field) sent every photo command with '.' (the
 * non-volatile table) and without a transfer protocol; those two were its defaults, so they are replaced by
 * the new ones ('!' and 2P, as Honeywell's own sample does). A value picked in the Lab other than the old
 * default is kept. -> true when something changed
 */
function migrate(stored, out) {
  const version = Number(stored?.version) || 1
  if (version >= HW_SETTINGS_VERSION) return false
  const photo = stored?.photo && typeof stored.photo === 'object' ? stored.photo : {}
  if (photo.protocol === '') out.photo.protocol = HW_DEFAULTS.photo.protocol
  if (photo.storage === '.') out.photo.storage = HW_DEFAULTS.photo.storage
  out.version = HW_SETTINGS_VERSION
  return true
}

/** Settings from the stored JSON text (null = nothing stored). -> { settings, migrated } */
export function parseHwSettings(raw) {
  let stored = null
  try {
    stored = raw ? JSON.parse(raw) : null
  } catch {
    stored = null
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { settings: clone(HW_DEFAULTS), migrated: false }
  const settings = merge(HW_DEFAULTS, stored)
  return { settings, migrated: migrate(stored, settings) }
}

function load() {
  let raw = null
  try {
    raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY)
  } catch {
    raw = null
  }
  const { settings, migrated } = parseHwSettings(raw)
  if (migrated) {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings))
    } catch {
      /* private mode / no storage */
    }
  }
  return settings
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
