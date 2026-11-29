// Byte-stream router for a Honeywell scanner in USB Serial mode. Everything the scanner sends
// arrives on one stream: scans (text + CR suffix), replies to menu commands, multi-line info
// text and binary pictures. The router decides what each byte is. Pure (no DOM, no Vue); the
// clock and timers are injected so tests can drive it.
//
// Normal mode: lines (CR/LF) become scans; bytes without a line end are flushed as one scan
// after `idleFlushMs` (scanners without a suffix). Late replies and binary data are dropped.
// expect(): while a command waits for its answer, bytes are collected and the reply is cut
// out; scans that arrive around it are still delivered.
import { CR, LF, SYN, extractImage, findPrefixEnd, findReplyEnd, findStatus, looksLikeBmp, parseReply, visible } from './protocol.js'

const STATUS_BYTES = new Set([0x06, 0x05, 0x15]) // ACK ENQ NAK
const PUNCT = new Set([0x2c, 0x3b, 0x2e, 0x21]) // , ; . !
const TERMINATORS = new Set([0x2e, 0x21]) // . !
const ALLOWED_CONTROL = new Set([0x09, 0x1c, 0x1d, 0x1e, 0x1f, 0x04]) // TAB FS GS RS US EOT
const MAX_STALL_EXTENSION_MS = 120000 // a picture still arriving may run this much past its time-out
const isLineEnd = (c) => c === CR || c === LF
const isBlank = (c) => c === CR || c === LF || c === 0x20 || c === 0x09 || c === 0

const utf8Strict = new TextDecoder('utf-8', { fatal: true })
const utf8Loose = new TextDecoder('utf-8')
let cp1252 = null
try {
  cp1252 = new TextDecoder('windows-1252')
} catch {
  cp1252 = null
}
function latin1(bytes) {
  let s = ''
  for (const c of bytes) s += String.fromCharCode(c)
  return s
}
function isUtf8(bytes) {
  try {
    utf8Strict.decode(bytes)
    return true
  } catch {
    return false
  }
}

/** Decode scan bytes. 'auto': UTF-8 when valid, otherwise Windows-1252. */
export function decodeText(bytes, encoding = 'auto') {
  if (encoding === 'utf-8') return utf8Loose.decode(bytes)
  if (encoding !== 'windows-1252') {
    try {
      return utf8Strict.decode(bytes)
    } catch {
      /* not UTF-8 */
    }
  }
  return cp1252 ? cp1252.decode(bytes) : latin1(bytes)
}

/**
 * (Part of) a menu-command reply: SYN at the start, a status byte followed by punctuation or the
 * end, or nothing but punctuation (a final '.' that arrived on its own).
 */
export function looksLikeReply(bytes) {
  if (bytes[0] === SYN) return true
  if (bytes.length && bytes.every((c) => PUNCT.has(c) || isBlank(c))) return true
  for (let i = 0; i < bytes.length; i++) {
    if (!STATUS_BYTES.has(bytes[i])) continue
    let j = i + 1
    while (j < bytes.length && isBlank(bytes[j])) j++
    if (j >= bytes.length || PUNCT.has(bytes[j])) return true
  }
  return false
}

function findSeq(b, seq, from = 0) {
  outer: for (let i = from; i + seq.length <= b.length; i++) {
    for (let j = 0; j < seq.length; j++) if (b[i + j] !== seq[j]) continue outer
    return i
  }
  return -1
}

/** Index of the first picture magic (JPEG SOI, plausible BMP header, TIFF), or -1. */
export function imageMagicIndex(b) {
  const found = [findSeq(b, [0xff, 0xd8, 0xff]), findSeq(b, [0x49, 0x49, 0x2a, 0x00]), findSeq(b, [0x4d, 0x4d, 0x00, 0x2a])]
  for (let i = b.indexOf(0x42); i >= 0; i = b.indexOf(0x42, i + 1)) {
    if (b[i + 1] === 0x4d && looksLikeBmp(b, i)) {
      found.push(i)
      break
    }
  }
  const hits = found.filter((i) => i >= 0)
  return hits.length ? Math.min(...hits) : -1
}

// Bytes that neither a scan nor a reply contains (NUL, most control bytes, DEL, 0xFF), but picture data does.
const BINARY_BYTES = new Set([0x00, 0x01, 0x02, 0x03, 0x07, 0x08, 0x0b, 0x0c, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x7f, 0xff])

/**
 * Text that a scan or a reply can be: printable characters, line ends, TAB, the separators GS/RS/FS/US/EOT,
 * the status bytes, SYN, and bytes from 0x80 (UTF-8 or Windows-1252). Random picture data has one of the
 * other bytes in about every twelfth position.
 */
export function looksLikeText(b) {
  for (const c of b) if (BINARY_BYTES.has(c)) return false
  return true
}

/**
 * Binary data, not a scan: picture magic, more than 30 % control bytes (TAB/GS/RS/FS/US/EOT
 * excluded), or invalid UTF-8 made mostly of control/high bytes (random binary).
 */
export function looksLikeJunk(b) {
  if (!b.length) return false
  if (imageMagicIndex(b) >= 0) return true
  let ctl = 0
  let high = 0
  for (const c of b) {
    if (c < 0x20 && !ALLOWED_CONTROL.has(c)) ctl++
    else if (c >= 0x7f) high++
  }
  if (ctl / b.length > 0.3) return true
  return ctl > 0 && (ctl + high) / b.length > 0.4 && !isUtf8(b)
}

// Growable byte buffer (pictures can be hundreds of KB in 64-byte USB packets).
function createBuffer() {
  let data = new Uint8Array(256)
  let length = 0
  return {
    get length() {
      return length
    },
    push(chunk) {
      if (length + chunk.length > data.length) {
        let cap = data.length
        while (cap < length + chunk.length) cap *= 2
        const next = new Uint8Array(cap)
        next.set(data.subarray(0, length))
        data = next
      }
      data.set(chunk, length)
      length += chunk.length
    },
    view() {
      return data.subarray(0, length)
    },
    /** Remove and return (a copy of) the first n bytes. */
    take(n) {
      const k = Math.max(0, Math.min(n, length))
      const out = data.slice(0, k)
      data.copyWithin(0, k, length)
      length -= k
      return out
    },
    clear() {
      length = 0
      if (data.length > 65536) data = new Uint8Array(256)
    },
  }
}

/**
 * createRouter({ onScan(text, bytes), onLog({ dir, text, bytes }), onPictureDropped(bytes), now, setTimer,
 *                clearTimer, idleFlushMs, decode, endIdleMs, junkIdleMs, junkStallMs })
 * idleFlushMs may be a number or a function returning one (live setting). onPictureDropped: a picture that
 * arrived outside a photo request (late, after a cancel or a time-out) was dropped.
 * junkStallMs: a dropped picture that stopped before its end (a JPEG without its end marker, a BMP short of its
 * size) may continue after a pause; its bytes are dropped until this long without them. Text that comes in such a
 * pause (a scan, a reply) is not part of the picture: it goes to the command that waits, or becomes scans once the
 * line has been quiet for junkIdleMs.
 * -> { feed(chunk), expect(opts) -> Promise<result>, cancel(), reset(), whenQuiet(maxMs), whenLineEnded(maxMs), busy,
 *      mode, pending, partialLine }
 * partialLine: bytes without a line end wait in normal mode (a scan still arriving, or one without a suffix
 * until the idle flush). expect() takes them as a line of their own, so a command sent right then would cut
 * such a scan in two: whenLineEnded() waits for its line end (or the idle flush) first. Text held back in the
 * pause of a stopped picture (see junkStallMs) counts as well until its line end, or until idleFlushMs without
 * more of it: expect() releases held text as scans at once.
 *
 * expect({ kind: 'menu'|'text'|'image', firstTag, timeoutMs, idleMs, settleMs, stallMs, onProgress })
 * -> { status: 'ok'|'timeout'|'cancelled'|'disconnected', bytes, scansBefore, trailer, ms, endedBy }
 *  menu:  done at the first [status][.!] whose reply contains firstTag (or no tag at all), or
 *         when a status byte was seen and the line went quiet (no final '.'). Earlier lines
 *         are scans (scansBefore); later bytes go back to normal mode. settleMs > 0 waits that
 *         long after the end so `trailer` shows what follows the terminator (CR/LF?).
 *  text:  info text + echo. Done at the echo of firstTag when the text came first, or at the first
 *         status byte + '.'/'!' after the text when the echo came first (later bytes are scans
 *         again); otherwise when a status byte (and firstTag) was seen and idleMs passed quietly.
 *         A whole-table query (no firstTag) ends at its last status byte.
 *  image: everything until a complete picture (or TIFF, or a refusal) and idleMs of quiet. With
 *         stallMs, a picture that is still arriving is not cut off at timeoutMs: the time-out moves
 *         on while data keeps coming (it fires after stallMs without data, at most 2 minutes late).
 *         onProgress(bytes, { picture }) reports the bytes so far and whether a picture has begun.
 *         On a time-out the rest of a begun picture is dropped as it arrives (never scans), also when it comes
 *         after a long pause (junkStallMs).
 */
export function createRouter({
  onScan = () => {},
  onLog = () => {},
  onPictureDropped = () => {},
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (h) => clearTimeout(h),
  idleFlushMs = 100,
  decode = (bytes) => decodeText(bytes),
  endIdleMs = 150, // reply with a status byte but no final '.'/'!': done after this quiet time
  junkIdleMs = 400, // picture data outside a photo request is dropped until this quiet time
  junkStallMs = 30000, // ... and a picture that stopped before its end until this long without its data
} = {}) {
  const buf = createBuffer()
  const timers = {}
  let mode = 'normal' // 'normal' | 'junk'
  // stray picture being dropped: { buf, format, start, end, lastPictureAt (its newest bytes), held (text after a
  // pause, see junkFeed), heldOpen (the held text's line has not ended: a scan may still be arriving), passingTo (the
  // command that gets the text after a pause) }
  let junk = null
  let exp = null
  let lateTerminator = false // a reply ended at its last status byte: a '.'/'!' may still follow
  let lastDataAt = -Infinity // when the newest bytes arrived
  const quietWaiters = [] // whenQuiet(): resolved when a dropped picture has ended or stopped arriving
  const lineWaiters = [] // whenLineEnded(): resolved when no unterminated line waits (partialLine)

  const flushMs = () => Math.max(10, Number(typeof idleFlushMs === 'function' ? idleFlushMs() : idleFlushMs) || 100)
  function arm(name, ms, fn) {
    disarm(name)
    timers[name] = setTimer(() => {
      timers[name] = null
      fn()
    }, ms)
  }
  function disarm(name) {
    if (timers[name] !== null && timers[name] !== undefined) clearTimer(timers[name])
    timers[name] = null
  }
  function log(dir, text, bytes) {
    try {
      onLog({ dir, text, bytes })
    } catch {
      /* logging must never break the stream */
    }
  }

  // ---- lines -------------------------------------------------------------------------
  function handleLine(line, collect) {
    let s = 0
    let e = line.length
    while (s < e && isBlank(line[s])) s++
    while (e > s && isBlank(line[e - 1])) e--
    if (s >= e) return
    const bytes = line.subarray(s, e)
    if (looksLikeReply(bytes)) {
      // A stray reply has no line end of its own, so a scan that comes right after it shares its
      // line (e.g. the echo that trails a dropped picture, or a reply after its time-out): what
      // follows the reply's last '.'/'!' is handled on its own.
      let end = -1
      for (let i = findReplyEnd(bytes); i >= 0; i = findReplyEnd(bytes, i)) end = i
      const reply = end > 0 ? bytes.subarray(0, end) : bytes
      log('info', `Ignored a stray reply: ${visible(reply)}`, reply)
      if (end > 0 && end < bytes.length) handleLine(bytes.subarray(end), collect)
      return
    }
    if (looksLikeJunk(bytes)) return log('info', `Ignored ${bytes.length} bytes of binary data`, bytes)
    const text = decode(bytes)
    if (collect) collect.push(text)
    try {
      onScan(text, bytes)
    } catch (err) {
      log('error', `Scan handler failed: ${err?.message || err}`)
    }
  }

  /**
   * Lines of a detached byte array (the unterminated tail counts as a line). From the line that
   * holds picture magic on, everything is dropped (a late picture before a reply).
   */
  function processDetached(bytes, collect) {
    const m = imageMagicIndex(bytes)
    let limit = bytes.length
    if (m >= 0) {
      limit = 0
      for (let i = 0; i < m; i++) if (isLineEnd(bytes[i])) limit = i + 1
    }
    let s = 0
    for (let i = 0; i < limit; i++) {
      if (isLineEnd(bytes[i])) {
        handleLine(bytes.subarray(s, i), collect)
        s = i + 1
      }
    }
    if (s < limit) handleLine(bytes.subarray(s, limit), collect)
    if (m >= 0) log('info', `Ignored ${bytes.length - limit} bytes of picture data`)
  }

  // ---- stray pictures ---------------------------------------------------------------------
  // A picture outside a photo request (late, or after a canceled or timed-out capture) is dropped. When its
  // format is known, normal operation resumes right after its last byte. Without a known format (and for a TIFF,
  // which has no end marker) it ends after junkIdleMs without data. A JPEG or BMP that stops before its end may
  // still continue after a pause: its bytes are dropped until junkStallMs without them, while text that comes in
  // the pause (a scan, a reply) is passed on.
  function enterJunk(reason, bytes = null) {
    mode = 'junk'
    // bytes handed over arrived until lastDataAt (a time-out comes after a quiet time)
    junk = { buf: createBuffer(), format: null, start: -1, end: -1, lastPictureAt: bytes?.length ? lastDataAt : now(), held: null, heldOpen: false, passingTo: null }
    disarm('flush')
    if (reason) log('info', reason)
    if (bytes?.length) junkFeed(bytes, true)
    else armJunk()
    lineEnded() // a line that waited is part of the picture (checked once the bytes are placed: a scan may follow it)
  }
  // A JPEG before its end marker or a BMP short of its size: it may continue after a pause.
  function cutOff(j) {
    return j?.format === 'jpeg' || j?.format === 'bmp'
  }
  function pictureStopped() {
    return mode === 'junk' && cutOff(junk) && now() - junk.lastPictureAt >= junkIdleMs
  }
  function armJunk() {
    if (!cutOff(junk)) return arm('junk', junkIdleMs, endJunk)
    arm('junk', junkStallMs, endJunk)
    // whenQuiet() waits only while the picture is arriving: a command may be sent once it has stopped
    const quietIn = junk.lastPictureAt + junkIdleMs - now()
    if (quietIn > 0) arm('junkQuiet', quietIn, pictureQuiet)
    else pictureQuiet()
  }
  function pictureQuiet() {
    disarm('junkQuiet')
    for (const w of quietWaiters.splice(0)) w()
  }
  // The bytes hold the start of the reply to the command that waits: its tag, then a status byte.
  function replyStarted(bytes) {
    if (!exp?.firstTag) return false
    const at = latin1(bytes).toUpperCase().indexOf(exp.firstTag.toUpperCase())
    return at >= 0 && findStatus(bytes, at) >= 0
  }
  function junkFeed(chunk, initial = false) {
    const j = junk
    if (!initial && cutOff(j) && (j.held || now() - j.lastPictureAt >= junkIdleMs)) {
      // Data after a pause in a picture that stopped before its end: the rest of the picture, or a reply or a scan
      // that came instead? Anything binary is the picture. Text is held, as a picture that goes on in small chunks
      // may start with a few text-like bytes: it goes on as soon as it is the reply to the command that waits (the
      // rest of that reply follows it directly), otherwise once the line has been quiet for junkIdleMs.
      if (looksLikeText(chunk)) {
        if (exp && j.passingTo === exp) return toExpect(chunk)
        if (!j.held) j.held = createBuffer()
        j.held.push(chunk)
        if (replyStarted(j.held.view())) return releaseHeld()
        arm('held', junkIdleMs, releaseHeld)
        // A scan may still be arriving in several USB packets: until its line end, or the idle flush time without more
        // of it, the held text is a partial line, which a command waits for (expect() would release it cut in two).
        j.heldOpen = !isLineEnd(chunk[chunk.length - 1])
        if (j.heldOpen) arm('heldLine', flushMs(), heldLineQuiet)
        else disarm('heldLine')
        return
      }
      j.passingTo = null
      if (j.held) {
        const held = j.held.take(j.held.length)
        j.held = null
        j.heldOpen = false
        disarm('held')
        disarm('heldLine')
        const all = new Uint8Array(held.length + chunk.length)
        all.set(held)
        all.set(chunk, held.length)
        chunk = all
      }
      log('info', 'The dropped picture goes on after a pause - dropping the rest of it')
    }
    if (!initial) j.lastPictureAt = now()
    const prev = j.buf.length
    j.buf.push(chunk)
    const v = j.buf.view()
    if (!j.format) {
      const from = Math.max(0, prev - 32)
      const m = imageMagicIndex(v.subarray(from))
      if (m >= 0) {
        j.start = from + m
        const img = extractImage(v.subarray(j.start))
        j.format = img.format
        if (img.format === 'bmp') j.end = j.start + ((v[j.start + 2] | (v[j.start + 3] << 8) | (v[j.start + 4] << 16) | (v[j.start + 5] << 24)) >>> 0)
        if (img.done) j.end = j.start + img.end
      }
    } else if (j.format === 'jpeg' && j.end < 0 && chunk.includes(0xd9)) {
      const img = extractImage(v.subarray(j.start))
      if (img.done) j.end = j.start + img.end
    }
    if (j.end > 0 && v.length >= j.end) return finishJunk()
    armJunk()
  }
  // Text that came in a pause of a stopped picture: for the command that waits (and what follows it as well, until
  // the command has its reply), otherwise scans or stray replies as in normal mode. The picture may still go on, so
  // its bytes are still dropped.
  function releaseHeld() {
    disarm('held')
    disarm('heldLine')
    const j = junk
    if (mode !== 'junk' || !j?.held?.length) return
    const text = j.held.take(j.held.length)
    j.held = null
    j.heldOpen = false
    if (exp) {
      j.passingTo = exp
      toExpect(text)
    } else processDetached(text)
    lineEnded()
  }
  // Held text without its line end has been quiet for the idle flush time: no scan is arriving any more (the text stays
  // held until junkIdleMs, or until a command releases it).
  function heldLineQuiet() {
    if (junk) junk.heldOpen = false
    lineEnded()
  }
  function leaveJunk() {
    junk = null
    mode = 'normal'
    for (const name of ['junk', 'junkQuiet', 'held', 'heldLine']) disarm(name)
  }
  function finishJunk() {
    const j = junk
    const dropped = j.buf.take(j.end)
    const rest = j.buf.take(j.buf.length)
    leaveJunk()
    log('info', `Dropped a ${j.format.toUpperCase()} picture (${dropped.length} bytes) that arrived outside a photo request`)
    junkEnded(dropped)
    if (rest.length) route(rest)
    else if (buf.length && !exp) processNormal()
  }
  function endJunk() {
    if (mode !== 'junk') return
    const n = junk?.buf.length || 0
    const view = n ? junk.buf.view().slice() : null
    const held = junk?.held?.length ? junk.held.take(junk.held.length) : null
    leaveJunk()
    if (n) log('info', `Dropped ${n} bytes of picture data that arrived outside a photo request`)
    junkEnded(view)
    if (held) route(held) // text that came after the picture stopped
    else if (buf.length && !exp) processNormal()
    lineEnded()
  }
  function junkEnded(dropped) {
    for (const w of quietWaiters.splice(0)) w()
    if (dropped?.length) {
      try {
        onPictureDropped(dropped)
      } catch (err) {
        log('error', `Picture handler failed: ${err?.message || err}`)
      }
    }
  }

  // ---- normal mode ------------------------------------------------------------------
  function processNormal() {
    const m = imageMagicIndex(buf.view())
    if (m >= 0) {
      // Complete lines before the picture are still scans; the rest belongs to the picture.
      const v = buf.view()
      let lastEnd = -1
      for (let i = 0; i < m; i++) if (isLineEnd(v[i])) lastEnd = i
      if (lastEnd >= 0) processDetached(buf.take(lastEnd + 1))
      return enterJunk('Picture data arrived outside a photo request - dropping it', buf.take(buf.length))
    }
    for (;;) {
      const v = buf.view()
      const idx = v.findIndex(isLineEnd)
      if (idx < 0) break
      handleLine(buf.take(idx + 1))
    }
    if (buf.length) arm('flush', flushMs(), flushIdle)
    else {
      disarm('flush')
      lineEnded()
    }
  }
  // (A line can wait here in junk mode too: text that came in the pause of a stopped picture, after its reply.)
  function flushIdle() {
    if (exp || !buf.length) return
    handleLine(buf.take(buf.length))
    lineEnded()
  }
  // Where a picture starts: its magic (JPEG, BMP, TIFF) or a SYN 0xFE header, -1 when there is none.
  function pictureStart(bytes) {
    const hits = [imageMagicIndex(bytes), findSeq(bytes, [SYN, 0xfe])].filter((i) => i >= 0)
    return hits.length ? Math.min(...hits) : -1
  }
  // Bytes without a line end in normal mode, or held text whose line has not ended in the pause of a stopped picture.
  function partialLine() {
    return !exp && (buf.length > 0 || (mode === 'junk' && !!junk?.held?.length && !!junk.heldOpen))
  }
  function lineEnded() {
    if (lineWaiters.length && !partialLine()) for (const w of lineWaiters.splice(0)) w()
  }

  // ---- expectations -------------------------------------------------------------------
  function settle(result) {
    const e = exp
    if (!e) return
    exp = null
    for (const name of ['timeout', 'idle', 'endIdle', 'settle']) disarm(name)
    e.resolve({ ms: Math.round(now() - e.startedAt), scansBefore: e.scansBefore, trailer: new Uint8Array(0), endedBy: '', ...result })
  }

  // Start of the reply ending at `end`: after the last echoed SYN M CR, else the earliest run of
  // lines that carry status bytes (blank lines included) and nothing but reply characters,
  // narrowed to the first firstTag.
  function locate(v, from, end) {
    let p = -1
    for (let i = from; ; ) {
      const j = findPrefixEnd(v, i)
      if (j < 0 || j > end) break
      p = j
      i = j
    }
    if (p >= 0) return { start: p - 3, body: p }
    // A reply consists of printable ASCII, status bytes, spaces and line ends only.
    const replyByte = (c) => (c >= 0x20 && c <= 0x7e) || STATUS_BYTES.has(c) || isBlank(c)
    const segs = []
    let s = from
    for (let i = from; i < end; i++) {
      if (isLineEnd(v[i])) {
        segs.push([s, i])
        s = i + 1
      }
    }
    segs.push([s, end])
    let k = segs.length - 1
    while (k > 0) {
      const seg = v.subarray(segs[k - 1][0], segs[k - 1][1])
      if (seg.every(isBlank) || (findStatus(seg) >= 0 && seg.every(replyByte))) k--
      else break
    }
    let start = segs[k][0]
    for (let i = end - 1; i >= start; i--) {
      if (!replyByte(v[i])) {
        start = i + 1 // binary bytes glued in front of the reply (no line break between)
        break
      }
    }
    while (start < end && isBlank(v[start])) start++
    if (exp.firstTag) {
      const tag = exp.firstTag.toUpperCase()
      const st = findStatus(v, start)
      const head = latin1(v.subarray(start, st < 0 || st > end ? end : st)).toUpperCase()
      let at = head.indexOf(tag) // > 0: a scan without suffix glued in front of the reply
      if (at < 0) {
        // A late reply of an earlier command in front of ours: without the final '.' (the way the
        // guide prints replies, User Guide p. 241-242) nothing but the tag separates them.
        const inside = latin1(v.subarray(start, end)).toUpperCase().indexOf(tag)
        if (inside > 0) at = inside
      }
      if (at > 0) start += at
    }
    return { start, body: start }
  }

  // The reply echoes the command (User Guide p. 241), so it holds firstTag before its first status byte. A bare
  // status byte with a '.'/'!' is no reply: such pairs turn up inside a late picture that arrives meanwhile.
  function belongs(v, body, end) {
    if (!exp.firstTag) return true
    const st = findStatus(v, body)
    const head = latin1(v.subarray(body, st < 0 || st > end ? end : st))
      .replace(/[\s\0]/g, '')
      .toUpperCase()
    return head.includes(exp.firstTag.toUpperCase())
  }

  function finishMenu(start, end, endedBy) {
    const before = buf.take(start)
    if (before.length) processDetached(before, exp.scansBefore)
    let reply = buf.take(end - start)
    const finalize = () => {
      if (endedBy !== 'terminator' && !TERMINATORS.has(reply[reply.length - 1])) {
        // Ended without '.'/'!': one that follows right after still belongs to the reply.
        if (buf.length && TERMINATORS.has(buf.view()[0])) {
          const mark = buf.take(1)
          const full = new Uint8Array(reply.length + 1)
          full.set(reply)
          full.set(mark, reply.length)
          reply = full
        } else if (!buf.length) {
          lateTerminator = true
          arm('late', 300, () => (lateTerminator = false))
        }
      }
      const v = buf.view()
      let t = 0
      while (t < v.length && isBlank(v[t])) t++
      const trailer = buf.take(t)
      settle({ status: 'ok', bytes: reply, endedBy, trailer })
      if (buf.length) processNormal()
    }
    if (exp.settleMs > 0) {
      exp.settling = finalize
      disarm('timeout')
      disarm('endIdle')
      arm('settle', exp.settleMs, finalize)
    } else finalize()
  }

  function processMenu() {
    const v = buf.view()
    for (;;) {
      const end = findReplyEnd(v, exp.searchFrom)
      if (end < 0) break
      const at = locate(v, exp.searchFrom, end)
      if (belongs(v, at.body, end)) return finishMenu(at.start, end, 'terminator')
      exp.searchFrom = end // a reply to an earlier command: dropped with the bytes before ours
    }
    // A status byte without the final '.' / '!' (the guide prints replies like that): done when the
    // expected number of items has its status, otherwise when the line goes quiet.
    if (findStatus(v, exp.searchFrom) >= 0) {
      if (exp.items > 0 && endWithoutTerminator(true)) return
      arm('endIdle', endIdleMs, endWithoutTerminator)
    }
  }

  // countOnly: finish only when the reply already has a status byte for every expected item
  // (and no ',' / ';' announcing more); otherwise this is the quiet-time fallback.
  function endWithoutTerminator(countOnly = false) {
    if (!exp || exp.kind !== 'menu' || exp.settling) return false
    const v = buf.view()
    let last = -1
    for (let i = v.length - 1; i >= exp.searchFrom; i--) {
      if (STATUS_BYTES.has(v[i])) {
        last = i
        break
      }
    }
    if (last < 0) return false
    let end = last + 1
    if (end < v.length && PUNCT.has(v[end])) end++
    const at = locate(v, exp.searchFrom, end)
    if (countOnly) {
      if (v[end - 1] === 0x2c || v[end - 1] === 0x3b) return false // more items follow
      let n = 0
      for (let i = at.body; i < end; i++) if (STATUS_BYTES.has(v[i])) n++
      if (n < exp.items || !belongs(v, at.body, end)) return false
      finishMenu(at.start, end, 'items')
      return true
    }
    if (belongs(v, at.body, end)) {
      finishMenu(at.start, end, 'idle')
      return true
    }
    exp.searchFrom = end
    return false
  }

  // ---- info text ------------------------------------------------------------------------
  // REVINF / PLGINF (User Guide p. 235-236 = PDF 253-254) answer with text plus the echoed
  // command; the guide does not say which comes first. Text first: the reply is complete as soon
  // as the echo has its status byte(s) and final '.'/'!' (or anything else after the status), so
  // later bytes are scans again. Echo first ('REVINF' + text + status + '.', the order of the
  // Hyperion 1300g): the reply ends at the first status byte after the text that is followed by
  // '.'/'!' or a line end. A status byte right after the echo means the text still follows: then
  // the reply ends after idleMs of quiet (onIdle).

  // Non-blank bytes before index `end`, an echoed SYN M CR not counted.
  function hasText(v, end) {
    for (let i = 0; i < end; i++) {
      if (v[i] === SYN && (v[i + 1] === 0x4d || v[i + 1] === 0x6d) && v[i + 2] === CR) i += 2
      else if (!isBlank(v[i])) return true
    }
    return false
  }

  // Index just after an echo of firstTag that closes the text, or -1 (not there or not yet complete).
  function textEnd(v) {
    if (!exp.firstTag) return -1 // a whole-table query ends by quiet time (see onIdle)
    const tag = exp.firstTag.toUpperCase()
    const s = latin1(v).toUpperCase()
    for (let at = s.indexOf(tag); at >= 0; at = s.indexOf(tag, at + 1)) {
      if (!hasText(v, at)) return echoFirstEnd(v, at + tag.length) // the echo came first: the text follows it
      let i = at + tag.length
      for (;;) {
        while (i < v.length && v[i] >= 0x20 && v[i] <= 0x7e && !PUNCT.has(v[i])) i++
        if (i >= v.length) return -1
        if (!STATUS_BYTES.has(v[i])) break // the tag inside the text, not the echo
        i++
        if (i >= v.length) return -1 // a ',' ';' '.' or '!' may still follow
        if (v[i] !== 0x2c && v[i] !== 0x3b) return TERMINATORS.has(v[i]) ? i + 1 : i
        i++ // ',' or ';': more items follow
      }
    }
    return -1
  }

  // End of an info reply whose echo came first (index after it), or -1 (not complete yet, or idle fallback).
  function echoFirstEnd(v, from) {
    let i = from
    while (i < v.length && isBlank(v[i])) i++
    if (i >= v.length || STATUS_BYTES.has(v[i])) return -1 // no text yet, or 'REVINF' ACK first: wait for quiet time
    for (; i < v.length; i++) {
      if (!STATUS_BYTES.has(v[i])) continue
      if (i + 1 >= v.length) return -1 // a '.' or '!' may still follow
      if (TERMINATORS.has(v[i + 1])) return i + 2
      if (isLineEnd(v[i + 1])) return i + 1
      // ',' / ';' (more items) or more text: not the end yet
    }
    return -1
  }

  function processText() {
    const v = buf.view()
    const end = textEnd(v)
    if (end < 0) return false
    let t = end
    while (t < v.length && isBlank(v[t])) t++ // CR/LF after the reply belongs to it
    settle({ status: 'ok', bytes: buf.take(t), endedBy: 'terminator' })
    if (buf.length) processNormal()
    return true
  }

  function onIdle() {
    if (!exp) return
    const v = buf.view()
    if (exp.kind === 'text') {
      const tagOk = !exp.firstTag || latin1(v).toUpperCase().includes(exp.firstTag.toUpperCase())
      if (findStatus(v) >= 0 && tagOk) {
        // A whole-table query ends at its last status byte (and '.'/'!'): what follows is a scan.
        let cut = v.length
        if (!exp.firstTag) {
          let last = v.length - 1
          while (last >= 0 && !STATUS_BYTES.has(v[last])) last--
          cut = last + 1
          if (cut < v.length && TERMINATORS.has(v[cut])) cut++
          while (cut < v.length && isBlank(v[cut])) cut++
        }
        settle({ status: 'ok', bytes: buf.take(cut), endedBy: 'idle' })
        if (buf.length) processNormal()
      }
      return
    }
    if (exp.kind === 'image') {
      const img = extractImage(v)
      if (img.done || img.format === 'tiff') return settle({ status: 'ok', bytes: buf.take(buf.length), endedBy: 'image' })
      if (!img.format && findStatus(v) >= 0) {
        // No picture, but a reply (with or without the final '.'): when the scanner refused
        // (ENQ/NAK), stop waiting.
        const r = parseReply(v, { firstTag: exp.firstTag })
        if (r.items.some((it) => it.status !== 'ack')) settle({ status: 'ok', bytes: buf.take(buf.length), endedBy: 'refused' })
      }
    }
  }

  function expect({ kind = 'menu', storage = '.', firstTag = '', timeoutMs = 1500, idleMs, settleMs = 0, items = 0, stallMs = 0, onProgress } = {}) {
    if (exp) return Promise.reject(new Error('Another scanner command is still waiting for its reply'))
    if (!['menu', 'text', 'image'].includes(kind)) return Promise.reject(new Error(`Unknown reply kind: ${kind}`))
    // Nothing of a stray picture has arrived yet: stop waiting for it. One that is still
    // streaming is dropped first (feed() keeps routing to it until it ends). One that stopped
    // before its end is dropped on (it may continue), except for a new photo: that brings a
    // picture of its own. Text that came in its pause was sent before this command: scans.
    if (mode === 'junk' && (!junk?.format || (kind === 'image' && pictureStopped()))) endJunk()
    else if (mode === 'junk' && junk.held) releaseHeld()
    // Bytes received before the command was sent cannot belong to its reply.
    disarm('flush')
    if (buf.length) processDetached(buf.take(buf.length))
    for (const w of lineWaiters.splice(0)) w()
    return new Promise((resolve) => {
      exp = {
        kind,
        storage,
        firstTag: String(firstTag || ''),
        idleMs: idleMs ?? (kind === 'image' ? 300 : 400),
        settleMs: kind === 'menu' ? Number(settleMs) || 0 : 0,
        items: Math.max(0, Number(items) || 0), // known number of reply items (0 = unknown)
        onProgress,
        resolve,
        startedAt: now(),
        scansBefore: [],
        searchFrom: 0,
        settling: null,
        // image: the time-out moves on while a picture keeps arriving (stallMs without data ends it)
        stallMs: kind === 'image' ? Math.max(0, Number(stallMs) || 0) : 0,
        timeoutAt: now() + timeoutMs,
        latestAt: now() + timeoutMs + MAX_STALL_EXTENSION_MS,
        picture: false,
      }
      arm('timeout', timeoutMs, onTimeout)
    })
  }

  // A picture is arriving: keep the time-out at least stallMs after the newest data.
  function extendForPicture() {
    const due = Math.min(exp.latestAt, now() + exp.stallMs)
    if (due <= exp.timeoutAt + 100) return
    exp.timeoutAt = due
    arm('timeout', Math.max(1, due - now()), onTimeout)
  }

  function onTimeout() {
    if (!exp) return
    if (exp.settling) return exp.settling()
    const kind = exp.kind
    const bytes = buf.take(buf.length)
    settle({ status: 'timeout', bytes, endedBy: 'timeout' })
    // Scans that arrived while a menu command waited are still scans; partial replies are dropped.
    // Text and picture bytes stay out of the scan stream (they are in the result); the rest of a
    // picture that has begun is dropped as it arrives, like after a cancel.
    if (kind === 'menu' && bytes.length) {
      // A late picture came while the command waited (a canceled photo, then a trigger pull): the lines before it
      // are scans as usual; the picture is dropped, also the rest of it that is still arriving.
      const m = pictureStart(bytes)
      if (m < 0) processDetached(bytes)
      else {
        let line = 0
        for (let i = 0; i < m; i++) if (isLineEnd(bytes[i])) line = i + 1
        if (line) processDetached(bytes.subarray(0, line))
        enterJunk('A picture arrived while a command waited for its reply - dropping it', bytes.subarray(m))
      }
    } else if (kind === 'image' && bytes.length && pictureStart(bytes) >= 0) {
      enterJunk('The picture was still arriving at the time-out - dropping the rest of it', bytes)
    }
  }

  function feed(chunk) {
    if (!chunk || !chunk.length) return
    lastDataAt = now()
    route(chunk)
    lineEnded() // once the bytes are placed: they may end a line a command waits for (also held text)
  }

  // Bytes from the scanner, or bytes that waited (the rest after a dropped picture, text that came in its pause).
  function route(chunk) {
    if (lateTerminator) {
      lateTerminator = false
      disarm('late')
      if (TERMINATORS.has(chunk[0])) chunk = chunk.subarray(1) // the '.' of a reply that already ended
      if (!chunk.length) return
    }
    if (mode === 'junk') {
      // While a command waits, only a picture that is actually streaming keeps the bytes. While a photo waits, one
      // that stopped before its end does not either: the photo brings a picture of its own.
      if (!exp || (junk?.format && !(exp.kind === 'image' && pictureStopped()))) return junkFeed(chunk)
      endJunk()
    }
    if (!exp) {
      buf.push(chunk)
      return processNormal()
    }
    toExpect(chunk)
  }

  // Bytes for the command that waits.
  function toExpect(chunk) {
    const before = buf.length
    buf.push(chunk)
    if (exp.kind === 'image') {
      // a picture has begun: its magic (JPEG, BMP, TIFF) or a SYN 0xFE header, or more than a stray line
      if (!exp.picture) {
        const v = buf.view()
        const from = Math.max(0, before - 4)
        exp.picture = v.length > 256 || imageMagicIndex(v.subarray(from)) >= 0 || findSeq(v.subarray(from), [SYN, 0xfe]) >= 0
      }
      if (exp.picture && exp.stallMs) extendForPicture()
    }
    if (exp.onProgress) {
      try {
        exp.onProgress(buf.length, { picture: !!exp.picture })
      } catch {
        /* ignore */
      }
    }
    if (exp.kind === 'menu') {
      if (!exp.settling) processMenu() // while settling, bytes just collect until the settle timer
    } else if (exp.kind !== 'text' || !processText()) {
      arm('idle', exp.idleMs, onIdle)
    }
  }

  /** Stop waiting for the current reply: it resolves with status 'cancelled'. */
  function cancel() {
    if (!exp) return false
    const kind = exp.kind
    const bytes = buf.take(buf.length)
    settle({ status: 'cancelled', bytes, endedBy: 'cancel' })
    if (kind === 'image') {
      // Part of the picture already here: drop the rest of it as it streams in. A picture that
      // comes later (e.g. after the trigger) is recognized by its magic bytes in normal mode.
      if (bytes.length && (imageMagicIndex(bytes) >= 0 || findSeq(bytes, [SYN, 0xfe]) >= 0)) enterJunk('', bytes)
    } else if (kind === 'menu' && bytes.length) processDetached(bytes)
    return true
  }

  /** Port closed: drop everything; a waiting command resolves with status 'disconnected'. */
  function reset() {
    const bytes = buf.take(buf.length)
    if (exp) settle({ status: 'disconnected', bytes, endedBy: 'disconnect' })
    for (const name of Object.keys(timers)) disarm(name)
    buf.clear()
    mode = 'normal'
    junk = null
    lateTerminator = false
    for (const w of quietWaiters.splice(0)) w()
    for (const w of lineWaiters.splice(0)) w()
  }

  /**
   * Resolves once no dropped picture is streaming in any more: it ended, or it stopped before its end and nothing
   * of it came for junkIdleMs (its rest is still dropped if it comes). At the latest after maxMs.
   */
  function whenQuiet(maxMs = 15000) {
    if (mode !== 'junk' || pictureStopped()) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      let timer = null
      const finish = (quiet) => {
        if (done) return
        done = true
        if (timer !== null) clearTimer(timer)
        resolve(quiet)
      }
      quietWaiters.push(() => finish(true))
      timer = setTimer(() => {
        timer = null
        finish(mode !== 'junk' || pictureStopped())
      }, maxMs)
    })
  }

  /**
   * Resolves once no unterminated line waits (partialLine): its line end arrived, the idle flush made it a scan, or
   * text held in the pause of a stopped picture was quiet that long - at the latest after maxMs.
   * -> true when the line ended
   */
  function whenLineEnded(maxMs = 1000) {
    if (!partialLine()) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      let timer = null
      const finish = (ended) => {
        if (done) return
        done = true
        if (timer !== null) clearTimer(timer)
        resolve(ended)
      }
      lineWaiters.push(() => finish(true))
      timer = setTimer(() => {
        timer = null
        finish(!partialLine())
      }, maxMs)
    })
  }

  return {
    feed,
    expect,
    cancel,
    reset,
    whenQuiet,
    whenLineEnded,
    get busy() {
      return !!exp
    },
    get mode() {
      return exp ? `expect-${exp.kind}` : mode
    },
    get pending() {
      return buf.length
    },
    get partialLine() {
      return partialLine()
    },
  }
}
