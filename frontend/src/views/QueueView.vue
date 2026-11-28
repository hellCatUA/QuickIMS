<script setup>
import Icon from '@/components/Icon.vue'
import { net } from '@/lib/api'
import { codeIndex, refreshIndex } from '@/lib/offline/codeindex'
import { discardOp, flush, queue, retryOp } from '@/lib/offline/queue'
import { confirmDialog, fmtDate, fmtRelative } from '@/lib/ui'

async function discard(op) {
  if (await confirmDialog('Discard this action?', `${op.label || op.type} will not be sent.`, { confirmText: 'Discard', danger: true })) discardOp(op.id)
}
</script>

<template>
  <div class="page narrow">
    <div class="page-head">
      <h1>Sync</h1>
      <button class="btn" type="button" :disabled="queue.flushing || !queue.pending" @click="flush()"><Icon name="cloud-sync" size="sm" :class="{ spin: queue.flushing }" /> Send now</button>
    </div>
    <div class="notice" :class="net.online ? 'ok' : 'warn'">
      <Icon :name="net.online ? 'cloud-check-outline' : 'cloud-off-outline'" size="sm" />
      <div>
        <div class="strong">{{ net.online ? 'Online' : 'Offline' }}</div>
        <div class="small">{{ queue.pending }} waiting · {{ queue.errors }} failed · this device knows {{ codeIndex.items }} items and {{ codeIndex.locations }} locations
          <template v-if="codeIndex.syncedAt"> (updated {{ fmtRelative(codeIndex.syncedAt) }})</template>.
          <a href="#" @click.prevent="refreshIndex()">Refresh</a></div>
        <div v-if="queue.authRequired" class="small error">Your session expired - sign in again, the queue is kept.</div>
      </div>
    </div>

    <div v-if="queue.items.length" class="card flush">
      <div v-for="op in queue.items" :key="op.id" class="result-row">
        <span class="state" :class="op.status === 'error' ? 'err' : 'wait'"><Icon :name="op.status === 'error' ? 'alert' : 'cloud-off-outline'" size="sm" /></span>
        <div class="grow" style="min-width: 0">
          <div class="strong truncate">{{ op.label || op.type }}</div>
          <div class="small" :class="op.status === 'error' ? 'error' : 'muted'">{{ op.status === 'error' ? op.error : 'Waiting for connection' }} · {{ fmtDate(op.performed_at) }}</div>
        </div>
        <button v-if="op.status === 'error'" class="btn small" type="button" @click="retryOp(op.id)">Retry</button>
        <button class="btn ghost icon-only small" type="button" title="Discard" @click="discard(op)"><Icon name="delete" size="sm" /></button>
      </div>
    </div>
    <div v-else class="empty"><Icon name="cloud-check-outline" class="icon" /><p>Nothing waiting. Actions done offline appear here until they are sent.</p></div>

    <template v-if="queue.recent.length">
      <h3 class="mt">Sent in this session</h3>
      <div class="card flush">
        <div v-for="op in queue.recent" :key="op.id" class="result-row">
          <span class="state ok"><Icon name="check" size="sm" /></span>
          <span class="grow truncate">{{ op.label || op.type }}</span>
          <span class="tiny muted">{{ fmtRelative(op.appliedAt) }}</span>
        </div>
      </div>
    </template>
  </div>
</template>
