// Optional: Honeywell (or any) scanner in "USB serial / COM port emulation" mode, read with the
// Web Serial API. Works in Chrome/Edge on desktop over HTTPS, in a normal tab (not inside the
// Nextcloud frame, which does not grant the "serial" permission).
//
// This module is the transport only: it opens the port, reads bytes and writes bytes. Without a
// sink, received text is split into lines and every line becomes a scan (any plain serial
// scanner). The Honeywell layer (./honeywell) installs its own sink to tell scans from replies.
import { reactive } from 'vue'
import { emitScan } from './bus'
import { scanSettings } from './settings'

const nav = typeof navigator === 'undefined' ? null : navigator

// USB vendor ids registered to Honeywell's scanner businesses (Metrologic, Hand Held Products).
// Only used to label the port; any CDC serial scanner can be connected.
const HONEYWELL_VENDOR_IDS = new Set([0x0c2e, 0x0536])

export const serial = reactive({
  supported: !!nav && 'serial' in nav,
  connected: false,
  connecting: false,
  info: '',
  usb: null, // { vendorId, productId } when the port is a USB device
  error: '',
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

// Built-in sink: plain line splitter (the behaviour before the Honeywell layer existed).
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

function markDisconnected() {
  const was = serial.connected
  keepReading = false
  port = null
  serial.connected = false
  pending = ''
  if (was) notify()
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
      serial.error = e.message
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
  if (keepReading && port === p) {
    try {
      await p.close()
    } catch {
      /* already closed */
    }
    markDisconnected()
  }
}

function describePort(info) {
  if (!info.usbVendorId) return 'Serial port'
  const id = `USB ${info.usbVendorId.toString(16).padStart(4, '0')}:${(info.usbProductId || 0).toString(16).padStart(4, '0')}`
  return HONEYWELL_VENDOR_IDS.has(info.usbVendorId) ? `${id} (Honeywell)` : id
}

export async function connectSerial({ prompt = true } = {}) {
  if (!serial.supported) {
    serial.error = 'Web Serial is not available in this browser (use Chrome or Edge on a computer).'
    return false
  }
  if (serial.connected) return true
  if (serial.connecting) return false
  serial.connecting = true
  serial.error = ''
  try {
    const known = await nav.serial.getPorts()
    port = known[0] || (prompt ? await nav.serial.requestPort() : null)
    if (!port) return false
    await port.open({ baudRate: 115200 }) // ignored by USB CDC devices
    try {
      // Some CDC devices only send once the host signals it is ready (DTR/RTS).
      await port.setSignals({ dataTerminalReady: true, requestToSend: true })
    } catch {
      /* not supported by this port/driver */
    }
    const info = port.getInfo?.() || {}
    serial.usb = info.usbVendorId ? { vendorId: info.usbVendorId, productId: info.usbProductId || 0 } : null
    serial.info = describePort(info)
    serial.rxBytes = 0
    serial.txBytes = 0
    serial.connected = true
    writeChain = Promise.resolve()
    loopDone = readLoop(port)
    notify()
    return true
  } catch (e) {
    if (e.name === 'NotFoundError') serial.error = 'No port selected.'
    else if (e.name === 'NetworkError') serial.error = `Could not open the port - it may be in use by another program or browser tab (${e.message}).`
    else serial.error = e.message
    port = null
    return false
  } finally {
    serial.connecting = false
  }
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
  if (loop) await Promise.race([loop.catch(() => {}), new Promise((r) => setTimeout(r, 1000))])
  try {
    await p?.close()
  } catch {
    /* ignore */
  }
  if (port === p) port = null
  const was = serial.connected
  serial.connected = false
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
  nav.serial.addEventListener('connect', () => {
    if (scanSettings.serialAutoConnect && !serial.connected) connectSerial({ prompt: false })
  })
  if (scanSettings.serialAutoConnect && serialAllowedHere()) connectSerial({ prompt: false })
}
