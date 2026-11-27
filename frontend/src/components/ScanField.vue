<script setup>
// Text input that understands keyboard-mode scanners.
// - A fast burst of keys ending with Enter is a scan: the field gets the scanned text
//   (rebuilt from physical key positions, so a Ukrainian/Russian layout does not garble it)
//   and emits "scan".
// - code-mode: every key is mapped to the US layout (for serial numbers, codes, MACs).
// - Optional camera button scans into the field.
import { nextTick, ref } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import CameraScanner from './CameraScanner.vue'
import { charFromEvent } from '@/lib/scanner/keymap'
import { scanSettings } from '@/lib/scanner/settings'
import { looksLikeScan } from '@/lib/scanner/wedge'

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
      emit('scan', scanned)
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
  emit('scan', value)
}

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
    <button v-if="camera" class="btn icon-only" type="button" title="Scan with camera" @click="showCamera = true">
      <Icon name="camera" size="sm" />
    </button>
    <Modal v-if="showCamera" title="Scan" @close="showCamera = false">
      <CameraScanner :to-bus="false" @scan="onCamera" @close="showCamera = false" />
    </Modal>
  </div>
</template>
