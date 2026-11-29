<script setup>
import Icon from '@/components/Icon.vue'
</script>

<template>
  <div>
    <div class="card">
      <h2>Backup</h2>
      <p>Downloads a consistent snapshot of the database plus all photos and documents as one <code>.tar</code> file.
        The download starts right away and runs while the archive is put together.</p>
      <div class="btn-row">
        <a class="btn primary" href="/api/admin/backup"><Icon name="download" size="sm" /> Download full backup</a>
        <a class="btn" href="/api/admin/backup?include_files=false"><Icon name="database-export" size="sm" /> Database only</a>
      </div>
    </div>
    <div class="card">
      <h2>Restore</h2>
      <p class="small">Stop the container, unpack the archive into the data folder (<code>tar -xf quickims-backup-….tar -C data</code>:
        <code>quickims.db</code> and <code>attachments/</code>), start it again. Older <code>.tar.gz</code> backups unpack the same way.
        The data folder also holds <code>secret_key</code> - keep it, or everyone has to sign in again.</p>
      <h3>Export</h3>
      <p class="small">Items as CSV (opens in Excel): <a href="/api/items/export.csv?include_closed=true">download</a>.</p>
    </div>
  </div>
</template>
