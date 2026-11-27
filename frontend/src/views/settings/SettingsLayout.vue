<template>
  <div class="page">
    <div class="page-head"><h1>Administration</h1></div>
    <nav class="tabs">
      <RouterLink to="/settings/system">System</RouterLink>
      <RouterLink to="/settings/statuses">Statuses</RouterLink>
      <RouterLink to="/settings/categories">Categories</RouterLink>
      <RouterLink to="/settings/item-types">Item types</RouterLink>
      <RouterLink to="/settings/location-types">Location types</RouterLink>
      <RouterLink to="/settings/workflows">Workflows</RouterLink>
      <RouterLink to="/settings/labels">Label templates</RouterLink>
      <RouterLink to="/settings/printers">Printers</RouterLink>
      <RouterLink to="/settings/users">Users</RouterLink>
      <RouterLink to="/settings/import">Import</RouterLink>
      <RouterLink to="/settings/backup">Backup</RouterLink>
    </nav>
    <RouterView />
  </div>
</template>
