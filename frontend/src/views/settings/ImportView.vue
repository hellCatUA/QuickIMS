<script setup>
import { computed, reactive, ref } from 'vue'
import Icon from '@/components/Icon.vue'
import { api, post } from '@/lib/api'
import { loadBootstrap, store } from '@/lib/store'
import { toast, toastError } from '@/lib/ui'

const preview = ref(null)
const mapping = ref({})
const result = ref(null)
const busy = ref(false)
const opts = reactive({
  default_type_id: store.itemTypes[0]?.id ?? null, default_status_id: null, create_types: false, create_categories: true,
  create_statuses: false, create_locations: true, location_type_id: store.locationTypes.find((t) => t.name === 'Shelf')?.id ?? store.locationTypes[0]?.id ?? null,
  update_existing: false, skip_errors: false,
})

const TARGETS = [
  ['ignore', '— ignore —'], ['code', 'QuickIMS code'], ['name', 'Name'], ['type', 'Item type (name)'], ['category', 'Category (A / B)'],
  ['status', 'Status (name)'], ['location', 'Location path (Site / Shelf / Box)'], ['location_code', 'Location code'],
  ['quantity', 'Quantity'], ['notes', 'Notes'], ['assignee', 'Handed to'], ['ident:serial', 'Code: serial'], ['ident:gtin', 'Code: EAN/UPC'],
  ['ident:asset', 'Code: asset tag'], ['ident:mac', 'Code: MAC'], ['ident:imei', 'Code: IMEI'], ['ident:mpn', 'Code: part number'],
  ['ident:tracking', 'Code: tracking number'], ['ident:other', 'Code: other'],
]
const fieldKeys = computed(() => {
  const keys = new Set()
  for (const t of store.itemTypes) for (const f of t.fields) keys.add(f.key)
  for (const c of store.categories) for (const f of c.fields) keys.add(f.key)
  return [...keys].sort()
})

async function upload(file) {
  if (!file) return
  busy.value = true
  result.value = null
  try {
    const fd = new FormData()
    fd.append('file', file, file.name)
    preview.value = await api('POST', '/api/admin/import/preview', fd)
    mapping.value = { ...preview.value.mapping }
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
async function run(dry) {
  busy.value = true
  try {
    result.value = await post('/api/admin/import/run', { token: preview.value.token, mapping: mapping.value, options: opts, dry_run: dry })
    if (!dry && result.value.committed) {
      toast(`Imported: ${result.value.created} new, ${result.value.updated} updated`, 'ok')
      loadBootstrap()
    }
  } catch (e) {
    toastError(e)
  } finally {
    busy.value = false
  }
}
function optionsFor(col) {
  const cur = mapping.value[col]
  const extra = cur?.startsWith('field:') && !fieldKeys.value.includes(cur.slice(6)) ? [[cur, `New field: ${cur.slice(6)}`]] : []
  return [...TARGETS, ...fieldKeys.value.map((k) => [`field:${k}`, `Field: ${k}`]), ...extra]
}
</script>

<template>
  <div>
    <div class="card">
      <h2>Import items from Excel / CSV</h2>
      <p class="small muted">Upload a .xlsx or .csv file (Excel exports with ";" and Windows-1251 encoding work too). The first row must contain the column names.
        Check the mapping, run a test import (nothing is saved), then import.</p>
      <input type="file" accept=".csv,.xlsx,.xlsm,.txt" :disabled="busy" @change="upload($event.target.files[0])" />
    </div>

    <template v-if="preview">
      <div class="card">
        <h3>{{ preview.row_count }} rows · column mapping</h3>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Column</th><th>Goes to</th><th class="hide-mobile">Example</th></tr></thead>
            <tbody>
              <tr v-for="(col, i) in preview.columns" :key="col">
                <td class="strong">{{ col }}</td>
                <td><select v-model="mapping[col]"><option v-for="[v, l] in optionsFor(col)" :key="v" :value="v">{{ l }}</option></select></td>
                <td class="hide-mobile small muted truncate" style="max-width: 16rem">{{ preview.sample.map((r) => r[i]).filter(Boolean).slice(0, 2).join(' · ') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <h3>Options</h3>
        <div class="form-grid two">
          <div class="field"><label>Item type when the file has none</label><select v-model="opts.default_type_id"><option :value="null">—</option><option v-for="t in store.itemTypes" :key="t.id" :value="t.id">{{ t.name }}</option></select></div>
          <div class="field"><label>Status when the file has none</label><select v-model="opts.default_status_id"><option :value="null">Type default</option><option v-for="s in store.statuses" :key="s.id" :value="s.id">{{ s.name }}</option></select></div>
          <div class="field"><label>Type for new locations</label><select v-model="opts.location_type_id"><option v-for="t in store.locationTypes" :key="t.id" :value="t.id">{{ t.name }}</option></select></div>
        </div>
        <div class="row wrap">
          <label class="check"><input v-model="opts.create_locations" type="checkbox" /> Create missing locations</label>
          <label class="check"><input v-model="opts.create_categories" type="checkbox" /> Create missing categories</label>
          <label class="check"><input v-model="opts.create_types" type="checkbox" /> Create missing item types</label>
          <label class="check"><input v-model="opts.create_statuses" type="checkbox" /> Create missing statuses</label>
          <label class="check"><input v-model="opts.update_existing" type="checkbox" /> Update items whose code exists</label>
          <label class="check"><input v-model="opts.skip_errors" type="checkbox" /> Import good rows even if some fail</label>
        </div>
        <div class="btn-row mt">
          <button class="btn" type="button" :disabled="busy" @click="run(true)"><Icon name="eye" size="sm" /> Test import</button>
          <button class="btn primary" type="button" :disabled="busy" @click="run(false)"><Icon name="database-import" size="sm" /> Import</button>
        </div>
      </div>
      <div v-if="result" class="card">
        <div class="notice" :class="result.errors.length ? 'warn' : 'ok'">
          <div>{{ result.dry_run ? 'Test: would create' : result.committed ? 'Created' : 'Nothing saved - would create' }} <strong>{{ result.created }}</strong>, update <strong>{{ result.updated }}</strong>
            <template v-if="result.errors.length">, <strong>{{ result.errors.length }}</strong> rows with problems</template>.</div>
        </div>
        <div v-for="e in result.errors.slice(0, 100)" :key="e.row" class="small"><span class="muted">Row {{ e.row }}:</span> {{ e.error }}</div>
      </div>
    </template>
  </div>
</template>
