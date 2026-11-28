// Global app state: signed-in user, reference data (types, statuses, workflows, ...).
// Reference data is cached in IndexedDB so the app can start without a connection.
import { reactive } from 'vue'
import { get, setCsrf } from './api'
import { kvGet, kvSet } from './offline/idb'

function detectEmbedded() {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
}

export const store = reactive({
  me: null,
  config: {},
  statuses: [],
  categories: [],
  itemTypes: [],
  locationTypes: [],
  workflows: [],
  templates: [],
  printers: [],
  ready: false,
  fromCache: false,
  embedded: detectEmbedded() || new URLSearchParams(location.search).has('embedded'),
})

function apply(d) {
  store.me = d.me
  setCsrf(d.me?.csrf_token || null)
  store.config = d.config || {}
  store.statuses = d.statuses || []
  store.categories = d.categories || []
  store.itemTypes = d.item_types || []
  store.locationTypes = d.location_types || []
  store.workflows = d.workflows || []
  store.templates = d.label_templates || []
  store.printers = d.printers || []
}

/** Returns true when signed in (online or from cache), false when the server says 401. */
export async function loadBootstrap({ allowCache = true } = {}) {
  try {
    const data = await get('/api/bootstrap')
    apply(data)
    store.fromCache = false
    store.ready = true
    kvSet('bootstrap', data).catch(() => {})
    return true
  } catch (e) {
    if (e.status === 401) {
      store.me = null
      return false
    }
    if (e.offline && allowCache) {
      const cached = await kvGet('bootstrap').catch(() => null)
      if (cached) {
        apply(cached)
        store.fromCache = true
        store.ready = true
        return true
      }
    }
    throw e
  }
}

export function clearSession() {
  store.me = null
  setCsrf(null)
  kvSet('bootstrap', null).catch(() => {})
}

const RANK = { viewer: 1, editor: 2, admin: 3 }
export const can = {
  edit: () => (RANK[store.me?.role] || 0) >= 2,
  admin: () => store.me?.role === 'admin',
}

export const find = {
  status: (id) => store.statuses.find((s) => s.id === id),
  type: (id) => store.itemTypes.find((t) => t.id === id),
  category: (id) => store.categories.find((c) => c.id === id),
  locationType: (id) => store.locationTypes.find((t) => t.id === id),
  workflow: (id) => store.workflows.find((w) => w.id === id),
  template: (id) => store.templates.find((t) => t.id === id),
  printer: (id) => store.printers.find((p) => p.id === id),
}

export function categoryPath(id) {
  const parts = []
  const seen = new Set()
  let c = find.category(id)
  while (c && !seen.has(c.id)) {
    seen.add(c.id)
    parts.unshift(c.name)
    c = c.parent_id ? find.category(c.parent_id) : null
  }
  return parts.join(' / ')
}

/** Effective custom fields for an item: category chain + item type (type wins). */
export function itemFields(typeId, categoryId) {
  const t = find.type(typeId)
  const chain = []
  const seen = new Set()
  let c = find.category(categoryId ?? t?.category_id)
  while (c && !seen.has(c.id)) {
    seen.add(c.id)
    chain.unshift(c)
    c = c.parent_id ? find.category(c.parent_id) : null
  }
  const byKey = new Map()
  for (const group of [...chain.map((x) => x.fields || []), t?.fields || []]) {
    for (const f of group) byKey.set(f.key, f)
  }
  return [...byKey.values()]
}

// ---- per-device preferences (this browser only) ------------------------------------------
const DEVICE_KEY = 'qims.device'
export const device = reactive(
  (() => {
    try {
      return { printerId: null, templateItem: null, templateLocation: null, ...JSON.parse(localStorage.getItem(DEVICE_KEY) || '{}') }
    } catch {
      return { printerId: null, templateItem: null, templateLocation: null }
    }
  })(),
)
export function saveDevice() {
  try {
    localStorage.setItem(DEVICE_KEY, JSON.stringify(device))
  } catch {
    /* ignore */
  }
}
export function devicePrinter() {
  return find.printer(device.printerId) || store.printers.find((p) => p.is_default) || null
}
