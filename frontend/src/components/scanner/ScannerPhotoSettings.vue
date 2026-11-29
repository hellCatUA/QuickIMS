<script setup>
// Photo tab of the scanner settings: how QuickIMS takes photos with the Honeywell scanner
// (IMGSNP / IMGSHP, User Guide p. 215-226) and a test photo. These are QuickIMS settings for this
// browser: imaging options are sent with every photo command and apply to that photo only
// (User Guide p. 215), so nothing in the scanner is changed permanently.
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { HW_DEFAULTS, cancelCapture, capturePhoto, hw, hwSettings, photoBody, photoSizeText } from '@/lib/scanner/honeywell'
import { confirmDialog, downloadBlob } from '@/lib/ui'
import ScannerRestoreNotice from './ScannerRestoreNotice.vue'
import { STILL_WAITING, photoColorText, photoErrorMessage, photoFileName, photoTimeoutMs } from './ScannerPhotoDialog.vue'

const TIMEOUTS = [
  { value: 15000, label: '15 seconds' },
  { value: 30000, label: '30 seconds' },
  { value: 60000, label: '1 minute' },
  { value: 120000, label: '2 minutes' },
  { value: 300000, label: '5 minutes' },
]
// a photo taken at once: how long QuickIMS waits for the picture to begin
const IMMEDIATE_TIMEOUTS = [
  { value: 5000, label: '5 seconds' },
  { value: 10000, label: '10 seconds' },
  { value: 20000, label: '20 seconds' },
  { value: 30000, label: '30 seconds' },
  { value: 60000, label: '1 minute' },
]

const ready = computed(() => hw.status === 'ready')
const command = computed(() => photoBody())
const test = reactive({ running: false, waiting: false, error: '', errorCode: '', note: '', photo: null, takenAt: null, deadline: 0 })
const now = ref(Date.now())
let tick = null
let alive = true

const secondsLeft = computed(() => Math.max(0, Math.ceil((test.deadline - now.value) / 1000)))
const withCurrent = (list, cur) => (list.some((t) => t.value === cur) ? list : [...list, { value: cur, label: `${Math.round(cur / 1000)} seconds` }])
const timeoutOptions = computed(() => withCurrent(TIMEOUTS, Number(hwSettings.photo.timeoutMs)))
const immediateOptions = computed(() => withCurrent(IMMEDIATE_TIMEOUTS, Number(hwSettings.photo.immediateTimeoutMs)))
const sensorNote = computed(() => {
  if (!hwSettings.photo.instandOff) return 'If the scanner sits in its stand, photos only work with the in-stand sensor off (User Guide p. 215).'
  // (during a photo QuickIMS itself has turned it off for a moment)
  if (hw.values.TRGSSW === '0' && !hw.photo.capturing) return 'The in-stand sensor is off on this scanner already.'
  return 'Turned off just for the photo (temporary) and switched back on right after it.'
})

function setQuality(e) {
  let q = Math.round(Number(e.target.value))
  if (!Number.isFinite(q)) q = HW_DEFAULTS.photo.quality
  q = Math.max(10, Math.min(100, q))
  hwSettings.photo.quality = q
  e.target.value = String(q)
}

function dropPhoto() {
  if (test.photo?.url) URL.revokeObjectURL(test.photo.url)
  test.photo = null
}

async function takeTest() {
  if (!ready.value || test.running) return
  dropPhoto()
  const wait = !!hwSettings.photo.waitForTrigger
  const timeoutMs = photoTimeoutMs(hwSettings.photo)
  now.value = Date.now()
  Object.assign(test, { running: true, waiting: wait, error: '', errorCode: '', note: '', deadline: now.value + timeoutMs })
  try {
    const p = await capturePhoto()
    if (!alive) {
      if (p?.url) URL.revokeObjectURL(p.url)
      return
    }
    if (p.cancelled) {
      // no picture had begun (stray bytes such as an echo or a CR LF do not count): the scanner may still wait
      test.note = wait && !hw.photo.arriving ? `Canceled. ${STILL_WAITING}` : 'Canceled.'
      return
    }
    test.photo = p
    test.takenAt = new Date()
  } catch (e) {
    if (!alive) return
    test.errorCode = e?.code || ''
    test.error = photoErrorMessage(e, { waitForTrigger: wait, timeoutMs })
  } finally {
    test.running = false
  }
}

function cancelTest() {
  if (test.running) cancelCapture()
}

function savePhoto() {
  if (test.photo?.blob) downloadBlob(test.photo.blob, photoFileName(test.photo.format, test.takenAt || new Date()))
}

async function restoreDefaults() {
  if (!(await confirmDialog('Restore the photo defaults?', 'Wait for trigger, lights, beep, quality, size, rotation and the other photo options go back to the QuickIMS defaults.', { confirmText: 'Restore defaults' }))) return
  Object.assign(hwSettings.photo, JSON.parse(JSON.stringify(HW_DEFAULTS.photo)))
}

onMounted(() => (tick = setInterval(() => (now.value = Date.now()), 500)))
onBeforeUnmount(() => {
  alive = false
  clearInterval(tick)
  if (test.running) cancelCapture() // leaving the tab must not leave a photo pending (the sensor is restored by the core)
  dropPhoto()
})
</script>

<template>
  <div>
    <div class="card">
      <div class="card-head"><h2>Photos from the scanner</h2><Icon name="camera-iris" class="muted" /></div>
      <p class="small">
        The scanner can take a photo of a label or a device and QuickIMS attaches it to an item or location
        (<strong>From scanner</strong> under Photos &amp; documents). The User Guide documents only <strong>grayscale</strong>
        (and black-and-white) pictures (p. 220-221), up to 1280 × 1080 pixels (about 1.4 megapixels; take a test photo to see
        what this scanner really sends). Hold the scanner 10-15 cm (4-6 in) from the label (User Guide p. 216).
      </p>
      <p v-if="hwSettings.photo.waitForTrigger" class="small">
        With <strong>Wait for the trigger</strong> on, QuickIMS asks for a photo and the scanner takes it when you
        <strong>aim and pull the trigger</strong>.
      </p>

      <div class="form-grid two">
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.waitForTrigger" type="checkbox" data-testid="photo-wait-trigger" /> Wait for the trigger</label>
          <span class="help">On: aim, then pull the trigger to take the photo. Off: the photo is taken as soon as you click (User Guide p. 217).</span>
        </div>
        <div v-if="hwSettings.photo.waitForTrigger" class="field">
          <label for="photo-timeout">Wait for the trigger at most</label>
          <select id="photo-timeout" v-model.number="hwSettings.photo.timeoutMs" data-testid="photo-timeout">
            <option v-for="t in timeoutOptions" :key="t.value" :value="t.value">{{ t.label }}</option>
          </select>
        </div>
        <div v-else class="field">
          <label for="photo-timeout-now">Wait for the picture at most</label>
          <select id="photo-timeout-now" v-model.number="hwSettings.photo.immediateTimeoutMs" data-testid="photo-timeout-now">
            <option v-for="t in immediateOptions" :key="t.value" :value="t.value">{{ t.label }}</option>
          </select>
          <span class="help">A picture that is still arriving is never cut off at this time.</span>
        </div>
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.lights" type="checkbox" data-testid="photo-lights" /> Scanner lights on</label>
          <span class="help">On is preferred when the scanner is hand-held; off (room light only) for color documents such as ID cards, especially in a stand (User Guide p. 217).</span>
        </div>
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.beep" type="checkbox" data-testid="photo-beep" /> Beep when the photo is taken</label>
        </div>
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.instandOff" type="checkbox" data-testid="photo-instand" /> Turn off the in-stand sensor for the photo</label>
          <span class="help">{{ sensorNote }}</span>
        </div>
        <div class="field">
          <label for="photo-quality">JPEG quality (10-100)</label>
          <input id="photo-quality" type="number" min="10" max="100" step="5" inputmode="numeric" :value="hwSettings.photo.quality" data-testid="photo-quality" @change="setQuality" />
          <span class="help">Higher = sharper but bigger and slower to transfer. Scanner default: 50 (User Guide p. 224).</span>
        </div>
        <div class="field">
          <label for="photo-size">Size</label>
          <select id="photo-size" v-model="hwSettings.photo.size" data-testid="photo-size">
            <option value="full">Full size</option>
            <option value="half">Half (every 2nd pixel, faster)</option>
            <option value="third">Third (every 3rd pixel, fastest)</option>
          </select>
          <span class="help">Smaller photos transfer faster but show less detail (User Guide p. 226).</span>
        </div>
        <div class="field">
          <label for="photo-rotate">Rotate</label>
          <select id="photo-rotate" v-model.number="hwSettings.photo.rotate" data-testid="photo-rotate">
            <option :value="0">As taken</option>
            <option :value="90">90° right</option>
            <option :value="180">180°</option>
            <option :value="270">90° left</option>
          </select>
        </div>
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.autoContrast" type="checkbox" data-testid="photo-contrast" /> Auto contrast</label>
          <span class="help">Stretches the gray levels for more contrast (histogram stretch, User Guide p. 222).</span>
        </div>
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.sharpen" type="checkbox" data-testid="photo-sharpen" /> Sharpen edges</label>
          <span class="help">Edge sharpen 14, the typical value from the User Guide (p. 221). Can add noise.</span>
        </div>
      </div>
      <div class="tiny muted mono" style="overflow-wrap: anywhere" data-testid="photo-command">Command sent to the scanner: {{ command }}</div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Test photo</h2></div>
      <ScannerRestoreNotice :keys="['TRGSSW']" />
      <div v-if="!ready" class="notice warn small" data-testid="photo-not-ready">
        <Icon name="alert" size="sm" />
        <span v-if="hw.status === 'no-reply'">The scanner sends scans but does not answer commands, so it cannot take photos. See the Connection tab.</span>
        <span v-else-if="hw.status === 'checking'">Checking the scanner…</span>
        <span v-else>Connect the scanner (Connection tab) to take a photo.</span>
      </div>
      <div class="btn-row">
        <button class="btn primary" type="button" data-testid="photo-test" :disabled="!ready || test.running" @click="takeTest">
          <Icon :name="test.running ? 'refresh' : 'camera-iris'" size="sm" :class="{ spin: test.running }" /> Take a test photo
        </button>
        <button v-if="test.running" class="btn" type="button" data-testid="photo-cancel" @click="cancelTest">Cancel</button>
        <button v-if="test.photo" class="btn ghost" type="button" data-testid="photo-save" @click="savePhoto"><Icon name="download" size="sm" /> Save photo</button>
        <span class="spacer"></span>
        <button class="btn ghost small" type="button" data-testid="photo-defaults" @click="restoreDefaults"><Icon name="restore" size="sm" /> Restore defaults</button>
      </div>

      <div v-if="test.running" class="notice info mt" aria-live="polite" data-testid="photo-progress">
        <Icon name="camera-iris" size="sm" />
        <span v-if="hw.photo.capturing && hw.photo.arriving">Receiving the picture… {{ photoSizeText(hw.photo.received) }} so far</span>
        <span v-else-if="test.waiting"><strong>Aim the scanner at something and pull the trigger.</strong> Waiting {{ secondsLeft }} s…</span>
        <span v-else>Taking the photo…</span>
      </div>
      <div v-if="test.error" class="notice error mt" data-testid="photo-error"><Icon name="alert-circle" size="sm" />
        <div>
          <div>{{ test.error }}</div>
          <div v-if="test.waiting && test.errorCode === 'timeout'" class="small muted" style="margin-top: 0.25rem">{{ STILL_WAITING }}</div>
        </div>
      </div>
      <div v-if="test.note" class="notice info mt small"><Icon name="information-outline" size="sm" /><span>{{ test.note }}</span></div>

      <div v-if="test.photo" class="mt">
        <div style="background: var(--bg-sunken); border-radius: var(--radius); padding: 0.5rem; display: grid; place-items: center">
          <img :src="test.photo.url" alt="Test photo from the scanner" data-testid="photo-test-image" style="max-height: 360px; border-radius: var(--radius-sm)" />
        </div>
        <dl class="props mt" data-testid="photo-test-info">
          <dt>Format</dt><dd>{{ String(test.photo.format || '').toUpperCase() }}<template v-if="photoColorText(test.photo)"> ({{ photoColorText(test.photo) }})</template></dd>
          <dt>Size</dt><dd>{{ test.photo.width && test.photo.height ? `${test.photo.width} × ${test.photo.height} pixels` : 'unknown' }}</dd>
          <dt>File</dt><dd>{{ photoSizeText(test.photo.bytes) }}</dd>
          <dt>Time</dt><dd>{{ test.photo.ms }} ms<span v-if="test.waiting" class="muted small"> (including the wait for the trigger)</span></dd>
        </dl>
      </div>
    </div>
  </div>
</template>
