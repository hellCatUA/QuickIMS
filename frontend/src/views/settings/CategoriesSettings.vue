<script setup>
import { computed, ref } from 'vue'
import FieldDefsEditor from '@/components/FieldDefsEditor.vue'
import Icon from '@/components/Icon.vue'
import IconPicker from '@/components/IconPicker.vue'
import Modal from '@/components/Modal.vue'
import { del, post, put } from '@/lib/api'
import { BRACES_MESSAGE } from '@/lib/fields/naming'
import { categoryPath, categoryTemplateId, find, loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toastError } from '@/lib/ui'

const edit = ref(null)
const errors = ref({})
const shortRefused = ref(false) // the short name input refused a character
const sorted = computed(() => [...store.categories].sort((a, b) => categoryPath(a.id).localeCompare(categoryPath(b.id))))
const depth = (c) => categoryPath(c.id).split(' / ').length - 1
// templates a category can print: item and "any" templates (the server refuses the others)
const itemTemplates = computed(() => store.templates.filter((t) => t.target === 'item' || t.target === 'any'))
/** "Item RMA 32x40 - 40 mm roll" -> "Item RMA 32x40": the name without its roll note, for chips and notes. */
const shortName = (name) => String(name || '').split(' - ')[0]
const templateName = (id) => (id === null || id === undefined ? '' : find.template(id)?.name || '')
// what the category prints while it has no template of its own: the nearest parent's
const inherited = computed(() => {
  const e = edit.value
  if (!e || e.parent_id === null || e.parent_id === undefined) return ''
  return shortName(templateName(categoryTemplateId(e.parent_id)))
})

function open(c, parentId = null) {
  errors.value = {}
  shortRefused.value = false
  edit.value = c
    ? { short_name: '', label_template_id: null, ...JSON.parse(JSON.stringify(c)) }
    : { name: '', parent_id: parentId, description: '', color: '', icon: '', fields: [], sort_order: 0, short_name: '', label_template_id: null }
}

// The short name goes into names and label texts as data: braces, | and line breaks are refused (as the server does).
function onShort(e) {
  const el = e.target
  const clean = el.value.replace(/[{}|\r\n]/g, '')
  shortRefused.value = clean !== el.value
  if (shortRefused.value) el.value = clean
  edit.value.short_name = clean
}

async function save() {
  try {
    const { id, ...body } = edit.value
    body.short_name = String(body.short_name || '').trim()
    if (id) await put(`/api/categories/${id}`, body)
    else await post('/api/categories', body)
    edit.value = null
    await loadBootstrap()
  } catch (e) {
    errors.value = e.fieldErrors || {}
    toastError(e)
  }
}
async function remove(c) {
  if (!(await confirmDialog(`Delete category ${c.name}?`, 'Sub-categories move up one level.', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/categories/${c.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb"><p class="small muted grow mb0">Categories and sub-categories group items. Fields defined on a category are inherited by every item in it and in its sub-categories.</p><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Category</button></div>
    <div class="card flush">
      <div v-for="c in sorted" :key="c.id" class="list-item">
        <span :style="{ paddingLeft: depth(c) * 1.2 + 'rem' }" class="grow cat-row">
          <span class="title"><Icon :name="c.icon || 'shape'" size="sm" /> {{ c.name }}<span v-if="c.short_name" class="code-tag cat-short" title="Short name">{{ c.short_name }}</span></span>
          <span class="sub cat-sub">{{ c.fields.length }} fields<template v-if="templateName(c.label_template_id)"> · <span class="chip tiny" data-testid="category-label-chip">label: {{ shortName(templateName(c.label_template_id)) }}</span></template></span>
        </span>
        <button class="btn ghost small" type="button" @click="open(null, c.id)"><Icon name="plus" size="sm" /> Sub</button>
        <button class="btn ghost icon-only small" type="button" @click="open(c)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(c)"><Icon name="delete" size="sm" /></button>
      </div>
      <div v-if="!sorted.length" class="empty small">No categories.</div>
    </div>
    <Modal v-if="edit" wide :title="edit.id ? 'Edit category' : 'New category'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="edit.name" autofocus /></div>
        <div class="field"><label>Parent</label>
          <select v-model="edit.parent_id"><option :value="null">— top level —</option><option v-for="c in sorted.filter((x) => x.id !== edit.id)" :key="c.id" :value="c.id">{{ categoryPath(c.id) }}</option></select>
        </div>
        <div class="field"><label>Icon</label><IconPicker v-model="edit.icon" /></div>
        <div class="field"><label>Description</label><input v-model="edit.description" /></div>
        <div class="field">
          <label for="cat-short">Short name</label>
          <input id="cat-short" :value="edit.short_name" maxlength="16" placeholder="e.g. AP" autocomplete="off" data-testid="category-short-name" @input="onShort" />
          <span v-if="shortRefused" class="error">{{ BRACES_MESSAGE }}</span>
          <span v-else class="help">Used in automatic names and on labels. Sub-categories without one use the nearest parent's.</span>
        </div>
        <div class="field">
          <label for="cat-template">Label template</label>
          <select id="cat-template" v-model="edit.label_template_id" data-testid="category-template">
            <option :value="null">Inherit (now: {{ inherited || "the type's or the default" }})</option>
            <option v-for="t in itemTemplates" :key="t.id" :value="t.id">{{ t.name }}</option>
          </select>
          <span class="help">Items in this category and its sub-categories print this label, unless their status has one.</span>
        </div>
      </div>
      <h3>Fields for items in this category</h3>
      <FieldDefsEditor v-model="edit.fields" :errors="errors" allow-unique />
      <template #footer><button class="btn primary" type="button" :disabled="!edit.name" @click="save">Save</button></template>
    </Modal>
  </div>
</template>

<style scoped>
.cat-row { min-width: 0; }
.cat-short { margin-left: 0.4rem; font-size: 0.75rem; vertical-align: 1px; }
/* the label chip wraps under the field count on a phone instead of being cut off */
.list-item .cat-sub { white-space: normal; }
</style>
