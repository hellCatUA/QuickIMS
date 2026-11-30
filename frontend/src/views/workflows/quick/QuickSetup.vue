<script setup>
// Quick scan, screen Q1 (design F2): "What are you receiving?" - every value optional: the type (or "Set later"), the
// category, where the devices go, their status, the values the automatic name asks, fields that are the same for every
// device, and the batch questions (e.g. the parcel's tracking number). "Start scanning", or just scan the first serial.
// An unfinished batch saved on this device is offered first (Continue / Discard). The type select is the first select of
// the card, as in One by one. `draft` is QuickReceive's context for the batch; this screen edits it in place.
import { computed, ref } from 'vue'
import FieldInputs from '@/components/FieldInputs.vue'
import Icon from '@/components/Icon.vue'
import LocationPicker from '@/components/LocationPicker.vue'
import NameInputs from '@/components/fields/NameInputs.vue'
import { askedInputsFor } from '@/lib/fields/naming'
import { unitTypes, workflowTypes } from '@/lib/receive/batch'
import { categoryPath, find, itemFields, store } from '@/lib/store'
import { fmtDate } from '@/lib/ui'
import PromptFields from '../PromptFields.vue'

const props = defineProps({
  wf: { type: Object, required: true },
  draft: { type: Object, required: true }, // {type_id, category_id, status_id, location, input, prompts, fields}
  saved: { type: Object, default: null }, // an unfinished batch saved on this device
  mine: { type: Boolean, default: true }, // ... scanned by the signed-in user
  persistent: { type: Boolean, default: true }, // IndexedDB keeps the batch over a reload
  message: { type: Object, default: null }, // the answer to the last scan here: {tone, text}
})
const emit = defineEmits(['start', 'continue', 'discard'])

const o = computed(() => props.wf.options)
const pickLoc = ref(false)
const moreOpen = ref(false)
const types = computed(() => unitTypes(props.wf))
const hasQtyTypes = computed(() => workflowTypes(props.wf).some((t) => t.tracking === 'bulk'))
const type = computed(() => find.type(props.draft.type_id))
const categories = computed(() => store.categories.map((c) => ({ id: c.id, path: categoryPath(c.id) })).sort((a, b) => a.path.localeCompare(b.path)))
const typeCategory = computed(() => (type.value?.category_id ? categoryPath(type.value.category_id) : ''))
const wfStatus = computed(() => find.status(o.value.status_id))
const batchPrompts = computed(() => o.value.prompts.filter((p) => p.scope !== 'item'))
const askedIds = computed(() => (props.draft.type_id ? [props.draft.type_id] : types.value.map((t) => t.id)))
const asked = computed(() => askedInputsFor(askedIds.value))
// "Same for every device": the chosen type's fields (with the category's) except code fields - those are scanned
const sameFields = computed(() => (props.draft.type_id ? itemFields(props.draft.type_id, props.draft.category_id).filter((f) => f.type !== 'code') : []))
const sameCount = computed(() => Object.values(props.draft.fields || {}).filter((v) => v !== '' && v !== null && v !== undefined).length)
const savedWhen = computed(() => (props.saved ? fmtDate(props.saved.started_at) : ''))
const savedCount = computed(() => {
  const n = props.saved?.rows?.length || 0
  return n ? `${n} device${n === 1 ? '' : 's'}` : 'no devices yet'
})

function setType(v) {
  props.draft.type_id = v === '' || v === null ? null : Number(v)
}
function setCategory(v) {
  props.draft.category_id = v === '' || v === null ? null : Number(v)
}
function setStatus(v) {
  props.draft.status_id = v === '' || v === null ? null : Number(v)
}
function onLocation(l) {
  pickLoc.value = false
  props.draft.location = l ? { id: l.id, name: l.name, path: l.path || l.full_path || l.name } : null
}
</script>

<template>
  <div class="card quick-setup" data-testid="quick-setup">
    <slot name="mode" />
    <h2 class="qs-title">What are you receiving?</h2>
    <p class="small muted qs-help">All optional – you can change each device in the review.</p>

    <div v-if="saved" class="notice info small qs-resume" data-testid="quick-resume">
      <Icon name="history" size="sm" />
      <div class="grow">
        <div v-if="mine">A batch from {{ savedWhen }} is not finished ({{ savedCount }}).</div>
        <div v-else>This batch was scanned by {{ saved.user_name || 'someone else' }}.</div>
        <div class="btn-row mt-s">
          <button v-if="mine" class="btn small primary" type="button" data-testid="quick-continue" @click="emit('continue')">Continue</button>
          <button class="btn small" type="button" data-testid="quick-discard" @click="emit('discard')">Discard</button>
        </div>
      </div>
    </div>
    <div v-if="!persistent" class="notice warn small">This browser does not keep the list if the page reloads – finish the batch before you leave the page.</div>

    <div class="field">
      <label for="qs-type">Type / model</label>
      <select id="qs-type" :value="draft.type_id ?? ''" data-testid="quick-type" @change="setType($event.target.value)">
        <option value="">Set later (per device)</option>
        <option v-for="t in types" :key="t.id" :value="t.id">{{ t.name }}</option>
      </select>
      <span v-if="hasQtyTypes" class="help">Types counted by quantity are received one by one.</span>
    </div>
    <div class="form-grid two">
      <div class="field">
        <label for="qs-category">Category</label>
        <select id="qs-category" :value="draft.category_id ?? ''" data-testid="quick-category" @change="setCategory($event.target.value)">
          <option value="">Type default{{ typeCategory ? ` (${typeCategory})` : '' }}</option>
          <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.path }}</option>
        </select>
      </div>
      <div class="field">
        <label for="qs-status">Status</label>
        <select id="qs-status" :value="draft.status_id ?? ''" data-testid="quick-status" @change="setStatus($event.target.value)">
          <option value="">{{ wfStatus ? `Workflow default (${wfStatus.name})` : 'Type default' }}</option>
          <option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </div>
    </div>
    <div v-if="o.location.mode !== 'none'" class="field">
      <label>Put into</label>
      <button class="btn qs-loc" type="button" :disabled="o.location.mode === 'fixed'" data-testid="quick-location" @click="pickLoc = true">
        <Icon name="map-marker" size="sm" /> <span class="truncate">{{ draft.location?.path || draft.location?.name || 'Scan the location label or choose…' }}</span>
      </button>
    </div>
    <NameInputs v-if="asked.length" v-model="draft.input" :type-id="draft.type_id ?? null" :type-ids="draft.type_id ? null : askedIds" />

    <div class="qs-more">
      <button class="btn ghost qs-more-btn" type="button" :aria-expanded="moreOpen" data-testid="quick-same" @click="moreOpen = !moreOpen">
        <Icon :name="moreOpen ? 'chevron-down' : 'chevron-right'" size="sm" /> Same for every device (optional)
        <span v-if="sameCount" class="chip tiny">{{ sameCount }}</span>
      </button>
      <div v-if="moreOpen" class="qs-more-body">
        <FieldInputs v-if="sameFields.length" v-model="draft.fields" :fields="sameFields" />
        <p v-else-if="!draft.type_id" class="small muted mb0">Choose a type to fill in fields for every device.</p>
        <p v-else class="small muted mb0">{{ type?.name }} has no fields to fill in here.</p>
      </div>
    </div>

    <PromptFields v-if="batchPrompts.length" v-model="draft.prompts" :prompts="batchPrompts" />
    <div v-if="message" class="notice small qs-msg" :class="message.tone === 'red' ? 'error' : message.tone === 'green' || message.tone === 'blue' ? 'info' : 'warn'" data-testid="quick-setup-message">{{ message.text }}</div>

    <template v-if="!saved">
      <button class="btn primary large block" type="button" data-testid="quick-start" @click="emit('start')">Start scanning</button>
      <p class="small muted center qs-hint">Or just scan the first serial number.</p>
    </template>
    <LocationPicker v-if="pickLoc" @pick="onLocation" @close="pickLoc = false" />
  </div>
</template>

<style scoped>
.qs-title { margin: 0.2rem 0 0.15rem; }
.qs-help { margin-bottom: 0.9rem; }
.qs-resume { align-items: flex-start; }
.mt-s { margin-top: 0.45rem; }
.qs-loc { width: 100%; justify-content: flex-start; min-height: 44px; }
.qs-more { margin-bottom: 0.85rem; }
.qs-more-btn { padding-left: 0.2rem; min-height: 44px; }
.qs-more-body { padding: 0.5rem 0 0 0.2rem; }
.qs-msg { margin-bottom: 0.85rem; }
.qs-hint { margin: 0.55rem 0 0; }
</style>
