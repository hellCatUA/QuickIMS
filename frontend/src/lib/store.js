// Global app state: signed-in user, reference data (types, statuses, workflows, ...).
// Reference data is cached in IndexedDB so the app can start without a connection.
import { reactive } from 'vue'
// Relative imports carry their extension, so the field catalog (lib/fields) also loads in Node tests.
import { get, setCsrf } from './api.js'
import { isFramed } from './embedded.js'
import { kvGet, kvSet } from './offline/idb.js'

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
  scanRules: [],
  ready: false,
  fromCache: false,
  // only inside a frame: a top-level tab opened at the External sites URL (?embedded=1) is a normal tab
  embedded: isFramed(),
})

// A bootstrap cached by an older QuickIMS lacks the v2 keys: read them with their defaults.
const withNaming = (t) => ({ ...t, naming: { ...(t.naming || {}), inputs: Array.isArray(t.naming?.inputs) ? t.naming.inputs : [] } })
const withCategoryV2 = (c) => ({ ...c, short_name: c.short_name ?? '', label_template_id: c.label_template_id ?? null })
const withStatusV2 = (s) => ({ ...s, label_template_id: s.label_template_id ?? null })

function apply(d) {
  store.me = d.me
  setCsrf(d.me?.csrf_token || null)
  store.config = d.config || {}
  store.statuses = (d.statuses || []).map(withStatusV2)
  store.categories = (d.categories || []).map(withCategoryV2)
  store.itemTypes = (d.item_types || []).map(withNaming)
  store.locationTypes = d.location_types || []
  store.workflows = d.workflows || []
  store.templates = d.label_templates || []
  store.printers = d.printers || []
  store.scanRules = Array.isArray(d.scan_rules) ? d.scan_rules : []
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

/** The categories from ``id`` up to the root (cycle-safe). */
function categoryChainUp(id) {
  const out = []
  const seen = new Set()
  let c = find.category(id)
  while (c && !seen.has(c.id)) {
    seen.add(c.id)
    out.push(c)
    c = c.parent_id ? find.category(c.parent_id) : null
  }
  return out
}

/** The category's short name for names and labels: its own, else the nearest parent's, else ''. */
export function categoryShortName(id) {
  for (const c of categoryChainUp(id)) if (c.short_name) return String(c.short_name)
  return ''
}

/** The label template the category chooses: its own, else the nearest parent's, else null. */
export function categoryTemplateId(id) {
  for (const c of categoryChainUp(id)) if (c.label_template_id != null) return c.label_template_id
  return null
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
