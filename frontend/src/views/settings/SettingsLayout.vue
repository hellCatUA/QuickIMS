<script setup>
// Administration sections: a tab row that wraps onto a second line where the twelve tabs do not fit in one
// (tablets, narrow windows; a scrolling row would hide Printers, Users, Import or Backup off to the right), and
// on phones a select instead.
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const SECTIONS = [
  ['/settings/system', 'System'],
  ['/settings/statuses', 'Statuses'],
  ['/settings/categories', 'Categories'],
  ['/settings/item-types', 'Item types'],
  ['/settings/scan-rules', 'Scan rules'],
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
.settings-tabs { flex-wrap: wrap; overflow-x: visible; }
.settings-tabs a { padding-left: 0.45rem; padding-right: 0.45rem; } /* all twelve in one row from about 1280 px */
.settings-section { display: none; margin-bottom: 1rem; }
@media (max-width: 719px) {
  .settings-tabs { display: none; }
  .settings-section { display: flex; }
}
</style>
