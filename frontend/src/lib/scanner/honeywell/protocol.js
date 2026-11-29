// Honeywell serial menu-command protocol (Xenon Ultra 196X User Guide, chapter 11, PDF p.257-261).
// Pure functions only (no DOM, no Vue) so they run in Node tests too.
//
// Command:  SYN M CR  Tag(3) SubTag(3) Data [,SubTag Data] [;Tag SubTag Data]  Storage('!' or '.')
// Reply:    the command echoed with a status byte before each punctuation mark:
//           ACK = processed, ENQ = invalid tag/subtag, NAK = value out of range.
// Not documented (so every parser here is tolerant): whether the reply repeats SYN M CR, ends
// with CR/LF, or keeps the final '.' (the guide's own single-item examples omit it).

export const SYN = 0x16
export const CR = 0x0d
export const LF = 0x0a
export const ACK = 0x06
export const ENQ = 0x05
export const NAK = 0x15
export const BEL = 0x07
export const ESC = 0x1b

const M = 0x4d
const PUNCT = new Set([0x2c, 0x3b, 0x2e, 0x21]) // , ; . !
const TERMINATORS = new Set([0x2e, 0x21]) // . !
const STATUS = { [ACK]: 'ack', [ENQ]: 'enq', [NAK]: 'nak' }
const isStatus = (b) => b === ACK || b === ENQ || b === NAK
const isSpace = (b) => b === 0x20 || b === 0x09 || b === CR || b === LF || b === 0

export const PREFIX = Uint8Array.of(SYN, M, CR)
export const TRIGGER_ON = Uint8Array.of(SYN, 0x54, CR) // SYN T CR (PDF p.260)
export const TRIGGER_OFF = Uint8Array.of(SYN, 0x55, CR) // SYN U CR

/** ASCII bytes of a command body; throws on characters a menu command cannot carry. */
export function asciiBytes(text) {
  const s = String(text)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c > 0x7e) throw new Error(`Invalid character in scanner command: ${JSON.stringify(s[i])}`)
    out[i] = c
  }
  return out
}

/**
 * Bytes of a menu command: SYN M CR + body + storage. storage: '.' saved (non-volatile),
 * '!' temporary (volatile, until power-off), '' = no storage character.
 * prefix: false leaves out SYN M CR (imaging experiments in the Lab).
 */
export function menuCommand(body, storage = '.', { prefix = true } = {}) {
  if (!['.', '!', ''].includes(storage)) throw new Error(`Invalid storage character: ${storage}`)
  const text = asciiBytes(String(body) + storage)
  if (!prefix) return text
  const out = new Uint8Array(PREFIX.length + text.length)
  out.set(PREFIX, 0)
  out.set(text, PREFIX.length)
  return out
}

/** Index of the byte after a SYN M CR sequence at/after `from`, or -1. */
export function findPrefixEnd(bytes, from = 0) {
  for (let i = Math.max(0, from); i + 2 < bytes.length; i++) {
    if (bytes[i] === SYN && (bytes[i + 1] === M || bytes[i + 1] === 0x6d) && bytes[i + 2] === CR) return i + 3
  }
  return -1
}

/** Index just after the first [ACK|ENQ|NAK] followed by '.' or '!', or -1. */
export function findReplyEnd(bytes, from = 0) {
  for (let i = Math.max(0, from); i + 1 < bytes.length; i++) {
    if (isStatus(bytes[i]) && TERMINATORS.has(bytes[i + 1])) return i + 2
  }
  return -1
}

/** Index of the first status byte (ACK/ENQ/NAK) at/after `from`, or -1. */
export function findStatus(bytes, from = 0) {
  for (let i = Math.max(0, from); i < bytes.length; i++) if (isStatus(bytes[i])) return i
  return -1
}

function latin1(bytes, start = 0, end = bytes.length) {
  let s = ''
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i])
  return s
}

/**
 * Parse ONE reply (including its terminator).
 * -> { items: [{ tag, sub, data, status }], status: 'ack'|'enq'|'nak'|'mixed' ('none' when no
 *    status byte was found), text, prefixEchoed }
 * Tolerant of: a leading echoed SYN M CR, CR/LF/spaces between items or after the terminator,
 * lower/upper case, a missing final '.'. The first item and items after ';' are TAG+SUB+DATA;
 * items after ',' are SUB+DATA of the previous tag. `text` is the reply without the prefix and
 * the status bytes (e.g. 'BEPLVL3.').
 */
export function parseReply(bytes, { firstTag } = {}) {
  const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(String(bytes), (ch) => ch.charCodeAt(0) & 0xff)
  let start = -1
  let prefixEchoed = false
  const p = findPrefixEnd(b)
  const firstStatus = findStatus(b)
  if (p >= 0 && (firstStatus < 0 || p <= firstStatus)) {
    start = p
    prefixEchoed = true
  } else if (firstTag) {
    const at = latin1(b).toUpperCase().indexOf(String(firstTag).toUpperCase())
    if (at >= 0 && (firstStatus < 0 || at < firstStatus)) start = at
  }
  if (start < 0) {
    // No anchor: the first item cannot contain CR/LF, so it starts after the last line break.
    start = 0
    for (let i = (firstStatus < 0 ? b.length : firstStatus) - 1; i >= 0; i--) {
      if (b[i] === CR || b[i] === LF) {
        start = i + 1
        break
      }
    }
  }
  const items = []
  let tag = ''
  let sep = ';' // the first item carries its tag
  let cur = ''
  let text = ''
  let expectSep = false
  for (let i = start; i < b.length; i++) {
    const c = b[i]
    if (isStatus(c)) {
      const raw = cur.replace(/[\r\n\0]+/g, '').trim()
      let sub = ''
      let data = ''
      if (sep === ';' || !tag) {
        tag = raw.slice(0, 3).toUpperCase()
        sub = raw.slice(3, 6).toUpperCase()
        data = raw.slice(6)
      } else {
        sub = raw.slice(0, 3).toUpperCase()
        data = raw.slice(3)
      }
      items.push({ tag, sub, data, status: STATUS[c] })
      cur = ''
      expectSep = true
      continue
    }
    if (!cur && isSpace(c)) continue
    if (!cur && expectSep && PUNCT.has(c)) {
      // The punctuation mark after a status byte: ',' same tag, ';' new tag, '.'/'!' end.
      sep = String.fromCharCode(c)
      text += sep
      expectSep = false
      if (TERMINATORS.has(c)) break
      continue
    }
    if (expectSep) {
      sep = ',' // no separator after the status: treat as the same tag
      expectSep = false
    }
    cur += String.fromCharCode(c)
    if (c !== CR && c !== LF && c !== 0) text += String.fromCharCode(c)
  }
  const kinds = new Set(items.map((it) => it.status))
  const status = !items.length ? 'none' : kinds.size === 1 ? items[0].status : 'mixed'
  return { items, status, text: text.trim(), prefixEchoed }
}

/** Key of a reply item, e.g. 'BEPLVL'. */
export const itemKey = (it) => it.tag + it.sub

/**
 * Join settings into one command body, grouped by tag in first-seen order:
 * { BEPLVL: '2', BELBEP: '1', BEPRPT: '2' } -> 'BEPLVL2,RPT2;BELBEP1'.
 */
export function groupCommand(changes) {
  const groups = new Map()
  for (const [rawKey, rawValue] of Object.entries(changes || {})) {
    const key = String(rawKey).toUpperCase()
    if (!/^[A-Z0-9_]{6}$/.test(key)) throw new Error(`Invalid setting key: ${rawKey}`)
    const value = rawValue === null || rawValue === undefined ? '' : String(rawValue)
    if (/[,;.!]/.test(value) || /[^\x20-\x7e]/.test(value)) throw new Error(`Invalid value for ${key}: ${JSON.stringify(value)}`)
    const tag = key.slice(0, 3)
    if (!groups.has(tag)) groups.set(tag, [])
    groups.get(tag).push(key.slice(3) + value)
  }
  return [...groups].map(([tag, subs]) => tag + subs.join(',')).join(';')
}

function readU16BE(b, i) {
  return (b[i] << 8) | b[i + 1]
}
function readU32LE(b, i) {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0
}
function readI32LE(b, i) {
  return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)
}

const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

// Walk the JPEG segment structure from SOI.
// -> { end (after EOI) | -1, width, height, components (Nf of the frame header: 1 = grayscale, 3 = color; 0 = not seen), ok }
function walkJpeg(b, start) {
  let i = start + 2
  let width = 0
  let height = 0
  let components = 0
  while (i < b.length) {
    if (b[i] !== 0xff) return { end: -1, width, height, components, ok: false }
    let marker = b[i + 1]
    while (marker === 0xff && i + 2 < b.length) {
      i++ // fill bytes
      marker = b[i + 1]
    }
    if (marker === undefined) break
    if (marker === 0xd9) return { end: i + 2, width, height, components, ok: true }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2
      continue
    }
    if (i + 3 >= b.length) break
    const len = readU16BE(b, i + 2)
    if (len < 2) return { end: -1, width, height, components, ok: false }
    if (SOF_MARKERS.has(marker) && i + 8 < b.length) {
      height = readU16BE(b, i + 5)
      width = readU16BE(b, i + 7)
      if (i + 9 < b.length) components = b[i + 9]
    }
    i += 2 + len
    if (marker === 0xda) {
      // Entropy-coded data: runs until a marker that is not a stuffed 0x00 or a restart marker.
      while (i + 1 < b.length) {
        if (b[i] === 0xff && b[i + 1] !== 0x00 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7) && b[i + 1] !== 0xff) break
        i++
      }
      if (i + 1 >= b.length) break
    }
  }
  return { end: -1, width, height, components, ok: true } // incomplete so far
}

function findSeq(b, seq, from = 0) {
  outer: for (let i = Math.max(0, from); i + seq.length <= b.length; i++) {
    for (let j = 0; j < seq.length; j++) if (b[i + j] !== seq[j]) continue outer
    return i
  }
  return -1
}

const BMP_DIB_SIZES = new Set([12, 40, 52, 56, 64, 108, 124])

/** Plausible BMP header at index i (enough bytes for the checks that are possible). */
export function looksLikeBmp(b, i) {
  if (b[i] !== 0x42 || b[i + 1] !== 0x4d) return false
  if (b.length - i < 18) return false
  const size = readU32LE(b, i + 2)
  if (size < 26 || size > 64 * 1024 * 1024) return false
  if (b[i + 6] || b[i + 7] || b[i + 8] || b[i + 9]) return false // reserved
  const offset = readU32LE(b, i + 10)
  if (offset < 26 || offset >= size) return false
  return BMP_DIB_SIZES.has(readU32LE(b, i + 14))
}

/**
 * Find a picture inside a byte stream (whatever framing surrounds it).
 * -> { done, format: 'jpeg'|'bmp'|'tiff'|null, image: Uint8Array|null, start, end, width, height, components }
 * JPEG: SOI (FF D8 FF) to its EOI, following the segment structure (falls back to the last
 * FF D9); done when EOI was seen. BMP: 'BM' + little-endian size field; done when that many
 * bytes are there. TIFF: 'II*\0' / 'MM\0*'; never done here (the caller decides on idle).
 * components: color components of a JPEG frame (1 = grayscale, 3 = color), null when not known.
 */
export function extractImage(bytes) {
  const b = bytes
  const none = { done: false, format: null, image: null, start: -1, end: -1, width: 0, height: 0, components: null }
  const jpg = findSeq(b, [0xff, 0xd8, 0xff])
  let bmp = -1
  for (let i = b.indexOf(0x42); i >= 0 && i + 1 < b.length; i = b.indexOf(0x42, i + 1)) {
    if (b[i + 1] === 0x4d && looksLikeBmp(b, i)) {
      bmp = i
      break
    }
  }
  let tif = findSeq(b, [0x49, 0x49, 0x2a, 0x00])
  const tifMM = findSeq(b, [0x4d, 0x4d, 0x00, 0x2a])
  if (tif < 0 || (tifMM >= 0 && tifMM < tif)) tif = tifMM
  const firsts = [
    ['jpeg', jpg],
    ['bmp', bmp],
    ['tiff', tif],
  ].filter(([, at]) => at >= 0)
  if (!firsts.length) return none
  firsts.sort((x, y) => x[1] - y[1])
  const [format, start] = firsts[0]
  if (format === 'jpeg') {
    const w = walkJpeg(b, start)
    let end = w.end
    if (end < 0 && !w.ok) {
      // Unexpected structure: fall back to the last EOI marker.
      for (let i = b.length - 2; i > start; i--) {
        if (b[i] === 0xff && b[i + 1] === 0xd9) {
          end = i + 2
          break
        }
      }
    }
    const components = w.components || null
    if (end < 0) return { done: false, format, image: b.subarray(start), start, end: b.length, width: w.width, height: w.height, components }
    return { done: true, format, image: b.subarray(start, end), start, end, width: w.width, height: w.height, components }
  }
  if (format === 'bmp') {
    const size = readU32LE(b, start + 2)
    const dib = readU32LE(b, start + 14)
    let width = 0
    let height = 0
    if (b.length - start >= 26) {
      if (dib === 12) {
        width = b[start + 18] | (b[start + 19] << 8)
        height = b[start + 20] | (b[start + 21] << 8)
      } else {
        width = Math.abs(readI32LE(b, start + 18))
        height = Math.abs(readI32LE(b, start + 22))
      }
    }
    const done = b.length - start >= size
    const end = done ? start + size : b.length
    return { done, format, image: b.subarray(start, end), start, end, width, height, components: null }
  }
  return { done: false, format, image: b.subarray(start), start, end: b.length, width: 0, height: 0, components: null }
}

/**
 * Best-effort parse of the REVINF (Show Software Revision) text. Its format is not documented;
 * lines look like "Name: value". -> { fields, model, serialNumber, firmware }
 */
export function parseRevinf(text) {
  const fields = {}
  for (const line of String(text || '').split(/[\r\n]+/)) {
    const m = line.match(/^\s*([^:=\t]{2,48}?)\s*[:=\t]\s*(.+?)\s*$/)
    if (!m) continue
    const name = m[1].replace(/[\x00-\x1f]/g, '').trim()
    if (name && !(name in fields)) fields[name] = m[2].replace(/[\x00-\x1f]/g, '').trim()
  }
  const pick = (...patterns) => {
    for (const re of patterns) {
      const k = Object.keys(fields).find((name) => re.test(name))
      if (k && fields[k]) return fields[k]
    }
    return ''
  }
  return {
    fields,
    model: pick(/product\s*name/i, /^model/i, /product/i, /device/i),
    serialNumber: pick(/serial\s*(number|no\.?|#)/i, /^s\/?n$/i, /serial/i),
    firmware: pick(/software\s*part/i, /firmware/i, /software\s*rev/i, /app.*(part|rev)/i, /revision/i, /version/i),
  }
}

const NAMES = { [ACK]: 'ACK', [ENQ]: 'ENQ', [NAK]: 'NAK', [SYN]: 'SYN', [CR]: 'CR', [LF]: 'LF', [BEL]: 'BEL', 0x1d: 'GS', 0x1e: 'RS', 0x04: 'EOT', 0x09: 'TAB', [ESC]: 'ESC' }

/** Printable debug view: control bytes as ⟨ACK⟩ ⟨CR⟩ …, other non-ASCII bytes as ⟨0xNN⟩. */
export function visible(bytes) {
  const b = typeof bytes === 'string' ? Array.from(bytes, (ch) => ch.charCodeAt(0)) : bytes || []
  let s = ''
  for (const c of b) {
    if (NAMES[c]) s += `⟨${NAMES[c]}⟩`
    else if (c >= 0x20 && c <= 0x7e) s += String.fromCharCode(c)
    else s += `⟨0x${c.toString(16).toUpperCase().padStart(2, '0')}⟩`
  }
  return s
}

/** Hex dump "16 4D 0D …", at most `max` bytes (0 = all). */
export function hex(bytes, max = 64) {
  const b = bytes || []
  const n = max > 0 ? Math.min(b.length, max) : b.length
  const parts = []
  for (let i = 0; i < n; i++) parts.push(b[i].toString(16).toUpperCase().padStart(2, '0'))
  let s = parts.join(' ')
  if (n < b.length) s += ` … (+${b.length - n} bytes)`
  return s
}

/** Concatenate byte arrays. */
export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
