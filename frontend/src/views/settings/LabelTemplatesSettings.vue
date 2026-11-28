<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import PresetTemplatesModal from '@/components/printer/PresetTemplatesModal.vue'
import { blobOf, del, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const edit = ref(null)
const addPresets = ref(false)
const preview = ref('')
const previewErr = ref('')
const dpi = ref(203)
let timer = null

const NEW_EL = {
  qr: { type: 'qr', x: 1.5, y: 1.5, size: 20, data: '{{qr}}', ecc: 'M', quiet: 1 },
  text: { type: 'text', x: 24, y: 2, w: 24, h: 6, text: '{{name}}', size: 9, bold: false, align: 'left', valign: 'top', max_lines: 2, font: 'sans' },
  code128: { type: 'code128', x: 24, y: 16, w: 24, h: 6, data: '{{code}}' },
  line: { type: 'line', x: 1, y: 12, w: 48, h: 0, thickness: 0.3 },
  rect: { type: 'rect', x: 0.5, y: 0.5, w: 49, h: 24, thickness: 0.3, fill: false },
}
const PLACEHOLDERS = {
  item: '{{code}} {{name}} {{type}} {{category}} {{status}} {{location}} {{location_path}} {{quantity}} {{unit}} {{f.<field>}} {{ident.serial}} {{date}} {{org}}',
  location: '{{code}} {{name}} {{type}} {{path}} {{full_path}} {{parent}} {{f.<field>}} {{date}} {{org}}',
  blank: '{{code}} {{date}} {{org}}',
  any: '{{code}} {{name}} {{date}} {{org}}',
}

function open(t) {
  edit.value = t ? JSON.parse(JSON.stringify(t)) : { name: 'New template', target: 'item', width_mm: 50, height_mm: 25, elements: [JSON.parse(JSON.stringify(NEW_EL.qr)), JSON.parse(JSON.stringify(NEW_EL.text))], is_default: false }
}
function duplicate(t) {
  open({ ...JSON.parse(JSON.stringify(t)), id: undefined, name: `${t.name} (copy)`, is_default: false })
}
async function refreshPreview() {
  if (!edit.value) return
  try {
    const blob = await blobOf('POST', '/api/labels/preview', { template: { ...edit.value, id: undefined }, dpi: dpi.value })
    if (preview.value) URL.revokeObjectURL(preview.value)
    preview.value = URL.createObjectURL(blob)
    previewErr.value = ''
  } catch (e) {
    previewErr.value = e.message
  }
}
watch([edit, dpi], () => {
  clearTimeout(timer)
  timer = setTimeout(refreshPreview, 350)
}, { deep: true })
onBeforeUnmount(() => preview.value && URL.revokeObjectURL(preview.value))

async function save() {
  try {
    const { id, ...body } = edit.value
    if (id) await put(`/api/label-templates/${id}`, body)
    else edit.value.id = (await post('/api/label-templates', body)).id
    await loadBootstrap()
    toast('Template saved', 'ok')
  } catch (e) {
    toastError(e)
  }
}
async function remove(t) {
  if (!(await confirmDialog(`Delete template ${t.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/label-templates/${t.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
function move(i, d) {
  const els = edit.value.elements
  const j = i + d
  if (j < 0 || j >= els.length) return
  ;[els[i], els[j]] = [els[j], els[i]]
}
</script>

<template>
  <div>
    <div class="row wrap mb"><p class="small muted grow mb0">Labels are drawn by QuickIMS (any language, any font) and sent to the printer as an image - sizes in millimeters.</p>
      <div class="btn-row"><button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Template</button><button class="btn" type="button" data-testid="add-roll40-templates" @click="addPresets = true"><Icon name="paper-roll" size="sm" /> Add 40 mm roll templates</button></div></div>
    <PresetTemplatesModal v-if="addPresets" preset="roll40" @close="addPresets = false" />
    <div class="card flush">
      <div v-for="t in store.templates" :key="t.id" class="list-item">
        <Icon name="label-outline" class="muted" />
        <span class="grow"><span class="title">{{ t.name }}<span v-if="t.is_default" class="chip tiny info">default</span></span><span class="sub">{{ t.target }} · {{ t.width_mm }}×{{ t.height_mm }} mm · {{ t.elements.length }} elements</span></span>
        <button class="btn ghost small" type="button" @click="duplicate(t)"><Icon name="content-copy" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="open(t)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(t)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>

    <Modal v-if="edit" wide :title="edit.id ? `Template: ${edit.name}` : 'New template'" @close="edit = null">
      <div class="label-preview mb">
        <img v-if="preview" :src="preview" alt="Preview" :style="{ width: Math.min(560, edit.width_mm * 9) + 'px' }" />
        <span v-if="previewErr" class="error small">{{ previewErr }}</span>
      </div>
      <div class="row small mb"><span class="muted">Preview at</span>
        <div class="pill-toggle"><button v-for="d in [203, 300]" :key="d" type="button" :class="{ on: dpi === d }" @click="dpi = d">{{ d }} dpi</button></div>
      </div>
      <div class="form-grid three">
        <div class="field"><label>Name</label><input v-model="edit.name" /></div>
        <div class="field"><label>For</label><select v-model="edit.target"><option value="item">Items</option><option value="location">Locations</option><option value="blank">Pre-printed (blank) labels</option><option value="any">Anything</option></select></div>
        <div class="field"><label class="check" style="margin-top: 1.6rem"><input v-model="edit.is_default" type="checkbox" /> Default for this kind</label></div>
        <div class="field"><label>Width (mm)</label><input v-model.number="edit.width_mm" type="number" min="5" max="300" step="0.5" /></div>
        <div class="field"><label>Height (mm)</label><input v-model.number="edit.height_mm" type="number" min="5" max="600" step="0.5" /></div>
      </div>
      <p class="small muted">Placeholders: <code>{{ PLACEHOLDERS[edit.target] }}</code>. <code v-pre>{{qr}}</code> is what the QR encodes - the item/location code.</p>

      <div v-for="(el, i) in edit.elements" :key="i" class="card" style="padding: 0.6rem 0.75rem">
        <div class="row mb"><span class="chip info">{{ el.type }}</span><span class="spacer"></span>
          <button class="btn ghost icon-only small" type="button" @click="move(i, -1)"><Icon name="arrow-up" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" @click="move(i, 1)"><Icon name="arrow-down" size="sm" /></button>
          <button class="btn ghost icon-only small" type="button" @click="edit.elements.splice(i, 1)"><Icon name="delete" size="sm" /></button>
        </div>
        <div class="form-grid three">
          <div class="field"><label>X mm</label><input v-model.number="el.x" type="number" step="0.5" /></div>
          <div class="field"><label>Y mm</label><input v-model.number="el.y" type="number" step="0.5" /></div>
          <template v-if="el.type === 'qr'">
            <div class="field"><label>Size mm</label><input v-model.number="el.size" type="number" step="0.5" /></div>
            <div class="field"><label>Content</label><input v-model="el.data" class="mono" /></div>
            <div class="field"><label>Error correction</label><select v-model="el.ecc"><option>L</option><option>M</option><option>Q</option><option>H</option></select></div>
            <div class="field"><label>Quiet zone (modules)</label><input v-model.number="el.quiet" type="number" min="0" max="4" /></div>
          </template>
          <template v-else>
            <div class="field"><label>Width mm</label><input v-model.number="el.w" type="number" step="0.5" /></div>
            <div class="field"><label>Height mm</label><input v-model.number="el.h" type="number" step="0.5" /></div>
          </template>
          <template v-if="el.type === 'text'">
            <div class="field" style="grid-column: 1 / -1"><label>Text</label><input v-model="el.text" /></div>
            <div class="field"><label>Size pt</label><input v-model.number="el.size" type="number" step="0.5" min="4" /></div>
            <div class="field"><label>Font</label><select v-model="el.font"><option value="sans">Sans</option><option value="condensed">Condensed</option><option value="mono">Mono</option></select></div>
            <div class="field"><label>Align</label><select v-model="el.align"><option>left</option><option>center</option><option>right</option></select></div>
            <div class="field"><label>Vertical</label><select v-model="el.valign"><option>top</option><option>middle</option><option>bottom</option></select></div>
            <div class="field"><label>Max lines</label><input v-model.number="el.max_lines" type="number" min="0" max="20" /></div>
            <div class="field"><label class="check" style="margin-top: 1.6rem"><input v-model="el.bold" type="checkbox" /> Bold</label></div>
          </template>
          <div v-if="el.type === 'code128'" class="field"><label>Content</label><input v-model="el.data" class="mono" /></div>
          <div v-if="el.type === 'line' || el.type === 'rect'" class="field"><label>Thickness mm</label><input v-model.number="el.thickness" type="number" step="0.1" /></div>
          <div v-if="el.type === 'rect'" class="field"><label class="check" style="margin-top: 1.6rem"><input v-model="el.fill" type="checkbox" /> Filled</label></div>
        </div>
      </div>
      <div class="btn-row">
        <span class="small muted">Add:</span>
        <button v-for="(v, k) in NEW_EL" :key="k" class="btn small" type="button" @click="edit.elements.push(JSON.parse(JSON.stringify(v)))">{{ k }}</button>
      </div>
      <template #footer>
        <button class="btn" type="button" @click="edit = null">Close</button>
        <button class="btn primary" type="button" @click="save">Save</button>
      </template>
    </Modal>
  </div>
</template>
