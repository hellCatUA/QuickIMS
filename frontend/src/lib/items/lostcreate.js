// The item form's "Check the Items list" after a Create whose answer was lost (views/ItemForm.vue): QuickIMS may have
// made the item, so the form looks for it in place and stays as it is. What counts as that item:
//   1. lookup - the form's identifying codes: its QuickIMS label code, the values of its fields for serial number, MAC
//      address, IMEI and asset tag and of fields marked unique (with "Find by scanning"), and other codes of those
//      kinds, looked up together (POST /api/lookup/batch). An identifying code belongs to one item, so an item found by
//      one of them is the one (any kind of that set counts, as in Quick scan's check).
//   2. search - such a field without "Find by scanning" stores no code to look up: the Items list search finds its
//      value, and an item whose field holds that value (compared as the server compares codes) counts.
//   3. recent - a form without identifying codes (a box of cables with its part number, a device without its serial
//      number): the items of its type made since the lost Create with the same values (and the same name, when one
//      was typed), each shown with the time it was made, for the user to judge.
// Part numbers, product barcodes and tracking numbers never identify an item on their own: many items share them.
// Pure module (one relative import, no Vue, no store): runs in Node (scripts/test-lostcreate.mjs).
import { normalizeIdentifier } from '../codes.js'

const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const str = (v) => String(v ?? '').trim()
const has = (v) => (Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && v !== false && str(v) !== '')
const scalar = (v) => ['string', 'number'].includes(typeof v)
const kindOf = (key) => (KIND_RE.test(key || '') ? key : 'other')
const words = (v) => str(v).replace(/\s+/g, ' ').toLowerCase()
const codeOf = (value, kind) => normalizeIdentifier(str(value), kind)

/** How long before the lost Create (by the server's clock) an item may have been made and still count. */
export const RECENT_SLACK_MS = 2 * 60 * 1000

/** The keys of fields marked unique in these item types and categories (they identify an item, like a serial number). */
export function uniqueKeys(owners = []) {
  const out = new Set()
  for (const o of owners) for (const f of o?.fields || []) if (f?.unique && KIND_RE.test(f.key || '')) out.add(f.key)
  return [...out]
}

/**
 * What to look for. form: {code, name, attributes, identifiers: [{kind, value}]}; fields: the form's effective fields
 * ([{key, label, type, lookup}]); kinds: the identity kinds (serial, mac, imei, asset and the keys of fields marked
 * unique); label(kind): the name of a kind.
 * -> {lookup: [{kind, value, label}], search: [{key, kind, value, label}],
 *     recent: {hint, name, values: [{key, type, value}]} | null (only when there is nothing to look up or search)}
 */
export function checkPlan(form, fields = [], kinds = [], label = (kind) => kind) {
  const identity = new Set(kinds)
  const attrs = form?.attributes || {}
  const lookup = []
  const search = []
  const seen = new Set()
  const add = (list, entry) => {
    const id = `${entry.kind}:${codeOf(entry.value, entry.kind === 'code' ? 'other' : entry.kind)}`
    if (seen.has(id)) return
    seen.add(id)
    list.push(entry)
  }
  if (has(form?.code) && scalar(form.code)) add(lookup, { kind: 'code', value: str(form.code), label: 'QuickIMS label code' })
  for (const f of fields) {
    const v = attrs[f?.key]
    if (!identity.has(f?.key) || !has(v) || !scalar(v)) continue
    const entry = { key: f.key, kind: f.key, value: str(v), label: f.label || label(f.key) }
    add(f.lookup ? lookup : search, entry)
  }
  for (const i of form?.identifiers || []) {
    if (i && identity.has(i.kind) && has(i.value) && scalar(i.value)) add(lookup, { kind: i.kind, value: str(i.value), label: label(i.kind) })
  }
  if (lookup.length || search.length) return { lookup, search, recent: null }
  const values = fields.filter((f) => f?.key && has(attrs[f.key])).map((f) => ({ key: f.key, type: f.type || 'text', value: attrs[f.key] }))
  const firstCode = values.find((v) => v.type === 'code' && scalar(v.value))
  const firstOther = (form?.identifiers || []).find((i) => i && has(i.value) && scalar(i.value))
  const name = scalar(form?.name) ? str(form.name) : ''
  const hint = str(firstCode?.value ?? firstOther?.value ?? name)
  return { lookup, search, recent: { hint, name, values } }
}

/**
 * The items POST /api/lookup/batch found for the lookup entries: by the QuickIMS label code only as that code, by an
 * identifying code through any kind of the identity set (never through a QuickIMS code).
 * -> [{id, code, name, label, value}] (each item once, in the order of the entries)
 */
export function foundByLookup(results, lookup = [], kinds = []) {
  const identity = new Set(kinds)
  const out = []
  for (const e of lookup) {
    for (const it of results?.[e.value]?.items || []) {
      if (!it?.id || out.some((o) => o.id === it.id)) continue
      const counts = e.kind === 'code' ? it.kind === 'code' : it.kind !== 'code' && identity.has(it.kind)
      if (counts) out.push({ id: it.id, code: str(it.code), name: str(it.name), label: e.label, value: e.value })
    }
  }
  return out
}

/** The items of an Items list search whose field holds the entry's value. -> [{id, code, name, label, value}] */
export function foundBySearch(items, entry) {
  if (!entry) return []
  const kind = kindOf(entry.key)
  const want = codeOf(entry.value, kind)
  return (Array.isArray(items) ? items : [])
    .filter((it) => it?.id && scalar(it.attributes?.[entry.key]) && has(it.attributes[entry.key]) && codeOf(it.attributes[entry.key], kind) === want)
    .map((it) => ({ id: it.id, code: str(it.code), name: str(it.name), label: entry.label, value: entry.value }))
}

/** Two values of one field compared as the item would store them. */
function sameValue(stored, value, { key, type }) {
  if (Array.isArray(value)) return Array.isArray(stored) && JSON.stringify(value.map(str).sort()) === JSON.stringify(stored.map(str).sort())
  if (typeof value === 'boolean') return !!stored === value
  if (type === 'number' || type === 'integer') return str(stored) !== '' && Number(stored) === Number(value)
  if (type === 'code') return codeOf(stored, kindOf(key)) === codeOf(value, kindOf(key))
  return words(stored) === words(value)
}

/**
 * The earliest moment (ms, the server's clock when known) an item may have been made by the lost Create: the time since
 * the Create was sent, counted back from the server's Date (so a phone whose clock is off still finds it), less
 * RECENT_SLACK_MS. lostAt and now: this device's clock; serverNow: the server's Date of the answer (NaN when unknown).
 */
export function recentSince({ lostAt = 0, now = Date.now(), serverNow = NaN } = {}) {
  const elapsed = lostAt > 0 ? Math.max(0, now - lostAt) : 0
  return (Number.isFinite(serverNow) ? serverNow : now) - elapsed - RECENT_SLACK_MS
}

/**
 * The items (of the form's type, newest first, from GET /api/items) made since `since` with the form's values and, when
 * a name was typed, that name. -> [{id, code, name, created_at}]
 */
export function foundRecent(items, recent, since = 0) {
  if (!recent) return []
  return (Array.isArray(items) ? items : [])
    .filter((it) => {
      const at = Date.parse(it?.created_at || '')
      if (!it?.id || !(at >= since)) return false
      if (recent.name && words(it.name) !== words(recent.name)) return false
      return recent.values.every((v) => sameValue(it.attributes?.[v.key], v.value, v))
    })
    .map((it) => ({ id: it.id, code: str(it.code), name: str(it.name), created_at: it.created_at }))
}

/** Found items of several lists, each once (the first entry wins). */
export function mergeFound(...lists) {
  const out = []
  for (const list of lists) for (const it of list || []) if (it?.id && !out.some((o) => o.id === it.id)) out.push(it)
  return out
}
