// Burst join for scan handlers (design F3a). The COM scanner sends a multi-line 2D code as one line per CR/LF
// (stream.js, serial.js), a few milliseconds apart; joinBursts() turns lines from source 'serial' that arrive less than
// `ms` apart into one scan, joined with '\n', so a scan rule can read every value of the code. A person cannot pull the
// trigger twice that fast. Keyboard-mode, camera and typed scans pass at once (the wedge emits a line at each Enter,
// 100-300 ms apart, and the camera returns the whole code). A joined scan that no scan rule fits is split back into its
// lines, handled one by one in order - so without rules every page routes exactly as before.
//   off = onScan(joinBursts(onScanned, { typeId: () => form.typeId }))   // then off() and handler.cancel() on unmount
import { applyRules, prepareScan } from '../scan/rules.js'
import { store } from '../store.js'
import { feedback, toast } from '../ui.js'

// A failing handler is reported the way the scan bus does (bus.js).
function report(err) {
  console.error('Scan handler failed', err)
  feedback.error()
  toast(err?.message || 'Could not process the scan', 'err')
}

/**
 * Wrap a scan bus handler ({value, source, ...}) -> a handler to register with onScan().
 * options: ms - the longest pause between two lines of one code (60); typeId - the item type the rules are tried for
 * (a value or a function; null = every enabled rule); fits(text) - decides whether a joined scan stays joined
 * (default: a rule of store.scanRules fits it for typeId).
 * The returned handler also has flush() (handle waiting lines now) and cancel() (drop them, e.g. when the page closes).
 * What it returns resolves once the handler calls it made are done, and never rejects: errors are reported here.
 */
export function joinBursts(handler, { ms = 60, typeId = null, fits = null } = {}) {
  let lines = []
  let first = null // the first line's scan (its other keys are passed on)
  let timer = null

  const keepJoined = (text) => {
    try {
      if (typeof fits === 'function') return !!fits(text)
      const type = typeof typeId === 'function' ? typeId() : typeId
      return !!applyRules(prepareScan(text), store.scanRules, { typeId: type })
    } catch (e) {
      console.warn('Scan rules failed on a joined scan', e)
      return false
    }
  }
  const call = (scan) => {
    try {
      const r = handler(scan)
      if (r && typeof r.then === 'function') return r.then(() => {}, report)
    } catch (err) {
      report(err)
    }
    return Promise.resolve()
  }

  // The waiting lines, now: one scan when they are one line or a rule fits them joined, else each line in order (each
  // handler call starts when the one before returned, as the bus would have called them - a handler that waits for
  // the network does not hold up the next scans).
  function flush() {
    clearTimeout(timer)
    timer = null
    if (!lines.length) return Promise.resolve()
    const got = lines
    const base = first
    lines = []
    first = null
    if (got.length === 1) return call({ ...base, value: got[0] })
    const joined = got.join('\n')
    if (keepJoined(joined)) return call({ ...base, value: joined })
    return Promise.all(got.map((value) => call({ ...base, value }))).then(() => {})
  }

  const joiner = (scan) => {
    const s = scan && typeof scan === 'object' ? scan : { value: scan }
    if (s.source === 'serial') {
      lines.push(String(s.value ?? ''))
      first ||= s
      clearTimeout(timer)
      timer = setTimeout(() => flush(), ms)
      return undefined
    }
    // anything else passes at once - after lines still waiting, so scans keep their order
    if (lines.length) {
      const waiting = flush()
      return Promise.all([waiting, call(s)]).then(() => {})
    }
    return call(s)
  }
  joiner.flush = flush
  joiner.cancel = () => {
    clearTimeout(timer)
    timer = null
    lines = []
    first = null
  }
  return joiner
}
