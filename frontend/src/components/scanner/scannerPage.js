// Shared state of the scanner settings page (views/ScannerView.vue and the tab components in this
// folder). Module state, so it survives tab switches (and leaving the page):
//  - drafts: unsaved changes per tab, kept as a patch over the scanner's own values. "Try" sends
//    draft values temporarily ('!', lost at power-off) and remembers what the scanner used before,
//    so Discard, closing a test or leaving the page can put that back. Leaving the page keeps the
//    drafts but says so (useLeaveGuard); a reload or closing the tab asks first (they would be lost).
//  - which settings were already read from the scanner (active and saved table)
//  - the scans that arrived while the page was open (they do not open the scan page here)
import { computed, onBeforeUnmount, onMounted, reactive, watch } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { onScan } from '@/lib/scanner/bus'
import { TRIGGER_MODES, applySettings, entry, hw, readSettings, restoreAllTests, valueLabel } from '@/lib/scanner/honeywell'
import { toast } from '@/lib/ui'

const known = (v) => v !== undefined && v !== null

// Window bounds of "single code centering" (User Guide p. 97).
export const CENTERING_BOUNDS = ['DECTOP', 'DECBOT', 'DECLFT', 'DECRGT']

// ---- reading settings -------------------------------------------------------------------------
const attempted = { active: new Set(), saved: new Set() }

/** Resolves once no scanner command has been running for `quietMs` (at the latest after `maxMs`). */
export function whenIdle(quietMs = 250, maxMs = 15000) {
  return new Promise((resolve) => {
    const start = Date.now()
    let quietSince = hw.busy ? 0 : start
    const tick = () => {
      const now = Date.now()
      if (hw.busy) quietSince = 0
      else if (!quietSince) quietSince = now
      if ((quietSince && now - quietSince >= quietMs) || now - start >= maxMs) return resolve()
      setTimeout(tick, 50)
    }
    tick()
  })
}

/**
 * Read the settings the scanner has not reported yet, from the active and the saved table.
 * Keys are asked once per connection (unless `force`); unsupported keys (ENQ) are skipped.
 * -> number of values read
 */
export async function ensureRead(keys, { force = false, tables = ['active', 'saved'] } = {}) {
  let read = 0
  for (const table of tables) {
    if (hw.status !== 'ready') break
    const target = table === 'saved' ? hw.saved : hw.values
    const want = [...new Set(keys)].filter((k) => !hw.unsupported[k] && (force || (!known(target[k]) && !attempted[table].has(k))))
    if (!want.length) continue
    want.forEach((k) => attempted[table].add(k))
    const got = await readSettings(want, { table })
    read += Object.keys(got).length
  }
  return read
}

/** In a tab component: read `keys` when it is shown and whenever the scanner becomes ready. */
export function useScannerKeys(keys) {
  let alive = true
  const load = async () => {
    await whenIdle()
    if (alive && hw.status === 'ready') await ensureRead(keys)
  }
  onMounted(load)
  watch(
    () => hw.status,
    (s) => s === 'ready' && load(),
  )
  onBeforeUnmount(() => (alive = false))
}

// ---- derived settings (shown as one control, but not one scanner key) ----------------------------
const scannerValue = (k) => (known(hw.saved[k]) ? String(hw.saved[k]) : known(hw.values[k]) ? String(hw.values[k]) : null)

/** '1' when single code centering is on (centering window 49-51 %), '0', or null when unknown. */
export function centeringOnScanner() {
  const win = scannerValue('DECWIN')
  if (win === '0') return '0'
  if (win !== '1') return null
  const b = Object.fromEntries(CENTERING_BOUNDS.map((k) => [k, scannerValue(k)]))
  if (Object.values(b).some((v) => v === null)) return null
  return b.DECTOP === '49' && b.DECBOT === '51' && b.DECLFT === '49' && b.DECRGT === '51' ? '1' : '0'
}

const DERIVED = {
  CENTERING: centeringOnScanner,
  TRIGGER_MODE: () => null, // not read back: the guide describes no way (only a '>' query without an example, p. 240)
}

/** Label of one change for the save bar. -> { key, label, fromLabel, toLabel } */
export function describeChange(key, from, to) {
  if (key === 'TRIGGER_MODE') {
    const name = (id) => TRIGGER_MODES.find((m) => m.id === id)?.label || id || 'unknown'
    return { key, label: 'Trigger mode', fromLabel: hw.lastTriggerMode ? `${name(hw.lastTriggerMode)} (last set by QuickIMS)` : 'unknown', toLabel: name(to) }
  }
  if (key === 'CENTERING') {
    const onOff = (v) => (v === '1' ? 'On' : v === '0' ? 'Off' : 'unknown')
    return { key, label: 'Single code centering', fromLabel: onOff(from), toLabel: onOff(to) }
  }
  return { key, label: entry(key)?.label || key, fromLabel: valueLabel(key, from), toLabel: valueLabel(key, to) }
}

// ---- drafts ---------------------------------------------------------------------------------------
const drafts = {}

/** The draft of one tab ('sounds' | 'scanning' | 'codes'), created on first use. */
export function useDraft(id) {
  if (!drafts[id]) drafts[id] = createDraft(id)
  return drafts[id]
}

function createDraft(id) {
  const values = reactive({}) // key -> data string (not saved yet)
  const tried = reactive({}) // key -> what the scanner used before QuickIMS tried a draft value
  const unsure = reactive({}) // key -> true when a try got no clear answer (time-out)
  const flags = reactive({ saving: false, trying: false })
  let restoring = null

  /** The value the scanner keeps after a power-off, as far as QuickIMS knows (null = unknown). */
  function committed(key) {
    if (key in DERIVED) return DERIVED[key]()
    if (known(hw.saved[key])) return String(hw.saved[key])
    if (known(tried[key])) return String(tried[key])
    return known(hw.values[key]) ? String(hw.values[key]) : null
  }
  const get = (key) => (key in values ? values[key] : committed(key))
  /** Change a value in the draft; going back to the scanner's value removes it from the draft. */
  function set(key, value) {
    if (value === null || value === undefined || String(value) === committed(key)) delete values[key]
    else values[key] = String(value)
  }
  const put = (key, value) => (values[key] = String(value))
  const setMany = (obj) => Object.entries(obj || {}).forEach(([k, v]) => set(k, v))
  function clear(keys) {
    for (const k of keys || Object.keys(values)) delete values[k]
  }

  const changes = computed(() => {
    const out = {}
    for (const [k, v] of Object.entries(values)) if (v !== committed(k)) out[k] = v
    return out
  })
  const summary = computed(() => Object.entries(changes.value).map(([k, v]) => describeChange(k, committed(k), v)))

  /** Forget tries without putting anything back (all, or `keys`): the scanner keeps those values. */
  function forgetTried(keys) {
    for (const k of keys || Object.keys(tried)) {
      delete tried[k]
      delete unsure[k]
    }
  }

  /** Send values temporarily ('!'); remembers the scanner's previous values for restore(). */
  async function tryValues(wanted) {
    const keys = Object.keys(wanted || {})
    const missing = keys.filter((k) => !known(hw.values[k]))
    if (missing.length) await readSettings(missing)
    const delta = {}
    const skipped = []
    for (const k of keys) {
      const want = wanted[k]
      if (!known(want)) continue
      if (!known(hw.values[k])) {
        skipped.push(k) // unknown current value: it could not be put back, so it is not tried
        continue
      }
      if (String(want) === String(hw.values[k]) && !unsure[k]) continue
      if (!(k in tried)) tried[k] = String(hw.values[k])
      delta[k] = String(want)
    }
    if (!Object.keys(delta).length) return { status: 'ack', perKey: {}, skipped, sent: false }
    flags.trying = true
    try {
      const r = await applySettings(delta, { temporary: true })
      for (const k of Object.keys(delta)) {
        const s = r.perKey[k]
        if (s === 'ack' || s === 'nak' || s === 'enq') delete unsure[k]
        else unsure[k] = true // no clear answer: the scanner may or may not use it
      }
      return { ...r, skipped, sent: true }
    } finally {
      flags.trying = false
    }
  }
  /** Try the draft values of `keys` on the scanner (temporarily). */
  const tryKeys = (keys) => tryValues(Object.fromEntries(keys.map((k) => [k, get(k)])))

  /** Put back what the scanner used before the last tries (temporarily, like the tries). */
  function restore() {
    if (restoring) return restoring
    const back = {}
    for (const [k, v] of Object.entries(tried)) if (known(v) && (unsure[k] || String(hw.values[k]) !== v)) back[k] = v
    if (!Object.keys(back).length) {
      forgetTried()
      return Promise.resolve({ status: 'ack', perKey: {} })
    }
    restoring = (async () => {
      try {
        const r = await applySettings(back, { temporary: true })
        for (const k of Object.keys(tried)) {
          if (!(k in back) || r.perKey[k] === 'ack') {
            delete tried[k]
            delete unsure[k]
          }
        }
        return r
      } catch (e) {
        return { status: 'error', perKey: {}, error: e?.message || String(e) }
      } finally {
        restoring = null
      }
    })()
    return restoring
  }

  /**
   * Save changes permanently ('.'); saved keys leave the draft. Tries of other keys are undone
   * unless `undoOtherTries` is false.
   */
  async function saveChanges(ch, { undoOtherTries = true } = {}) {
    const keys = Object.keys(ch || {})
    if (!keys.length) {
      if (undoOtherTries && Object.keys(tried).length) await restore()
      return { status: 'ack', perKey: {} }
    }
    flags.saving = true
    try {
      const r = await applySettings(ch)
      for (const k of keys) {
        if (r.perKey[k] === 'ack') {
          delete values[k]
          delete tried[k]
          delete unsure[k]
        }
      }
      if (undoOtherTries && Object.keys(tried).length) await restore()
      return r
    } finally {
      flags.saving = false
    }
  }
  const save = () => saveChanges({ ...changes.value })

  /** Drop the draft and put back what the scanner used before any try. */
  function discard() {
    clear()
    return restore()
  }

  return reactive({
    id,
    values,
    tried,
    flags,
    changes,
    summary,
    dirty: computed(() => Object.keys(changes.value).length > 0),
    count: computed(() => Object.keys(changes.value).length),
    testing: computed(() => Object.keys(tried).length > 0),
    busy: computed(() => flags.saving || flags.trying),
    committed,
    get,
    set,
    put,
    setMany,
    clear,
    tryValues,
    tryKeys,
    restore,
    saveChanges,
    save,
    discard,
    forgetTried,
  })
}

// ---- unsaved drafts: say so when leaving ------------------------------------------------------------
const DRAFT_TABS = [
  { id: 'sounds', label: 'Sounds' },
  { id: 'scanning', label: 'Scanning' },
  { id: 'codes', label: 'Codes' },
]
/** Tabs with unsaved changes: [{ id, label, count }]. */
export function unsavedTabs() {
  return DRAFT_TABS.filter((t) => drafts[t.id]?.dirty).map((t) => ({ ...t, count: drafts[t.id].count }))
}
if (typeof window !== 'undefined' && window.addEventListener) {
  // A reload or closing the tab loses the drafts (they live in this page only): the browser asks first.
  window.addEventListener('beforeunload', (e) => {
    if (!unsavedTabs().length) return
    e.preventDefault()
    e.returnValue = ''
  })
}

/**
 * In the scanner page: leaving it keeps unsaved changes for later (they survive inside QuickIMS), but a toast says
 * so, with a way back to the tab.
 */
export function useLeaveGuard() {
  const router = useRouter()
  onBeforeRouteLeave((to) => {
    const tabs = unsavedTabs()
    if (!tabs.length || to.path === '/me/scanner') return
    const n = tabs.reduce((sum, t) => sum + t.count, 0)
    const where = tabs.map((t) => t.label).join(', ')
    // the plain toast colors: readable in both themes (white on the dark theme's amber is not)
    toast(`${n} unsaved scanner ${n === 1 ? 'change' : 'changes'} (${where}): kept until you save or discard ${n === 1 ? 'it' : 'them'}.`, '', {
      duration: 9000,
      action: { label: 'Back to scanner settings', run: () => router.push({ path: '/me/scanner', query: { tab: tabs[0].id } }) },
    })
  })
}

/** Put back everything QuickIMS is trying on the scanner (all tabs and the Lab's sound tests). */
export function restoreScanner() {
  return Promise.all([...Object.values(drafts).map((d) => d.restore()), restoreAllTests()])
}

let lastSerial = null
watch(
  () => hw.status,
  (s) => {
    if (s === 'disconnected' || s === 'checking') {
      attempted.active.clear()
      attempted.saved.clear()
    }
    // Unplugged (power lost) or the port was closed: temporary values are gone or were put back.
    if (s === 'disconnected') for (const d of Object.values(drafts)) d.forgetTried()
  },
)
watch(
  () => hw.identity?.serialNumber,
  (sn) => {
    if (!sn) return
    // Another scanner: its own settings, so the drafts of the previous one do not apply.
    if (lastSerial && sn !== lastSerial) {
      for (const d of Object.values(drafts)) {
        d.clear()
        d.forgetTried()
      }
    }
    lastSerial = sn
  },
)
if (typeof window !== 'undefined' && window.addEventListener) {
  // Best effort: closing the tab must not leave a tried sound on the scanner.
  window.addEventListener('pagehide', () => {
    for (const d of Object.values(drafts)) if (d.testing) d.restore()
  })
}

// ---- results ---------------------------------------------------------------------------------------
export const STATUS_TEXT = {
  ack: 'done',
  nak: 'value out of range (NAK)',
  enq: 'not supported by this scanner (ENQ)',
  mixed: 'only partly accepted',
  timeout: 'no reply from the scanner',
  disconnected: 'the scanner is not connected',
  error: 'could not be sent',
  cancelled: 'canceled',
}

/** Text for the keys of an applySettings() result that were not accepted, or '' when all were. */
export function problemsOf(result) {
  return Object.entries(result?.perKey || {})
    .filter(([, s]) => s !== 'ack')
    .map(([k, s]) => `${describeChange(k).label}: ${STATUS_TEXT[s] || s}`)
    .join(', ')
}

// ---- scans while the page is open --------------------------------------------------------------
export const pageScans = reactive([])

/** In the page: capture scans (they are listed instead of opening the scan page). */
export function useScanCapture() {
  let off = null
  onMounted(() => {
    off = onScan(
      ({ value, source }) => {
        pageScans.unshift({ value, source, at: Date.now() })
        if (pageScans.length > 20) pageScans.splice(20)
      },
      { allowRepeat: true },
    )
  })
  onBeforeUnmount(() => off?.())
}

/** Scanned text with control characters made visible. */
export function visibleText(s) {
  const names = { '\x1d': '⟨GS⟩', '\x1e': '⟨RS⟩', '\x04': '⟨EOT⟩', '\t': '⟨TAB⟩', '\r': '⟨CR⟩', '\n': '⟨LF⟩', '\x1b': '⟨ESC⟩' }
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\x00-\x1f\x7f]/g, (c) => names[c] || `⟨0x${c.charCodeAt(0).toString(16).padStart(2, '0')}⟩`)
}

// ---- sound descriptions -------------------------------------------------------------------------
const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`

/** '2 beeps · 2700 Hz · normal' for good-read values (BEPBEP, BEPFQ1, BEPBIP, BEPRPT; BEPLED without a beep). */
export function goodSoundText(v = {}) {
  if (String(v.BEPBEP) === '0') return String(v.BEPLED) === '0' ? 'No beep · no light' : 'No beep · light only'
  if (!known(v.BEPFQ1) || !known(v.BEPRPT) || !known(v.BEPBIP)) return 'Not read yet'
  return `${plural(v.BEPRPT, 'beep')} · ${v.BEPFQ1} Hz · ${String(v.BEPBIP) === '1' ? 'short' : 'normal'}`
}

/** '1 beep · 250 Hz (razz)' for error values (BEPFQ2, BEPERR). */
export function errorSoundText(v = {}) {
  if (!known(v.BEPFQ2) || !known(v.BEPERR)) return 'Not read yet'
  return `${plural(v.BEPERR, 'beep')} · ${v.BEPFQ2} Hz${String(v.BEPFQ2) === '250' ? ' (razz)' : ''}`
}

// ---- "Prepare scanner for QuickIMS" (remembered per scanner, in this browser) ---------------------
const PREPARED_KEY = 'qims.honeywell.prepared'
export const prepared = reactive(readPrepared())
function readPrepared() {
  try {
    return JSON.parse(localStorage.getItem(PREPARED_KEY) || '{}') || {}
  } catch {
    return {}
  }
}
export function markPrepared() {
  prepared[hw.identity?.serialNumber || 'default'] = new Date().toISOString()
  try {
    localStorage.setItem(PREPARED_KEY, JSON.stringify(prepared))
  } catch {
    /* private mode */
  }
}
export function preparedAt() {
  return prepared[hw.identity?.serialNumber || 'default'] || null
}
/** Forget it again (a factory reset erases the CR suffix with every other setting). */
export function forgetPrepared(serialNumber = hw.identity?.serialNumber) {
  delete prepared[serialNumber || 'default']
  try {
    localStorage.setItem(PREPARED_KEY, JSON.stringify(prepared))
  } catch {
    /* private mode */
  }
}
