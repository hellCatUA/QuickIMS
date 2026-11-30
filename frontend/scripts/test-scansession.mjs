// node scripts/test-scansession.mjs - scanning sessions and the "Already scanned" (double scan) sound (design F5):
// lib/scanner/session.js (createScanSession, identityKey, doubleScan and the per-place switches), feedback.double() in
// lib/ui.js (tones, volume, levels, settings merge), its routing to the scanner (honeywell/feedback.js) and the BEL queue
// of honeywell/device.js with a fake transport. Plain node:assert, no browser, no network.
import assert from 'node:assert/strict'
import { register } from 'node:module'

// ---- browser stand-ins, installed before any app module loads --------------------------------
const memory = new Map()
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
}
// Every tone ui.js plays on the computer speaker: { freq, type, at, gain }.
const tones = []
class FakeAudioContext {
  constructor() {
    this.state = 'running'
    this.currentTime = 0
    this.destination = {}
  }
  resume() {
    return Promise.resolve()
  }
  createOscillator() {
    const o = { type: 'sine', frequency: { value: 0 }, connect() {}, stop() {}, start: (at) => tones.push({ freq: o.frequency.value, type: o.type, at, gain: o.gainNode?.gain.value }) }
    return o
  }
  createGain() {
    const g = { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
    return g
  }
}
// ui.js connects oscillator -> gain; record the gain of each tone through connect()
const realCreateOscillator = FakeAudioContext.prototype.createOscillator
FakeAudioContext.prototype.createOscillator = function () {
  const o = realCreateOscillator.call(this)
  o.connect = (g) => (o.gainNode = g)
  return o
}
globalThis.window = { AudioContext: FakeAudioContext, localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {} }

// The app's modules import each other without file extensions (Vite style).
const HOOKS = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)
const session = await import('../src/lib/scanner/session.js')
const ui = await import('../src/lib/ui.js')
const H = await import('../src/lib/scanner/honeywell/index.js')
const { createScanSession, doubleScan, identityKey } = session
const { hw, hwSettings } = H

// ---- tiny harness ---------------------------------------------------------------------------
const tests = []
const test = (name, fn) => tests.push({ name, fn })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => performance.now()
const freqs = () => tones.map((t) => t.freq)
const setFeedback = (v) => (v === undefined ? memory.delete('qims.feedback') : memory.set('qims.feedback', JSON.stringify(v)))
const close = (a, b) => Math.abs(a - b) < 1e-9

/** A fake scanner port that records the time of every BEL byte. */
function fakeTransport() {
  const t = { connected: true, bels: [], writes: [] }
  t.transport = {
    connected: () => t.connected,
    write: async (bytes) => {
      t.writes.push([...bytes])
      if (bytes.length === 1 && bytes[0] === 0x07) t.bels.push(now())
    },
  }
  return t
}
const gaps = (times) => times.slice(1).map((x, i) => x - times[i])

// =================================================================================================
// createScanSession
// =================================================================================================
test('session: check / note / forget / clear / size', () => {
  const s = createScanSession()
  assert.equal(s.size, 0)
  assert.equal(s.check(['serial:FOC1']), null, 'nothing noted yet')
  s.note(['serial:FOC1', 'mac:001122334455'], 'r1')
  assert.equal(s.size, 2)
  assert.deepEqual(s.check(['serial:FOC1']), { count: 2, ref: 'r1' }, 'the first repeat: scanned twice')
  assert.deepEqual(s.check(['mac:001122334455']), { count: 3, ref: 'r1' }, 'any key of the ref counts, the count goes on')
  assert.deepEqual(s.check(['serial:OTHER', 'mac:001122334455']), { count: 4, ref: 'r1' }, 'the first known key of the list')
  assert.equal(s.check([]), null)
  assert.equal(s.check(null), null)
  assert.deepEqual(s.check('serial:FOC1'), { count: 5, ref: 'r1' }, 'one key as a string')
  s.note('serial:FOC2', 'r2')
  assert.deepEqual(s.check(['serial:FOC2']), { count: 2, ref: 'r2' }, 'each ref has its own count')
  s.forget('r1')
  assert.equal(s.check(['serial:FOC1']), null, 'forgotten (a removed row, a cleared field)')
  assert.equal(s.check(['mac:001122334455']), null)
  assert.equal(s.size, 1)
  s.note(['serial:FOC1'], 'r1')
  assert.deepEqual(s.check(['serial:FOC1']), { count: 2, ref: 'r1' }, 'noted again after forget: counts from 1')
  s.clear()
  assert.equal(s.size, 0)
  assert.equal(s.check(['serial:FOC2']), null)
})

test('session: a key noted for another ref moves; refs can be numbers or objects', () => {
  const s = createScanSession()
  const row = { n: 3 }
  s.note(['serial:A'], 7)
  s.note(['serial:A', 'serial:B'], row)
  assert.deepEqual(s.check('serial:A'), { count: 2, ref: row })
  s.forget(7)
  assert.equal(s.check('serial:A').ref, row, 'forgetting the old ref leaves the moved key alone')
  s.forget(row)
  assert.equal(s.size, 0)
})

test('session: per-place keys - Transition by item, Move by item and destination, Free mode by text', () => {
  // Transition (Install, RMA, Ship): the same item after an applied or queued op; a failed op is forgotten
  const run = createScanSession()
  run.note(identityKey('item', 51), 'op-1')
  assert.ok(run.check(identityKey('item', 51)), 'the same item again')
  assert.equal(run.check(identityKey('item', 52)), null)
  run.forget('op-1')
  assert.equal(run.check(identityKey('item', 51)), null, 'an op that failed does not mark the item as done')
  // Move: the same item to the same destination is a repeat; a new destination moves it again
  const moves = createScanSession()
  const moveKey = (itemId, locationId) => `${identityKey('item', itemId)}>${locationId}`
  moves.note(moveKey(51, 12), 'm1')
  assert.ok(moves.check(moveKey(51, 12)), 'same item, same shelf')
  assert.equal(moves.check(moveKey(51, 13)), null, 'same item, another shelf: moved again')
  // offline and unresolved: the normalized code
  assert.equal(identityKey('code', ' 7k3m 9qx '), 'code:7K3M9QX')
  // Free mode and the Scan page: the normalized text
  const list = createScanSession()
  list.note(identityKey('text', 'abc-1'), 'x')
  assert.ok(list.check(identityKey('text', 'ABC-1')))
})

test('identityKey: kind + value normalized by its kind (MAC separators, case, spaces, GTIN padding)', () => {
  assert.equal(identityKey('serial', ' foc 1234x0yz '), 'serial:FOC1234X0YZ')
  assert.equal(identityKey('mac', '00:11:22:aa:bb:cc'), 'mac:001122AABBCC')
  assert.equal(identityKey('mac', '0011.22aa.bbcc'), 'mac:001122AABBCC')
  assert.equal(identityKey('mac', '00-11-22-AA-BB-CC'), 'mac:001122AABBCC')
  assert.equal(identityKey('serial', '00:11:22:AA:BB:CC'), 'serial:001122AABBCC', 'a MAC-shaped serial is normalized like the server does')
  assert.equal(identityKey('gtin', '4006381333931'), 'gtin:04006381333931', 'a valid GTIN is padded to 14 digits')
  assert.equal(identityKey('serial', '4006381333932'), 'serial:4006381333932', 'digits with a wrong check digit stay as they are')
  assert.notEqual(identityKey('serial', 'FOC1'), identityKey('mac', 'FOC1'), 'keys are per kind')
  assert.equal(identityKey('serial', null), 'serial:')
})

// =================================================================================================
// feedback.double, its settings and doubleScan
// =================================================================================================
test('feedback.double: Double blip by default - 1320 Hz twice, 90 ms apart, Medium gain; vibration', () => {
  setFeedback(undefined)
  const vib = []
  globalThis.navigator.vibrate = (p) => vib.push(p)
  tones.length = 0
  ui.feedback.double('serial')
  assert.deepEqual(tones.map((t) => [t.freq, t.type, t.at]), [[1320, 'square', 0], [1320, 'square', 0.09]])
  assert.ok(tones.every((t) => close(t.gain, 0.06)), `gain 0.06: ${tones.map((t) => t.gain)}`)
  assert.deepEqual(vib, [[30, 40, 30, 40, 30]])
  delete globalThis.navigator.vibrate
})

test('feedback.double: plays at All and Errors only, silent at Off; the other sounds keep their levels', () => {
  for (const [sound, double, ok, warn] of [['all', 2, 2, 1], ['errors', 2, 0, 1], ['off', 0, 0, 0]]) {
    setFeedback({ sound, vibrate: false })
    tones.length = 0
    ui.feedback.double()
    assert.equal(tones.length, double, `double at ${sound}`)
    tones.length = 0
    ui.feedback.ok()
    assert.equal(tones.length, ok, `ok at ${sound}`)
    tones.length = 0
    ui.feedback.warn()
    assert.equal(tones.length, warn, `warn at ${sound}`)
  }
  setFeedback(undefined)
})

test('feedback.double: tone presets and volume scaling (Low 0.5, Medium 1, High 1.6, at most 0.15)', () => {
  const play = (tone, volume) => {
    setFeedback({ double: { tone, volume } })
    tones.length = 0
    ui.feedback.double()
    return tones.map((t) => ({ f: t.freq, type: t.type, at: t.at, g: Math.round(t.gain * 10000) / 10000 }))
  }
  assert.deepEqual(play('blip2', 'low').map((t) => t.g), [0.03, 0.03])
  assert.deepEqual(play('blip2', 'high').map((t) => t.g), [0.096, 0.096])
  assert.deepEqual(play('thud', 'medium'), [{ f: 330, type: 'triangle', at: 0, g: 0.09 }, { f: 247, type: 'triangle', at: 0.13, g: 0.09 }])
  assert.deepEqual(play('thud', 'high').map((t) => t.g), [0.144, 0.144])
  assert.deepEqual(play('ticks', 'medium').map((t) => [t.f, t.type, t.at]), [[2000, 'square', 0], [2000, 'square', 0.07], [2000, 'square', 0.14], [2000, 'square', 0.21]])
  assert.deepEqual(play('warn', 'medium'), [{ f: 880, type: 'triangle', at: 0, g: 0.09 }], 'Like "Needs attention"')
  assert.deepEqual(play('warn', 'high').map((t) => t.g), [0.144])
  assert.deepEqual(play('none', 'high'), [], 'None is silent')
  // previews: whatever the settings say
  setFeedback({ sound: 'off' })
  tones.length = 0
  assert.equal(ui.playDoubleTone('ticks', 'low'), true)
  assert.deepEqual(freqs(), [2000, 2000, 2000, 2000])
  assert.equal(ui.playDoubleTone('none'), false)
  assert.ok(tones.every((t) => t.gain <= 0.15))
  assert.deepEqual(ui.DOUBLE_TONES.map((t) => t.id), ['blip2', 'thud', 'ticks', 'warn', 'none'])
  assert.deepEqual(ui.DOUBLE_TONES.map((t) => t.label), ['Double blip', 'Low thud', 'Rapid ticks', 'Like “Needs attention”', 'None'])
  assert.deepEqual(ui.DOUBLE_PLACES.map((p) => p.id), ['receive', 'workflows', 'audit', 'count', 'item_form', 'scan'])
  setFeedback(undefined)
})

test('feedbackSettings: qims.feedback.double merged over the defaults, one level deeper; unknown values -> defaults', () => {
  setFeedback(undefined)
  assert.deepEqual(ui.feedbackSettings(), {
    sound: 'all', vibrate: true,
    double: { tone: 'blip2', volume: 'medium', where: { receive: true, workflows: true, audit: true, count: true, item_form: true, scan: false } },
  })
  // settings saved before v2 (no double): kept, double added
  setFeedback({ sound: 'errors', vibrate: false })
  assert.deepEqual(ui.feedbackSettings(), { ...ui.feedbackSettings(), sound: 'errors', vibrate: false })
  assert.equal(ui.feedbackSettings().double.tone, 'blip2')
  // a partial where, unknown and wrong values
  setFeedback({ sound: 'all', double: { tone: 'siren', volume: 11, where: { scan: true, audit: 'no', count: false, extra: true } } })
  const s = ui.feedbackSettings()
  assert.deepEqual(s.double, { tone: 'blip2', volume: 'medium', where: { receive: true, workflows: true, audit: true, count: false, item_form: true, scan: true } })
  for (const bad of ['"text"', '[1,2]', 'null', '{"double": [1]}', '{"double": {"where": [true]}}', 'not json']) {
    memory.set('qims.feedback', bad)
    const v = ui.feedbackSettings()
    assert.equal(v.double.tone, 'blip2', bad)
    assert.equal(v.double.where.scan, false, bad)
    assert.equal(typeof v.sound, 'string', bad)
  }
  setFeedback(undefined)
})

test('testComputerSound("double") plays the chosen tone on the computer, also where the scanner would beep', () => {
  setFeedback({ double: { tone: 'thud', volume: 'low' } })
  ui.setSoundRouter(() => ({ computer: false }))
  tones.length = 0
  ui.feedback.double()
  assert.deepEqual(tones, [], 'routed away from the computer')
  ui.testComputerSound('double')
  assert.deepEqual(freqs(), [330, 247])
  ui.setSoundRouter(null)
  setFeedback(undefined)
})

test('doubleScan: the double sound where the place is ticked, else the sound the place played before', () => {
  setFeedback(undefined)
  tones.length = 0
  assert.equal(doubleScan('receive', 'serial'), true)
  assert.deepEqual(freqs(), [1320, 1320])
  for (const place of ['workflows', 'audit', 'count', 'item_form']) {
    tones.length = 0
    assert.equal(doubleScan(place, 'keyboard'), true, place)
    assert.deepEqual(freqs(), [1320, 1320], place)
  }
  // the Scan page is off by default: its old sound
  tones.length = 0
  assert.equal(doubleScan('scan', 'camera', 'read'), false)
  assert.deepEqual(freqs(), [2600], 'the read sound of the Scan page')
  // unticked places
  setFeedback({ double: { where: { receive: false, count: false, scan: true } } })
  tones.length = 0
  assert.equal(doubleScan('receive', 'serial'), false)
  assert.deepEqual(freqs(), [1760, 2349], 'otherwise = ok by default')
  tones.length = 0
  assert.equal(doubleScan('count', 'serial', 'warn'), false)
  assert.deepEqual(freqs(), [880], 'otherwise = warn')
  tones.length = 0
  assert.equal(doubleScan('receive', 'serial', ''), false)
  assert.deepEqual(tones, [], 'otherwise = none')
  tones.length = 0
  assert.equal(doubleScan('scan', 'camera', 'read'), true, 'Scan page ticked')
  assert.deepEqual(freqs(), [1320, 1320])
  tones.length = 0
  assert.equal(doubleScan('somewhere-new'), true, 'a place without a switch plays the double sound')
  setFeedback(undefined)
})

// =================================================================================================
// Routing to the scanner and the BEL queue (device.js with a fake transport)
// =================================================================================================
function scannerReady(fake) {
  H.attachTransport(fake.transport)
  hw.status = 'ready'
  hw.values.BELBEP = '1'
}

test('double on the scanner: routed like ok/warn/error - 4 BEL 50 ms apart in the scanner modes, whatever the source', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  H.installScannerFeedback()
  hwSettings.feedback.mode = 'scanner'
  hwSettings.feedback.gapMs = 150
  assert.equal(H.feedbackPattern('double'), 4)
  assert.equal(H.feedbackGap('double'), 50)
  assert.equal(H.feedbackGap('ok'), 150, 'the others use the shared pause')
  setFeedback(undefined)
  tones.length = 0
  await sleep(320) // past the spacing after any earlier pattern
  doubleScan('receive', 'keyboard')
  await sleep(250)
  assert.equal(fake.bels.length, 4, 'a keyboard-mode repeat still beeps on the COM scanner (not source-aware like read)')
  assert.ok(gaps(fake.bels).every((g) => g >= 45 && g < 120), `about 50 ms apart: ${gaps(fake.bels).map(Math.round)}`)
  assert.deepEqual(tones, [], 'the computer stays quiet')
  // both: the scanner and the computer
  hwSettings.feedback.mode = 'both'
  fake.bels.length = 0
  await sleep(320)
  ui.feedback.double('camera')
  assert.deepEqual(freqs(), [1320, 1320])
  await sleep(250)
  assert.equal(fake.bels.length, 4)
  // computer mode: no BEL
  hwSettings.feedback.mode = 'computer'
  fake.bels.length = 0
  tones.length = 0
  ui.feedback.double('serial')
  await sleep(100)
  assert.equal(fake.bels.length, 0)
  assert.deepEqual(freqs(), [1320, 1320])
  // the test button on the scanner uses the event's own pause
  hwSettings.feedback.mode = 'scanner'
  await sleep(320)
  fake.bels.length = 0
  assert.equal(await H.testScannerFeedback('double'), true)
  assert.equal(fake.bels.length, 4)
  assert.ok(gaps(fake.bels).every((g) => g >= 45 && g < 120), `test: about 50 ms apart: ${gaps(fake.bels).map(Math.round)}`)
  // own pause 0 = the shared one
  hwSettings.feedback.gapsMs.double = 0
  assert.equal(H.feedbackGap('double'), 150)
  hwSettings.feedback.gapsMs.double = 50
  hwSettings.feedback.mode = 'computer'
  ui.setSoundRouter(null)
})

test('BEL queue: patterns never interleave; the next starts 2 x the shared pause after the last beep (300 ms by default)', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  hwSettings.feedback.gapMs = 150
  await sleep(320)
  const t0 = now()
  const a = H.bel(1, 150) // Scan accepted
  const b = H.bel(4, 50) // Already scanned, right after it
  assert.deepEqual(await Promise.all([a, b]), [true, true])
  assert.equal(fake.bels.length, 5)
  const g = gaps(fake.bels)
  assert.ok(fake.bels[0] - t0 < 30, 'the first pattern starts at once')
  assert.ok(g[0] >= 298, `1 + 4 never sounds like 5: the second pattern starts ${Math.round(g[0])} ms after the first`)
  assert.ok(g.slice(1).every((x) => x >= 45 && x < 120), `the 4 beeps are 50 ms apart: ${g.map(Math.round)}`)
})

test('BEL queue: with the shared pause at 5 ms the patterns are 10 ms apart; each keeps its own pause', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  hwSettings.feedback.gapMs = 5
  await sleep(20)
  const p = [H.bel(3, 40), H.bel(2, 20), H.bel(1, 5)]
  assert.deepEqual(await Promise.all(p), [true, true, true])
  const g = gaps(fake.bels)
  assert.equal(fake.bels.length, 6)
  assert.ok(g[0] >= 38 && g[1] >= 38, `pattern 1: 40 ms apart (${g.map(Math.round)})`)
  assert.ok(g[2] >= 9 && g[2] < 35, `between patterns: 2 x 5 ms (${Math.round(g[2])})`)
  assert.ok(g[3] >= 18 && g[3] < 38, `pattern 2: 20 ms apart (${Math.round(g[3])})`)
  assert.ok(g[4] >= 9 && g[4] < 35, `between patterns: 2 x 5 ms (${Math.round(g[4])})`)
  // without the queue the first beeps of all three patterns would have been sent at once
  assert.ok(fake.bels[5] - fake.bels[0] >= 40 + 40 + 10 + 20 + 10 - 2)
  hwSettings.feedback.gapMs = 150
})

test('BEL queue: at most 3 patterns wait; a fourth drops the oldest waiting one', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  hwSettings.feedback.gapMs = 5
  await sleep(20)
  const playing = H.bel(2, 60)
  const waiting = [H.bel(1, 5), H.bel(2, 5), H.bel(3, 5), H.bel(4, 5)]
  assert.equal(await waiting[0], false, 'the oldest waiting pattern is dropped')
  assert.equal(await playing, true)
  assert.deepEqual(await Promise.all(waiting.slice(1)), [true, true, true])
  assert.equal(fake.bels.length, 2 + 2 + 3 + 4, 'the playing pattern and the three newest')
  // five more while nothing plays: the first plays, three wait, one is dropped
  fake.bels.length = 0
  await sleep(20)
  const burst = [H.bel(1, 5), H.bel(1, 5), H.bel(1, 5), H.bel(1, 5), H.bel(1, 5)]
  assert.deepEqual(await Promise.all(burst), [true, false, true, true, true])
  assert.equal(fake.bels.length, 4)
  hwSettings.feedback.gapMs = 150
})

test('BEL queue: nothing is sent without a connection or for 0 beeps; a write error ends that pattern only', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  hwSettings.feedback.gapMs = 5
  assert.equal(await H.bel(0), false)
  fake.connected = false
  assert.equal(await H.bel(2), false, 'not connected')
  fake.connected = true
  let fail = true
  const write = fake.transport.write
  fake.transport.write = async (bytes) => {
    if (fail) {
      fail = false
      throw new Error('port closed')
    }
    return write(bytes)
  }
  const [x, y] = await Promise.all([H.bel(2, 5), H.bel(1, 5)])
  assert.equal(x, false, 'the failed pattern')
  assert.equal(y, true, 'the next one still plays')
  assert.equal(fake.bels.length, 1)
  assert.ok(hw.log.some((l) => /Could not send BEL: port closed/.test(l.text)), 'logged')
  // disconnected while a pattern waits: it is not sent
  const slow = H.bel(3, 40)
  const queued = H.bel(1, 5)
  fake.connected = false
  assert.equal(await queued, false)
  await slow.catch(() => {})
  fake.connected = true
  hwSettings.feedback.gapMs = 150
})

test('BEL queue: patterns of a connection that closed are dropped, even when the port is back at once', async () => {
  const fake = fakeTransport()
  scannerReady(fake)
  hwSettings.feedback.gapMs = 40
  await sleep(100)
  const playing = H.bel(3, 40)
  const waiting = H.bel(2, 40)
  await sleep(10)
  H.handleDisconnected() // the port closed; the fake transport still answers, as a port opened again at once would
  assert.equal(await waiting, false, 'the waiting pattern is dropped')
  assert.equal(await playing, false, 'the rest of the playing pattern too')
  await sleep(200)
  assert.equal(fake.bels.length, 1, 'only the beep sent before the port closed')
  scannerReady(fake)
  assert.equal(await H.bel(1, 40), true, 'the next connection beeps again')
  assert.equal(fake.bels.length, 2)
  hwSettings.feedback.gapMs = 150
})

// ---- run ------------------------------------------------------------------------------------------
let failed = 0
const started = Date.now()
for (const t of tests) {
  try {
    await t.fn()
    console.log(`ok   ${t.name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${t.name}\n     ${e?.stack || e}`)
  }
}
console.log(`\nscan session tests: ${tests.length}, failures: ${failed} (${Date.now() - started} ms)`)
process.exit(failed ? 1 : 0)
