<script setup>
import { onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import { api, del, get } from '@/lib/api'
import { can } from '@/lib/store'
import { confirmDialog, toast, toastError } from '@/lib/ui'

const props = defineProps({ entityType: { type: String, required: true }, entityId: { type: Number, required: true } })
const emit = defineEmits(['changed'])
const files = ref([])
const uploading = ref(false)
const camInput = ref(null)
const fileInput = ref(null)

async function load() {
  try {
    files.value = await get('/api/attachments', { entity_type: props.entityType, entity_id: props.entityId })
  } catch {
    /* offline */
  }
}
onMounted(load)

async function upload(list) {
  if (!list?.length) return
  uploading.value = true
  try {
    for (const f of list) {
      const fd = new FormData()
      fd.append('entity_type', props.entityType)
      fd.append('entity_id', String(props.entityId))
      fd.append('file', f, f.name)
      await api('POST', '/api/attachments', fd)
    }
    toast(list.length > 1 ? `${list.length} files attached` : 'File attached', 'ok')
    await load()
    emit('changed')
  } catch (e) {
    toastError(e)
  } finally {
    uploading.value = false
    if (camInput.value) camInput.value.value = ''
    if (fileInput.value) fileInput.value.value = ''
  }
}

async function remove(f) {
  if (!(await confirmDialog('Delete attachment?', f.filename, { confirmText: 'Delete', danger: true }))) return
  try {
    await del(`/api/attachments/${f.id}`)
    await load()
    emit('changed')
  } catch (e) {
    toastError(e)
  }
}
</script>

<template>
  <div>
    <div class="thumbs">
      <div v-for="f in files" :key="f.id" style="position: relative">
        <a :href="f.url" target="_blank" rel="noopener" :title="f.filename">
          <img v-if="f.thumb_url" :src="f.thumb_url" :alt="f.filename" loading="lazy" />
          <span v-else class="file"><Icon name="file-document" /><br />{{ f.filename }}</span>
        </a>
        <button v-if="can.edit()" class="btn ghost icon-only small" style="position: absolute; top: 2px; right: 2px; background: var(--bg-elev)" type="button" title="Delete" @click="remove(f)">
          <Icon name="delete" size="sm" />
        </button>
      </div>
    </div>
    <div v-if="!files.length" class="muted small">No photos or documents.</div>
    <div v-if="can.edit()" class="btn-row mt">
      <input ref="camInput" type="file" accept="image/*" capture="environment" hidden @change="upload([...$event.target.files])" />
      <input ref="fileInput" type="file" multiple hidden @change="upload([...$event.target.files])" />
      <button class="btn small" type="button" :disabled="uploading" @click="camInput.click()"><Icon name="camera" size="sm" /> Take photo</button>
      <button class="btn small" type="button" :disabled="uploading" @click="fileInput.click()"><Icon name="paperclip" size="sm" /> Attach file</button>
      <Icon v-if="uploading" name="refresh" class="spin muted" size="sm" />
    </div>
  </div>
</template>
