// Settings of the Honeywell Xenon Ultra 1960g that QuickIMS can read and change over the serial
// port. Source: Xenon Ultra 196X Series User Guide (XEN196X-EN-UG-01 Rev E), serial command
// tables (PDF p.261-294). key = Tag + SubTag (6 characters), value = the Data string,
// default = factory default on the 1960g, page = printed page in the User Guide.
// Pure data + helpers (no DOM, no Vue).

const onOff = { on: '1', off: '0' }

export const GROUPS = [
  { id: 'sound', label: 'Sounds' },
  { id: 'scanning', label: 'Scanning' },
  { id: 'codes', label: 'Codes' },
  { id: 'maintenance', label: 'Maintenance' },
]

export const NOT_DOCUMENTED = 'not documented — test in Lab'

export const CATALOG = [
  // ---- sounds (User Guide p.77-81) ----------------------------------------------------
  {
    key: 'BEPBEP', group: 'sound', type: 'bool', ...onOff, label: 'Good-read beep', default: '1', page: 78,
    help: 'Turns only the good-read beep off. Error and menu beeps stay audible.',
  },
  {
    key: 'BEPLVL', group: 'sound', type: 'enum', label: 'Volume', default: '3', page: 79,
    options: [
      { value: '0', label: 'Off' },
      { value: '1', label: 'Low' },
      { value: '2', label: 'Medium' },
      { value: '3', label: 'High' },
    ],
    help: 'Volume of the good-read beep. Factory default on the 1960g is High (Low on 196xh models).',
  },
  {
    key: 'BEPFQ1', group: 'sound', type: 'hz', unit: 'Hz', label: 'Good-read pitch', default: '2700', page: 79, min: 400, max: 9000,
    presets: [
      { value: '1600', label: 'Low (1600 Hz)' },
      { value: '2700', label: 'Medium (2700 Hz)' },
      { value: '4200', label: 'High (4200 Hz)' },
    ],
    customNote: `Other values: the command table only notes "min 400 Hz / max 9000 Hz" (${NOT_DOCUMENTED}).`,
  },
  {
    key: 'BEPBIP', group: 'sound', type: 'enum', label: 'Good-read beep length', default: '0', page: 80,
    options: [
      { value: '0', label: 'Normal' },
      { value: '1', label: 'Short' },
    ],
  },
  {
    key: 'BEPRPT', group: 'sound', type: 'int', label: 'Good-read beeps', default: '1', page: 80, min: 1, max: 9,
    presets: [
      { value: '1', label: '1' },
      { value: '2', label: '2' },
      { value: '3', label: '3' },
    ],
    help: 'The good-read light flashes the same number of times, in sync with the beeps.',
  },
  {
    key: 'BEPLED', group: 'sound', type: 'bool', ...onOff, label: 'Good-read light', default: '1', page: 80,
    help: 'The green light after a good read.',
  },
  {
    key: 'BEPFQ2', group: 'sound', type: 'hz', unit: 'Hz', label: 'Error pitch', default: '250', page: 79, min: 200, max: 9000,
    presets: [
      { value: '250', label: 'Razz (250 Hz)' },
      { value: '3250', label: 'Medium (3250 Hz)' },
      { value: '4200', label: 'High (4200 Hz)' },
    ],
    customNote: `Other values: the command table only notes "min 200 Hz / max 9000 Hz" (${NOT_DOCUMENTED}).`,
  },
  {
    key: 'BEPERR', group: 'sound', type: 'int', label: 'Error beeps', default: '1', page: 81, min: 1, max: 9,
    presets: [
      { value: '1', label: '1' },
      { value: '2', label: '2' },
      { value: '3', label: '3' },
    ],
    help: 'Beeps and light flashes for a bad read or an error.',
  },
  {
    key: 'BEPPWR', group: 'sound', type: 'bool', ...onOff, label: 'Power-up beep', default: '1', page: 77,
  },
  {
    key: 'BEPTRG', group: 'sound', type: 'bool', ...onOff, label: 'Trigger click', default: '0', page: 78,
    help: 'A click on every trigger pull. No effect when QuickIMS triggers the scanner or in hands-free modes.',
  },
  {
    key: 'BELBEP', group: 'sound', type: 'bool', ...onOff, label: 'Beep when QuickIMS sends BEL', default: '0', page: 78,
    help: `The scanner beeps every time it receives a BEL character - this is how QuickIMS makes the scanner beep. Which tone it plays is ${NOT_DOCUMENTED}.`,
  },

  // ---- scanning behavior ---------------------------------------------------------------
  {
    key: 'DLYGRD', group: 'scanning', type: 'int', unit: 'ms', label: 'Good read delay', default: '0', page: 81, min: 0, max: 30000,
    presets: [
      { value: '0', label: 'No delay' },
      { value: '500', label: '500 ms' },
      { value: '1000', label: '1000 ms' },
      { value: '1500', label: '1500 ms' },
    ],
    help: 'Minimum time after a good read before the next code can be read.',
  },
  {
    key: 'DLYRRD', group: 'scanning', type: 'int', unit: 'ms', label: 'Reread delay (same code)', default: '750', page: 92, min: 0, max: 30000,
    presets: [
      { value: '500', label: 'Short (500 ms)' },
      { value: '750', label: 'Medium (750 ms)' },
      { value: '1000', label: 'Long (1000 ms)' },
      { value: '2000', label: 'Extra long (2000 ms)' },
    ],
    help: 'Time before the same code can be read again. Only works in a presentation (hands-free) mode.',
  },
  {
    key: 'DLY2RR', group: 'scanning', type: 'enum', label: '2D reread delay', default: '0', page: 93,
    options: [
      { value: '0', label: 'Off (use the reread delay)' },
      { value: '1000', label: 'Short (1000 ms)' },
      { value: '2000', label: 'Medium (2000 ms)' },
      { value: '3000', label: 'Long (3000 ms)' },
      { value: '4000', label: 'Extra long (4000 ms)' },
    ],
    help: 'A separate reread delay for 2D codes (QR, Data Matrix, PDF417 …).',
  },
  {
    key: 'TRGPTO', group: 'scanning', type: 'int', unit: 'ms', label: 'Hands-free time-out', default: '5000', page: 92, min: 0, max: 300000,
    presets: [
      { value: '5000', label: '5 s' },
      { value: '10000', label: '10 s' },
      { value: '30000', label: '30 s' },
    ],
    help: 'In a hands-free mode, pulling the trigger switches to manual triggering; after this time without trigger pulls the scanner returns to hands-free.',
  },
  {
    key: 'TRGSTO', group: 'scanning', type: 'int', unit: 'ms', label: 'Read time-out when QuickIMS triggers a scan', default: '30000', page: 84, min: 0, max: 300000,
    presets: [
      { value: '5000', label: '5 s' },
      { value: '10000', label: '10 s' },
      { value: '30000', label: '30 s' },
    ],
    help: 'How long a scan started by QuickIMS ("Trigger a scan") keeps looking for a code.',
  },
  {
    key: 'TRGSSW', group: 'scanning', type: 'bool', ...onOff, label: 'In-stand sensor', default: '1', page: 89,
    help: 'Switches to manual triggering when the scanner is lifted out of the stand. Must be off for photos (QuickIMS turns it off temporarily while taking one).',
  },
  {
    key: 'SCNLED', group: 'scanning', type: 'bool', ...onOff, label: 'Illumination lights', default: '1', page: 95,
    help: 'The illumination LEDs while reading. Does not affect the aimer.',
  },
  {
    key: 'SCNAIM', group: 'scanning', type: 'enum', label: 'Aimer', default: '2', page: 96,
    options: [
      { value: '2', label: 'Interlaced' },
      { value: '0', label: 'Off' },
    ],
    help: 'The aiming light. Interlaced = alternates with the illumination LEDs.',
  },
  {
    key: 'DECWIN', group: 'scanning', type: 'bool', ...onOff, label: 'Centering window', default: '0', page: 98,
    help: 'Hand-held: only codes touched by the centering window are read (helps with several codes close together).',
  },
  {
    key: 'DECLDI', group: 'scanning', type: 'bool', ...onOff, label: 'Poor-quality 1D reading', default: '0', page: 89,
    help: 'Better at damaged or badly printed 1D barcodes, but less snappy on good ones. Does not affect 2D codes.',
  },
  {
    key: 'TRGPCK', group: 'scanning', type: 'enum', label: 'Presentation: lights after a read', default: '1', page: 86,
    options: [
      { value: '1', label: 'LEDs on' },
      { value: '0', label: 'LEDs off' },
    ],
    help: 'In presentation mode the aimer dims 30 seconds after a read (LEDs on) or right away (LEDs off).',
  },

  // ---- codes (symbologies, data format) --------------------------------------------------
  { key: 'MAXENA', group: 'codes', type: 'bool', ...onOff, label: 'MaxiCode (UPS shipping labels)', default: '0', page: 205 },
  {
    key: 'QRCWEB', group: 'codes', type: 'bool', on: '0', off: '1', label: 'Read QR codes that contain a web link', default: '1', page: 201,
    help: 'Off by default: the scanner ignores QR codes containing "http" or "https".',
  },
  { key: 'QRCENA', group: 'codes', type: 'bool', ...onOff, label: 'QR Code', default: '1', page: 199 },
  { key: 'IDMENA', group: 'codes', type: 'bool', ...onOff, label: 'Data Matrix', default: '1', page: 202 },
  { key: 'PDFENA', group: 'codes', type: 'bool', ...onOff, label: 'PDF417 (FedEx labels)', default: '1', page: 194 },
  { key: 'AZTENA', group: 'codes', type: 'bool', ...onOff, label: 'Aztec', default: '1', page: 206 },
  { key: 'MPDENA', group: 'codes', type: 'bool', ...onOff, label: 'MicroPDF417', default: '0', page: 195 },
  { key: 'COMENA', group: 'codes', type: 'bool', ...onOff, label: 'GS1 Composite', default: '0', page: 196 },
  { key: 'DOTENA', group: 'codes', type: 'bool', ...onOff, label: 'DotCode', default: '0', page: 201 },
  {
    key: 'DPMENA', group: 'codes', type: 'enum', label: 'Direct part marking (DPM)', default: '0', page: 204,
    options: [
      { value: '0', label: 'Off' },
      { value: '1', label: 'Dot-peen' },
      { value: '2', label: 'Reflective (etched)' },
    ],
  },
  {
    key: 'POSTAL', group: 'codes', type: 'enum', label: '2D postal codes', default: '0', page: 208,
    options: [
      { value: '0', label: 'Off' },
      { value: '10', label: 'USPS Intelligent Mail' },
    ],
    help: 'Other postal codes exist (see the User Guide); QuickIMS shows them as "Other".',
  },
  {
    key: 'RMVFNC', group: 'codes', type: 'enum', label: 'Control characters in data (GS, RS …)', default: '0', page: 126,
    options: [
      { value: '0', label: 'Transmit' },
      { value: '1', label: 'Strip' },
    ],
    help: 'GS1 codes and shipping labels use GS/RS separators; QuickIMS needs them to split the fields.',
  },

  // ---- maintenance ---------------------------------------------------------------------
  {
    key: 'TSTMNU', group: 'maintenance', type: 'bool', ...onOff, label: 'Test menu', default: '0', page: 236,
    help: 'When on, scanning a programming code also sends its content to QuickIMS. Not for normal use.',
  },
]

export const BY_KEY = Object.fromEntries(CATALOG.map((e) => [e.key, e]))

/** Catalog entry for a key (case-insensitive) or null. */
export function entry(key) {
  return BY_KEY[String(key || '').toUpperCase()] || null
}
export function settingsIn(group) {
  return CATALOG.filter((e) => e.group === group)
}
export function keysIn(group) {
  return settingsIn(group).map((e) => e.key)
}
export const ALL_KEYS = CATALOG.map((e) => e.key)

/** Factory defaults (1960g) for the given keys (default: all). */
export function defaultsOf(keys = ALL_KEYS) {
  const out = {}
  for (const k of keys) if (BY_KEY[k]) out[k] = BY_KEY[k].default
  return out
}

/**
 * Check a value for a catalog key. -> { ok, value (normalized string), error }
 * Unknown keys are accepted when the value is plain data (no punctuation, query characters).
 */
export function validateValue(key, value) {
  const k = String(key || '').toUpperCase()
  const v = value === null || value === undefined ? '' : String(value).trim()
  const e = BY_KEY[k]
  if (!e) {
    if (!/^[A-Z0-9_]{6}$/.test(k)) return { ok: false, value: v, error: `Unknown setting ${key}` }
    if (/[,;.!?^*>]/.test(v) || /[^\x20-\x7e]/.test(v)) return { ok: false, value: v, error: `Invalid value for ${k}` }
    return { ok: true, value: v, error: '' }
  }
  if (e.type === 'bool') {
    if (v === e.on || v === e.off) return { ok: true, value: v, error: '' }
    return { ok: false, value: v, error: `${e.label}: ${v || '(empty)'} is not ${e.on} or ${e.off}` }
  }
  if (e.type === 'enum') {
    if (e.options.some((o) => o.value === v)) return { ok: true, value: v, error: '' }
    return { ok: false, value: v, error: `${e.label}: ${v || '(empty)'} is not one of ${e.options.map((o) => o.value).join(', ')}` }
  }
  if (!/^\d+$/.test(v)) return { ok: false, value: v, error: `${e.label}: ${v || '(empty)'} is not a whole number` }
  const n = Number(v)
  if (n < e.min || n > e.max) return { ok: false, value: v, error: `${e.label}: ${n} is outside ${e.min}-${e.max}${e.unit ? ' ' + e.unit : ''}` }
  return { ok: true, value: String(n), error: '' }
}

/** Human-readable value, e.g. valueLabel('BEPLVL', '2') -> 'Medium'. */
export function valueLabel(key, value) {
  const e = entry(key)
  if (value === null || value === undefined) return 'unknown'
  const v = String(value)
  if (!e) return v
  if (e.type === 'bool') return v === e.on ? 'On' : v === e.off ? 'Off' : `Other (${v})`
  if (e.type === 'enum') return e.options.find((o) => o.value === v)?.label || `Other (${v})`
  const preset = e.presets?.find((p) => p.value === v)
  if (preset && e.type === 'hz') return preset.label
  return e.unit ? `${v} ${e.unit}` : v
}

/** Differences between two value maps (keys of `next`). -> [{ key, label, from, to, fromLabel, toLabel }] */
export function diffSettings(current, next) {
  const out = []
  for (const [k, to] of Object.entries(next || {})) {
    const key = k.toUpperCase()
    const from = current?.[key]
    if (from !== undefined && String(from) === String(to)) continue
    out.push({ key, label: entry(key)?.label || key, from: from ?? null, to: String(to), fromLabel: valueLabel(key, from), toLabel: valueLabel(key, to) })
  }
  return out
}

// ---- trigger modes ----------------------------------------------------------------------------
// The guide describes no way to read the mode back: its query list only names a '>' query, "What is the PAP sub
// command", without an example (p. 240). The Lab tries it (readTriggerMode in device.js). serialTrigger: QuickIMS
// can trigger the scanner in this mode (any manual trigger mode, p. 242).
export const TRIGGER_MODES = [
  {
    id: 'PAPHHF', label: 'Manual trigger – Normal', page: 82, default: true, serialTrigger: true,
    help: 'Scans while the trigger is pulled, until a code is read. Good speed and the longest working range.',
  },
  {
    id: 'PAPHHS', label: 'Manual trigger – Enhanced', page: 82, serialTrigger: true,
    help: 'Highest scan speed with slightly less working range than Normal.',
  },
  {
    id: 'PAPTPR', label: 'Presentation', page: 85,
    help: 'Hands-free: the lights stay dim until a code is presented, then the scanner reads it. Needs enough room light.',
  },
  {
    id: 'PAPSPN', label: 'Streaming presentation – Normal', page: 91,
    help: 'Hands-free: the illumination stays on all the time and searches for codes continuously.',
  },
  {
    id: 'PAPSPE', label: 'Streaming presentation – Enhanced', page: 91,
    help: 'Like Streaming – Normal: faster, with slightly less working range.',
  },
]
export const TRIGGER_MODE_IDS = TRIGGER_MODES.map((m) => m.id)

// ---- actions (commands without a stored value to read back) -------------------------------
export const ACTIONS = {
  addCrSuffix: {
    body: 'VSUFCR', page: 125, label: 'Add a CR suffix to every scan',
    help: 'QuickIMS uses the CR to know where a scan ends. Clears all other suffixes first.',
  },
  clearSuffixes: { body: 'SUFCA2', page: 126, label: 'Remove all suffixes' },
  aimIdOn: {
    body: 'PRECA2,BK2995C81', page: 124, label: 'Send the AIM ID before every scan',
    help: 'The AIM ID (e.g. ]C1, ]d2, ]Q3) tells QuickIMS the symbology, which helps to detect GS1 data. QuickIMS removes it from the scanned text. Clears all other prefixes first.',
  },
  clearPrefixes: { body: 'PRECA2', page: 125, label: 'Remove all prefixes' },
  centeringOn: { body: 'DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49', page: 97, label: 'Single code centering' },
  centeringOff: { body: 'DECWIN0', page: 98, label: 'Centering off' },
  keyboardMode: {
    body: 'PAP124', page: 11, label: 'Switch the scanner to USB keyboard mode', danger: true,
    help: 'The scanner then types like a keyboard and the serial port disappears. To come back, scan the "USB Serial" code (User Guide p. 12).',
  },
  usbSerial: { body: 'TRMUSB130', page: 12, label: 'USB Serial mode (COM port)' },
  showRevision: { body: 'REVINF', page: 235, label: 'Show software revision' },
  listApps: { body: 'PLGINF', page: 236, label: 'List apps' },
  removeCustomDefaults: { body: 'DEFOVR', page: 238, label: 'Remove custom defaults', danger: true },
  activateDefaults: { body: 'DEFALT', page: 238, label: 'Activate defaults', danger: true },
}

/** Factory reset = two commands, in this order (User Guide p. 238). */
export const FACTORY_RESET = ['DEFOVR', 'DEFALT']

// ---- presets / profiles -------------------------------------------------------------------
export const CODE_PRESETS = {
  carrier: {
    label: 'Carrier labels', settings: { MAXENA: '1', PDFENA: '1' },
    help: 'UPS labels carry a MaxiCode, FedEx labels a PDF417.',
  },
}

export const RECOMMENDED = {
  label: 'Recommended for QuickIMS',
  settings: { MAXENA: '1' },
  actions: ['VSUFCR'],
  help: 'CR after every scan (clears other suffixes) and MaxiCode on for UPS labels.',
}

export const PROFILE_FORMAT = 'quickims-honeywell-settings'

/** Profile (JSON-ready) of the catalog values read from a scanner. */
export function exportProfile(values, identity = null) {
  const settings = {}
  for (const e of CATALOG) if (values?.[e.key] !== undefined) settings[e.key] = String(values[e.key])
  return {
    format: PROFILE_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    scanner: identity ? { model: identity.model || '', serialNumber: identity.serialNumber || '', firmware: identity.firmware || '' } : null,
    settings,
  }
}

/**
 * Read a profile (object or JSON text). Only catalog keys with valid values are kept.
 * -> { settings, unknown: [key], invalid: [{ key, error }], error }
 */
export function parseProfile(input) {
  let data = input
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input)
    } catch {
      return { settings: {}, unknown: [], invalid: [], error: 'This file is not valid JSON.' }
    }
  }
  const raw = data?.settings && typeof data.settings === 'object' ? data.settings : data
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { settings: {}, unknown: [], invalid: [], error: 'No settings found in this file.' }
  const settings = {}
  const unknown = []
  const invalid = []
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'format' || k === 'version' || k === 'exportedAt' || k === 'scanner') continue
    const key = k.toUpperCase()
    if (!BY_KEY[key]) {
      unknown.push(k)
      continue
    }
    const chk = validateValue(key, v)
    if (chk.ok) settings[key] = chk.value
    else invalid.push({ key, error: chk.error })
  }
  return { settings, unknown, invalid, error: Object.keys(settings).length ? '' : 'No known scanner settings found in this file.' }
}
