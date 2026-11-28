<script setup>
// Administration sections: a tab row, and on phones a select (eleven tabs do not fit: the ones on the right,
// such as Printers, would only be reachable by swiping the row).
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const SECTIONS = [
  ['/settings/system', 'System'],
  ['/settings/statuses', 'Statuses'],
  ['/settings/categories', 'Categories'],
  ['/settings/item-types', 'Item types'],
  ['/settings/location-types', 'Location types'],
  ['/settings/workflows', 'Workflows'],
  ['/settings/labels', 'Label templates'],
  ['/settings/printers', 'Printers'],
  ['/settings/users', 'Users'],
  ['/settings/import', 'Import'],
  ['/settings/backup', 'Backup'],
]
const route = useRoute()
const router = useRouter()
const current = computed(() => SECTIONS.find(([to]) => route.path === to || route.path.startsWith(to + '/'))?.[0] ?? '')
</script>

<template>
  <div class="page">
    <div class="page-head"><h1>Administration</h1></div>
    <nav class="tabs settings-tabs">
      <RouterLink v-for="[to, label] in SECTIONS" :key="to" :to="to">{{ label }}</RouterLink>
    </nav>
    <div class="field settings-section">
      <label for="settings-section">Section</label>
      <select id="settings-section" :value="current" data-testid="settings-section" @change="router.push($event.target.value)">
        <option v-if="!current" value="" disabled>Choose a section</option>
        <option v-for="[to, label] in SECTIONS" :key="to" :value="to">{{ label }}</option>
      </select>
    </div>
    <RouterView />
  </div>
</template>

<style scoped>
.settings-section { display: none; margin-bottom: 1rem; }
@media (max-width: 719px) {
  .settings-tabs { display: none; }
  .settings-section { display: flex; }
}
</style>
