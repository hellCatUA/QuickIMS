// Sound presets for the scanner's good-read and error beeps, preset matching, and an
// approximate preview on the computer. The guide documents only pitch, a Normal/Short length,
// the number of beeps and a volume level - the preview is an approximation, not a recording.
// No DOM at module level: the tone player is plugged in by feedback.js (ui.js playTone).

let tonePlayer = null
/** fn(freq, ms, when, type, gain) -> false when nothing could be played. */
export function setTonePlayer(fn) {
  tonePlayer = typeof fn === 'function' ? fn : null
}

export const GOOD_KEYS = ['BEPBEP', 'BEPFQ1', 'BEPBIP', 'BEPRPT']
export const ERROR_KEYS = ['BEPFQ2', 'BEPERR']

// values: what picking the preset sets; match (optional): the values that identify it (default: values).
export const GOOD_PRESETS = [
  { id: 'standard', label: 'Standard beep (Honeywell default)', values: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1' } },
  {
    id: 'double', label: 'Double beep — closest to the setup-code sound', values: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '2' },
    help: 'The User Guide describes the setup-code sound only for the cordless 1962 ("2 beeps" for a successful menu change, p. 42), without pitch or length; for the corded 1960g it gives no description. Double beep is the closest documented setting - compare by ear.',
  },
  { id: 'chirp', label: 'Short high chirp', values: { BEPBEP: '1', BEPFQ1: '4200', BEPBIP: '1', BEPRPT: '1' } },
  { id: 'low', label: 'Low beep', values: { BEPBEP: '1', BEPFQ1: '1600', BEPBIP: '0', BEPRPT: '1' } },
  { id: 'triple', label: 'Three short beeps', values: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '1', BEPRPT: '3' } },
  {
    // the light is a setting of its own (BEPLED, p. 80): picking this tile turns it on, as its name promises
    id: 'silent', label: 'Light only (no beep)', values: { BEPBEP: '0', BEPLED: '1' }, match: { BEPBEP: '0' },
    help: 'Turns the good-read beep off and the good-read light on; error and menu beeps stay audible (p. 78).',
  },
]

export const ERROR_PRESETS = [
  { id: 'razz', label: 'Razz (Honeywell default)', values: { BEPFQ2: '250', BEPERR: '1' } },
  { id: 'razz2', label: 'Double razz', values: { BEPFQ2: '250', BEPERR: '2' } },
  { id: 'medium', label: 'Medium tone', values: { BEPFQ2: '3250', BEPERR: '1' } },
  { id: 'high', label: 'High tone', values: { BEPFQ2: '4200', BEPERR: '1' } },
]

export function presetById(presets, id) {
  return presets.find((p) => p.id === id) || null
}

/**
 * Which preset the values match: its id, 'custom' when none matches, or null when a value the
 * presets depend on is not known yet (not read from the scanner).
 */
export function matchPreset(values, presets) {
  const v = values || {}
  for (const p of presets) {
    if (Object.entries(p.match || p.values).every(([k, want]) => v[k] !== undefined && v[k] !== null && String(v[k]) === want)) return p.id
  }
  const keys = new Set(presets.flatMap((p) => Object.keys(p.match || p.values)))
  // With the good-read beep off only BEPBEP matters (the 'silent' preset matched above).
  for (const k of keys) if (v[k] === undefined || v[k] === null) return null
  return 'custom'
}

/** Preview parameters from scanner values. kind: 'good' | 'error'. */
export function soundOf(values = {}, kind = 'good') {
  const num = (x, d) => (x === undefined || x === null || x === '' || Number.isNaN(Number(x)) ? d : Number(x))
  const volume = num(values.BEPLVL, 3)
  if (kind === 'error') return { kind, freq: num(values.BEPFQ2, 250), short: false, count: num(values.BEPERR, 1), volume }
  return { kind, freq: num(values.BEPFQ1, 2700), short: String(values.BEPBIP) === '1', count: num(values.BEPRPT, 1), volume: String(values.BEPBEP) === '0' ? 0 : volume }
}

const GAIN = [0, 0.025, 0.05, 0.09] // Off, Low, Medium, High

/**
 * Approximate the scanner sound on the computer speaker ("approximate preview on this computer").
 * Normal beep ≈ 120 ms, short ≈ 50 ms, gap ≈ 90 ms; razz (≤ 400 Hz) ≈ 300 ms sawtooth.
 * -> true when something was played; false for volume 0 or without Web Audio.
 */
export function previewSound({ freq = 2700, short = false, count = 1, volume = 3, kind = 'good' } = {}) {
  const level = Math.round(Number(volume))
  if (level === 0) return false
  if (!tonePlayer) return false
  const gain = GAIN[Math.max(1, Math.min(3, Number.isFinite(level) ? level : 3))]
  const f = Math.max(100, Math.min(12000, Number(freq) || 2700))
  const n = Math.max(1, Math.min(9, Math.round(Number(count)) || 1))
  const razz = kind === 'error' && f <= 400
  const ms = razz ? 300 : kind === 'error' ? 200 : short ? 50 : 120
  const type = razz ? 'sawtooth' : 'square'
  let played = false
  let t = 0
  for (let i = 0; i < n; i++) {
    try {
      if (tonePlayer(f, ms, t, type, gain) !== false) played = true
    } catch {
      return false
    }
    t += (ms + 90) / 1000
  }
  return played
}

/** Preview straight from scanner values (draft or current). */
export function previewValues(values, kind = 'good') {
  return previewSound(soundOf(values, kind))
}
