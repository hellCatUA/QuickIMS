<script setup>
// The Name row of New item / Edit item / Receive (design F1 (3)): the name box, `Auto-name` and, for admins, `⚙`.
// New item, the type has a rule: the box stays empty and shows "Automatic: <preview>" (linked); typing gives the
// item that name, clearing the box links it again, Auto-name clears it. Save sends name null + the asked values
// (nameRequest() in lib/fields/naming.js) and the server renders the final name. Edit item: Auto-name shows
// "New name: …" with Use it · Cancel; Use it puts the preview into the box and sets autoName, so Save asks the
// server to rename (typing turns it off again); offline it says "Renaming needs a connection". A type without a rule:
// Auto-name explains, and admins get Set it up. The asked values (NameInputs) sit under the box for new items (and
// while renaming); Receive shows them in its setup card instead (show-inputs false).
//
//   <NameField v-model="form.name" v-model:auto-name="autoName" v-model:inputs="nameInput"
//              :type-id="form.item_type_id" :category-id="form.category_id" :values="nameValues" :editing="editing" />
// values: what the preview reads - {statusId, location, attributes, identifiers, code, ...} as previewName() takes
// them (lib/fields/naming.js); for a new item identifiers = formIdentifiers(codes, attributes, fields).
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import Icon from '@/components/Icon.vue'
import NameInputs from './NameInputs.vue'
import PopSheet from './PopSheet.vue'
import { net } from '@/lib/api'
import { autoNameAction, nameState, previewName, requiredWarning, typedName, useAutoName } from '@/lib/fields/naming'
import { can, find } from '@/lib/store'
import { toast } from '@/lib/ui'

const name = defineModel({ type: String, default: '' })
const autoName = defineModel('autoName', { type: Boolean, default: false })
const inputs = defineModel('inputs', { type: Object, default: () => ({}) })
const props = defineProps({
  typeId: { type: Number, default: null },
  categoryId: { type: Number, default: null },
  values: { type: Object, default: () => ({}) },
  editing: { type: Boolean, default: false },
  showInputs: { type: Boolean, default: true },
  id: { type: String, default: 'item-name' },
})

const router = useRouter()
const type = computed(() => (props.typeId === null || props.typeId === undefined ? null : find.type(props.typeId)))
const hasRule = computed(() => !!String(type.value?.name_template || '').trim())
const preview = computed(() => previewName({
  ...(props.values || {}), typeId: props.typeId, categoryId: props.categoryId, input: inputs.value, stored: props.editing,
}))
const state = computed(() => nameState({ editing: props.editing, name: name.value, autoName: autoName.value, hasRule: hasRule.value }))
const confirming = ref(false) // edit item: "New name: …" is shown
const noRule = ref(false) // the popover "<Type> has no automatic name."
const autoBtn = ref(null)

const placeholder = computed(() => {
  if (state.value === 'linked') return `Automatic: ${preview.value.name}`
  if (state.value === 'plain') return type.value?.name || ''
  return ''
})
// the warnings and notes belong to a name the rule makes: linked, the rename being offered, or chosen
const fromRule = computed(() => hasRule.value && (state.value === 'linked' || state.value === 'auto' || confirming.value))
const warning = computed(() => (fromRule.value ? requiredWarning(preview.value.emptyRequired, props.typeId) : ''))
const codeNote = computed(() => fromRule.value && preview.value.codeUnknown)
const inputsShown = computed(() => props.showInputs && hasRule.value && (!props.editing || confirming.value || autoName.value))

function onType(e) {
  const next = typedName(e.target.value)
  name.value = next.name
  if (autoName.value) autoName.value = next.autoName
}
function onAutoName() {
  const action = autoNameAction({ editing: props.editing, hasRule: hasRule.value, online: net.online })
  if (action === 'no-rule') noRule.value = true
  else if (action === 'clear') name.value = ''
  else if (action === 'offline') toast('Renaming needs a connection', 'warn')
  else confirming.value = true
}
function useIt() {
  const next = useAutoName(preview.value.name)
  name.value = next.name
  autoName.value = next.autoName
  confirming.value = false
}
// after Use it the box follows the preview (the server renders the name after the other changes on Save)
watch(() => preview.value.name, (n) => {
  if (props.editing && autoName.value && n && name.value !== n) name.value = n
})
// another type: no rename is pending
watch(() => props.typeId, () => {
  confirming.value = false
  noRule.value = false
  if (autoName.value && !hasRule.value) autoName.value = false
})
function settings() {
  noRule.value = false
  router?.push({ path: '/settings/item-types', query: { type: String(props.typeId), focus: 'name' } })
}
</script>

<template>
  <div class="field name-field" data-testid="name-field">
    <label :for="id">Name</label>
    <div class="nf-row">
      <input
        :id="id"
        :value="name"
        :placeholder="placeholder"
        :class="{ linked: state === 'linked' }"
        maxlength="255"
        autocomplete="off"
        data-testid="name-input"
        @input="onType"
      />
      <button
        ref="autoBtn"
        class="btn nf-auto"
        :class="{ on: state === 'auto' }"
        type="button"
        data-testid="auto-name"
        :aria-pressed="state === 'auto'"
        @click="onAutoName"
      >
        <Icon name="auto-fix" size="sm" /> <span>Auto-name</span>
      </button>
      <button
        v-if="can.admin() && hasRule"
        class="btn icon-only"
        type="button"
        title="Name settings"
        aria-label="Name settings"
        data-testid="name-settings"
        @click="settings"
      >
        <Icon name="cog" size="sm" />
      </button>
    </div>
    <span v-if="state === 'linked'" class="help">Automatic – type to use your own name.</span>
    <span v-else-if="state === 'auto' && !confirming" class="help">Automatic – the name is made from the rule when you save.</span>

    <div v-if="confirming" class="nf-new" data-testid="auto-name-new">
      <span class="nf-new-text">New name: <strong class="mono">{{ preview.name }}</strong></span>
      <span class="btn-row">
        <button class="btn small primary" type="button" data-testid="auto-name-use" @click="useIt">Use it</button>
        <button class="btn small" type="button" data-testid="auto-name-cancel" @click="confirming = false">Cancel</button>
      </span>
    </div>
    <span v-if="warning" class="help nf-warn" data-testid="name-warning"><Icon name="alert-outline" size="sm" /> {{ warning }}</span>
    <span v-if="codeNote" class="help" data-testid="name-code-note">The QuickIMS code is filled in when the item is saved.</span>

    <NameInputs v-if="inputsShown" v-model="inputs" class="nf-inputs" :type-id="typeId" />

    <PopSheet v-if="noRule" :anchor="autoBtn" :width="340" :title="`${type?.name || 'This type'} has no automatic name.`" testid="no-name-rule" @close="noRule = false">
      <template v-if="can.admin()">
        <p class="small mb0">Set a rule once, e.g. the category's short name and the serial number, and new items are named by it.</p>
      </template>
      <p v-else class="small mb0">An administrator can set it up under Administration → Item types.</p>
      <template v-if="can.admin()" #foot>
        <span class="spacer"></span>
        <button class="btn" type="button" @click="noRule = false">Close</button>
        <button class="btn primary" type="button" data-testid="name-set-up" @click="settings">Set it up</button>
      </template>
    </PopSheet>
  </div>
</template>

<style scoped>
.name-field { min-width: 0; grid-column: 1 / -1; }
/* the box keeps room for the preview: on a narrow row the buttons go under it */
.nf-row { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: stretch; }
.nf-row > input { flex: 1 1 240px; min-width: 0; }
.nf-row > .btn { flex: 0 0 auto; }
.name-field input.linked::placeholder { color: var(--text); opacity: 0.62; font-style: italic; }
.nf-auto.on { border-color: var(--accent); color: var(--accent); }
.nf-new {
  display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; justify-content: space-between;
  padding: 0.45rem 0.6rem; border-radius: var(--radius-sm); background: var(--info-soft);
}
.nf-new-text { overflow-wrap: anywhere; min-width: 0; }
.nf-warn { color: var(--warning); display: flex; gap: 0.3rem; align-items: flex-start; }
.nf-warn .icon { flex-shrink: 0; }
.nf-inputs { margin-top: 0.35rem; }
</style>
