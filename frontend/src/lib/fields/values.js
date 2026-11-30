// How template values print: Python's str() and display_value() (backend/app/services/fields.py),
// so browser previews print what the server prints. Internal helper of lib/fields (template.js,
// context.js); other modules use render() from template.js instead.

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
export const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
export const hasOwn = own

/** Python's repr of a float or str() of an int, for a JSON number. */
function pyNumber(n) {
  if (Number.isInteger(n)) return Math.abs(n) < 1e21 ? String(n) : BigInt(n).toString()
  if (!Number.isFinite(n)) return Number.isNaN(n) ? 'nan' : n > 0 ? 'inf' : '-inf'
  const [mantissa, e] = n.toExponential().split('e')
  const exp = Number(e)
  if (exp < -4 || exp >= 16) return `${mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`
  return String(n)
}

function pyRepr(v) {
  if (typeof v !== 'string') return pyStr(v)
  const quote = v.includes("'") && !v.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of v) {
    const c = ch.codePointAt(0)
    if (ch === quote || ch === '\\') out += '\\' + ch
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (c < 0x20 || c === 0x7f) out += '\\x' + c.toString(16).padStart(2, '0')
    else out += ch
  }
  return out + quote
}

/** Python's str() of a JSON value. */
export function pyStr(v) {
  if (v === null || v === undefined) return 'None'
  if (v === true) return 'True'
  if (v === false) return 'False'
  if (typeof v === 'number') return pyNumber(v)
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return '[' + v.map(pyRepr).join(', ') + ']'
  if (typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ') + '}'
  return String(v)
}

/** fields.py display_value(): Yes/No, a list joined with ", ", null as "". */
export function displayValue(v) {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (Array.isArray(v)) return v.map(pyStr).join(', ')
  if (v === null || v === undefined) return ''
  return pyStr(v)
}

/** A resolved template value: a dict prints its "_" entry (or nothing), anything else display_value. */
export function formatValue(v) {
  while (isDict(v)) {
    if (!own(v, '_')) return ''
    v = v._
  }
  return displayValue(v)
}

// ---- sample values ------------------------------------------------------------------------------
export const SAMPLE_SERIAL = 'SN123456789'
export const SAMPLE_MAC = '78:45:58:AA:BB:CC'
const isMacField = (f) => f.key === 'mac' || /\bmac\b/i.test(f.label || '')

/** The sample value of a field definition: code fields SN123456789 (MAC fields 78:45:58:AA:BB:CC),
 * other fields their default, else their label. */
export function fieldSample(f) {
  if (f.type === 'code') return isMacField(f) ? SAMPLE_MAC : SAMPLE_SERIAL
  const d = f.default
  if (d !== null && d !== undefined && d !== '' && !(Array.isArray(d) && !d.length)) return Array.isArray(d) ? d.join(', ') : String(d)
  return f.label || f.key
}
