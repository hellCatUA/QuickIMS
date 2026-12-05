// What a template reads: the item, location and sample contexts of design §3.3, built from plain
// values the same way backend/app/services/fieldctx.py builds them on the server (shared vectors:
// backend/tests/data/context_cases.json), so a preview names and labels like the server.
import { store } from '../store.js'
import { SAMPLES } from './catalog.js'
import { displayValue, fieldSample, isDict } from './values.js'

const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const byId = (list) => Object.fromEntries((list || []).map((x) => [String(x.id), x]))
const get = (map, id) => (id === null || id === undefined || !map ? null : map[String(id)] || null)
const str = (v) => (v === null || v === undefined ? '' : String(v))

/** "YYYY-MM-DD" of a Date (local), a date string or an ISO date-time string; '' for nothing. */
function isoDate(v) {
  if (v === null || v === undefined || v === '') return ''
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  }
  return String(v).slice(0, 10)
}

/** The lookups itemContext() reads, from the bootstrap store: {types, statuses, categories, locationTypes} by id. */
export function storeLookups() {
  return {
    types: byId(store.itemTypes),
    statuses: byId(store.statuses),
    categories: byId(store.categories),
    locationTypes: byId(store.locationTypes),
  }
}

/** The category chain root -> leaf (cycle-safe). */
function chain(look, id) {
  const out = []
  const seen = new Set()
  let c = get(look.categories, id)
  while (c && !seen.has(String(c.id))) {
    seen.add(String(c.id))
    out.unshift(c)
    c = c.parent_id === null || c.parent_id === undefined ? null : get(look.categories, c.parent_id)
  }
  return out
}

function categoryOf(look, id) {
  const cats = chain(look, id)
  const path = cats.map((c) => str(c.name)).join(' / ')
  let short = ''
  for (let i = cats.length - 1; i >= 0; i--) {
    if (cats[i].short_name) {
      short = String(cats[i].short_name)
      break
    }
  }
  const leaf = cats[cats.length - 1]
  return { _: path, name: leaf ? str(leaf.name) : '', path, short }
}

/**
 * The item context of design §3.3.
 * values: {id, code, name, quantity, unit, assignee, notes, created, typeId, categoryId, statusId,
 *          location: {name, path, code} | null, attributes, identifiers: [{kind, value}] (oldest
 *          first: ident.<kind> reads the first, ident_new.<kind> the last), input}
 * look: storeLookups() (the default). categoryId is used as given (null = no category): for an item
 * that is not saved yet pass the category it will get (the form's, else the type's, as create_item).
 * today: a Date or "YYYY-MM-DD" (default: today) - the date of {{date}}, and of {{item.created}}
 * for an item that is not saved yet.
 */
export function itemContext(values = {}, look = storeLookups(), { org = '', today = new Date() } = {}) {
  const v = values || {}
  const lk = look || storeLookups()
  const type = get(lk.types, v.typeId)
  const status = get(lk.statuses, v.statusId)
  const categoryId = v.categoryId ?? null
  const loc = isDict(v.location) ? v.location : null
  const ident = {}
  const identNew = {}
  for (const i of Array.isArray(v.identifiers) ? v.identifiers : []) {
    const kind = str(i?.kind) || 'other'
    if (!(kind in ident)) ident[kind] = str(i?.value)
    identNew[kind] = str(i?.value)
  }
  const f = {}
  for (const [k, x] of Object.entries(isDict(v.attributes) ? v.attributes : {})) f[k] = displayValue(x)
  const q = Number(v.quantity) || 0
  const day = isoDate(today)
  const code = str(v.code)
  return {
    id: v.id ?? null,
    code,
    qr: code,
    name: str(v.name),
    quantity: q,
    unit: v.unit !== null && v.unit !== undefined ? str(v.unit) : str(type?.unit),
    assignee: str(v.assignee),
    notes: str(v.notes),
    item: { created: isoDate(v.created) || day },
    type: { _: str(type?.name), name: str(type?.name) },
    category: categoryOf(lk, categoryId),
    status: { _: str(status?.name), name: str(status?.name) },
    location: { _: str(loc?.name), name: str(loc?.name), path: str(loc?.path), code: str(loc?.code) },
    location_path: str(loc?.path),
    location_code: str(loc?.code),
    f,
    ident,
    ident_new: identNew,
    input: isDict(v.input) ? { ...v.input } : {},
    date: day,
    org: str(org),
  }
}

/**
 * The location context: {id, code, qr, name, type: {_, name}, path, full_path, parent, f, date, org}.
 * values: {id, code, name, typeId (location type), path (the parent path), fullPath, parent (the
 * parent's name), attributes}.
 */
export function locationContext(values = {}, look = storeLookups(), { org = '', today = new Date() } = {}) {
  const v = values || {}
  const lt = get((look || storeLookups()).locationTypes, v.typeId)
  const f = {}
  for (const [k, x] of Object.entries(isDict(v.attributes) ? v.attributes : {})) f[k] = displayValue(x)
  const code = str(v.code)
  return {
    id: v.id ?? null,
    code,
    qr: code,
    name: str(v.name),
    type: { _: str(lt?.name), name: str(lt?.name) },
    path: str(v.path),
    full_path: str(v.fullPath ?? v.full_path),
    parent: str(v.parent),
    f,
    date: isoDate(today),
    org: str(org),
  }
}

const MERGED = ['f', 'ident', 'ident_new', 'category', 'type', 'status', 'location', 'item']

/**
 * The context of a "Sample data" preview (target: item | location | blank; "any" previews as an
 * item), as the server's sample_context(). fields: field definitions whose sample values the
 * preview shows (code fields SN123456789, MAC fields 78:45:58:AA:BB:CC, other fields their default,
 * else their label; lookup fields also as ident.<key>). sample: values merged over it, as the
 * preview endpoint merges its "sample" (top-level keys replace; f, ident, ident_new, category,
 * type, status, location and item merge one level).
 */
export function sampleContext(target = 'item', { fields = [], sample = null } = {}) {
  const kind = target === 'location' || target === 'blank' ? target : 'item'
  const ctx = JSON.parse(JSON.stringify(SAMPLES[kind]))
  const day = isoDate(new Date())
  ctx.date = day
  ctx.org = str(store.config?.org_name)
  if (kind === 'item') ctx.item = { created: day }
  for (const fd of Array.isArray(fields) ? fields : []) {
    if (!fd || !fd.key) continue
    const value = fieldSample(fd)
    ctx.f = { ...(ctx.f || {}), [fd.key]: value }
    if (kind === 'item' && fd.lookup && KIND_RE.test(fd.key)) {
      ctx.ident = { ...ctx.ident, [fd.key]: value }
      ctx.ident_new = { ...ctx.ident_new, [fd.key]: value }
    }
  }
  if (isDict(sample)) {
    for (const [k, x] of Object.entries(sample)) {
      ctx[k] = MERGED.includes(k) && isDict(x) && isDict(ctx[k]) ? { ...ctx[k], ...x } : x
    }
  }
  return ctx
}
