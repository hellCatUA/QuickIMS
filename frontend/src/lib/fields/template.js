// Templates for names and labels in the browser: the twin of backend/app/services/templating.py.
// Both renderers run the shared vectors in backend/tests/data/template_cases.json (node
// scripts/test-fields.mjs and pytest), so a preview here prints what the server prints.
//
//   token  = "{{" ws path { ws "|" ws filter } ws "}}"          path = [A-Za-z0-9_.-]+
//   filter = "or:" (quoted | path) | "upper" | "lower" | "required" | "before:" quoted | "after:" quoted
//   quoted = '"' { any character except " \ { } | \" | \\ } '"'
//
// A token whose filter part does not parse stays literal text. Values: a dict prints its "_" entry,
// a list its items joined with ", ", true/false "Yes"/"No", null "". Modes: "label" trims the result,
// "name" also turns each run of whitespace into one space. Pure module: runs in Node.

import { formatValue, hasOwn as own, isDict } from './values.js'

// Python's whitespace (str.isspace(), the \s of its re module), so both renderers agree.
const WS_CODES = [0x9, 0xa, 0xb, 0xc, 0xd, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000]
const WS_SET = new Set(WS_CODES.map((c) => String.fromCharCode(c)))
const WS = WS_CODES.map((c) => '\\u' + c.toString(16).padStart(4, '0')).join('')
const TOKEN_SOURCE = `\\{\\{[${WS}]*([A-Za-z0-9_.\\-]+(?:[${WS}]*\\|[^{}]*)?)[${WS}]*\\}\\}`
const PATH = /[A-Za-z0-9_.-]+/y
const FILTER_NAME = new RegExp(`[^${WS}|:]+`, 'y')
const WORD = new RegExp(`[^${WS}|]+`, 'y')
const WS_RUN = new RegExp(`[${WS}]+`, 'g')
const LEADING_WS = new RegExp(`^[${WS}]+`)
const TRAILING_WS = new RegExp(`[${WS}]+$`)
const ASKED_KEY = /^[a-z][a-z0-9_]{0,31}$/
const MAX_ASKED = 3
const FILTERS = ['or', 'upper', 'lower', 'required', 'before', 'after']
// parse(): the order the composer writes; another order (or a filter twice) makes a "custom" chip
const CANONICAL = { or: 0, upper: 1, lower: 1, required: 2, before: 3, after: 4 }

const tokens = () => new RegExp(TOKEN_SOURCE, 'g')
const strip = (s) => s.replace(LEADING_WS, '').replace(TRAILING_WS, '')

function matchAt(re, s, i) {
  re.lastIndex = i
  const m = re.exec(s)
  return m ? m[0] : null
}

function lookupPath(ctx, path) {
  let cur = ctx
  for (const part of path.split('.')) {
    if (isDict(cur) && own(cur, part)) cur = cur[part]
    else return ''
  }
  return cur
}

// ---- parsing ----------------------------------------------------------------------------------
function skipWs(s, i) {
  while (i < s.length && WS_SET.has(s[i])) i++
  return i
}

/** The quoted text starting at s[i] === '"' -> [text, index after the closing quote]; throws a message. */
function quoted(s, i, name, token) {
  let out = ''
  i++
  while (i < s.length) {
    const c = s[i]
    if (c === '"') return [out, i + 1]
    if (c === '\\') {
      if (i + 1 >= s.length) break
      const next = String.fromCodePoint(s.codePointAt(i + 1))
      if (next !== '"' && next !== '\\') throw new Error(`Unknown escape “\\${next}” in ${token}`)
      out += next
      i += 2
      continue
    }
    out += c
    i++
  }
  throw new Error(`Missing closing quote after “${name}:” in ${token}`)
}

const parsedCache = new Map()

/** {path, filters} for a token, or {path, error}. filters: [name, arg] as in templating.py. */
function parseToken(token, inner) {
  const hit = parsedCache.get(token)
  if (hit) return hit
  const result = parseInner(token, inner)
  if (parsedCache.size > 2048) parsedCache.clear()
  parsedCache.set(token, result)
  return result
}

function parseInner(token, inner) {
  const path = matchAt(PATH, inner, 0)
  const s = inner.slice(path.length).replace(TRAILING_WS, '')
  const filters = []
  const fail = (error) => ({ path, error })
  let i = 0
  for (;;) {
    i = skipWs(s, i)
    if (i >= s.length) return { path, filters }
    if (s[i] !== '|') return fail(`Unexpected “${matchAt(WORD, s, i)}” in ${token}`)
    i = skipWs(s, i + 1)
    let name = matchAt(FILTER_NAME, s, i)
    let j
    if (name === null) {
      if (i >= s.length || s[i] === '|') return fail(`Missing filter after “|” in ${token}`)
      name = s[i]
      j = i + 1
    } else {
      j = i + name.length
    }
    if (!FILTERS.includes(name)) return fail(`Unknown filter “${name}” in ${token}`)
    try {
      if (name === 'upper' || name === 'lower' || name === 'required') {
        filters.push([name, null])
        i = j
      } else if (name === 'before' || name === 'after') {
        if (s.slice(j, j + 2) !== ':"') return fail(`Missing text after “${name}:” in ${token}`)
        const [text, end] = quoted(s, j + 1, name, token)
        filters.push([name, text])
        i = end
      } else {
        if (s.slice(j, j + 1) !== ':') return fail(`Missing field or text after “or:” in ${token}`)
        if (s.slice(j + 1, j + 2) === '"') {
          const [text, end] = quoted(s, j + 1, 'or', token)
          filters.push(['or', ['text', text]])
          i = end
        } else {
          const p = matchAt(PATH, s, j + 1)
          if (p === null) return fail(`Missing field or text after “or:” in ${token}`)
          filters.push(['or', ['path', p]])
          i = j + 1 + p.length
        }
      }
    } catch (e) {
      return fail(e.message)
    }
  }
}

function* eachToken(template) {
  for (const m of String(template || '').matchAll(tokens())) yield [m, parseToken(m[0], m[1])]
}

const REQUIRED_EMPTY = Symbol('required')

function apply({ path, filters }, ctx) {
  let value = formatValue(lookupPath(ctx, path))
  for (const [name, arg] of filters) {
    if (name === 'or') {
      if (value === '') value = arg[0] === 'text' ? arg[1] : formatValue(lookupPath(ctx, arg[1]))
    } else if (name === 'upper') value = value.toUpperCase()
    else if (name === 'lower') value = value.toLowerCase()
    else if (name === 'required') {
      if (value === '') return REQUIRED_EMPTY
    } else if (name === 'before') {
      if (value !== '') value = arg + value
    } else if (name === 'after') {
      if (value !== '') value = value + arg
    }
  }
  return value
}

function finish(text, mode) {
  return mode === 'name' ? strip(text.replace(WS_RUN, ' ')) : strip(text)
}

const modeOf = (opts) => (typeof opts === 'string' ? opts : opts?.mode) || 'label'

function pathsOf({ path, filters }) {
  return [path, ...filters.filter(([n, a]) => n === 'or' && a[0] === 'path').map(([, a]) => a[1])]
}

// ---- API ----------------------------------------------------------------------------------------
/** The template filled from ctx. opts: {mode: 'label' | 'name'} (default label). */
export function render(template, ctx, opts = {}) {
  if (!template) return ''
  const mode = modeOf(opts)
  let requiredEmpty = false
  const out = String(template).replace(tokens(), (whole, inner) => {
    const parsed = parseToken(whole, inner)
    if (parsed.error) return whole
    const value = apply(parsed, ctx || {})
    if (value === REQUIRED_EMPTY) {
      requiredEmpty = true
      return ''
    }
    return value
  })
  return requiredEmpty ? '' : finish(out, mode)
}

/** Messages for tokens that contain "|" but do not parse; in name mode also for the asked values. */
export function check(template, opts = {}) {
  const mode = modeOf(opts)
  const messages = []
  const asked = []
  const add = (msg) => {
    if (!messages.includes(msg)) messages.push(msg)
  }
  for (const [m, parsed] of eachToken(template)) {
    if (parsed.error) {
      add(parsed.error)
      continue
    }
    if (mode !== 'name') continue
    for (const p of pathsOf(parsed)) {
      if (!p.startsWith('input.')) continue
      const key = p.slice('input.'.length)
      if (!ASKED_KEY.test(key)) add(`Use a-z, 0-9 and _ after “input.” in ${m[0]}`)
      else if (!asked.includes(key)) asked.push(key)
    }
  }
  if (asked.length > MAX_ASKED) messages.push(`At most ${MAX_ASKED} values can be asked when scanning`)
  return messages
}

/** The paths a template reads (or: paths included), in order of appearance, each once. */
export function refsOf(template) {
  const out = []
  for (const [, parsed] of eachToken(template)) {
    if (parsed.error) continue
    for (const p of pathsOf(parsed)) if (!out.includes(p)) out.push(p)
  }
  return out
}

function fieldPart(raw, inner) {
  const parsed = parseToken(raw, inner)
  const part = { kind: 'field', path: parsed.path, or: null, case: '', required: false, before: '', after: '', raw, custom: false }
  if (parsed.error) return { ...part, custom: true }
  let last = -1
  for (const [name, arg] of parsed.filters) {
    const order = CANONICAL[name]
    if (order <= last) part.custom = true
    last = Math.max(last, order)
    if (name === 'or') part.or = arg[0] === 'path' ? { path: arg[1] } : { text: arg[1] }
    else if (name === 'upper' || name === 'lower') part.case = name
    else if (name === 'required') part.required = true
    else part[name] = arg
  }
  return part
}

/** Text and field parts, for the composer. Tokens that do not parse, or whose filters are not in
 * the order or -> case -> required -> before -> after (each once), are custom parts. */
export function parse(template) {
  const s = String(template ?? '')
  const parts = []
  let last = 0
  for (const m of s.matchAll(tokens())) {
    if (m.index > last) parts.push({ kind: 'text', text: s.slice(last, m.index) })
    parts.push(fieldPart(m[0], m[1]))
    last = m.index + m[0].length
  }
  if (last < s.length) parts.push({ kind: 'text', text: s.slice(last) })
  return parts
}

const quote = (text) => '"' + String(text).replace(/[{}]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

function canonicalToken(p) {
  let s = '{{' + p.path
  if (p.or && typeof p.or.path === 'string' && p.or.path) s += '|or:' + p.or.path
  else if (p.or && typeof p.or.text === 'string') s += '|or:' + quote(p.or.text)
  if (p.case === 'upper' || p.case === 'lower') s += '|' + p.case
  if (p.required) s += '|required'
  if (p.before) s += '|before:' + quote(p.before)
  if (p.after) s += '|after:' + quote(p.after)
  return s + '}}'
}

/** The template for parts. A field part is written in the canonical form without spaces, e.g.
 * {{f.serial|or:ident.serial|upper|required|before:"S/N "}}, unless it still means exactly what its
 * raw text says (then the raw text is kept), so serialize(parse(t)) === t. Custom parts keep raw. */
export function serialize(parts) {
  return (parts || []).map((p) => {
    if (!p) return ''
    if (p.kind === 'text') return String(p.text ?? '')
    if (p.custom && typeof p.raw === 'string') return p.raw
    const canonical = canonicalToken(p)
    if (typeof p.raw === 'string' && p.raw) {
      const again = parse(p.raw)
      if (again.length === 1 && again[0].kind === 'field' && !again[0].custom && canonicalToken(again[0]) === canonical) return p.raw
    }
    return canonical
  }).join('')
}
