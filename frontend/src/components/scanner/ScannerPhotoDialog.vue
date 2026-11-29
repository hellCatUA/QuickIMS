<script>
// Helpers shared with the Photo tab (ScannerPhotoSettings.vue).

// After a canceled or timed-out "wait for the trigger" photo. The User Guide documents no way to
// cancel it (p. 217), so the scanner may still take a picture on the next trigger pull.
export const STILL_WAITING =
  'The scanner may still be waiting for its trigger. If your next trigger pull does not read a code, pull it again - QuickIMS ignores that picture.'

/** How long a photo may take (ms): the wait for the trigger, or a photo taken at once (photo settings). */
export function photoTimeoutMs(photo) {
  return photo?.waitForTrigger ? Number(photo.timeoutMs) || 60000 : Number(photo?.immediateTimeoutMs) || 10000
}

/** User-facing text for a capturePhoto() error (err.code: timeout | incomplete | refused | disconnected). */
export function photoErrorMessage(err, { waitForTrigger = false, timeoutMs = 60000 } = {}) {
  switch (err?.code) {
    case 'timeout':
      return waitForTrigger
        ? `No picture received within ${Math.round(timeoutMs / 1000)} seconds. Aim the scanner at the label and pull its trigger after you start the photo.`
        : `No picture received within ${Math.round(timeoutMs / 1000)} seconds. If this keeps happening, run the Photo test in Scanner settings → Lab.`
    case 'incomplete':
      return 'The picture arrived incomplete. Keep the scanner cable connected and try again.'
    case 'refused':
      return 'The scanner refused the photo command. Run the Photo test in Scanner settings → Lab to check this scanner.'
    case 'disconnected':
      return 'The scanner was disconnected. Connect it again, then retake the photo.'
    default:
      return err?.message || String(err)
  }
}

/** 'grayscale' / 'color' from the picture's own header (capturePhoto().components), '' when not known. */
export function photoColorText(photo) {
  return photo?.components === 1 ? 'grayscale' : photo?.components === 3 ? 'color' : ''
}

/** File name for a scanner photo: scanner-YYYYMMDD-HHMMSS.jpg (local time). */
export function photoFileName(format = 'jpeg', date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const p = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `scanner-${stamp}.${{ jpeg: 'jpg', bmp: 'bmp', tiff: 'tif' }[format] || 'jpg'}`
}
</script>

<script setup>
// "From scanner" in Photos & documents: the Honeywell scanner (USB Serial mode) takes a photo,
// the user checks it and attaches it. The upload itself is the panel's (prop `upload`, which
// throws on failure), so it goes through the normal attachment path.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { net } from '@/lib/api'
import { onScan } from '@/lib/scanner/bus'
import { cancelCapture, capturePhoto, hw, hwSettings, photoSizeText } from '@/lib/scanner/honeywell'
import { downloadBlob, toast } from '@/lib/ui'

const props = defineProps({
  upload: { type: Function, required: true }, // (File) => Promise, rejects on failure
})
const emit = defineEmits(['close', 'attached'])

const phase = ref('capturing') // capturing | preview | uploading | failed
const photo = ref(null)
const takenAt = ref(null)
const error = ref('')
const errorCode = ref('')
const uploadError = ref('')
const ignoredScan = ref('')
const now = ref(Date.now())
const deadline = ref(0)
const waiting = ref(false) // this capture waits for the trigger
let alive = true
let tick = null
let offScan = null

const ready = computed(() => hw.status === 'ready')
const secondsLeft = computed(() => Math.max(0, Math.ceil((deadline.value - now.value) / 1000)))
// The picture is arriving (hw.photo.arriving: its first bytes were seen, not just a stray line end or an echo).
// hw.photo.received is reset only when a capture really starts.
const receiving = computed(() => hw.photo.capturing && hw.photo.arriving)
const receivedKb = computed(() => Math.max(1, Math.round((hw.photo.received || 0) / 1024)))
const fileName = computed(() => (photo.value ? photoFileName(photo.value.format, takenAt.value) : ''))
const details = computed(() => {
  const p = photo.value
  if (!p) return ''
  const size = p.width && p.height ? `${p.width} × ${p.height}` : 'size unknown'
  return [String(p.format || '').toUpperCase(), size, photoSizeText(p.bytes), photoColorText(p)].filter(Boolean).join(' · ')
})

function dropPhoto() {
  if (photo.value?.url) URL.revokeObjectURL(photo.value.url)
  photo.value = null
}

async function take() {
  dropPhoto()
  error.value = ''
  errorCode.value = ''
  uploadError.value = ''
  ignoredScan.value = ''
  if (!ready.value) {
    phase.value = 'failed'
    error.value = hw.status === 'disconnected'
      ? 'The scanner is not connected. Connect it in Scanner settings, then try again.'
      : 'The scanner is not ready for commands. Check it in Scanner settings, then try again.'
    return
  }
  phase.value = 'capturing'
  waiting.value = !!hwSettings.photo.waitForTrigger
  const timeoutMs = photoTimeoutMs(hwSettings.photo)
  now.value = Date.now()
  deadline.value = now.value + timeoutMs
  try {
    const p = await capturePhoto()
    if (!alive) {
      if (p?.url) URL.revokeObjectURL(p.url)
      return
    }
    if (p.cancelled) {
      phase.value = 'failed'
      error.value = 'The photo was canceled.'
      return
    }
    photo.value = p
    takenAt.value = new Date()
    phase.value = 'preview'
  } catch (e) {
    if (!alive) return
    phase.value = 'failed'
    errorCode.value = e?.code || ''
    error.value = photoErrorMessage(e, { waitForTrigger: waiting.value, timeoutMs })
  }
}

function cancel() {
  if (phase.value === 'uploading') return // the result is on its way; the dialog closes by itself
  if (phase.value === 'capturing') {
    const arriving = hw.photo.arriving
    cancelCapture()
    if (waiting.value && !arriving) toast(`Photo canceled. ${STILL_WAITING}`, '', { duration: 7000 })
  }
  emit('close')
}

function uploadMessage(e) {
  if (e?.offline || e?.status === 0) return 'No connection to the server. The photo is still here - try again when the connection is back, or save it to this device.'
  if (e?.status === 413) return `${e.message}. Use a lower quality or a smaller size (Scanner settings → Photo) and retake it.`
  if (e?.status === 403) return 'You are not allowed to add photos here.'
  if (e?.status === 404) return 'This item or location no longer exists.'
  return `The photo could not be attached: ${e?.message || e}`
}

async function attach() {
  if (!photo.value?.blob || phase.value === 'uploading') return
  phase.value = 'uploading'
  uploadError.value = ''
  const file = new File([photo.value.blob], fileName.value, { type: photo.value.blob.type || 'image/jpeg' })
  try {
    await props.upload(file)
    if (!alive) return
    emit('attached', file.name)
    emit('close')
  } catch (e) {
    if (!alive) return
    phase.value = 'preview'
    uploadError.value = uploadMessage(e)
  }
}

function save() {
  if (photo.value?.blob) downloadBlob(photo.value.blob, fileName.value)
}

onMounted(() => {
  // A code read while the dialog is open must not open another page (the item would be left).
  offScan = onScan(({ value }) => (ignoredScan.value = value), { allowRepeat: true })
  tick = setInterval(() => (now.value = Date.now()), 500)
  take()
})
onBeforeUnmount(() => {
  alive = false
  clearInterval(tick)
  offScan?.()
  if (phase.value === 'capturing') cancelCapture()
  dropPhoto()
})
</script>

<template>
  <Modal title="Photo from the scanner" @close="cancel">
    <div data-testid="scanner-photo-dialog">
      <div v-if="phase === 'capturing'" class="col" style="align-items: center; text-align: center; padding: 1.25rem 0" aria-live="polite">
        <Icon name="camera-iris" size="lg" class="muted" />
        <template v-if="receiving">
          <div class="strong">Receiving the picture…</div>
          <div class="muted small">{{ receivedKb }} KB so far</div>
        </template>
        <template v-else-if="waiting">
          <div class="strong" data-testid="scanner-photo-aim">Aim the scanner at the label and pull the trigger</div>
          <div class="muted small">Hold it 10-15 cm (4-6 in) away. Waiting {{ secondsLeft }} s…</div>
        </template>
        <div v-else class="strong">Taking the photo…</div>
        <Icon name="refresh" class="spin muted" size="sm" />
      </div>

      <template v-if="photo">
        <div style="background: var(--bg-sunken); border-radius: var(--radius); padding: 0.5rem; display: grid; place-items: center">
          <img :src="photo.url" alt="Photo from the scanner" data-testid="scanner-photo-preview" style="max-height: 50vh; border-radius: var(--radius-sm)" />
        </div>
        <div class="tiny muted" style="margin-top: 0.4rem">{{ details }} · will be attached as {{ fileName }}</div>
      </template>

      <div v-if="phase === 'failed'" class="notice error mt" data-testid="scanner-photo-error">
        <Icon name="alert-circle" size="sm" />
        <div>
          <div>{{ error }}</div>
          <div v-if="waiting && errorCode === 'timeout'" class="small muted" style="margin-top: 0.25rem">{{ STILL_WAITING }}</div>
        </div>
      </div>
      <div v-if="uploadError" class="notice error mt" data-testid="scanner-photo-upload-error"><Icon name="alert-circle" size="sm" /><span>{{ uploadError }}</span></div>
      <div v-else-if="photo && !net.online" class="notice warn mt"><Icon name="cloud-off-outline" size="sm" /><span>You seem to be offline. Attaching needs a connection to the server - you can still try, or save the photo to this device.</span></div>
      <div v-if="ignoredScan" class="tiny muted mt">A code was read while this window was open and ignored: <span class="mono">{{ ignoredScan }}</span></div>
    </div>

    <template #footer>
      <button class="btn" type="button" data-testid="scanner-photo-cancel" :disabled="phase === 'uploading'" @click="cancel">Cancel</button>
      <button v-if="photo" class="btn ghost" type="button" data-testid="scanner-photo-save" :disabled="phase === 'uploading'" @click="save">
        <Icon name="download" size="sm" /> Save to this device
      </button>
      <button v-if="phase !== 'capturing'" class="btn" type="button" data-testid="scanner-photo-retake" :disabled="phase === 'uploading' || !ready" @click="take">
        <Icon name="camera-iris" size="sm" /> {{ phase === 'failed' ? 'Try again' : 'Retake' }}
      </button>
      <button v-if="photo" class="btn primary" type="button" data-testid="scanner-photo-attach" :disabled="phase === 'uploading'" @click="attach">
        <Icon :name="phase === 'uploading' ? 'refresh' : 'paperclip'" size="sm" :class="{ spin: phase === 'uploading' }" /> {{ phase === 'uploading' ? 'Attaching…' : 'Attach' }}
      </button>
    </template>
  </Modal>
</template>
