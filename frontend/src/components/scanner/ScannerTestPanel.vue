<script setup>
// "Test on the scanner": the sound under test is on the scanner (temporarily, '!'). The user scans
// the on-screen code (content QIMS-SOUND-TEST) and tells whether it sounded right. While the panel
// is open it captures every scan, so scans do not open other pages.
// The parent applies and restores the values; this panel only shows the steps and emits:
// keep (save to scanner), pick(presetId) (try another), restart and retry-restore (error test only), close.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { onScan } from '@/lib/scanner/bus'
import { visibleText } from './scannerPage'

const props = defineProps({
  kind: { type: String, default: 'good' }, // 'good' | 'error'
  presets: { type: Array, default: () => [] }, // presets to try instead ({ id, label })
  current: { type: String, default: null }, // preset id of the sound under test ('custom' / null)
  summary: { type: String, default: '' }, // the sound under test, e.g. '2 beeps · 2700 Hz · normal'
  busy: { type: Boolean, default: false },
  endsAt: { type: Number, default: 0 }, // error test: when the scanner leaves the error-sound mode
  // error test: 'active' | 'restoring' | 'restored' | 'failed' (the scanner did not confirm the end of the test)
  restoreState: { type: String, default: '' },
  round: { type: Number, default: 0 }, // changes whenever another sound was put on the scanner
})
const emit = defineEmits(['keep', 'pick', 'restart', 'retry-restore', 'close'])

const scans = ref([])
const picking = ref(false)
const now = ref(Date.now())
let off = null
let timer = null
onMounted(() => {
  off = onScan(({ value }) => scans.value.unshift(value), { allowRepeat: true })
  timer = setInterval(() => (now.value = Date.now()), 250)
})
onBeforeUnmount(() => {
  off?.()
  clearInterval(timer)
})
watch(
  () => props.round,
  () => {
    scans.value = []
    picking.value = false
  },
)

const isError = computed(() => props.kind === 'error')
const secondsLeft = computed(() => Math.max(0, Math.ceil((props.endsAt - now.value) / 1000)))
const expired = computed(() => isError.value && props.endsAt > 0 && secondsLeft.value === 0)
// "back to normal" only once the scanner confirmed the end of the test
const ended = computed(() => expired.value && props.restoreState === 'restored')
const notUndone = computed(() => isError.value && props.restoreState === 'failed')
const scanned = computed(() => scans.value.length > 0)
// Good read: ask after the scan. Error test: a rejected scan is not sent, so ask right away.
const asking = computed(() => !picking.value && (isError.value || scanned.value))
const title = computed(() => (isError.value ? 'Test the error sound on the scanner' : 'Test the scan sound on the scanner'))
const shortLabel = (p) => p.label.split(' — ')[0]
</script>

<template>
  <Modal :title="title" @close="emit('close')">
    <div data-testid="test-panel" :data-kind="kind">
      <div v-if="isError" class="notice warn small">
        <Icon name="flask" size="sm" />
        <span>
          <strong>Experimental.</strong> For a short time the scanner treats every scan as not matching a required data format
          (User Guide p. 145): it plays the error sound and sends nothing. Using this to test the sound is not documented - the Lab
          test "Error sound test" checks whether it works on your scanner.
        </span>
      </div>

      <div class="test-layout">
        <div class="test-code-box">
          <img src="/scanner-test-code.svg" alt="Test code (QR code with the text QIMS-SOUND-TEST)" data-testid="test-code" width="200" height="200" />
        </div>
        <div class="col" style="min-width: 0">
          <div class="small"><span class="muted">On the scanner now:</span> <strong data-testid="test-sound">{{ summary || 'the current sound' }}</strong></div>
          <p class="mb0"><strong>Scan this code with the scanner.</strong> <span class="small muted">Any other barcode works too.</span></p>

          <div v-if="busy" class="small muted" data-testid="test-status"><Icon name="sync" size="sm" class="spin" /> Putting the sound on the scanner…</div>
          <template v-else-if="!isError">
            <div v-if="!scanned" class="small muted" data-testid="test-status"><Icon name="barcode-scan" size="sm" /> Waiting for a scan…</div>
            <div v-else class="small" data-testid="test-status">
              <span class="chip ok"><Icon name="check" size="sm" /> Scanned</span>
              <span class="mono" style="overflow-wrap: anywhere; margin-left: 0.4rem">{{ visibleText(scans[0]) }}</span>
            </div>
          </template>
          <template v-else>
            <div v-if="!expired" class="small" data-testid="test-status">
              <span class="chip warn"><Icon name="timer-outline" size="sm" /> {{ secondsLeft }} s</span>
              Scans are rejected with the error sound during this time.
            </div>
            <div v-else-if="notUndone" class="notice warn small mb0" data-testid="test-status">
              <Icon name="alert-outline" size="sm" />
              <div>
                <strong>Not ended:</strong> the scanner did not confirm the end of the test, so it may still reject every scan with
                the error sound. QuickIMS keeps trying; unplugging the scanner and plugging it in again also ends it.
                <div class="btn-row" style="margin-top: 0.4rem">
                  <button class="btn small" type="button" data-testid="test-retry-restore" :disabled="busy" @click="emit('retry-restore')"><Icon name="refresh" size="sm" /> Try again now</button>
                </div>
              </div>
            </div>
            <div v-else-if="ended" class="small" data-testid="test-status">
              <span class="chip">Ended</span> The scanner is back to normal.
              <button class="btn small" type="button" data-testid="test-restart" :disabled="busy" @click="emit('restart')"><Icon name="refresh" size="sm" /> Start again</button>
            </div>
            <div v-else class="small muted" data-testid="test-status"><Icon name="sync" size="sm" class="spin" /> Ending the test…</div>
            <div v-if="scanned" class="notice info small mb0" data-testid="test-leak">
              <Icon name="information-outline" size="sm" />
              <span>
                The scanner sent the code (<span class="mono">{{ visibleText(scans[0]) }}</span>), so it did not reject it and played no error
                sound{{ expired ? ' - the test time had run out' : '' }}. This way of testing may not work on this scanner (not documented - test in Lab).
              </span>
            </div>
          </template>

          <p v-if="asking" class="mb0" data-testid="test-question">
            <strong>Did it sound right?</strong>
            <span v-if="isError" class="small muted"> You should hear the error sound, and the code is not sent.</span>
          </p>
        </div>
      </div>

      <div v-if="picking" class="mt">
        <div class="label mb0">Try another sound</div>
        <div class="btn-row" style="margin-top: 0.4rem">
          <button
            v-for="p in presets"
            :key="p.id"
            type="button"
            class="btn small"
            :class="{ primary: current === p.id }"
            :data-testid="`test-pick-${p.id}`"
            :disabled="busy"
            @click="emit('pick', p.id)"
          >{{ shortLabel(p) }}</button>
        </div>
        <p class="tiny muted mb0" style="margin-top: 0.4rem">For your own pitch, length or number of beeps close this test and use "Custom".</p>
      </div>
    </div>

    <template #footer>
      <button class="btn" type="button" data-testid="test-close" @click="emit('close')">Close</button>
      <button v-if="!picking" class="btn" type="button" data-testid="test-retry" :disabled="busy" @click="picking = true"><Icon name="swap-horizontal" size="sm" /> Try another</button>
      <button v-if="asking" class="btn primary" type="button" data-testid="test-keep" :disabled="busy" @click="emit('keep')"><Icon name="check" size="sm" /> Keep (save to scanner)</button>
    </template>
  </Modal>
</template>

<style scoped>
.test-layout { display: flex; flex-direction: column; gap: 0.75rem; align-items: stretch; }
.test-code-box { background: #fff; border-radius: var(--radius-sm); padding: 0.5rem; border: 1px solid var(--border); align-self: center; }
.test-code-box img { display: block; width: 200px; height: 200px; image-rendering: pixelated; }
</style>
