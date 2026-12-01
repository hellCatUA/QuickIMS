// Quick scan in Receive (design F2): the batch - its rows, the context new rows start from, the undo steps - and the
// pure logic around it: what a scan is (classifyScan), what it does to the batch (applyScan), the server check of new
// rows, the review's problems, the receive operation of a row (rowPayload), saving and resuming. No Vue and no network:
// the screens (views/workflows/QuickReceive.vue, quick/*.vue) keep a batch in a reactive() and call these, and give them
// what this device knows (the offline index, the queue) through `env`; scripts/test-quickbatch.mjs runs them in Node.
//
// env (what a scan is judged against; QuickReceive.vue builds it):
//   wf            the workflow {id, options}
//   rules         the scan rules (store.scanRules)
//   local(raw)    the offline index's answer for one scan (lib/offline/codeindex.js localLookup())
//   localMany(codes) -> {code: {items: [{id, code, name, kind}], location, item_type, reserved}} (localLookupMany().results)
//   reserved(raw) -> true | false | null (isReserved(): a pre-printed QuickIMS label not used yet; null = not known)
//   queued        Map identity key -> {opId, label} of receive ops waiting in this device's queue (queuedIdentities())
//   ownOps        Set of this batch's own op ids (they never count as "waiting in an earlier batch")
//   online        the server can be reached (new rows wait for the server check, else "Checked on this device only")
//
// A row holds concrete values (design F2 "Batch"): its own type, category, status, location, asked values, batch answers
// and same-for-all fields, snapshotted from the context when it was scanned; null means "none", never "the batch's".
import { gtinOk, normalizeIdentifier } from '../codes.js'
import { IDENTITY_KINDS, describe } from '../fields/catalog.js'
import { askedInputs, cleanInputs } from '../fields/naming.js'
import { identityOf, materialize } from '../scan/materialize.js'
import { applyRules, prepareScan } from '../scan/rules.js'
import { identityKey } from '../scanner/session.js'
import { categoryPath, find, itemFields, store } from '../store.js'
import { CARRIER_LABEL, detectTracking } from '../tracking.js'
import { uuid } from '../ui.js'

export const BATCH_VERSION = 1
export const MAX_ROWS = 500 // the /api/ops request limit and the print limit
export const WARN_ROWS = 200
export const MAX_UNDO = 20
/** IndexedDB kv key of a workflow's saved batch (one per workflow per browser). */
export const batchKey = (wfId) => `quickreceive.${wfId}`
/** localStorage keys: the mode last used for a workflow on this device, and the type last received with it. */
export const modeKey = (wfId) => `qims.receive.mode.${wfId}`
export const typeKey = (wfId) => `qims.receive.type.${wfId}`

const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const KEY_REF_RE = /^(f\.[a-z][a-z0-9_]{0,63}|ident\.[a-z][a-z0-9_]{0,31})$/
const STEPS = ['setup', 'scan', 'review', 'saving', 'done']
const CONTEXT_KEYS = ['type_id', 'category_id', 'status_id', 'location', 'input', 'prompts', 'fields', 'parcel']

const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isEmpty = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && !v.length)
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const nowIso = () => new Date().toISOString()
const idOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null)
/** A long value shortened for a one-line banner: "AP-2236K…". */
export const short = (v, n = 14) => {
  const s = String(v ?? '')
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
/** A time as the screens show it: "10:42" today, else with its date. */
export function clock(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`
}

// ---- prompts (workflow questions): one implementation for every runner (views/workflows/common.js re-exports) -----------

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

// ---- the workflow's Quick scan options ----------------------------------------------------------------------------

/** The receive option "quick" as the server coerces it (an older cached bootstrap has none: the defaults). */
export function quickOptions(wf) {
  const v = isDict(wf?.options?.quick) ? wf.options.quick : {}
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : true,
    default: v.default === 'quick' ? 'quick' : 'one',
    key_ref: typeof v.key_ref === 'string' && KEY_REF_RE.test(v.key_ref) ? v.key_ref : '',
  }
}

/** The item types a receive workflow takes (not archived; every type when it names none). */
export function workflowTypes(wf) {
  const ids = wf?.options?.item_type_ids || []
  return store.itemTypes.filter((t) => !t.is_archived && (!ids.length || ids.includes(t.id)))
}
/** ... of them the ones counted per unit (Quick scan does not offer types counted by quantity). */
export const unitTypes = (wf) => workflowTypes(wf).filter((t) => t.tracking !== 'bulk')

/** Whether the Receive setup offers Quick scan: {offered, help} (help replaces the toggle when pre-printed labels are a must). */
export function quickOffer(wf) {
  const o = wf?.options || {}
  if (!quickOptions(wf).enabled) return { offered: false, help: '' }
  if (o.code === 'scan') return { offered: false, help: 'Quick scan generates QuickIMS codes – this workflow needs pre-printed labels.' }
  if (!unitTypes(wf).length) return { offered: false, help: '' }
  return { offered: true, help: '' }
}

/** The mode Receive starts in: the one used last for this workflow on this device, else the workflow's choice; One by one
 * whatever is stored when Quick scan is not offered. */
export function startMode(wf, stored) {
  if (!quickOffer(wf).offered) return 'one'
  if (stored === 'one' || stored === 'quick') return stored
  return quickOptions(wf).default
}

// ---- field references ------------------------------------------------------------------------------------------

/** The kind (identifier kind or field key) a reference writes: 'ident.serial' -> 'serial', 'f.sn' -> 'sn'. */
export function refKind(ref) {
  const r = String(ref || '')
  return r.startsWith('ident.') ? r.slice(6) : r.startsWith('f.') ? r.slice(2) : ''
}

const mirrored = (f) => (f.lookup === undefined || f.lookup === null ? f.type === 'code' : !!f.lookup)

/**
 * Where a scan that no rule recognizes is saved (the batch's key field): the workflow's choice (quick.key_ref), else the
 * type's first code field with "Find by scanning" on (as ident.<key>), else the serial number.
 */
export function keyRefFor(wf, typeId, categoryId = null) {
  const chosen = quickOptions(wf).key_ref
  if (chosen) return chosen
  if (typeId !== null && typeId !== undefined && find.type(typeId)) {
    const f = itemFields(typeId, categoryId).find((x) => x?.type === 'code' && mirrored(x))
    if (f) return KIND_RE.test(f.key) ? `ident.${f.key}` : `f.${f.key}`
  }
  return 'ident.serial'
}

/** A reference as people know it: "Serial number", "MAC address", a field's label. */
export function refLabel(ref, typeId = null) {
  if (ref === 'ignore') return 'Ignore'
  return describe(ref, { target: 'item', typeId: typeId ?? null })?.label || refKind(ref) || String(ref)
}
const SHORT_KIND = { serial: 'S/N', mac: 'MAC', imei: 'IMEI', asset: 'Asset', mpn: 'P/N', gtin: 'EAN', tracking: 'Tracking', other: 'Code' }
/** A short name for a code chip: "MAC 00:11:22:AA:BB:CC", "P/N UAP-AC-PRO", else the field's label. */
export function refShort(ref, typeId = null) {
  const k = refKind(ref)
  if (String(ref).startsWith('ident.') && SHORT_KIND[k]) return SHORT_KIND[k]
  return refLabel(ref, typeId)
}

// ---- identity (design §3.4): what counts as "the same device" ----------------------------------------------------

/**
 * The kinds that identify one device besides serial, MAC address, IMEI and asset tag: the keys of fields marked unique in
 * any type or category, and the batch's key kinds (e.g. a custom serial field `sn`). Duplicates in the batch, against
 * QuickIMS and against this device's queue are judged on these (never part numbers, product barcodes or tracking numbers).
 */
export function extraKinds(batch, wf) {
  const out = new Set()
  for (const owner of [...store.itemTypes, ...store.categories]) {
    for (const f of owner?.fields || []) if (f?.unique && KIND_RE.test(f.key || '')) out.add(f.key)
  }
  const add = (ref) => {
    const k = refKind(ref)
    if (k && KIND_RE.test(k)) out.add(k)
  }
  if (batch) {
    for (const r of batch.rows || []) add(r.key_ref)
    add(keyRefFor(wf, batch.current?.type_id ?? null, batch.current?.category_id ?? null))
  }
  for (const k of IDENTITY_KINDS) out.delete(k)
  return [...out]
}
const checkedSet = (kinds) => new Set([...IDENTITY_KINDS, ...kinds])

/** The identity values among a row's values: [{kind, value, key}] (key = identityKey(kind, value)). */
export const identityValues = (values, kinds) => identityOf(values, [], { extraKinds: kinds })

/** identity key -> row key, for every row of the batch (the F5 session of Quick scan is the batch itself). */
export function ownerIndex(batch, kinds) {
  const map = new Map()
  for (const r of batch.rows) for (const { key } of identityValues(r.values, kinds)) if (!map.has(key)) map.set(key, r.key)
  return map
}

const norm = (ref, v) => normalizeIdentifier(String(v ?? '').trim(), refKind(ref) || 'other')
const sameValue = (ref, a, b) => norm(ref, a) === norm(ref, b)

/**
 * Is one of these values on a device that is in QuickIMS (the offline index), or received by an operation still waiting
 * in this device's queue? A match is an identifier whose kind is in the checked set (serial, MAC, IMEI, asset tag, unique
 * fields, the batch's key kinds) - any kind of the set: a serial number that equals another device's MAC address counts.
 * -> {exists: {id, code, name, kind, value} | null, queued: {opId, label, value} | null}
 */
export function localCheck(values, kinds, env = {}) {
  const ids = identityValues(values, kinds)
  const out = { exists: null, queued: null }
  if (!ids.length) return out
  const set = checkedSet(kinds)
  let found = {}
  try {
    found = env.localMany?.(ids.map((i) => i.value)) || {}
  } catch {
    found = {}
  }
  for (const i of ids) {
    const hit = (found[i.value]?.items || []).find((it) => it && it.kind !== 'code' && set.has(it.kind))
    if (hit) {
      out.exists = { id: hit.id, code: hit.code, name: hit.name, kind: hit.kind, value: i.value }
      break
    }
  }
  const queued = env.queued instanceof Map ? env.queued : null
  if (queued) {
    for (const i of ids) {
      const q = queued.get(i.key)
      if (q && !(env.ownOps instanceof Set && env.ownOps.has(q.opId))) {
        out.queued = { opId: q.opId, label: q.label || '', value: i.value }
        break
      }
    }
  }
  return out
}

// ---- the batch and its context -------------------------------------------------------------------------------------

/** A context (what new rows start with), complete and detached. */
export function contextOf(c = {}) {
  const loc = isDict(c.location) ? c.location : null
  return {
    type_id: idOrNull(c.type_id),
    category_id: idOrNull(c.category_id),
    status_id: idOrNull(c.status_id),
    location: loc ? clone({ id: loc.id ?? null, name: loc.name || loc.code || '', path: loc.path || loc.name || loc.code || '', ...(loc.code ? { code: loc.code } : {}) }) : null,
    input: isDict(c.input) ? clone(c.input) : {},
    prompts: isDict(c.prompts) ? clone(c.prompts) : {},
    fields: isDict(c.fields) ? clone(c.fields) : {},
    parcel: Number.isInteger(c.parcel) && c.parcel > 0 ? c.parcel : 0,
  }
}

/** The batch prompt that stores a parcel's tracking number (target identifier, kind tracking), or null. */
export function trackingPrompt(wf) {
  return (wf?.options?.prompts || []).find((p) => p.scope !== 'item' && p.target === 'identifier' && (p.identifier_kind || 'tracking') === 'tracking') || null
}

/**
 * A new batch: started now by this user, scanning, with `current` as its context. A tracking number already answered in
 * the setup is parcel 1.
 */
export function newBatch({ wf, user = null, current = {} } = {}) {
  const at = nowIso()
  const ctx = contextOf(current)
  const tp = trackingPrompt(wf)
  const parcels = []
  if (tp && !isEmpty(ctx.prompts[tp.key])) {
    parcels.push({ n: 1, tracking: String(ctx.prompts[tp.key]).trim() })
    ctx.parcel = 1
  } else ctx.parcel = 0
  return {
    v: BATCH_VERSION, id: `b-${uuid()}`, workflow_id: wf?.id ?? null, user_id: user?.id ?? null,
    user_name: user?.display_name || user?.name || user?.username || '',
    started_at: at, updated_at: at, step: 'scan', current: ctx, rows: [], parcels, undo: [], printed: [], print_skipped: [],
    checked_at: null,
  }
}

/** A detached copy of a batch to store (IndexedDB clones plain data only). */
export function toStored(batch) {
  return clone({ ...batch, updated_at: nowIso() })
}

function restoreRow(r, i) {
  if (!isDict(r)) return null
  const op = isDict(r.op) && typeof r.op.id === 'string' ? {
    id: r.op.id, status: ['new', 'queued', 'applied', 'error', 'discarded'].includes(r.op.status) ? r.op.status : 'new',
    error: r.op.error ?? null, item: isDict(r.op.item) ? r.op.item : null, at: typeof r.op.at === 'string' ? r.op.at : null,
  } : null
  return {
    ...contextOf(r),
    key: typeof r.key === 'string' && r.key ? r.key : `r-${uuid()}`,
    n: Number.isInteger(r.n) && r.n > 0 ? r.n : i + 1,
    at: typeof r.at === 'string' ? r.at : nowIso(),
    source: typeof r.source === 'string' ? r.source : '',
    scans: Array.isArray(r.scans) ? r.scans.filter((s) => typeof s === 'string') : [],
    values: isDict(r.values) ? r.values : {},
    key_ref: typeof r.key_ref === 'string' && r.key_ref ? r.key_ref : 'ident.serial',
    via: r.via === 'rule' ? 'rule' : 'key',
    name: typeof r.name === 'string' ? r.name : '',
    check: ['pending', 'new', 'exists', 'queued', 'unchecked'].includes(r.check) ? r.check : 'unchecked',
    exists: isDict(r.exists) ? r.exists : null,
    flags: Array.isArray(r.flags) ? r.flags.filter((f) => typeof f === 'string') : [],
    repeats: Number.isInteger(r.repeats) && r.repeats > 0 ? r.repeats : 1,
    skip: !!r.skip,
    allow_duplicate: !!r.allow_duplicate,
    op,
    printed: !!r.printed,
  }
}

/** A stored batch made ready to use, or null when it is not one this version can read (then it is discarded). */
export function restoreBatch(data) {
  if (!isDict(data) || data.v !== BATCH_VERSION || !Array.isArray(data.rows)) return null
  const rows = data.rows.map(restoreRow).filter(Boolean)
  return {
    v: BATCH_VERSION,
    id: typeof data.id === 'string' ? data.id : `b-${uuid()}`,
    workflow_id: data.workflow_id ?? null,
    user_id: data.user_id ?? null,
    user_name: typeof data.user_name === 'string' ? data.user_name : '',
    started_at: typeof data.started_at === 'string' ? data.started_at : nowIso(),
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : nowIso(),
    step: STEPS.includes(data.step) && data.step !== 'setup' ? data.step : 'scan',
    current: contextOf(data.current),
    rows,
    parcels: Array.isArray(data.parcels) ? data.parcels.filter((p) => isDict(p) && Number.isInteger(p.n)) : [],
    undo: Array.isArray(data.undo) ? data.undo.filter(isDict).slice(-MAX_UNDO) : [],
    printed: Array.isArray(data.printed) ? data.printed.filter(Number.isInteger) : [],
    print_skipped: Array.isArray(data.print_skipped) ? data.print_skipped.filter(isDict) : [],
    checked_at: typeof data.checked_at === 'string' ? data.checked_at : null,
  }
}

const rowByKey = (batch, key) => batch.rows.find((r) => r.key === key) || null
const nextNumber = (batch) => batch.rows.reduce((m, r) => Math.max(m, r.n), 0) + 1

/** The row's key value (its serial number, or what the batch saves a scan that no rule recognizes as). */
export const keyValue = (row) => row?.values?.[row.key_ref] ?? ''

/** The value a row is shown by: its key value, else its first value. */
export function rowTitle(row) {
  const k = keyValue(row)
  if (!isEmpty(k)) return String(k)
  const first = Object.entries(row?.values || {}).find(([ref, v]) => ref !== 'ignore' && !isEmpty(v))
  return first ? String(first[1]) : ''
}

// ---- undo --------------------------------------------------------------------------------------------------------

function pushUndo(batch, entry) {
  batch.undo.push(clone(entry))
  if (batch.undo.length > MAX_UNDO) batch.undo.splice(0, batch.undo.length - MAX_UNDO)
}
const ROW_STATE_KEYS = ['values', 'scans', 'flags', 'check', 'exists', 'type_id', 'category_id', 'status_id', 'location', 'input', 'prompts', 'fields', 'parcel', 'name', 'allow_duplicate', 'skip', 'repeats']
const rowState = (row, keys = ROW_STATE_KEYS) => Object.fromEntries(keys.map((k) => [k, clone(row[k])]))

/** Undo the last action (a new row, a code added, a context change, a removal, a change in the review). -> its label, or
 * '' when there is nothing to undo. */
export function undo(batch) {
  const entry = batch.undo.pop()
  if (!entry) return ''
  for (const r of [...(entry.rows || [])].reverse()) {
    if (r.removed) {
      if (!rowByKey(batch, r.removed.key)) batch.rows.splice(Math.min(Math.max(0, r.index ?? batch.rows.length), batch.rows.length), 0, clone(r.removed))
    } else if (r.before === null) {
      const i = batch.rows.findIndex((x) => x.key === r.key)
      if (i >= 0) batch.rows.splice(i, 1)
    } else {
      const row = rowByKey(batch, r.key)
      if (row) Object.assign(row, clone(r.before))
    }
  }
  if (entry.current) batch.current = contextOf(entry.current)
  if (entry.parcels) batch.parcels = clone(entry.parcels)
  return entry.label || 'the last step'
}

// ---- what a scan is (design F2 "Scan handling") ----------------------------------------------------------------------

function carrierText(t) {
  return [CARRIER_LABEL[t.carrier] || t.carrier_name || '', t.tracking_number].filter(Boolean).join(' ')
}
/** A parcel's tracking number with its carrier: "UPS 1Z999AA10123456784". */
export function parcelText(number) {
  const t = detectTracking(String(number || ''))[0]
  return t ? carrierText(t) : String(number || '')
}

/**
 * What a scan is, judged on this device before any network call (steps 1-7 of the design, in this order):
 * QuickIMS codes (a location label, the QuickIMS label of an existing item) -> a reserved pre-printed label -> a product
 * barcode (the GTIN of an item type, without GS1 AI 21) -> scan rules (the current type's; every enabled rule while the
 * type is "Set later") -> no rule: a tracking number (a new parcel) or the value of the batch's key field (a GS1 code with
 * AI 21 gives that serial, and its AI 01 the row's type) -> identity (the same device already in the batch: a double, a
 * code added, a conflict; two devices: ambiguous) -> which row (the newest one, or a new one).
 * options.asDevice: the text is a device's value whatever it looks like ("Add as a device").
 * -> {kind, ...}; kinds: empty | split | item-label | location | location-unused | reserved | type | qty-type |
 *    type-other | ignored | parcel | tracking-unused | double | add | conflict | ambiguous | fill | new | full
 */
export function classifyScan(batch, raw, env = {}, { asDevice = false } = {}) {
  const p = prepareScan(raw)
  const text = p.text
  if (!text) return { kind: 'empty' }
  const wf = env.wf
  const o = wf?.options || {}
  const current = batch.current
  let matches = []
  if (!asDevice) {
    let res = null
    try {
      res = env.local?.(raw) || null
    } catch {
      res = null
    }
    matches = res?.matches || []
    // 1. QuickIMS codes (exact internal codes)
    const loc = matches.find((m) => m.entity_type === 'location' && m.match === 'internal')
    if (loc) {
      const l = loc.location || {}
      const location = { id: l.id ?? loc.id, name: l.name || text, path: l.full_path || l.name || text, code: l.code || text }
      return { kind: o.location?.mode === 'ask' ? 'location' : 'location-unused', location, text }
    }
    const own = matches.find((m) => m.entity_type === 'item' && m.match === 'internal')
    if (own) return { kind: 'item-label', item: { id: own.item?.id ?? own.id, code: own.item?.code || text, name: own.item?.name || '' }, text }
    // 2. a reserved pre-printed label
    if (env.reserved?.(raw) === true) return { kind: 'reserved', text }
    // 3. a product barcode: the GTIN of an item type (a GS1 code with a serial number is a device, not a product)
    const prod = !p.gs1['21'] && matches.find((m) => m.entity_type === 'item_type')
    const t = prod ? find.type(prod.id ?? prod.item_type?.id) : null
    if (t) {
      const allowed = workflowTypes(wf).some((x) => x.id === t.id)
      if (!allowed) return { kind: 'type-other', type: { id: t.id, name: t.name }, text }
      if (t.tracking === 'bulk') return { kind: 'qty-type', type: { id: t.id, name: t.name }, text }
      return { kind: 'type', type: { id: t.id, name: t.name }, text }
    }
  }
  // a GS1 device label (AI 21): when its AI 01 is the GTIN of a type this workflow receives per unit, the row gets that type
  let rowType = null
  if (p.gs1['21'] && p.gs1['01']) {
    const typeHit = matches.find((m) => m.entity_type === 'item_type')
    const t = typeHit ? find.type(typeHit.id ?? typeHit.item_type?.id) : null
    if (t && t.tracking !== 'bulk' && workflowTypes(wf).some((x) => x.id === t.id)) rowType = t.id
  }
  // 4. scan rules
  let values = null
  let via = 'key'
  const flags = []
  if (!asDevice) {
    const typeId = current.type_id ?? null
    const fields = typeId === null ? null : itemFields(typeId, current.category_id)
    const hit = applyRules(p, env.rules ?? store.scanRules, { typeId, fields })
    if (hit) {
      const kept = Object.fromEntries(Object.entries(hit.values).filter(([ref, v]) => ref !== 'ignore' && !isEmpty(v)))
      if (!Object.keys(kept).length) return { kind: 'ignored', text, rule: hit.rule?.name || '' }
      values = kept
      via = 'rule'
    }
  }
  const keyRef = keyRefFor(wf, rowType ?? current.type_id, current.category_id)
  if (!values) {
    // 5. no rule: a parcel's tracking number, else the device's key value
    if (!asDevice) {
      const t = detectTracking(text).find((x) => x.strength !== 'weak')
      if (t) {
        const tp = trackingPrompt(wf)
        return tp ? { kind: 'parcel', tracking: { number: t.tracking_number, carrier: carrierText(t) }, prompt: tp.key, text } : { kind: 'tracking-unused', text }
      }
      // a multi-line code (from the camera, or typed) that no rule reads: each line is a scan of its own, in order
      if (p.lines.length > 1 && !p.gs1['21']) return { kind: 'split', lines: p.lines }
    }
    if (p.gs1['21']) values = { [keyRef]: p.gs1['21'] }
    else {
      values = { [keyRef]: text }
      if (/^(\d{8}|\d{12}|\d{13})$/.test(text) && gtinOk(text)) flags.push('ean')
    }
  }
  // 6. identity: the same device already in the batch?
  const kinds = extraKinds(batch, wf)
  if (!kinds.includes(refKind(keyRef)) && KIND_RE.test(refKind(keyRef)) && !IDENTITY_KINDS.includes(refKind(keyRef))) kinds.push(refKind(keyRef))
  const ids = identityValues(values, kinds)
  const owners = ownerIndex(batch, kinds)
  const owned = [...new Set(ids.map((i) => owners.get(i.key)).filter(Boolean))]
  if (owned.length > 1) {
    const ns = owned.map((k) => rowByKey(batch, k)?.n).filter(Boolean).sort((a, b) => a - b)
    return { kind: 'ambiguous', rows: owned, numbers: ns, text }
  }
  if (owned.length === 1) {
    const row = rowByKey(batch, owned[0])
    const add = {}
    let conflict = ''
    for (const [ref, v] of Object.entries(values)) {
      const have = row.values[ref]
      if (isEmpty(have)) add[ref] = v
      else if (!sameValue(ref, have, v)) conflict ||= ref
    }
    if (conflict) return { kind: 'conflict', row: row.key, ref: conflict, text }
    if (!Object.keys(add).length) return { kind: 'double', row: row.key, text }
    return { kind: 'add', row: row.key, values: add, text, ...localCheck({ ...row.values, ...add }, kinds, env) }
  }
  // 7. which row: the newest one when the scan completes it, else a new one
  const newest = batch.rows[batch.rows.length - 1] || null
  const fits = newest && !newest.op && Object.keys(values).every((ref) => isEmpty(newest.values[ref]))
  const hasKey = !isEmpty(values[keyRef])
  if (fits && (hasKey ? isEmpty(keyValue(newest)) : !isEmpty(keyValue(newest)))) {
    return { kind: 'fill', row: newest.key, values, via, text, ...localCheck({ ...newest.values, ...values }, kinds, env) }
  }
  if (batch.rows.length >= MAX_ROWS) return { kind: 'full', text }
  return { kind: 'new', values, via, key_ref: keyRef, type_id: rowType, flags, text, ...localCheck(values, kinds, env) }
}

// ---- what a scan does to the batch -----------------------------------------------------------------------------------

function newRow(batch, cls, { source = '', env = {} } = {}) {
  const c = contextOf(batch.current)
  const row = {
    ...c,
    key: `r-${uuid()}`,
    n: nextNumber(batch),
    at: nowIso(),
    source,
    scans: [cls.text],
    values: clone(cls.values),
    key_ref: cls.key_ref || 'ident.serial',
    via: cls.via || 'key',
    name: '',
    check: 'pending',
    exists: null,
    flags: [...(cls.flags || [])],
    repeats: 1,
    skip: false,
    allow_duplicate: false,
    op: null,
    printed: false,
  }
  if (cls.type_id) row.type_id = cls.type_id
  // the type's item questions start with their defaults (batch answers come with the context)
  const itemQs = (env.wf?.options?.prompts || []).filter((q) => q.scope === 'item')
  row.prompts = { ...defaultsFor(itemQs), ...row.prompts }
  setCheck(row, cls, env)
  return row
}

/** A row's check after the offline index and the queue were asked (the server check comes later when online). */
function setCheck(row, found, env) {
  if (found.exists) {
    row.check = 'exists'
    row.exists = clone(found.exists)
  } else if (found.queued) {
    row.check = 'queued'
    row.exists = null
  } else {
    row.check = env.online ? 'pending' : 'unchecked'
    row.exists = null
  }
}

function addedText(row, refs) {
  const labels = refs.map((r) => refLabel(r, row.type_id))
  if (labels.length === 1) return `#${row.n} · ${labels[0]} added`
  if (labels.length === 2) return `#${row.n} · ${labels[0]} and ${labels[1]} added`
  return `#${row.n} · ${labels.length} codes added`
}
const existsText = (e) => `Already in QuickIMS · ${short(e.name, 18)} (${e.code})`

/**
 * Do what classifyScan() decided: -> the banner and sound of the scan
 * {tone: green | amber | red | blue | gray, sound: ok | warn | error | double, text, row (a row key or null),
 *  action: {id: 'undo' | 'as-device', label, text?} | null, changed (the batch changed: save it)}.
 * source: the scan bus name of the scan (kept on a new row).
 */
export function applyScan(batch, cls, { source = '', env = {} } = {}) {
  const out = (tone, sound, text, extra = {}) => ({ tone, sound, text, row: null, action: null, changed: false, ...extra })
  const typeName = (id) => find.type(id)?.name || 'that type'
  switch (cls.kind) {
    case 'empty':
    case 'split':
      return null
    case 'item-label':
      return out('red', 'error', `This is the QuickIMS label of ${short(cls.item.name, 18)} (${cls.item.code})`)
    case 'location': {
      const text = `Location: ${cls.location.path || cls.location.name} – for the next devices`
      if (batch.current.location && batch.current.location.id === cls.location.id) return out('blue', 'ok', text)
      pushUndo(batch, { current: clone(batch.current), label: `Location ${cls.location.name}` })
      batch.current.location = contextOf({ location: cls.location }).location
      return out('blue', 'ok', text, { action: { id: 'undo', label: 'Undo' }, changed: true })
    }
    case 'location-unused':
      return out('gray', 'warn', `Location: ${cls.location.path || cls.location.name} – this workflow does not ask for one`)
    case 'reserved':
      return out('amber', 'warn', 'Pre-printed QuickIMS label – use One by one to pair it')
    case 'type': {
      const text = `Type: ${cls.type.name} – for the next devices`
      if (batch.current.type_id === cls.type.id) return out('blue', 'ok', text)
      pushUndo(batch, { current: clone(batch.current), label: `Type ${cls.type.name}` })
      batch.current.type_id = cls.type.id
      return out('blue', 'ok', text, { action: { id: 'undo', label: 'Undo' }, changed: true })
    }
    case 'qty-type':
      return out('gray', 'warn', `${cls.type.name} is counted by quantity – use One by one`)
    case 'type-other':
      return out('gray', 'warn', `${cls.type.name} is not received in this workflow`)
    case 'ignored':
      return out('gray', 'warn', `Not saved: ${short(cls.text, 24)}`)
    case 'parcel': {
      pushUndo(batch, { current: clone(batch.current), parcels: clone(batch.parcels), label: `Parcel ${cls.tracking.number}` })
      const n = batch.parcels.reduce((m, x) => Math.max(m, x.n), 0) + 1
      batch.parcels.push({ n, tracking: cls.tracking.number })
      batch.current.prompts = { ...batch.current.prompts, [cls.prompt]: cls.tracking.number }
      batch.current.parcel = n
      return out('blue', 'ok', `New parcel · ${short(cls.tracking.carrier, 13)} – for the next devices`, {
        action: { id: 'as-device', label: 'Undo – add as a device', text: cls.text, undo: true }, changed: true,
      })
    }
    case 'tracking-unused':
      return out('gray', 'warn', 'Tracking number – this workflow does not store it', { action: { id: 'as-device', label: 'Add as a device', text: cls.text } })
    case 'double': {
      const row = rowByKey(batch, cls.row)
      row.repeats = (row.repeats || 1) + 1
      return out('amber', 'double', `Already scanned · #${row.n}`, { row: row.key, changed: true })
    }
    case 'conflict': {
      const row = rowByKey(batch, cls.row)
      return out('amber', 'warn', `#${row.n} has another ${refLabel(cls.ref, row.type_id)} – not changed`, { row: row.key })
    }
    case 'ambiguous':
      return out('amber', 'warn', `Matches ${cls.numbers.map((n) => `#${n}`).join(' and ')} – not added`)
    case 'full':
      return out('red', 'error', 'This batch is full – review and confirm it')
    case 'add':
    case 'fill': {
      const row = rowByKey(batch, cls.row)
      const wasExists = row.check === 'exists'
      pushUndo(batch, { rows: [{ key: row.key, before: rowState(row) }], label: `#${row.n} ${Object.keys(cls.values).map((r) => refLabel(r, row.type_id)).join(', ')}` })
      row.values = { ...row.values, ...clone(cls.values) }
      row.scans = [...row.scans, cls.text]
      if (cls.kind === 'fill' && cls.via === 'rule') row.via = 'rule'
      if (!isEmpty(cls.values[row.key_ref])) row.flags = row.flags.filter((f) => f !== 'ean')
      setCheck(row, cls, env)
      if (cls.exists && !wasExists) return out('red', 'error', existsText(cls.exists), { row: row.key, changed: true })
      if (cls.queued) return out('red', 'error', 'Already received – waiting to be sent', { row: row.key, changed: true })
      const refs = Object.keys(cls.values)
      const text = refs.includes(row.key_ref) ? `#${row.n} · ${short(keyValue(row), 24)}` : addedText(row, refs)
      return out('green', 'ok', text, { row: row.key, changed: true })
    }
    case 'new': {
      const row = newRow(batch, cls, { source, env })
      batch.rows.push(row)
      pushUndo(batch, { rows: [{ key: row.key, before: null }], label: `#${row.n} (${short(rowTitle(row), 24)})` })
      const base = { row: row.key, changed: true }
      if (cls.exists) return out('red', 'error', existsText(cls.exists), base)
      if (cls.queued) return out('red', 'error', 'Already received – waiting to be sent', base)
      if (row.flags.includes('ean')) return out('amber', 'warn', `#${row.n} · ${short(rowTitle(row), 16)} looks like a product barcode`, { ...base, action: { id: 'undo', label: 'Undo' } })
      if (isEmpty(keyValue(row))) {
        const [ref, v] = Object.entries(row.values)[0] || ['', '']
        return out('amber', 'warn', `#${row.n} · ${refShort(ref, row.type_id)} ${short(v, 20)} – scan its ${refLabel(row.key_ref, row.type_id).toLowerCase()}`, base)
      }
      return out('green', 'ok', `#${row.n} · ${short(keyValue(row), 24)}`, base)
    }
    default:
      return null
  }
}

// ---- the server check (POST /api/lookup/batch) -----------------------------------------------------------------------

/**
 * What the server check asks about: per row whose check is 'pending' (with all: every row not sent yet), its identity
 * values and - for a row made from one scan that no rule read - that scan's text, which may be a location, a product
 * barcode or a pre-printed label the offline index did not know. -> {codes: [...], rows: [row keys]}
 */
export function checksToRun(batch, wf, { all = false } = {}) {
  const kinds = extraKinds(batch, wf)
  const codes = new Set()
  const rows = []
  for (const r of batch.rows) {
    if (r.op && r.op.status !== 'error') continue
    if (!all && r.check !== 'pending') continue
    rows.push(r.key)
    for (const i of identityValues(r.values, kinds)) codes.add(i.value)
    if (!all && r.via === 'key' && r.scans.length === 1 && r.scans[0]) codes.add(r.scans[0])
  }
  return { codes: [...codes], rows }
}

/**
 * Apply the server's answers to the rows asked about. A row made from one scan that turns out to be a location label, a
 * product barcode, a pre-printed QuickIMS label or the QuickIMS label of an item is removed (the location or type then
 * applies to the scans that follow); a row whose identity value is on a device in QuickIMS is flagged; the others are
 * new. -> events [{tone, sound, text, row}] (late news for the banner), in row order.
 */
export function applyChecks(batch, results, { rows = [], wf = null, all = false, at = nowIso() } = {}) {
  const kinds = extraKinds(batch, wf)
  const set = checkedSet(kinds)
  const events = []
  for (const key of rows) {
    const row = rowByKey(batch, key)
    if (!row || (row.op && row.op.status !== 'error')) continue
    if (!all && row.check !== 'pending') continue
    const raw = row.scans[0]
    const r0 = !all && row.via === 'key' && row.scans.length === 1 ? results?.[raw] : null
    if (r0) {
      let event = null
      const p = prepareScan(raw)
      const itemCode = (r0.items || []).find((it) => it.kind === 'code')
      if (r0.location) {
        const loc = { id: r0.location.id, name: r0.location.name, path: r0.location.path || r0.location.name, code: r0.location.code }
        if (wf?.options?.location?.mode === 'ask') batch.current.location = loc
        event = { tone: 'blue', sound: 'ok', text: `That was the location label ${loc.name} – removed #${row.n}` }
      } else if (r0.item_type && !p.gs1['21']) {
        const t = find.type(r0.item_type.id)
        const allowed = t && t.tracking !== 'bulk' && workflowTypes(wf).some((x) => x.id === t.id)
        if (allowed) batch.current.type_id = t.id
        event = { tone: allowed ? 'blue' : 'gray', sound: allowed ? 'ok' : 'warn', text: `That was the product barcode of ${r0.item_type.name || t?.name || 'a type'} – removed #${row.n}` }
      } else if (r0.reserved) {
        event = { tone: 'amber', sound: 'warn', text: `That was a pre-printed QuickIMS label – removed #${row.n}` }
      } else if (itemCode) {
        event = { tone: 'red', sound: 'error', text: `That was the QuickIMS label of ${short(itemCode.name, 18)} (${itemCode.code}) – removed #${row.n}` }
      }
      if (event) {
        batch.rows.splice(batch.rows.indexOf(row), 1)
        events.push({ ...event, row: null })
        continue
      }
    }
    let hit = null
    for (const i of identityValues(row.values, kinds)) {
      const it = (results?.[i.value]?.items || []).find((x) => x && x.kind !== 'code' && set.has(x.kind))
      if (it) {
        hit = { id: it.id, code: it.code, name: it.name, kind: it.kind, value: i.value }
        break
      }
    }
    if (hit) {
      const was = row.check
      row.check = 'exists'
      row.exists = hit
      if (was !== 'exists') events.push({ tone: 'red', sound: 'error', text: `#${row.n} is already in QuickIMS · ${short(hit.name, 18)} (${hit.code})`, row: row.key })
    } else if (row.check !== 'queued') {
      // (a row received by an operation still waiting in this device's queue stays "waiting to be sent")
      row.check = 'new'
      row.exists = null
    }
  }
  batch.checked_at = at
  return events
}

/** Rows that wait for the server check: they show "Checked on this device only" when the check cannot run. */
export function markUnchecked(batch, keys) {
  for (const key of keys) {
    const row = rowByKey(batch, key)
    if (row && row.check === 'pending') row.check = 'unchecked'
  }
}

// ---- the review --------------------------------------------------------------------------------------------------

/** The effective field definitions of a row (its type and category; the type's category when it has none). */
export function rowFields(row) {
  return row?.type_id ? itemFields(row.type_id, row.category_id) : []
}

/** The attributes a row is saved with besides its scanned values: the same-for-all fields its type uses. */
function sameForAll(row, fields) {
  const keys = new Set(fields.map((f) => f.key))
  return Object.fromEntries(Object.entries(row.fields || {}).filter(([k, v]) => keys.has(k) && !isEmpty(v)))
}

/**
 * A row's problems in the review:
 * {skipped: '' | why it is not created, blocking: [texts], warnings: [texts]}.
 * Skipped: In QuickIMS (unless an administrator ticked Receive anyway), waiting in this device's queue, or skipped by
 * hand. Blocking: no type; empty required fields (its type and category - same-for-all values and scanned values count)
 * or required item questions; no location where the workflow asks for one. Warnings: no key value; looks like a product
 * barcode.
 */
export function rowProblems(row, wf, { admin = false } = {}) {
  const out = { skipped: '', blocking: [], warnings: [] }
  if (row.skip) out.skipped = 'Skipped'
  else if (row.check === 'exists' && !(row.allow_duplicate && admin)) out.skipped = `In QuickIMS: ${short(row.exists?.name || '', 22)}${row.exists?.code ? ` (${row.exists.code})` : ''}`
  else if (row.check === 'queued') out.skipped = 'Waiting to be sent'
  const o = wf?.options || {}
  if (!row.type_id || !find.type(row.type_id)) out.blocking.push('Type needed')
  else {
    const fields = rowFields(row)
    const { attributes } = materialize(row.values, fields)
    const all = { ...sameForAll(row, fields), ...attributes }
    const itemQs = (o.prompts || []).filter((q) => q.scope === 'item')
    const missing = [
      ...fields.filter((f) => f.required && isEmpty(all[f.key]) && isEmpty(row.prompts?.[f.key])).map((f) => f.label || f.key),
      ...missingRequired(itemQs, row.prompts || {}),
    ]
    if (missing.length) out.blocking.push(`Fill in: ${missing.join(', ')}`)
  }
  if (o.location?.mode === 'ask' && !row.location) out.blocking.push('Choose a location')
  if (isEmpty(keyValue(row))) out.warnings.push(`Needs ${refLabel(row.key_ref, row.type_id).toLowerCase()}`)
  if (row.flags.includes('ean')) out.warnings.push('Looks like a product barcode')
  return out
}

/** The state chip of a row in the scanning list and the review: {cls, text, title, icon, spin}. */
export function rowChip(row) {
  if (row.check === 'pending') return { cls: '', text: 'Checking…', title: 'Checking with QuickIMS', icon: 'refresh', spin: true }
  if (row.check === 'exists') return { cls: 'err', text: 'In QuickIMS', title: row.exists ? `${row.exists.name} (${row.exists.code})` : '', icon: '' }
  if (row.check === 'queued') return { cls: 'err', text: 'Waiting to be sent', title: 'Received earlier on this device - not sent yet', icon: '' }
  if (isEmpty(keyValue(row))) {
    const k = refKind(row.key_ref)
    return { cls: 'warn', text: k === 'serial' ? 'Needs serial' : `Needs ${refLabel(row.key_ref, row.type_id).toLowerCase()}`, title: '', icon: '' }
  }
  if (row.flags.includes('ean')) return { cls: 'warn', text: 'Product barcode?', title: 'Looks like a product barcode', icon: '' }
  if (row.check === 'unchecked') return { cls: '', text: 'offline', title: 'Checked on this device only', icon: 'cloud-off-outline' }
  return { cls: 'ok', text: '', title: 'Not in QuickIMS yet', icon: 'check' }
}

/** Counts for the counter strip and the review: {total, ready, attention, skipped, blocked, create, repeats, exists, queued}. */
export function summary(batch, wf, opts = {}) {
  const s = { total: batch.rows.length, ready: 0, attention: 0, skipped: 0, blocked: 0, create: 0, repeats: 0, exists: 0, queued: 0 }
  for (const r of batch.rows) {
    s.repeats += Math.max(0, (r.repeats || 1) - 1)
    if (r.check === 'exists') s.exists++
    if (r.check === 'queued') s.queued++
    const p = rowProblems(r, wf, opts)
    if (p.skipped) {
      s.skipped++
      continue
    }
    s.create++
    if (p.blocking.length) s.blocked++
    if (p.blocking.length || p.warnings.length) s.attention++
    else s.ready++
  }
  return s
}

/** Where the context changed between two rows, for the dividers of the list: row key -> [texts] (shown before that row). */
export function dividers(batch) {
  const out = new Map()
  for (let i = 1; i < batch.rows.length; i++) {
    const a = batch.rows[i - 1]
    const b = batch.rows[i]
    const texts = []
    if (a.parcel !== b.parcel && b.parcel) {
      const p = batch.parcels.find((x) => x.n === b.parcel)
      texts.push(`Parcel ${b.parcel}${p?.tracking ? ` · ${short(parcelText(p.tracking), 13)}` : ''}`)
    }
    if ((a.location?.id ?? a.location?.code ?? null) !== (b.location?.id ?? b.location?.code ?? null)) texts.push(`From here: ${b.location?.name || 'no location'}`)
    if (a.type_id !== b.type_id) texts.push(`From here: ${find.type(b.type_id)?.name || 'type set later'}`)
    if (a.category_id !== b.category_id) texts.push(`From here: ${b.category_id ? categoryPath(b.category_id) : 'the type’s category'}`)
    if (a.status_id !== b.status_id) texts.push(`From here: ${find.status(b.status_id)?.name || 'the default status'}`)
    if (JSON.stringify(cleanInputs(a.input, { dropEmpty: true })) !== JSON.stringify(cleanInputs(b.input, { dropEmpty: true }))) {
      const v = Object.values(cleanInputs(b.input, { dropEmpty: true }))
      texts.push(`From here: prefix ${v.length ? v.join(', ') : 'none'}`)
    }
    if (texts.length) out.set(b.key, texts)
  }
  return out
}

// ---- changes in the scanning screen and the review (each one undo step) ----------------------------------------------

/**
 * Change a context value (type_id, category_id, status_id, location, input, fields, or a batch answer via prompts) for
 * the scans from now on, and with all: also on every row that is not sent yet ("Change for all"). -> undo label
 */
export function changeContext(batch, key, value, { all = false, label = '' } = {}) {
  if (!CONTEXT_KEYS.includes(key)) throw new Error(`Unknown context key ${key}`)
  const entry = { current: clone(batch.current), label: label || key, rows: [] }
  // the dictionaries (asked values, batch answers, same-for-all fields) change by the entries given; a row keeps its others
  const dict = ['input', 'prompts', 'fields'].includes(key)
  const v = key === 'location' ? (value ? contextOf({ location: value }).location : null) : clone(value)
  batch.current[key] = dict ? { ...batch.current[key], ...(isDict(v) ? v : {}) } : key.endsWith('_id') ? idOrNull(v) : v
  if (all) {
    for (const r of batch.rows) {
      if (r.op) continue
      entry.rows.push({ key: r.key, before: rowState(r, [key]) })
      r[key] = dict ? { ...r[key], ...clone(isDict(v) ? v : {}) } : clone(batch.current[key])
    }
  }
  pushUndo(batch, entry)
  return entry.label
}

/**
 * A parcel's tracking number from the scanning screen's chip: for the scans from now on it is a new parcel (as if its
 * label was scanned); with all, every row not sent yet is in this one parcel. -> undo label
 */
export function setParcel(batch, wf, number, { all = false } = {}) {
  const tp = trackingPrompt(wf)
  const value = String(number ?? '').trim()
  if (!tp) return ''
  const entry = { current: clone(batch.current), parcels: clone(batch.parcels), label: `Parcel ${value || 'none'}`, rows: [] }
  if (all) {
    batch.parcels = value ? [{ n: 1, tracking: value }] : []
    for (const r of batch.rows) {
      if (r.op) continue
      entry.rows.push({ key: r.key, before: rowState(r, ['prompts', 'parcel']) })
      r.prompts = { ...r.prompts, [tp.key]: value }
      r.parcel = value ? 1 : 0
    }
    batch.current.parcel = value ? 1 : 0
  } else if (value) {
    const n = batch.parcels.reduce((m, x) => Math.max(m, x.n), 0) + 1
    batch.parcels.push({ n, tracking: value })
    batch.current.parcel = n
  } else batch.current.parcel = 0
  batch.current.prompts = { ...batch.current.prompts, [tp.key]: value }
  pushUndo(batch, entry)
  return entry.label
}

/** Set a value on some rows (the review's Category… Type… Status… Location…, or a row's chip). -> undo label */
export function setRows(batch, keys, key, value, { label = '' } = {}) {
  const rows = keys.map((k) => rowByKey(batch, k)).filter((r) => r && !r.op)
  if (!rows.length) return ''
  const entry = { label: label || `${key} for ${plural(rows.length, 'device')}`, rows: rows.map((r) => ({ key: r.key, before: rowState(r, [key]) })) }
  for (const r of rows) r[key] = key.endsWith('_id') ? idOrNull(value) : clone(value)
  pushUndo(batch, entry)
  return entry.label
}

/** Set one field reference's value on some rows ("Set field…"). -> undo label */
export function setRowsValue(batch, keys, ref, value, { label = '' } = {}) {
  const rows = keys.map((k) => rowByKey(batch, k)).filter((r) => r && !r.op)
  if (!rows.length) return ''
  const entry = { label: label || `${refLabel(ref)} for ${plural(rows.length, 'device')}`, rows: rows.map((r) => ({ key: r.key, before: rowState(r, ['values', 'flags', 'check', 'exists']) })) }
  for (const r of rows) {
    const values = { ...r.values }
    if (isEmpty(value)) delete values[ref]
    else values[ref] = String(value).trim()
    r.values = values
  }
  pushUndo(batch, entry)
  return entry.label
}

/** Replace a row's state after the row editor (one undo step); `before` is its state when the editor opened. */
export function noteEdit(batch, key, before, { label = '' } = {}) {
  const row = rowByKey(batch, key)
  if (!row) return ''
  const now = rowState(row)
  if (JSON.stringify(now) === JSON.stringify(before)) return ''
  const entry = { label: label || `changes to #${row.n}`, rows: [{ key, before: clone(before) }] }
  pushUndo(batch, entry)
  return entry.label
}
export const snapshotRow = (row) => rowState(row)

/** Remove rows from the batch (one undo step). -> undo label */
export function removeRows(batch, keys) {
  const set = new Set(keys)
  const removed = []
  batch.rows.forEach((r, index) => {
    if (set.has(r.key) && !r.op) removed.push({ removed: clone(r), index })
  })
  if (!removed.length) return ''
  batch.rows = batch.rows.filter((r) => !(set.has(r.key) && !r.op))
  const label = removed.length === 1 ? `removing #${removed[0].removed.n}` : `removing ${removed.length} devices`
  pushUndo(batch, { label, rows: removed })
  return label
}

// ---- saving: the receive operation of a row ----------------------------------------------------------------------

/**
 * The receive operation of a row (design F2 API): the row's values turned into attributes and identifiers for its final
 * type and category (materialize()), the same-for-all fields its type uses, the batch answers and item questions
 * (applyPrompts()), the asked name values, and the duplicate guard: unique_check, unique_kinds (the key's kind when it is
 * not checked anyway) and allow_duplicate (an administrator's "Receive anyway").
 */
export function rowPayload(row, wf, { admin = false } = {}) {
  const o = wf?.options || {}
  const fields = rowFields(row)
  const { attributes, identifiers } = materialize(row.values, fields)
  const asked = row.type_id ? askedInputs(row.type_id).map((i) => i.key) : []
  const input = Object.fromEntries(Object.entries(cleanInputs(row.input, { dropEmpty: true })).filter(([k]) => asked.includes(k)))
  const payload = {
    workflow_id: wf?.id ?? null,
    item_type_id: row.type_id,
    category_id: row.category_id ?? null,
    status_id: row.status_id ?? o.status_id ?? null,
    location: row.location ? (row.location.id ? { id: row.location.id } : { code: row.location.code || row.location.name }) : null,
    code: null,
    name: String(row.name || '').trim() || null,
    name_input: input,
    attributes: { ...sameForAll(row, fields), ...attributes },
    identifiers,
    merge: false,
    unique_check: true,
    allow_duplicate: !!(row.allow_duplicate && admin),
  }
  const kind = refKind(row.key_ref)
  const checked = new Set([...IDENTITY_KINDS, ...extraKinds(null, wf)])
  if (KIND_RE.test(kind) && !checked.has(kind) && !['mpn', 'gtin', 'model', 'other', 'tracking'].includes(kind)) payload.unique_kinds = [kind]
  const prompts = o.prompts || []
  applyPrompts(prompts.filter((p) => p.scope !== 'item'), row.prompts || {}, payload)
  applyPrompts(prompts.filter((p) => p.scope === 'item'), row.prompts || {}, payload)
  return payload
}

/** The rows Confirm creates (not skipped, not sent yet), in scan order. */
export function rowsToCreate(batch, wf, opts = {}) {
  return batch.rows.filter((r) => (!r.op || r.op.status === 'new') && !rowProblems(r, wf, opts).skipped)
}

/** A row's one-line label in the queue ("Device 2236K0012345"). */
export function opLabel(row) {
  return [find.type(row.type_id)?.name || 'Device', rowTitle(row)].filter(Boolean).join(' ')
}

// ---- resuming after a reload -----------------------------------------------------------------------------------------

/**
 * What to do with the rows whose operation was made but whose outcome this page did not hear (design Q4 "Resume"):
 * ops in the queue are followed; one applied in this page session takes its result; one discarded under Sync is not sent
 * again ("Discarded under Sync": Send again or Skip); every other new or queued one is sent again with the same op id -
 * the server answers "duplicate" with the stored result when it was applied, so no device is created twice.
 * queue: Map op id -> the queued op ({status, error}); state(id) -> opState(); discarded: Set of op ids.
 * -> {follow: [row keys], resend: [row keys], discarded: [row keys], changed}
 */
export function resumePlan(batch, { queue = new Map(), state = () => null, discarded = new Set() } = {}) {
  const plan = { follow: [], resend: [], discarded: [], changed: false }
  for (const r of batch.rows) {
    const op = r.op
    if (!op || !['new', 'queued', 'discarded'].includes(op.status)) continue
    if (discarded.has(op.id)) {
      if (op.status !== 'discarded') plan.changed = true
      op.status = 'discarded'
      plan.discarded.push(r.key)
      continue
    }
    const q = queue.get(op.id)
    if (q) {
      if (q.status === 'error') {
        op.status = 'error'
        op.error = q.error || 'Could not be saved'
        plan.changed = true
      } else {
        if (op.status !== 'queued') plan.changed = true
        op.status = 'queued'
        plan.follow.push(r.key)
      }
      continue
    }
    const s = state(op.id)
    if (s?.status === 'applied') {
      op.status = 'applied'
      op.item = s.result?.item ? { id: s.result.item.id, code: s.result.item.code, name: s.result.item.name } : op.item
      plan.changed = true
      continue
    }
    if (op.status === 'discarded') continue // discarded earlier and still not to be sent (Send again re-sends it)
    plan.resend.push(r.key)
  }
  return plan
}

/** Apply one operation outcome ({status, result?, error?}) to a row. -> true when it changed */
export function applyOutcome(row, outcome) {
  if (!row?.op || !outcome) return false
  const before = JSON.stringify(row.op)
  if (outcome.status === 'applied' || outcome.status === 'duplicate') {
    row.op.status = 'applied'
    row.op.error = null
    const it = outcome.result?.item
    if (it) row.op.item = { id: it.id, code: it.code, name: it.name }
  } else if (outcome.status === 'error') {
    row.op.status = 'error'
    row.op.error = outcome.error || 'Could not be saved'
  } else if (outcome.status === 'queued' && row.op.status === 'new') row.op.status = 'queued'
  else if (outcome.status === 'discarded') row.op.status = 'discarded'
  return JSON.stringify(row.op) !== before
}

/** The rows of a confirmed batch by outcome: {applied, waiting, failed, discarded, skipped} (arrays of rows). */
export function outcomes(batch) {
  const o = { applied: [], waiting: [], failed: [], discarded: [], skipped: [] }
  for (const r of batch.rows) {
    if (!r.op) o.skipped.push(r)
    else if (r.skip) o.skipped.push(r)
    else if (r.op.status === 'applied') o.applied.push(r)
    else if (r.op.status === 'error') o.failed.push(r)
    else if (r.op.status === 'discarded') o.discarded.push(r)
    else o.waiting.push(r)
  }
  return o
}
