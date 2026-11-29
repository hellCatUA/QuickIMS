<script setup>
// Text input that understands keyboard-mode scanners.
// - A fast burst of keys ending with Enter is a scan: the field gets the scanned text
//   (rebuilt from physical key positions, so a Ukrainian/Russian layout does not garble it)
//   and emits "scan".
// - code-mode: every key is mapped to the US layout (for serial numbers, codes, MACs).
// - Optional camera button scans into the field.
// - Honeywell scanner in USB Serial mode and ready: a button triggers a scan from QuickIMS; the
//   code it reads goes into this field (like the camera button), or to the normal scan handling
//   with :trigger-into-field="false".
// The "scan" event passes the code and where it came from: 'keyboard', 'camera' or 'serial' (the bus names).
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import CameraScanner from './CameraScanner.vue'
import { onScan } from '@/lib/scanner/bus'
import { hw, hwSettings, trigger } from '@/lib/scanner/honeywell'
import { charFromEvent } from '@/lib/scanner/keymap'
import { scanSettings } from '@/lib/scanner/settings'
import { looksLikeScan } from '@/lib/scanner/wedge'
import { toast } from '@/lib/ui'

const model = defineModel({ type: String, default: '' })
const props = defineProps({
  placeholder: { type: String, default: '' },
  codeMode: { type: Boolean, default: false },
  replaceOnScan: { type: Boolean, default: true },
  camera: { type: Boolean, default: true },
  autofocus: { type: Boolean, default: false },
  clearable: { type: Boolean, default: false },
  invalid: { type: Boolean, default: false },
  type: { type: String, default: 'text' },
  inputmode: { type: String, default: undefined },
  id: { type: String, default: undefined },
  triggerIntoField: { type: Boolean, default: true },
})
const emit = defineEmits(['scan', 'enter'])
const el = ref(null)
const showCamera = ref(false)

let burst = []
let before = { value: '', start: 0, end: 0 }

function onKeyDown(e) {
  if (e.key === 'Enter') {
    const fresh = burst.length && e.timeStamp - burst[burst.length - 1].t <= scanSettings.wedgeMaxGapMs * 3
    if (fresh && looksLikeScan(burst, Math.max(3, scanSettings.wedgeMinLength))) {
      e.preventDefault()
      const scanned = burst.map((b) => b.ch).join('')
      model.value = props.replaceOnScan ? scanned : before.value.slice(0, before.start) + scanned + before.value.slice(before.end)
      burst = []
      emit('scan', scanned, 'keyboard')
      return
    }
    burst = []
    emit('enter', model.value)
    return
  }
  const ch = charFromEvent(e, props.codeMode ? 'us' : scanSettings.wedgeLayout)
  if (ch === null || ch.charCodeAt(0) < 32) return
  const input = el.value
  if (!burst.length || e.timeStamp - burst[burst.length - 1].t > scanSettings.wedgeMaxGapMs) {
    burst = []
    before = { value: input.value, start: input.selectionStart ?? input.value.length, end: input.selectionEnd ?? input.value.length }
  }
  burst.push({ ch, t: e.timeStamp })
  if (props.codeMode && e.key !== ch) {
    // Insert the US-layout character instead of whatever the active layout would type.
    e.preventDefault()
    const s = input.selectionStart ?? input.value.length
    const end = input.selectionEnd ?? s
    model.value = input.value.slice(0, s) + ch + input.value.slice(end)
    nextTick(() => input.setSelectionRange(s + 1, s + 1))
  }
}

function onCamera({ value }) {
  showCamera.value = false
  model.value = value
  emit('scan', value, 'camera')
}

// ---- trigger the serial scanner from this field ----------------------------------------------
const showTrigger = computed(() => hw.status === 'ready' && hwSettings.triggerButton)
const armed = ref(false)
let offTrigger = null
let triggerTimer = null
function disarm() {
  offTrigger?.()
  offTrigger = null
  clearTimeout(triggerTimer)
  triggerTimer = null
  armed.value = false
}
async function onTrigger() {
  if (armed.value) {
    // pressed again while the scanner is still looking: stop the scan
    disarm()
    await trigger(false)
    return
  }
  if (props.triggerIntoField) {
    offTrigger = onScan(
      ({ value, source }) => {
        disarm()
        model.value = value
        emit('scan', value, source)
      },
      { allowRepeat: true },
    )
    armed.value = true
    // the scanner gives up after its read time-out (TRGSTO, default 30 s, User Guide p. 84)
    const ms = Number(hw.values.TRGSTO)
    triggerTimer = setTimeout(disarm, (Number.isFinite(ms) && ms > 0 ? Math.min(ms, 300000) : 30000) + 1500)
  }
  if (!(await trigger(true))) {
    disarm()
    toast('Could not trigger the scanner', 'err')
  }
}
watch(showTrigger, (on) => on || disarm()) // scanner gone or button turned off
onBeforeUnmount(disarm)

function focus() {
  el.value?.focus()
}
defineExpose({ focus, el })
</script>

<template>
  <div class="input-group scanfield">
    <input
      :id="id"
      ref="el"
      v-model="model"
      :type="type"
      :placeholder="placeholder"
      :autofocus="autofocus"
      :class="{ invalid, mono: codeMode }"
      :inputmode="inputmode"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      spellcheck="false"
      @keydown="onKeyDown"
    />
    <button v-if="clearable && model" class="btn ghost icon-only" type="button" title="Clear" @click="model = ''; focus()">
      <Icon name="close" size="sm" />
    </button>
    <button
      v-if="showTrigger"
      class="btn icon-only"
      :class="{ primary: armed }"
      type="button"
      data-testid="scanfield-trigger"
      :title="armed ? 'Scanning… click to stop' : 'Trigger the scanner'"
      :aria-pressed="armed"
      @click="onTrigger"
    >
      <Icon name="gesture-tap-button" size="sm" />
    </button>
    <button v-if="camera" class="btn icon-only" type="button" title="Scan with camera" @click="showCamera = true">
      <Icon name="camera" size="sm" />
    </button>
    <Modal v-if="showCamera" title="Scan" @close="showCamera = false">
      <CameraScanner :to-bus="false" @scan="onCamera" @close="showCamera = false" />
    </Modal>
  </div>
</template>
