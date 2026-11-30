// Shared helpers for workflow runners.
import { computed, reactive, ref } from 'vue'
import { normalizeCode } from '@/lib/codes'
import { opState, submitOp } from '@/lib/offline/queue'
import { createScanSession } from '@/lib/scanner/session'
import { feedback, uuid } from '@/lib/ui'

/**
 * Running list of actions done in this workflow session (newest first), and the run's scanning session (design F5):
 * run(..., {keys, tag}) notes what an action was done for (e.g. 'item:51'; a newer action for the same key takes it
 * over) and keeps `tag` on its row (e.g. where it went), and repeatOf(keys) finds the latest action of this run for one
 * of those keys that is done or on its way - a repeat is then not sent again. An action that failed (or was discarded
 * under Sync) is forgotten: errors do not mark the item as done. clearRun() starts a new session.
 */
export function useOpLog() {
  const rows = ref([])
  const session = createScanSession() // keys -> row key
  const byRow = new Map() // row key -> row, for the rows with keys

  async function run(type, payload, label, sub = '', { keys = [], tag = null } = {}) {
    const row = reactive({ key: uuid(), label, sub, tag, status: 'sending', error: null, result: null, opId: null })
    rows.value.unshift(row)
    if (keys.length) {
      session.note(keys, row.key) // from now: a repeat while it is being sent is not sent twice
      byRow.set(row.key, row)
    }
    const out = await submitOp(type, payload, label)
    row.opId = out.opId
    row.status = out.status === 'duplicate' ? 'applied' : out.status
    row.error = out.error || null
    row.result = out.result || null
    if (row.status === 'error') {
      forgetRow(row.key)
      feedback.error()
    } else if (row.status === 'queued') feedback.warn()
    else feedback.ok()
    return row
  }

  function forgetRow(key) {
    session.forget(key)
    byRow.delete(key)
  }

  /** An earlier action of this run for one of `keys` that is done, queued or being sent: {row, state, count} (count =
   * scans of it in this run, this one included), else null. */
  function repeatOf(keys) {
    for (;;) {
      const hit = session.check(keys)
      if (!hit) return null
      const row = byRow.get(hit.ref)
      const state = row ? stateOf(row).status : 'error'
      if (state !== 'error') return { row, state, count: hit.count }
      forgetRow(hit.ref) // failed or discarded since: not done
    }
  }

  function clearRun() {
    session.clear()
    byRow.clear()
  }

  /** Status of a row, following the queue when it was queued. */
  function stateOf(row) {
    if (row.status !== 'queued' || !row.opId) return row
    const s = opState(row.opId)
    if (!s) return row
    if (s.status === 'applied') return { ...row, status: 'applied', result: s.result }
    if (s.status === 'error') return { ...row, status: 'error', error: s.error }
    if (s.status === 'discarded') return { ...row, status: 'error', error: 'Discarded under Sync' }
    return row
  }

  const counts = computed(() => {
    const c = { applied: 0, queued: 0, error: 0 }
    for (const r of rows.value) {
      const s = stateOf(r).status
      if (s in c) c[s]++
    }
    return c
  })

  return { rows, run, stateOf, counts, repeatOf, clearRun }
}

/** The key of what a scan acts on in a run: the resolved item (or location), else - offline, not known on this device -
 * the normalized code. */
export function targetKey(hit, value) {
  if (hit?.entity_type === 'item' || hit?.entity_type === 'location') return `${hit.entity_type}:${hit.id}`
  return `code:${normalizeCode(value)}`
}

/** The sound a repeat played before v2 when "Play it in" leaves its place out: the outcome of the action it repeats. */
export const outcomeSound = (state) => (state === 'applied' ? 'ok' : 'warn')

/** Put prompt answers into an operation payload. */
export function applyPrompts(prompts, values, payload) {
  for (const p of prompts) {
    const v = values[p.key]
    if (v === undefined || v === null || String(v).trim() === '') continue
    if (p.target === 'attribute') payload.attributes = { ...(payload.attributes || {}), [p.key]: v }
    else if (p.target === 'identifier') payload.identifiers = [...(payload.identifiers || []), { kind: p.identifier_kind || 'tracking', value: String(v).trim() }]
    else payload.note = [payload.note, `${p.label}: ${v}`].filter(Boolean).join(' · ')
  }
  return payload
}

export function missingRequired(prompts, values) {
  return prompts.filter((p) => p.required && (values[p.key] === undefined || String(values[p.key]).trim() === '')).map((p) => p.label)
}

export function defaultsFor(prompts) {
  const out = {}
  for (const p of prompts) {
    if (p.default === '{{today}}' || (p.type === 'date' && p.default === 'today')) out[p.key] = new Date().toISOString().slice(0, 10)
    else if (p.default !== undefined && p.default !== null) out[p.key] = p.default
  }
  return out
}

// Remember recently used names for "hand out to" fields on this device.
const PEOPLE_KEY = 'qims.people'
export function recentPeople() {
  try {
    return JSON.parse(localStorage.getItem(PEOPLE_KEY) || '[]')
  } catch {
    return []
  }
}
export function rememberPerson(name) {
  const list = [name, ...recentPeople().filter((n) => n !== name)].slice(0, 30)
  try {
    localStorage.setItem(PEOPLE_KEY, JSON.stringify(list))
  } catch {
    /* ignore */
  }
}
