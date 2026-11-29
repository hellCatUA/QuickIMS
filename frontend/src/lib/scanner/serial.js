// Optional: Honeywell (or any) scanner in "USB serial / COM port emulation" mode, read with the
// Web Serial API. Works in Chrome/Edge on desktop over HTTPS, in a normal tab (not inside the
// Nextcloud frame, which does not grant the "serial" permission).
//
// This module is the transport only: it picks and opens the port, reads bytes and writes bytes. Without a
// sink, received text is split into lines and every line becomes a scan (any plain serial
// scanner). The Honeywell layer (./honeywell) installs its own sink to tell scans from replies.
//
// Which port: the browser remembers every port the user allowed for this site. QuickIMS stores the USB ids
// of the port picked last (getInfo(), in this browser) and opens that one again, else a Honeywell one -
// never simply the first port the browser lists. choosePort() opens the browser's port list (Honeywell
// devices only, or every serial port), forgetSerial() takes the permission back.
import { reactive } from 'vue'
import { emitScan } from './bus'
import { scanSettings } from './settings'

const nav = typeof navigator === 'undefined' ? null : navigator

// USB vendor ids registered to Honeywell's scanner businesses (0x0C2E Metrologic, 0x0536 Hand Held Products,
// per usb.ids). The User Guide does not give the 1960g's ids in USB Serial mode, so "Show all ports" lists
// every serial port.
const HONEYWELL_VENDOR_IDS = [0x0c2e, 0x0536]
export const HONEYWELL_FILTERS = HONEYWELL_VENDOR_IDS.map((usbVendorId) => ({ usbVendorId }))
export const isHoneywellVendor = (id) => HONEYWELL_VENDOR_IDS.includes(id)

// The port picked last, in this browser: { usbVendorId, usbProductId } for a USB port, { serial: true } for a
// port without USB ids, { forgotten: true } after "Forget this port". Missing: nothing was picked with this
// version of QuickIMS yet.
const PORT_KEY = 'qims.serial.port'

// Read and write buffers of 64 KiB instead of the browser's 255 bytes, for photos (Web Serial research: 64 KiB
// to 1 MiB for pictures of 100-300 KB). If the browser cannot set them up (QuotaExceededError), 16 KiB, then
// its default. The baud rate is ignored by USB CDC devices.
const OPEN_OPTIONS = [{ baudRate: 115200, bufferSize: 65536 }, { baudRate: 115200, bufferSize: 16384 }, { baudRate: 115200 }]

export const serial = reactive({
  supported: !!nav && 'serial' in nav,
  // Web Serial exists only in a secure context (https://, or http://localhost). Over plain http:// the
  // browser hides it, which is not the same as a browser without it.
  secure: typeof window === 'undefined' || window.isSecureContext !== false,
  connected: false,
  connecting: false,
  info: '',
  usb: null, // { vendorId, productId } when the port is a USB device
  bufferSize: 0, // bytes per read and write buffer of the open port
  error: '', // what went wrong, in one line (also for toasts)
  problem: null, // the same with the steps that may help: { kind, level, title, steps, details, showAll }
  rxBytes: 0,
  txBytes: 0,
  lastRxAt: 0,
})

let port = null
let reader = null
let keepReading = false
let loopDone = null
let sink = null
let writeChain = Promise.resolve()
const stateListeners = new Set()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function serialAllowedHere() {
  if (typeof document === 'undefined') return false
  const policy = document.permissionsPolicy || document.featurePolicy
  try {
    if (policy?.allowsFeature) return policy.allowsFeature('serial')
  } catch {
    /* ignore */
  }
  return serial.supported
}

/**
 * Why the scanner pages cannot use Web Serial here: { kind: 'insecure' | 'browser' | 'frame', text }, or null.
 * Plain http:// first: the browser then hides Web Serial, so it looks like a browser without it.
 */
export function serialUnavailable() {
  if (!serial.secure) {
    return {
      kind: 'insecure',
      text: 'Not available over plain http:// - the browser hides serial ports on addresses without HTTPS. Open QuickIMS at its https:// address (or at http://localhost on the computer that runs QuickIMS).',
    }
  }
  if (!serial.supported) return { kind: 'browser', text: 'Not available here (this browser has no Web Serial - use Chrome or Edge on a computer).' }
  if (!serialAllowedHere()) return { kind: 'frame', text: 'Not available here (blocked inside the Nextcloud frame - open QuickIMS in its own tab).' }
  return null
}

/** Receive raw bytes instead of the built-in line splitter. `null` restores the splitter. */
export function setSerialSink(fn) {
  sink = typeof fn === 'function' ? fn : null
}

/** Called with `{ connected }` whenever the port opens or goes away. Returns an unsubscribe function. */
export function onSerialState(fn) {
  stateListeners.add(fn)
  return () => stateListeners.delete(fn)
}

function notify() {
  for (const fn of [...stateListeners]) {
    try {
      fn({ connected: serial.connected })
    } catch (e) {
      console.error('Serial state listener failed', e)
    }
  }
}

// ---- what to tell the user ------------------------------------------------------------------------------
/** The computer's system as the browser reports it: 'linux' | 'windows' | 'mac' | 'chromeos' | 'android' | ''. */
export function clientPlatform(n = nav) {
  const p = String(n?.userAgentData?.platform || '').toLowerCase().replace(/\s+/g, '')
  const ua = String(n?.userAgent || '')
  if (p === 'chromeos' || /\bCrOS\b/.test(ua)) return 'chromeos'
  if (p === 'android' || /\bAndroid\b/.test(ua)) return 'android'
  if (p === 'windows' || /\bWindows\b/.test(ua)) return 'windows'
  if (p === 'macos' || /\bMacintosh\b|\bMac OS X\b/.test(ua)) return 'mac'
  if (p === 'linux' || /\bLinux\b|\bX11\b/.test(ua)) return 'linux'
  return ''
}

export const DIALOUT_COMMAND = 'sudo usermod -aG dialout "$USER"'
const DEVICE_LOG = { text: 'about://device-log (typed into the address bar of Chrome or Edge) shows the exact error the system reported.' }
const busy = (programs) => ({ text: `Another QuickIMS tab or window, or another program (${programs}), may have the port open: close it, then press Connect.` })
const REPLUG = { text: 'Unplug the scanner, plug it in again and press Connect.' }

// Chrome reports "Failed to open serial port." (NetworkError) both when the system refuses access to the port
// and when another program has it open. On Linux the first is the usual cause on a new installation:
// /dev/ttyACM* belongs to the group dialout.
function openFailed(platform) {
  if (platform === 'linux') {
    return {
      error: 'Could not open the serial port: your Linux user may not have access to it (group dialout), or another tab or program uses it.',
      steps: [
        {
          text: 'Your Linux user may not be allowed to use serial ports - the usual cause on a new installation (serial ports such as /dev/ttyACM0 belong to the group dialout). Add your user to that group:',
          command: DIALOUT_COMMAND,
          after: 'Then log out and back in (or restart the computer): the new group only applies to a new login. Then press Connect.',
        },
        busy('a serial terminal, another browser'),
        { text: 'Right after the scanner is plugged in, ModemManager may be checking the new port for a few seconds: wait, then press Connect again. If that happens every time, see the ModemManager tip under Troubleshooting.' },
        DEVICE_LOG,
      ],
    }
  }
  if (platform === 'windows') {
    return {
      error: 'Could not open the serial port: another program or tab may have the COM port open, or the Honeywell USB serial driver is missing.',
      steps: [
        busy('EZConfig, a serial terminal, another browser'),
        { text: 'Install the latest Honeywell USB serial driver (User Guide p. 12), then unplug the scanner, plug it in again and press Connect.' },
        DEVICE_LOG,
      ],
    }
  }
  if (platform === 'mac') {
    return {
      error: 'Could not open the serial port: another program or tab may have it open.',
      steps: [busy('a serial terminal, another browser'), REPLUG, DEVICE_LOG],
    }
  }
  if (platform === 'chromeos') {
    return {
      error: 'Could not open the serial port: another tab or app may have it open.',
      steps: [busy('an app, another browser window'), REPLUG, DEVICE_LOG],
    }
  }
  return {
    error: 'Could not open the serial port: another program or tab may have it open.',
    steps: [
      busy('a serial terminal, another browser'),
      { text: 'Linux: your user also needs access to serial ports (the group dialout):', command: DIALOUT_COMMAND, after: 'then log out and back in.' },
      DEVICE_LOG,
    ],
  }
}

/**
 * A failed requestPort() / open() in plain words, with the steps that may help on this computer.
 * -> { kind, level, title, error, steps: [{ text, command?, after? }], details, showAll }
 *    kind: 'not-picked' | 'blocked' | 'already-open' | 'open-failed' | 'bad-options' | 'other'
 *    showAll: the port list showed Honeywell devices only - offer the list of every port.
 */
export function describeSerialError(e, { platform = clientPlatform(), filtered = false } = {}) {
  const name = e?.name || 'Error'
  const message = String(e?.message || (typeof e === 'string' ? e : '') || '')
  const details = message ? `${name}: ${message}` : name
  const out = (kind, title, error, steps, extra = {}) => ({ kind, level: 'error', title, error, steps, details, showAll: false, ...extra })
  if (name === 'NotFoundError') {
    const notListed = { text: 'If the scanner is in no list at all, it is still in keyboard mode (scan the "USB Serial" code, User Guide p. 12), or (Windows) the Honeywell driver is missing.' }
    const steps = filtered
      ? [{ text: 'The list shows only Honeywell devices. If your scanner was not in it (another brand, or other USB ids), press Show all ports.' }, notListed]
      : [notListed]
    return out('not-picked', 'No port picked.', 'No port selected.', steps, { level: 'info', showAll: filtered, details: '' })
  }
  if (name === 'SecurityError') {
    return out(
      'blocked',
      'The browser did not allow access to serial ports here.',
      'The browser did not allow access to serial ports here - click Connect again (the port list only opens right after a click).',
      [
        { text: 'Click Connect again: the browser opens its port list only right after a click.' },
        { text: 'Inside the Nextcloud frame, or where a company policy blocks serial ports, it cannot work: open QuickIMS in its own tab, or ask your administrator.' },
      ],
    )
  }
  if (name === 'InvalidStateError') {
    return out('already-open', 'The port is already open in this page.', 'The port is already open in this page - reload the page, then press Connect.', [
      { text: 'Reload the page, then press Connect.' },
    ])
  }
  if (name === 'NetworkError') {
    const f = openFailed(platform)
    return out('open-failed', 'Could not open the serial port.', f.error, f.steps)
  }
  if (name === 'TypeError') {
    return out('bad-options', 'The browser refused the port settings.', `The browser refused the port settings (${message}).`, [
      { text: 'Reload the page and press Connect again.' },
      DEVICE_LOG,
    ])
  }
  return out('other', 'Could not connect to the serial port.', message || 'Could not connect to the serial port.', [DEVICE_LOG])
}

/** The open port does not answer like a Honeywell scanner: the hint for the "no replies" notices. */
export function wrongPortHint() {
  if (serial.usb && !isHoneywellVendor(serial.usb.vendorId)) return `The open port (${serial.info}) is not a Honeywell device: QuickIMS may be connected to the wrong port.`
  return `QuickIMS may be connected to the wrong port (${serial.info || 'serial port'}).`
}

function setProblem(p) {
  serial.problem = p ? { kind: p.kind, level: p.level, title: p.title, steps: p.steps, details: p.details, showAll: p.showAll } : null
  serial.error = p ? p.error : ''
}

// ---- reading ---------------------------------------------------------------------------------------------
// Built-in sink: plain line splitter (the behavior before the Honeywell layer existed).
const lineDecoder = new TextDecoder()
let pending = ''
function splitLines(chunk) {
  pending += lineDecoder.decode(chunk, { stream: true })
  let idx
  while ((idx = pending.search(/[\r\n]/)) >= 0) {
    const line = pending.slice(0, idx)
    pending = pending.slice(idx + 1)
    if (line.trim()) emitScan(line, 'serial')
  }
}

function deliver(chunk) {
  serial.rxBytes += chunk.length
  serial.lastRxAt = Date.now()
  try {
    if (sink) sink(chunk)
    else splitLines(chunk)
  } catch (e) {
    console.error('Serial data handler failed', e)
  }
}

// The port went away without disconnectSerial() (unplugged, or the scanner left USB Serial mode).
function markDisconnected() {
  const dead = port
  const loop = loopDone
  const was = serial.connected
  keepReading = false
  port = null
  serial.connected = false
  serial.bufferSize = 0
  pending = ''
  if (was) notify()
  // Release the system's handle on the dead port once the read loop has let go of its stream lock. The browser
  // may have closed it already: then close() fails (InvalidStateError), which is fine.
  if (dead) {
    Promise.race([loop?.catch(() => {}), sleep(1000)])
      .then(() => dead.close())
      .catch(() => {})
  }
}

async function readLoop(p) {
  keepReading = true
  while (keepReading && port === p && p.readable) {
    reader = p.readable.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (value?.length) deliver(value)
      }
    } catch (e) {
      // Break/framing/parity/overrun errors are recoverable (readable is replaced); a lost device is not.
      serial.error = e?.name === 'NetworkError' ? 'The scanner was disconnected (unplugged, or it left USB Serial mode).' : e?.message || String(e)
    } finally {
      try {
        reader.releaseLock()
      } catch {
        /* already released */
      }
      reader = null
    }
  }
  // The stream ended without disconnectSerial(): the device went away or failed.
  if (keepReading && port === p) markDisconnected()
}

function describePort(info) {
  if (!info.usbVendorId) return 'Serial port'
  const id = `USB ${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId || 0).toString(16).padStart(4, '0')}`
  return isHoneywellVendor(info.usbVendorId) ? `${id} (Honeywell)` : id
}

// ---- which port ------------------------------------------------------------------------------------------
function infoOf(p) {
  try {
    return p?.getInfo?.() || {}
  } catch {
    return {}
  }
}
const hasUsbIds = (info) => Number.isInteger(info?.usbVendorId)
const sameIds = (a, b) => a?.usbVendorId === b?.usbVendorId && (a?.usbProductId ?? null) === (b?.usbProductId ?? null)

/** The stored port choice (see PORT_KEY), or undefined when none is stored (or this browser keeps no data here). */
function readChoice() {
  try {
    const raw = globalThis.localStorage?.getItem(PORT_KEY)
    if (raw === null || raw === undefined) return undefined
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : {}
  } catch {
    return undefined
  }
}
function writeChoice(value) {
  try {
    globalThis.localStorage?.setItem(PORT_KEY, JSON.stringify(value))
  } catch {
    /* no storage here: the choice is not remembered */
  }
}
function rememberPort(p) {
  const info = infoOf(p)
  writeChoice(hasUsbIds(info) ? { usbVendorId: info.usbVendorId, usbProductId: info.usbProductId ?? null } : { serial: true })
}
const hasPreference = (choice) => hasUsbIds(choice) || !!choice?.serial

/**
 * The allowed port to open without asking: the one with the USB ids picked last, else a Honeywell one. Only
 * when nothing was stored yet (`choice` undefined: picked with an older QuickIMS) the one allowed port,
 * whatever it is. `choice` is the stored choice (see PORT_KEY).
 */
export function pickPort(ports, choice) {
  const list = (ports || []).filter(Boolean)
  if (hasUsbIds(choice)) {
    const same = list.find((p) => sameIds(infoOf(p), choice))
    if (same) return same
  }
  const honeywell = list.find((p) => isHoneywellVendor(infoOf(p).usbVendorId))
  if (honeywell) return honeywell
  if (choice?.serial) {
    const plain = list.filter((p) => !hasUsbIds(infoOf(p)))
    if (plain.length === 1) return plain[0]
  }
  if (choice === undefined && list.length === 1) return list[0]
  return null
}

// A port that was just plugged in ('connect' event): open it when it is the one picked last, or a Honeywell one.
function wantedOnPlugIn(p) {
  const info = infoOf(p)
  const choice = readChoice()
  if (hasUsbIds(choice) && sameIds(info, choice)) return true
  if (choice?.serial && !hasUsbIds(info)) return true
  return isHoneywellVendor(info.usbVendorId)
}

// ---- opening ---------------------------------------------------------------------------------------------
async function openWithBuffer(p) {
  for (let i = 0; ; i++) {
    try {
      await p.open(OPEN_OPTIONS[i])
      return OPEN_OPTIONS[i].bufferSize || 255
    } catch (e) {
      // no memory for the buffers (QuotaExceededError), or a browser that does not take the size (TypeError)
      const retry = i < OPEN_OPTIONS.length - 1 && (e?.name === 'QuotaExceededError' || e?.name === 'TypeError')
      if (!retry) throw e
    }
  }
}

// Opens the port; the caller then calls startReading() at once (no await in between), as the old single
// connectSerial() did: no byte can reach the sink before the state listeners (the Honeywell layer) know.
async function openPort(p, { remember = false } = {}) {
  serial.bufferSize = await openWithBuffer(p)
  port = p
  try {
    // Some CDC devices only send once the host signals it is ready (DTR/RTS).
    await p.setSignals({ dataTerminalReady: true, requestToSend: true })
  } catch {
    /* not supported by this port/driver */
  }
  const info = infoOf(p)
  serial.usb = info.usbVendorId ? { vendorId: info.usbVendorId, productId: info.usbProductId || 0 } : null
  serial.info = describePort(info)
  serial.rxBytes = 0
  serial.txBytes = 0
  serial.connected = true
  if (remember) rememberPort(p)
}
function startReading(p) {
  writeChain = Promise.resolve()
  loopDone = readLoop(p)
  notify()
  return true
}

// getPort() -> { port, remember } | null. One connection attempt at a time.
async function connectTo(getPort, { filtered = false } = {}) {
  if (serial.connected) return true
  if (serial.connecting) return false
  serial.connecting = true
  setProblem(null)
  try {
    const got = await getPort()
    if (!got?.port) return false
    await openPort(got.port, { remember: !!got.remember })
    return startReading(got.port)
  } catch (e) {
    setProblem(describeSerialError(e, { filtered }))
    if (port && !serial.connected) port = null
    return false
  } finally {
    serial.connecting = false
  }
}

function unavailableError() {
  return serialUnavailable()?.kind === 'insecure'
    ? 'Web Serial needs a secure connection: open QuickIMS at its https:// address (or at http://localhost on this computer).'
    : 'Web Serial is not available in this browser (use Chrome or Edge on a computer).'
}

/**
 * Connect to the port picked before (no question asked), or - with `prompt`, from a click - let the user pick
 * one from the browser's list of Honeywell devices. -> true when connected
 */
export function connectSerial({ prompt = true } = {}) {
  if (!serial.supported) {
    serial.problem = null
    serial.error = unavailableError()
    return Promise.resolve(false)
  }
  if (serial.connected) return Promise.resolve(true)
  return connectTo(
    async () => {
      const choice = readChoice()
      const known = pickPort(await nav.serial.getPorts(), choice)
      if (known) return { port: known, remember: !hasPreference(choice) }
      if (!prompt) return null
      return { port: await nav.serial.requestPort({ filters: HONEYWELL_FILTERS }), remember: true }
    },
    { filtered: true },
  )
}

/**
 * "Choose another port…": the browser's port list - Honeywell devices, or every serial port with `all` - and
 * then that port instead of the open one. Call it straight from the click handler: the list only opens during
 * the click (nothing is awaited before requestPort()). `beforeSwitch` runs before the open port closes.
 * -> true when connected to the picked port
 */
export function choosePort({ all = false, beforeSwitch = null } = {}) {
  if (!serial.supported) {
    serial.error = unavailableError()
    return Promise.resolve(false)
  }
  if (serial.connecting) return Promise.resolve(false)
  let request
  try {
    request = Promise.resolve(nav.serial.requestPort(all ? {} : { filters: HONEYWELL_FILTERS }))
  } catch (e) {
    request = Promise.reject(e)
  }
  return switchTo(request, { all, beforeSwitch })
}

async function switchTo(request, { all, beforeSwitch }) {
  serial.connecting = true
  setProblem(null)
  let picked
  try {
    picked = await request
  } catch (e) {
    serial.connecting = false
    setProblem(describeSerialError(e, { filtered: !all }))
    return false
  }
  try {
    if (serial.connected && picked === port) {
      rememberPort(picked) // the open port itself
      return true
    }
    if (serial.connected) {
      if (beforeSwitch) await Promise.race([Promise.resolve().then(beforeSwitch).catch(() => {}), sleep(3000)])
      await disconnectSerial()
    }
    await openPort(picked, { remember: true })
    return startReading(picked)
  } catch (e) {
    setProblem(describeSerialError(e))
    if (port && !serial.connected) port = null
    return false
  } finally {
    serial.connecting = false
  }
}

/**
 * "Forget this port": close it and take back the browser's permission for it (port.forget(), Chrome/Edge
 * 103+), so it is not opened again by itself. `beforeClose` runs before the port closes.
 * -> { port: a port was found, forgotten: the browser took the permission back }
 */
export async function forgetSerial({ beforeClose = null } = {}) {
  if (!serial.supported) return { port: false, forgotten: false }
  let p = port
  if (!p) {
    try {
      p = pickPort(await nav.serial.getPorts(), readChoice())
    } catch {
      p = null
    }
  }
  if (port) {
    if (beforeClose) await Promise.race([Promise.resolve().then(beforeClose).catch(() => {}), sleep(3000)])
    await disconnectSerial()
  }
  let forgotten = false
  if (p && typeof p.forget === 'function') {
    try {
      await p.forget()
      forgotten = true
    } catch {
      forgotten = false
    }
  }
  writeChoice({ forgotten: true })
  setProblem(null)
  return { port: !!p, forgotten }
}

export async function disconnectSerial() {
  const p = port
  const loop = loopDone
  keepReading = false
  try {
    await reader?.cancel()
  } catch {
    /* ignore */
  }
  // close() fails while the reader still holds the stream lock: let the read loop finish first.
  if (loop) await Promise.race([loop.catch(() => {}), sleep(1000)])
  try {
    await p?.close()
  } catch {
    /* ignore */
  }
  if (port === p) port = null
  const was = serial.connected
  serial.connected = false
  serial.bufferSize = 0
  pending = ''
  if (was) notify()
}

/**
 * Write raw bytes to the scanner. Writes are queued so they never interleave.
 * Throws Error('Scanner not connected') when no port is open.
 */
export function writeSerial(bytes) {
  const run = writeChain.then(async () => {
    const p = port
    if (!p || !serial.connected || !p.writable) throw new Error('Scanner not connected')
    const writer = p.writable.getWriter()
    try {
      await writer.write(bytes)
      serial.txBytes += bytes.length
    } finally {
      writer.releaseLock()
    }
  })
  writeChain = run.catch(() => {})
  return run
}

/** The page's Permissions Policy says no to Web Serial (a frame without allow="serial"). */
function serialRefusedHere() {
  if (typeof document === 'undefined') return false
  const policy = document.permissionsPolicy || document.featurePolicy
  try {
    return !!policy?.allowsFeature && !policy.allowsFeature('serial')
  } catch {
    return false
  }
}

export function installSerial() {
  // Not where the Permissions Policy refuses Web Serial (the Nextcloud frame has no allow="serial"): there
  // Chrome logs "Permissions policy violation: serial is not allowed" for every navigator.serial call,
  // addEventListener included. serial.supported stays as it is; the scanner pages explain the frame case.
  if (!serial.supported || serialRefusedHere()) return
  nav.serial.addEventListener('disconnect', (e) => {
    if (port && (e.target === port || e.port === port)) markDisconnected()
  })
  nav.serial.addEventListener('connect', (e) => {
    if (!scanSettings.serialAutoConnect || serial.connected || serial.connecting) return
    // event.target is the port that was plugged in: after a replug a new SerialPort object, which
    // getPorts() may list after other allowed ports
    const p = e?.target
    if (p && p !== nav.serial && typeof p.open === 'function') {
      if (wantedOnPlugIn(p)) connectTo(async () => ({ port: p, remember: !hasPreference(readChoice()) }))
      else if (readChoice() === undefined) connectSerial({ prompt: false })
      return
    }
    connectSerial({ prompt: false })
  })
  if (scanSettings.serialAutoConnect && serialAllowedHere()) connectSerial({ prompt: false })
}
