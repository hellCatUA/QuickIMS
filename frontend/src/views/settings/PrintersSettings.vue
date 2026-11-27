<script setup>
import { ref } from 'vue'
import Icon from '@/components/Icon.vue'
import Modal from '@/components/Modal.vue'
import { del, post, put } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const edit = ref(null)
const busy = ref(false)

function open(p) {
  edit.value = p
    ? JSON.parse(JSON.stringify({ ...p, options: { media: 'gap', darkness: '', speed: '', rotate: 0, offset_x_dots: 0, offset_y_dots: 0, print_mode: '', ...p.options } }))
    : { name: 'Bixolon', kind: 'zpl_tcp', host: '', port: 9100, dpi: 203, options: { media: 'gap', darkness: '', speed: '', rotate: 0, offset_x_dots: 0, offset_y_dots: 0, print_mode: '' }, default_template_id: null, is_default: !store.printers.length, is_active: true }
}
function clean(o) {
  const out = {}
  for (const [k, v] of Object.entries(o)) if (v !== '' && v !== null && v !== undefined) out[k] = v
  return out
}
async function save() {
  busy.value = true
  try {
    const { id, ...body } = edit.value
    body.options = clean(body.options)
    const saved = id ? await put(`/api/printers/${id}`, body) : await post('/api/printers', body)
    edit.value.id = saved.id
    await loadBootstrap()
    toast('Printer saved', 'ok')
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
async function check(p) {
  try {
    const r = await post(`/api/printers/${p.id}/check`)
    toast(r.message, r.ok ? 'ok' : 'err')
  } catch (e) {
    toastError(e)
  }
}
async function testPrint(p) {
  try {
    await post(`/api/printers/${p.id}/test`)
    toast('Test label sent', 'ok')
  } catch (e) {
    toastError(e)
  }
}
async function remove(p) {
  if (!(await confirmDialog(`Delete printer ${p.name}?`, '', { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/printers/${p.id}`)
    await loadBootstrap()
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="row mb">
      <p class="small muted grow mb0">Network label printers receive ZPL on TCP port 9100 (BIXOLON BPL-Z emulation). Each device can pick its own default printer under "This device".</p>
      <button class="btn primary" type="button" @click="open(null)"><Icon name="plus" size="sm" /> Printer</button>
    </div>
    <div class="card flush">
      <div v-for="p in store.printers" :key="p.id" class="list-item">
        <Icon name="printer" class="muted" />
        <span class="grow"><span class="title">{{ p.name }}<span v-if="p.is_default" class="chip tiny info">default</span></span>
          <span class="sub">{{ p.kind === 'zpl_tcp' ? `${p.host}:${p.port} · ZPL` : 'PDF via browser' }} · {{ p.dpi }} dpi</span></span>
        <button v-if="p.kind === 'zpl_tcp'" class="btn small" type="button" @click="check(p)">Check</button>
        <button class="btn small" type="button" @click="testPrint(p)">Test print</button>
        <button class="btn ghost icon-only small" type="button" @click="open(p)"><Icon name="pencil" size="sm" /></button>
        <button class="btn ghost icon-only small" type="button" @click="remove(p)"><Icon name="delete" size="sm" /></button>
      </div>
      <div v-if="!store.printers.length" class="empty small">No printers. Labels can still be printed as PDF.</div>
    </div>
    <Modal v-if="edit" :title="edit.id ? `Printer: ${edit.name}` : 'New printer'" @close="edit = null">
      <div class="form-grid two">
        <div class="field"><label>Name</label><input v-model="edit.name" /></div>
        <div class="field"><label>Connection</label><select v-model="edit.kind"><option value="zpl_tcp">Network (ZPL, port 9100)</option><option value="browser">Browser / PDF (USB printers)</option></select></div>
        <template v-if="edit.kind === 'zpl_tcp'">
          <div class="field"><label>IP address / host</label><input v-model="edit.host" class="mono" placeholder="192.168.1.50" /></div>
          <div class="field"><label>Port</label><input v-model.number="edit.port" type="number" /></div>
        </template>
        <div class="field"><label>Resolution</label><select v-model.number="edit.dpi"><option :value="203">203 dpi</option><option :value="300">300 dpi</option><option :value="600">600 dpi</option></select></div>
        <div class="field"><label>Default template</label>
          <select v-model="edit.default_template_id"><option :value="null">Per item/location type</option><option v-for="t in store.templates" :key="t.id" :value="t.id">{{ t.name }}</option></select>
        </div>
      </div>
      <fieldset v-if="edit.kind === 'zpl_tcp'">
        <legend>Advanced</legend>
        <div class="form-grid three">
          <div class="field"><label>Media</label><select v-model="edit.options.media"><option value="gap">Gap labels</option><option value="mark">Black mark</option><option value="continuous">Continuous</option><option value="">Printer setting</option></select></div>
          <div class="field"><label>Print mode</label><select v-model="edit.options.print_mode"><option value="">Printer setting</option><option value="direct">Direct thermal</option><option value="transfer">Thermal transfer</option></select></div>
          <div class="field"><label>Darkness 0-30</label><input v-model="edit.options.darkness" type="number" min="0" max="30" placeholder="printer" /></div>
          <div class="field"><label>Speed (ips)</label><input v-model="edit.options.speed" type="number" min="1" max="14" placeholder="printer" /></div>
          <div class="field"><label>Rotate</label><select v-model.number="edit.options.rotate"><option :value="0">0°</option><option :value="90">90°</option><option :value="180">180°</option><option :value="270">270°</option></select></div>
          <div class="field"><label>Shift X / Y (dots)</label><div class="input-group"><input v-model.number="edit.options.offset_x_dots" type="number" /><input v-model.number="edit.options.offset_y_dots" type="number" /></div></div>
        </div>
      </fieldset>
      <label class="check"><input v-model="edit.is_default" type="checkbox" /> Default printer</label>
      <label class="check"><input v-model="edit.is_active" type="checkbox" /> Active</label>
      <template #footer>
        <button class="btn" type="button" @click="edit = null">Close</button>
        <button class="btn primary" type="button" :disabled="busy || !edit.name" @click="save">Save</button>
      </template>
    </Modal>
  </div>
</template>
