// Camera barcode reading. Uses the browser's native BarcodeDetector when it exists
// (Chrome on Android, macOS) and otherwise ZXing-C++ compiled to WebAssembly (iPhone, Firefox,
// desktop Chrome on Windows/Linux). The .wasm file is served by QuickIMS itself - no CDN.
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'

let ponyfill = null

async function loadPonyfill() {
  if (!ponyfill) {
    ponyfill = import('barcode-detector/ponyfill').then((m) => {
      m.prepareZXingModule({
        overrides: {
          locateFile: (path, prefix) => (path.endsWith('.wasm') ? new URL(wasmUrl, location.href).href : prefix + path),
        },
      })
      return m.BarcodeDetector
    })
  }
  return ponyfill
}

export async function createDetector(formats) {
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats()
      const wanted = formats.filter((f) => supported.includes(f))
      if (wanted.includes('qr_code')) return { detector: new window.BarcodeDetector({ formats: wanted }), engine: 'native' }
    } catch {
      /* fall back to wasm */
    }
  }
  const Ponyfill = await loadPonyfill()
  return { detector: new Ponyfill({ formats }), engine: 'zxing-wasm' }
}

export function cameraProblem(err, embedded) {
  if (!window.isSecureContext) return 'The camera only works over HTTPS. Open QuickIMS through its https:// address.'
  if (!navigator.mediaDevices?.getUserMedia) return 'This browser cannot use the camera.'
  const name = err?.name || ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return embedded
      ? 'The camera is blocked inside the Nextcloud frame. Open QuickIMS in its own tab to scan with the camera.'
      : 'Camera access was denied. Allow the camera for this site in the browser settings, then try again.'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera found on this device.'
  if (name === 'NotReadableError' || name === 'AbortError') return 'The camera is busy (another app or tab is using it).'
  return `Camera error: ${err?.message || name || err}`
}

export function cameraAllowedHere() {
  // Chrome exposes the effective permissions policy; other browsers will just fail on start.
  const policy = document.permissionsPolicy || document.featurePolicy
  try {
    if (policy?.allowsFeature) return policy.allowsFeature('camera')
  } catch {
    /* ignore */
  }
  return true
}
