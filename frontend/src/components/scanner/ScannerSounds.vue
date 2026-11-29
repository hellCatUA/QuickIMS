<script setup>
// Sounds tab of the scanner settings page: volume, scan (good-read) sound, error sound, other
// sounds, approximate previews on the computer, tests on the scanner and QuickIMS confirmations.
// Every change is a draft (scannerPage.js) until "Save to scanner". "Test on the scanner" puts the
// draft on the scanner temporarily ('!'); closing the test, Discard or leaving the page puts the
// scanner's previous values back.
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import SettingControl from './SettingControl.vue'
import ScannerConfirm from './ScannerConfirm.vue'
import ScannerRestoreNotice from './ScannerRestoreNotice.vue'
import ScannerSaveBar from './ScannerSaveBar.vue'
import ScannerTestPanel from './ScannerTestPanel.vue'
import {
  BY_KEY,
  ERROR_PRESETS,
  GOOD_PRESETS,
  applySettings,
  beginErrorToneTest,
  defaultsOf,
  hw,
  hwSettings,
  matchPreset,
  presetById,
  previewValues,
  valueLabel,
} from '@/lib/scanner/honeywell'
import { confirmDialog, toast, toastError } from '@/lib/ui'
import { errorSoundText, goodSoundText, problemsOf, useDraft, useScannerKeys } from './scannerPage'

// Shown on this tab (BELBEP is handled by the confirmation section).
const SOUND_KEYS = ['BEPLVL', 'BEPBEP', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED', 'BEPFQ2', 'BEPERR', 'BEPPWR', 'BEPTRG']
const GOOD_TEST_KEYS = ['BEPLVL', 'BEPBEP', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED']
const ERROR_TEST_KEYS = ['BEPLVL', 'BEPFQ2', 'BEPERR']
const ERROR_TEST_MS = 20000 // beginErrorToneTest() restores the data formatter after 20 s

const d = useDraft('sounds')
useScannerKeys([...SOUND_KEYS, 'BELBEP'])
const working = ref(false)

const ready = computed(() => hw.status === 'ready')
const editable = computed(() => ready.value && !d.busy)
const canSend = computed(() => ready.value && !hw.busy && !d.busy && !working.value)
const notReady = computed(
  () =>
    ({
      disconnected: 'Connect the scanner (above) to read and change its sounds. Previews on this computer work without it.',
      checking: 'Checking the connection to the scanner…',
      'no-reply': 'The scanner does not answer commands, so its sounds cannot be read or changed. See the Connection tab.',
      error: 'The connection to the scanner has a problem. See the Connection tab.',
    })[hw.status] || '',
)

const setting = (key, extra = {}) => {
  const e = BY_KEY[key]
  return hw.unsupported[key] ? { ...e, ...extra, help: 'This scanner does not know this setting (it answered ENQ).' } : { ...e, ...extra }
}
const off = (key) => !editable.value || !!hw.unsupported[key]

// Draft values (what the user is choosing) and the scanner's saved values.
const eff = computed(() => Object.fromEntries(SOUND_KEYS.map((k) => [k, d.get(k)])))
const onScanner = computed(() => Object.fromEntries(SOUND_KEYS.map((k) => [k, d.committed(k)])))

// ---- scan sound ------------------------------------------------------------------------------
const showCustom = ref(false)
const goodNow = computed(() => matchPreset(eff.value, GOOD_PRESETS)) // id | 'custom' | null (not read)
const goodSaved = computed(() => matchPreset(onScanner.value, GOOD_PRESETS))
const goodSelected = computed(() => (showCustom.value ? 'custom' : goodNow.value))
const customOpen = computed(() => showCustom.value || goodNow.value === 'custom')
const title = (p) => p.label.split(' — ')[0]
const tagline = (p) => p.label.split(' — ')[1] || ''

function pickGood(p) {
  showCustom.value = false
  d.setMany(p.values)
}
function pickCustom() {
  showCustom.value = true
  if (eff.value.BEPBEP === '0') d.set('BEPBEP', '1') // a custom sound is a beep
}
function setGood(key, value) {
  d.set(key, value)
  if (eff.value.BEPBEP === '0') d.set('BEPBEP', '1')
}
const customPitchNote = computed(() => {
  if (hw.caps.customPitch === true) return `The Lab found that this scanner accepts other pitches${hw.caps.pitchRange ? ` (it reports ${hw.caps.pitchRange})` : ''}.`
  if (hw.caps.customPitch === false) return 'The Lab found that this scanner accepts only these three pitches.'
  return ''
})
const customErrorPitchNote = computed(() => {
  if (hw.caps.customErrorPitch === true) return `The Lab found that this scanner accepts other error pitches${hw.caps.errorPitchRange ? ` (it reports ${hw.caps.errorPitchRange})` : ''}.`
  if (hw.caps.customErrorPitch === false) return 'The Lab found that this scanner accepts only these three error pitches.'
  return ''
})

// ---- error sound -------------------------------------------------------------------------------
const errorNow = computed(() => matchPreset(eff.value, ERROR_PRESETS))
const errorSaved = computed(() => matchPreset(onScanner.value, ERROR_PRESETS))
const pickError = (p) => d.setMany(p.values)

// ---- previews (computer, approximate) -----------------------------------------------------------
function preview(values, kind) {
  const v = { ...eff.value, ...values }
  if (previewValues(v, kind)) return
  if (kind === 'good' && String(v.BEPBEP) === '0') toast(String(v.BEPLED) === '0' ? 'No beep and no light - this gives no good-read sound or light' : 'Light only - this sound has no beep')
  else if (String(v.BEPLVL) === '0') toast('The volume is Off')
  else toast('This browser cannot play sounds', 'warn')
}

// ---- tests on the scanner -------------------------------------------------------------------------
const panel = ref(null) // { kind, round, endsAt }
const errorTone = shallowRef(null) // the running error-sound test (lab.js; reactive state)

function reportTry(r) {
  if (['timeout', 'disconnected', 'error', 'cancelled'].includes(r.status)) {
    toast(`The sound could not be put on the scanner - ${problemsOf(r) || r.status}`, 'err')
    return false
  }
  const bad = problemsOf(r)
  if (bad) toast(`Not accepted by the scanner - ${bad}`, 'warn')
  if (r.skipped?.length) toast(`Not tried (the current value could not be read): ${r.skipped.map((k) => BY_KEY[k]?.label || k).join(', ')}`, 'warn')
  return true
}

async function startTest(kind) {
  if (!canSend.value) return
  working.value = true
  try {
    const r = await d.tryKeys(kind === 'error' ? ERROR_TEST_KEYS : GOOD_TEST_KEYS)
    if (!reportTry(r)) {
      await d.restore()
      return
    }
    if (kind === 'error') {
      try {
        errorTone.value = await beginErrorToneTest({ autoRestoreMs: ERROR_TEST_MS })
      } catch (e) {
        await d.restore()
        toastError(e)
        return
      }
    }
    panel.value = { kind, round: 1, endsAt: kind === 'error' ? Date.now() + ERROR_TEST_MS : 0 }
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

async function pickInPanel(id) {
  const kind = panel.value?.kind
  if (!kind) return
  const p = presetById(kind === 'error' ? ERROR_PRESETS : GOOD_PRESETS, id)
  if (!p) return
  if (kind === 'error') pickError(p)
  else pickGood(p)
  working.value = true
  try {
    reportTry(await d.tryKeys(kind === 'error' ? ERROR_TEST_KEYS : GOOD_TEST_KEYS))
    if (kind === 'error' && panel.value && panel.value.endsAt <= Date.now()) {
      // the error-sound mode has ended: start it again for the new sound
      await errorTone.value?.restore()
      errorTone.value = await beginErrorToneTest({ autoRestoreMs: ERROR_TEST_MS })
      panel.value.endsAt = Date.now() + ERROR_TEST_MS
    }
    if (panel.value) panel.value.round++
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

async function restartError() {
  working.value = true
  try {
    await errorTone.value?.restore()
    errorTone.value = await beginErrorToneTest({ autoRestoreMs: ERROR_TEST_MS })
    if (panel.value) Object.assign(panel.value, { endsAt: Date.now() + ERROR_TEST_MS, round: panel.value.round + 1 })
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

// The scanner did not confirm the end of the error-sound test: try again now.
async function retryErrorRestore() {
  working.value = true
  try {
    const r = await errorTone.value?.restore()
    if (r && r.status !== 'ack') toast(`The scanner did not answer (${r.status}). Unplug it and plug it in again to end the test.`, 'warn')
  } finally {
    working.value = false
  }
}

// Close the test: the error-sound mode always ends; tried values go back unless saved. A restore the scanner does
// not confirm is reported (toast) and stays on this tab (ScannerRestoreNotice) until it is done.
async function closePanel() {
  const tone = errorTone.value
  errorTone.value = null
  panel.value = null
  const results = await Promise.all([tone ? tone.restore() : null, d.restore()])
  const back = results[1]
  // Unplugged: the scanner lost power, so its temporary values are gone anyway.
  if (back && back.status !== 'ack' && hw.status !== 'disconnected') {
    toast(`Could not put the scanner's previous sound back - ${problemsOf(back) || back.status}`, 'err')
  }
}

// "Keep": save the sound under test (other unsaved sound changes stay a draft). What is on the
// scanner for the tested keys is what the user wants now, so those tries are not undone.
async function keep() {
  const keys = panel.value?.kind === 'error' ? ERROR_TEST_KEYS : GOOD_TEST_KEYS
  working.value = true
  try {
    if (!(await saveDraft(keys))) return
    d.forgetTried(keys)
    await closePanel()
  } finally {
    working.value = false
  }
}

watch(
  () => hw.status,
  (s) => {
    if (panel.value && s !== 'ready') {
      closePanel()
      toast(s === 'disconnected' ? 'The scanner was disconnected - the test ended' : 'The scanner stopped answering - the test ended', 'warn')
    }
  },
)
onBeforeUnmount(() => {
  if (panel.value || errorTone.value) closePanel()
})

// ---- save / discard / defaults ----------------------------------------------------------------------
// Save the draft (or only its `keys`) to the scanner. -> true when everything was accepted
async function saveDraft(keys = null) {
  const changes = Object.fromEntries(Object.entries(d.changes).filter(([k]) => !keys || keys.includes(k)))
  if (!Object.keys(changes).length) {
    toast('Already saved on the scanner')
    return true
  }
  try {
    const r = await d.saveChanges(changes, { undoOtherTries: !keys })
    const bad = problemsOf(r)
    if (bad) {
      toast(`Not saved - ${bad}`, 'err')
      return false
    }
    toast('Saved to the scanner', 'ok')
    showCustom.value = false
    return true
  } catch (e) {
    toastError(e)
    return false
  }
}

async function discard() {
  showCustom.value = false
  const r = await d.discard()
  if (r.status !== 'ack') toast(`Could not put the scanner's previous sound back - ${problemsOf(r) || r.status}`, 'err')
}

const defaultsText = computed(() =>
  ['BEPLVL', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED', 'BEPFQ2', 'BEPERR', 'BEPPWR', 'BEPTRG']
    .map((k) => `${BY_KEY[k].label}: ${valueLabel(k, BY_KEY[k].default)}`)
    .join('\n'),
)
async function restoreDefaults() {
  const ok = await confirmDialog(
    'Restore the Honeywell default sounds?',
    `Saved on the scanner right away:\nGood-read beep: On\n${defaultsText.value}\n\nBeep on BEL (QuickIMS confirmations) is not changed.`,
    { confirmText: 'Restore defaults' },
  )
  if (!ok) return
  working.value = true
  try {
    const r = await applySettings(defaultsOf(SOUND_KEYS))
    d.clear(SOUND_KEYS)
    showCustom.value = false
    const bad = problemsOf(r)
    if (bad) toast(`Not everything was restored - ${bad}`, 'err')
    else toast('Honeywell default sounds restored', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    working.value = false
  }
}

const panelSummary = computed(() => {
  if (!panel.value) return ''
  const vol = `volume ${valueLabel('BEPLVL', eff.value.BEPLVL)}`
  // The guide names the volume for the good-read beep only (p. 79); it is part of the test in case it applies
  if (panel.value.kind === 'error') return `${errorSoundText(eff.value)} · good-read volume ${valueLabel('BEPLVL', eff.value.BEPLVL)} (its effect on the error sound is not documented)`
  const name = goodNow.value && goodNow.value !== 'custom' ? `${title(presetById(GOOD_PRESETS, goodNow.value))} · ` : ''
  return `${name}${goodSoundText(eff.value)} · ${vol}`
})
</script>

<template>
  <div>
    <div v-if="notReady" class="notice info"><Icon name="information-outline" size="sm" /><span>{{ notReady }}</span></div>
    <ScannerRestoreNotice :keys="['DFM_EN', 'DFMDEC']" />

    <div class="row wrap top mb">
      <p class="small muted mb0" style="flex: 1 1 18rem">
        Changes stay a draft until you press <strong>Save to scanner</strong>. <strong>Preview</strong> plays an approximate version on this
        computer; <strong>Test on the scanner</strong> puts it on the scanner for real, temporarily (until it is switched off).
      </p>
      <button class="btn small ghost" type="button" data-testid="sounds-defaults" :disabled="!canSend" @click="restoreDefaults">
        <Icon name="restore" size="sm" /> Restore Honeywell defaults
      </button>
    </div>

    <!-- 1. Volume -->
    <section class="card">
      <div class="card-head"><Icon name="volume-high" /><h2>Volume</h2></div>
      <SettingControl
        :setting="setting('BEPLVL', { label: 'Good-read beep volume' })"
        testid="sound-volume"
        :model-value="d.get('BEPLVL')"
        :disabled="off('BEPLVL')"
        @update:model-value="(v) => d.set('BEPLVL', v)"
      />
    </section>

    <!-- 2. Scan sound -->
    <section class="card" data-testid="good-section">
      <div class="card-head">
        <Icon name="music-note" />
        <h2>Scan sound</h2>
        <span class="small muted" data-testid="good-summary">{{ goodSoundText(eff) }}</span>
      </div>
      <p class="small muted">The beep after a good read. Pick a sound, preview it here, then test it on the scanner.</p>
      <div class="tiles sound-tiles" role="group" aria-label="Scan sound">
        <div v-for="p in GOOD_PRESETS" :key="p.id" class="tile sound-tile" :class="{ on: goodSelected === p.id }">
          <button type="button" class="tile-main" :data-testid="`good-preset-${p.id}`" :aria-pressed="goodSelected === p.id" :disabled="off('BEPBEP')" @click="pickGood(p)">
            <span class="tile-title">{{ title(p) }}</span>
            <span v-if="tagline(p)" class="tile-tag"><Icon name="star" size="sm" /> {{ tagline(p) }}</span>
            <span class="tile-sub">{{ goodSoundText(goodSelected === p.id ? { ...p.values, BEPLED: eff.BEPLED } : p.values) }}</span>
            <span v-if="goodSaved === p.id" class="chip ok tiny">On the scanner</span>
          </button>
          <button type="button" class="btn ghost small icon-only tile-play" :data-testid="`good-preview-${p.id}`" :title="`Preview ${title(p)} on this computer (approximate)`" @click="preview(p.values, 'good')">
            <Icon name="play-circle" size="sm" />
          </button>
        </div>
        <div class="tile sound-tile" :class="{ on: goodSelected === 'custom' }">
          <button type="button" class="tile-main" data-testid="good-preset-custom" :aria-pressed="goodSelected === 'custom'" :disabled="off('BEPFQ1')" @click="pickCustom">
            <span class="tile-title">Custom</span>
            <span class="tile-sub">{{ goodNow === 'custom' ? goodSoundText(eff) : 'Your own pitch, length and number of beeps' }}</span>
            <span v-if="goodSaved === 'custom'" class="chip ok tiny">On the scanner</span>
          </button>
        </div>
      </div>
      <p v-if="goodSelected === 'double' || goodNow === 'double'" class="tiny muted" style="margin: 0.5rem 0 0">{{ presetById(GOOD_PRESETS, 'double').help }}</p>

      <div v-if="customOpen" class="custom-box" data-testid="good-custom">
        <div class="form-grid two">
          <SettingControl
            :setting="setting('BEPFQ1')"
            testid="good-custom-pitch"
            :allow-custom="hw.caps.customPitch !== false"
            :model-value="d.get('BEPFQ1')"
            :disabled="off('BEPFQ1')"
            @update:model-value="(v) => setGood('BEPFQ1', v)"
          />
          <div>
            <SettingControl :setting="setting('BEPBIP')" testid="good-custom-length" :model-value="d.get('BEPBIP')" :disabled="off('BEPBIP')" @update:model-value="(v) => setGood('BEPBIP', v)" />
            <SettingControl :setting="setting('BEPRPT')" testid="good-custom-count" :model-value="d.get('BEPRPT')" :disabled="off('BEPRPT')" @update:model-value="(v) => setGood('BEPRPT', v)" />
          </div>
        </div>
        <p class="tiny muted mb0">
          <template v-if="customPitchNote">{{ customPitchNote }}</template>
          <template v-else>
            Pitches other than 1600, 2700 and 4200 Hz are not documented - run the Lab test
            <RouterLink :to="{ query: { tab: 'lab' } }">"Custom beep pitch"</RouterLink> to check your scanner.
          </template>
        </p>
      </div>

      <SettingControl :setting="setting('BEPLED')" testid="good-light" :model-value="d.get('BEPLED')" :disabled="off('BEPLED')" @update:model-value="(v) => d.set('BEPLED', v)" />

      <div class="btn-row">
        <button class="btn small" type="button" data-testid="good-preview" @click="preview({}, 'good')"><Icon name="play" size="sm" /> Preview</button>
        <span class="tiny muted">approximate preview on this computer</span>
        <span class="spacer" />
        <button class="btn small primary" type="button" data-testid="good-test" :disabled="!canSend" @click="startTest('good')">
          <Icon name="barcode-scan" size="sm" /> Test on the scanner
        </button>
      </div>
    </section>

    <!-- 3. Error sound -->
    <section class="card" data-testid="error-section">
      <div class="card-head">
        <Icon name="alert-circle" />
        <h2>Error sound</h2>
        <span class="small muted" data-testid="error-summary">{{ errorSoundText(eff) }}<template v-if="errorNow === 'custom'"> · custom</template></span>
      </div>
      <p class="small muted">The sound for a bad read or an error (for example a code the scanner rejects).</p>
      <div class="tiles sound-tiles" role="group" aria-label="Error sound">
        <div v-for="p in ERROR_PRESETS" :key="p.id" class="tile sound-tile" :class="{ on: errorNow === p.id }">
          <button type="button" class="tile-main" :data-testid="`error-preset-${p.id}`" :aria-pressed="errorNow === p.id" :disabled="off('BEPFQ2')" @click="pickError(p)">
            <span class="tile-title">{{ p.label }}</span>
            <span class="tile-sub">{{ errorSoundText(p.values) }}</span>
            <span v-if="errorSaved === p.id" class="chip ok tiny">On the scanner</span>
          </button>
          <button type="button" class="btn ghost small icon-only tile-play" :data-testid="`error-preview-${p.id}`" :title="`Preview ${p.label} on this computer (approximate)`" @click="preview(p.values, 'error')">
            <Icon name="play-circle" size="sm" />
          </button>
        </div>
      </div>
      <div class="form-grid two mt">
        <SettingControl
          :setting="setting('BEPFQ2')"
          testid="error-custom-pitch"
          :allow-custom="hw.caps.customErrorPitch !== false"
          :model-value="d.get('BEPFQ2')"
          :disabled="off('BEPFQ2')"
          @update:model-value="(v) => d.set('BEPFQ2', v)"
        />
        <SettingControl :setting="setting('BEPERR')" testid="error-custom-count" :model-value="d.get('BEPERR')" :disabled="off('BEPERR')" @update:model-value="(v) => d.set('BEPERR', v)" />
      </div>
      <p v-if="customErrorPitchNote" class="tiny muted">{{ customErrorPitchNote }}</p>

      <div class="btn-row">
        <button class="btn small" type="button" data-testid="error-preview" @click="preview({}, 'error')"><Icon name="play" size="sm" /> Preview</button>
        <span class="tiny muted">approximate preview on this computer</span>
        <span class="spacer" />
        <span class="chip warn tiny"><Icon name="flask" size="sm" /> experimental</span>
        <button class="btn small primary" type="button" data-testid="error-test" :disabled="!canSend" @click="startTest('error')">
          <Icon name="barcode-scan" size="sm" /> Test on the scanner
        </button>
      </div>
      <p v-if="hw.caps.errorToneTest === false" class="tiny" style="color: var(--warning); margin: 0.4rem 0 0">
        The Lab found that this test gives no error sound on your scanner.
      </p>
    </section>

    <!-- 4. Other sounds -->
    <section class="card">
      <div class="card-head"><Icon name="bell" /><h2>Other sounds</h2></div>
      <div class="form-grid three">
        <SettingControl :setting="setting('BEPPWR')" testid="sound-powerup" :model-value="d.get('BEPPWR')" :disabled="off('BEPPWR')" @update:model-value="(v) => d.set('BEPPWR', v)" />
        <SettingControl :setting="setting('BEPTRG')" testid="sound-trigger-click" :model-value="d.get('BEPTRG')" :disabled="off('BEPTRG')" @update:model-value="(v) => d.set('BEPTRG', v)" />
        <div class="field">
          <label class="check"><input v-model="hwSettings.photo.beep" type="checkbox" data-testid="sound-photo-beep" /> Beep when a photo is taken</label>
          <span class="help">A QuickIMS photo setting (this browser), applied right away: the scanner beeps when it captures a photo for QuickIMS (User Guide p. 217).</span>
        </div>
      </div>
    </section>

    <!-- 6. QuickIMS confirmation on the scanner -->
    <ScannerConfirm :editable="ready" />

    <ScannerSaveBar :draft="d" :keys="SOUND_KEYS" prefix="sounds" :disabled="!canSend" @save="saveDraft" @discard="discard" />

    <ScannerTestPanel
      v-if="panel"
      :kind="panel.kind"
      :presets="panel.kind === 'error' ? ERROR_PRESETS : GOOD_PRESETS"
      :current="panel.kind === 'error' ? errorNow : goodNow"
      :summary="panelSummary"
      :busy="working || d.busy"
      :ends-at="panel.endsAt"
      :restore-state="panel.kind === 'error' ? errorTone?.state || '' : ''"
      :round="panel.round"
      @keep="keep"
      @pick="pickInPanel"
      @restart="restartError"
      @retry-restore="retryErrorRestore"
      @close="closePanel"
    />
  </div>
</template>

<style scoped>
.sound-tiles { margin-top: 0.25rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, 145px), 1fr)); }
@media (min-width: 720px) { .sound-tiles { grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); } }
.sound-tile { position: relative; padding: 0; gap: 0; min-height: 0; }
.sound-tile.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent), var(--shadow); background: var(--accent-soft); }
.tile-main {
  display: flex; flex-direction: column; align-items: flex-start; gap: 0.3rem; width: 100%; min-height: 96px;
  padding: 0.75rem 2.4rem 0.75rem 0.85rem; border: 0; border-radius: inherit; background: none; color: inherit;
  font: inherit; text-align: left; cursor: pointer;
}
.tile-main:disabled { cursor: not-allowed; opacity: 0.6; }
.tile-play { position: absolute; top: 0.3rem; right: 0.3rem; }
.tile-tag { display: inline-flex; align-items: center; gap: 0.2rem; font-size: 0.78rem; font-weight: 600; color: var(--accent); }
.custom-box { margin-top: 0.75rem; padding: 0.75rem 0.85rem 0.25rem; border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); margin-bottom: 0.75rem; }
.custom-box p { margin-bottom: 0.6rem; }
</style>
