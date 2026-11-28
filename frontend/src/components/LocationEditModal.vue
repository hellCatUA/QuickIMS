<script setup>
// Create or edit a location (name, type, parent, description, custom fields).
import { computed, reactive, ref } from 'vue'
import FieldInputs from './FieldInputs.vue'
import Icon from './Icon.vue'
import LocationPicker from './LocationPicker.vue'
import Modal from './Modal.vue'
import { patch, post } from '@/lib/api'
import { find, store } from '@/lib/store'
import { toastError } from '@/lib/ui'

const props = defineProps({
  location: { type: Object, default: null }, // existing location (edit) or null (create)
  parent: { type: Object, default: null }, // {id, name, path} for create
})
const emit = defineEmits(['saved', 'close'])
const form = reactive({
  name: props.location?.name || '',
  location_type_id: props.location?.type?.id ?? store.locationTypes[0]?.id ?? null,
  description: props.location?.description || '',
  attributes: { ...(props.location?.attributes || {}) },
  code: '',
})
const parentRef = ref(props.parent)
const pick = ref(false)
const errors = ref({})
const busy = ref(false)
const fields = computed(() => find.locationType(form.location_type_id)?.fields || [])

async function save() {
  busy.value = true
  errors.value = {}
  try {
    let loc
    if (props.location) {
      loc = await patch(`/api/locations/${props.location.id}`, {
        name: form.name, location_type_id: form.location_type_id, description: form.description, attributes: form.attributes,
      })
    } else {
      loc = await post('/api/locations', {
        name: form.name, location_type_id: form.location_type_id, parent_id: parentRef.value?.id ?? null,
        description: form.description, attributes: form.attributes, code: form.code || null,
      })
    }
    emit('saved', loc)
  } catch (e) {
    if (e.fieldErrors) errors.value = e.fieldErrors
    toastError(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :title="location ? 'Edit location' : 'New location'" @close="emit('close')">
    <form id="locform" @submit.prevent="save">
      <div class="form-grid two">
        <div class="field required"><label>Name</label><input v-model="form.name" required autofocus /></div>
        <div class="field"><label>Type</label>
          <select v-model="form.location_type_id"><option v-for="t in store.locationTypes" :key="t.id" :value="t.id">{{ t.name }}</option></select>
        </div>
      </div>
      <div v-if="!location" class="field">
        <label>Inside</label>
        <button class="btn" type="button" style="justify-content: flex-start" @click="pick = true"><Icon name="map-marker" size="sm" /> {{ parentRef?.path || parentRef?.name || 'Top level' }}</button>
      </div>
      <div v-if="!location" class="field"><label>Label code (optional)</label><input v-model="form.code" class="mono" placeholder="Scan a pre-printed label or leave empty" /></div>
      <div class="field"><label>Description</label><textarea v-model="form.description" rows="2"></textarea></div>
      <FieldInputs v-if="fields.length" v-model="form.attributes" :fields="fields" :errors="errors" />
    </form>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn primary" form="locform" type="submit" :disabled="busy || !form.name.trim()">Save</button>
    </template>
    <LocationPicker v-if="pick" allow-none @pick="parentRef = $event; pick = false" @close="pick = false" />
  </Modal>
</template>
