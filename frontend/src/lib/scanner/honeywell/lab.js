// Lab: probes that find out what this scanner really does where the User Guide is silent, the
// helpers behind the sound tests, and the report for "Copy report". Every probe restores what
// it changed (temporary '!' values go back to the previous active value).
import { reactive } from 'vue'
import { onScan } from '../bus.js'
import { serial } from '../serial.js'
import {
  applySettings,
  bel,
  capturePhoto,
  command,
  hw,
  hwLog,
  photoSizeText,
  readSettings,
  readTriggerMode,
  restoreTarget,
  restoreTemporary,
  retryRestores,
  revinf,
  takeOverRestores,
  setCaps,
  trigger,
} from './device.js'
import { TRIGGER_MODES } from './catalog.js'
import { visible } from './protocol.js'
import { hwSettings } from './settings.js'

export const PROBES = [
  { id: 'commands', title: 'Commands and replies', kind: 'auto', help: 'Asks for the volume (BEPLVL?) and records how the reply is framed: echoed prefix, bytes after the reply.' },
  { id: 'identity', title: 'Scanner information', kind: 'auto', help: 'Reads model, serial number and firmware (REVINF).' },
  { id: 'customPitch', title: 'Custom beep pitch', kind: 'auto', help: 'Checks whether pitches other than the three presets are accepted (tried temporarily, then restored).' },
  { id: 'hostAck', title: 'Host acknowledgment', kind: 'auto', help: 'Checks whether this scanner knows the Host ACK commands (documented for the cordless 1962 only). Host ACK is never turned on.' },
  { id: 'bel', title: 'Beep on BEL', kind: 'ask', help: 'Turns Beep on BEL on temporarily, sends one BEL and asks what you heard.' },
  { id: 'belBeepOff', title: 'BEL with the good-read beep off', kind: 'ask', help: 'Does the BEL beep still sound when the scanner\'s own good-read beep is off? (temporary, restored)' },
  { id: 'menuSound', title: 'Setup-code sound on commands', kind: 'ask', help: 'Sends a command that changes nothing (temporary, then saved) and asks whether the scanner played its setup-code sound.' },
  {
    id: 'errorTone', title: 'Error sound test', kind: 'ask', experimental: true,
    help: 'Experimental: requires a data format for a moment (DFM_EN2, temporary, with the non-match error tone on) so the next scan is rejected with the error tone. Always restored, at the latest after 20 seconds or by unplugging the scanner.',
  },
  { id: 'photo', title: 'Photo', kind: 'auto', help: 'Takes a small photo right away and records format, size and timing.' },
  { id: 'trigger', title: 'Trigger from QuickIMS', kind: 'ask', help: 'Starts a scan from QuickIMS (SYN T CR) and asks whether the scanner lit up.' },
  {
    id: 'triggerQuery', title: 'Trigger mode query (">")', kind: 'auto', experimental: true, manual: true,
    help: 'Experimental, runs only on its own: sends the ">" query of the User Guide (p. 240, no example) alone, shows the reply, then checks that other commands still work. If it reports the trigger mode, the Scanning tab shows it.',
  },
]

// ---- the console's "ask first" list ----------------------------------------------------------------
// Commands that change the interface or reset settings (the serial port can disappear), or make the scanner wait
// for answers QuickIMS does not send. Every "Program the Interface" code of the User Guide's menu command table
// (p. 244: PAP_AT, PAPLTD, PAP232, PAPSPH, PAPSPT, PAP124, PAP125, PAP131, PAPRBY, PAPGLB, PAPBIO, PAPMAG,
// PAPWNX, PAPBTL, PAPWMA, TRMUSB…) except the trigger modes (PAPHHF, PAPHHS, PAPTPR, PAPSPN, PAPSPE).
export const CONSOLE_DANGER = [
  {
    re: /^DEFALT/i,
    why: 'activates the defaults: the custom defaults, or the factory defaults where there are none (User Guide p. 8, 238). With the factory defaults the scanner is a USB keyboard again (p. 3) and the serial port disappears.',
  },
  {
    re: /^DEFOVR/i,
    why: 'removes the custom defaults - the first step of the factory reset, before Activate Defaults (DEFALT, User Guide p. 238). The guide does not say what it changes on its own; a DEFALT after it resets the scanner to the factory defaults, a USB keyboard (p. 3) without the serial port.',
  },
  { re: /^PAPDFT/i, why: 'resets settings to the custom or factory defaults (documented for cordless scanners, p. 67, 244). The scanner can return to keyboard mode and the serial port disappear.' },
  { re: /^PAP(?!HHF|HHS|TPR|SPN|SPE)[A-Z0-9_&]{3}/i, why: 'changes the scanner interface (for example PAP124 = USB keyboard, PAP232 = RS232, User Guide p. 244). The serial port disappears and QuickIMS loses the connection.' },
  { re: /^TRM(?!USB130(\D|$))/i, why: 'changes the scanner interface. The serial port can disappear and QuickIMS loses the connection.' },
  { re: /^USBSPD1/i, why: 'turns on High Speed USB, which the User Guide says works only with cable CBL-500-120-S00-HS (p. 12). With another cable the connection may stop working.' },
  { re: /^HSTACK1/i, why: 'turns on Host ACK: the scanner then waits for an answer from the computer after every scan, which QuickIMS does not send (documented for cordless scanners only).' },
  { re: /^USBACK1/i, why: 'turns on ACK/NAK mode: the scanner then waits for an answer after every transmission, which QuickIMS does not send.' },
]

/**
 * The first dangerous item of a console command ('DEFALT', 'BEPLVL2;PAP124', 'PAPHHF,124' = PAPHHF and PAP124),
 * as { item, why }, or null. Queries ('PAP?', 'PAP>') are harmless.
 */
export function consoleDanger(body) {
  for (const part of String(body ?? '').split(';')) {
    let tag = ''
    const items = part.split(',')
    for (let i = 0; i < items.length; i++) {
      const raw = items[i].trim()
      if (!raw) continue
      const full = i === 0 ? raw : tag + raw
      if (i === 0) tag = raw.slice(0, 3)
      if (/[?^*>]$/.test(full)) continue
      const d = CONSOLE_DANGER.find((x) => x.re.test(full))
      if (d) return { item: full.toUpperCase(), why: d.why }
    }
  }
  return null
}

// Each probe can also be run directly: PROBES[i].run(ask) (same as runProbe(id, ask)).
for (const p of PROBES) p.run = (ask) => runProbe(p.id, ask)

const YES_NO = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
]
const YES_NO_UNSURE = [...YES_NO, { value: 'unsure', label: 'Not sure' }]
const yesNo = (a) => (a === 'yes' ? true : a === 'no' ? false : null)

/** results[id] = { status: 'ok'|'failed'|'skipped', summary, at } for this session; running = probe id */
export const labState = reactive({ running: null, results: {}, photoUrl: null })

async function activeValues(keys) {
  const missing = keys.filter((k) => hw.values[k] === undefined)
  if (missing.length) await readSettings(missing)
  return Object.fromEntries(keys.map((k) => [k, hw.values[k]]))
}

// Re-apply remembered active values temporarily (only the ones that were known and changed).
function restoreActive(before, changed = null) {
  const back = {}
  for (const [k, v] of Object.entries(before)) {
    if (v === undefined || v === null) continue
    if (changed && !(k in changed)) continue
    back[k] = v
  }
  if (!Object.keys(back).length) return Promise.resolve({ status: 'ack', perKey: {} })
  return applySettings(back, { temporary: true })
}

// ---- sound-test helpers (Sounds tab) -------------------------------------------------------
const activeTests = new Set()

/**
 * Try draft sound values on the scanner (temporary '!'). Remembers the current active values of
 * those keys. -> { result, restore(): Promise } - restore() re-applies them ('!'), once.
 */
export async function beginSoundTest(values) {
  const draft = Object.fromEntries(Object.entries(values || {}).map(([k, v]) => [k.toUpperCase(), String(v)]))
  const before = await activeValues(Object.keys(draft))
  const result = await applySettings(draft, { temporary: true })
  let restored = null
  const test = {
    result,
    before,
    restore() {
      if (!restored) {
        activeTests.delete(test)
        restored = restoreActive(before, draft)
      }
      return restored
    },
  }
  activeTests.add(test)
  return test
}

// What the scanner keeps doing while the error-sound test is not undone (texts for the toasts and the notices).
export const ERROR_TEST_RESTORE = {
  what: 'the error-sound test',
  problem: 'The scanner may still reject every scan with the error sound: it did not confirm the end of the error-sound test.',
  done: 'The error-sound test has ended - the scanner accepts scans again',
}

/**
 * Experimental error-sound test: DFM_EN2 ("Data Format Required, Keep Prefix/Suffix", User Guide
 * p. 145-146) makes a scan that matches no data format sound the error tone and not be sent.
 * That a scan with NO data format defined counts as a non-match is an inference - the Lab asks.
 * "Data Format Non-Match Error Tone Off" (DFMDEC1, p. 146-147) silences exactly that tone, so it
 * is turned on (DFMDEC0) for the test as well.
 * -> reactive { result, previous, state, restore(): Promise } - state: 'active' | 'restoring' | 'restored' |
 *    'failed' (the scanner did not confirm the restore: it stays in hw.restores and is retried; restore() again
 *    retries at once). Restored automatically after 20 s.
 */
export async function beginErrorToneTest({ autoRestoreMs = 20000 } = {}) {
  const got = await readSettings(['DFM_EN', 'DFMDEC'])
  if (got.DFM_EN === undefined) throw new Error('Could not read the data formatter setting (DFM_EN) - the error sound test was not started.')
  // an earlier test that could not be undone: put back what the scanner had before that one
  const previous = restoreTarget('DFM_EN', got.DFM_EN)
  const decBefore = restoreTarget('DFMDEC', got.DFMDEC)
  const change = { DFM_EN: '2' }
  const back = { DFM_EN: previous }
  if (decBefore !== undefined && decBefore !== '0') {
    change.DFMDEC = '0'
    back.DFMDEC = decBefore
  }
  const result = await applySettings(change, { temporary: true })
  if (result.perKey.DFM_EN === 'timeout') {
    // unknown whether it changed: put the old values back to be safe
    await restoreTemporary(back, { tests: change, ...ERROR_TEST_RESTORE })
    throw new Error('The scanner did not answer - the error sound test was not started.')
  }
  if (result.perKey.DFM_EN !== 'ack') {
    if (result.perKey.DFMDEC === 'ack') await restoreTemporary({ DFMDEC: back.DFMDEC }, { tests: { DFMDEC: '0' }, ...ERROR_TEST_RESTORE })
    throw new Error(`The scanner did not accept the test setting (DFM_EN2: ${result.perKey.DFM_EN}).`)
  }
  takeOverRestores(Object.keys(back)) // an earlier test that was not undone: this one puts those values back
  let restoring = null
  let timer = null
  const test = reactive({
    result,
    previous,
    state: 'active',
    restore() {
      if (restoring) return restoring
      clearTimeout(timer)
      const pending = () => Object.keys(back).some((k) => hw.restores[k])
      if (test.state === 'restored' || (test.state === 'failed' && !pending())) {
        // done (also when a later try in the background got the confirmation)
        test.state = 'restored'
        activeTests.delete(test)
        return Promise.resolve({ status: 'ack', perKey: {} })
      }
      // the first time: put the old values back; after a failure: send what still waits in hw.restores
      const run = test.state === 'failed' ? retryRestores() : restoreTemporary(back, { tests: change, ...ERROR_TEST_RESTORE })
      test.state = 'restoring'
      restoring = run
        .then((r) => {
          const ok = r.status === 'ack' && !pending()
          test.state = ok ? 'restored' : 'failed'
          if (ok) activeTests.delete(test)
          return ok ? { status: 'ack', perKey: r.perKey || {} } : { ...r, status: r.status === 'ack' ? 'timeout' : r.status }
        })
        .finally(() => (restoring = null))
      return restoring
    },
  })
  timer = setTimeout(() => {
    hwLog('info', `Error sound test: data formatter restored automatically after ${Math.round(autoRestoreMs / 1000)} s`)
    test.restore()
  }, autoRestoreMs)
  activeTests.add(test)
  return test
}

/** Undo every sound/error test that is still active (e.g. when leaving the page). */
export function restoreAllTests() {
  return Promise.all([...activeTests].map((t) => t.restore()))
}

if (typeof window !== 'undefined' && window.addEventListener) {
  // Best effort: closing the tab must not leave the scanner in a test state.
  window.addEventListener('pagehide', () => {
    if (activeTests.size) restoreAllTests()
    else if (Object.keys(hw.restores).length) retryRestores().catch(() => {})
  })
}

// ---- probes ---------------------------------------------------------------------------------
function trailerName(b) {
  if (!b?.length) return 'none'
  const s = visible(b)
  return { '⟨CR⟩⟨LF⟩': 'CRLF', '⟨CR⟩': 'CR', '⟨LF⟩': 'LF' }[s] || s
}
const skipped = (summary = 'Skipped') => ({ status: 'skipped', summary })
const failed = (summary) => ({ status: 'failed', summary })
const ok = (summary) => ({ status: 'ok', summary })

const RUNNERS = {
  async commands() {
    const r = await command('BEPLVL?', { storage: '!', settleMs: 150 })
    if (r.status === 'disconnected') return failed('The scanner is not connected.')
    if (r.status === 'timeout') {
      setCaps({ commands: false })
      return failed('No reply - the scanner does not answer commands (another interface mode, or not a Honeywell scanner).')
    }
    const replyTrailer = trailerName(r.trailer)
    // The reply itself shows whether the scanner sends the final '.'/'!' (the guide prints its
    // examples without it, User Guide p. 241-242). r.endedBy cannot tell: with a known item count
    // a reply also ends at its last status byte.
    const last = r.raw[r.raw.length - 1]
    const replyFinalMark = last === 0x2e || last === 0x21
    setCaps({ commands: true, replyPrefix: !!r.prefixEchoed, replyTrailer, replyFinalMark, commandMs: r.ms })
    return ok(`Reply in ${r.ms} ms: ${visible(r.raw)}${visible(r.trailer)} · prefix ${r.prefixEchoed ? 'echoed' : 'not echoed'} · after the reply: ${replyTrailer}${replyFinalMark ? '' : ' · no final "."'}`)
  },

  async identity() {
    const id = await revinf()
    if (!id || (!id.model && !id.serialNumber && !id.firmware && !id.text)) {
      setCaps({ identity: false })
      return failed('No answer to REVINF.')
    }
    setCaps({ identity: true })
    return ok([id.model, id.serialNumber && `S/N ${id.serialNumber}`, id.firmware].filter(Boolean).join(' · ') || id.text.slice(0, 160))
  },

  async customPitch() {
    const caps = {}
    const parts = []
    for (const [key, capKey, rangeKey, label] of [
      ['BEPFQ1', 'customPitch', 'pitchRange', 'Good-read pitch'],
      ['BEPFQ2', 'customErrorPitch', 'errorPitchRange', 'Error pitch'],
    ]) {
      const range = await command(`${key}*`, { storage: '!' })
      if (range.status === 'disconnected') return failed('The scanner is not connected.')
      caps[rangeKey] = range.items.find((it) => it.tag + it.sub === key && it.status === 'ack')?.data || ''
      const before = await activeValues([key])
      if (before[key] === undefined) {
        caps[capKey] = null
        parts.push(`${label}: current value unknown, not tested`)
        continue
      }
      const test = before[key] === '3000' ? '3100' : '3000'
      const r = await applySettings({ [key]: test }, { temporary: true })
      const st = r.perKey[key]
      if (st !== 'nak' && st !== 'enq') await restoreActive(before)
      caps[capKey] = st === 'ack' ? true : st === 'nak' || st === 'enq' ? false : null
      parts.push(`${label}: ${test} Hz ${st === 'ack' ? 'accepted' : st === 'nak' ? 'refused (NAK)' : st}${caps[rangeKey] ? ` · range ${caps[rangeKey]}` : ''}`)
    }
    setCaps(caps)
    return ok(parts.join(' · '))
  },

  async hostAck() {
    const r = await command('HSTACK?', { storage: '!' })
    if (r.status === 'disconnected') return failed('The scanner is not connected.')
    const hostAck = r.status === 'ack' ? 'present' : r.status === 'enq' ? 'absent' : 'unknown'
    setCaps({ hostAck })
    return ok({ present: 'The scanner knows HSTACK (not turned on).', absent: 'Not supported (ENQ).', unknown: `Unclear (${r.status}).` }[hostAck])
  },

  async bel(ask) {
    const before = await activeValues(['BELBEP'])
    if (before.BELBEP === undefined) return failed('Could not read Beep on BEL (BELBEP).')
    try {
      const a = await applySettings({ BELBEP: '1' }, { temporary: true })
      if (a.perKey.BELBEP !== 'ack') return failed(`The scanner did not accept BELBEP1 (${a.perKey.BELBEP}).`)
      await bel(1)
      const heard = await ask('QuickIMS just sent one BEL character. Did the scanner beep?', YES_NO_UNSURE)
      if (heard === null || heard === undefined) return skipped()
      const caps = { bel: yesNo(heard) }
      if (heard === 'yes') {
        const like = await ask('Did it sound like the beep of a normal scan?', YES_NO_UNSURE)
        caps.belLikeGoodRead = yesNo(like)
      }
      setCaps(caps)
      if (caps.bel === null) return ok('Not sure whether the scanner beeped.')
      return ok(caps.bel ? `BEL makes the scanner beep${caps.belLikeGoodRead === true ? ' (like a good read)' : caps.belLikeGoodRead === false ? ' (not like a good read)' : ''}.` : 'No beep on BEL.')
    } finally {
      if (before.BELBEP !== '1') await restoreActive(before)
    }
  },

  async belBeepOff(ask) {
    const before = await activeValues(['BELBEP', 'BEPBEP'])
    if (before.BELBEP === undefined || before.BEPBEP === undefined) return failed('Could not read the current beep settings.')
    try {
      const a = await applySettings({ BELBEP: '1', BEPBEP: '0' }, { temporary: true })
      if (a.status !== 'ack') return failed(`The scanner did not accept the test settings (${a.status}).`)
      await bel(1)
      const heard = await ask('The good-read beep is off for this test. QuickIMS sent one BEL. Did the scanner beep?', YES_NO_UNSURE)
      if (heard === null || heard === undefined) return skipped()
      setCaps({ belWithGoodReadOff: yesNo(heard) })
      return ok(heard === 'yes' ? 'BEL still beeps with the good-read beep off.' : heard === 'no' ? 'BEL is silent when the good-read beep is off.' : 'Not sure.')
    } finally {
      await restoreActive(before)
    }
  },

  async menuSound(ask) {
    const act = await activeValues(['BEPLED'])
    if (act.BEPLED === undefined) return failed('Could not read the good-read light setting (BEPLED).')
    const saved = await readSettings(['BEPLED'], { table: 'saved' })
    await applySettings({ BEPLED: act.BEPLED }, { temporary: true })
    const a1 = await ask('QuickIMS just sent a temporary command that changes nothing. Did the scanner play its setup-code sound?', YES_NO_UNSURE)
    if (a1 === null || a1 === undefined) return skipped()
    let result = a1 === 'yes' ? 'temporary' : null
    if (a1 !== 'yes') {
      const keep = saved.BEPLED ?? act.BEPLED
      await applySettings({ BEPLED: keep }) // saved table, same value: nothing changes
      const a2 = await ask('And now (a saved command that changes nothing)?', YES_NO_UNSURE)
      if (keep !== act.BEPLED) await applySettings({ BEPLED: act.BEPLED }, { temporary: true })
      result = a2 === 'yes' ? 'saved' : a1 === 'no' && a2 === 'no' ? 'none' : null
    }
    setCaps({ menuSoundOnCommand: result })
    return ok({ temporary: 'The setup-code sound plays on temporary commands.', saved: 'The setup-code sound plays on saved commands only.', none: 'Commands make no sound.' }[result] || 'Not sure.')
  },

  async errorTone(ask) {
    const test = await beginErrorToneTest()
    let transmitted = null
    const off = onScan(({ value }) => (transmitted = value), { allowRepeat: true })
    let result
    try {
      const a = await ask(
        'Scan the test code shown on the screen with the scanner. Did you hear the error sound?',
        [...YES_NO, { value: 'skip', label: 'Skip' }],
        { testCode: true },
      )
      if (a === 'skip' || a === null || a === undefined) result = skipped()
      else {
        setCaps({ errorToneTest: yesNo(a), errorToneDataSent: transmitted !== null })
        result = ok(`${a === 'yes' ? 'The error sound can be tested this way.' : 'No error sound.'}${transmitted !== null ? ' The scan was still sent to QuickIMS.' : ''}`)
      }
    } finally {
      off()
      const r = await test.restore()
      if (r.status !== 'ack' && hw.status !== 'disconnected') {
        result = failed(`${result?.summary ? `${result.summary} ` : ''}The scanner did not confirm the end of the test (${r.status}): it may still reject every scan with the error sound. QuickIMS tries again; unplugging the scanner also ends it.`)
      }
    }
    return result
  },

  async photo() {
    try {
      const p = await capturePhoto({ waitForTrigger: false, size: 'half', quality: 50 })
      if (p.cancelled) return skipped('Canceled')
      setCaps({ photo: { format: p.format, width: p.width, height: p.height, components: p.components, bytes: p.bytes, ms: p.ms, rawHead: p.rawHead, rawTail: p.rawTail } })
      if (labState.photoUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(labState.photoUrl)
      labState.photoUrl = p.url
      const color = p.components === 1 ? ' (grayscale)' : p.components === 3 ? ' (color)' : ''
      return ok(`${p.format.toUpperCase()} ${p.width} × ${p.height}${color}, ${photoSizeText(p.bytes)} in ${p.ms} ms`)
    } catch (e) {
      setCaps({ photo: { error: e.message, code: e.code || '', rawHead: e.rawHead || '', rawTail: e.rawTail || '' } })
      return failed(e.message)
    }
  },

  async triggerQuery() {
    const r = await readTriggerMode()
    if (r.status === 'disconnected') return failed('The scanner is not connected.')
    const label = TRIGGER_MODES.find((m) => m.id === r.mode)?.label
    setCaps({ triggerQuery: { status: r.status, mode: r.mode, reply: r.reply.slice(0, 120), after: r.after } })
    if (r.after !== 'ack') {
      return failed(`Reply: ${r.reply || 'none'} (${r.status}). Afterwards the scanner answered another command with ${r.after}: unplug it and plug it in again.`)
    }
    if (r.mode) return ok(`The scanner reports ${r.mode} (${label}). Reply: ${r.reply}. Other commands work afterwards; the Scanning tab can read the trigger mode.`)
    if (r.status === 'enq') return ok(`Not supported (ENQ): this scanner does not know the ">" query. Reply: ${r.reply}`)
    return ok(`No trigger mode in the reply (${r.status}): ${r.reply || 'nothing'}. Other commands work afterwards.`)
  },

  async trigger(ask) {
    let scanned = null
    const off = onScan(({ value }) => (scanned = value), { allowRepeat: true })
    try {
      if (!(await trigger(true))) return failed('Could not send the trigger command.')
      const a = await ask('QuickIMS started a scan. Did the scanner light up?', YES_NO_UNSURE)
      await trigger(false)
      if (a === null || a === undefined) return skipped()
      setCaps({ trigger: yesNo(a) })
      return ok(`${a === 'yes' ? 'The scanner can be triggered from QuickIMS.' : a === 'no' ? 'The trigger command had no visible effect (the scanner must be in a manual trigger mode).' : 'Not sure.'}${scanned !== null ? ` It read: ${scanned}` : ''}`)
    } finally {
      off()
    }
  },
}

function record(id, result) {
  const entry = { status: result.status, summary: result.summary, at: new Date().toISOString() }
  labState.results[id] = entry
  setCaps({ probes: { ...(hw.caps.probes || {}), [id]: entry } })
}

/**
 * Run one probe. ask(question, choices, extra) is provided by the UI and resolves with the
 * chosen value (null when closed). -> { id, status: 'ok'|'failed'|'skipped', summary }
 */
export async function runProbe(id, ask = async () => null) {
  const probe = PROBES.find((p) => p.id === id)
  if (!probe) throw new Error(`Unknown test: ${id}`)
  if (labState.running) throw new Error('Another test is still running.')
  labState.running = id
  try {
    const result = await RUNNERS[id](ask)
    record(id, result)
    return { id, ...result }
  } catch (e) {
    const result = failed(e?.message || String(e))
    record(id, result)
    return { id, ...result }
  } finally {
    labState.running = null
  }
}

/** Run every automatic probe in order (not the ones that run on their own only). -> [result] */
export async function runAutoProbes() {
  const out = []
  for (const p of PROBES.filter((x) => x.kind === 'auto' && !x.manual)) out.push(await runProbe(p.id))
  return out
}

/** Plain-text report for support / "Copy report": identity, Lab results, framing, settings, log. */
export function buildReport() {
  const lines = ['QuickIMS - Honeywell scanner report', `Created: ${new Date().toISOString()}`, '']
  const id = hw.identity
  lines.push(`Status: ${hw.status}`, `Port: ${serial.info || '-'}${serial.usb ? ` (vendor 0x${serial.usb.vendorId.toString(16)}, product 0x${serial.usb.productId.toString(16)})` : ''}`)
  lines.push(`Model: ${id?.model || '-'}`, `Serial number: ${id?.serialNumber || '-'}`, `Firmware: ${id?.firmware || '-'}`)
  lines.push('', 'Reply framing:')
  lines.push(`  commands answered: ${hw.caps.commands ?? 'not tested'}`)
  lines.push(`  SYN M CR echoed: ${hw.caps.replyPrefix ?? 'not tested'}`)
  lines.push(`  after the reply: ${hw.caps.replyTrailer ?? 'not tested'}`)
  lines.push(`  round trip: ${hw.rttMs ?? hw.caps.commandMs ?? '-'} ms`)
  lines.push('', 'Lab results:')
  for (const p of PROBES) {
    const r = labState.results[p.id] || hw.caps.probes?.[p.id]
    lines.push(`  ${p.title}: ${r ? `${r.status} - ${r.summary}` : 'not run'}`)
  }
  const caps = { ...hw.caps }
  delete caps.probes
  lines.push('', 'Capabilities:', JSON.stringify(caps, null, 2))
  const dump = (o) => Object.keys(o).sort().map((k) => `  ${k}=${o[k]}`)
  lines.push('', 'Settings (active):', ...dump(hw.values))
  if (Object.keys(hw.saved).length) lines.push('', 'Settings (saved):', ...dump(hw.saved))
  if (Object.keys(hw.unsupported).length) lines.push('', `Unknown to this scanner (ENQ): ${Object.keys(hw.unsupported).join(', ')}`)
  lines.push('', 'QuickIMS settings:', JSON.stringify(hwSettings, null, 2))
  if (id?.text) lines.push('', 'REVINF:', id.text)
  lines.push('', 'Last 40 log lines:')
  for (const e of hw.log.slice(-40)) lines.push(`  ${new Date(e.at).toISOString()} ${e.dir.padEnd(5)} ${e.text}`)
  return lines.join('\n')
}
