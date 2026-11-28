// Shared helpers for workflow runners.
import { computed, reactive, ref } from 'vue'
import { opState, submitOp } from '@/lib/offline/queue'
import { feedback, uuid } from '@/lib/ui'

/** Running list of actions done in this workflow session (newest first). */
export function useOpLog() {
  const rows = ref([])

  async function run(type, payload, label, sub = '') {
    const row = reactive({ key: uuid(), label, sub, status: 'sending', error: null, result: null, opId: null })
    rows.value.unshift(row)
    const out = await submitOp(type, payload, label)
    row.opId = out.opId
    row.status = out.status === 'duplicate' ? 'applied' : out.status
    row.error = out.error || null
    row.result = out.result || null
    if (row.status === 'error') feedback.error()
    else if (row.status === 'queued') feedback.warn()
    else feedback.ok()
    return row
  }

  /** Status of a row, following the queue when it was queued. */
  function stateOf(row) {
    if (row.status !== 'queued' || !row.opId) return row
    const s = opState(row.opId)
    if (!s) return row
    if (s.status === 'applied') return { ...row, status: 'applied', result: s.result }
    if (s.status === 'error') return { ...row, status: 'error', error: s.error }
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

  return { rows, run, stateOf, counts }
}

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
