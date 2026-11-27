// Scanned-value normalization. Mirrors backend/app/services/codes.py - keep them in sync.
const AIM_RE = /^\][A-Za-z][0-9A-Za-z]/
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/g
const MAC_RE = /^[0-9A-F]{2}([:\-.]?[0-9A-F]{2}){5}$/
const GS = '\x1d'
const GS1_AIM = new Set([']C1', ']e0', ']d2', ']Q3', ']J1'])
const GS1_AIS = {
  '00': 18, '01': 14, '02': 14, 10: null, 11: 6, 12: 6, 13: 6, 15: 6, 16: 6, 17: 6, 20: 2, 21: null, 22: null,
  240: null, 241: null, 250: null, 251: null, 30: null, 37: null, 400: null, 401: null, 402: 17, 403: null,
  410: 13, 411: 13, 412: 13, 413: 13, 414: 13, 420: null, 421: null, 422: 3, 8004: null, 8005: 6, 8008: null,
  90: null, 91: null, 92: null, 93: null, 94: null, 95: null, 96: null, 97: null, 98: null, 99: null,
}

export const normalizeCode = (v) => (v || '').replace(/\s+/g, '').toUpperCase()

export function stripAim(value) {
  return AIM_RE.test(value) ? [value.slice(0, 3), value.slice(3)] : [null, value]
}

export function gtinOk(d) {
  if (!/^\d+$/.test(d) || ![8, 12, 13, 14].includes(d.length)) return false
  const body = d.slice(0, -1)
  const check = Number(d.at(-1))
  let total = 0
  ;[...body].reverse().forEach((c, i) => (total += Number(c) * (i % 2 === 0 ? 3 : 1)))
  return (10 - (total % 10)) % 10 === check
}
export const gtin14 = (v) => (gtinOk(v.trim()) ? v.trim().padStart(14, '0') : null)

export function normalizeIdentifier(value, kind = 'other') {
  const v = (value || '').replace(/\s+/g, '').toUpperCase()
  if (kind === 'mac') {
    const compact = v.replace(/[:\-.]/g, '')
    return /^[0-9A-F]{12}$/.test(compact) ? compact : v
  }
  if (/^\d+$/.test(v)) return gtin14(v) || v
  if (MAC_RE.test(v)) {
    const compact = v.replace(/[:\-.]/g, '')
    if (/^[0-9A-F]{12}$/.test(compact)) return compact
  }
  return v
}

export function identifierVariants(value) {
  const v = (value || '').replace(/\s+/g, '').toUpperCase()
  const out = [normalizeIdentifier(v), normalizeIdentifier(v, 'mac'), v]
  return out.filter((x, i) => x && out.indexOf(x) === i)
}

export function parseGs1(value, aim) {
  let text = value.trim()
  const out = {}
  if (text.startsWith('(')) {
    for (const m of text.matchAll(/\((\d{2,4})\)([^(]*)/g)) out[m[1]] = m[2].trim()
    return out
  }
  if (!GS1_AIM.has(aim) && !text.includes(GS)) return out
  text = text.replace(/^\x1d+/, '')
  let i = 0
  while (i < text.length) {
    const ai = [2, 3, 4].map((n) => text.slice(i, i + n)).find((s) => s in GS1_AIS)
    if (!ai) break
    i += ai.length
    const len = GS1_AIS[ai]
    if (len === null) {
      let end = text.indexOf(GS, i)
      if (end === -1) end = text.length
      out[ai] = text.slice(i, end)
      i = end + 1
    } else {
      out[ai] = text.slice(i, i + len)
      i += len
      if (text[i] === GS) i += 1
    }
  }
  return out
}

export function scanCandidates(raw) {
  const text = (raw || '').replace(/^[\r\n\t ]+|[\r\n\t ]+$/g, '')
  const [aim, body] = stripAim(text)
  const gs1 = parseGs1(body, aim)
  const plain = body.replace(CONTROL_RE, '').trim()
  const values = []
  const add = (v) => {
    if (!v) return
    for (const n of identifierVariants(v)) if (!values.includes(n)) values.push(n)
  }
  add(plain)
  if (gs1['01']) add(gs1['01'])
  if (gs1['21']) add(gs1['21'])
  if (gs1['8004']) add(gs1['8004'])
  if (gs1['00']) add(gs1['00'])
  if (plain.includes(' ')) add(plain.replace(/ /g, ''))
  return { raw, aim, text: plain, gs1, values, internal: normalizeCode(plain) }
}
