<script setup>
// Quick scan, screen Q4 (design F2): what Confirm did, device by device - Saving…, ✓ and its QuickIMS code (a link),
// Waiting for connection, or the error with Fix · Skip; an operation discarded under Sync with Send again · Skip - and the
// labels: printed, not printed (with Print alone), waiting for the connection. New batch keeps the context for the next
// parcel; Done clears the batch.
import { computed } from 'vue'
import Icon from '@/components/Icon.vue'
import { outcomes, rowProblems, rowTitle } from '@/lib/receive/batch'
import { notPrintedText } from '@/lib/receive/print'
import { vLiftToasts } from '@/lib/ui'

const props = defineProps({
  batch: { type: Object, required: true },
  wf: { type: Object, required: true },
  admin: { type: Boolean, default: false },
  labels: { type: Object, required: true }, // {busy, message, error, unprinted: n, waiting: n, mode}
})
const emit = defineEmits(['print', 'print-alone', 'new-batch', 'done', 'fix', 'skip', 'send-again'])

const sum = computed(() => outcomes(props.batch))
const line = computed(() => {
  const s = sum.value
  const parts = [`${s.applied.length} created`]
  if (s.waiting.length) parts.push(`${s.waiting.length} waiting for the connection`)
  if (s.failed.length) parts.push(`${s.failed.length} failed`)
  if (s.discarded.length) parts.push(`${s.discarded.length} discarded under Sync`)
  const skipped = props.batch.rows.filter((r) => !r.op || r.skip).length
  if (skipped) parts.push(`${skipped} skipped`)
  return parts.join(' · ')
})
const skippedLabels = computed(() => props.batch.print_skipped || [])
// the server's reasons write a dash as " - "; in "<device> – <reason>" one line keeps one dash style
const dashed = (text) => String(text).replace(/ - /g, ' – ')
function why(r) {
  if (r.skip) return 'Skipped'
  return rowProblems(r, props.wf, { admin: props.admin }).skipped || 'Not created'
}
const itemOf = (id) => props.batch.rows.find((r) => r.op?.item?.id === id)
</script>

<template>
  <div class="qresults" data-testid="quick-results">
    <div class="card">
      <h2 class="mb0">{{ sum.waiting.length && !sum.applied.length ? 'Saved on this device' : 'Received' }}</h2>
      <p class="small muted mb0" data-testid="quick-results-line">{{ line }}</p>
    </div>

    <div class="card qres-labels" data-testid="quick-labels">
      <div class="row wrap">
        <Icon name="printer" size="sm" />
        <span class="grow small">
          <template v-if="labels.busy">Printing labels…</template>
          <template v-else-if="labels.message">{{ labels.message }}</template>
          <template v-else-if="labels.mode === 'none'">Labels are not printed automatically in this workflow.</template>
          <template v-else-if="!sum.applied.length">Labels print once the devices are created.</template>
          <template v-else>Labels</template>
        </span>
        <button v-if="labels.unprinted && !labels.busy" class="btn small primary" type="button" data-testid="quick-print-rest" @click="emit('print', 'rest')">Print {{ labels.unprinted }} {{ labels.unprinted === 1 ? 'label' : 'labels' }}</button>
      </div>
      <p v-if="labels.error" class="small error mb0 mt-s">{{ labels.error }}</p>
      <p v-if="labels.waiting" class="small muted mb0 mt-s" data-testid="quick-labels-waiting">{{ labels.waiting }} {{ labels.waiting === 1 ? 'label waits' : 'labels wait' }} for the connection</p>
      <div v-if="skippedLabels.length" class="qres-skipped mt-s" data-testid="quick-labels-skipped">
        <div class="small strong">{{ notPrintedText(skippedLabels.length) }}:</div>
        <div v-for="s in skippedLabels" :key="`${s.id}-${s.code}`" class="qres-skip-row small">
          <span class="grow">{{ itemOf(s.id)?.op?.item?.name || s.code }}<template v-if="s.error"> – {{ dashed(s.error) }}</template></span>
          <button v-if="s.id" class="btn small" type="button" data-testid="quick-print-alone" @click="emit('print-alone', s.id)">Print alone</button>
        </div>
      </div>
    </div>

    <div class="card flush">
      <div v-for="r in batch.rows" :key="r.key" class="result-row" :data-result-row="r.key">
        <template v-if="r.op && !r.skip">
          <span class="state" :class="{ ok: r.op.status === 'applied', err: r.op.status === 'error' || r.op.status === 'discarded', wait: r.op.status === 'queued' || r.op.status === 'new' }">
            <Icon :name="r.op.status === 'applied' ? 'check' : r.op.status === 'error' || r.op.status === 'discarded' ? 'close' : r.op.status === 'new' ? 'refresh' : 'cloud-off-outline'" size="sm" :class="{ spin: r.op.status === 'new' }" />
          </span>
          <div class="grow qres-main">
            <div class="truncate">
              <span class="muted">#{{ r.n }}</span>{{ ' ' }}
              <RouterLink v-if="r.op.item" :to="`/items/${r.op.item.id}`" class="strong">{{ r.op.item.name }}</RouterLink>
              <span v-else class="strong mono">{{ rowTitle(r) }}</span>
              <span v-if="r.op.item" class="code-tag qres-code">{{ r.op.item.code }}</span>
            </div>
            <div class="small" :class="r.op.status === 'error' || r.op.status === 'discarded' ? 'error' : 'muted'">
              <template v-if="r.op.status === 'new'">Saving…</template>
              <template v-else-if="r.op.status === 'queued'">Waiting for connection</template>
              <template v-else-if="r.op.status === 'error'">{{ r.op.error }}</template>
              <template v-else-if="r.op.status === 'discarded'">Discarded under Sync</template>
              <template v-else>{{ rowTitle(r) }}</template>
            </div>
          </div>
          <div v-if="r.op.status === 'error'" class="btn-row qres-act">
            <button class="btn small" type="button" data-testid="quick-fix" @click="emit('fix', r.key)">Fix</button>
            <button class="btn small" type="button" data-testid="quick-skip" @click="emit('skip', r.key)">Skip</button>
          </div>
          <div v-else-if="r.op.status === 'discarded'" class="btn-row qres-act">
            <button class="btn small" type="button" data-testid="quick-send-again" @click="emit('send-again', r.key)">Send again</button>
            <button class="btn small" type="button" data-testid="quick-skip" @click="emit('skip', r.key)">Skip</button>
          </div>
        </template>
        <template v-else>
          <span class="state"><Icon name="minus" size="sm" /></span>
          <div class="grow qres-main">
            <div class="truncate"><span class="muted">#{{ r.n }}</span> <span class="mono">{{ rowTitle(r) }}</span></div>
            <div class="small muted">{{ why(r) }}</div>
          </div>
        </template>
      </div>
    </div>

    <div v-lift-toasts class="selbar qres-bar">
      <button class="btn" type="button" :disabled="!sum.applied.length || labels.busy" data-testid="quick-print-again" @click="emit('print', 'all')"><Icon name="printer" size="sm" /> Print labels again</button>
      <span class="spacer"></span>
      <button class="btn" type="button" data-testid="quick-new-batch" @click="emit('new-batch')">New batch</button>
      <button class="btn primary" type="button" data-testid="quick-done" @click="emit('done')">Done</button>
    </div>
  </div>
</template>

<style scoped>
.qresults { display: flex; flex-direction: column; min-width: 0; }
.qres-labels .icon { color: var(--text-muted); }
.mt-s { margin-top: 0.45rem; }
.qres-skipped { display: flex; flex-direction: column; gap: 0.3rem; }
.qres-skip-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.qres-main { min-width: 0; }
.qres-code { margin-left: 0.35rem; }
.qres-act { flex-shrink: 0; }
/* the bottom bar in the page's own colors (the inverted .selbar turns light gray in dark mode), Done in the accent color */
.qres-bar { flex-wrap: nowrap; background: var(--bg-elev); color: var(--text); border: 1px solid var(--border-strong); }
.qres-bar .btn { white-space: normal; line-height: 1.15; min-height: 44px; text-align: center; color: var(--text); border-color: var(--border-strong); background: var(--bg-elev); }
.qres-bar .btn:not(.primary):hover:not(:disabled) { background: var(--bg-hover); }
.qres-bar .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.qres-bar .btn.primary:hover:not(:disabled) { background: var(--accent-strong); }
@media (min-width: 960px) {
  .qres-bar { position: static; background: transparent; color: inherit; box-shadow: none; padding: 0; border: 0; order: -1; margin-bottom: 1rem; }
}
</style>
