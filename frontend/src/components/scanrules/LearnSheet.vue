<script setup>
// Administration → Scan rules → "Learn from a device label" (design F3a): scan each barcode on one device label; each scan
// becomes a card with a suggested rule (lib/scan/rules.js suggestRules()) - the sample, the rule in words and what it
// reads from the sample - with Add rule, Change… (the rule editor, prefilled) and Ignore. The page sends scans here.
import { ref } from 'vue'
import Icon from '@/components/Icon.vue'
import ScanField from '@/components/ScanField.vue'
import PopSheet from '@/components/fields/PopSheet.vue'
import { post } from '@/lib/api'
import { describe } from '@/lib/fields/catalog'
import { describeRule, prepareScan, showControls, suggestRules, testRule } from '@/lib/scan/rules'
import { toast, toastError } from '@/lib/ui'

const emit = defineEmits(['close', 'added', 'change'])
const cards = ref([]) // [{key, raw, rule, values, state: '' | 'added'}]
const typed = ref('')
let seq = 0

const label = (ref) => (ref === 'ignore' ? 'Ignored' : describe(ref, { target: 'item' })?.label || ref)
function takeScan(raw) {
  const p = prepareScan(raw)
  if (!p.text) return
  const rule = suggestRules(p)[0]
  if (!rule) return
  const t = testRule(rule, p)
  // in scan order: added top to bottom, the rules keep that order (the first rule that fits a scan wins)
  cards.value.push({ key: ++seq, raw: String(raw), rule, values: Object.entries(t.values).map(([ref, v]) => `${label(ref)} = ${v}`), state: '' })
}
defineExpose({ takeScan })
function onEnter(v) {
  if (String(v || '').trim()) takeScan(v)
  typed.value = ''
}
async function add(card) {
  try {
    await post('/api/scan-rules', JSON.parse(JSON.stringify(card.rule)))
    card.state = 'added'
    toast(`Rule ${card.rule.name} added`, 'ok')
    emit('added')
  } catch (e) {
    toastError(e)
  }
}
const ignore = (card) => (cards.value = cards.value.filter((c) => c !== card))
</script>

<template>
  <PopSheet title="Learn from a device label" :width="560" testid="learn-sheet" @close="emit('close')">
    <p class="small muted">Scan each barcode on one device label. Each scan suggests a rule.</p>
    <div class="field">
      <ScanField v-model="typed" code-mode placeholder="Scan a barcode of the label" @scan="(v) => { takeScan(v); typed = '' }" @enter="onEnter" />
    </div>
    <p v-if="!cards.length" class="small muted center ls-empty"><Icon name="barcode-scan" /> <br />Waiting for the first scan…</p>
    <div v-for="c in cards" :key="c.key" class="ls-card" :class="{ added: c.state === 'added' }" data-testid="learn-card">
      <div class="small mono ls-raw">{{ showControls(c.raw) }}</div>
      <div class="strong">{{ c.rule.name }}</div>
      <div class="small muted">{{ describeRule(c.rule) }}</div>
      <div v-if="c.values.length" class="small ls-values">{{ c.values.join(' · ') }}</div>
      <div class="btn-row ls-actions">
        <span v-if="c.state === 'added'" class="chip ok">Added</span>
        <template v-else>
          <button class="btn small primary" type="button" data-testid="learn-add" @click="add(c)">Add rule</button>
          <button class="btn small" type="button" data-testid="learn-change" @click="emit('change', { rule: c.rule, sample: c.raw })">Change…</button>
          <button class="btn small ghost" type="button" @click="ignore(c)">Ignore</button>
        </template>
      </div>
    </div>
    <template #foot>
      <span class="spacer"></span>
      <button class="btn" type="button" @click="emit('close')">Done</button>
    </template>
  </PopSheet>
</template>

<style scoped>
.ls-empty { padding: 1rem 0; }
.ls-card { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.65rem 0.75rem; margin-bottom: 0.6rem; display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; }
.ls-card.added { border-color: var(--success); }
.ls-raw { overflow-wrap: anywhere; color: var(--text-muted); }
.ls-values { overflow-wrap: anywhere; color: var(--success); font-weight: 600; }
.ls-actions { margin-top: 0.3rem; }
</style>
