// Optional: Honeywell (or any) scanner in "USB serial / COM port emulation" mode, read with the
// Web Serial API. Works in Chrome/Edge on desktop over HTTPS, in a normal tab (not inside the
// Nextcloud frame, which does not grant the "serial" permission).
import { reactive } from 'vue'
import { emitScan } from './bus'
import { scanSettings } from './settings'

export const serial = reactive({
  supported: 'serial' in navigator,
  connected: false,
  connecting: false,
  info: '',
  error: '',
})

let port = null
let reader = null
let keepReading = false

export function serialAllowedHere() {
  const policy = document.permissionsPolicy || document.featurePolicy
  try {
    if (policy?.allowsFeature) return policy.allowsFeature('serial')
  } catch {
    /* ignore */
  }
  return serial.supported
}

async function readLoop() {
  const decoder = new TextDecoder()
  let pending = ''
  keepReading = true
  while (keepReading && port?.readable) {
    reader = port.readable.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        let idx
        while ((idx = pending.search(/[\r\n]/)) >= 0) {
          const line = pending.slice(0, idx)
          pending = pending.slice(idx + 1)
          if (line.trim()) emitScan(line, 'serial')
        }
      }
    } catch (e) {
      serial.error = e.message
    } finally {
      reader.releaseLock()
      reader = null
    }
  }
}

export async function connectSerial({ prompt = true } = {}) {
  if (!serial.supported) {
    serial.error = 'Web Serial is not available in this browser (use Chrome or Edge on a computer).'
    return false
  }
  serial.connecting = true
  serial.error = ''
  try {
    const known = await navigator.serial.getPorts()
    port = known[0] || (prompt ? await navigator.serial.requestPort() : null)
    if (!port) return false
    await port.open({ baudRate: 115200 }) // ignored by USB CDC devices
    const info = port.getInfo?.() || {}
    serial.info = info.usbVendorId ? `USB ${info.usbVendorId.toString(16)}:${(info.usbProductId || 0).toString(16)}` : 'Serial port'
    serial.connected = true
    readLoop()
    return true
  } catch (e) {
    serial.error = e.name === 'NotFoundError' ? 'No port selected.' : e.message
    port = null
    return false
  } finally {
    serial.connecting = false
  }
}

export async function disconnectSerial() {
  keepReading = false
  try {
    await reader?.cancel()
  } catch {
    /* ignore */
  }
  try {
    await port?.close()
  } catch {
    /* ignore */
  }
  port = null
  serial.connected = false
}

export function installSerial() {
  if (!serial.supported) return
  navigator.serial.addEventListener('disconnect', (e) => {
    if (e.target === port || e.port === port) {
      serial.connected = false
      port = null
    }
  })
  navigator.serial.addEventListener('connect', () => {
    if (scanSettings.serialAutoConnect && !serial.connected) connectSerial({ prompt: false })
  })
  if (scanSettings.serialAutoConnect && serialAllowedHere()) connectSerial({ prompt: false })
}
