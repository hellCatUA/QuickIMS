// Honeywell scanner controller (USB Serial mode): one command at a time, replies parsed, scans
// passed on to the scan bus, state in the reactive `hw` object for the UI.
// Changes from the UI are drafts until the user saves: "Try" = temporary ('!', until power-off),
// "Save to scanner" = permanent ('.').
import { reactive } from 'vue'
import { emitScan } from '../bus.js'
import { onSerialState, serial, setSerialSink, writeSerial } from '../serial.js'
import { BY_KEY, FACTORY_RESET, TRIGGER_MODES, TRIGGER_MODE_IDS, keysIn, validateValue } from './catalog.js'
import {
  BEL,
  CR,
  SYN,
  TRIGGER_OFF,
  TRIGGER_ON,
  concatBytes,
  extractImage,
  groupCommand,
  hex,
  menuCommand,
  parseReply,
  parseRevinf,
  visible,
} from './protocol.js'
import { hwSettings } from './settings.js'
import { createRouter, decodeText } from './stream.js'

const LOG_MAX = 400
const CAPS_KEY = 'qims.honeywell.caps'
const TRIGGER_KEY = 'qims.honeywell.triggerMode'
const MAX_COMMAND = 180

function readStore(key, fallback) {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}
function writeStore(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* private mode / no storage */
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const hw = reactive({
  status: 'disconnected', // 'disconnected' | 'checking' | 'ready' | 'no-reply' | 'error'
  busy: false,
  busyLabel: '',
  identity: null, // { model, serialNumber, firmware, text, fields }
  values: {}, // key -> data string from the ACTIVE table (what the scanner uses right now)
  saved: {}, // key -> data string from the SAVED table (when read)
  caps: { ...(readStore(CAPS_KEY, {})?.default || {}) }, // Lab results, persisted per scanner
  log: [], // { at, dir: 'tx'|'rx'|'info'|'error', text, hex }
  lastTriggerMode: readStore(TRIGGER_KEY, null),
  photo: { capturing: false, waiting: false, received: 0 },
  unsupported: {}, // key -> 'enq' when the scanner does not know that setting
  rttMs: null, // round trip of the last connection check
})

// ---- log --------------------------------------------------------------------------------
export function hwLog(dir, text, bytes = null) {
  hw.log.push({ at: Date.now(), dir, text, hex: bytes?.length ? hex(bytes, 128) : '' })
  if (hw.log.length > LOG_MAX) hw.log.splice(0, hw.log.length - LOG_MAX)
}
export function clearLog() {
  hw.log.splice(0, hw.log.length)
}

// ---- capabilities (Lab results), stored per scanner serial number --------------------------
let capsId = 'default'
let sessionCaps = {} // learned since this connection opened (before the scanner identified itself)

/** Merge Lab/probe results into hw.caps and store them for this scanner. */
export function setCaps(patch) {
  Object.assign(hw.caps, patch)
  Object.assign(sessionCaps, patch)
  const all = readStore(CAPS_KEY, {}) || {}
  all[capsId] = { ...hw.caps, updatedAt: new Date().toISOString() }
  writeStore(CAPS_KEY, all)
}
function useCapsOf(serialNumber) {
  const id = serialNumber || 'default'
  if (id === capsId) return
  const all = readStore(CAPS_KEY, {}) || {}
  capsId = id
  const next = { ...(all[id] || {}), ...sessionCaps }
  for (const k of Object.keys(hw.caps)) delete hw.caps[k]
  Object.assign(hw.caps, next)
  if (Object.keys(sessionCaps).length) {
    all[id] = { ...next, updatedAt: new Date().toISOString() }
    writeStore(CAPS_KEY, all)
  }
}

export function setLastTriggerMode(mode) {
  hw.lastTriggerMode = mode || null
  writeStore(TRIGGER_KEY, hw.lastTriggerMode)
}

// ---- transport (the serial port; tests attach a fake) ------------------------------------------
let transport = { write: (bytes) => writeSerial(bytes), connected: () => serial.connected }

/** Replace the transport: { write(bytes): Promise, connected(): boolean }. */
export function attachTransport(t) {
  transport = t
}

const router = createRouter({
  onScan(text, bytes) {
    hwLog('rx', `scan: ${visible(bytes)}`, bytes)
    emitScan(text, 'serial')
  },
  onLog: ({ dir, text, bytes }) => hwLog(dir, text, bytes),
  idleFlushMs: () => hwSettings.idleFlushMs,
  decode: (bytes) => decodeText(bytes, hwSettings.encoding),
})

/** Bytes from the scanner (the serial sink). */
export function receiveBytes(chunk) {
  router.feed(chunk)
}

// ---- command queue ------------------------------------------------------------------------------
let queue = Promise.resolve()
let queued = 0
function enqueue(label, fn) {
  queued++
  hw.busy = true
  const run = queue.then(async () => {
    hw.busyLabel = label
    try {
      return await fn()
    } finally {
      queued--
      hw.busy = queued > 0
      if (!hw.busy) hw.busyLabel = ''
    }
  })
  queue = run.catch(() => {})
  return run
}

/** Tag (+SubTag) the reply starts with: 'BEPLVL?' -> 'BEPLVL', 'BEP?' -> 'BEP', '?' -> ''. */
export function firstTagOf(body) {
  const m = /^([A-Za-z0-9_]{3})([A-Za-z0-9_]{3})?/.exec(String(body || ''))
  if (!m) return ''
  return (m[2] ? m[1] + m[2] : m[1]).toUpperCase()
}

/**
 * Number of items the reply to a command body will have ('BEPLVL2,RPT2;BELBEP1' -> 3), or 0 when
 * unknown (a whole tag 'BEP?' or the whole table '?').
 */
export function expectedItems(body) {
  const tokens = String(body || '').split(/([,;])/)
  let count = 0
  for (let i = 0; i < tokens.length; i += 2) {
    const part = tokens[i].trim()
    const full = i === 0 || tokens[i - 1] === ';'
    if (full && /^[^?^*>]{0,3}[?^*>]$/.test(part)) return 0
    count++
  }
  return count
}

/**
 * How the reply to a command body comes back: 'text' for the info commands REVINF and PLGINF
 * (User Guide p. 235-236) and a query in the Tag position (the whole table, p. 240), 'image' when
 * a picture is shipped (IMGSHP, p. 219), otherwise 'menu' (the echo, p. 241). Text and pictures
 * read as 'menu' would leak into the scans.
 */
export function replyKindOf(body) {
  const b = String(body ?? '').trim().toUpperCase().replace(/[.!]$/, '')
  if (/(^|;)IMGSHP(?![?^*])/.test(b)) return 'image' // 'IMGSHP?' is a query, not a picture
  if (/^[?^*]$/.test(b) || /(^|;)(REVINF|PLGINF)(;|$)/.test(b)) return 'text'
  return 'menu'
}

// The part of a reply from the echoed command on (with an echoed SYN M CR in front of it).
function fromEcho(bytes, tag) {
  if (!tag) return bytes
  let s = ''
  for (const c of bytes) s += String.fromCharCode(c)
  const at = s.toUpperCase().indexOf(tag.toUpperCase())
  if (at <= 0) return bytes
  const prefixed = at >= 3 && bytes[at - 3] === SYN && (bytes[at - 2] === 0x4d || bytes[at - 2] === 0x6d) && bytes[at - 1] === CR
  return bytes.subarray(prefixed ? at - 3 : at)
}

function short(bytes, max = 300) {
  return bytes.length > max ? `${visible(bytes.subarray(0, max))} … (${bytes.length} bytes)` : visible(bytes)
}

// Runs one command right away (callers hold the queue). kind: see replyKindOf() (the default).
async function exec(body, { storage = '.', kind, timeoutMs, firstTag, prefix = true, idleMs, settleMs, onProgress } = {}) {
  let text = String(body ?? '').trim()
  if (storage && text.endsWith(storage)) text = text.slice(0, -1) // typed with the storage character
  kind = kind || replyKindOf(text)
  const tag = firstTag ?? firstTagOf(text)
  const base = { status: 'disconnected', items: [], text: '', raw: new Uint8Array(0), ms: 0, prefixEchoed: false, trailer: new Uint8Array(0), scansBefore: [], body: text, storage }
  if (!transport.connected()) return base
  const bytes = menuCommand(text, storage, { prefix })
  const normalMs = Number(hwSettings.commandTimeoutMs) || 1500
  const timeout = Number(timeoutMs ?? (kind === 'text' ? Math.max(3000, normalMs) : kind === 'image' ? Math.max(10000, normalMs) : normalMs)) || normalMs
  const items = kind === 'menu' ? expectedItems(text) : 0
  const pending = router.expect({ kind, storage, firstTag: tag, timeoutMs: timeout, idleMs, settleMs, items, onProgress })
  hwLog('tx', visible(bytes), bytes)
  try {
    await transport.write(bytes)
  } catch (e) {
    router.cancel()
    await pending.catch(() => {})
    const connected = transport.connected()
    hwLog('error', `Could not send the command: ${e?.message || e}`)
    return { ...base, status: connected ? 'error' : 'disconnected', error: e?.message || String(e) }
  }
  const r = await pending
  const res = { ...base, raw: r.bytes, ms: r.ms, scansBefore: r.scansBefore, trailer: r.trailer, endedBy: r.endedBy }
  // A picture and the reply around it. The framing is not documented (User Guide p. 225): a
  // header in front of the picture (e.g. SYN 0xFE + 4 length bytes + CR) can hold bytes equal to
  // ACK/ENQ/NAK, so the reply is parsed from the echoed command on.
  const pictureParts = () => {
    const img = extractImage(r.bytes)
    const rest = img.format ? concatBytes(r.bytes.subarray(0, img.start), r.bytes.subarray(img.end)) : r.bytes
    return { img, rest, parsed: parseReply(fromEcho(rest, tag), { firstTag: tag }) }
  }
  if (r.status !== 'ok') {
    if (r.status === 'timeout') hwLog('error', `No reply after ${r.ms} ms${r.bytes.length ? `; received ${short(r.bytes)}` : ''}`, r.bytes)
    else hwLog('info', `Command ${r.status}`)
    if (kind === 'image' && r.bytes.length) {
      // what did arrive: part of a picture, or a refusal the router could not recognize in time
      const { img, parsed } = pictureParts()
      return { ...res, status: r.status, items: parsed.items, text: parsed.text, prefixEchoed: parsed.prefixEchoed, image: img }
    }
    return { ...res, status: r.status, text: kind === 'text' ? cleanInfoText(r.bytes, tag) : '' }
  }
  if (kind === 'image') {
    const { img, rest, parsed } = pictureParts()
    hwLog('rx', `${r.bytes.length} bytes in ${r.ms} ms${img.format ? ` (${img.format}${img.done ? '' : ', incomplete'})` : ''}; reply ${visible(rest.subarray(0, 120))}`, r.bytes.subarray(0, 64))
    return { ...res, status: parsed.status, items: parsed.items, text: parsed.text, prefixEchoed: parsed.prefixEchoed, image: img }
  }
  const parsed = parseReply(r.bytes, { firstTag: tag })
  hwLog('rx', `${short(r.bytes)} (${r.ms} ms)`, r.bytes)
  return {
    ...res,
    status: parsed.status,
    items: parsed.items,
    text: kind === 'text' ? cleanInfoText(r.bytes, tag) : parsed.text,
    prefixEchoed: parsed.prefixEchoed,
  }
}

// Text of an info reply (REVINF, PLGINF, settings dump) without the echo and status bytes.
function cleanInfoText(bytes, tag = '') {
  let s = decodeText(bytes, hwSettings.encoding)
  s = s.replace(/\x16[Mm]\r/g, '')
  if (tag) {
    // the echoed command, at the start (echo first) or right before the final status (echo last)
    s = s.replace(new RegExp(`^\\s*${tag}`, 'i'), '').replace(new RegExp(`${tag}(?=[\\x05\\x06\\x15][.!]?\\s*$)`, 'i'), '')
  }
  s = s.replace(/[\x05\x06\x15][.!,;]?/g, '\n')
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  return s
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .join('\n')
}

/**
 * Send one menu command (queued). opts: { storage '.'|'!'|'', kind 'menu'|'text'|'image' (default:
 * replyKindOf(body)), timeoutMs, firstTag, prefix, idleMs, settleMs }.
 * -> { status: 'ack'|'enq'|'nak'|'mixed'|'timeout'|'disconnected'|'error'|'cancelled', items, text, raw, ms, prefixEchoed, trailer }
 */
export function command(body, opts = {}) {
  return enqueue(opts.label || String(body), () => exec(body, opts))
}

/** Query: 'BEPLVL?' (one setting), 'BEP?' (a tag), 'BEPFQ1*' (range), 'BEPLVL^' (default). -> items */
export async function query(spec, { table = 'active', timeoutMs } = {}) {
  const r = await command(spec, { storage: table === 'saved' ? '.' : '!', timeoutMs })
  return r.items
}

// ---- read / apply ----------------------------------------------------------------------------
async function readCore(keys, table = 'active') {
  const storage = table === 'saved' ? '.' : '!'
  const target = table === 'saved' ? hw.saved : hw.values
  const wanted = [...new Set((keys || []).map((k) => String(k).toUpperCase()))]
  const out = {}
  const absorb = (items) => {
    for (const it of items) {
      if (it.status !== 'ack' || !it.sub || ['?', '^', '*'].includes(it.data)) continue
      const key = it.tag + it.sub
      target[key] = it.data
      delete hw.unsupported[key]
      if (wanted.includes(key)) out[key] = it.data
    }
  }
  const byTag = new Map()
  for (const k of wanted) {
    if (!byTag.has(k.slice(0, 3))) byTag.set(k.slice(0, 3), [])
    byTag.get(k.slice(0, 3)).push(k)
  }
  for (const [tag, ks] of byTag) {
    if (ks.length >= 3) {
      const r = await exec(`${tag}?`, { storage, firstTag: tag })
      if (['timeout', 'disconnected', 'error', 'cancelled'].includes(r.status)) return out
      absorb(r.items)
    }
    for (const k of ks) {
      if (k in out) continue
      const r = await exec(`${k}?`, { storage, firstTag: k })
      if (['timeout', 'disconnected', 'error', 'cancelled'].includes(r.status)) return out
      absorb(r.items)
      if (r.status === 'enq') hw.unsupported[k] = 'enq'
    }
  }
  return out
}

/** Read settings (≥3 keys of a tag -> one 'TAG?' query). Fills hw.values (or hw.saved). -> { key: value } */
export function readSettings(keys, { table = 'active' } = {}) {
  return enqueue(table === 'saved' ? 'Reading saved settings' : 'Reading settings', () => readCore(keys, table))
}

// Keys in the order groupCommand() writes them (grouped by tag, first-seen order).
function orderedKeys(changes) {
  const groups = new Map()
  for (const k of Object.keys(changes)) {
    if (!groups.has(k.slice(0, 3))) groups.set(k.slice(0, 3), [])
    groups.get(k.slice(0, 3)).push(k)
  }
  return [...groups.values()].flat()
}

/** Split changes into command bodies of at most `max` characters. -> [{ body, keys }] */
export function splitCommands(changes, max = MAX_COMMAND) {
  const out = []
  let cur = {}
  for (const k of orderedKeys(changes)) {
    const trial = { ...cur, [k]: changes[k] }
    if (Object.keys(cur).length && groupCommand(trial).length > max) {
      out.push({ body: groupCommand(cur), keys: orderedKeys(cur) })
      cur = {}
    }
    cur[k] = changes[k]
  }
  if (Object.keys(cur).length) out.push({ body: groupCommand(cur), keys: orderedKeys(cur) })
  return out
}

function normalizeChanges(changes) {
  const norm = {}
  for (const [k, v] of Object.entries(changes || {})) {
    const key = String(k).toUpperCase()
    const chk = validateValue(key, v)
    if (!chk.ok) throw new Error(chk.error)
    norm[key] = chk.value
  }
  return norm
}

async function applyCore(changes, temporary = false) {
  const norm = normalizeChanges(changes)
  const storage = temporary ? '!' : '.'
  const perKey = {}
  for (const { body, keys } of splitCommands(norm)) {
    const r = await exec(body, { storage, firstTag: keys[0] })
    if (!['ack', 'enq', 'nak', 'mixed'].includes(r.status)) {
      for (const k of keys) perKey[k] = r.status
      if (r.status === 'disconnected') break
      continue
    }
    if (r.items.length === keys.length) keys.forEach((k, i) => (perKey[k] = r.items[i].status))
    else {
      const byKey = Object.fromEntries(r.items.map((it) => [it.tag + it.sub, it.status]))
      for (const k of keys) perKey[k] = byKey[k] || (r.status === 'mixed' ? 'nak' : r.status)
    }
    for (const k of keys) {
      if (perKey[k] === 'ack') {
        hw.values[k] = norm[k]
        if (!temporary) hw.saved[k] = norm[k]
        delete hw.unsupported[k]
      } else if (perKey[k] === 'enq') hw.unsupported[k] = 'enq'
    }
  }
  const kinds = new Set(Object.values(perKey))
  const status = !kinds.size ? 'ack' : kinds.size === 1 ? [...kinds][0] : 'mixed'
  if (status !== 'ack') hwLog('info', `Not every setting was accepted: ${Object.entries(perKey).map(([k, s]) => `${k} ${s}`).join(', ')}`)
  return { status, perKey }
}

/**
 * Change settings: temporary ('!', lost at power-off) or saved ('.'). Values are checked against
 * the catalog first (throws on invalid values). -> { status, perKey: { KEY: 'ack'|'nak'|'enq'|… } }
 */
export function applySettings(changes, { temporary = false } = {}) {
  return enqueue(temporary ? 'Trying settings' : 'Saving settings', () => applyCore(changes, temporary))
}

/** One-off command such as 'VSUFCR', 'PAP124' or 'DECWIN1;DECTOP49;…'. -> command result */
export function runAction(body, { storage = '.', timeoutMs } = {}) {
  return enqueue(String(body), async () => {
    const r = await exec(body, { storage, timeoutMs })
    for (const it of r.items) {
      const key = it.tag + it.sub
      if (it.status === 'ack' && BY_KEY[key] && it.data !== '') {
        hw.values[key] = it.data
        if (storage === '.') hw.saved[key] = it.data
      }
    }
    const mode = String(body).trim().toUpperCase().replace(/[.!]$/, '')
    if (r.status === 'ack' && TRIGGER_MODE_IDS.includes(mode)) setLastTriggerMode(mode)
    return r
  })
}

/**
 * Every setting of a table ('?' in the Tag position): saved ('.') or active ('!').
 * -> { status, items, lines: ['BEPBEP=1', …], text (one KEY=value per line), raw, ms }
 */
export function settingsDump({ table = 'saved', timeoutMs = 15000 } = {}) {
  return enqueue('Reading all settings', async () => {
    const r = await exec('?', { storage: table === 'active' ? '!' : '.', kind: 'text', timeoutMs, firstTag: '' })
    const lines = r.items.map((it) => `${it.tag}${it.sub}=${it.data}${it.status === 'ack' ? '' : ` (${it.status.toUpperCase()})`}`)
    return { status: r.status, items: r.items, lines, text: lines.join('\n'), raw: r.raw, ms: r.ms }
  })
}

/** Factory reset: DEFOVR then DEFALT (saved). The scanner comes back as a USB keyboard. */
export function factoryReset() {
  return enqueue('Factory reset', async () => {
    const steps = []
    for (const body of FACTORY_RESET) {
      const r = await exec(body, { storage: '.', timeoutMs: 4000 })
      steps.push({ body, status: r.status })
      if (!['ack', 'timeout'].includes(r.status)) break
    }
    const status = steps.length === FACTORY_RESET.length && steps.every((s) => s.status === 'ack') ? 'ack' : steps[steps.length - 1].status
    // DEFALT went through (answered, or the port went away right after it): the trigger mode is the
    // factory default again (User Guide p. 82); with no answer at all it is unknown.
    const last = steps[steps.length - 1].status
    if (steps.length === FACTORY_RESET.length && ['ack', 'disconnected'].includes(last)) setLastTriggerMode(TRIGGER_MODES.find((m) => m.default)?.id)
    else if (steps.length === FACTORY_RESET.length && last === 'timeout') setLastTriggerMode(null)
    return { status, steps }
  })
}

// ---- trigger, BEL -----------------------------------------------------------------------------
/** Start (SYN T CR) or stop (SYN U CR) a scan. No reply is documented. -> true when sent */
export async function trigger(on = true) {
  if (!transport.connected()) return false
  const bytes = (on ? TRIGGER_ON : TRIGGER_OFF).slice()
  hwLog('tx', `${on ? 'Trigger on' : 'Trigger off'}: ${visible(bytes)}`, bytes)
  try {
    await transport.write(bytes)
    return true
  } catch (e) {
    hwLog('error', `Could not send the trigger: ${e?.message || e}`)
    return false
  }
}

/** Send BEL `count` times (the scanner beeps on each when BELBEP is on). -> true when sent */
export async function bel(count = 1, gapMs = 150) {
  const n = Math.max(0, Math.min(9, Math.round(Number(count) || 0)))
  if (!n || !transport.connected()) return false
  hwLog('tx', `BEL × ${n}`, Uint8Array.of(BEL))
  for (let i = 0; i < n; i++) {
    if (i) await sleep(Math.max(0, Number(gapMs) || 0))
    try {
      await transport.write(Uint8Array.of(BEL))
    } catch (e) {
      hwLog('error', `Could not send BEL: ${e?.message || e}`)
      return false
    }
  }
  return true
}

// ---- identity, connection check -----------------------------------------------------------------
async function revinfCore() {
  const r = await exec('REVINF', { kind: 'text', timeoutMs: 3000 })
  if (r.status === 'disconnected' || !r.raw.length) return null
  const text = r.text
  const info = parseRevinf(text)
  hw.identity = { model: info.model, serialNumber: info.serialNumber, firmware: info.firmware, text, fields: info.fields }
  useCapsOf(info.serialNumber)
  return hw.identity
}

/** Ask for the software revision / serial number (REVINF). -> identity or null */
export function revinf() {
  return enqueue('Reading scanner information', revinfCore)
}

async function checkConnection() {
  if (!transport.connected()) {
    hw.status = 'disconnected'
    return { status: 'disconnected', ms: 0 }
  }
  hw.status = 'checking'
  const r = await command('BEPLVL?', { storage: '!', label: 'Checking the connection' })
  if (r.status === 'disconnected') hw.status = 'disconnected'
  else if (r.status === 'error') hw.status = 'error'
  else if (['timeout', 'cancelled'].includes(r.status)) hw.status = 'no-reply'
  else {
    hw.status = 'ready'
    hw.rttMs = r.ms
    for (const it of r.items) if (it.status === 'ack' && it.tag + it.sub === 'BEPLVL') hw.values.BEPLVL = it.data
    setCaps({ commands: true, replyPrefix: !!r.prefixEchoed })
  }
  return { status: hw.status, ms: r.ms }
}

let helloRunning = null
/** Connection check ('BEPLVL?' on the active table) -> ready | no-reply; then identity and sound settings. */
export function hello() {
  if (helloRunning) return helloRunning
  helloRunning = (async () => {
    try {
      const res = await checkConnection()
      if (res.status === 'ready') {
        await revinf()
        await readSettings(keysIn('sound'))
      }
      return { ...res, status: hw.status }
    } finally {
      helloRunning = null
    }
  })()
  return helloRunning
}

// ---- photo ------------------------------------------------------------------------------------
/** IMGSNP…;IMGSHP… body for the photo options, e.g. 'IMGSNP1P1T1L1B;IMGSHP6F80J'. */
export function photoBody(opts = {}) {
  const o = { ...hwSettings.photo, ...opts }
  let q = Math.round(Number(o.quality))
  if (!Number.isFinite(q)) q = 50
  q = Math.max(0, Math.min(100, q))
  // IMGSNP: 1P photo style, T wait for trigger, L LEDs, B beep (User Guide p. 216-217)
  let s = `IMGSNP1P${o.waitForTrigger ? 1 : 0}T${o.lights ? 1 : 0}L${o.beep ? 1 : 0}B`
  // IMGSHP: 6F JPEG, J quality, S pixel ship, ir rotate, H histogram stretch, E edge sharpen,
  // P protocol (p. 219-226). The same letters mean other things in IMGSNP.
  s += `;IMGSHP6F${q}J`
  if (o.size === 'half') s += '2S'
  else if (o.size === 'third') s += '3S'
  const rot = { 90: '1ir', 180: '2ir', 270: '3ir' }[Number(o.rotate)]
  if (rot) s += rot
  if (o.autoContrast) s += '1H'
  if (o.sharpen) s += '14E'
  const p = o.protocol === null || o.protocol === undefined ? '' : String(o.protocol)
  if (['0', '2', '3', '4'].includes(p)) s += `${p}P`
  return s
}

/** Size of a picture for the UI: '411 bytes' below 1 KB, otherwise '23 KB'. */
export function photoSizeText(bytes) {
  const n = Math.max(0, Math.round(Number(bytes) || 0))
  return n < 1024 ? `${n} bytes` : `${Math.round(n / 1024)} KB`
}

let photoCancelled = false
function photoError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra)
}

/**
 * Take a picture with the scanner and receive it.
 * -> { blob, url, format, width, height, components, bytes, ms, rawHead, rawTail, image, command, reply }
 *    (components: 1 = grayscale, 3 = color, null = not known; read from the JPEG frame header)
 *    or { cancelled: true } after cancelCapture().
 * Throws Error('No picture received') (code 'timeout' / 'incomplete' / 'disconnected') or
 * Error('The scanner refused the photo command') (code 'refused').
 */
export function capturePhoto(opts = {}) {
  const o = { ...hwSettings.photo, ...opts }
  photoCancelled = false
  return enqueue('Taking a photo', async () => {
    const cancelled = () => ({ cancelled: true, blob: null, url: null, format: null, width: 0, height: 0, bytes: 0, ms: 0, rawHead: '', rawTail: '' })
    if (photoCancelled) return cancelled()
    if (!transport.connected()) throw photoError('The scanner is not connected', 'disconnected')
    Object.assign(hw.photo, { capturing: true, waiting: !!o.waitForTrigger, received: 0 })
    let restore = null
    try {
      if (o.instandOff) {
        let cur = hw.values.TRGSSW
        if (cur === undefined) cur = (await readCore(['TRGSSW'], 'active')).TRGSSW
        if (cur !== '0' && !photoCancelled) {
          const a = await applyCore({ TRGSSW: '0' }, true)
          // Put it back unless the scanner refused it: after a cancel (or a time-out) the command
          // was sent, so the sensor may well be off.
          if (!['nak', 'enq', 'error', 'disconnected'].includes(a.perKey.TRGSSW)) restore = cur ?? '1'
        }
      }
      if (photoCancelled) return cancelled()
      const body = photoBody(o)
      const storage = ['.', '!', ''].includes(o.storage) ? o.storage : '.'
      const timeoutMs = o.waitForTrigger ? Number(o.timeoutMs) || 60000 : 10000
      const r = await exec(body, {
        storage,
        kind: 'image',
        prefix: o.prefix !== false,
        timeoutMs,
        firstTag: 'IMGSNP',
        onProgress: (n) => {
          hw.photo.received = n
          if (n > 256) hw.photo.waiting = false
        },
      })
      if (r.status === 'cancelled') return cancelled()
      const raw = r.raw
      const rawHead = hex(raw.subarray(0, 48), 48)
      const rawTail = hex(raw.subarray(Math.max(0, raw.length - 48)), 48)
      const extra = { rawHead, rawTail, raw, ms: r.ms, command: body }
      if (r.status === 'disconnected') throw photoError('No picture received - the scanner was disconnected', 'disconnected', extra)
      const img = r.image || extractImage(raw)
      const complete = img.format && img.image?.length && (img.done || img.format === 'tiff')
      if (!complete) {
        if (r.items.some((it) => it.status === 'enq' || it.status === 'nak')) throw photoError('The scanner refused the photo command', 'refused', extra)
        throw photoError('No picture received', img.format ? 'incomplete' : 'timeout', extra)
      }
      const type = { jpeg: 'image/jpeg', bmp: 'image/bmp', tiff: 'image/tiff' }[img.format]
      const image = img.image.slice()
      const blob = typeof Blob !== 'undefined' ? new Blob([image], { type }) : null
      const url = blob && typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(blob) : null
      return {
        blob,
        url,
        format: img.format,
        width: img.width,
        height: img.height,
        components: img.components ?? null,
        bytes: image.length,
        ms: r.ms,
        rawHead,
        rawTail,
        image,
        command: body,
        reply: { status: r.status, text: r.text, prefixEchoed: r.prefixEchoed },
      }
    } finally {
      if (restore !== null && transport.connected()) await applyCore({ TRGSSW: restore }, true)
      Object.assign(hw.photo, { capturing: false, waiting: false })
    }
  })
}

/** Stop waiting for the photo; capturePhoto() resolves with { cancelled: true }. */
export function cancelCapture() {
  photoCancelled = true
  if (hw.photo.capturing) router.cancel()
}

// ---- connection lifecycle ---------------------------------------------------------------------
/** The port opened (called by installHoneywell; tests call it directly). */
export function handleConnected() {
  router.reset()
  sessionCaps = {}
  hw.unsupported = {}
  hw.status = 'checking'
  if (hwSettings.autoHello) return hello()
  return checkConnection()
}

/** The port went away: pending commands resolve 'disconnected'. */
export function handleDisconnected() {
  router.reset()
  hw.status = 'disconnected'
  hw.identity = null
  hw.values = {}
  hw.saved = {}
  hw.unsupported = {}
  hw.rttMs = null
  Object.assign(hw.photo, { capturing: false, waiting: false, received: 0 })
  sessionCaps = {}
  useCapsOf('')
}

let installed = false
/** Call once after installSerial(): takes over the serial byte stream. */
export function installHoneywell() {
  if (installed) return
  installed = true
  attachTransport({ write: (bytes) => writeSerial(bytes), connected: () => serial.connected })
  setSerialSink(receiveBytes)
  onSerialState(({ connected }) => (connected ? handleConnected() : handleDisconnected()))
  if (serial.connected) handleConnected()
}
