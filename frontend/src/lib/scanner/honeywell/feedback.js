// QuickIMS confirmation sounds on the scanner: app events (ok / warn / error / read / double) become BEL
// beeps on the scanner (needs "Beep on BEL", BELBEP1), instead of or in addition to the
// computer speaker. Installs a sound router into ui.js.
import { playTone, setSoundRouter } from '../../ui.js'
import { applySettings, bel, hw } from './device.js'
import { hwSettings } from './settings.js'
import { setTonePlayer } from './sounds.js'

export const FEEDBACK_KINDS = ['ok', 'warn', 'error', 'read', 'double']
export const FEEDBACK_MODES = [
  { id: 'computer', label: 'Computer speaker only' },
  { id: 'scanner', label: 'Scanner beeps from QuickIMS' },
  { id: 'both', label: 'Both' },
]

setTonePlayer(playTone)

/** Number of BEL beeps for an event (0 = none). */
export function feedbackPattern(kind) {
  return Math.max(0, Math.min(9, Math.round(Number(hwSettings.feedback.patterns?.[kind]) || 0)))
}

/** The pause between the beeps of an event's pattern (ms): its own (feedback.gapsMs[kind]) when not 0, else the shared one. */
export function feedbackGap(kind) {
  const own = Math.round(Number(hwSettings.feedback.gapsMs?.[kind]) || 0)
  return own > 0 ? own : hwSettings.feedback.gapMs
}

/**
 * The ui.js sound router: decides per event whether the computer still plays its tones. The
 * scanner can only beep with "Beep on BEL" on: while it is off (e.g. after a factory reset) the
 * computer plays the confirmation instead of nobody, and while it is not known yet (not read from
 * the scanner) both play. A read by something else (the camera, a keyboard-mode scanner) is
 * confirmed on the computer as in "Computer speaker only": the COM scanner read nothing.
 * source: where the scan came from ('serial', 'keyboard', 'camera', 'manual' as on the scan bus; '' = not known, taken
 * as the COM scanner's). Callers pass the source of the scan they confirm.
 */
export function routeFeedback(kind, source = '') {
  const fb = hwSettings.feedback
  if (kind === 'read' && source && source !== 'serial') return { computer: true }
  const belState = hw.values.BELBEP
  if (fb.mode !== 'computer' && hw.status === 'ready' && belState !== '0') {
    const n = feedbackPattern(kind)
    if (n > 0) bel(n, feedbackGap(kind)).catch(() => {}) // queued: patterns of consecutive scans never interleave
    return { computer: fb.mode === 'both' || belState !== '1' }
  }
  return { computer: true }
}

/** Call once at startup (main.js). */
export function installScannerFeedback() {
  setTonePlayer(playTone)
  setSoundRouter(routeFeedback)
}

/**
 * Change the confirmation mode. The scanner modes need Beep on BEL, which is then turned on
 * (saved). -> applySettings result, or null when nothing had to be sent.
 */
export async function setFeedbackMode(mode) {
  if (!FEEDBACK_MODES.some((m) => m.id === mode)) throw new Error(`Unknown feedback mode: ${mode}`)
  hwSettings.feedback.mode = mode
  if (mode !== 'computer' && hw.status === 'ready' && hw.values.BELBEP !== '1') return applySettings({ BELBEP: '1' })
  return null
}

/** The scanner's own good-read beep (BEPBEP), saved. Error and menu beeps are not affected. */
export function setOwnGoodReadBeep(on) {
  return applySettings({ BEPBEP: on ? '1' : '0' })
}

/** Play an event's pattern on the scanner now, with the event's own pause (test buttons). -> true when sent */
export function testScannerFeedback(kind) {
  const n = feedbackPattern(kind)
  if (!n) return Promise.resolve(false)
  return bel(n, feedbackGap(kind))
}
