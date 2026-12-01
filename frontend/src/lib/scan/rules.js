// Scan rules (design F3a): which part of a scanned code goes into which field. The rules come from the bootstrap
// (store.scanRules, ordered); the first enabled rule for the current type that fits a scan gives its values
// {ref: value}, where ref is a writable field reference (f.<key>, ident.<kind>, or ignore). The device runs them, also
// offline; the server only stores them (backend/app/services/scan_rules.py has the same rule shape and defaults).
// Pure JavaScript with relative imports: runs in Node (the store is filled by hand there).
import { gtinOk, parseGs1, stripAim } from '../codes.js'
import { describe } from '../fields/catalog.js'
import { find, itemFields, store } from '../store.js'

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/g
const EDGE_RE = /^[\r\n\t ]+|[\r\n\t ]+$/g
const WRITABLE_RE = /^(f\.[a-z][a-z0-9_]{0,63}|ident\.[a-z][a-z0-9_]{0,31}|ignore)$/
const MAX_SCAN = 2000 // longer scans skip the rules
const MAX_PATTERN = 200
// a named value: NAME (letters, digits, space _ / . -) then : or =, then the value up to a space ; | , & or GS
const PAIR_RE = /(?:^|[\s;|,&\x1d])([A-Za-z][A-Za-z0-9 _/.-]{0,15}?)\s*[:=]\s*([^\s;|,&\x1d]+)/g
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i

const DEFAULT_OUTPUT = {
  ref: 'ident.serial',
  from: { kind: 'all', texts: [], stop: 'end', ai: '', key: '', index: 1, sep: 'auto', pattern: '', case: false },
  check: { kind: 'any', text: '', min: 0, max: 0 },
  clean: { nospace: true, upper: false, nosep: false, mac: '' },
  optional: false,
}

const stripControl = (v) => String(v ?? '').replace(CONTROL_RE, '')
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
/** A value's name as rules compare it: upper case, letters and digits only (S/N = SN). */
const pairName = (name) => String(name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

// ---- the prepared scan ----------------------------------------------------------------------------
function flatten(obj, prefix, put, depth = 0) {
  if (depth > 5) return
  for (const [k, v] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) put(name, String(v))
    else if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, name, put, depth + 1)
  }
}

/** The named values of a scan: a JSON object's string and number entries, a URL's query, else NAME:value pairs. */
function namedValues(body) {
  const out = {}
  const put = (name, value) => {
    const n = pairName(name)
    const v = stripControl(value).trim()
    if (n && v && !Object.prototype.hasOwnProperty.call(out, n)) out[n] = v
  }
  if (body.startsWith('{')) {
    try {
      const obj = JSON.parse(body)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        flatten(obj, '', put)
        return out
      }
    } catch {
      /* not JSON: the pairs below */
    }
  }
  if (URL_RE.test(body)) {
    try {
      for (const [k, v] of new URL(body).searchParams) put(k, v)
      return out
    } catch {
      /* not a URL after all */
    }
  }
  for (const m of body.matchAll(PAIR_RE)) put(m[1], m[2])
  return out
}

/**
 * A scan made ready for the rules: {raw, aim, body, text, lines, gs1, pairs}.
 * body = the scan without its AIM id (]Q1, ]C1 ...) and with CR, LF, Tab and spaces trimmed at both ends; text = body
 * without control characters, trimmed (what is stored from a scan); lines = body split at CR/LF, each trimmed, empty
 * ones dropped; gs1 = its GS1 elements {ai: value} (GS-separated, with a GS1 AIM id, or in parentheses); pairs = its
 * named values {NAME: value} (names in upper case, letters and digits only).
 */
export function prepareScan(raw) {
  const s = String(raw ?? '')
  const [aim, rest] = stripAim(s.replace(EDGE_RE, ''))
  const body = rest.replace(EDGE_RE, '')
  return {
    raw: s,
    aim,
    body,
    text: stripControl(body).trim(),
    lines: body.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean),
    gs1: parseGs1(body, aim),
    pairs: namedValues(body),
  }
}

// ---- one value of a rule ----------------------------------------------------------------------------
function normalizeOutput(o) {
  const src = plainObject(o)
  return {
    ref: typeof src.ref === 'string' ? src.ref.trim() : '',
    from: { ...DEFAULT_OUTPUT.from, ...plainObject(src.from) },
    check: { ...DEFAULT_OUTPUT.check, ...plainObject(src.check) },
    clean: { ...DEFAULT_OUTPUT.clean, ...plainObject(src.clean) },
    optional: !!src.optional,
  }
}

function textAfter(lines, texts, stop) {
  const wanted = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '').trim()).filter(Boolean)
  if (!wanted.length) return ''
  for (const line of lines) {
    let best = null
    for (const t of wanted) {
      // at the line start or after a character that is not a letter or digit; case-insensitive
      const re = new RegExp(`(^|[^A-Za-z0-9])(${escapeRe(t)})`, 'i')
      const m = re.exec(line)
      if (!m) continue
      const at = m.index + m[1].length
      if (!best || at < best.at || (at === best.at && m[2].length > best.len)) best = { at, len: m[2].length }
    }
    if (!best) continue
    let rest = line.slice(best.at + best.len).replace(/^\s+/, '')
    if (/^[:=#.]/.test(rest)) rest = rest.slice(1).replace(/^\s+/, '')
    if (stop === 'space') rest = rest.split(/\s/)[0]
    return rest
  }
  return ''
}

const SEPARATORS = { newline: /\r\n|\r|\n/, ';': ';', ',': ',', '|': '|', tab: '\t', space: / +/, '/': '/' }
/** The separator "Automatic" picks: the first of New line, ; | , Tab that occurs, else runs of spaces. */
function autoSeparator(body) {
  if (/[\r\n]/.test(body)) return 'newline'
  return [';', '|', ',', 'tab'].find((s) => body.includes(s === 'tab' ? '\t' : s)) || 'space'
}
function partsOf(body, sep) {
  const by = sep === 'auto' || !SEPARATORS[sep] ? autoSeparator(body) : sep
  return { by, parts: body.split(SEPARATORS[by]).map((p) => stripControl(p).trim()) }
}
function partOf(body, sep, index) {
  const { parts } = partsOf(body, sep)
  const n = Math.round(Number(index) || 0)
  const i = n > 0 ? n - 1 : parts.length + n
  return n && i >= 0 && i < parts.length ? parts[i] : ''
}

const patterns = new Map()
function compiled(pattern, matchCase) {
  const key = `${matchCase ? 1 : 0}${pattern}`
  if (!patterns.has(key)) {
    let re = null
    if (pattern && pattern.length <= MAX_PATTERN) {
      try {
        re = new RegExp(pattern, matchCase ? '' : 'i')
      } catch (e) {
        console.warn(`Scan rule pattern skipped (it does not compile): ${pattern}`, e?.message || e)
      }
    }
    patterns.set(key, re)
  }
  return patterns.get(key)
}

function extract(from, p) {
  switch (from.kind) {
    case 'all':
      return p.text
    case 'after':
      return textAfter(p.lines, from.texts, from.stop)
    case 'gs1':
      return p.gs1?.[String(from.ai)] ?? ''
    case 'key':
      return p.pairs?.[pairName(from.key)] ?? ''
    case 'part':
      return partOf(p.body, from.sep, from.index)
    case 'regex': {
      const re = compiled(String(from.pattern || ''), !!from.case)
      const m = re ? re.exec(p.text) : null
      if (!m) return ''
      return (m.length > 1 ? m[1] : m[0]) ?? ''
    }
    default:
      return ''
  }
}

function formatMac(v, fmt) {
  const hex = v.replace(/[\s:.-]/g, '')
  if (!/^[0-9A-Fa-f]{12}$/.test(hex)) return v
  if (fmt === 'colon') return hex.toUpperCase().match(/../g).join(':')
  if (fmt === 'plain') return hex.toUpperCase()
  if (fmt === 'dot') return hex.toLowerCase().match(/.{4}/g).join('.')
  return v
}
function cleanValue(v, c) {
  let s = v
  if (c.nospace) s = s.replace(/\s+/g, '')
  if (c.nosep) s = s.replace(/[-:.]/g, '')
  if (c.upper) s = s.toUpperCase()
  if (c.mac) s = formatMac(s, c.mac)
  return s
}
const bound = (n) => Math.max(0, Math.round(Number(n) || 0))
function passes(v, chk) {
  if (!v) return false
  if (chk.kind === 'mac' && !/^[0-9A-Fa-f]{12}$/.test(v.replace(/[\s:.-]/g, ''))) return false
  if (chk.kind === 'digits' && !/^[0-9]+$/.test(v)) return false
  if (chk.kind === 'alnum' && !/^[A-Za-z0-9]+$/.test(v)) return false
  if (chk.kind === 'prefix' && !v.toLowerCase().startsWith(String(chk.text || '').toLowerCase())) return false
  const min = bound(chk.min)
  const max = bound(chk.max)
  if (min && v.length < min) return false
  if (max && v.length > max) return false
  return true
}

// ---- rules ----------------------------------------------------------------------------------------
const isPrepared = (p) => p && typeof p === 'object' && typeof p.body === 'string'
const asPrepared = (p) => (isPrepared(p) ? p : prepareScan(p))
const sameId = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b)

/**
 * Try one rule on a prepared scan (the rule's On switch and type filter are not looked at: the test boxes use this).
 * -> {fits, values: {ref: value}, missing: [{index, ref, why}], results: [{index, ref, value, ok, why}]}
 * A rule fits when every required value is found and passes its check; a rule whose values are all optional fits
 * when at least one of them does. A value for f.<key> whose key is not a field of the type (typeId with its `fields`,
 * by default the type's own) does not count, so a rule for one type never misfires on another; ident.<kind> always
 * applies. why: 'not found' | 'check' | 'field' | 'ref'. When two values have the same ref, the first found wins.
 */
export function testRule(rule, prepared, { typeId = null, fields = null } = {}) {
  const p = asPrepared(prepared)
  const outputs = Array.isArray(rule?.outputs) ? rule.outputs : []
  const typeKnown = typeId !== null && typeId !== undefined && typeId !== ''
  // the type's own fields by default (its id may come as text, e.g. from a route query)
  const defs = typeKnown ? (Array.isArray(fields) ? fields : itemFields(store.itemTypes.find((t) => sameId(t.id, typeId))?.id ?? typeId, null)) : null
  const values = {}
  const missing = []
  const results = []
  let required = 0
  let requiredOk = 0
  let anyOk = false
  outputs.forEach((raw, index) => {
    const o = normalizeOutput(raw)
    if (!o.optional) required++
    const value = cleanValue(stripControl(extract(o.from, p)).trim(), o.clean)
    let why = ''
    if (!WRITABLE_RE.test(o.ref)) why = 'ref'
    else if (!value) why = 'not found'
    else if (!passes(value, o.check)) why = 'check'
    else if (defs && o.ref.startsWith('f.') && !defs.some((f) => f?.key === o.ref.slice(2))) why = 'field'
    results.push({ index, ref: o.ref, value, ok: !why, why })
    if (why) {
      if (!o.optional) missing.push({ index, ref: o.ref, why })
      return
    }
    if (!o.optional) requiredOk++
    anyOk = true
    if (!Object.prototype.hasOwnProperty.call(values, o.ref)) values[o.ref] = value
  })
  const fits = outputs.length > 0 && (required ? requiredOk === required : anyOk)
  return { fits, values, missing, results }
}

/**
 * The first rule that fits the scan: -> {rule, values: {ref: value}} or null. Rules run in the given order (the
 * store's is the saved order); disabled rules are skipped, and so are rules for other types when typeId is given
 * (with typeId null - Quick scan's "Set later" - every enabled rule runs). fields: the type's effective field
 * definitions (default: itemFields(typeId)). Scans longer than 2000 characters skip the rules.
 */
export function applyRules(prepared, rules, { typeId = null, fields = null } = {}) {
  if (!Array.isArray(rules) || !rules.length) return null
  const p = asPrepared(prepared)
  if (!p.body || p.body.length > MAX_SCAN) return null
  const typeKnown = typeId !== null && typeId !== undefined && typeId !== ''
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue
    const ids = Array.isArray(rule.type_ids) ? rule.type_ids : []
    if (typeKnown && ids.length && !ids.some((id) => sameId(id, typeId))) continue
    const r = testRule(rule, p, { typeId, fields })
    if (r.fits) return { rule, values: r.values }
  }
  return null
}

// ---- texts --------------------------------------------------------------------------------------
const SEP_TEXT = { newline: 'new lines', ';': '“;”', ',': '“,”', '|': '“|”', tab: 'tabs', space: 'spaces', '/': '“/”' }
const quoted = (texts) => {
  const q = texts.map((t) => `“${t}”`)
  return q.length > 1 ? `${q.slice(0, -1).join(', ')} or ${q.at(-1)}` : q[0] || '“”'
}
function whereText(from) {
  switch (from.kind) {
    case 'after':
      return `Text after ${quoted((from.texts || []).filter(Boolean))}${from.stop === 'space' ? ' up to a space' : ''}`
    case 'gs1':
      return `GS1 element ${from.ai}`
    case 'key':
      return `Named value “${from.key}”`
    case 'part': {
      const n = Math.round(Number(from.index) || 1)
      const which = n > 0 ? `Part ${n}` : n === -1 ? 'The last part' : `Part ${-n} from the end`
      return `${which}${from.sep && from.sep !== 'auto' && SEP_TEXT[from.sep] ? ` (split at ${SEP_TEXT[from.sep]})` : ''}`
    }
    case 'regex':
      return 'Pattern'
    default:
      return 'Whole scan'
  }
}
const refLabel = (ref) => (ref === 'ignore' ? 'Ignore' : describe(ref, { target: 'item' })?.label || ref)

/** One line about a rule for the list, e.g. "Text after “S/N” → Serial number · all types". */
export function describeRule(rule) {
  const outputs = (Array.isArray(rule?.outputs) ? rule.outputs : []).map(normalizeOutput)
  const parts = outputs.map((o) => `${whereText(o.from)} → ${refLabel(o.ref)}${o.optional && outputs.length > 1 && outputs.some((x) => !x.optional) ? ' (optional)' : ''}`)
  const ids = Array.isArray(rule?.type_ids) ? rule.type_ids : []
  const names = ids.map((id) => find.type(id)?.name).filter(Boolean)
  const types = !ids.length ? 'all types' : names.length ? names.join(', ') : 'deleted types only'
  return [...(parts.length ? parts : ['No values']), types].join(' · ')
}

// ---- for the rule editor and the test box (people read these) ---------------------------------------------
const CONTROL_NAMES = { 0x1d: 'GS', 0x1e: 'RS', 0x0d: 'CR', 0x0a: 'LF', 0x09: 'TAB', 0x04: 'EOT' }
/** A scan with its control characters made visible: ⟨GS⟩ ⟨CR⟩ ⟨LF⟩ ⟨TAB⟩ by name, others as ⟨0x1c⟩. */
export function showControls(s) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\x00-\x1f\x7f]/g, (c) => `⟨${CONTROL_NAMES[c.charCodeAt(0)] || `0x${c.charCodeAt(0).toString(16).padStart(2, '0')}`}⟩`)
}

const short = (v, n = 24) => (v.length > n ? `${v.slice(0, n - 1)}…` : v)
/**
 * Where the values of a sample scan can come from, for the rule editor's "Found in the sample" chips:
 * [{label, from, value}] - the whole scan, "Text after" a label at a line's start, GS1 elements, named values, the parts
 * of a code with separators, and its lines. A tap on one sets "Where it is" of a value.
 */
export function sampleSources(prepared) {
  const p = asPrepared(prepared)
  if (!p.text) return []
  const out = []
  const add = (label, from, value) => {
    if (value && !out.some((x) => x.label === label)) out.push({ label, from: { ...DEFAULT_OUTPUT.from, ...from }, value })
  }
  add('Whole scan', { kind: 'all' }, p.text)
  for (const line of p.lines) {
    const m = /^([A-Za-z][A-Za-z0-9/._ -]{0,15}?)\s*([:=#.])\s*(\S.*)$/.exec(line)
    if (m) add(`Text after “${m[1]}${m[2]}”`, { kind: 'after', texts: [m[1]] }, textAfter([line], [m[1]], 'end'))
  }
  for (const [ai, v] of Object.entries(p.gs1 || {})) add(`GS1 ${ai}: ${short(v)}`, { kind: 'gs1', ai }, v)
  for (const [name, v] of Object.entries(p.pairs || {})) add(`${name} = ${short(v)}`, { kind: 'key', key: name }, v)
  if (p.lines.length > 1) p.lines.slice(0, 10).forEach((l, i) => add(`Line ${i + 1}: ${short(l)}`, { kind: 'part', index: i + 1, sep: 'newline' }, l))
  else {
    const { by, parts } = partsOf(p.body, 'auto')
    if (by !== 'newline' && parts.length >= 2 && parts.length <= 10) parts.forEach((v, i) => add(`Part ${i + 1}: ${short(v)}`, { kind: 'part', index: i + 1, sep: 'auto' }, v))
  }
  return out
}

// ---- common rules and suggestions ------------------------------------------------------------------
/** JSON with the keys of every object sorted, so two equal values give the same text whatever their key order. */
const canonical = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]))
  : x))
/** What a rule does, without its name and switch: its values (texts of "Text after" in any order and case) and types. */
function ruleKey(rule) {
  const outputs = (Array.isArray(rule?.outputs) ? rule.outputs : []).map((o) => {
    const n = normalizeOutput(o)
    const texts = (Array.isArray(n.from.texts) ? n.from.texts : []).map((t) => String(t ?? '').trim().toLowerCase()).sort()
    return { ...n, from: { ...n.from, texts } }
  })
  const types = (Array.isArray(rule?.type_ids) ? rule.type_ids : []).map(Number).sort((a, b) => a - b)
  return canonical({ outputs, types })
}
/** Two rules do the same: the same values from the same places, with the same checks and clean-up, for the same types
 *  (their names and On/Off do not count). "Add common rules" marks a common rule that is in the list already. */
export function sameRule(a, b) {
  return ruleKey(a) === ruleKey(b)
}

const out = (ref, from, { check = {}, clean = {}, optional = false } = {}) => normalizeOutput({ ref, from, check, clean, optional })
const ruleOf = (name, outputs) => ({ name, enabled: true, type_ids: [], outputs })

/**
 * The rules "Add common rules" offers, in the order the sheet lists them: [{id, label, help, rank, rule}].
 * rank: the order to add them in (lower first). A rule that reads several named values must come before the "Text
 * after" rules, which would otherwise take the rest of a "SN:…;MAC:…" line as the serial number.
 */
export const COMMON_RULES = [
  { id: 'gs1-serial', label: 'Serial number in GS1 codes (AI 21)', help: '', rank: 1, rule: ruleOf('Serial number in GS1 codes (AI 21)', [out('ident.serial', { kind: 'gs1', ai: '21' })]) },
  { id: 'gs1-mpn', label: 'Part number in GS1 codes (AI 240)', help: '', rank: 2, rule: ruleOf('Part number in GS1 codes (AI 240)', [out('ident.mpn', { kind: 'gs1', ai: '240' })]) },
  {
    id: 'sn-after', label: '“S/N”, “SN” or “Serial” before the serial number', help: '', rank: 4,
    rule: ruleOf('Serial number after S/N', [out('ident.serial', { kind: 'after', texts: ['S/N', 'SN', 'Serial'] })]),
  },
  {
    id: 'mac-after', label: '“MAC” before the MAC address', help: '', rank: 5,
    rule: ruleOf('MAC address after MAC', [out('ident.mac', { kind: 'after', texts: ['MAC'] }, { check: { kind: 'mac' } })]),
  },
  {
    id: 'mac-bare', label: 'A bare MAC address (12 hex digits)', rank: 7,
    help: 'Some makers use the MAC address as the serial number. Then add a rule that saves the same value into both.',
    rule: ruleOf('A bare MAC address', [out('ident.mac', { kind: 'all' }, { check: { kind: 'mac' } })]),
  },
  {
    id: 'pn-after', label: '“P/N”, “PN” or “Part” before the part number', help: '', rank: 6,
    rule: ruleOf('Part number after P/N', [out('ident.mpn', { kind: 'after', texts: ['P/N', 'PN', 'Part'] })]),
  },
  {
    id: 'named', label: 'Several values with names (SN:…;MAC:…;PN:…)', help: '', rank: 3,
    rule: ruleOf('Several values with names', [
      out('ident.serial', { kind: 'key', key: 'SN' }, { optional: true }),
      out('ident.mac', { kind: 'key', key: 'MAC' }, { optional: true }),
      out('ident.mpn', { kind: 'key', key: 'PN' }, { optional: true }),
    ]),
  },
]

// Names on device labels and where their values go (unknown names -> Ignore).
const NAMED_REFS = { SN: 'ident.serial', SERIAL: 'ident.serial', MAC: 'ident.mac', PN: 'ident.mpn', PID: 'ident.mpn', MODEL: 'f.model' }
const LABEL_PREFIXES = [
  ['S/N', 'ident.serial'], ['SN', 'ident.serial'], ['Serial', 'ident.serial'], ['MAC', 'ident.mac'], ['P/N', 'ident.mpn'],
]
const isMacShape = (v) =>
  /^[0-9A-Fa-f]{2}([:.-])[0-9A-Fa-f]{2}(\1[0-9A-Fa-f]{2}){4}$/.test(v) ||
  /^[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}$/.test(v) ||
  (/^[0-9A-Fa-f]{12}$/.test(v) && /[A-Fa-f]/.test(v) && /[0-9]/.test(v))
const isEan = (v) => /^(\d{8}|\d{12,14})$/.test(v) && gtinOk(v)
const isAlnum = (v) => /^[A-Za-z0-9]+$/.test(v)

function nameFor(outputs, where) {
  const labels = [...new Set(outputs.filter((o) => o.ref !== 'ignore').map((o) => refLabel(o.ref)))]
  if (!labels.length) return `Ignore ${where}`
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0]
  return `${list} ${where}`.slice(0, 150)
}

/**
 * Rules suggested by one scan of a device label ("Learn from a device label"), best first:
 * [{name, enabled, type_ids, outputs}] (empty for an empty scan). GS1 with AI 21 → its serial; named values → one
 * value per name; 2–6 parts → one value per part, guessed by shape; a known label prefix → "Text after"; a MAC
 * address; a valid EAN/UPC → Ignore; else the whole scan with its length → Serial number.
 */
export function suggestRules(prepared) {
  const p = asPrepared(prepared)
  if (!p.text) return []
  const found = []
  if (p.gs1['21']) {
    const outputs = [out('ident.serial', { kind: 'gs1', ai: '21' })]
    if (p.gs1['01']) outputs.push(out('ignore', { kind: 'gs1', ai: '01' }, { optional: true }))
    found.push(ruleOf(nameFor(outputs, 'from GS1 element 21'), outputs))
  }
  const names = Object.keys(p.pairs)
  if (names.some((n) => NAMED_REFS[n])) {
    const outputs = names.slice(0, 10).map((n) => out(NAMED_REFS[n] || 'ignore', { kind: 'key', key: n }, { optional: true }))
    found.push(ruleOf(nameFor(outputs, 'from named values'), outputs))
  }
  if (!found.length) {
    const sep = /[\r\n]/.test(p.body) ? 'newline' : [';', '|', ',', 'tab'].find((s) => p.body.includes(s === 'tab' ? '\t' : s))
    const parts = sep ? partsOf(p.body, sep).parts : []
    if (parts.length >= 2 && parts.length <= 6 && parts.filter(Boolean).length >= 2) {
      let serial = parts.findIndex((v) => isAlnum(v) && /\d/.test(v) && !isEan(v) && !isMacShape(v))
      if (serial < 0) serial = parts.findIndex((v) => v && !/\s/.test(v) && !isEan(v) && !isMacShape(v))
      const outputs = parts.map((v, i) => {
        const from = { kind: 'part', index: i + 1, sep }
        if (v && isMacShape(v)) return out('ident.mac', from, { check: { kind: 'mac' } })
        if (i === serial) return out('ident.serial', from, { check: { kind: isAlnum(v) ? 'alnum' : 'any' } })
        return out('ignore', from, { optional: true })
      })
      if (outputs.some((o) => o.ref !== 'ignore')) found.push(ruleOf(nameFor(outputs, 'from the parts of the label'), outputs))
    }
  }
  if (!found.length) {
    const prefix = LABEL_PREFIXES.find(([t]) => new RegExp(`^${escapeRe(t)}(?![A-Za-z0-9])`, 'i').test(p.text))
    if (prefix && textAfter(p.lines, [prefix[0]], 'end')) {
      const outputs = [out(prefix[1], { kind: 'after', texts: [prefix[0]] }, { check: { kind: prefix[1] === 'ident.mac' ? 'mac' : 'any' } })]
      found.push(ruleOf(`${refLabel(prefix[1])} after ${prefix[0]}`, outputs))
    }
  }
  if (!found.length && isMacShape(p.text)) {
    const outputs = [out('ident.mac', { kind: 'all' }, { check: { kind: 'mac' } })]
    found.push(ruleOf(nameFor(outputs, 'from the whole scan'), outputs))
  }
  if (!found.length && isEan(p.text)) {
    const n = p.text.length
    found.push(ruleOf(`Ignore product barcodes (${n} digits)`, [out('ignore', { kind: 'all' }, { check: { kind: 'digits', min: n, max: n } })]))
  }
  if (!found.length) {
    const v = p.text.replace(/\s+/g, '')
    const n = v.length
    const outputs = [out('ident.serial', { kind: 'all' }, { check: { kind: isAlnum(v) ? 'alnum' : 'any', min: n, max: n } })]
    found.push(ruleOf(nameFor(outputs, 'from the whole scan'), outputs))
  }
  return found
}
