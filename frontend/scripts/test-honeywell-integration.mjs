// node scripts/test-honeywell-integration.mjs - the scanner core end to end against the simulator.
// serial.js and honeywell/ are wired up as main.js does it and talk to the simulated Xenon Ultra
// 1960g (e2e/honeywell-sim.js, written independently from the User Guide) through its mock Web
// Serial API on globalThis.navigator. The whole suite runs once per simulator variant (reply
// framing, chunking, picture framing, capabilities). Plain node:assert, no network, no browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import vm from 'node:vm'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Wait until cond() is truthy (polling). `what` (text or function) explains a time-out. */
async function until(cond, ms = 2000, what = 'a condition') {
  const end = Date.now() + ms
  for (;;) {
    let v = false
    try {
      v = cond()
    } catch {
      v = false
    }
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out after ${ms} ms waiting for ${typeof what === 'function' ? what() : what}`)
    await sleep(4)
  }
}

// ---- browser stand-ins, installed before any app module loads --------------------------------
const memory = new Map()
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
}
// Every tone ui.js plays on the computer speaker: { freq, type, at }.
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
    const o = { type: 'sine', frequency: { value: 0 }, stop() {}, start: (at) => tones.push({ freq: o.frequency.value, type: o.type, at, gain: o.gain }) }
    o.connect = (g) => (o.gain = g?.gain?.value) // ui.js connects each oscillator to its gain node
    return o
  }
  createGain() {
    return { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
  }
}
const windowListeners = {}
globalThis.window = {
  AudioContext: FakeAudioContext,
  addEventListener: (type, fn) => (windowListeners[type] ||= new Set()).add(fn),
  removeEventListener: (type, fn) => windowListeners[type]?.delete(fn),
}
const fireWindow = (type) => {
  for (const fn of [...(windowListeners[type] || [])]) fn({ type })
}
// A normal top-level tab: the Permissions Policy allows Web Serial (serialAllowedHere()).
// createElement: Vue's DOM runtime makes a <template> element when it loads.
let serialPolicy = true
globalThis.document = {
  permissionsPolicy: { allowsFeature: (f) => f === 'serial' && serialPolicy },
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
}
// Transient user activation: requestPort() needs a click (the mock enforces it like Chrome).
let userActive = false
Object.defineProperty(globalThis.navigator, 'userActivation', { configurable: true, get: () => ({ isActive: userActive, hasBeenActive: userActive }) })

// ---- the simulator and its mock navigator.serial (before serial.js reads navigator) ---------------
vm.runInThisContext(readFileSync(new URL('../e2e/honeywell-sim.js', import.meta.url), 'utf8'), { filename: 'honeywell-sim.js' })
const Sim = globalThis.QimsHoneywellSim
// One scanner for the whole run (like one device on the desk); variants change its options.
const sim = Sim.installMockSerial({
  navigatorObject: globalThis.navigator, storage: null, requireUserGesture: true, granted: true, latencyMs: 1, maxEvents: 1e6, maxLog: 1e6,
})

// ---- the real app modules (Vite-style imports without extensions need a resolve hook) -------------
const HOOKS = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)
const serialMod = await import('../src/lib/scanner/serial.js')
const bus = await import('../src/lib/scanner/bus.js')
const ui = await import('../src/lib/ui.js')
const codes = await import('../src/lib/codes.js')
const H = await import('../src/lib/scanner/honeywell/index.js')
const { serial } = serialMod
const { hw, hwSettings } = H

// ---- harness ------------------------------------------------------------------------------------
const results = []
const runtimeErrors = []
process.on('unhandledRejection', (e) => runtimeErrors.push(`unhandled rejection: ${e?.stack || e}`))
process.on('uncaughtException', (e) => runtimeErrors.push(`uncaught exception: ${e?.stack || e}`))
// Scans with no screen handler end here (main.js opens the scan page): none are expected.
const stray = []
bus.setFallbackHandler(({ value }) => stray.push(value))

/**
 * One step. t.scans collects every scan while the step runs; the step must take() each one it
 * expects, so a reply, picture or info text that leaks into the scan stream fails the step.
 * -> true when it passed
 */
async function step(name, fn) {
  const scans = []
  const off = bus.onScan(({ value, source }) => scans.push({ value, source }), { allowRepeat: true })
  const t = {
    scans,
    async take(expected, ms = 2000) {
      await until(() => scans.length >= expected.length, ms, () => `scans ${JSON.stringify(expected)}, got ${JSON.stringify(scans.map((s) => s.value))}`)
      const got = scans.splice(0, expected.length)
      assert.deepEqual(got.map((s) => s.value), expected)
      for (const s of got) assert.equal(s.source, 'serial')
    },
  }
  const started = Date.now()
  const errorsBefore = runtimeErrors.length
  try {
    await fn(t)
    await sim.flush(5000)
    await sleep(15)
    assert.deepEqual(scans.map((s) => s.value), [], 'scans that nobody expected')
    assert.deepEqual(stray, [], 'scans that reached the fallback handler')
    assert.deepEqual(runtimeErrors.slice(errorsBefore), [], 'runtime errors')
    results.push({ name, ok: true })
    console.log(`ok   ${name} (${Date.now() - started} ms)`)
    return true
  } catch (e) {
    results.push({ name, ok: false })
    console.log(`FAIL ${name}\n     ${e?.stack || e}`)
    stray.length = 0
    return false
  } finally {
    off()
  }
}

// ---- helpers ------------------------------------------------------------------------------------
const SIM_BASE = {
  echoPrefix: false, trailer: '', echoStorage: true, itemSeparator: '', chunkSize: 0, chunkGapMs: 0, latencyMs: 1,
  replyLatencyMs: null, imageFraming: 'raw', customPitch: true, hostAck: false, respond: true, inStand: false,
  belBeep: true, belWithGoodReadOff: true, menuSoundOnCommand: false, plugins: [], encoding: 'utf-8', suffix: '\r',
  infoPrefixPosition: 'before-text', identity: { productName: 'Xenon Ultra 1960g', serial: '24123B4567', firmware: 'BF000123BAA' },
  busyWhileArmed: 'queue', infoOrder: 'text-first',
}
const ready = () => hw.status === 'ready' && !hw.busy && serial.connected
const sent = (from) => sim.commands.slice(from).map((c) => c.text)
const eventsSince = (from, type) => sim.events.slice(from).filter((e) => !type || e.type === type)
const armed = (from) => sim.waitFor((e) => e.type === 'photo' && e.detail.phase === 'armed', { since: from, timeoutMs: 3000 })
const tables = () => ({ active: Object.fromEntries(sim.settings), saved: Object.fromEntries(sim.saved) })
const trailerName = (s) => ({ '': 'none', '\r\n': 'CRLF', '\r': 'CR' })[s] ?? s
const label = (v) => (Object.keys(v).length ? JSON.stringify(v).replace(/"/g, '') : 'default')
// Log lines after `mark` (an entry of hw.log): the log keeps only its last 400 lines, so indexes shift.
const logSince = (mark) => hw.log.slice(hw.log.indexOf(mark) + 1)
/** A whole JPEG of ~4 KB with random, byte-stuffed entropy data (CR, LF, status bytes, anything): no end marker inside. */
function stoppingJpeg(size = 4000) {
  let x = 7
  const out = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]
  for (let i = 0; i < size; i++) {
    const v = ((x = (x * 1103515245 + 12345) >>> 0) >>> 16) & 0xff
    out.push(v)
    if (v === 0xff) out.push(0x00)
  }
  out.push(0xff, 0xd9)
  return Uint8Array.from(out)
}

/** Back to the app's per-variant starting point: port closed, scanner reset with options `o`. */
async function useVariant(o) {
  await serialMod.disconnectSerial()
  await until(() => !serial.connected && !serial.connecting && hw.status === 'disconnected', 3000, 'the port to close')
  sim.granted = false // the next connect goes through the permission prompt
  if (!sim.attached) sim.reconnect()
  await sleep(5)
  await until(() => !serial.connecting, 2000, 'the auto-connect attempt to finish')
  for (const [k, v] of Object.entries(o)) sim.setOpt(k, v)
  sim.reset()
  localStorage.removeItem('qims.honeywell.caps')
  for (const k of Object.keys(hw.caps)) delete hw.caps[k]
  for (const k of Object.keys(H.labState.results)) delete H.labState.results[k]
  Object.assign(hwSettings, { autoHello: true, commandTimeoutMs: 800, idleFlushMs: 100, encoding: 'auto' })
  hwSettings.feedback.mode = 'computer'
  H.clearLog()
}

/** A tester who answers the Lab's questions truthfully from what the simulated scanner did. */
function tester(asked = []) {
  let mark = sim.events.length
  return async (question, choices, extra = {}) => {
    const evs = eventsSince(mark)
    asked.push(question)
    assert.ok(Array.isArray(choices) && choices.length >= 2, `choices for: ${question}`)
    let answer
    if (/test code/i.test(question)) {
      assert.equal(extra?.testCode, true, 'the error sound question shows the on-screen test code')
      const from = sim.events.length
      sim.scan('QIMS-SOUND-TEST', { symbology: 'qr' })
      await sim.flush()
      await sleep(20)
      answer = eventsSince(from, 'error-tone').length ? 'yes' : 'no'
    } else if (/normal scan/i.test(question)) {
      answer = 'yes' // the simulator plays BEL with the good-read pitch and length
    } else if (/BEL/.test(question)) {
      answer = evs.filter((e) => e.type === 'bel').at(-1)?.detail.audible ? 'yes' : 'no'
    } else if (/setup-code sound|saved command/i.test(question)) {
      answer = evs.some((e) => e.type === 'menu-sound') ? 'yes' : 'no'
    } else if (/light up/i.test(question)) {
      // a person looks at the scanner for a moment (long enough for a queued scan to be read)
      await until(() => sim.state().triggerQueue === 0, 400).catch(() => {})
      await sim.flush()
      await sleep(20)
      const on = evs.filter((e) => e.type === 'trigger-on').at(-1)
      answer = on && !on.detail.ignored ? 'yes' : 'no'
    } else throw new Error(`Unexpected Lab question: ${question}`)
    assert.ok(choices.some((c) => c.value === answer && c.label), `"${answer}" is offered for: ${question}`)
    mark = sim.events.length
    return answer
  }
}

// =================================================================================================
// Page load, as main.js does it: installSerial(), installHoneywell(), installScannerFeedback().
// The port was allowed on an earlier visit, so it reconnects without a prompt.
// =================================================================================================
hwSettings.commandTimeoutMs = 800
assert.equal(serial.supported, true, 'navigator.serial is there (mock installed before serial.js loaded)')
serialMod.installSerial()
H.installHoneywell()
H.installScannerFeedback()

await step('page load: a granted port reconnects without a prompt; hello reads identity and sounds', async (t) => {
  await until(ready, 4000, () => `ready (status ${hw.status}, error ${serial.error})`)
  assert.equal(eventsSince(0, 'port-request').length, 0, 'no permission prompt at page load')
  assert.equal(serial.info, 'USB 0c2e:0b61 (Honeywell)')
  assert.deepEqual(sent(0), ['BEPLVL?!', 'REVINF.', 'BEP?!', 'BELBEP?!'])
  assert.equal(hw.identity.model, 'Xenon Ultra 1960g')
  assert.equal(hw.identity.serialNumber, '24123B4567')
  assert.equal(hw.identity.firmware, 'BF000123BAA')
  sim.scan('PAGE-LOAD-1')
  await t.take(['PAGE-LOAD-1'])
})

await step('serial.js: Permissions Policy, prompt needs a click, cancelled prompt, state listeners, writes', async () => {
  assert.equal(serialMod.serialAllowedHere(), true)
  serialPolicy = false // e.g. inside the Nextcloud frame
  assert.equal(serialMod.serialAllowedHere(), false)
  // there every navigator.serial call logs a Permissions Policy violation, addEventListener included
  const calls = []
  const add = navigator.serial.addEventListener
  navigator.serial.addEventListener = (...a) => calls.push(a[0])
  try {
    serialMod.installSerial()
  } finally {
    navigator.serial.addEventListener = add
  }
  assert.deepEqual(calls, [], 'installSerial() leaves navigator.serial alone where the policy refuses it')
  assert.equal(serial.supported, true, 'the pages still know the browser has Web Serial')
  serialPolicy = true
  const states = []
  const off = serialMod.onSerialState((s) => states.push(s.connected))
  await serialMod.disconnectSerial()
  assert.equal(serial.connected, false)
  assert.equal(hw.status, 'disconnected')
  await assert.rejects(serialMod.writeSerial(Uint8Array.of(0x07)), /Scanner not connected/)
  sim.granted = false
  assert.equal(await serialMod.connectSerial({ prompt: false }), false, 'no permission and no prompt')
  // the prompt without a click is refused by the browser: plain words, the browser's text in the details
  assert.equal(await serialMod.connectSerial({ prompt: true }), false)
  assert.match(serial.error, /click Connect again/i)
  assert.equal(serial.problem.kind, 'blocked')
  assert.match(serial.problem.details, /^SecurityError: .*user gesture/i)
  // the user closes the port chooser (Honeywell devices only): "Show all ports" is offered
  userActive = true
  sim.setOpt('requestPortCancel', true)
  assert.equal(await serialMod.connectSerial(), false)
  assert.equal(serial.error, 'No port selected.')
  assert.equal(serial.problem.kind, 'not-picked')
  assert.equal(serial.problem.showAll, true)
  sim.setOpt('requestPortCancel', false)
  assert.equal(await serialMod.connectSerial(), true, serial.error)
  userActive = false
  assert.equal(await serialMod.connectSerial(), true, 'already connected')
  await until(ready, 4000, 'ready again')
  assert.deepEqual(states, [false, true])
  off()
  await serialMod.disconnectSerial()
  assert.deepEqual(states, [false, true], 'no calls after unsubscribing')
  assert.equal(await serialMod.connectSerial({ prompt: false }), true, 'granted now: no prompt needed')
  await until(ready, 4000, 'ready')
})

// =================================================================================================
// Which port: the port picked last opens, not the first one the browser allowed; "Choose
// another port…" (Honeywell devices only), "Show all ports", "Forget this port"; a replug opens the
// 'connect' event's port. Buffers, errors in plain words, the dead port after an unplug.
// =================================================================================================
const PORT_KEY = 'qims.serial.port'
const storedPort = () => JSON.parse(localStorage.getItem(PORT_KEY) || 'null')

await step('serial.js: the port picked last opens, not the first allowed one; choose, show all, forget; replug', async () => {
  await serialMod.disconnectSerial()
  await until(() => hw.status === 'disconnected' && !serial.connecting, 3000, 'the port to close')
  // a USB-UART cable allowed earlier, listed by the browser before the scanner; it never answers
  const cable = sim.addForeignPort({ usbVendorId: 0x10c4, usbProductId: 0xea60, granted: true })
  try {
    // pickPort(): the stored ids first, else a Honeywell port, else - nothing stored yet - the only allowed port
    const scannerIds = { usbVendorId: 0x0c2e, usbProductId: 0x0b61 }
    const cableIds = { usbVendorId: 0x10c4, usbProductId: 0xea60 }
    assert.equal(serialMod.pickPort([cable, sim.port], cableIds), cable)
    assert.equal(serialMod.pickPort([cable, sim.port], scannerIds), sim.port)
    assert.equal(serialMod.pickPort([cable, sim.port], undefined), sim.port, 'nothing stored: the Honeywell port')
    assert.equal(serialMod.pickPort([cable], undefined), cable, 'nothing stored, one allowed port (picked with an older QuickIMS)')
    assert.equal(serialMod.pickPort([cable], { forgotten: true }), null)
    assert.equal(serialMod.pickPort([cable], scannerIds), null, 'the stored port is not there: not another brand')
    assert.deepEqual(storedPort(), scannerIds, 'the scanner, picked in the step before')

    // page load: the cable comes first in getPorts(), the scanner opens
    sim.granted = true
    assert.deepEqual(await navigator.serial.getPorts(), [cable, sim.port])
    let e = sim.events.length
    assert.equal(await serialMod.connectSerial({ prompt: false }), true, serial.error)
    assert.equal(eventsSince(e, 'foreign-open').length, 0, 'the cable stays closed')
    assert.equal(eventsSince(e, 'port-open').length, 1)
    assert.equal(eventsSince(e, 'port-open')[0].detail.bufferSize, 65536, 'opened with 64 KiB buffers')
    assert.equal(serial.bufferSize, 65536)
    await until(ready, 4000, 'ready')

    // "Show all ports": the user picks the cable - QuickIMS closes the scanner, opens the cable, remembers it
    sim.setOpt('pickPort', 0)
    userActive = true
    e = sim.events.length
    const all = serialMod.choosePort({ all: true })
    userActive = false
    assert.equal(await all, true, serial.error)
    assert.deepEqual(eventsSince(e, 'port-request').at(-1).detail.filters, [], 'every serial port listed')
    assert.equal(eventsSince(e, 'port-close').length, 1, 'the scanner was closed first')
    assert.equal(eventsSince(e, 'foreign-open').length, 1)
    assert.equal(serial.info, 'USB 10c4:ea60')
    assert.deepEqual(storedPort(), cableIds)
    await until(() => hw.status === 'no-reply' && !hw.busy, 4000, 'no replies from the cable')
    assert.match(serialMod.wrongPortHint(), /USB 10c4:ea60.*not a Honeywell device.*wrong port/)

    // the next page load opens the cable again: the choice is stored
    await serialMod.disconnectSerial()
    e = sim.events.length
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    assert.equal(eventsSince(e, 'foreign-open').length, 1)
    assert.equal(eventsSince(e, 'port-open').length, 0)
    await until(() => hw.status === 'no-reply' && !hw.busy, 4000, 'no replies again')

    // "Choose another port…": the browser lists Honeywell devices only (not the cable); the scanner is picked
    sim.setOpt('pickPort', 'scanner')
    userActive = true
    e = sim.events.length
    const choosing = serialMod.choosePort()
    userActive = false
    assert.equal(await choosing, true, serial.error)
    const asked = eventsSince(e, 'port-request').at(-1).detail
    assert.deepEqual(asked.filters, [{ usbVendorId: 0x0c2e }, { usbVendorId: 0x0536 }])
    assert.deepEqual(asked.listed, [], 'the cable is not in the Honeywell list')
    assert.equal(asked.scanner, true)
    assert.equal(eventsSince(e, 'foreign-close').length, 1)
    await until(ready, 4000, 'ready on the scanner')
    assert.equal(serial.info, 'USB 0c2e:0b61 (Honeywell)')
    assert.deepEqual(storedPort(), scannerIds)

    // the Honeywell list closed without a pick: "Show all ports" is offered, the open port stays open
    sim.setOpt('requestPortCancel', true)
    userActive = true
    const cancelled = serialMod.choosePort()
    userActive = false
    assert.equal(await cancelled, false)
    sim.setOpt('requestPortCancel', false)
    assert.equal(serial.problem?.kind, 'not-picked')
    assert.equal(serial.problem.showAll, true)
    assert.equal(serial.connected, true)
    // picking the open port again changes nothing
    userActive = true
    e = sim.events.length
    const same = serialMod.choosePort()
    userActive = false
    assert.equal(await same, true)
    assert.equal(eventsSince(e, 'port-close').length + eventsSince(e, 'port-open').length, 0, 'no reconnect for the same port')
    assert.equal(serial.problem, null)

    // unplugged and plugged in again: the 'connect' event's port (a new SerialPort object) opens, not the cable
    sim.setOpt('newPortOnReconnect', true)
    const before = sim.port
    sim.disconnect()
    await until(() => !serial.connected && hw.status === 'disconnected', 2000, 'unplugged')
    e = sim.events.length
    sim.reconnect()
    await until(ready, 4000, 'ready after plugging in again')
    assert.notEqual(sim.port, before, 'a new port object')
    assert.equal(eventsSince(e, 'foreign-open').length, 0)
    assert.equal(eventsSince(e, 'port-open').length, 1)
    sim.setOpt('newPortOnReconnect', false)

    // the cable plugged in while nothing is connected: not opened by itself
    await serialMod.disconnectSerial()
    e = sim.events.length
    assert.equal(sim.plugInForeign(0), true)
    await sleep(30)
    assert.equal(serial.connected, false)
    assert.equal(eventsSince(e, 'foreign-open').length, 0)

    // "Forget this port": closed, the permission taken back, nothing opens by itself afterwards
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    await until(ready, 4000, 'ready')
    e = sim.events.length
    assert.deepEqual(await serialMod.forgetSerial(), { port: true, forgotten: true })
    assert.equal(eventsSince(e, 'port-forget').length, 1)
    assert.equal(serial.connected, false)
    assert.equal(hw.status, 'disconnected')
    assert.deepEqual(storedPort(), { forgotten: true })
    assert.deepEqual(await navigator.serial.getPorts(), [cable])
    assert.equal(await serialMod.connectSerial({ prompt: false }), false, 'the cable is not taken instead')
    assert.equal(eventsSince(e, 'foreign-open').length, 0)
  } finally {
    for (const f of sim.foreignPorts) await f.close().catch(() => {})
    sim.removeForeignPorts()
    sim.setOpt('pickPort', 'scanner')
    sim.setOpt('requestPortCancel', false)
    sim.setOpt('newPortOnReconnect', false)
    userActive = false
  }
  // back to the scanner for the suites (Connect: getPorts() first, then the list - the click's activation lasts)
  userActive = true
  assert.equal(await serialMod.connectSerial(), true, serial.error)
  userActive = false
  await until(ready, 4000, 'ready')
})

await step('serial.js: 64 KiB buffers or smaller, open errors in plain words per system, the dead port closed after an unplug', async () => {
  const netErr = Object.assign(new Error("Failed to execute 'open' on 'SerialPort': Failed to open serial port."), { name: 'NetworkError' })
  // Linux: the dialout group first (the command, a new login), then another tab or program, then ModemManager
  const linux = serialMod.describeSerialError(netErr, { platform: 'linux' })
  assert.equal(linux.kind, 'open-failed')
  assert.match(linux.steps[0].text, /group dialout/)
  assert.equal(linux.steps[0].command, 'sudo usermod -aG dialout "$USER"')
  assert.match(linux.steps[0].after, /log out and back in .*new login/)
  assert.match(linux.steps[1].text, /Another QuickIMS tab or window, or another program/)
  assert.match(linux.steps[2].text, /ModemManager/)
  assert.match(linux.steps.at(-1).text, /about:\/\/device-log/)
  assert.match(linux.error, /dialout/)
  assert.equal(linux.details, "NetworkError: Failed to execute 'open' on 'SerialPort': Failed to open serial port.")
  const windows = serialMod.describeSerialError(netErr, { platform: 'windows' })
  assert.match(windows.steps[0].text, /another program \(EZConfig/)
  assert.match(windows.steps[1].text, /Honeywell USB serial driver/)
  assert.ok(!JSON.stringify(windows).includes('dialout'), 'no Linux advice on Windows')
  for (const platform of ['mac', 'chromeos']) {
    const d = serialMod.describeSerialError(netErr, { platform })
    assert.match(d.steps[0].text, /Another QuickIMS tab or window/)
    assert.match(d.steps.at(-1).text, /about:\/\/device-log/)
    assert.ok(!JSON.stringify(d).includes('dialout'), `no Linux advice on ${platform}`)
  }
  assert.match(JSON.stringify(serialMod.describeSerialError(netErr, { platform: '' })), /dialout/, 'an unknown system mentions Linux too')
  const named = (name, message) => Object.assign(new Error(message), { name })
  assert.equal(serialMod.describeSerialError(named('InvalidStateError', 'The port is already open.')).kind, 'already-open')
  assert.equal(serialMod.describeSerialError(named('TypeError', 'bad')).kind, 'bad-options')
  assert.match(serialMod.describeSerialError(named('SecurityError', 'x')).error, /click Connect again/i)
  assert.equal(serialMod.describeSerialError(named('NotFoundError', 'x')).showAll, false, 'an unfiltered list has no wider one')
  // the system, from userAgentData or the user agent string
  assert.equal(serialMod.clientPlatform({ userAgentData: { platform: 'Linux' } }), 'linux')
  assert.equal(serialMod.clientPlatform({ userAgentData: { platform: 'Chrome OS' } }), 'chromeos')
  assert.equal(serialMod.clientPlatform({ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/120.0' }), 'chromeos')
  assert.equal(serialMod.clientPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0' }), 'linux')
  assert.equal(serialMod.clientPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'windows')
  assert.equal(serialMod.clientPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), 'mac')
  assert.equal(serialMod.clientPlatform({}), '')

  try {
    // a port the system does not open (no access rights, or in use): connect fails with the help, not a raw text
    await serialMod.disconnectSerial()
    assert.ok((await navigator.serial.getPorts()).includes(sim.port), 'the scanner is allowed')
    sim.setOpt('openError', 'NetworkError')
    assert.equal(await serialMod.connectSerial({ prompt: false }), false)
    assert.equal(serial.connected, false)
    assert.equal(serial.problem?.kind, 'open-failed')
    assert.equal(serial.problem.details, 'NetworkError: Failed to open serial port.')
    assert.ok(serial.problem.steps.length >= 3)
    sim.setOpt('openError', '')

    // buffers: 64 KiB; a browser that cannot set them up gets 16 KiB, then its default (255 bytes)
    for (const [limit, expected] of [[32768, 16384], [1000, 255], [0, 65536]]) {
      await serialMod.disconnectSerial()
      sim.setOpt('maxBufferSize', limit)
      const e = sim.events.length
      assert.equal(await serialMod.connectSerial({ prompt: false }), true, serial.error)
      assert.equal(eventsSince(e, 'port-open').at(-1).detail.bufferSize, expected, `limit ${limit}`)
      assert.equal(serial.bufferSize, expected)
      await until(ready, 4000, 'ready')
    }
    assert.equal(serial.problem, null, 'no problem left after connecting')
  } finally {
    sim.setOpt('openError', '')
    sim.setOpt('maxBufferSize', 0)
    if (!serial.connected) await serialMod.connectSerial({ prompt: false })
  }

  // unplugged: the dead port is closed once (its InvalidStateError is ignored); plugging in reconnects
  const dead = sim.port
  let closes = 0
  dead.close = function (...a) {
    closes++
    return Object.getPrototypeOf(this).close.apply(this, a)
  }
  try {
    sim.disconnect()
    await until(() => !serial.connected, 2000, 'unplugged')
    await until(() => closes === 1, 2000, 'close() of the dead port')
    await sleep(40)
    assert.equal(closes, 1, 'closed once')
  } finally {
    delete dead.close
  }
  sim.reconnect()
  await until(ready, 4000, 'ready after plugging in again')
})

await step('computer sounds: "Already scanned" plays Double blip at Medium, at All and Errors only, not at Off; the others unchanged', async () => {
  // This device -> Feedback is read through lib/storage.js, which uses window.localStorage
  window.localStorage = globalThis.localStorage
  const feedbackOf = (v) => (v ? localStorage.setItem('qims.feedback', JSON.stringify(v)) : localStorage.removeItem('qims.feedback'))
  const play = (kind, v) => {
    feedbackOf(v)
    tones.length = 0
    ui.feedback[kind]()
    return tones.map((x) => ({ freq: x.freq, type: x.type, at: x.at, gain: Math.round(x.gain * 10000) / 10000 }))
  }
  hwSettings.feedback.mode = 'computer'
  try {
    assert.deepEqual(play('double'), [{ freq: 1320, type: 'square', at: 0, gain: 0.06 }, { freq: 1320, type: 'square', at: 0.09, gain: 0.06 }])
    assert.equal(play('double', { sound: 'errors' }).length, 2, 'Errors only: it plays, like Needs attention')
    assert.equal(play('ok', { sound: 'errors' }).length, 0)
    assert.deepEqual(play('double', { sound: 'off' }), [], 'Off: silent')
    assert.deepEqual(play('double', { double: { volume: 'low' } }).map((x) => x.gain), [0.03, 0.03])
    assert.deepEqual(play('double', { double: { volume: 'high' } }).map((x) => x.gain), [0.096, 0.096])
    assert.deepEqual(play('double', { double: { tone: 'thud', volume: 'high' } }).map((x) => [x.freq, x.gain]), [[330, 0.144], [247, 0.144]])
    assert.deepEqual(play('double', { double: { tone: 'none' } }), [])
    // ok / warn / error / read as before
    assert.deepEqual(play('ok').map((x) => [x.freq, x.type, x.gain]), [[1760, 'square', 0.06], [2349, 'square', 0.06]])
    assert.deepEqual(play('warn').map((x) => [x.freq, x.type, x.gain]), [[880, 'triangle', 0.09]])
    assert.deepEqual(play('error').map((x) => [x.freq, x.type, x.gain]), [[220, 'sawtooth', 0.08], [180, 'sawtooth', 0.08]])
    assert.deepEqual(play('read').map((x) => [x.freq, x.type, x.gain]), [[2600, 'square', 0.05]])
    // the Test of This device plays it on the computer also in the scanner modes
    hwSettings.feedback.mode = 'scanner'
    feedbackOf(null)
    tones.length = 0
    ui.testComputerSound('double')
    assert.deepEqual(tones.map((x) => x.freq), [1320, 1320])
  } finally {
    hwSettings.feedback.mode = 'computer'
    feedbackOf(null)
    delete window.localStorage
    tones.length = 0
  }
})

// =================================================================================================
// The suite, once per simulator variant
// =================================================================================================
async function suite(variant) {
  const o = { ...SIM_BASE, ...variant }
  const name = label(variant)
  const tag = `[${name}]`
  await useVariant(o)
  const start = tables()

  // After a failed step: scanner and QuickIMS back to the variant's start (the scanner's tables
  // set directly, then a new connection check), so one failure does not fail every later step.
  async function recover() {
    try {
      for (const [k, v] of Object.entries(o)) sim.setOpt(k, v)
      sim.setOpt('requestPortCancel', false)
      sim.granted = true
      if (!sim.attached) sim.reconnect()
      await until(() => !serial.connecting && !hw.busy, 8000, 'idle')
      for (const [map, from] of [[sim.settings, start.active], [sim.saved, start.saved]]) {
        map.clear()
        for (const [k, v] of Object.entries(from)) map.set(k, v)
      }
      Object.assign(hwSettings, { autoHello: true, commandTimeoutMs: 800, idleFlushMs: 100, encoding: 'auto' })
      hwSettings.feedback.mode = 'computer'
      if (!serial.connected) await serialMod.connectSerial({ prompt: false })
      for (const k of Object.keys(hw.values)) delete hw.values[k]
      await H.hello()
      await sim.flush()
      await sleep(30)
      stray.length = 0
      console.log(`     (recovered: ${hw.status})`)
    } catch (e) {
      console.log(`     (recovery failed: ${e?.message || e})`)
    }
  }
  const s = async (title, fn) => {
    if (!(await step(`${tag} ${title}`, fn))) await recover()
  }

  await s(`connectSerial({ prompt: true }) + hello: ready, identity from REVINF, sound values`, async (t) => {
    const e0 = sim.events.length
    const c0 = sim.commands.length
    assert.equal(await serialMod.connectSerial({ prompt: false }), false, 'no permission yet: nothing happens without the prompt')
    userActive = true // the Connect button
    const ok = await serialMod.connectSerial({ prompt: true })
    userActive = false
    assert.equal(ok, true, serial.error)
    assert.equal(eventsSince(e0, 'port-request').at(-1)?.detail.result, 'granted')
    assert.equal(eventsSince(e0, 'port-open').length, 1)
    assert.ok(eventsSince(e0, 'signals').some((e) => e.detail.dataTerminalReady && e.detail.requestToSend), 'DTR/RTS set after open')
    assert.equal(serial.connected, true)
    assert.equal(serial.info, 'USB 0c2e:0b61 (Honeywell)')
    assert.deepEqual({ ...serial.usb }, { vendorId: 0x0c2e, productId: 0x0b61 })
    sim.scan('EARLY-1') // scanned while QuickIMS checks the connection
    await until(ready, 4000, () => `ready (status ${hw.status})`)
    await t.take(['EARLY-1'])
    assert.deepEqual(sent(c0), ['BEPLVL?!', 'REVINF.', 'BEP?!', 'BELBEP?!'], 'connection check, identity, sound settings')
    assert.deepEqual(
      { model: hw.identity.model, serialNumber: hw.identity.serialNumber, firmware: hw.identity.firmware },
      { model: 'Xenon Ultra 1960g', serialNumber: '24123B4567', firmware: 'BF000123BAA' },
    )
    assert.match(hw.identity.text, /Product Name: Xenon Ultra 1960g/)
    assert.ok(!/[\x05\x06\x15\x16]/.test(hw.identity.text), 'no status or SYN bytes in the identity text')
    for (const k of H.keysIn('sound')) assert.equal(hw.values[k], sim.settings.get(k), k)
    assert.equal(hw.caps.commands, true)
    assert.equal(hw.caps.replyPrefix, o.echoPrefix)
    assert.equal(typeof hw.rttMs, 'number')
    assert.ok(serial.rxBytes > 0 && serial.txBytes > 0 && serial.lastRxAt > 0)
    assert.equal(hw.unsupported.BEPLVL, undefined)
  })

  await s(`query / readSettings: active and saved tables, tag-level grouping, ENQ`, async () => {
    const keys = [...H.keysIn('scanning'), ...H.keysIn('codes'), ...H.keysIn('maintenance')]
    let c0 = sim.commands.length
    const got = await H.readSettings(keys)
    for (const k of keys) assert.equal(got[k], sim.settings.get(k), k)
    for (const k of keys) assert.equal(hw.values[k], sim.settings.get(k), k)
    // >= 3 keys of a tag: one TAG? query (DLY, TRG); the others one by one
    assert.deepEqual(sent(c0), [
      'DLY?!', 'TRG?!', 'SCNLED?!', 'SCNAIM?!', 'DECWIN?!', 'DECLDI?!', 'MAXENA?!', 'QRCWEB?!', 'QRCENA?!', 'IDMENA?!', 'PDFENA?!',
      'AZTENA?!', 'MPDENA?!', 'COMENA?!', 'DOTENA?!', 'DPMENA?!', 'POSTAL?!', 'RMVFNC?!', 'TSTMNU?!',
    ])
    // the saved table differs after a temporary change
    assert.equal((await H.applySettings({ BEPLVL: '1' }, { temporary: true })).status, 'ack')
    c0 = sim.commands.length
    const saved = await H.readSettings(['BEPLVL', 'MAXENA', 'BEPRPT', 'BEPERR'], { table: 'saved' })
    assert.deepEqual(sent(c0), ['BEP?.', 'MAXENA?.'])
    assert.deepEqual(saved, { BEPLVL: '3', MAXENA: '0', BEPRPT: '1', BEPERR: '1' })
    assert.equal(hw.saved.BEPLVL, '3')
    assert.equal(hw.values.BEPLVL, '1')
    // query(): current, saved, default, range, whole tag, unknown
    assert.deepEqual(await H.query('BEPLVL?'), [{ tag: 'BEP', sub: 'LVL', data: '1', status: 'ack' }])
    assert.deepEqual(await H.query('BEPLVL?', { table: 'saved' }), [{ tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' }])
    assert.equal((await H.query('BEPLVL^'))[0].data, '3')
    assert.equal((await H.query('BEPFQ1*'))[0].data, o.customPitch ? '400-9000' : '1600|2700|4200')
    assert.equal((await H.query('BEPLVL*'))[0].data, '0-3')
    const bep = await H.query('BEP?')
    for (const k of H.keysIn('sound').filter((x) => x.startsWith('BEP'))) assert.ok(bep.some((it) => it.tag + it.sub === k && it.status === 'ack'), k)
    assert.deepEqual(await H.query('XYZABC?'), [{ tag: 'XYZ', sub: 'ABC', data: '?', status: 'enq' }])
    // Host ACK is documented for the cordless 1962 only (User Guide p. 73): ENQ on this scanner unless it knows it
    const ack = await H.readSettings(['HSTACK'])
    if (o.hostAck) {
      assert.deepEqual(ack, { HSTACK: '0' })
      assert.equal(hw.unsupported.HSTACK, undefined)
    } else {
      assert.deepEqual(ack, {})
      assert.equal(hw.unsupported.HSTACK, 'enq')
    }
    // the log shows what went over the wire
    const tx = hw.log.filter((l) => l.dir === 'tx').at(-1)
    assert.equal(tx.text, '⟨SYN⟩M⟨CR⟩HSTACK?!')
    assert.equal(tx.hex, H.hex(H.menuCommand('HSTACK?', '!')))
    assert.equal((await H.applySettings({ BEPLVL: '3' }, { temporary: true })).status, 'ack')
  })

  await s(`applySettings: temporary ('!') vs saved ('.'), per-key status, validation, splitting`, async () => {
    let c0 = sim.commands.length
    let r = await H.applySettings({ BEPLVL: '2', BEPRPT: '2', BELBEP: '1' }, { temporary: true })
    assert.deepEqual(r, { status: 'ack', perKey: { BEPLVL: 'ack', BEPRPT: 'ack', BELBEP: 'ack' } })
    assert.deepEqual(sent(c0), ['BEPLVL2,RPT2;BELBEP1!'])
    assert.deepEqual([sim.settings.get('BEPLVL'), sim.settings.get('BEPRPT'), sim.settings.get('BELBEP')], ['2', '2', '1'])
    assert.deepEqual([sim.saved.get('BEPLVL'), sim.saved.get('BEPRPT'), sim.saved.get('BELBEP')], ['3', '1', '0'], 'temporary: not saved')
    assert.deepEqual([hw.values.BEPLVL, hw.values.BEPRPT, hw.values.BELBEP], ['2', '2', '1'])
    r = await H.applySettings({ BEPLVL: '1', MAXENA: '1' })
    assert.equal(r.status, 'ack')
    assert.deepEqual([sim.saved.get('BEPLVL'), sim.saved.get('MAXENA')], ['1', '1'], 'saved')
    assert.deepEqual([sim.settings.get('BEPLVL'), sim.settings.get('MAXENA')], ['1', '1'], 'a saved change is active at once')
    assert.deepEqual([hw.saved.BEPLVL, hw.saved.MAXENA], ['1', '1'])
    // a pitch between the presets: only when the scanner takes custom values
    r = await H.applySettings({ BEPFQ1: '3000' }, { temporary: true })
    if (o.customPitch) {
      assert.equal(r.status, 'ack')
      assert.equal(sim.settings.get('BEPFQ1'), '3000')
    } else {
      assert.deepEqual(r, { status: 'nak', perKey: { BEPFQ1: 'nak' } })
      assert.equal(sim.settings.get('BEPFQ1'), '2700')
      assert.equal(hw.values.BEPFQ1, '2700', 'a refused value is not taken over')
    }
    assert.equal((await H.applySettings({ BEPFQ1: '4200', BEPFQ2: '3250' }, { temporary: true })).status, 'ack', 'presets always work')
    // invalid values are rejected before anything is sent
    c0 = sim.commands.length
    await assert.rejects(H.applySettings({ BEPLVL: '7' }), /Volume/)
    await assert.rejects(H.applySettings({ BEPFQ1: '12000' }, { temporary: true }), /pitch/i)
    assert.equal(sim.commands.length, c0, 'nothing sent for invalid values')
    // a setting this scanner does not know (ENQ) next to one it knows
    r = await H.applySettings({ BEPLVL: '2', HSTATO: '10' }, { temporary: true })
    if (o.hostAck) assert.deepEqual(r, { status: 'ack', perKey: { BEPLVL: 'ack', HSTATO: 'ack' } })
    else {
      assert.deepEqual(r, { status: 'mixed', perKey: { BEPLVL: 'ack', HSTATO: 'enq' } })
      assert.equal(hw.unsupported.HSTATO, 'enq')
    }
    // many settings at once (every catalog setting): split into commands of at most 180 characters
    const many = Object.fromEntries(H.ALL_KEYS.map((k) => [k, sim.settings.get(k)]))
    c0 = sim.commands.length
    r = await H.applySettings(many, { temporary: true })
    assert.equal(r.status, 'ack', JSON.stringify(r.perKey))
    const parts = sent(c0)
    assert.equal(parts.length, H.splitCommands(many).length)
    assert.ok(parts.length >= 2 && parts.every((p) => p.length <= 181 && p.endsWith('!')), JSON.stringify(parts))
    // back to where the variant started (saved, so both tables)
    r = await H.applySettings({ BEPLVL: '3', BEPRPT: '1', BELBEP: '0', MAXENA: '0', BEPFQ1: '2700', BEPFQ2: '250' })
    assert.equal(r.status, 'ack')
  })

  await s(`scans: around commands, during reads, right after REVINF, encodings, stray replies`, async (t) => {
    sim.scan('ITEM-1')
    await t.take(['ITEM-1'])
    sim.scan('ITEM-2')
    const q = H.command('BEPLVL?', { storage: '!' })
    sim.scan('ITEM-3')
    const r = await q
    assert.equal(r.status, 'ack')
    assert.equal(r.items[0].data, '3')
    await t.take(['ITEM-2', 'ITEM-3'])
    // a burst of scans while settings are being read
    const reading = H.readSettings(H.keysIn('codes'))
    for (let i = 0; i < 6; i++) sim.scan(`BURST-${i}`)
    const got = await reading
    for (const k of H.keysIn('codes')) assert.equal(got[k], sim.settings.get(k), k)
    await t.take(['BURST-0', 'BURST-1', 'BURST-2', 'BURST-3', 'BURST-4', 'BURST-5'])
    // a scan right after the REVINF text is a scan, not part of the scanner's identity
    const c0 = sim.commands.length
    const rv = H.revinf()
    await until(() => sent(c0).includes('REVINF.'), 2000, 'REVINF sent')
    sim.scan('AFTER-REVINF')
    const id = await rv
    assert.equal(id.serialNumber, '24123B4567')
    assert.ok(!id.text.includes('AFTER-REVINF'), id.text)
    await t.take(['AFTER-REVINF'])
    // text encodings and control characters inside the data
    sim.scan('Größe 5 µm')
    await t.take(['Größe 5 µm'])
    sim.scan('Café 5 €', { encoding: 'windows-1252' })
    await t.take(['Café 5 €'])
    const gs1 = '0109501101020917\x1d10ABC123'
    sim.scan(gs1, { symbology: 'gs1-datamatrix' })
    await t.take([gs1])
    // a reply after its time-out is dropped; the next command still gets its own reply
    hwSettings.commandTimeoutMs = 150
    sim.setOpt('replyLatencyMs', 300)
    assert.equal((await H.command('BEPLVL?', { storage: '!' })).status, 'timeout')
    sim.setOpt('replyLatencyMs', null)
    hwSettings.commandTimeoutMs = 800 // the scanner answers in order: this reply comes after the late one
    const next = await H.command('BELBEP?', { storage: '!' })
    assert.deepEqual([next.status, next.items[0]?.tag + next.items[0]?.sub, next.items[0]?.data], ['ack', 'BELBEP', '0'])
    sim.scan('AFTER-LATE-1')
    await t.take(['AFTER-LATE-1'])
    // a reply nobody waits for (written past the command queue) is dropped, never a scan
    const l0 = hw.log.at(-1)
    await serialMod.writeSerial(H.menuCommand('BEPLVL?', '!'))
    await until(() => logSince(l0).some((l) => /stray reply/i.test(l.text)), 2000, 'the stray reply to be logged')
    // without the Honeywell layer, the built-in line splitter turns lines into scans
    serialMod.setSerialSink(null)
    sim.scan('SPLITTER-1')
    await t.take(['SPLITTER-1'])
    serialMod.setSerialSink(H.receiveBytes)
    sim.scan('SINK-BACK-1')
    await t.take(['SINK-BACK-1'])
  })

  await s(`runAction: suffix, AIM ID prefix, trigger modes, centering, test menu, info commands`, async (t) => {
    // "Prepare scanner for QuickIMS": CR after every scan
    let r = await H.runAction(H.ACTIONS.addCrSuffix.body)
    assert.equal(r.status, 'ack')
    assert.deepEqual([sim.settings.get('SUFBK2'), sim.saved.get('SUFBK2')], ['990D', '990D'])
    // no suffix at all: QuickIMS ends the scan after a pause
    r = await H.runAction(H.ACTIONS.clearSuffixes.body)
    assert.equal(r.status, 'ack')
    assert.equal(sim.settings.get('SUFBK2'), '')
    const at = Date.now()
    sim.scan('NO-SUFFIX-1')
    await t.take(['NO-SUFFIX-1'])
    assert.ok(Date.now() - at >= hwSettings.idleFlushMs - 10, 'flushed after the idle time')
    // a scan without suffix right before a reply: still a scan, and the reply is found
    sim.scan('NO-SUFFIX-2')
    const glued = await H.command('BEPLVL?', { storage: '!' })
    assert.deepEqual([glued.status, glued.items[0]?.data], ['ack', '3'])
    await t.take(['NO-SUFFIX-2'])
    assert.equal((await H.runAction(H.ACTIONS.addCrSuffix.body)).status, 'ack')
    // AIM ID before every scan; codes.js separates it (GS1 detection)
    r = await H.runAction(H.ACTIONS.aimIdOn.body)
    assert.equal(r.status, 'ack')
    assert.deepEqual(r.items.map((it) => it.tag + it.sub + it.data), ['PRECA2', 'PREBK2995C81'])
    assert.equal(sim.settings.get('PREBK2'), '995C81')
    sim.scan('AIM-1')
    await t.take([']C0AIM-1'])
    assert.deepEqual(codes.stripAim(']C0AIM-1'), [']C0', 'AIM-1'])
    sim.scan('0109501101020917', { symbology: 'gs1-128' })
    await t.take([']C10109501101020917'])
    const cand = codes.scanCandidates(']C10109501101020917')
    assert.equal(cand.aim, ']C1')
    assert.equal(cand.text, '0109501101020917')
    r = await H.runAction(H.ACTIONS.clearPrefixes.body)
    assert.equal(r.status, 'ack')
    assert.equal(sim.settings.get('PREBK2'), '')
    sim.scan('AIM-2')
    await t.take(['AIM-2'])
    // trigger modes are write-only: QuickIMS remembers the last one it set
    for (const m of H.TRIGGER_MODES) {
      r = await H.runAction(m.id)
      assert.equal(r.status, 'ack', m.id)
      assert.deepEqual([sim.settings.get('TRIGGER_MODE'), sim.saved.get('TRIGGER_MODE')], [m.id, m.id])
      assert.equal(hw.lastTriggerMode, m.id)
      assert.equal(JSON.parse(localStorage.getItem('qims.honeywell.triggerMode')), m.id)
    }
    // in a hands-free mode the serial trigger is ignored (it needs Manual Trigger mode, User Guide p. 84/242)
    sim.queueTriggerScan('AFTER-MODE-1')
    const e0 = sim.events.length
    assert.equal(await H.trigger(true), true)
    await until(() => eventsSince(e0, 'trigger-on').length, 1000, 'trigger-on')
    assert.equal(eventsSince(e0, 'trigger-on')[0].detail.ignored, true)
    await sleep(120)
    assert.equal(t.scans.length, 0, 'no scan in presentation mode')
    // manual trigger again, first temporarily: the queued scan now fires
    r = await H.runAction('PAPHHF', { storage: '!' })
    assert.equal(r.status, 'ack')
    assert.deepEqual([sim.settings.get('TRIGGER_MODE'), sim.saved.get('TRIGGER_MODE')], ['PAPHHF', 'PAPSPE'])
    await H.trigger(true)
    await t.take(['AFTER-MODE-1'])
    assert.equal((await H.runAction('PAPHHF')).status, 'ack')
    assert.equal(sim.saved.get('TRIGGER_MODE'), 'PAPHHF')
    // single-code centering on and off
    r = await H.runAction(H.ACTIONS.centeringOn.body)
    assert.equal(r.status, 'ack')
    assert.equal(r.items.length, 5)
    assert.deepEqual(['DECWIN', 'DECTOP', 'DECBOT', 'DECRGT', 'DECLFT'].map((k) => sim.settings.get(k)), ['1', '49', '51', '51', '49'])
    assert.equal(hw.values.DECWIN, '1')
    r = await H.runAction(H.ACTIONS.centeringOff.body)
    assert.equal(r.status, 'ack')
    assert.equal(sim.settings.get('DECWIN'), '0')
    assert.equal(hw.values.DECWIN, '0')
    assert.equal((await H.applySettings({ DECTOP: '40', DECBOT: '60', DECRGT: '60', DECLFT: '40' })).status, 'ack', 'window back to the defaults')
    // Test menu: a scanned programming code is also sent to QuickIMS
    assert.equal((await H.applySettings({ TSTMNU: '1' }, { temporary: true })).status, 'ack')
    sim.scanMenuCode('BEPLVL2', { storage: '!' })
    await t.take(['BEPLVL2'])
    assert.equal((await H.readSettings(['BEPLVL'])).BEPLVL, '2', 'the programming code changed the volume')
    assert.equal((await H.applySettings({ TSTMNU: '0', BEPLVL: '3' }, { temporary: true })).status, 'ack')
    // info commands run as actions: their text is the result, never a scan
    sim.setOpt('plugins', ['QIMS-PLUGIN-1', 'QIMS-PLUGIN-2'])
    r = await H.runAction(H.ACTIONS.listApps.body)
    await sleep(20)
    assert.deepEqual(t.scans.map((s) => s.value), [], 'the app list is not sent as scans')
    assert.equal(r.status, 'ack')
    assert.match(r.text, /QIMS-PLUGIN-1\nQIMS-PLUGIN-2/)
    r = await H.runAction(H.ACTIONS.showRevision.body)
    await sleep(20)
    assert.deepEqual(t.scans.map((s) => s.value), [], 'the scanner information is not sent as scans')
    assert.equal(r.status, 'ack')
    assert.match(r.text, /Serial Number: 24123B4567/)
    sim.setOpt('plugins', [])
    sim.scan('AFTER-INFO-1')
    await t.take(['AFTER-INFO-1'])
  })

  await s(`trigger and BEL: serial trigger reaches the scan bus, read time-out, BEL beep counts`, async (t) => {
    sim.queueTriggerScan('TRIGGERED-1')
    let e0 = sim.events.length
    const x0 = sim.txLog.length
    assert.equal(await H.trigger(true), true)
    await t.take(['TRIGGERED-1'])
    assert.deepEqual([...sim.txLog[x0].bytes], [0x16, 0x54, 0x0d], 'SYN T CR')
    assert.equal(eventsSince(e0, 'trigger-on')[0].detail.ignored, false)
    assert.ok(bus.scanLog.some((s) => s.value === 'TRIGGERED-1' && s.source === 'serial'))
    assert.equal(await H.trigger(false), true)
    await until(() => eventsSince(e0, 'trigger-off').length, 1000, 'trigger-off')
    assert.deepEqual([...sim.txLog.at(-1).bytes], [0x16, 0x55, 0x0d], 'SYN U CR')
    // the scanner gives up after the read time-out (TRGSTO)
    assert.equal((await H.applySettings({ TRGSTO: '120' }, { temporary: true })).status, 'ack')
    e0 = sim.events.length
    await H.trigger(true)
    await sim.waitFor('trigger-timeout', { since: e0, timeoutMs: 2000 })
    assert.equal((await H.applySettings({ TRGSTO: '30000' }, { temporary: true })).status, 'ack')
    // BEL: one beep per BEL with Beep on BEL on
    assert.equal((await H.applySettings({ BELBEP: '1' }, { temporary: true })).status, 'ack')
    let b0 = sim.belCount()
    assert.equal(await H.bel(3, 15), true)
    await until(() => sim.belCount() - b0 === 3, 2000, () => `3 BEL beeps, got ${sim.belCount() - b0}`)
    assert.equal(await H.bel(0), false, 'nothing to send')
    assert.equal((await H.applySettings({ BELBEP: '0' }, { temporary: true })).status, 'ack')
    b0 = sim.belCount()
    const tx0 = sim.txLog.length
    assert.equal(await H.bel(2, 5), true, 'sent')
    await sim.flush()
    assert.equal(sim.belCount(), b0, 'Beep on BEL off: the scanner stays quiet')
    assert.equal(sim.txLog.slice(tx0).filter((x) => x.bytes.length === 1 && x.bytes[0] === 0x07).length, 2)
  })

  await s(`capturePhoto: sizes, rotation, picture bytes as shipped, in-stand sensor, BMP/TIFF`, async () => {
    const cases = [
      [{ size: 'full' }, 'IMGSNP1P0T1L1B;IMGSHP6F80J2P', 64, 48],
      [{ size: 'half', quality: 50 }, 'IMGSNP1P0T1L1B;IMGSHP6F50J2S2P', 32, 24],
      [{ size: 'third', lights: false, beep: false }, 'IMGSNP1P0T0L0B;IMGSHP6F80J3S2P', 22, 16],
      [{ rotate: 90, autoContrast: true, sharpen: true, protocol: '0' }, 'IMGSNP1P0T1L1B;IMGSHP6F80J1ir1H14E0P', 48, 64],
    ]
    for (const [opts, body, w, h] of cases) {
      const e0 = sim.events.length
      const r0 = sim.rxLog.length
      const c0 = sim.commands.length
      const p = await H.capturePhoto({ waitForTrigger: false, ...opts })
      assert.equal(p.command, body)
      // the default command names its transfer protocol and ends with '!' (the volatile table)
      assert.ok(sent(c0).includes(body + '!'), JSON.stringify(sent(c0)))
      assert.equal(p.components, 1, 'a grayscale JPEG')
      const shipped = eventsSince(e0, 'photo').find((e) => e.detail.phase === 'shipped')
      assert.ok(shipped, 'the scanner shipped a picture')
      assert.deepEqual([p.format, p.width, p.height, p.bytes], ['jpeg', w, h, shipped.detail.bytes])
      const wire = sim.rxLog.slice(r0).filter((x) => x.kind === 'image').at(-1).bytes
      assert.deepEqual([...p.image], [...wire.subarray(wire.length - p.image.length)], 'exactly the picture bytes')
      assert.equal(p.blob.type, 'image/jpeg')
      assert.equal(p.blob.size, p.bytes)
      assert.match(p.url, /^blob:/)
      URL.revokeObjectURL(p.url)
      assert.match(p.rawHead, /^[0-9A-F]{2}( [0-9A-F]{2})+$/)
      assert.deepEqual([p.reply.status, p.reply.prefixEchoed], ['ack', o.echoPrefix])
      assert.equal(sim.settings.get('TRGSSW'), '1', 'in-stand sensor restored')
    }
    assert.ok(sim.commands.some((c) => c.text === 'TRGSSW0!') && sim.commands.at(-1).text === 'TRGSSW1!', 'in-stand sensor off for the photo, then back')
    assert.equal(sim.saved.get('TRGSSW'), '1', 'never saved')
    // in a stand: imaging needs In-Stand Sensor off (User Guide p. 89/215)
    sim.setOpt('inStand', true)
    const refusedAt = Date.now()
    await assert.rejects(H.capturePhoto({ waitForTrigger: false, instandOff: false }), (e) => e.code === 'refused' && /refused/.test(e.message))
    assert.ok(Date.now() - refusedAt < 2000, `a refusal is recognised at once, not at the time-out (${Date.now() - refusedAt} ms)`)
    const p = await H.capturePhoto({ waitForTrigger: false, instandOff: true })
    assert.equal(p.format, 'jpeg')
    sim.setOpt('inStand', false)
    // other picture formats through the console path (command with kind 'image')
    let r = await H.command('IMGSNP1P0T0L;IMGSHP8F', { kind: 'image', timeoutMs: 5000 })
    assert.equal(r.status, 'ack', r.text)
    assert.deepEqual([r.image.format, r.image.done, r.image.width, r.image.height], ['bmp', true, 64, 48])
    // 16 x 13 BMP = 1286 = 0x0506 bytes: a length field holding ACK and ENQ bytes
    r = await H.command('IMGSHP8F0L16R0T13B', { kind: 'image', timeoutMs: 5000 })
    assert.equal(r.status, 'ack', `${r.status}: ${H.visible(r.raw.subarray(0, 16))}`)
    assert.deepEqual([r.image.format, r.image.width, r.image.height, r.image.image.length], ['bmp', 16, 13, 1286])
    r = await H.command('IMGSHP3F', { kind: 'image', timeoutMs: 5000 })
    assert.equal(r.image.format, 'tiff')
    assert.deepEqual([...r.image.image.subarray(0, 4)], [0x49, 0x49, 0x2a, 0x00])
    // the Lab's photo command options: storage character and SYN M CR prefix (spec 3.7)
    for (const [extra, bytes] of [
      [{ storage: '!', prefix: false }, 'IMGSNP1P0T1L1B;IMGSHP6F50J2S2P!'],
      [{ storage: '' }, '\x16M\rIMGSNP1P0T1L1B;IMGSHP6F50J2S2P'],
      [{ storage: '.', protocol: '' }, '\x16M\rIMGSNP1P0T1L1B;IMGSHP6F50J2S.'], // the commands of QuickIMS before 2P and '!'
    ]) {
      const x0 = sim.txLog.length
      const q = await H.capturePhoto({ waitForTrigger: false, size: 'half', quality: 50, ...extra })
      assert.deepEqual([q.format, q.width], ['jpeg', 32], JSON.stringify(extra))
      assert.ok(sim.txLog.slice(x0).some((x) => x.text === bytes), `sent ${JSON.stringify(bytes)}`)
    }
    // a picture that is still arriving at the time-out is not cut off (it ends after 4 s without data), and no
    // part of it becomes a scan
    sim.setOpt('chunkSize', 64)
    sim.setOpt('chunkGapMs', 40)
    const slow = await H.capturePhoto({ waitForTrigger: false, immediateTimeoutMs: 150 })
    assert.equal(slow.format, 'jpeg', 'the whole picture, after its time-out')
    assert.ok(slow.ms > 150, `took ${slow.ms} ms`)
    sim.setOpt('chunkSize', o.chunkSize)
    sim.setOpt('chunkGapMs', o.chunkGapMs)
    // a protocol the scanner refuses (Hmodem, not simulated): refused at once, sensor restored
    const t1 = Date.now()
    await assert.rejects(H.capturePhoto({ waitForTrigger: false, protocol: '3' }), (e) => e.code === 'refused')
    assert.ok(Date.now() - t1 < 2000)
    assert.equal(sim.settings.get('TRGSSW'), '1')
  })

  await s(`capturePhoto: wait for the trigger, cancelCapture, a late picture is dropped`, async (t) => {
    let e0 = sim.events.length
    const waiting = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
    await armed(e0)
    assert.equal(hw.photo.capturing, true)
    assert.equal(hw.photo.waiting, true)
    assert.equal(hw.busy, true)
    assert.equal(hw.busyLabel, 'Taking a photo')
    assert.equal(sim.settings.get('TRGSSW'), '0', 'in-stand sensor off while waiting')
    await sleep(40)
    sim.pullTrigger()
    const p = await waiting
    assert.deepEqual([p.format, p.width, p.height], ['jpeg', 64, 48])
    assert.ok(p.command.startsWith('IMGSNP1P1T'))
    assert.deepEqual([hw.photo.capturing, hw.photo.waiting], [false, false])
    assert.equal(sim.settings.get('TRGSSW'), '1')
    // canceled while waiting for the trigger. The scanner still waits and, by default in the simulator, handles
    // nothing else until the trigger is pulled (busyWhileArmed 'queue'; the guide does not say): the in-stand
    // sensor cannot be put back yet, and QuickIMS keeps that restore.
    sim.setOpt('busyWhileArmed', 'queue')
    e0 = sim.events.length
    const cancelled = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
    await armed(e0)
    H.cancelCapture()
    const c = await cancelled
    assert.equal(c.cancelled, true)
    assert.equal(c.blob, null)
    assert.equal(hw.photo.capturing, false)
    assert.equal(hw.photo.arriving, false, 'no picture had begun: the Photo tab says the scanner may still be waiting')
    assert.equal(sim.settings.get('TRGSSW'), '0', 'the scanner was busy: the sensor is still off')
    assert.deepEqual([hw.restores.TRGSSW?.value, hw.values.TRGSSW], ['1', undefined], 'the restore waits')
    // the trigger pull ships a picture nobody asked for: dropped; then the restore goes through
    const l0 = hw.log.at(-1)
    sim.pullTrigger()
    await sim.flush()
    await until(() => logSince(l0).some((l) => /picture/i.test(l.text)), 2000, 'the late picture to be dropped')
    await until(() => !hw.restores.TRGSSW && sim.settings.get('TRGSSW') === '1' && !hw.busy, 4000, 'in-stand sensor restored after the trigger pull')
    sim.scan('AFTER-PHOTO-1')
    await t.take(['AFTER-PHOTO-1'])
    assert.equal((await H.command('BEPLVL?', { storage: '!' })).status, 'ack', 'commands work after the late picture')
    // a scanner that answers while it waits: restored right after the cancel; one that loses what it gets
    // meanwhile: the restore is sent again after the late picture
    for (const mode of ['answer', 'drop']) {
      sim.setOpt('busyWhileArmed', mode)
      e0 = sim.events.length
      const w = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
      await armed(e0)
      H.cancelCapture()
      assert.equal((await w).cancelled, true, mode)
      if (mode === 'answer') {
        await until(() => sim.settings.get('TRGSSW') === '1' && !hw.busy, 2000, 'restored at once')
        assert.deepEqual(Object.keys(hw.restores), [])
      } else assert.equal(hw.restores.TRGSSW?.value, '1', mode)
      sim.pullTrigger()
      await sim.flush()
      await until(() => !hw.restores.TRGSSW && sim.settings.get('TRGSSW') === '1' && !hw.busy, 4000, `${mode}: restored`)
      await sleep(40)
    }
    // the trigger is pulled while the restore still waits for its answer: the late picture is no answer to TRGSSW1!
    // (its bytes hold status bytes followed by '.' or '!'). A scanner that handles the restore after the picture
    // ('queue') confirms it then; one that lost it ('drop') gets it again.
    for (const mode of ['queue', 'drop']) {
      sim.setOpt('busyWhileArmed', mode)
      e0 = sim.events.length
      const x0 = sim.txLog.length
      const w = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
      await armed(e0)
      H.cancelCapture()
      await until(() => sim.txLog.slice(x0).some((x) => x.text.includes('TRGSSW1!')), 3000, `${mode}: the restore is sent`)
      sim.pullTrigger()
      assert.equal((await w).cancelled, true, mode)
      await until(() => !hw.restores.TRGSSW && sim.settings.get('TRGSSW') === '1' && hw.values.TRGSSW === '1' && !hw.busy, 6000,
        () => `${mode}: restored after a trigger pull during the restore (scanner ${sim.settings.get('TRGSSW')}, QuickIMS ${hw.values.TRGSSW}, pending ${JSON.stringify(hw.restores)})`)
      await sleep(40)
    }
    sim.setOpt('busyWhileArmed', 'queue')
    // nobody pulls the trigger: "No picture received" after the time-out; the restore waits for the scanner
    e0 = sim.events.length
    await assert.rejects(H.capturePhoto({ waitForTrigger: true, timeoutMs: 250 }), (e) => e.code === 'timeout' && e.message === 'No picture received')
    assert.equal(eventsSince(e0, 'photo')[0]?.detail.phase, 'armed')
    assert.equal(hw.restores.TRGSSW?.value, '1')
    sim.pullTrigger() // the picture comes after all and is dropped
    await sim.flush()
    await until(() => !hw.restores.TRGSSW && sim.settings.get('TRGSSW') === '1' && !hw.busy, 4000, 'restored after the late picture')
    sim.scan('AFTER-PHOTO-2')
    await t.take(['AFTER-PHOTO-2'])
    sim.setOpt('busyWhileArmed', o.busyWhileArmed)
    // cancelled while the in-stand sensor is being turned off: it is still restored
    sim.setOpt('replyLatencyMs', 120)
    hw.values.TRGSSW = '1'
    const c0 = sim.commands.length
    const early = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
    await until(() => sent(c0).includes('TRGSSW0!'), 2000, 'TRGSSW0! sent')
    H.cancelCapture()
    assert.equal((await early).cancelled, true)
    await until(() => !hw.busy, 3000, 'the restore to finish')
    sim.setOpt('replyLatencyMs', null)
    await sim.flush()
    await sleep(20)
    assert.equal(sim.settings.get('TRGSSW'), '1', 'in-stand sensor restored after a cancel during the preparation')
    assert.ok(!sent(c0).some((x) => x.startsWith('IMGSNP')), 'no photo command after the cancel')
  })

  // A transfer that stops for longer than the photo's stall time (4 s) and then goes on: the photo fails as
  // incomplete, and the rest of the picture is dropped when it comes, never turned into scans. The simulated scanner
  // answers what it got meanwhile (the in-stand sensor restore) after the picture. Run with the variants that change
  // how a picture arrives (it takes 5 s).
  if (!Object.keys(variant).length || variant.chunkSize || variant.imageFraming) {
    await s(`capturePhoto: a picture that stops longer than its stall time and then comes after all is dropped, never scans`, async (t) => {
      sim.setOpt('imageStall', { after: 300, ms: 4700 })
      const l0 = hw.log.at(-1)
      const e0 = sim.events.length
      await assert.rejects(H.capturePhoto({ waitForTrigger: false, immediateTimeoutMs: 1000 }), (e) => e.code === 'incomplete')
      sim.setOpt('imageStall', null)
      await until(() => eventsSince(e0, 'image-stall').length === 1, 1000, 'the picture to stall')
      await until(() => logSince(l0).some((l) => /Dropped a JPEG picture/.test(l.text)), 8000, 'the rest of the picture to be dropped')
      await until(() => !hw.restores.TRGSSW && sim.settings.get('TRGSSW') === '1' && hw.values.TRGSSW === '1' && !hw.busy, 8000,
        () => `the in-stand sensor back on (scanner ${sim.settings.get('TRGSSW')}, QuickIMS ${hw.values.TRGSSW}, pending ${JSON.stringify(hw.restores)})`)
      sim.scan('AFTER-STALL')
      await t.take(['AFTER-STALL'])
      assert.equal((await H.command('BEPLVL?', { storage: '!' })).status, 'ack', 'commands work after the picture')
    })
  }

  // The pause after a picture that stopped before its end (the photo timed out; its rest may still come for 30 s): the
  // router holds text back there, as the rest may start with text-like bytes. A scan that arrives in several USB packets
  // while a command starts (a restore retry, a setting) stays one scan, as in normal mode: the held text is a partial
  // line, which the command waits for. It came as 'ABC' + 'DEF' before.
  await s(`a scan in USB packets in the pause after a stopped picture is not cut in two by a command`, async (t) => {
    const l0 = hw.log.at(-1)
    // the photo command gets 2 KB of a JPEG and then nothing more (the router's image path, as capturePhoto uses it)
    const pic = stoppingJpeg()
    sim.setOpt('respond', false) // the simulated scanner keeps quiet: the bytes come from the port itself
    const x0 = sim.txLog.length
    const photo = H.command('IMGSNP1P0T1L1B;IMGSHP6F80J2P', { storage: '!', kind: 'image', firstTag: 'IMGSNP', timeoutMs: 300, stallMs: 300 })
    await until(() => sim.txLog.slice(x0).some((x) => x.text.includes('IMGSHP')), 1000, 'the photo command')
    sim.port._deliver(pic.subarray(0, 2048))
    const res = await photo
    sim.setOpt('respond', true)
    assert.equal(res.status, 'timeout')
    assert.ok(logSince(l0).some((l) => /still arriving at the time-out/.test(l.text)), 'the rest of the picture is to be dropped')
    await sleep(450) // the picture has stopped: nothing of it for junkIdleMs
    // a scan in three packets 30 ms apart; a command starts after the first
    sim.setOpt('chunkSize', 3)
    sim.setOpt('chunkGapMs', 30)
    const rx0 = serial.rxBytes
    sim.scan('ABCDEF')
    sim.setOpt('chunkSize', o.chunkSize)
    sim.setOpt('chunkGapMs', o.chunkGapMs)
    await until(() => serial.rxBytes >= rx0 + 3, 1000, 'the first packet of the scan')
    assert.ok(serial.rxBytes < rx0 + 6, 'the command starts before the rest of the scan')
    const c0 = sim.commands.length
    const r = await H.command('BEPLVL?', { storage: '!' })
    assert.equal(r.status, 'ack', 'the command in the pause gets its reply')
    assert.deepEqual(sent(c0), ['BEPLVL?!'])
    await t.take(['ABCDEF'])
    // the rest of the picture after all: dropped, never scans; scans right away after it
    sim.port._deliver(pic.subarray(2048))
    await until(() => logSince(l0).some((l) => /Dropped a JPEG picture/.test(l.text)), 3000, 'the picture to be dropped')
    sim.scan('AFTER-PAUSE')
    await t.take(['AFTER-PAUSE'])
  })

  await s(`sound tests: beginSoundTest / beginErrorToneTest, restore, auto restore, pagehide`, async (t) => {
    await H.readSettings(H.keysIn('sound'))
    let c0 = sim.commands.length
    const test = await H.beginSoundTest({ BEPFQ1: '4200', BEPBIP: '1', BEPRPT: '2' })
    assert.equal(test.result.status, 'ack')
    assert.deepEqual(sent(c0), ['BEPFQ14200,BIP1,RPT2!'])
    assert.deepEqual(['BEPFQ1', 'BEPBIP', 'BEPRPT'].map((k) => sim.settings.get(k)), ['4200', '1', '2'])
    assert.deepEqual(['BEPFQ1', 'BEPBIP', 'BEPRPT'].map((k) => sim.saved.get(k)), ['2700', '0', '1'], 'a test is never saved')
    let e0 = sim.events.length
    sim.scan('QIMS-SOUND-TEST', { symbology: 'qr' })
    await t.take(['QIMS-SOUND-TEST'])
    const beep = eventsSince(e0, 'beep')[0]
    assert.deepEqual([beep.detail.pitch, beep.detail.short, beep.detail.count, beep.detail.audible], [4200, true, 2, true])
    c0 = sim.commands.length
    await Promise.all([test.restore(), test.restore()])
    await test.restore()
    assert.deepEqual(sent(c0), ['BEPFQ12700,BIP0,RPT1!'], 'restored once')
    // every preset can be tried on the scanner
    for (const preset of [...H.GOOD_PRESETS, ...H.ERROR_PRESETS]) {
      const x = await H.beginSoundTest(preset.values)
      assert.equal(x.result.status, 'ack', preset.id)
      for (const [k, v] of Object.entries(preset.values)) assert.equal(sim.settings.get(k), v, `${preset.id} ${k}`)
      const list = H.GOOD_PRESETS.includes(preset) ? H.GOOD_PRESETS : H.ERROR_PRESETS
      assert.equal(H.matchPreset(hw.values, list), preset.id)
      if (preset.id === 'silent') {
        e0 = sim.events.length
        sim.scan('SILENT-1')
        await t.take(['SILENT-1'])
        assert.equal(eventsSince(e0, 'beep')[0].detail.audible, false, 'light only')
      }
      await x.restore()
    }
    for (const k of H.keysIn('sound')) assert.equal(sim.settings.get(k), start.active[k], `${k} restored`)
    // a draft the scanner refuses (fixed pitches only): reported, and still restored
    if (!o.customPitch) {
      const x = await H.beginSoundTest({ BEPFQ1: '3000' })
      assert.equal(x.result.status, 'nak')
      await x.restore()
      assert.equal(sim.settings.get('BEPFQ1'), '2700')
    }
    // error sound: DFM_EN2 rejects the test code with the error tone (temporary)
    const et = await H.beginErrorToneTest()
    assert.equal(et.previous, '1')
    assert.deepEqual([sim.settings.get('DFM_EN'), sim.saved.get('DFM_EN')], ['2', '1'])
    e0 = sim.events.length
    sim.scan('QIMS-SOUND-TEST', { symbology: 'qr' })
    const tone = await sim.waitFor('error-tone', { since: e0, timeoutMs: 1000 })
    assert.deepEqual([tone.detail.pitch, tone.detail.count], [Number(sim.settings.get('BEPFQ2')), Number(sim.settings.get('BEPERR'))])
    await sim.flush()
    await sleep(30)
    assert.equal(t.scans.length, 0, 'the rejected test code is not sent')
    await et.restore()
    assert.equal(sim.settings.get('DFM_EN'), '1')
    // "Data Format Non-Match Error Tone Off" (DFMDEC1) would silence it: on for the test, then back
    assert.equal((await H.applySettings({ DFMDEC: '1' }, { temporary: true })).status, 'ack')
    const quiet = await H.beginErrorToneTest()
    assert.deepEqual([sim.settings.get('DFM_EN'), sim.settings.get('DFMDEC')], ['2', '0'])
    e0 = sim.events.length
    sim.scan('QIMS-SOUND-TEST', { symbology: 'qr' })
    await sim.waitFor('error-tone', { since: e0, timeoutMs: 1000 })
    await quiet.restore()
    assert.deepEqual([sim.settings.get('DFM_EN'), sim.settings.get('DFMDEC')], ['1', '1'])
    assert.equal((await H.applySettings({ DFMDEC: '0' }, { temporary: true })).status, 'ack')
    // restored automatically
    const mark = hw.log.at(-1) // the log keeps its last 400 lines: find the new ones by the last old line
    await H.beginErrorToneTest({ autoRestoreMs: 80 })
    assert.equal(sim.settings.get('DFM_EN'), '2')
    await until(() => sim.settings.get('DFM_EN') === '1', 2000, 'the automatic restore')
    assert.ok(logSince(mark).some((l) => /restored automatically/.test(l.text)))
    // leaving the page restores every test that is still active
    await H.beginSoundTest({ BEPLVL: '1' })
    await H.beginErrorToneTest()
    assert.deepEqual([sim.settings.get('BEPLVL'), sim.settings.get('DFM_EN')], ['1', '2'])
    fireWindow('pagehide')
    await until(() => sim.settings.get('BEPLVL') === '3' && sim.settings.get('DFM_EN') === '1' && !hw.busy, 2000, 'pagehide restore')
    c0 = sim.commands.length
    await H.restoreAllTests()
    assert.deepEqual(sent(c0), [], 'nothing left to restore')
    // the scanner does not answer the end of the error test: QuickIMS keeps it, tries again, scans work again
    const stuck = await H.beginErrorToneTest()
    sim.setOpt('respond', false)
    const r = await stuck.restore()
    assert.notEqual(r.status, 'ack')
    assert.equal(stuck.state, 'failed', 'not reported as ended')
    assert.equal(hw.restores.DFM_EN?.value, '1')
    assert.equal(sim.settings.get('DFM_EN'), '2', 'scans are still rejected')
    sim.setOpt('respond', true)
    await until(() => !hw.restores.DFM_EN && sim.settings.get('DFM_EN') === '1' && !hw.busy, 6000, 'the retry')
    sim.scan('AFTER-RETRY-1')
    await t.take(['AFTER-RETRY-1'])
    assert.equal((await stuck.restore()).status, 'ack')
    assert.equal(stuck.state, 'restored')
  })

  await s(`Lab: every probe with a scripted tester, automatic probes, report`, async () => {
    const before = tables()
    const expectCaps = {
      commands: () => {
        assert.equal(hw.caps.commands, true)
        assert.equal(hw.caps.replyPrefix, o.echoPrefix)
        assert.equal(hw.caps.replyTrailer, trailerName(o.trailer))
        assert.equal(hw.caps.replyFinalMark, o.echoStorage)
      },
      identity: () => assert.equal(hw.caps.identity, true),
      customPitch: () => {
        assert.deepEqual([hw.caps.customPitch, hw.caps.customErrorPitch], [o.customPitch, o.customPitch])
        assert.deepEqual([hw.caps.pitchRange, hw.caps.errorPitchRange], o.customPitch ? ['400-9000', '200-9000'] : ['1600|2700|4200', '250|3250|4200'])
      },
      hostAck: () => assert.equal(hw.caps.hostAck, o.hostAck ? 'present' : 'absent'),
      bel: () => assert.deepEqual([hw.caps.bel, hw.caps.belLikeGoodRead], [true, true]),
      belBeepOff: () => assert.equal(hw.caps.belWithGoodReadOff, true),
      menuSound: () => assert.equal(hw.caps.menuSoundOnCommand, 'none'),
      errorTone: () => assert.deepEqual([hw.caps.errorToneTest, hw.caps.errorToneDataSent], [true, false]),
      photo: () => assert.deepEqual([hw.caps.photo.format, hw.caps.photo.width, hw.caps.photo.height], ['jpeg', 32, 24]),
      trigger: () => assert.equal(hw.caps.trigger, true),
      // the guide lists '>' without an example reply; the simulator does not know it (ENQ), and commands work after it
      triggerQuery: () => assert.deepEqual([hw.caps.triggerQuery.status, hw.caps.triggerQuery.mode, hw.caps.triggerQuery.after], ['enq', null, 'ack']),
    }
    assert.deepEqual(H.PROBES.map((p) => p.id), Object.keys(expectCaps), 'every probe is covered')
    for (const p of H.PROBES) {
      const asked = []
      if (p.id === 'trigger') sim.queueTriggerScan('LAB-TRIGGER-1')
      const r = await p.run(tester(asked))
      assert.equal(r.status, 'ok', `${p.id}: ${r.summary}`)
      assert.equal(H.labState.results[p.id].status, 'ok')
      assert.equal(hw.caps.probes[p.id].status, 'ok')
      assert.equal(asked.length > 0, p.kind === 'ask', `${p.id} asks questions only when it is an 'ask' probe`)
      expectCaps[p.id]()
      if (p.id === 'trigger') assert.match(r.summary, /It read: LAB-TRIGGER-1/)
      if (p.id === 'photo') {
        // the simulator's half-size picture is a few hundred bytes: never "0 KB"; the color depth comes from the JPEG
        assert.match(r.summary, /^JPEG 32 × 24 \(grayscale\), \d+ (bytes|KB) in \d+ ms$/)
        assert.doesNotMatch(r.summary, /\b0 KB\b/)
        assert.equal(hw.caps.photo.components, 1)
      }
    }
    assert.equal(H.labState.running, null)
    assert.deepEqual(tables(), before, 'every probe restored what it changed')
    const auto = await H.runAutoProbes()
    assert.deepEqual(auto.map((x) => x.id), ['commands', 'identity', 'customPitch', 'hostAck', 'photo'])
    assert.deepEqual(auto.filter((x) => x.status !== 'ok'), [], 'automatic probes pass against the simulator')
    await assert.rejects(H.runProbe('nope', tester()), /Unknown test/)
    const report = H.buildReport()
    for (const part of [
      'QuickIMS - Honeywell scanner report', 'Status: ready', 'Port: USB 0c2e:0b61 (Honeywell)', 'Model: Xenon Ultra 1960g',
      'Serial number: 24123B4567', 'Firmware: BF000123BAA', `SYN M CR echoed: ${o.echoPrefix}`, `after the reply: ${trailerName(o.trailer)}`,
      'Settings (active):', 'REVINF:', 'Last 40 log lines:',
    ]) assert.ok(report.includes(part), part)
    for (const p of H.PROBES) assert.ok(report.includes(`${p.title}: ok`), p.title)
    assert.deepEqual(tables(), before)
  })

  if (name === 'default') {
    await s(`Lab: other outcomes (setup-code sound, silent BEL, hands-free trigger, skipped)`, async () => {
      for (const [mode, expected] of [['temporary', 'temporary'], ['saved', 'saved'], [false, 'none']]) {
        sim.setOpt('menuSoundOnCommand', mode)
        const r = await H.runProbe('menuSound', tester())
        assert.equal(r.status, 'ok')
        assert.equal(hw.caps.menuSoundOnCommand, expected, String(mode))
      }
      sim.setOpt('belWithGoodReadOff', false)
      await H.runProbe('belBeepOff', tester())
      assert.equal(hw.caps.belWithGoodReadOff, false)
      sim.setOpt('belWithGoodReadOff', true)
      sim.setOpt('belBeep', false)
      await H.runProbe('bel', tester())
      assert.equal(hw.caps.bel, false)
      sim.setOpt('belBeep', true)
      assert.equal((await H.runAction('PAPTPR')).status, 'ack')
      const r = await H.runProbe('trigger', tester())
      assert.equal(hw.caps.trigger, false)
      assert.match(r.summary, /manual trigger/i)
      assert.equal((await H.runAction('PAPHHF')).status, 'ack')
      const skipped = await H.runProbe('bel', async () => null)
      assert.equal(skipped.status, 'skipped')
      assert.equal(sim.settings.get('BELBEP'), '0', 'restored when the dialog is closed')
    })

    await s(`Lab results are kept per scanner (serial number from REVINF)`, async () => {
      assert.equal(hw.caps.probes?.bel?.status, 'skipped')
      const stored = JSON.parse(localStorage.getItem('qims.honeywell.caps'))
      assert.equal(stored['24123B4567'].hostAck, 'absent')
      // another scanner on the same port
      await serialMod.disconnectSerial()
      sim.setOpt('identity', { serial: '99999X0001' })
      assert.equal(await serialMod.connectSerial({ prompt: false }), true)
      await until(ready, 4000, 'ready with the other scanner')
      assert.equal(hw.identity.serialNumber, '99999X0001')
      assert.equal(hw.caps.probes, undefined, 'no Lab results for the other scanner yet')
      assert.equal(hw.caps.hostAck, undefined)
      assert.equal(hw.caps.commands, true, 'the connection check of this session counts')
      // the first scanner again: its results are back
      await serialMod.disconnectSerial()
      sim.setOpt('identity', SIM_BASE.identity)
      assert.equal(await serialMod.connectSerial({ prompt: false }), true)
      await until(ready, 4000, 'ready with the first scanner')
      assert.equal(hw.identity.serialNumber, '24123B4567')
      assert.equal(hw.caps.hostAck, 'absent')
      assert.equal(hw.caps.probes.commands.status, 'ok')
    })
  }

  await s(`feedback router: QuickIMS sounds as scanner beeps, computer tones suppressed`, async (t) => {
    hwSettings.feedback.gapMs = 10
    hwSettings.feedback.patterns = { ok: 1, warn: 2, error: 3, read: 0 }
    assert.equal(await H.setFeedbackMode('computer'), null)
    let b0 = sim.belCount()
    tones.length = 0
    ui.feedback.ok()
    ui.feedback.error()
    assert.deepEqual(tones.map((x) => x.freq), [1760, 2349, 220, 180], 'computer speaker')
    await sleep(40)
    assert.equal(sim.belCount(), b0, 'no BEL in computer mode')
    // scanner mode: Beep on BEL is turned on (saved), patterns become BEL beeps, the computer is quiet
    const r = await H.setFeedbackMode('scanner')
    assert.equal(r.status, 'ack')
    assert.deepEqual([sim.settings.get('BELBEP'), sim.saved.get('BELBEP'), hw.values.BELBEP], ['1', '1', '1'])
    assert.equal(await H.setFeedbackMode('scanner'), null, 'already on: nothing sent')
    b0 = sim.belCount()
    tones.length = 0
    ui.feedback.ok()
    ui.feedback.warn()
    ui.feedback.error()
    ui.feedback.read()
    await until(() => sim.belCount() - b0 === 6, 2000, () => `6 BEL beeps, got ${sim.belCount() - b0}`)
    await sleep(40)
    assert.equal(sim.belCount() - b0, 6, 'ok 1 + warn 2 + error 3 + read 0')
    assert.deepEqual(tones, [], 'computer tones suppressed')
    // both
    assert.equal(await H.setFeedbackMode('both'), null)
    b0 = sim.belCount()
    ui.feedback.ok()
    assert.deepEqual(tones.map((x) => x.freq), [1760, 2349])
    await until(() => sim.belCount() - b0 === 1, 1000, 'one BEL in both mode')
    // the test buttons
    b0 = sim.belCount()
    assert.equal(await H.testScannerFeedback('error'), true)
    await until(() => sim.belCount() - b0 === 3, 1000, 'error pattern')
    assert.equal(await H.testScannerFeedback('read'), false, 'pattern 0')
    // the scanner's own good-read beep off (saved): scans are quiet, BEL beeps still sound
    assert.equal((await H.setOwnGoodReadBeep(false)).status, 'ack')
    assert.equal(sim.saved.get('BEPBEP'), '0')
    let e0 = sim.events.length
    sim.scan('QUIET-1')
    await t.take(['QUIET-1'])
    assert.equal(eventsSince(e0, 'beep')[0].detail.audible, false)
    e0 = sim.events.length
    ui.feedback.ok()
    const belEv = await sim.waitFor('bel', { since: e0, timeoutMs: 1000 })
    assert.equal(belEv.detail.audible, true)
    assert.equal((await H.setOwnGoodReadBeep(true)).status, 'ack')
    // approximate previews on the computer
    tones.length = 0
    assert.equal(H.previewValues({ BEPFQ1: '4200', BEPBIP: '1', BEPRPT: '3', BEPLVL: '2' }, 'good'), true)
    assert.deepEqual(tones.map((x) => x.freq), [4200, 4200, 4200])
    tones.length = 0
    assert.equal(H.previewValues({ BEPFQ2: '250', BEPERR: '2' }, 'error'), true)
    assert.deepEqual(tones.map((x) => [x.freq, x.type]), [[250, 'sawtooth'], [250, 'sawtooth']])
    tones.length = 0
    assert.equal(H.previewValues({ ...hw.values, BEPLVL: '0' }, 'good'), false)
    assert.deepEqual(tones, [], 'volume off: silent')
    // Beep on BEL not read yet: the computer plays as well (a scanner with it off ignores the BELs)
    hwSettings.feedback.mode = 'scanner'
    sim.settings.set('BELBEP', '0')
    sim.saved.set('BELBEP', '0')
    delete hw.values.BELBEP
    tones.length = 0
    ui.feedback.ok()
    assert.deepEqual(tones.map((x) => x.freq), [1760, 2349], 'unknown: the computer plays too')
    // "Ask the scanner for its settings on connect" off: a scanner mode still reads Beep on BEL at connect
    await serialMod.disconnectSerial()
    hwSettings.autoHello = false
    const c0 = sim.commands.length
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    await until(ready, 4000, 'ready')
    assert.deepEqual(sent(c0), ['BEPLVL?!', 'BELBEP?!'])
    assert.equal(hw.values.BELBEP, '0')
    tones.length = 0
    const x0 = sim.txLog.length
    ui.feedback.error()
    assert.ok(tones.length > 0, 'Beep on BEL off: the computer plays')
    await sleep(40)
    assert.ok(!sim.txLog.slice(x0).some((x) => x.bytes.includes(0x07)), 'and no BEL is sent')
    // reads: the camera's read sound stays on the computer in the scanner modes; the scanner's own read does not
    sim.settings.set('BELBEP', '1')
    hw.values.BELBEP = '1'
    tones.length = 0
    ui.feedback.read('camera')
    assert.deepEqual(tones.map((x) => x.freq), [2600])
    tones.length = 0
    ui.feedback.read('serial')
    assert.deepEqual(tones, [])
    hwSettings.autoHello = true
    // back to the computer speaker and Beep on BEL off
    assert.equal(await H.setFeedbackMode('computer'), null)
    assert.equal((await H.applySettings({ BELBEP: '0' })).status, 'ack')
  })

  await s(`settingsDump, console-style commands, revinf(), clearLog(), autoHello off`, async () => {
    const d = await H.settingsDump()
    assert.equal(d.status, 'ack')
    for (const k of H.ALL_KEYS) assert.ok(d.lines.includes(`${k}=${sim.saved.get(k)}`), `${k} in the dump`)
    assert.ok(d.lines.length > 100, `${d.lines.length} lines`)
    assert.equal(d.text, d.lines.join('\n'))
    assert.equal((await H.applySettings({ BEPLVL: '1' }, { temporary: true })).status, 'ack')
    const da = await H.settingsDump({ table: 'active' })
    assert.ok(da.lines.includes('BEPLVL=1') && d.lines.includes('BEPLVL=3'))
    assert.equal((await H.applySettings({ BEPLVL: '3' }, { temporary: true })).status, 'ack')
    // typed in the Lab console: a whole-table query and REVINF come back as text, not as scans
    const q = await H.command('?', { storage: '.' })
    assert.equal(q.status, 'ack')
    assert.equal(q.items.length, d.items.length)
    const rv = await H.command('REVINF')
    assert.equal(rv.status, 'ack')
    assert.match(rv.text, /Serial Number: 24123B4567/)
    const askedAt = Date.now()
    const iq = await H.command('IMGSHP?', { storage: '!' }) // a query about the ship command: no picture to wait for
    assert.equal(iq.status, 'ack')
    assert.ok(Date.now() - askedAt < 1000, `answered at once (${Date.now() - askedAt} ms)`)
    const id = await H.revinf()
    assert.equal(id.serialNumber, '24123B4567')
    assert.ok(hw.log.length > 0)
    H.clearLog()
    assert.equal(hw.log.length, 0)
    // autoHello off: connecting only checks that commands are answered
    await serialMod.disconnectSerial()
    hwSettings.autoHello = false
    const c0 = sim.commands.length
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    await until(ready, 3000, 'ready')
    assert.deepEqual(sent(c0), ['BEPLVL?!'])
    assert.equal(hw.identity, null)
    hwSettings.autoHello = true
    assert.equal((await H.hello()).status, 'ready')
    assert.equal(hw.identity.serialNumber, '24123B4567')
  })

  await s(`the suite left the scanner as it found it`, async () => {
    assert.deepEqual(tables(), start)
    if (o.hostAck) assert.equal(sim.settings.get('HSTACK'), '0', 'Host ACK never turned on')
  })

  await s(`unplugged in the middle of a command and of a photo; plugged in again`, async () => {
    sim.setOpt('respond', false)
    const x0 = sim.txLog.length
    const pending = H.command('BEPLVL?', { storage: '!', timeoutMs: 4000 })
    const queued = H.applySettings({ BEPLVL: '2' }, { temporary: true })
    await until(() => sim.txLog.slice(x0).some((x) => x.text.includes('BEPLVL?!')), 2000, 'the command to be sent')
    sim.disconnect()
    assert.equal((await pending).status, 'disconnected')
    assert.deepEqual((await queued).perKey, { BEPLVL: 'disconnected' })
    assert.equal(hw.status, 'disconnected')
    assert.equal(serial.connected, false)
    assert.deepEqual([hw.identity, hw.values], [null, {}])
    assert.equal(await H.trigger(true), false)
    assert.equal(await H.bel(1), false)
    assert.equal((await H.command('BEPLVL?')).status, 'disconnected')
    await assert.rejects(H.capturePhoto({ waitForTrigger: false }), (e) => e.code === 'disconnected')
    await assert.rejects(serialMod.writeSerial(Uint8Array.of(0x07)), /Scanner not connected/)
    // plugged in again: QuickIMS reconnects by itself and checks again
    sim.setOpt('respond', true)
    sim.reconnect()
    await until(ready, 4000, () => `ready after reconnect (${hw.status})`)
    assert.equal(hw.identity.serialNumber, '24123B4567')
    // the user presses Disconnect while a command waits for its reply
    sim.setOpt('replyLatencyMs', 500)
    const waiting = H.command('BEPLVL?', { storage: '!' })
    await sleep(30)
    await serialMod.disconnectSerial()
    assert.equal((await waiting).status, 'disconnected')
    assert.equal(hw.status, 'disconnected')
    sim.setOpt('replyLatencyMs', null)
    await sleep(500) // the reply that was still on its way goes nowhere
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    await until(ready, 4000, 'ready after connecting again')
    // unplugged while waiting for the photo trigger
    const e0 = sim.events.length
    const photo = H.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
    await armed(e0)
    sim.disconnect()
    await assert.rejects(photo, (e) => e.code === 'disconnected' && /disconnected/.test(e.message))
    assert.deepEqual([hw.photo.capturing, hw.photo.waiting], [false, false])
    sim.reconnect()
    await until(ready, 4000, 'ready after the second reconnect')
    assert.equal(sim.settings.get('TRGSSW'), '1', 'power loss reloaded the saved table')
    assert.deepEqual(tables(), start)
  })

  await s(`PAP124: switched to USB keyboard, the port goes away; back to USB Serial`, async () => {
    const e0 = sim.events.length
    const r = await H.runAction(H.ACTIONS.keyboardMode.body)
    assert.equal(r.status, 'ack')
    await until(() => hw.status === 'disconnected' && !serial.connected, 2000, 'the port to go away')
    assert.equal(eventsSince(e0, 'interface')[0].detail.terminal, '124')
    assert.equal(sim.attached, false)
    sim.reconnect() // the user scans the "USB Serial" code (User Guide p. 12)
    await until(ready, 4000, 'ready on USB Serial again')
    assert.equal(sim.settings.get('TRMUSB'), '130')
  })

  await s(`factory reset: DEFOVR + DEFALT, keyboard mode, prepare the scanner again`, async (t) => {
    const r = await H.factoryReset()
    assert.equal(r.status, 'ack')
    assert.deepEqual(r.steps.map((s) => `${s.body}:${s.status}`), ['DEFOVR:ack', 'DEFALT:ack'])
    await until(() => hw.status === 'disconnected', 2000, 'the port to go away')
    sim.reconnect()
    await until(ready, 4000, 'ready after the reset')
    assert.equal(sim.saved.get('SUFBK2'), '', 'factory default: no suffix')
    sim.scan('NO-SUFFIX-2')
    await t.take(['NO-SUFFIX-2'])
    assert.equal((await H.runAction('VSUFCR')).status, 'ack')
    sim.scan('WITH-CR-1')
    await t.take(['WITH-CR-1'])
  })

  await s(`no replies to commands: status no-reply, scans and computer sounds still work`, async (t) => {
    await serialMod.disconnectSerial()
    sim.setOpt('respond', false)
    hwSettings.commandTimeoutMs = 250
    assert.equal(await serialMod.connectSerial({ prompt: false }), true)
    await until(() => hw.status === 'no-reply' && !hw.busy, 3000, () => `no-reply (${hw.status})`)
    assert.equal(hw.identity, null)
    sim.scan('PLAIN-1')
    await t.take(['PLAIN-1'])
    hwSettings.feedback.mode = 'scanner'
    tones.length = 0
    const x0 = sim.txLog.length
    ui.feedback.ok()
    assert.ok(tones.length > 0, 'computer sound while the scanner does not answer')
    await sleep(30)
    assert.ok(!sim.txLog.slice(x0).some((x) => x.bytes.includes(0x07)), 'no BEL sent')
    hwSettings.feedback.mode = 'computer'
    assert.equal((await H.command('BEPLVL?', { storage: '!' })).status, 'timeout')
    sim.setOpt('respond', true)
    assert.equal((await H.hello()).status, 'ready')
    assert.equal(hw.identity.serialNumber, '24123B4567')
    hwSettings.commandTimeoutMs = 800
  })
}

// The guide does not document whether replies repeat SYN M CR, end with CR/LF or keep the final
// '.', how a shipped picture is framed, or whether the info text comes before the echo (User
// Guide p. 241, 225, 235): every plausible variant must work.
const VARIANTS = [
  {},
  { echoPrefix: true, trailer: '\r\n' },
  { chunkSize: 1 },
  { imageFraming: 'syn-fe-len' },
  { imageFraming: 'echo-first' },
  { customPitch: false },
  { hostAck: true },
  // replies printed the way the guide shows them: no final '.', one item per line
  { echoStorage: false, itemSeparator: '\r\n', trailer: '\r' },
  // Honeywell SDK-style picture packets, 64-byte USB chunks with gaps, prefix after the info text
  { imageFraming: 'syn-fe-packet', chunkSize: 64, chunkGapMs: 1, echoPrefix: true, infoPrefixPosition: 'before-echo' },
  // info replies with the echo first (REVINF + text + ACK + '.', the order of the Hyperion 1300g); a scanner that
  // answers commands while a photo waits for its trigger
  { infoOrder: 'echo-first', echoPrefix: true, trailer: '\r\n', busyWhileArmed: 'answer' },
]
// HONEYWELL_VARIANTS=0,3 runs only those variants (indexes into VARIANTS).
const only = (process.env.HONEYWELL_VARIANTS || '').split(',').filter(Boolean).map(Number)
for (const [i, v] of VARIANTS.entries()) if (!only.length || only.includes(i)) await suite(v)

// ---- summary -------------------------------------------------------------------------------------
await serialMod.disconnectSerial()
const failed = results.filter((r) => !r.ok)
for (const e of runtimeErrors) console.log(`ERROR ${e}`)
console.log(`\nhoneywell integration: ${results.length} steps, ${failed.length} failures, ${runtimeErrors.length} runtime errors`)
sim.uninstall()
process.exit(failed.length || runtimeErrors.length ? 1 : 0)
