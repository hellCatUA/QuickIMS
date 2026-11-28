// Scanner settings are per device (stored in this browser), because each workstation or
// phone has its own scanner, camera and habits.
import { reactive, watch } from 'vue'

export const DEFAULT_FORMATS = [
  'qr_code', 'data_matrix', 'code_128', 'code_39', 'code_93', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf',
  'codabar', 'pdf417', 'aztec',
]
export const ALL_FORMATS = [...DEFAULT_FORMATS, 'maxi_code', 'micro_qr_code', 'databar', 'databar_expanded']
export const ONE_D = new Set(['code_128', 'code_39', 'code_93', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf', 'codabar', 'databar', 'databar_expanded'])

const DEFAULTS = {
  wedge: true, // listen for keyboard-mode (HID) scanners
  wedgeLayout: 'auto', // auto: trust ASCII keys, map others by key position; us: always map by position
  wedgeMinLength: 3,
  wedgeMaxGapMs: 45, // scanners type ~1-10 ms apart, people ~100+ ms
  wedgeEndMs: 80, // finish a scan without Enter after this pause
  wedgeDedupeMs: 350, // ignore the same code again within this time (double trigger)
  cameraDedupeMs: 1500, // the same code fires again only after it left the view this long
  cameraConfirm1D: true, // 1D barcodes must be read twice in a row (fewer misreads)
  cameraFormats: DEFAULT_FORMATS,
  cameraId: '',
  serialAutoConnect: true,
}

const KEY = 'qims.scanner'
function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
  } catch {
    return { ...DEFAULTS }
  }
}

export const scanSettings = reactive(load())
watch(
  scanSettings,
  (v) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(v))
    } catch {
      /* ignore */
    }
  },
  { deep: true },
)
export function resetScanSettings() {
  Object.assign(scanSettings, DEFAULTS)
}
