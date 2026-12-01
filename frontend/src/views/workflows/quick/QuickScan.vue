<script setup>
// Quick scan, screen Q2 (design F2): scan device after device without touching the screen. The counter, a banner that
// answers each scan (colored, with Undo where it helps), the context the next devices get (each chip changes it: for
// all devices or only new scans), the list newest first with dividers where the parcel, location or type changed, a
// field to type a serial number, and Undo · Review at the bottom (above the phone navigation). Desktop: two columns.
import { computed } from 'vue'
import Icon from '@/components/Icon.vue'
import ScanField from '@/components/ScanField.vue'
import { askedInputsFor, cleanInputs } from '@/lib/fields/naming'
import { dividers, MAX_ROWS, parcelText, refShort, rowChip, rowTitle, short, trackingPrompt, unitTypes, WARN_ROWS } from '@/lib/receive/batch'
import { categoryPath, find } from '@/lib/store'
import { vLiftToasts } from '@/lib/ui'

const props = defineProps({
  batch: { type: Object, required: true },
  wf: { type: Object, required: true },
  banner: { type: Object, default: null }, // {tone, text, action, row}
  flash: { type: Object, default: null }, // {row, at}: the row to flash
  stats: { type: Object, required: true }, // summary()
  nameOf: { type: Function, required: true }, // row -> {name, auto}
})
const emit = defineEmits(['undo', 'review', 'chip', 'row', 'action', 'scan'])

const manual = defineModel('manual', { type: String, default: '' })
const c = computed(() => props.batch.current)
const o = computed(() => props.wf.options)
const tp = computed(() => trackingPrompt(props.wf))
const rows = computed(() => [...props.batch.rows].reverse())
const marks = computed(() => dividers(props.batch))
const typeOf = (id) => find.type(id)

const chips = computed(() => {
  const out = []
  const t = typeOf(c.value.type_id)
  out.push({ kind: 'type', icon: 'shape', text: t?.name || 'Type: set later' })
  const catId = c.value.category_id ?? t?.category_id ?? null
  out.push({ kind: 'category', icon: 'folder', text: catId ? find.category(catId)?.name || categoryPath(catId) : 'No category' })
  if (o.value.location.mode !== 'none') out.push({ kind: 'location', icon: 'map-marker', text: c.value.location?.name || 'No location', fixed: o.value.location.mode === 'fixed' })
  const st = find.status(c.value.status_id ?? o.value.status_id)
  out.push({ kind: 'status', icon: 'flag', text: st?.name || 'Default status' })
  if (tp.value) {
    const tn = c.value.prompts?.[tp.value.key]
    out.push({ kind: 'tracking', icon: 'truck-delivery', text: tn ? short(parcelText(tn), 13) : 'No tracking number' })
  }
  const asked = askedInputsFor(c.value.type_id ? [c.value.type_id] : unitTypes(props.wf).map((x) => x.id))
  if (asked.length) {
    const v = Object.values(cleanInputs(c.value.input, { dropEmpty: true }))
    out.push({ kind: 'input', icon: 'auto-fix', text: v.length ? `Prefix: ${v.join(' · ')}` : 'Prefix: none' })
  }
  return out
})

/** The other codes of a row (not its key value) as small chips: "MAC 00:11:22:AA:BB:CC". */
function codes(r) {
  return Object.entries(r.values || {})
    .filter(([ref, v]) => ref !== r.key_ref && v !== '' && v !== null && v !== undefined)
    .map(([ref, v]) => ({ ref, text: `${refShort(ref, r.type_id)} ${v}` }))
}
function onScan(value, source) {
  emit('scan', value, source)
  manual.value = ''
}
function onEnter(value) {
  if (String(value || '').trim()) emit('scan', String(value).trim(), 'manual')
  manual.value = ''
}
</script>

<template>
  <div class="qscan" data-testid="quick-scan">
    <div class="qs-count" data-testid="quick-count">
      <div class="qs-num-line">
        <span class="qs-num">{{ batch.rows.length }}</span>
        <span class="qs-unit">{{ batch.rows.length === 1 ? 'device' : 'devices' }}</span>
      </div>
      <div class="qs-stats">
        <span v-if="stats.attention" class="chip warn">{{ stats.attention }} need attention</span>
        <span v-if="stats.repeats" class="chip">{{ stats.repeats }} {{ stats.repeats === 1 ? 'repeat' : 'repeats' }} ignored</span>
        <span v-if="stats.exists" class="chip err">{{ stats.exists }} in QuickIMS</span>
        <span v-if="stats.queued" class="chip err">{{ stats.queued }} waiting to be sent</span>
        <span v-if="batch.rows.length >= WARN_ROWS" class="chip warn">{{ MAX_ROWS - batch.rows.length }} left of {{ MAX_ROWS }}</span>
      </div>
    </div>

    <div class="qs-banner" :class="banner ? `tone-${banner.tone}` : 'tone-none'" aria-live="polite" data-testid="quick-banner">
      <span class="qs-banner-text">{{ banner?.text || 'Scan the tracking label, the shelf label or the first serial number.' }}</span>
      <button v-if="banner?.action" class="btn small qs-banner-btn" type="button" data-testid="quick-banner-action" @click="emit('action', banner.action)">{{ banner.action.label }}</button>
    </div>

    <div class="qs-chips" data-testid="quick-context">
      <button v-for="ch in chips" :key="ch.kind" class="chip qs-chip" type="button" :disabled="ch.fixed" :data-chip="ch.kind" @click="emit('chip', ch.kind)">
        <Icon :name="ch.icon" size="sm" /> <span class="truncate">{{ ch.text }}</span>
      </button>
    </div>

    <div class="qs-manual">
      <ScanField v-model="manual" code-mode placeholder="Type a serial number and press Enter" data-testid="quick-manual" @scan="onScan" @enter="onEnter" />
    </div>

    <div class="qs-list" data-testid="quick-list">
      <p v-if="!rows.length" class="muted small qs-empty">No devices yet. Scan the first serial number.</p>
      <div v-for="r in rows" :key="r.key" class="qrow-block">
        <div
          :key="flash?.row === r.key ? `${r.key}-${flash.at}` : r.key"
          class="qrow"
          :class="{ 'qrow-flash': flash?.row === r.key }"
          :data-row="r.key"
          :data-n="r.n"
          role="button"
          tabindex="0"
          @click="emit('row', r.key)"
          @keydown.enter="emit('row', r.key)"
        >
          <span class="qrow-n">#{{ r.n }}</span>
          <div class="qrow-main">
            <div class="qrow-key mono">{{ rowTitle(r) || '—' }}</div>
            <div class="qrow-sub">
              <span v-for="x in codes(r)" :key="x.ref" class="chip tiny qrow-code">{{ x.text }}</span>
              <span v-if="!codes(r).length && nameOf(r).name" class="muted small truncate">{{ nameOf(r).name }}<span v-if="nameOf(r).auto" class="qrow-auto">auto</span></span>
            </div>
          </div>
          <div class="qrow-state">
            <span v-if="r.repeats > 1" class="chip tiny" :title="`Scanned ${r.repeats} times`">×{{ r.repeats }}</span>
            <span class="chip tiny" :class="rowChip(r).cls" :title="rowChip(r).title">
              <Icon v-if="rowChip(r).icon" :name="rowChip(r).icon" size="sm" :class="{ spin: rowChip(r).spin }" /> {{ rowChip(r).text }}
            </span>
          </div>
        </div>
        <div v-for="t in marks.get(r.key) || []" :key="`${r.key}-${t}`" class="qs-divider"><Icon name="arrow-up" size="sm" /> {{ t }}</div>
      </div>
    </div>

    <div v-lift-toasts class="selbar qs-bar">
      <button class="btn" type="button" :disabled="!batch.undo.length" data-testid="quick-undo" @click="emit('undo')"><Icon name="undo" size="sm" /> Undo</button>
      <span class="spacer"></span>
      <button class="btn primary qs-review" type="button" data-testid="quick-review" @click="emit('review')">Review ({{ batch.rows.length }})</button>
    </div>
  </div>
</template>

<style scoped>
.qscan {
  display: grid; gap: 0.75rem; grid-template-columns: minmax(0, 1fr);
  grid-template-areas: 'count' 'banner' 'chips' 'list' 'manual' 'bar';
}
.qs-count { grid-area: count; position: sticky; top: var(--top-h); z-index: 5; background: var(--bg); padding: 0.35rem 0 0.25rem; display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 0.75rem; }
.qs-num-line { display: flex; align-items: baseline; gap: 0.4rem; }
.qs-num { font-size: 2.2rem; font-weight: 800; line-height: 1; font-variant-numeric: tabular-nums; }
.qs-unit { font-weight: 600; color: var(--text-muted); }
.qs-stats { display: flex; flex-wrap: wrap; gap: 0.3rem; }
.qs-banner {
  grid-area: banner; display: flex; align-items: center; gap: 0.5rem; min-height: 52px; padding: 0.55rem 0.75rem; border-radius: var(--radius);
  font-size: 1.1rem; font-weight: 700; border: 1px solid var(--border); background: var(--bg-elev); min-width: 0;
}
.qs-banner-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.qs-banner-btn { flex-shrink: 0; min-height: 36px; }
.tone-none { font-weight: 500; font-size: 0.95rem; color: var(--text-muted); }
.tone-green { background: var(--success-soft); color: var(--success); border-color: transparent; }
.tone-amber { background: var(--warning-soft); color: var(--warning); border-color: transparent; }
.tone-red { background: var(--danger-soft); color: var(--danger); border-color: transparent; }
.tone-blue { background: var(--info-soft); color: var(--accent); border-color: transparent; }
.tone-gray { background: var(--bg-sunken); color: var(--text); border-color: transparent; }
.qs-chips { grid-area: chips; display: flex; flex-wrap: wrap; gap: 0.4rem; min-width: 0; }
.qs-chip { border: 1px solid var(--border-strong); cursor: pointer; font: inherit; font-size: 0.85rem; font-weight: 600; min-height: 36px; padding: 0.25rem 0.7rem; color: var(--text); }
.qs-chip:hover:not(:disabled) { background: var(--bg-hover); }
.qs-chip:disabled { opacity: 0.7; cursor: default; }
.qs-chip .icon { color: var(--text-muted); }
.qs-manual { grid-area: manual; }
.qs-list { grid-area: list; display: flex; flex-direction: column; gap: 0.4rem; min-width: 0; }
.qs-empty { padding: 1rem 0; text-align: center; }
.qrow-block { display: flex; flex-direction: column; gap: 0.4rem; min-width: 0; }
.qrow {
  display: flex; align-items: center; gap: 0.6rem; min-height: 56px; padding: 0.45rem 0.7rem; border-radius: var(--radius);
  border: 1px solid var(--border); background: var(--bg-elev); cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 60px; min-width: 0;
}
.qrow:hover { background: var(--bg-hover); }
.qrow-flash { animation: qrow-flash 0.9s ease-out; }
@keyframes qrow-flash { 0%, 40% { box-shadow: 0 0 0 3px var(--warning); } 100% { box-shadow: 0 0 0 0 transparent; } }
.qrow-n { font-weight: 800; color: var(--text-muted); min-width: 2.4rem; font-variant-numeric: tabular-nums; }
.qrow-main { flex: 1; min-width: 0; }
.qrow-key { font-weight: 800; font-size: 1rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qrow-sub { display: flex; flex-wrap: wrap; gap: 0.25rem; align-items: center; min-width: 0; margin-top: 0.1rem; }
.qrow-code { font-family: var(--mono); font-weight: 600; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.qrow-auto { margin-left: 0.35rem; font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em; }
.qrow-state { display: flex; flex-direction: column; align-items: flex-end; gap: 0.2rem; flex-shrink: 0; }
.qs-divider { display: flex; align-items: center; gap: 0.35rem; font-size: 0.8rem; font-weight: 700; color: var(--text-muted); padding: 0.15rem 0.2rem; }
/* the bottom bar in the page's own colors (the inverted .selbar turns light gray in dark mode), its main button in the
   accent color */
.qs-bar { grid-area: bar; background: var(--bg-elev); color: var(--text); border: 1px solid var(--border-strong); }
.qs-bar .btn { color: var(--text); border-color: var(--border-strong); background: var(--bg-elev); }
.qs-bar .btn:not(.primary):hover:not(:disabled) { background: var(--bg-hover); }
.qs-bar .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast); }
.qs-bar .btn.primary:hover:not(:disabled) { background: var(--accent-strong); }
@media (min-width: 960px) {
  .qscan {
    grid-template-columns: 360px minmax(0, 1fr); align-items: start;
    grid-template-areas: 'count list' 'banner list' 'chips list' 'manual list' 'bar list' 'rest list';
    grid-template-rows: auto auto auto auto auto 1fr;
  }
  .qs-count { position: static; }
  .qs-bar { position: static; background: transparent; color: inherit; box-shadow: none; padding: 0; border: 0; }
}
</style>
