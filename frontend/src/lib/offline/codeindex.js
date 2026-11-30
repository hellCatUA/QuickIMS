// Local copy of "which code belongs to what", so scanning works without a connection.
// Refreshed from /api/sync/index (ETag) and patched with results of our own operations.
import { reactive } from 'vue'
import { api } from '../api'
import { scanCandidates } from '../codes'
import { identityOf } from '../scan/materialize'
import { find, itemFields } from '../store'
import { detectTracking } from '../tracking'
import { kvGet, kvSet } from './idb'

// reservedKnown: the index has the list of pre-printed QuickIMS codes not used yet (an index saved by an older version
// has not; then nobody can tell offline whether a code is a pre-printed label, and the routing stays as before v2).
export const codeIndex = reactive({ ready: false, etag: null, syncedAt: null, items: 0, locations: 0, error: null, reservedKnown: false })

let items = new Map() // id -> {id, code, name, type_id, status_id, location_id, category_id, quantity}
let locations = new Map() // id -> {id, code, name, parent_id, type_id}
let byCode = new Map() // CODE -> {entity_type, id}
let byIdent = new Map() // value_norm -> [{entity_type, id, kind}]
let reserved = null // Set of reserved codes (pre-printed labels not used yet), null = not known

function build(data) {
  items = new Map()
  locations = new Map()
  byCode = new Map()
  byIdent = new Map()
  for (const [id, code, name, type_id, status_id, location_id, category_id, quantity] of data.items || []) {
    items.set(id, { id, code, name, type_id, status_id, location_id, category_id, quantity })
    byCode.set(code, { entity_type: 'item', id })
  }
  for (const [id, code, name, parent_id, type_id] of data.locations || []) {
    locations.set(id, { id, code, name, parent_id, type_id })
    byCode.set(code, { entity_type: 'location', id })
  }
  for (const [value, entity_type, id, kind] of data.identifiers || []) addIdent(value, entity_type, id, kind)
  reserved = Array.isArray(data.reserved) ? new Set(data.reserved.filter((c) => typeof c === 'string')) : null
  codeIndex.etag = data.etag || null
  codeIndex.items = items.size
  codeIndex.locations = locations.size
  codeIndex.reservedKnown = reserved !== null
  codeIndex.ready = true
}

function addIdent(value, entity_type, id, kind) {
  if (!value) return
  if (!byIdent.has(value)) byIdent.set(value, [])
  const refs = byIdent.get(value)
  if (!refs.some((r) => r.entity_type === entity_type && r.id === id && r.kind === kind)) refs.push({ entity_type, id, kind })
}

export async function loadIndexFromCache() {
  try {
    const data = await kvGet('codeindex')
    if (data) {
      build(data)
      codeIndex.syncedAt = data.syncedAt || null
    }
  } catch {
    /* no cache */
  }
}

// Results of our own operations, for a while: a refresh whose answer was made before they were applied must not lose
// them (the new serials of a Quick scan batch must be found offline at once).
let notes = [] // [{at, result}]

let refreshing = null
export function refreshIndex() {
  if (refreshing) return refreshing
  refreshing = (async () => {
    const started = Date.now()
    try {
      const headers = codeIndex.etag ? { 'If-None-Match': codeIndex.etag } : {}
      const res = await api('GET', '/api/sync/index', undefined, { raw: true, headers })
      if (res.status !== 304) {
        const data = await res.json()
        data.syncedAt = new Date().toISOString()
        build(data)
        notes = notes.filter((n) => n.at >= started)
        for (const n of notes) applyResult(n.result)
        if (notes.length) saveLater()
        else kvSet('codeindex', data).catch(() => {})
      }
      codeIndex.syncedAt = new Date().toISOString()
      codeIndex.error = null
    } catch (e) {
      codeIndex.error = e.message
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

// The index as /api/sync/index sends it, from what this device knows now (saved after our own operations changed it,
// so a reload without a connection still knows the items it just received).
function snapshot() {
  return {
    etag: codeIndex.etag,
    syncedAt: codeIndex.syncedAt,
    items: [...items.values()].map((i) => [i.id, i.code, i.name, i.type_id, i.status_id, i.location_id, i.category_id, i.quantity]),
    locations: [...locations.values()].map((l) => [l.id, l.code, l.name, l.parent_id, l.type_id]),
    identifiers: [...byIdent].flatMap(([value, refs]) => refs.map((r) => [value, r.entity_type, r.id, r.kind])),
    ...(reserved ? { reserved: [...reserved] } : {}),
  }
}
let saveTimer = null
function saveLater() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (codeIndex.ready) kvSet('codeindex', snapshot()).catch(() => {})
  }, 2000)
}

export function locationPath(id, sep = ' / ') {
  const names = []
  const seen = new Set()
  let cur = locations.get(id)
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    names.unshift(cur.name)
    cur = locations.get(cur.parent_id)
  }
  return names.join(sep)
}

export const localItem = (id) => items.get(id)
export const localLocation = (id) => locations.get(id)

/** Whether a scanned code is a reserved pre-printed QuickIMS label not used yet: true | false, or null when this device
 * does not know the reserved codes (an index saved by an older version). */
export function isReserved(raw) {
  if (!reserved) return null
  const code = scanCandidates(String(raw ?? '')).internal
  return !!code && reserved.has(code)
}

function itemEntry(it, how, kind = null) {
  return {
    entity_type: 'item',
    id: it.id,
    match: how,
    identifier_kind: kind,
    offline: true,
    item: {
      id: it.id, code: it.code, name: it.name, quantity: it.quantity,
      type: it.type_id ? { id: it.type_id } : null, status: it.status_id ? { id: it.status_id } : null,
      category: it.category_id ? { id: it.category_id } : null,
      location: it.location_id ? { id: it.location_id, name: locations.get(it.location_id)?.name, path: locationPath(it.location_id) } : null,
    },
  }
}
function locationEntry(loc, how, kind = null) {
  return {
    entity_type: 'location', id: loc.id, match: how, identifier_kind: kind, offline: true,
    location: { id: loc.id, code: loc.code, name: loc.name, type: loc.type_id ? { id: loc.type_id } : null,
                path: locationPath(loc.parent_id), full_path: locationPath(loc.id) },
  }
}

/** The values a scan is looked up by (as the server's lookup(): the code's variants and tracking numbers in it). */
function lookupValues(c, raw) {
  const tracking = detectTracking(c.text || raw)
  const values = [...c.values]
  for (const t of tracking) {
    const tn = t.tracking_number.replace(/\s+/g, '').toUpperCase()
    if (!values.includes(tn)) values.push(tn)
  }
  return { values, tracking }
}

/** Same response shape as GET /api/lookup, built from the local index. */
export function localLookup(raw) {
  const c = scanCandidates(raw)
  const matches = []
  const seen = new Set()
  const push = (entry) => {
    const key = `${entry.entity_type}:${entry.id}`
    if (!seen.has(key)) {
      seen.add(key)
      matches.push(entry)
    }
  }
  const direct = byCode.get(c.internal)
  if (direct?.entity_type === 'item' && items.has(direct.id)) push(itemEntry(items.get(direct.id), 'internal'))
  if (direct?.entity_type === 'location' && locations.has(direct.id)) push(locationEntry(locations.get(direct.id), 'internal'))
  let { values, tracking } = lookupValues(c, raw)
  for (const v of values) {
    for (const ref of byIdent.get(v) || []) {
      if (ref.entity_type === 'item' && items.has(ref.id)) push(itemEntry(items.get(ref.id), 'identifier', ref.kind))
      else if (ref.entity_type === 'location' && locations.has(ref.id)) push(locationEntry(locations.get(ref.id), 'identifier', ref.kind))
      else if (ref.entity_type === 'item_type') push({ entity_type: 'item_type', id: ref.id, match: 'identifier', identifier_kind: ref.kind, offline: true, item_type: { id: ref.id } })
    }
  }
  if (matches.length) {
    tracking = tracking.filter((t) => t.strength !== 'weak')
    if (matches.some((m) => m.match === 'internal')) tracking = []
  }
  // reserved_code as the server answers it (a reserved code that matches nothing); reserved_known: false = the index
  // cannot tell (saved by an older version), so reserved_code false means "not known" then
  const reservedCode = !matches.length && !!c.internal && !!reserved?.has(c.internal)
  return {
    query: raw, text: c.text, matches, tracking, gs1: [], reserved_code: reservedCode, reserved_known: reserved !== null,
    internal_candidate: c.internal, suggestions: [], offline: true,
  }
}

function typeShort(id) {
  const t = find.type(id)
  return t ? { id: t.id, name: t.name, icon: t.icon, color: t.color, tracking: t.tracking, unit: t.unit } : { id }
}

/**
 * Same response shape as POST /api/lookup/batch, built from the local index:
 * {results: {code: {items: [{id, code, name, kind}], location, item_type, reserved}}, offline: true, reserved_known}.
 */
export function localLookupMany(codes) {
  const results = {}
  for (const code of Array.isArray(codes) ? codes : []) {
    if (typeof code !== 'string' || code in results) continue
    const c = scanCandidates(code)
    const found = []
    const seen = new Set()
    let itemType = null
    const direct = byCode.get(c.internal)
    if (direct?.entity_type === 'item' && items.has(direct.id)) {
      const it = items.get(direct.id)
      found.push({ id: it.id, code: it.code, name: it.name, kind: 'code' })
      seen.add(it.id)
    }
    for (const v of lookupValues(c, code).values) {
      for (const ref of byIdent.get(v) || []) {
        if (ref.entity_type === 'item' && items.has(ref.id) && !seen.has(ref.id)) {
          const it = items.get(ref.id)
          seen.add(it.id)
          found.push({ id: it.id, code: it.code, name: it.name, kind: ref.kind })
        } else if (ref.entity_type === 'item_type' && !itemType) itemType = typeShort(ref.id)
      }
    }
    const loc = direct?.entity_type === 'location' ? locations.get(direct.id) : null
    results[code] = {
      items: found,
      location: loc ? { id: loc.id, code: loc.code, name: loc.name, path: locationPath(loc.id) } : null,
      item_type: itemType,
      reserved: !!c.internal && !!reserved?.has(c.internal),
    }
  }
  return { results, offline: true, reserved_known: reserved !== null }
}

/**
 * Identity values of the receive operations still waiting in this device's queue (Quick scan flags a device that one of
 * them already receives: "Already received - waiting to be sent", design F2 step 6). ops: the queue's operations
 * (queue.items); only receive ops that wait to be sent ('pending') count - a failed one waits for Retry or Discard under
 * Sync. The identity values of each are computed with its own type and category (lib/scan/materialize.js identityOf(),
 * plus its unique_kinds). -> Map identityKey ('serial:2236K0012345') -> {opId, label}
 */
export function queuedIdentities(ops) {
  const out = new Map()
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || op.type !== 'receive' || op.status !== 'pending') continue
    const p = op.payload && typeof op.payload === 'object' ? op.payload : {}
    const fields = itemFields(p.item_type_id, p.category_id)
    const extraKinds = Array.isArray(p.unique_kinds) ? p.unique_kinds : []
    const add = (values) => {
      for (const { key } of identityOf(values, fields, { extraKinds })) if (!out.has(key)) out.set(key, { opId: op.id, label: op.label || '' })
    }
    const attrs = p.attributes && typeof p.attributes === 'object' && !Array.isArray(p.attributes) ? p.attributes : {}
    add(Object.fromEntries(Object.entries(attrs).map(([k, v]) => [`f.${k}`, v])))
    for (const i of Array.isArray(p.identifiers) ? p.identifiers : []) if (i && i.kind && i.value) add({ [`ident.${i.kind}`]: i.value })
  }
  return out
}

/** Expected items for an offline audit. */
export function itemsInSubtree(locationId) {
  const inTree = (id) => {
    const seen = new Set()
    let cur = locations.get(id)
    while (cur && !seen.has(cur.id)) {
      if (cur.id === locationId) return true
      seen.add(cur.id)
      cur = locations.get(cur.parent_id)
    }
    return false
  }
  return [...items.values()].filter((it) => it.location_id && inTree(it.location_id))
}

function applyResult(result) {
  if (result.item) {
    const it = result.item
    items.set(it.id, {
      id: it.id, code: it.code, name: it.name, type_id: it.type?.id ?? null, status_id: it.status?.id ?? null,
      location_id: it.location?.id ?? null, category_id: it.category?.id ?? null, quantity: it.quantity,
    })
    byCode.set(it.code, { entity_type: 'item', id: it.id })
    reserved?.delete(it.code) // a pre-printed label is used once
    // the receive result lists the item's identifiers ([value_norm, kind]): its serials are found offline at once
    for (const pair of Array.isArray(result.identifiers) ? result.identifiers : []) {
      if (Array.isArray(pair) && typeof pair[0] === 'string') addIdent(pair[0], 'item', it.id, typeof pair[1] === 'string' ? pair[1] : 'other')
    }
  }
  if (result.location) {
    const l = result.location
    const prev = locations.get(l.id)
    locations.set(l.id, { id: l.id, code: l.code, name: l.name, parent_id: l.parent_id ?? prev?.parent_id ?? null, type_id: l.type?.id ?? prev?.type_id ?? null })
    byCode.set(l.code, { entity_type: 'location', id: l.id })
  }
  codeIndex.items = items.size
  codeIndex.locations = locations.size
}

/** Keep the local index current with results of operations we just applied. */
export function noteEntity(result) {
  if (!result || typeof result !== 'object') return
  applyResult(result)
  if (!result.item && !result.location) return
  notes.push({ at: Date.now(), result })
  if (notes.length > 1000) notes = notes.slice(-1000)
  saveLater()
}
