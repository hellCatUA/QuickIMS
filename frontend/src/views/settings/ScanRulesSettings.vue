<script setup>
// Administration → Scan rules (design F3a): which part of a scanned device label is the serial number, the MAC address,
// the part number... QuickIMS tries the rules in order and the first that fits fills its fields (Receive, Quick scan and
// the item form; offline too - the rules travel in the cached bootstrap). Add rules from common ones, learn them from a
// device label, or write one in the rule editor; test them with a scan; switch, order and delete them. While this page is
// open the scanner sends its scans here (the test box, or the open editor's sample, or the Learn sheet) instead of the
// scan page.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import CommonRulesSheet from '@/components/scanrules/CommonRulesSheet.vue'
import LearnSheet from '@/components/scanrules/LearnSheet.vue'
import RuleEditor from '@/components/scanrules/RuleEditor.vue'
import ScanTester from '@/components/scanrules/ScanTester.vue'
import { del, put } from '@/lib/api'
import { describeRule } from '@/lib/scan/rules'
import { onScan } from '@/lib/scanner/bus'
import { joinBursts } from '@/lib/scanner/burst'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const editor = ref(null) // {rule, sample, key}
const editorRef = ref(null)
const tester = ref(null)
const learn = ref(null)
const common = ref(false)
const learning = ref(false)
const testType = ref(null)
const busy = ref(false)
let editorSeq = 0

const rules = computed(() => store.scanRules)

async function reload() {
  try {
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
function openEditor(rule = null, sample = '') {
  editor.value = { rule: rule ? JSON.parse(JSON.stringify(rule)) : null, sample, key: ++editorSeq }
}
async function onSaved() {
  editor.value = null
  await reload()
}
async function toggle(rule) {
  busy.value = true
  try {
    await put(`/api/scan-rules/${rule.id}`, { enabled: !rule.enabled })
    await reload()
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
async function move(i, d) {
  const ids = rules.value.map((r) => r.id)
  const j = i + d
  if (j < 0 || j >= ids.length) return
  ;[ids[i], ids[j]] = [ids[j], ids[i]]
  busy.value = true
  try {
    await put('/api/scan-rules/order', { ids })
    await reload()
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
async function remove(rule) {
  if (!(await confirmDialog(`Delete rule ${rule.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/scan-rules/${rule.id}`)
    toast('Rule deleted')
    await reload()
  } catch (e) {
    toastError(e)
  }
}
function onLearnChange({ rule, sample }) {
  learning.value = false
  openEditor(rule, sample)
}

// Scans while this page is open: the open rule editor's sample, the Learn sheet, else the test box. COM lines of one
// multi-line code are joined first, as Receive joins them.
let off = null
let joiner = null
function route({ value }) {
  if (editor.value && editorRef.value) return editorRef.value.takeScan(value)
  if (learning.value && learn.value) return learn.value.takeScan(value)
  tester.value?.test(value)
}
onMounted(() => {
  joiner = joinBursts(route, { typeId: () => testType.value })
  off = onScan(joiner, { allowRepeat: true })
})
onBeforeUnmount(() => {
  off?.()
  joiner?.cancel()
})
</script>

<template>
  <div class="scan-rules">
    <p class="small muted">Scan rules read the labels on devices: which part of a scanned code is the serial number, the MAC address or the part number. QuickIMS tries them in order; the first rule that fits a scan fills its fields. A scan that no rule fits goes to the highlighted field, as before.</p>
    <div class="btn-row mb">
      <button class="btn primary" type="button" data-testid="rules-new" @click="openEditor()"><Icon name="plus" size="sm" /> Rule</button>
      <button class="btn" type="button" data-testid="rules-common" @click="common = true"><Icon name="format-list-checks" size="sm" /> Add common rules</button>
      <button class="btn" type="button" data-testid="rules-learn" @click="learning = true"><Icon name="lightbulb" size="sm" /> Learn from a device label</button>
    </div>

    <ScanTester ref="tester" v-model:type-id="testType" />

    <div class="card flush" data-testid="rules-list">
      <p v-if="!rules.length" class="empty small mb0">No scan rules yet. Without rules every scan goes to the highlighted field.</p>
      <div v-for="(r, i) in rules" :key="r.id" class="list-item sr-row" :class="{ off: !r.enabled }" :data-rule-id="r.id">
        <span class="sr-n muted">{{ i + 1 }}</span>
        <span class="grow sr-text">
          <span class="title">{{ r.name }}<span v-if="!r.enabled" class="chip tiny sr-off">off</span></span>
          <span class="sr-sub small muted">{{ describeRule(r) }}</span>
        </span>
        <span class="sr-actions">
          <label class="sr-switch" :title="r.enabled ? 'On - click to switch it off' : 'Off - click to switch it on'">
            <input type="checkbox" role="switch" :checked="r.enabled" :disabled="busy" :aria-label="`${r.name}: ${r.enabled ? 'On' : 'Off'}`" data-testid="rule-switch" @change="toggle(r)" />
            <span class="small">{{ r.enabled ? 'On' : 'Off' }}</span>
          </label>
          <button class="btn ghost icon-only small" type="button" title="Move up" :disabled="busy || i === 0" data-testid="rule-up" @click="move(i, -1)"><Icon name="arrow-up" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" title="Move down" :disabled="busy || i === rules.length - 1" data-testid="rule-down" @click="move(i, 1)"><Icon name="arrow-down" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" title="Edit" data-testid="rule-edit" @click="openEditor(r)"><Icon name="pencil" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" title="Delete" data-testid="rule-delete" @click="remove(r)"><Icon name="delete" size="sm" /></button>
        </span>
      </div>
    </div>

    <RuleEditor v-if="editor" ref="editorRef" :key="editor.key" :rule="editor.rule" :sample="editor.sample" @close="editor = null" @saved="onSaved" />
    <CommonRulesSheet v-if="common" @close="common = false" @added="common = false; reload()" />
    <LearnSheet v-if="learning" ref="learn" @close="learning = false" @added="reload" @change="onLearnChange" />
  </div>
</template>

<style scoped>
.sr-row { align-items: center; gap: 0.6rem; flex-wrap: wrap; }
.sr-row.off .title { color: var(--text-muted); }
.sr-n { font-weight: 700; min-width: 1.4rem; text-align: right; }
.sr-text { min-width: 12rem; }
.sr-text .sr-sub { white-space: normal; overflow-wrap: anywhere; display: block; }
.sr-off { margin-left: 0.4rem; }
.sr-actions { display: flex; align-items: center; gap: 0.15rem; margin-left: auto; }
.sr-switch { display: inline-flex; align-items: center; gap: 0.35rem; min-height: 44px; padding: 0 0.5rem; cursor: pointer; }
.sr-actions .btn.icon-only { min-width: 40px; min-height: 40px; }
</style>
