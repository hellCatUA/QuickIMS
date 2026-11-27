// Local copy of "which code belongs to what", so scanning works without a connection.
// Refreshed from /api/sync/index (ETag) and patched with results of our own operations.
import { reactive } from 'vue'
import { api } from '../api'
import { scanCandidates } from '../codes'
import { detectTracking } from '../tracking'
import { kvGet, kvSet } from './idb'

export const codeIndex = reactive({ ready: false, etag: null, syncedAt: null, items: 0, locations: 0, error: null })

let items = new Map() // id -> {id, code, name, type_id, status_id, location_id, category_id, quantity}
let locations = new Map() // id -> {id, code, name, parent_id, type_id}
let byCode = new Map() // CODE -> {entity_type, id}
let byIdent = new Map() // value_norm -> [{entity_type, id, kind}]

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
  for (const [value, entity_type, id, kind] of data.identifiers || []) {
    if (!byIdent.has(value)) byIdent.set(value, [])
    byIdent.get(value).push({ entity_type, id, kind })
  }
  codeIndex.etag = data.etag || null
  codeIndex.items = items.size
  codeIndex.locations = locations.size
  codeIndex.ready = true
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

let refreshing = null
export function refreshIndex() {
  if (refreshing) return refreshing
  refreshing = (async () => {
    try {
      const headers = codeIndex.etag ? { 'If-None-Match': codeIndex.etag } : {}
      const res = await api('GET', '/api/sync/index', undefined, { raw: true, headers })
      if (res.status !== 304) {
        const data = await res.json()
        data.syncedAt = new Date().toISOString()
        build(data)
        kvSet('codeindex', data).catch(() => {})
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
  let tracking = detectTracking(c.text || raw)
  const values = [...c.values, ...tracking.map((t) => t.tracking_number.replace(/\s+/g, '').toUpperCase())]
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
  return { query: raw, text: c.text, matches, tracking, gs1: [], reserved_code: false, internal_candidate: c.internal, suggestions: [], offline: true }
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

/** Keep the local index current with results of operations we just applied. */
export function noteEntity(result) {
  if (!result) return
  if (result.item) {
    const it = result.item
    items.set(it.id, {
      id: it.id, code: it.code, name: it.name, type_id: it.type?.id ?? null, status_id: it.status?.id ?? null,
      location_id: it.location?.id ?? null, category_id: it.category?.id ?? null, quantity: it.quantity,
    })
    byCode.set(it.code, { entity_type: 'item', id: it.id })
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
