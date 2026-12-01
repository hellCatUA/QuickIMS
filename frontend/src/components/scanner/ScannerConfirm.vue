<script setup>
// QuickIMS confirmations (scan accepted / needs attention / rejected) played on the scanner with
// BEL characters ("Beep on BEL", BELBEP, User Guide p. 78) instead of, or as well as, the computer
// speaker. QuickIMS-side settings (this browser) apply right away; the scanner settings it needs
// (BELBEP1, optionally BEPBEP0) are saved on the scanner when the user turns them on.
import { computed, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { FEEDBACK_MODES, applySettings, hw, hwSettings, setFeedbackMode, setOwnGoodReadBeep, testScannerFeedback } from '@/lib/scanner/honeywell'
import { confirmDialog, feedback, toast, toastError } from '@/lib/ui'
import { problemsOf, useDraft } from './scannerPage'

defineProps({
  editable: { type: Boolean, default: false }, // the scanner is ready for commands
})

const sounds = useDraft('sounds')
const EVENTS = [
  { id: 'ok', label: 'Scan accepted', help: 'Success' },
  { id: 'warn', label: 'Needs attention', help: 'Warning' },
  { id: 'error', label: 'Scan rejected', help: 'Error' },
  { id: 'read', label: 'Every scan', help: 'Extra beeps on every code the scanner reads, besides its own good-read beep' },
  { id: 'double', label: 'Already scanned', help: 'Scanned again in the same session' },
]
// "Already scanned" has a pause of its own (feedback.gapsMs.double; 0 = the shared one): a fast trill differs from the
// other patterns in rhythm as well as in count.
const OWN_GAPS = [
  { ms: 0, label: 'Same as the others' },
  { ms: 50, label: 'Fast (50 ms)' },
]
const working = ref(false)
const scannerMode = computed(() => hwSettings.feedback.mode !== 'computer')
const bel = computed(() => hw.values.BELBEP ?? null) // the scanner's active value
const belLab = computed(() => {
  if (hw.caps.bel === true) return { cls: 'ok', text: `Lab: works${hw.caps.belLikeGoodRead === true ? ' (sounds like a scan)' : ''}` }
  if (hw.caps.bel === false) return { cls: 'err', text: 'Lab: no beep' }
  return { cls: '', text: 'Lab: not tested yet' }
})
const ownBeepOff = computed(() => (hw.saved.BEPBEP ?? hw.values.BEPBEP) === '0')
// A code that did not come from the COM scanner gets the computer's read sound in every mode (feedback.js routeFeedback):
// the scanner mode's help names every such source, as docs/scanners.md does (test-honeywell.mjs compares them).
const modeHelp = computed(
  () =>
    ({
      computer: 'QuickIMS plays its confirmations on this computer only.',
      scanner:
        'The scanner beeps for QuickIMS; the computer stays quiet, except for the read sound of a code from anywhere but the COM scanner: the camera, a keyboard-mode scanner, or typed into a scan field (also in workflows and under This device). Without a ready scanner, or while Beep on BEL is off, the computer speaker is used (both while QuickIMS has not read Beep on BEL yet). This device → Feedback → Computer sounds does not change these beeps.',
      both: 'The scanner beeps and the computer plays its sounds. This device → Feedback → Computer sounds applies to the computer only, not to the scanner beeps.',
    })[hwSettings.feedback.mode] || '',
)
const beepsText = (n) => (n === 0 ? 'No beep' : `${n} ${n === 1 ? 'beep' : 'beeps'}`)

async function onMode(mode) {
  working.value = true
  try {
    const r = await setFeedbackMode(mode)
    if (r) {
      const bad = problemsOf(r)
      if (bad) toast(`Could not turn on Beep on BEL - ${bad}`, 'err')
      else toast('Beep on BEL is on (saved on the scanner)', 'ok')
    }
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

async function turnOnBel() {
  working.value = true
  try {
    const r = await applySettings({ BELBEP: '1' })
    sounds.clear(['BELBEP'])
    const bad = problemsOf(r)
    if (bad) toast(`Not saved - ${bad}`, 'err')
    else toast('Beep on BEL is on (saved on the scanner)', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

function setPattern(kind, value) {
  hwSettings.feedback.patterns[kind] = Math.max(0, Math.min(5, Math.round(Number(value)) || 0))
}
const ownGap = (kind) => Math.max(0, Math.round(Number(hwSettings.feedback.gapsMs?.[kind]) || 0))
function setOwnGap(kind, value) {
  const n = Math.round(Number(value))
  hwSettings.feedback.gapsMs = { ...(hwSettings.feedback.gapsMs || {}), [kind]: Number.isFinite(n) && n >= 0 && n <= 1000 ? n : 0 }
}
function setGap(e) {
  const n = Math.round(Number(e.target.value))
  if (Number.isFinite(n) && n >= 50 && n <= 1000) hwSettings.feedback.gapMs = n
  else e.target.value = hwSettings.feedback.gapMs
}

function test(kind) {
  if (scannerMode.value && hw.status === 'ready' && bel.value === '0') {
    toast('Beep on BEL is off on the scanner, so it cannot beep for QuickIMS. Turn it on first.', 'warn')
  }
  // Exactly what QuickIMS does for this event (scanner beeps and/or computer sound, per the mode).
  feedback[kind]()
}

// The event's beeps on the scanner only (its own pause), whatever the computer would play.
async function onScanner(kind) {
  if (bel.value === '0') toast('Beep on BEL is off on the scanner, so it cannot beep for QuickIMS. Turn it on first.', 'warn')
  if (!(await testScannerFeedback(kind))) toast('Not played on the scanner - is it connected and ready?', 'warn')
}

async function onOwnBeep(e) {
  const off = e.target.checked
  e.target.checked = ownBeepOff.value // shown again from the scanner's value once it changed
  if (off) {
    const labWarn =
      hw.caps.belWithGoodReadOff === false
        ? '\n\nWarning: the Lab found that BEL beeps are silent on this scanner while the good-read beep is off, so QuickIMS could not confirm scans on the scanner.'
        : hw.caps.belWithGoodReadOff === true
          ? ''
          : '\n\nWhether BEL beeps still sound with the good-read beep off is not documented - test in Lab ("BEL with the good-read beep off") first.'
    const ok = await confirmDialog(
      'Turn off the scanner\'s own good-read beep?',
      `The scanner then gives no beep on a good read; QuickIMS confirms each scan with BEL beeps instead. Error and menu beeps stay audible. When QuickIMS is not open, good reads are silent.${labWarn}`,
      { confirmText: 'Turn off' },
    )
    if (!ok) return
  }
  working.value = true
  try {
    const r = await setOwnGoodReadBeep(!off)
    sounds.clear(['BEPBEP'])
    const bad = problemsOf(r)
    if (bad) toast(`Not saved - ${bad}`, 'err')
    else toast(off ? 'The scanner\'s good-read beep is off (saved)' : 'The scanner\'s good-read beep is on (saved)', 'ok')
  } catch (err) {
    toastError(err)
  } finally {
    working.value = false
  }
}
</script>

<template>
  <section class="card" data-testid="confirm-card">
    <div class="card-head"><Icon name="bell-ring" /><h2>QuickIMS confirmation on the scanner</h2></div>
    <p class="small muted">
      QuickIMS confirms what happened with a scan: accepted, needs attention or rejected. It can play these confirmations on the
      scanner, as short beeps, instead of or as well as the computer speaker - handy at a workstation without speakers.
    </p>

    <div class="form-grid two">
      <div class="field">
        <label for="hw-confirm-mode">Play confirmations on</label>
        <select id="hw-confirm-mode" data-testid="confirm-mode" :value="hwSettings.feedback.mode" :disabled="working" @change="onMode($event.target.value)">
          <option v-for="m in FEEDBACK_MODES" :key="m.id" :value="m.id">{{ m.label }}</option>
        </select>
        <span class="help">{{ modeHelp }}</span>
      </div>
      <div class="field">
        <span class="label">Beep on BEL (scanner setting)</span>
        <div class="row wrap">
          <span class="chip" :class="bel === '1' ? 'ok' : bel === '0' ? 'warn' : ''" data-testid="confirm-bel-state">
            <Icon :name="bel === '1' ? 'bell-ring' : 'bell-off'" size="sm" /> {{ bel === '1' ? 'On' : bel === '0' ? 'Off' : 'Not read yet' }}
          </span>
          <span class="chip" :class="belLab.cls" data-testid="confirm-bel-lab">{{ belLab.text }}</span>
          <RouterLink v-if="hw.caps.bel == null" class="small" :to="{ query: { tab: 'lab' } }">Run the Lab test</RouterLink>
          <button v-if="editable && bel !== '1'" class="btn small" type="button" data-testid="confirm-bel-on" :disabled="working || hw.busy" @click="turnOnBel">
            Turn on
          </button>
        </div>
        <span class="help">QuickIMS makes the scanner beep by sending BEL characters (User Guide p. 78). Which tone it plays is not documented - test in Lab.</span>
      </div>
    </div>

    <div v-if="scannerMode && editable && bel === '0'" class="notice warn small">
      <Icon name="alert-outline" size="sm" />
      <span>Beep on BEL is off on the scanner, so it cannot beep for QuickIMS. Press "Turn on" above.</span>
    </div>

    <div class="label">Beeps per event</div>
    <p class="help small muted" style="margin: 0 0 0.5rem">
      <template v-if="scannerMode">How many times the scanner beeps. "Test" plays the event the way QuickIMS will; "On scanner" plays its beeps on the scanner only.</template>
      <template v-else>Used when the scanner plays the confirmations (choose a scanner mode above). "Test" plays the event the way QuickIMS does now.</template>
    </p>
    <div class="form-grid two">
      <div v-for="ev in EVENTS" :key="ev.id" class="field">
        <label :for="`hw-confirm-pattern-${ev.id}`">{{ ev.label }} <span class="muted tiny">({{ ev.help }})</span></label>
        <div class="input-group">
          <select
            :id="`hw-confirm-pattern-${ev.id}`"
            :data-testid="`confirm-pattern-${ev.id}`"
            :value="hwSettings.feedback.patterns[ev.id]"
            @change="setPattern(ev.id, $event.target.value)"
          >
            <option v-for="n in [0, 1, 2, 3, 4, 5]" :key="n" :value="n">{{ beepsText(n) }}</option>
          </select>
          <button class="btn small" type="button" :data-testid="`confirm-test-${ev.id}`" :title="`Test: ${ev.label}`" @click="test(ev.id)">
            <Icon name="play" size="sm" /> Test
          </button>
          <button
            v-if="scannerMode"
            class="btn small"
            type="button"
            :data-testid="`confirm-scanner-${ev.id}`"
            :title="`${ev.label}: the beeps on the scanner only`"
            :disabled="!editable || !hwSettings.feedback.patterns[ev.id]"
            @click="onScanner(ev.id)"
          >
            <Icon name="barcode-scan" size="sm" /> On scanner
          </button>
        </div>
        <div v-if="ev.id === 'double'" class="input-group own-gap">
          <label :for="`hw-confirm-gap-${ev.id}`" class="small">Pause</label>
          <select :id="`hw-confirm-gap-${ev.id}`" :data-testid="`confirm-gap-${ev.id}`" :value="ownGap(ev.id)" @change="setOwnGap(ev.id, $event.target.value)">
            <option v-for="g in OWN_GAPS" :key="g.ms" :value="g.ms">{{ g.label }}</option>
            <option v-if="!OWN_GAPS.some((g) => g.ms === ownGap(ev.id))" :value="ownGap(ev.id)">{{ ownGap(ev.id) }} ms</option>
          </select>
        </div>
      </div>
    </div>

    <div class="form-grid two">
      <div class="field">
        <label for="hw-confirm-gap">Pause between beeps (ms)</label>
        <input id="hw-confirm-gap" data-testid="confirm-gap" type="number" min="50" max="1000" step="10" :value="hwSettings.feedback.gapMs" @change="setGap" />
      </div>
    </div>

    <label class="check">
      <input type="checkbox" data-testid="confirm-own-beep-off" :checked="ownBeepOff" :disabled="!editable || working || hw.busy" @change="onOwnBeep" />
      Turn off the scanner's own good-read beep (QuickIMS confirms instead)
    </label>
    <div class="help small muted" style="margin-top: 0.3rem">
      Saved on the scanner (BEPBEP0). Error and menu beeps stay audible; when QuickIMS is not open, good reads are silent.
      <template v-if="hw.caps.belWithGoodReadOff === true"> Lab: BEL beeps still sound with the good-read beep off.</template>
      <strong v-else-if="hw.caps.belWithGoodReadOff === false" style="color: var(--danger)"> Lab: BEL beeps are silent while the good-read beep is off - keep it on.</strong>
      <template v-else> Whether BEL beeps still sound then is not documented - run the Lab test "BEL with the good-read beep off" first.</template>
    </div>
  </section>
</template>

<style scoped>
.own-gap { margin-top: 0.4rem; align-items: center; }
.own-gap label { margin: 0; font-weight: 500; }
</style>
