// Automatic names in the browser (design F1): the preview of the name an item will get, the values its
// type asks when scanning, the "Last:" values this device remembers, and the Name field's states as
// pure functions. The server renders the final name (backend/app/services/naming.py render_name()):
// the type's rule in name mode (runs of whitespace become one space), cut to 255 characters, the type
// name when it renders empty. This module previews exactly that with the same renderer and context
// builder (template.js, context.js), so the preview is the name the item gets.
// Pure module (relative imports, no Vue): runs in Node (scripts/test-naming.mjs).

import { find, itemFields, store } from '../store.js'
import { readLocalJSON, writeLocalJSON } from '../storage.js'
import { describe, SAMPLES } from './catalog.js'
import { itemContext, sampleContext, storeLookups } from './context.js'
import { parse, refsOf, render, serialize } from './template.js'

export const MAX_NAME = 255
/** Asked values: at most 3 per type; each value at most 100 characters, at most 10 keys per request. */
export const MAX_ASKED = 3
export const MAX_INPUT = 100
export const MAX_INPUT_KEYS = 10
export const MAX_QUESTION = 60
/** What a name preview shows for {{code}} before the item is saved (the code is made then). */
export const CODE_PLACEHOLDER = '•••••••'

const ASKED_KEY = /^[a-z][a-z0-9_]{0,31}$/
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/
const lastKey = (typeId) => `qims.naming.last.${typeId}`
const str = (v) => (v === null || v === undefined ? '' : String(v))
// Python slices code points, not UTF-16 units: a cut never splits an emoji, as on the server.
const cut = (s, n) => (s.length <= n ? s : Array.from(s).slice(0, n).join(''))
const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// ---- asked values -------------------------------------------------------------------------------

/** The question of an asked value without a label: "Name prefix", "Name prefix 2", else the key. */
export function defaultQuestion(key) {
  const k = str(key)
  const m = /^prefix(\d*)$/.exec(k)
  if (m) return m[1] ? `Name prefix ${m[1]}` : 'Name prefix'
  const words = k.replace(/_+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : k
}

/** The keys a template asks for ({{input.<key>}} tokens, or: paths included), in order, each once. */
export function askedKeys(template) {
  const out = []
  for (const p of refsOf(template || '')) {
    if (!p.startsWith('input.')) continue
    const key = p.slice('input.'.length)
    if (ASKED_KEY.test(key) && !out.includes(key)) out.push(key)
  }
  return out
}

/**
 * The values a type asks when scanning: [{key, label}] in the order of its rule's {{input.<key>}}
 * tokens (the rule is the source of truth), with the questions of item_types.naming.inputs.
 */
export function askedInputs(typeId) {
  const t = typeId === null || typeId === undefined ? null : find.type(typeId)
  if (!t) return []
  const labels = new Map()
  for (const i of t.naming?.inputs || []) {
    if (isDict(i) && ASKED_KEY.test(str(i.key)) && !labels.has(i.key)) labels.set(i.key, str(i.label).trim())
  }
  return askedKeys(t.name_template).map((key) => ({ key, label: labels.get(key) || defaultQuestion(key) }))
}

/** askedInputs() of several types, each key once (the first type's question wins). */
export function askedInputsFor(typeIds) {
  const out = []
  for (const id of typeIds || []) {
    for (const i of askedInputs(id)) if (!out.some((x) => x.key === i.key)) out.push(i)
  }
  return out
}

/** The next key "+ Ask when scanning" uses: prefix, prefix2, prefix3; null when 3 are asked. */
export function nextAskKey(keys) {
  const used = new Set(keys || [])
  if (used.size >= MAX_ASKED) return null
  for (const key of ['prefix', 'prefix2', 'prefix3', 'prefix4', 'prefix5']) if (!used.has(key)) return key
  return null
}

/**
 * Asked values as the server reads them (naming.py clean_name_input): keys a-z/0-9/_, values trimmed
 * and cut to 100 characters, at most 10 keys. dropEmpty: leave out empty values.
 */
export function cleanInputs(raw, { dropEmpty = false } = {}) {
  const out = {}
  if (!isDict(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (!ASKED_KEY.test(key) || key in out) continue
    let v
    if (value === null || value === undefined) v = ''
    else if (typeof value === 'boolean') v = value ? 'Yes' : 'No'
    else if (typeof value === 'string' || typeof value === 'number') v = String(value)
    else continue
    v = v.trim().slice(0, MAX_INPUT).trim()
    if (dropEmpty && !v) continue
    out[key] = v
    if (Object.keys(out).length >= MAX_INPUT_KEYS) break
  }
  return out
}

/** The values this device used last for this type: {key: value} (only offered as a "Last:" chip). */
export function lastInputs(typeId) {
  if (typeId === null || typeId === undefined) return {}
  return cleanInputs(readLocalJSON(lastKey(typeId), {}), { dropEmpty: true })
}

/** lastInputs() of several types, per key the first type's value. */
export function lastInputsFor(typeIds) {
  const out = {}
  for (const id of typeIds || []) {
    for (const [k, v] of Object.entries(lastInputs(id))) if (!(k in out)) out[k] = v
  }
  return out
}

/**
 * Remember the values used for this type on this device (after a Receive start or an item save).
 * Empty values keep the earlier value; keys the type does not ask are not stored. -> what is stored
 */
export function rememberInputs(typeId, values) {
  if (typeId === null || typeId === undefined) return {}
  const t = find.type(typeId)
  const asked = new Set(askedInputs(typeId).map((i) => i.key))
  const next = { ...lastInputs(typeId) }
  let changed = false
  for (const [k, v] of Object.entries(cleanInputs(values, { dropEmpty: true }))) {
    if (t && !asked.has(k)) continue
    if (next[k] !== v) changed = true
    next[k] = v
  }
  if (changed) writeLocalJSON(lastKey(typeId), next)
  return next
}

/** The value a "Last:" chip offers for a key: the last value, unless it is empty or already entered. */
export function lastChip(last, key, current) {
  const v = str(last?.[key]).trim()
  return v && v !== str(current).trim() ? v : ''
}

// ---- text that becomes template text ------------------------------------------------------------------

/** The message when {, } or | is typed into a text that becomes template text. */
export const BRACES_MESSAGE = 'Braces and | are not allowed here'

/**
 * Text inputs that become template text (Text before/after, This text, Between prefix and serial number, a
 * text part of the composer) refuse {, } and |: the text without them, and where the caret goes.
 * -> {text, caret, refused}
 */
export function withoutBraces(text, caret = null) {
  const s = str(text)
  const at = caret === null || caret === undefined ? s.length : Math.min(Math.max(0, caret), s.length)
  if (!/[{}|]/.test(s)) return { text: s, caret: at, refused: false }
  return { text: s.replace(/[{}|]/g, ''), caret: at - (s.slice(0, at).match(/[{}|]/g) || []).length, refused: true }
}

// ---- the preview ---------------------------------------------------------------------------------

function defaultStatusId(t) {
  if (t?.default_status_id !== null && t?.default_status_id !== undefined && find.status(t.default_status_id)) return t.default_status_id
  return (store.statuses.find((s) => s.is_default) || store.statuses[0])?.id ?? null
}

function firstEmptyRequired(template, ctx) {
  for (const p of parse(template)) {
    if (p.kind !== 'field') continue
    if (p.custom) {
      if (/\|\s*required\b/.test(p.raw) && render(p.raw, ctx) === '') return p.path
      continue
    }
    if (!p.required) continue
    const bare = serialize([{ ...p, required: false, before: '', after: '', raw: '' }])
    if (render(bare, ctx) === '') return p.path
  }
  return ''
}

/**
 * A rule rendered as a name, as the server renders it (render_name()): name mode, cut to 255
 * characters, the type name when it renders empty.
 * -> {name, fallback (true = the type name), emptyRequired (the path of the Required part that is
 *    empty, '' if none)}
 */
export function nameFromContext(template, ctx, typeName = '') {
  // name mode already turned every run of whitespace into one space: after the cut only spaces can be left at the ends
  const rendered = cut(render(str(template), ctx || {}, { mode: 'name' }), MAX_NAME).replace(/^ +| +$/g, '')
  if (rendered) return { name: rendered, fallback: false, emptyRequired: '' }
  return { name: cut(str(typeName), MAX_NAME), fallback: true, emptyRequired: firstEmptyRequired(str(template), ctx || {}) }
}

/**
 * The identifiers a new item gets, in the server's order (create_item: the given codes, then the
 * lookup fields' values in field order), for previewName() of an item that is not saved yet.
 * codes: [{kind, value}]; fields: the effective field definitions (itemFields()).
 */
export function formIdentifiers(codes, attributes, fields) {
  const out = []
  const add = (kind, value) => {
    const v = str(value).trim()
    if (!v) return
    const k = str(kind).trim().toLowerCase().replace(/ /g, '_')
    const clean = KIND_RE.test(k) ? k : 'other'
    if (!out.some((x) => x.kind === clean && x.value === v)) out.push({ kind: clean, value: v })
  }
  for (const c of Array.isArray(codes) ? codes : []) add(c?.kind || 'other', c?.value)
  for (const f of Array.isArray(fields) ? fields : []) {
    if (!f?.lookup) continue
    const v = isDict(attributes) ? attributes[f.key] : undefined
    for (const one of Array.isArray(v) ? v : [v]) if (one !== null && one !== undefined) add(f.key, one)
  }
  return out
}

/**
 * The name an item will get from its type's rule.
 * values: {typeId, categoryId, statusId, location: {name, path, code} | null, attributes,
 *   identifiers: [{kind, value}] (oldest first; for a new item formIdentifiers()), code (a
 *   pre-printed code, '' = made when saved), input: the asked values {key: value}}
 *   optional: quantity, unit, notes, assignee, created, today (a Date or 'YYYY-MM-DD'), and
 *   stored: true for an item that is saved already (categoryId and statusId are then used as
 *   given; for a new item null means the type's category and default status, as create_item does).
 * -> {name, usesCode, emptyRequired, codeUnknown, fallback, rule}
 *   name: the name (the type name when there is no rule or it renders empty; '' without a type)
 *   usesCode: the rule reads the QuickIMS code; codeUnknown: ... and no code is given, so the name
 *     shows ••••••• where the code goes ("The QuickIMS code is filled in when the item is saved.")
 *   emptyRequired: the path of the Required part that is empty ('' if none) - the name is then the
 *     type name ("Serial number is empty – the name will be “Device”.")
 *   fallback: the name is the type name; rule: the type has an automatic name
 */
export function previewName(values = {}) {
  const v = isDict(values) ? values : {}
  const t = v.typeId === null || v.typeId === undefined ? null : find.type(v.typeId)
  const none = { name: '', usesCode: false, emptyRequired: '', codeUnknown: false, fallback: false, rule: false }
  if (!t) return none
  const template = str(t.name_template)
  if (!template.trim()) return { ...none, name: cut(str(t.name), MAX_NAME), fallback: true }
  const refs = refsOf(template)
  const usesCode = refs.includes('code') || refs.includes('qr')
  const code = str(v.code).trim()
  const stored = !!v.stored
  const ctx = itemContext(
    {
      id: v.id ?? null,
      code: code || (usesCode ? CODE_PLACEHOLDER : ''),
      name: '',
      quantity: v.quantity ?? 1,
      unit: v.unit ?? null,
      assignee: v.assignee ?? '',
      notes: v.notes ?? '',
      created: v.created ?? null,
      typeId: t.id,
      categoryId: stored ? v.categoryId ?? null : v.categoryId ?? t.category_id ?? null,
      statusId: stored ? v.statusId ?? null : v.statusId ?? defaultStatusId(t),
      location: isDict(v.location) ? v.location : null,
      attributes: isDict(v.attributes) ? v.attributes : {},
      identifiers: Array.isArray(v.identifiers) ? v.identifiers : [],
      input: cleanInputs(v.input),
    },
    storeLookups(),
    { org: '', today: v.today || new Date() },
  )
  const out = nameFromContext(template, ctx, t.name)
  return { name: out.name, usesCode, emptyRequired: out.emptyRequired, codeUnknown: usesCode && !code, fallback: out.fallback, rule: true }
}

// Samples for the two fields of the seeded Device rule ({{f.manufacturer}} {{f.model}}), so its preview reads like a
// real name ("Ubiquiti U6-Lite", the sample world of catalog.js SAMPLES); other fields show their default or label.
const NAME_SAMPLES = Object.freeze({ manufacturer: 'Ubiquiti', model: 'U6-Lite' })

/**
 * The context of a "Sample values" name preview for a type: its real type, category and default
 * status, sample field values (code fields SN123456789, Manufacturer and Model "Ubiquiti U6-Lite", other fields their
 * default or label), the code as ••••••• and "LOT7" for each asked value (or the given input), no organization (names
 * have none). For a type being edited (not saved yet, or with unsaved fields) pass its effective `fields`, its
 * `typeName` and its `statusId` (its default status) instead of the stored ones.
 */
export function sampleNameContext(typeId, { categoryId = null, input = null, fields = null, typeName = null, statusId = null } = {}) {
  const t = typeId === null || typeId === undefined ? null : find.type(typeId)
  const cat = categoryId ?? t?.category_id ?? null
  const status = statusId !== null && statusId !== undefined && find.status(statusId) ? statusId : defaultStatusId(t)
  const real = itemContext({ typeId: t?.id ?? null, categoryId: cat, statusId: status }, storeLookups(), { org: '' })
  const defs = Array.isArray(fields) ? fields : t ? itemFields(t.id, cat) : []
  const ctx = sampleContext('item', { fields: defs })
  for (const f of defs) {
    if (!f || !Object.prototype.hasOwnProperty.call(NAME_SAMPLES, f.key) || f.type === 'code') continue
    if (f.default !== null && f.default !== undefined && f.default !== '') continue
    ctx.f = { ...ctx.f, [f.key]: NAME_SAMPLES[f.key] }
    if (f.lookup && KIND_RE.test(f.key)) {
      ctx.ident = { ...ctx.ident, [f.key]: NAME_SAMPLES[f.key] }
      ctx.ident_new = { ...ctx.ident_new, [f.key]: NAME_SAMPLES[f.key] }
    }
  }
  const asked = Object.fromEntries(askedInputs(t?.id).map((i) => [i.key, SAMPLES.input]))
  return {
    ...ctx,
    code: CODE_PLACEHOLDER,
    qr: CODE_PLACEHOLDER,
    name: '',
    type: typeName === null || typeName === undefined ? real.type : { _: str(typeName), name: str(typeName) },
    category: real.category,
    status: real.status,
    input: { ...asked, ...cleanInputs(input, { dropEmpty: true }) },
    org: '',
  }
}

/** "Serial number is empty – the name will be “Device”." for previewName()'s emptyRequired. */
export function requiredWarning(path, typeId) {
  if (!path) return ''
  const t = find.type(typeId)
  const label = describe(path, { target: 'item', typeId })?.label || path
  return `${label} is empty – the name will be “${str(t?.name)}”.`
}

// ---- the Name field's states (components/fields/NameField.vue) ----------------------------------

/**
 * The Name field's state:
 *   'linked' - new item, the type has a rule, nothing typed: the item gets the automatic name
 *   'plain'  - new item, the type has no rule, nothing typed: the item is named after its type
 *   'typed'  - the person's own text (also an edited item's stored name)
 *   'auto'   - edit item after Auto-name → Use it: the server renders the name on Save (auto_name)
 */
export function nameState({ editing = false, name = '', autoName = false, hasRule = false } = {}) {
  if (editing) return autoName ? 'auto' : 'typed'
  if (str(name).trim()) return 'typed'
  return hasRule ? 'linked' : 'plain'
}

/**
 * What the Auto-name button does:
 *   'no-rule' - the popover "<Type> has no automatic name." (admins: Set it up)
 *   'clear'   - new item: the typed name is cleared, the field is linked again
 *   'confirm' - edit item: "New name: …" with Use it · Cancel
 *   'offline' - edit item without a connection: the toast "Renaming needs a connection"
 */
export function autoNameAction({ editing = false, hasRule = false, online = true } = {}) {
  if (!hasRule) return 'no-rule'
  if (!editing) return 'clear'
  return online ? 'confirm' : 'offline'
}

/** Typing into the box: the new name, and auto_name off (clearing a new item's box links it again). */
export function typedName(text) {
  return { name: str(text), autoName: false }
}

/** "Use it": the preview goes into the box and Save asks the server to render the name. */
export function useAutoName(preview) {
  return { name: str(preview), autoName: true }
}

/**
 * The name keys of a save request.
 *   new item: {name: the typed name or null, name_input: the asked values that are not empty}
 *   edit item: {name} (typed), or in 'auto' {auto_name: true}, plus name_input with every asked value
 *   when they differ from the recorded ones (an emptied value is sent as '', so it does not come back
 *   from the record; the server records them in the "updated" event)
 * inputs: the asked values {key: value}; recorded: the item's recorded name_input (edit item).
 */
export function nameRequest({ editing = false, name = '', autoName = false, inputs = {}, recorded = {}, typeId = null } = {}) {
  const t = typeId === null || typeId === undefined ? null : find.type(typeId)
  const keys = t ? askedInputs(typeId).map((i) => i.key) : null
  const only = (o) => (keys ? Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k))) : o)
  if (!editing) return { name: str(name).trim() || null, name_input: only(cleanInputs(inputs, { dropEmpty: true })) }
  if (!autoName) return { name: str(name).trim() }
  const out = { auto_name: true }
  const given = only(cleanInputs(inputs))
  const before = cleanInputs(recorded)
  const all = keys || [...new Set([...Object.keys(given), ...Object.keys(before)])]
  if (all.some((k) => (given[k] ?? '') !== (before[k] ?? ''))) out.name_input = Object.fromEntries(all.map((k) => [k, given[k] ?? '']))
  return out
}
