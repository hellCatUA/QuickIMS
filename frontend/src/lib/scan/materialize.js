// Values by field reference ({'ident.serial': 'FOC1', 'f.site': 'WH1'}, from scan rules or Quick scan rows) turned into
// what an item is saved with, and the identity values duplicates and double scans are judged on (design §3.4).
// Pure JavaScript with relative imports: runs in Node.
import { IDENTITY_KINDS } from '../fields/catalog.js'
import { identityKey } from '../scanner/session.js'

const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
// never identity values: shared by every device of a model, or not about the device (design §3.4)
const NEVER_IDENTITY = new Set(['mpn', 'gtin', 'model', 'other', 'tracking'])

const isEmpty = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && !v.length)
// a field with "Find by scanning" on is mirrored into an identifier by the server (code fields default to on)
const mirrored = (f) => (f.lookup === undefined || f.lookup === null ? f.type === 'code' : !!f.lookup)

/**
 * {ref: value} -> {attributes, identifiers} for an item of a type whose effective field definitions are `fields`:
 * - f.<key> -> attributes[key] (a key the type does not define is kept as an extra field, like workflow answers);
 * - ident.<kind> -> attributes[kind] when the fields have a code or text field with that key - and, when that field
 *   has "Find by scanning" off (no mirror), also an identifier, so a scan still finds the item - else an identifier
 *   {kind, value}. When f.<kind> filled that field with another value, the ident value becomes an identifier.
 * - ignore (and anything else) -> dropped. Empty values are left out.
 */
export function materialize(values, fields = []) {
  const byKey = new Map((Array.isArray(fields) ? fields : []).filter((f) => f && f.key).map((f) => [f.key, f]))
  const entries = Object.entries(values && typeof values === 'object' ? values : {})
  const attributes = {}
  const identifiers = []
  for (const [ref, value] of entries) {
    if (!ref.startsWith('f.') || isEmpty(value)) continue
    const key = ref.slice(2)
    if (FIELD_KEY_RE.test(key)) attributes[key] = typeof value === 'string' ? value.trim() : value
  }
  for (const [ref, raw] of entries) {
    if (!ref.startsWith('ident.') || isEmpty(raw)) continue
    const kind = ref.slice('ident.'.length)
    if (!KIND_RE.test(kind)) continue
    const value = String(raw).trim()
    const f = byKey.get(kind)
    if (f && (f.type === 'code' || f.type === 'text') && (isEmpty(attributes[kind]) || String(attributes[kind]) === value)) {
      attributes[kind] = value
      if (!mirrored(f)) identifiers.push({ kind, value })
      continue
    }
    identifiers.push({ kind, value })
  }
  return { attributes, identifiers }
}

/**
 * The identity values among {ref: value} -> [{kind, value, key}], key = identityKey(kind, value) = kind + ':' +
 * normalizeIdentifier(value, kind). Identity kinds: IDENTITY_KINDS (serial, mac, imei, asset), the keys of fields
 * marked unique, and extraKinds (Quick scan's key reference) - from ident.<kind> and f.<key> values alike; never mpn,
 * gtin, model, other or tracking. One entry per key, in the order of the values.
 */
export function identityOf(values, fields = [], { extraKinds = [] } = {}) {
  const kinds = new Set(IDENTITY_KINDS)
  for (const f of Array.isArray(fields) ? fields : []) if (f?.unique && KIND_RE.test(f.key || '')) kinds.add(f.key)
  for (const k of Array.isArray(extraKinds) ? extraKinds : []) if (KIND_RE.test(k || '')) kinds.add(k)
  for (const k of NEVER_IDENTITY) kinds.delete(k)
  const out = []
  const seen = new Set()
  for (const [ref, raw] of Object.entries(values && typeof values === 'object' ? values : {})) {
    const kind = ref.startsWith('ident.') ? ref.slice('ident.'.length) : ref.startsWith('f.') ? ref.slice(2) : ''
    if (!kinds.has(kind) || isEmpty(raw) || typeof raw === 'object') continue
    const value = String(raw).trim()
    const key = identityKey(kind, value)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, value, key })
  }
  return out
}
