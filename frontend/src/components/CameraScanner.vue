<script setup>
// Live camera scanning.
// - Only the area inside the frame is decoded (faster, and picks the code you aim at).
// - A code fires once and must leave the view for `cameraDedupeMs` before it can fire again.
// - 1D barcodes must be read twice in a row before they count (protects against misreads).
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from './Icon.vue'
import { emitScan } from '@/lib/scanner/bus'
import { cameraAllowedHere, cameraProblem, createDetector } from '@/lib/scanner/camera'
import { ONE_D, scanSettings } from '@/lib/scanner/settings'
import { feedback } from '@/lib/ui'
import { store } from '@/lib/store'
import { openStandalone } from '@/lib/embedded'

const props = defineProps({
  toBus: { type: Boolean, default: true }, // send scans to the global scan bus
  formats: { type: Array, default: null },
  compact: { type: Boolean, default: false },
})
const emit = defineEmits(['scan', 'close'])

const box = ref(null)
const video = ref(null)
const message = ref('Starting camera…')
const error = ref('')
const hit = ref(false)
const torchAvailable = ref(false)
const torchOn = ref(false)
const cameras = ref([])
const engine = ref('')

let stream = null
let detector = null
let running = false
let busy = false
let timer = null
let canvas = null
const lastSeen = new Map()
let candidate = null

async function start() {
  stop()
  error.value = ''
  message.value = 'Starting camera…'
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    error.value = cameraProblem(null, store.embedded)
    return
  }
  if (!cameraAllowedHere()) {
    error.value = cameraProblem({ name: 'NotAllowedError' }, store.embedded)
    return
  }
  try {
    const id = scanSettings.cameraId
    const video_ = {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      ...(id ? { deviceId: { exact: id } } : { facingMode: { ideal: 'environment' } }),
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: video_, audio: false })
    } catch (e) {
      if (id && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
        scanSettings.cameraId = ''
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      } else throw e
    }
    const v = video.value
    v.srcObject = stream
    v.setAttribute('playsinline', '')
    v.muted = true
    await v.play()
    const track = stream.getVideoTracks()[0]
    const caps = track.getCapabilities?.() || {}
    torchAvailable.value = !!caps.torch
    if (caps.focusMode?.includes?.('continuous')) {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {})
    }
    const devices = await navigator.mediaDevices.enumerateDevices()
    cameras.value = devices.filter((d) => d.kind === 'videoinput')
    const made = await createDetector(props.formats || scanSettings.cameraFormats)
    detector = made.detector
    engine.value = made.engine
    message.value = 'Aim at a QR code or barcode'
    running = true
    loop()
  } catch (e) {
    error.value = cameraProblem(e, store.embedded)
    stop()
  }
}

function stop() {
  running = false
  clearTimeout(timer)
  if (stream) stream.getTracks().forEach((t) => t.stop())
  stream = null
  torchOn.value = false
}

function schedule() {
  if (running) timer = setTimeout(loop, engine.value === 'native' ? 60 : 90)
}

// Map the on-screen aim frame to video pixels (the video is shown with object-fit: cover).
function cropRect(v) {
  const el = box.value
  const VW = v.videoWidth
  const VH = v.videoHeight
  const EW = el.clientWidth
  const EH = el.clientHeight
  const s = Math.max(EW / VW, EH / VH)
  const ox = (EW - VW * s) / 2
  const oy = (EH - VH * s) / 2
  const ax = EW * 0.06
  const ay = EH * 0.12
  const aw = EW * 0.88
  const ah = EH * 0.76
  const x = Math.max(0, (ax - ox) / s)
  const y = Math.max(0, (ay - oy) / s)
  return { x, y, w: Math.min(VW - x, aw / s), h: Math.min(VH - y, ah / s) }
}

async function loop() {
  if (!running) return
  const v = video.value
  if (document.hidden || busy || !v || !v.videoWidth) return schedule()
  busy = true
  try {
    const r = cropRect(v)
    const scale = Math.min(1, 1280 / r.w)
    canvas ??= document.createElement('canvas')
    canvas.width = Math.round(r.w * scale)
    canvas.height = Math.round(r.h * scale)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    ctx.drawImage(v, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height)
    const codes = await detector.detect(canvas)
    handle(codes, canvas.width, canvas.height)
  } catch {
    /* a frame failed - keep going */
  } finally {
    busy = false
    schedule()
  }
}

function handle(codes, w, h) {
  if (!codes?.length) {
    hit.value = false
    return
  }
  // Prefer the code closest to the center of the frame.
  const center = (c) => {
    const b = c.boundingBox || { x: 0, y: 0, width: w, height: h }
    return Math.hypot(b.x + b.width / 2 - w / 2, b.y + b.height / 2 - h / 2)
  }
  const best = [...codes].sort((a, b) => center(a) - center(b))[0]
  const value = best.rawValue
  if (!value) return
  hit.value = true
  const now = performance.now()
  const seenAt = lastSeen.get(value)
  lastSeen.set(value, now)
  if (seenAt !== undefined && now - seenAt < scanSettings.cameraDedupeMs) return
  if (scanSettings.cameraConfirm1D && ONE_D.has(best.format) && candidate !== value) {
    candidate = value
    lastSeen.delete(value)
    return
  }
  candidate = null
  feedback.read('camera') // the camera's own read sound, also while the COM scanner plays the confirmations
  emit('scan', { value, format: best.format })
  if (props.toBus) emitScan(value, 'camera', { format: best.format })
  for (const [k, t] of lastSeen) if (now - t > 10000) lastSeen.delete(k)
}

async function toggleTorch() {
  const track = stream?.getVideoTracks()[0]
  if (!track) return
  try {
    await track.applyConstraints({ advanced: [{ torch: !torchOn.value }] })
    torchOn.value = !torchOn.value
  } catch {
    torchAvailable.value = false
  }
}

function nextCamera() {
  if (cameras.value.length < 2) return
  const current = stream?.getVideoTracks()[0]?.getSettings?.().deviceId
  const i = cameras.value.findIndex((c) => c.deviceId === current)
  scanSettings.cameraId = cameras.value[(i + 1) % cameras.value.length].deviceId
  start()
}

const onVisibility = () => {
  if (document.hidden) stop()
  else if (!error.value) start()
}
onMounted(() => {
  start()
  document.addEventListener('visibilitychange', onVisibility)
})
onBeforeUnmount(() => {
  stop()
  document.removeEventListener('visibilitychange', onVisibility)
})
watch(() => scanSettings.cameraFormats, () => running && start())
defineExpose({ restart: start, stop })
</script>

<template>
  <div ref="box" class="camera-box" :class="{ compact }">
    <video ref="video" muted playsinline></video>
    <div v-if="!error" class="aim" :class="{ hit }"></div>
    <div class="cam-controls">
      <button v-if="torchAvailable" class="btn icon-only small" type="button" title="Torch" @click="toggleTorch">
        <Icon :name="torchOn ? 'flashlight-off' : 'flashlight'" size="sm" />
      </button>
      <button v-if="cameras.length > 1" class="btn icon-only small" type="button" title="Switch camera" @click="nextCamera">
        <Icon name="camera-flip" size="sm" />
      </button>
      <button class="btn icon-only small" type="button" title="Close camera" @click="emit('close')">
        <Icon name="close" size="sm" />
      </button>
    </div>
    <div class="cam-msg">
      <template v-if="error">
        <div>{{ error }}</div>
        <div class="btn-row" style="margin-top: 0.4rem">
          <button class="btn small" type="button" @click="start">Try again</button>
          <button v-if="store.embedded" class="btn small" type="button" @click="openStandalone">
            <Icon name="open-in-new" size="sm" /> Open in new tab
          </button>
        </div>
      </template>
      <template v-else>{{ message }}<span v-if="engine" class="tiny" style="opacity: 0.7"> · {{ engine }}</span></template>
    </div>
  </div>
</template>

<style scoped>
@media (orientation: portrait) {
  .camera-box { aspect-ratio: 1 / 1; }
}
.camera-box.compact { aspect-ratio: 16 / 9; }
</style>
