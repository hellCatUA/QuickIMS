// node scripts/test-honeywell.mjs - tests for the Honeywell USB Serial layer.
// 1. protocol.js and stream.js (pure; the router runs on a fake clock).
// 2. device.js, feedback.js, lab.js against a small fake scanner defined below (real timers,
//    short time-outs). Plain node:assert, no framework, no network, no browser.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { register } from 'node:module'
import {
  ACK, BEL, CR, ENQ, LF, NAK, SYN, TRIGGER_OFF, TRIGGER_ON,
  concatBytes, extractImage, findReplyEnd, groupCommand, hex, menuCommand, parseReply, parseRevinf, visible,
} from '../src/lib/scanner/honeywell/protocol.js'
import { createRouter, decodeText, looksLikeJunk, looksLikeReply } from '../src/lib/scanner/honeywell/stream.js'
import {
  ACTIONS, BY_KEY, CATALOG, GROUPS, TRIGGER_MODES, defaultsOf, diffSettings, exportProfile, keysIn, parseProfile, validateValue, valueLabel,
} from '../src/lib/scanner/honeywell/catalog.js'
import { ERROR_PRESETS, GOOD_PRESETS, matchPreset, previewSound, setTonePlayer, soundOf } from '../src/lib/scanner/honeywell/sounds.js'

// ---- tiny harness ---------------------------------------------------------------------------
const tests = []
const test = (name, fn) => tests.push({ name, fn })
const enc = new TextEncoder()
/** bytes from a latin1 string ('\x06' = ACK), an array or a Uint8Array */
const B = (x) => (x instanceof Uint8Array ? x : typeof x === 'string' ? Uint8Array.from(x, (c) => c.charCodeAt(0) & 0xff) : Uint8Array.from(x))
const str = (b) => String.fromCharCode(...b)
const tick = () => new Promise((r) => setImmediate(r))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function state(p) {
  let v = 'pending'
  p.then((x) => (v = x))
  await tick()
  return v
}

// ---- fixtures: real JPEGs made with Pillow (greyscale 16x12 baseline q50; RGB 20x10 progressive;
// greyscale 8x8 with a COM segment that contains FF D9) -----------------------------------------
const JPEG_16x12 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAAMABABAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AMnQ7T7vFdNrF2+keHnkh3CaciCNh/CSDk5yCMAHB9cVR0ONfl4qv4zdm1mytyf3SW+9VwOCzEE/+Oj8q//Z', 'base64')
const JPEG_PROG_20x10 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAKABQDASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAwABBP/EABcBAAMBAAAAAAAAAAAAAAAAAAIDBAX/2gAMAwEAAhADEAAAAd5mOM3nnZf/xAAXEAEBAQEAAAAAAAAAAAAAAAABAAIy/9oACAEBAAEFAmbOAGO7/8QAGhEAAgIDAAAAAAAAAAAAAAAAAQIAAwQREv/aAAgBAwEBPwHDUKu41tjnomf/xAAYEQEBAAMAAAAAAAAAAAAAAAABAAIDE//aAAgBAgEBPwHTgNxG/8QAFxABAQEBAAAAAAAAAAAAAAAAEAEhcf/aAAgBAQAGPwI2E6f/xAAbEAACAQUAAAAAAAAAAAAAAAAAARARITFBof/aAAgBAQABPyF42SN7qo8oeT//2gAMAwEAAgADAAAAEE8v/8QAGREBAAMBAQAAAAAAAAAAAAAAAQARITGR/9oACAEDAQE/EH1eF+RE+3cUn//EABcRAQEBAQAAAAAAAAAAAAAAAAEAETH/2gAIAQIBAT8QM1u5v//EABsQAAEFAQEAAAAAAAAAAAAAAAEAEBExUSHw/9oACAEBAAE/EL0doeBv2AYOM8DWP//Z', 'base64')
const JPEG_COMMENT_8x8 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD//gAaanVuayD/2SBpbnNpZGUgYSBjb21tZW50/9sAQwAUDg8SDw0UEhASFxUUGB4yIR4cHB49LC4kMklATEtHQEZFUFpzYlBVbVZFRmSIZW13e4GCgU5gjZeMfZZzfoF8/8AACwgACAAIAQERAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAAgBAQAAPwCLS8WmjXMxcxkREKy5yGIwuMe5Ff/Z', 'base64')
const JPEG = new Uint8Array(JPEG_16x12)

/** Minimal 8-bit greyscale BMP (palette of 256 greys), rows padded to 4 bytes. */
function makeBmp(width, height, { topDown = false } = {}) {
  const row = Math.ceil(width / 4) * 4
  const offset = 14 + 40 + 256 * 4
  const size = offset + row * height
  const b = new Uint8Array(size)
  const dv = new DataView(b.buffer)
  b[0] = 0x42
  b[1] = 0x4d
  dv.setUint32(2, size, true)
  dv.setUint32(10, offset, true)
  dv.setUint32(14, 40, true)
  dv.setInt32(18, width, true)
  dv.setInt32(22, topDown ? -height : height, true)
  dv.setUint16(26, 1, true)
  dv.setUint16(28, 8, true)
  dv.setUint32(46, 256, true)
  for (let i = 0; i < 256; i++) b.set([i, i, i, 0], 54 + i * 4)
  for (let i = offset; i < size; i++) b[i] = (i * 37) & 0xff
  return b
}

// ---- fake clock for the router ------------------------------------------------------------------
function fakeClock() {
  let t = 0
  let seq = 0
  const timers = new Map()
  return {
    now: () => t,
    setTimer(fn, ms) {
      const id = ++seq
      timers.set(id, { at: t + ms, fn, id })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advance(ms) {
      const end = t + ms
      for (;;) {
        let next = null
        for (const tm of timers.values()) if (tm.at <= end && (!next || tm.at < next.at || (tm.at === next.at && tm.id < next.id))) next = tm
        if (!next) break
        t = next.at
        timers.delete(next.id)
        next.fn()
      }
      t = end
    },
    get count() {
      return timers.size
    },
  }
}
function makeRouter(opts = {}) {
  const clock = fakeClock()
  const scans = []
  const logs = []
  const r = createRouter({ onScan: (t) => scans.push(t), onLog: (e) => logs.push(e), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...opts })
  const feed = (data, chunkSize = 0) => {
    const b = B(data)
    if (!chunkSize) r.feed(b)
    else for (let i = 0; i < b.length; i += chunkSize) r.feed(b.slice(i, i + chunkSize))
  }
  return { r, clock, scans, logs, feed }
}

// =================================================================================================
// protocol.js
// =================================================================================================
test('menuCommand: SYN M CR + body + storage, exact bytes', () => {
  assert.deepEqual([...menuCommand('BEPLVL2')], [0x16, 0x4d, 0x0d, ...enc.encode('BEPLVL2'), 0x2e])
  assert.deepEqual([...menuCommand('BEPLVL2', '!')], [0x16, 0x4d, 0x0d, ...enc.encode('BEPLVL2!')])
  assert.deepEqual([...menuCommand('REVINF', '')], [0x16, 0x4d, 0x0d, ...enc.encode('REVINF')])
  assert.deepEqual([...menuCommand('IMGSNP1P;IMGSHP', '.', { prefix: false })], [...enc.encode('IMGSNP1P;IMGSHP.')])
  assert.throws(() => menuCommand('BEP\rLVL'), /Invalid character/)
  assert.throws(() => menuCommand('BEPLVLé'), /Invalid character/)
  assert.throws(() => menuCommand('BEPLVL1', '?'), /storage/)
})

test('trigger and BEL constants', () => {
  assert.deepEqual([...TRIGGER_ON], [0x16, 0x54, 0x0d])
  assert.deepEqual([...TRIGGER_OFF], [0x16, 0x55, 0x0d])
  assert.equal(BEL, 0x07)
  assert.deepEqual([SYN, CR, LF, ACK, ENQ, NAK], [0x16, 0x0d, 0x0a, 0x06, 0x05, 0x15])
})

test('parseReply: guide example cbrena*. -> CBRENA0-1[ACK] (no final ".")', () => {
  const r = parseReply(B('CBRENA0-1\x06'))
  assert.equal(r.status, 'ack')
  assert.deepEqual(r.items, [{ tag: 'CBR', sub: 'ENA', data: '0-1', status: 'ack' }])
  assert.equal(r.prefixEchoed, false)
})

test('parseReply: guide example cbrena?. -> CBRENA1[ACK], with and without prefix / trailer', () => {
  for (const raw of ['CBRENA1\x06', 'CBRENA1\x06.', '\x16M\rCBRENA1\x06.', '\x16M\rCBRENA1\x06.\r\n', 'CBRENA1\x06.\r', '\r\nCBRENA1\x06.\n']) {
    const r = parseReply(B(raw))
    assert.equal(r.status, 'ack', raw)
    assert.deepEqual(r.items, [{ tag: 'CBR', sub: 'ENA', data: '1', status: 'ack' }], visible(B(raw)))
    assert.equal(r.prefixEchoed, raw.startsWith('\x16'), raw)
  }
  assert.equal(parseReply(B('CBRENA1\x06.')).text, 'CBRENA1.')
})

test('parseReply: guide example cbr?. multi-item with whitespace and newlines', () => {
  const raw = 'CBRENA1\x06,\r\n              SSX0\x06,\r\n              CK20\x06,\r\n CCT1\x06,\n MIN2\x06, MAX60\x06,\r\nDFT\x06.'
  for (const r of [parseReply(B(raw)), parseReply(B('\x16M\r' + raw + '\r\n'))]) {
    assert.equal(r.status, 'ack')
    assert.deepEqual(
      r.items.map((it) => [it.tag + it.sub, it.data]),
      [['CBRENA', '1'], ['CBRSSX', '0'], ['CBRCK2', '0'], ['CBRCCT', '1'], ['CBRMIN', '2'], ['CBRMAX', '60'], ['CBRDFT', '']],
    )
  }
  assert.equal(parseReply(B(raw)).text, 'CBRENA1,SSX0,CK20,CCT1,MIN2,MAX60,DFT.')
})

test('parseReply: lower case, ";" starts a new tag, ENQ / NAK / mixed', () => {
  let r = parseReply(B('beplvl3\x06.'))
  assert.deepEqual(r.items[0], { tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' })
  r = parseReply(B('BEPLVL2\x06,RPT2\x06;BELBEP1\x06.'))
  assert.deepEqual(r.items.map((it) => it.tag + it.sub + '=' + it.data), ['BEPLVL=2', 'BEPRPT=2', 'BELBEP=1'])
  assert.equal(r.status, 'ack')
  assert.equal(parseReply(B('HSTACK?\x05.')).status, 'enq')
  assert.equal(parseReply(B('HSTACK?\x05.')).items[0].data, '?')
  assert.equal(parseReply(B('BEPFQ110000\x15!')).status, 'nak')
  r = parseReply(B('BEPLVL2\x06,RPT99\x15;XYZABC1\x05.'))
  assert.equal(r.status, 'mixed')
  assert.deepEqual(r.items.map((it) => it.status), ['ack', 'nak', 'enq'])
  assert.deepEqual(r.items.map((it) => it.tag + it.sub), ['BEPLVL', 'BEPRPT', 'XYZABC'])
  r = parseReply(B('DECWIN1\x06;DECTOP49\x06;DECBOT51\x06;DECRGT51\x06;DECLFT49\x06.'))
  assert.deepEqual(r.items.map((it) => it.tag + it.sub + it.data), ['DECWIN1', 'DECTOP49', 'DECBOT51', 'DECRGT51', 'DECLFT49'])
  r = parseReply(B('PRECA2\x06,BK2995C81\x06.'))
  assert.deepEqual(r.items.map((it) => [it.tag, it.sub, it.data]), [['PRE', 'CA2', ''], ['PRE', 'BK2', '995C81']])
  assert.equal(parseReply(B('no status here')).status, 'none')
})

test('parseReply: firstTag / line-break anchor skip a scan glued in front', () => {
  let r = parseReply(B('12345BEPLVL3\x06.'), { firstTag: 'BEPLVL' })
  assert.deepEqual(r.items, [{ tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' }])
  r = parseReply(B('SCAN-1\r\nBEPLVL3\x06.'))
  assert.deepEqual(r.items, [{ tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' }])
})

test('findReplyEnd', () => {
  assert.equal(findReplyEnd(B('BEPLVL3\x06.')), 9)
  assert.equal(findReplyEnd(B('BEPLVL3\x06!rest')), 9)
  assert.equal(findReplyEnd(B('BEPLVL3\x06')), -1)
  assert.equal(findReplyEnd(B('A\x06,B\x06,C\x15.')), 9)
  assert.equal(findReplyEnd(B('A\x06.B\x06.'), 3), 6)
  assert.equal(findReplyEnd(B('A.\x06x')), -1)
  assert.equal(findReplyEnd(B('')), -1)
})

test('groupCommand: grouped by tag in first-seen order', () => {
  assert.equal(groupCommand({ BEPLVL: '2', BELBEP: '1', BEPRPT: '2' }), 'BEPLVL2,RPT2;BELBEP1')
  assert.equal(groupCommand({ beplvl: 3 }), 'BEPLVL3')
  assert.equal(groupCommand({ TRGSSW: '0', BEPBEP: '1', TRGSTO: 1000, BEPFQ1: '1600' }), 'TRGSSW0,STO1000;BEPBEP1,FQ11600')
  assert.equal(groupCommand({ DFM_EN: '2' }), 'DFM_EN2')
  assert.equal(groupCommand({}), '')
  assert.throws(() => groupCommand({ BEPLV: '1' }), /Invalid setting key/)
  assert.throws(() => groupCommand({ BEPLVL: '1.' }), /Invalid value/)
  assert.throws(() => groupCommand({ BEPLVL: '1;X' }), /Invalid value/)
})

test('extractImage: JPEG (real Pillow file) with surrounding framing', () => {
  const pre = B('\x16M\rIMGSNP1P0T1L0B\x06;IMGSHP6F50J\x06.')
  const post = B('\x06.\r\n')
  for (const [name, framed] of [
    ['raw', concatBytes(pre, JPEG)],
    ['trailing status', concatBytes(pre, JPEG, post)],
    ['syn-fe-len', concatBytes(B([0x16, 0xfe, JPEG.length & 0xff, (JPEG.length >> 8) & 0xff, 0, 0, 0x0d]), JPEG)],
    ['image first', concatBytes(JPEG, pre)],
  ]) {
    const img = extractImage(framed)
    assert.equal(img.done, true, name)
    assert.equal(img.format, 'jpeg', name)
    assert.equal(img.width, 16, name)
    assert.equal(img.height, 12, name)
    assert.deepEqual([...img.image], [...JPEG], name)
    assert.equal(img.end - img.start, JPEG.length, name)
    assert.equal(img.components, 1, `${name}: the grayscale fixture has one color component`)
  }
  const partial = extractImage(concatBytes(pre, JPEG.subarray(0, 200)))
  assert.equal(partial.done, false)
  assert.equal(partial.format, 'jpeg')
  assert.equal(partial.width, 16)
  assert.equal(extractImage(B('BEPLVL3\x06.')).format, null)
})

test('extractImage: progressive JPEG and a COM segment containing FF D9', () => {
  const prog = extractImage(concatBytes(B('x\x06.'), new Uint8Array(JPEG_PROG_20x10), B('\x06.')))
  assert.equal(prog.done, true)
  assert.equal(prog.width, 20)
  assert.equal(prog.height, 10)
  assert.equal(prog.image.length, JPEG_PROG_20x10.length)
  assert.equal(prog.components, 3, 'the RGB fixture has three color components')
  const com = new Uint8Array(JPEG_COMMENT_8x8)
  const at = com.findIndex((b, i) => b === 0xff && com[i + 1] === 0xd9)
  assert.ok(at > 0 && at < com.length - 2, 'fixture has FF D9 inside the comment')
  const half = extractImage(com.subarray(0, at + 10))
  assert.equal(half.done, false, 'an FF D9 inside a segment is not the end')
  const full = extractImage(concatBytes(com, B('\x06.')))
  assert.equal(full.done, true)
  assert.equal(full.image.length, com.length)
  assert.equal(full.width, 8)
})

test('extractImage: BMP (bottom-up and top-down) and TIFF', () => {
  const bmp = makeBmp(10, 6)
  let img = extractImage(concatBytes(B('IMGSHP8F\x06.'), bmp, B('\x06.')))
  assert.equal(img.format, 'bmp')
  assert.equal(img.done, true)
  assert.equal(img.width, 10)
  assert.equal(img.height, 6)
  assert.equal(img.image.length, bmp.length)
  img = extractImage(concatBytes(B('IMGSHP8F\x06.'), bmp.subarray(0, 600)))
  assert.equal(img.format, 'bmp')
  assert.equal(img.done, false)
  img = extractImage(makeBmp(7, 3, { topDown: true }))
  assert.equal(img.height, 3)
  assert.equal(img.components, null, 'a BMP: color depth not read')
  assert.equal(extractImage(B('BM12345 a scan')).format, null)
  const tif = extractImage(B('II*\x00\x08\x00\x00\x00rest'))
  assert.equal(tif.format, 'tiff')
  assert.equal(tif.done, false)
  assert.equal(extractImage(B('xxMM\x00*yy')).format, 'tiff')
})

test('parseRevinf: "Name: value" lines', () => {
  const info = parseRevinf('Product Name: Xenon Ultra 1960g\r\nBoot Revision: BF000032BAA\r\nSoftware Part Number: BF000123BAA\r\nSoftware Revision: 7426|/tags/BF000123BAA\r\nSerial Number: 24123B4567\r\nSupported IF: Standard\r\n')
  assert.equal(info.model, 'Xenon Ultra 1960g')
  assert.equal(info.serialNumber, '24123B4567')
  assert.equal(info.firmware, 'BF000123BAA')
  assert.equal(info.fields['Supported IF'], 'Standard')
  const other = parseRevinf('Model = 1960g\nS/N = ABC\nFirmware Version = 1.2.3')
  assert.equal(other.model, '1960g')
  assert.equal(other.serialNumber, 'ABC')
  assert.equal(other.firmware, '1.2.3')
  assert.deepEqual(parseRevinf(''), { fields: {}, model: '', serialNumber: '', firmware: '' })
})

test('visible and hex', () => {
  assert.equal(visible(B('\x16M\rA\x06.\n\x07\x1d\x1e\x04\x05\x15\x00\xff')), '⟨SYN⟩M⟨CR⟩A⟨ACK⟩.⟨LF⟩⟨BEL⟩⟨GS⟩⟨RS⟩⟨EOT⟩⟨ENQ⟩⟨NAK⟩⟨0x00⟩⟨0xFF⟩')
  assert.equal(visible('a\tb'), 'a⟨TAB⟩b')
  assert.equal(hex(B([0x16, 0x4d, 0x0d])), '16 4D 0D')
  assert.equal(hex(B([1, 2, 3, 4]), 2), '01 02 … (+2 bytes)')
  assert.equal(hex(B([1, 2, 3]), 0), '01 02 03')
})

// =================================================================================================
// stream.js
// =================================================================================================
test('router: lines become scans (CR, LF, CRLF, several per chunk, chunk size 1)', () => {
  for (const size of [0, 1, 3]) {
    const t = makeRouter()
    t.feed('ABC-1\rDEF-2\r\nGHI-3\n\r\n', size)
    assert.deepEqual(t.scans, ['ABC-1', 'DEF-2', 'GHI-3'], `chunk ${size}`)
  }
})

test('router: idle flush without suffix, only after idleFlushMs', () => {
  const t = makeRouter({ idleFlushMs: 100 })
  t.feed('NOSUFFIX', 2)
  t.clock.advance(99)
  assert.deepEqual(t.scans, [])
  t.clock.advance(1)
  assert.deepEqual(t.scans, ['NOSUFFIX'])
  // the flush timer restarts with every byte
  t.feed('AB')
  t.clock.advance(60)
  t.feed('CD')
  t.clock.advance(60)
  assert.deepEqual(t.scans, ['NOSUFFIX'])
  t.clock.advance(40)
  assert.deepEqual(t.scans, ['NOSUFFIX', 'ABCD'])
  // live setting
  let ms = 30
  const u = makeRouter({ idleFlushMs: () => ms })
  u.feed('X1')
  u.clock.advance(30)
  assert.deepEqual(u.scans, ['X1'])
  ms = 200
  u.feed('X2')
  u.clock.advance(100)
  assert.deepEqual(u.scans, ['X1'])
  u.clock.advance(100)
  assert.deepEqual(u.scans, ['X1', 'X2'])
})

test('router: partialLine / whenLineEnded - a scan still arriving ends before a command takes the line', async () => {
  const t = makeRouter({ idleFlushMs: 100 })
  assert.equal(t.r.partialLine, false)
  assert.equal(await t.r.whenLineEnded(50), true, 'nothing waiting: at once')
  // the rest of the scan (its CR) arrives
  t.feed('LONG-SC')
  assert.equal(t.r.partialLine, true)
  let ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.feed('AN-1')
  await sleep(0)
  assert.equal(ended, null, 'still arriving')
  t.feed('\r')
  await sleep(0)
  assert.equal(ended, true)
  assert.deepEqual(t.scans, ['LONG-SCAN-1'], 'one scan, not two')
  assert.equal(t.r.partialLine, false)
  // a scan without a suffix: it ends with the idle flush
  t.feed('NOCR-1')
  ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.clock.advance(99)
  await sleep(0)
  assert.equal(ended, null)
  t.clock.advance(1)
  await sleep(0)
  assert.equal(ended, true)
  assert.deepEqual(t.scans, ['LONG-SCAN-1', 'NOCR-1'])
  // bytes that never pause: the wait ends after maxMs (false), the line is still open
  t.feed('ENDLESS')
  ended = null
  t.r.whenLineEnded(150).then((v) => (ended = v))
  for (let i = 0; i < 3; i++) {
    t.clock.advance(50)
    t.feed('X')
  }
  await sleep(0)
  assert.equal(ended, false)
  // expect() still takes an open line as a line of its own (the device waits before it calls expect)
  const p = t.r.expect({ kind: 'menu', firstTag: 'BEPLVL', timeoutMs: 500 })
  assert.deepEqual(t.scans.at(-1), 'ENDLESSXXX')
  t.feed('BEPLVL3\x06!')
  assert.equal((await p).status, 'ok')
  // a port that closes ends the wait as well
  t.feed('UNPLUGGED')
  ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.r.reset()
  await sleep(0)
  assert.equal(ended, true)
  assert.equal(t.r.partialLine, false)
})

test('router/decodeText: UTF-8, Windows-1252 fallback, forced encodings', () => {
  const t = makeRouter()
  t.feed(concatBytes(enc.encode('Müller € Привіт'), B('\r')))
  t.feed(B([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x20, 0x80, 0x0d])) // "Müller €" in Windows-1252
  t.feed(B('GS1\x1d0102\x1e\r'))
  assert.deepEqual(t.scans, ['Müller € Привіт', 'Müller €', 'GS1\x1d0102\x1e'])
  assert.equal(decodeText(B([0xfc]), 'utf-8'), '�')
  assert.equal(decodeText(enc.encode('ü'), 'windows-1252'), 'Ã¼')
  assert.equal(decodeText(enc.encode('ü'), 'auto'), 'ü')
})

test('router: stray late replies and binary junk are dropped, never scans', () => {
  const t = makeRouter()
  t.feed('BEPLVL3\x06.') // no CR: idle flush
  t.clock.advance(150)
  t.feed('\x16M\rBEPLVL3\x06.\r\n')
  t.feed('CBRENA1\x06,\r\nSSX0\x06,\r\nDFT\x06.\r\n')
  t.feed('CBRENA1\x06\r')
  t.feed(B([0x01, 0x02, 0x41, 0x03, 0x0d])) // > 30 % control bytes
  t.feed(B([0x41, 0xff, 0x00, 0x91, 0xc3, 0x0d])) // random binary, invalid UTF-8
  t.feed('REAL-SCAN\r')
  t.clock.advance(500)
  assert.deepEqual(t.scans, ['REAL-SCAN'])
  // a stray reply has no line end of its own: a scan right after it shares its line and survives
  t.feed('IMGSNP1P1T\x06;IMGSHP6F\x06.GLUED-1\r')
  t.feed('\x16M\rBELBEP1\x06!GLUED-2\r', 3)
  t.feed('BEPLVL3\x06.\r\n')
  t.clock.advance(500)
  assert.deepEqual(t.scans, ['REAL-SCAN', 'GLUED-1', 'GLUED-2'])
  assert.ok(t.logs.filter((l) => /stray reply/.test(l.text)).length >= 4)
  assert.ok(t.logs.some((l) => /binary/.test(l.text)))
  assert.equal(looksLikeReply(B('ABC\x06,')), true)
  assert.equal(looksLikeReply(B('ABC')), false)
  assert.equal(looksLikeJunk(B('Müller')), false)
  assert.equal(looksLikeJunk(enc.encode('Привіт світ')), false)
  assert.equal(looksLikeJunk(B('[)>\x1e01\x1d96841706672\x1d840\x04')), false, 'GS1 / ANSI MH10 data is not junk')
})

test('router: a picture outside a photo request is dropped; a scan right after it still works', () => {
  const t = makeRouter()
  t.feed(concatBytes(B('BEFORE\r'), JPEG.subarray(0, 100)), 7)
  t.feed(concatBytes(JPEG.subarray(100), B('IMGSHP\x06.\r\nAFTER\r')), 5)
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER'])
  assert.ok(t.logs.some((l) => /Dropped a JPEG picture/.test(l.text)))
  // a BMP is dropped by its size field
  t.feed(concatBytes(makeBmp(9, 5), B('BMP-AFTER\r')), 64)
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER', 'BMP-AFTER'])
  // the echo that trails a picture without a line end (echo after the image), then a scan at once
  t.feed(concatBytes(B('\x16\xfe\x8f\x03\x00\x00\r'), JPEG, B('IMGSNP1P1T\x06;IMGSHP6F\x06.GLUED\r')), 9)
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER', 'BMP-AFTER', 'GLUED'])
  // a picture that is cut off: what comes with it is dropped. Its rest may still follow after a pause, so a scan in
  // the pause is passed on once the line has been quiet for a moment.
  t.feed(JPEG.subarray(0, 200))
  t.feed('CUT-OFF\r')
  t.clock.advance(400)
  t.feed('NEXT\r')
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER', 'BMP-AFTER', 'GLUED'], 'held while the line is not quiet')
  t.clock.advance(400)
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER', 'BMP-AFTER', 'GLUED', 'NEXT'])
  t.feed(JPEG.subarray(200)) // the rest after all: dropped up to its end
  t.feed('LAST\r')
  assert.deepEqual(t.scans, ['BEFORE', 'AFTER', 'BMP-AFTER', 'GLUED', 'NEXT', 'LAST'])
  assert.equal(t.r.mode, 'normal')
  // a TIFF has no end marker: dropped until the line is quiet
  t.feed(B([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 1, 2, 3]))
  t.clock.advance(400)
  t.feed('AFTER-TIFF\r')
  assert.deepEqual(t.scans.at(-1), 'AFTER-TIFF')
})

test('router: expect(menu) - reply in one chunk, chunk size 1, prefix echo, CRLF trailer', async () => {
  for (const [raw, size] of [
    ['BEPLVL3\x06.', 0],
    ['BEPLVL3\x06.', 1],
    ['\x16M\rBEPLVL3\x06.', 1],
    ['\x16M\rBEPLVL3\x06.\r\n', 0],
    ['BEPLVL3\x06.\r\n', 2],
  ]) {
    const t = makeRouter()
    const p = t.r.expect({ kind: 'menu', firstTag: 'BEPLVL', timeoutMs: 1500 })
    t.feed(raw, size)
    t.clock.advance(1)
    const res = await state(p)
    assert.equal(res.status, 'ok', visible(B(raw)))
    const reply = parseReply(res.bytes, { firstTag: 'BEPLVL' })
    assert.deepEqual(reply.items, [{ tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' }])
    assert.equal(reply.prefixEchoed, raw.startsWith('\x16'))
    t.clock.advance(500)
    assert.deepEqual(t.scans, [], 'trailer bytes are not scans')
    assert.equal(t.r.busy, false)
  }
})

test('router: settleMs captures the trailer after the terminator', async () => {
  for (const [trailer, want] of [['\r\n', '\r\n'], ['', ''], ['\r', '\r']]) {
    const t = makeRouter()
    const p = t.r.expect({ firstTag: 'BEPLVL', settleMs: 100 })
    t.feed('BEPLVL3\x06.')
    t.clock.advance(20)
    t.feed(trailer)
    assert.equal(await state(p), 'pending')
    t.clock.advance(100)
    const res = await state(p)
    assert.equal(str(res.trailer), want)
  }
})

test('router: scans before and after a reply are still delivered', async () => {
  const t = makeRouter()
  t.feed('PART') // pending (no suffix) when the command starts: flushed as a scan
  const p = t.r.expect({ firstTag: 'BEPLVL' })
  assert.deepEqual(t.scans, ['PART'])
  t.feed('SCAN-1\r12', 1)
  t.feed('345BEPLVL3\x06.SCAN-2\rSCAN-3', 1)
  const res = await state(p)
  assert.equal(res.status, 'ok')
  assert.deepEqual(res.scansBefore, ['SCAN-1', '12345'])
  assert.equal(str(res.bytes), 'BEPLVL3\x06.')
  t.clock.advance(150)
  assert.deepEqual(t.scans, ['PART', 'SCAN-1', '12345', 'SCAN-2', 'SCAN-3'])
})

test('router: a late reply of an earlier command is not taken as the answer', async () => {
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'REVINF', kind: 'menu' })
  t.feed('BEPLVL3\x06.') // reply to a command that timed out before
  assert.equal(await state(p), 'pending')
  t.feed('\r\nREVINF\x06.')
  const res = await state(p)
  assert.equal(res.status, 'ok')
  assert.equal(str(res.bytes), 'REVINF\x06.')
  assert.deepEqual(t.scans, [])
  assert.ok(t.logs.some((l) => /stray reply/.test(l.text)))
  // replies without the final '.': the late one and ours arrive together, only the tag tells them apart
  for (const raw of ['BEPLVL3\x06\rBELBEP0\x06\r', 'BEPLVL3\x06BELBEP0\x06', '\x16M\rBEPLVL3\x06\r\n\x16M\rBELBEP0\x06\r\n']) {
    const u = makeRouter()
    const q = u.r.expect({ firstTag: 'BELBEP', items: 1 })
    u.feed(raw, 3)
    u.clock.advance(200)
    const got = await state(q)
    assert.equal(got.status, 'ok', visible(B(raw)))
    assert.deepEqual(parseReply(got.bytes, { firstTag: 'BELBEP' }).items, [{ tag: 'BEL', sub: 'BEP', data: '0', status: 'ack' }], visible(B(raw)))
    u.clock.advance(500)
    assert.deepEqual(u.scans, [], visible(B(raw)))
  }
})

test('router: multi-line multi-item reply, with prefix and chunk size 1', async () => {
  const raw = '\x16M\rCBRENA1\x06,\r\nSSX0\x06,\r\nCK20\x06,\r\nDFT\x06.\r\n'
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'CBR' })
  t.feed('SCAN\r\n' + raw + 'NEXT\r', 1)
  const res = await state(p)
  assert.equal(res.status, 'ok')
  assert.deepEqual(parseReply(res.bytes).items.map((it) => it.sub), ['ENA', 'SSX', 'CK2', 'DFT'])
  assert.deepEqual(t.scans, ['SCAN', 'NEXT'])
})

test('router: reply without the final "." ends after a quiet moment (guide style)', async () => {
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'CBRENA' })
  t.feed('CBRENA0-1\x06')
  t.clock.advance(100)
  assert.equal(await state(p), 'pending')
  t.clock.advance(60)
  const res = await state(p)
  assert.equal(res.status, 'ok')
  assert.equal(res.endedBy, 'idle')
  assert.deepEqual(parseReply(res.bytes).items[0], { tag: 'CBR', sub: 'ENA', data: '0-1', status: 'ack' })
})

test('router: known item count ends a reply at its last status byte; a late "." is swallowed', async () => {
  // one item, status without terminator: done at once (no quiet time)
  let t = makeRouter()
  let p = t.r.expect({ firstTag: 'BEPLVL', items: 1 })
  t.feed('BEPLVL3\x06')
  let res = await state(p)
  assert.equal(res.status, 'ok')
  assert.equal(res.endedBy, 'items')
  t.feed('.') // the terminator after all, in its own chunk
  t.feed('SCAN-1\r')
  t.clock.advance(500)
  assert.deepEqual(t.scans, ['SCAN-1'], 'the late "." is not glued to the next scan')
  // three items, chunk size 1: not done before the third status byte
  t = makeRouter()
  p = t.r.expect({ firstTag: 'BEPLVL', items: 3 })
  const raw = 'BEPLVL2\x06,\r\nRPT2\x06;\r\nBELBEP1\x06'
  for (let i = 0; i < raw.length; i++) {
    t.feed(raw[i])
    if (i < raw.length - 1) assert.equal(await state(p), 'pending', `after byte ${i}`)
  }
  res = await state(p)
  assert.equal(res.endedBy, 'items')
  assert.deepEqual(parseReply(res.bytes).items.map((it) => it.tag + it.sub), ['BEPLVL', 'BEPRPT', 'BELBEP'])
  // terminator in the same chunk: taken as the terminator, nothing left over
  t = makeRouter()
  p = t.r.expect({ firstTag: 'BEPLVL', items: 1 })
  t.feed('BEPLVL3\x06.\r\nNEXT\r')
  res = await state(p)
  assert.equal(res.endedBy, 'terminator')
  assert.deepEqual(t.scans, ['NEXT'])
  // a lone '.' line is never a scan
  t = makeRouter()
  t.feed('.\r\n!\r')
  t.clock.advance(200)
  assert.deepEqual(t.scans, [])
})

test('router: timeout, then the late reply is dropped and scans still work', async () => {
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'BEPLVL', timeoutMs: 300 })
  t.feed('SCAN-A\r')
  t.clock.advance(299)
  assert.equal(await state(p), 'pending')
  t.clock.advance(1)
  const res = await state(p)
  assert.equal(res.status, 'timeout')
  assert.deepEqual(t.scans, ['SCAN-A'], 'a scan that arrived while waiting is delivered at the time-out')
  t.feed('BEPLVL3\x06.')
  t.clock.advance(200)
  t.feed('SCAN-B\r')
  assert.deepEqual(t.scans, ['SCAN-A', 'SCAN-B'])
})

test('router: cancel, reset (disconnect) and one expectation at a time', async () => {
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'BEPLVL' })
  await assert.rejects(t.r.expect({ firstTag: 'X' }), /still waiting/)
  t.feed('SCAN-1\rBEPLV')
  assert.equal(t.r.cancel(), true)
  const res = await state(p)
  assert.equal(res.status, 'cancelled')
  assert.equal(t.r.cancel(), false)
  const q = t.r.expect({ firstTag: 'BEPLVL', timeoutMs: 1000 })
  t.feed('BEP')
  t.r.reset()
  assert.equal((await state(q)).status, 'disconnected')
  assert.equal(t.clock.count, 0, 'no timers left after reset')
  t.feed('OK-AFTER-RESET\r')
  assert.ok(t.scans.includes('OK-AFTER-RESET'))
})

test('router: expect(image) - echo, picture, trailing status; done only after idle', async () => {
  for (const [name, data, size] of [
    ['raw', concatBytes(B('IMGSNP1P0T1L0B\x06;IMGSHP6F50J\x06.'), JPEG, B('\r\n')), 0],
    ['chunk 64', concatBytes(B('\x16M\rIMGSNP1P0T1L0B\x06;IMGSHP6F50J\x06.'), JPEG), 64],
    ['chunk 1 + trailing', concatBytes(JPEG, B('IMGSNP1P\x06;IMGSHP\x06.')), 1],
    ['syn-fe-len', concatBytes(B('IMGSNP\x06;IMGSHP\x06.'), B([0x16, 0xfe, JPEG.length & 0xff, JPEG.length >> 8, 0, 0, 0x0d]), JPEG), 50],
  ]) {
    const t = makeRouter()
    const progress = []
    const p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 10000, idleMs: 300, onProgress: (n) => progress.push(n) })
    t.feed(data, size)
    assert.equal(await state(p), 'pending', name)
    t.clock.advance(299)
    assert.equal(await state(p), 'pending', name)
    t.clock.advance(1)
    const res = await state(p)
    assert.equal(res.status, 'ok', name)
    const img = extractImage(res.bytes)
    assert.equal(img.done, true, name)
    assert.deepEqual([...img.image], [...JPEG], name)
    assert.equal(progress[progress.length - 1], data.length, name)
    t.clock.advance(1000)
    assert.deepEqual(t.scans, [], `${name}: no scans from picture bytes`)
  }
})

test('router: expect(image) - refusal ends early, no picture times out, cancel drops the late picture', async () => {
  let t = makeRouter()
  let p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 60000 })
  t.feed('IMGSNP1P1T\x15;IMGSHP6F\x06.')
  t.clock.advance(300)
  let res = await state(p)
  assert.equal(res.status, 'ok')
  assert.equal(parseReply(res.bytes).status, 'mixed')
  // also without the final '.' (the way the guide prints replies)
  t = makeRouter()
  p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 60000 })
  t.feed('IMGSNP1P0T\x15;\r\nIMGSHP6F\x15\r')
  t.clock.advance(300)
  res = await state(p)
  assert.deepEqual([res.status, res.endedBy], ['ok', 'refused'])

  t = makeRouter()
  p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 5000 })
  t.feed('IMGSNP1P1T\x06;IMGSHP6F\x06.') // accepted: waiting for the trigger
  t.clock.advance(4000)
  assert.equal(await state(p), 'pending')
  t.feed(JPEG.subarray(0, 300)) // trigger pulled, picture starts, then stops
  t.clock.advance(1000)
  res = await state(p)
  assert.equal(res.status, 'timeout')
  assert.equal(extractImage(res.bytes).done, false)

  t = makeRouter()
  p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 60000 })
  t.feed('IMGSNP1P1T\x06;IMGSHP6F\x06.')
  t.r.cancel()
  assert.equal((await state(p)).status, 'cancelled')
  t.feed(JPEG, 33) // the user pulls the trigger after cancelling
  t.clock.advance(1000)
  t.feed('SCAN-OK\r')
  assert.deepEqual(t.scans, ['SCAN-OK'])
})

/** A large baseline-like JPEG: SOI, SOS, entropy bytes full of CR/LF and text (no 0xFF), EOI. */
function bigJpeg(size = 60000, seed = 7) {
  const out = new Uint8Array(size + 14)
  out.set([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0])
  let x = seed
  for (let i = 12; i < out.length - 2; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    const r = x % 16
    out[i] = r === 0 ? 0x0d : r === 1 ? 0x0a : 0x20 + (x % 0x5e) // a line end every few bytes, printable text
  }
  out.set([0xff, 0xd9], out.length - 2)
  return out
}

test('router: a picture still arriving at its time-out is dropped, never turned into scans', async () => {
  const big = bigJpeg()
  assert.equal(extractImage(big).done, true, 'the fixture is a complete picture')
  for (const framing of ['raw', 'syn-fe-len']) {
    const dropped = []
    const t = makeRouter({ onPictureDropped: (b) => dropped.push(b.length) })
    const p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 50 })
    const head = framing === 'raw'
      ? concatBytes(B('IMGSNP1P0T1L1B\x06;IMGSHP6F80J2P\x06!'), big)
      : concatBytes(B([0x16, 0xfe, big.length & 0xff, (big.length >> 8) & 0xff, big.length >> 16, 0, 0x0d]), big, B('IMGSNP1P0T1L1B\x06;IMGSHP6F80J2P\x06!'))
    t.feed(head.subarray(0, 2048), 64)
    t.clock.advance(60)
    const res = await state(p)
    assert.equal(res.status, 'timeout', framing)
    let quiet = false
    t.r.whenQuiet(5000).then((q) => (quiet = q))
    t.feed(head.subarray(2048), 64) // the rest of the picture, full of CR/LF, then the reply
    t.clock.advance(1000)
    await tick()
    assert.deepEqual(t.scans, [], `${framing}: no garbage scans`)
    assert.equal(quiet, true, `${framing}: whenQuiet() resolves when the dropped picture has ended`)
    assert.equal(dropped.length, 1, `${framing}: onPictureDropped once`)
    const q = t.r.expect({ firstTag: 'BEPLVL' })
    t.feed('BEPLVL3\x06!')
    assert.equal((await state(q)).status, 'ok', `${framing}: the next command works`)
    t.feed('SCAN-AFTER\r')
    assert.deepEqual(t.scans, ['SCAN-AFTER'])
  }
})

test('router: stallMs - a picture that keeps arriving is not cut off at the time-out; one that stops is', async () => {
  const big = bigJpeg(20000)
  let t = makeRouter()
  const progress = []
  let p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 1000, stallMs: 400, idleMs: 300, onProgress: (n, i) => progress.push(i.picture) })
  t.feed('IMGSNP1P1T1L1B\x06;IMGSHP6F80J2P\x06!') // an echo is not a picture
  assert.deepEqual(progress, [false])
  t.clock.advance(900)
  for (let i = 0; i < big.length; i += 1000) {
    t.feed(big.subarray(i, i + 1000)) // 20 chunks, 100 ms apart: 2 s past the time-out
    if (i + 1000 < big.length) t.clock.advance(100)
  }
  assert.equal(progress[1], true, 'the picture is seen at its first bytes')
  assert.equal(await state(p), 'pending')
  t.clock.advance(300)
  let res = await state(p)
  assert.deepEqual([res.status, res.endedBy], ['ok', 'image'])
  assert.equal(extractImage(res.bytes).done, true)
  // the data stops: time-out stallMs after the last chunk, the rest is dropped
  t = makeRouter()
  p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 1000, stallMs: 400 })
  t.clock.advance(900)
  t.feed(big.subarray(0, 3000))
  t.clock.advance(399)
  assert.equal(await state(p), 'pending')
  t.clock.advance(1)
  res = await state(p)
  assert.equal(res.status, 'timeout')
  t.feed(big.subarray(3000))
  t.clock.advance(500)
  assert.deepEqual(t.scans, [])
})

/** A JPEG with random entropy data, byte-stuffed like a real one: CR, LF, status bytes, punctuation, anything. */
function noisyJpeg(size = 40000, seed = 11) {
  let x = seed
  const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) >>> 16) & 0xff
  const out = [0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0]
  for (let i = 0; i < size; i++) {
    const v = rnd()
    out.push(v)
    if (v === 0xff) out.push(0x00)
  }
  out.push(0xff, 0xd9)
  return Uint8Array.from(out)
}

test('router: a picture that stops past its time-out is dropped also when its rest comes much later; scans, replies and photos in the pause work', async () => {
  const pic = noisyJpeg()
  assert.equal(extractImage(pic).done, true, 'the fixture is a complete picture')
  const echo = B('IMGSNP1P1T1L1B\x06;IMGSHP6F80J2P\x06!')
  const stoppedPhoto = async (t) => {
    const p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 1000, stallMs: 400 })
    t.clock.advance(500)
    t.feed(pic.subarray(0, 4000), 64) // the trigger is pulled, the picture starts and stops
    t.clock.advance(1000)
    const res = await state(p)
    assert.equal(res.status, 'timeout')
    assert.equal(extractImage(res.bytes).done, false)
  }
  for (const size of [1, 7, 64, 0]) {
    const dropped = []
    const t = makeRouter({ onPictureDropped: (b) => dropped.push(b.length) })
    await stoppedPhoto(t)
    let quiet = false
    t.r.whenQuiet(5000).then((q) => (quiet = q))
    await tick()
    assert.equal(quiet, true, `chunk ${size}: the picture stopped, so whenQuiet() lets a command go`)
    t.clock.advance(6000) // a long pause, longer than the photo's stall time
    // a scan in the pause: not part of the picture; passed on once the line is quiet
    t.feed('SCAN-IN-PAUSE\r', size)
    assert.deepEqual(t.scans, [], `chunk ${size}: held while the line is not quiet`)
    t.clock.advance(400)
    assert.deepEqual(t.scans, ['SCAN-IN-PAUSE'], `chunk ${size}`)
    // a command in the pause (the in-stand sensor restore) gets its reply at once
    const q = t.r.expect({ kind: 'menu', storage: '!', firstTag: 'TRGSSW', timeoutMs: 1500, items: 1 })
    t.clock.advance(5)
    t.feed('TRGSSW1\x06!', size)
    const reply = await state(q)
    assert.equal(reply.status, 'ok', `chunk ${size}: reply in the pause`)
    assert.equal(parseReply(reply.bytes, { firstTag: 'TRGSSW' }).status, 'ack')
    t.clock.advance(3000)
    // the rest of the picture after all, and the echo of the photo command: dropped, never scans
    t.feed(concatBytes(pic.subarray(4000), echo), size)
    t.clock.advance(1000)
    assert.deepEqual(t.scans, ['SCAN-IN-PAUSE'], `chunk ${size}: no part of the picture became a scan`)
    assert.deepEqual(dropped, [pic.length], `chunk ${size}: the whole picture dropped once`)
    assert.equal(t.r.mode, 'normal', `chunk ${size}`)
    t.feed('AFTER\r', size)
    assert.deepEqual(t.scans, ['SCAN-IN-PAUSE', 'AFTER'], `chunk ${size}: scans right away again`)
  }
  // the rest comes while a command waits (a scanner that answers it after the picture): no part of the picture is
  // taken for the reply or becomes a scan, whatever the chunk size
  for (const size of [1, 7, 64, 0]) {
    const t = makeRouter()
    await stoppedPhoto(t)
    t.clock.advance(300)
    const q = t.r.expect({ kind: 'menu', storage: '!', firstTag: 'TRGSSW', timeoutMs: 1500, items: 1 })
    t.clock.advance(400)
    t.feed(concatBytes(pic.subarray(4000), B('TRGSSW1\x06!')), size)
    const r = await state(q)
    assert.equal(r.status, 'ok', `chunk ${size}`)
    assert.match(str(r.bytes), /^TRGSSW1\x06!?$/, `chunk ${size}: only the reply`)
    assert.deepEqual(r.scansBefore, [], `chunk ${size}`)
    t.clock.advance(1000)
    assert.deepEqual(t.scans, [], `chunk ${size}: nothing of the picture became a scan`)
    assert.equal(t.r.mode, 'normal', `chunk ${size}`)
  }
  // a new photo in the pause gets its own picture, not the rest of the old one
  let t = makeRouter()
  await stoppedPhoto(t)
  t.clock.advance(3000)
  const p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 10000, idleMs: 300 })
  t.feed(concatBytes(B('IMGSNP1P0T1L1B\x06;IMGSHP6F80J2P\x06!'), JPEG), 64)
  t.clock.advance(300)
  const res = await state(p)
  assert.deepEqual([res.status, res.endedBy], ['ok', 'image'])
  assert.deepEqual([...extractImage(res.bytes).image], [...JPEG])
  // the rest never comes: dropping ends after junkStallMs; text in the pause was passed on, scans are immediate again
  t = makeRouter({ junkStallMs: 20000 })
  await stoppedPhoto(t) // timed out at 1000 ms, now 1500 ms
  t.clock.advance(10000)
  t.feed('ABC') // a scan without suffix in the pause
  t.clock.advance(400)
  assert.deepEqual(t.scans, ['ABC'])
  t.clock.advance(9000) // 20900 ms: text does not make the picture last longer
  assert.equal(t.r.mode, 'junk', 'the rest may still come')
  t.clock.advance(200)
  assert.equal(t.r.mode, 'normal', 'junkStallMs without picture data')
  t.feed('LATER\r')
  assert.deepEqual(t.scans, ['ABC', 'LATER'])
  // binary data in the pause is the rest of the picture, also when a text-like piece came first
  t = makeRouter()
  await stoppedPhoto(t)
  t.clock.advance(2000)
  t.feed('AB') // the picture goes on with two text-like bytes ...
  t.feed(pic.subarray(4000, 4100)) // ... and then binary ones, without a pause
  t.clock.advance(1000)
  assert.deepEqual(t.scans, [], 'the text-like start of the rest is part of the picture')
  assert.equal(t.r.mode, 'junk')
})

test('router: text held in the pause of a stopped picture is a partial line until its line end - a command waits, the scan stays whole', async () => {
  const pic = noisyJpeg()
  const t = makeRouter({ idleFlushMs: 100 })
  const p = t.r.expect({ kind: 'image', firstTag: 'IMGSNP', timeoutMs: 1000, stallMs: 400 })
  t.clock.advance(500)
  t.feed(pic.subarray(0, 4000), 64) // the picture starts and stops: the photo times out, its rest may still come
  t.clock.advance(1000)
  assert.equal((await state(p)).status, 'timeout')
  t.clock.advance(2000)
  // a scan in USB packets, a command about to be sent after the first (before: 'ABC' + 'DEF', partialLine false)
  t.feed('ABC')
  assert.equal(t.r.partialLine, true, 'held text without its line end: a scan still arriving')
  let ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.clock.advance(5)
  t.feed('DEF')
  await tick()
  assert.equal(ended, null, 'still arriving')
  t.clock.advance(5)
  t.feed('\r')
  await tick()
  assert.equal(ended, true, 'its line end')
  assert.equal(t.r.partialLine, false)
  assert.deepEqual(t.scans, [], 'still held: the picture may go on')
  const q = t.r.expect({ kind: 'menu', firstTag: 'BEPLVL', timeoutMs: 1500 })
  assert.deepEqual(t.scans, ['ABCDEF'], 'the command releases it as one scan')
  t.clock.advance(5)
  t.feed('BEPLVL3\x06!')
  assert.equal((await state(q)).status, 'ok', 'the reply in the pause')
  // without a suffix: a partial line until the idle flush time without more of it; a scan after junkIdleMs, as before
  t.clock.advance(1000)
  t.feed('NOCR')
  assert.equal(t.r.partialLine, true)
  ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.clock.advance(99)
  await tick()
  assert.equal(ended, null)
  t.clock.advance(1)
  await tick()
  assert.equal(ended, true, 'quiet for the idle flush time')
  assert.equal(t.r.partialLine, false)
  assert.deepEqual(t.scans, ['ABCDEF'], 'held until junkIdleMs')
  t.clock.advance(300)
  assert.deepEqual(t.scans, ['ABCDEF', 'NOCR'])
  // text-like bytes that are the start of the rest of the picture: the wait ends with them, nothing becomes a scan
  t.clock.advance(1000)
  t.feed('XY')
  assert.equal(t.r.partialLine, true)
  ended = null
  t.r.whenLineEnded(1000).then((v) => (ended = v))
  t.feed(pic.subarray(4000)) // binary, right after them
  await tick()
  assert.equal(ended, true)
  assert.equal(t.r.partialLine, false)
  t.clock.advance(1000)
  assert.deepEqual(t.scans, ['ABCDEF', 'NOCR'], 'nothing of the picture became a scan')
  assert.equal(t.r.mode, 'normal', 'the picture ended')
  // a line with its end needs no wait; nothing is open in normal mode
  t.feed('DONE\r')
  assert.deepEqual(t.scans, ['ABCDEF', 'NOCR', 'DONE'], 'scans right away again')
  assert.equal(await t.r.whenLineEnded(50), true)
})

test('router: a late picture in front of a menu reply never leaks into scans', async () => {
  const t = makeRouter()
  const p = t.r.expect({ firstTag: 'TRGSSW' })
  t.feed(concatBytes(B('SCAN-1\r'), JPEG, B('\r\nTRGSSW1\x06!')), 16)
  const res = await state(p)
  assert.equal(res.status, 'ok')
  assert.equal(str(res.bytes), 'TRGSSW1\x06!')
  assert.deepEqual(t.scans, ['SCAN-1'])
})

test('router: a late picture while a menu command waits is no reply, though status bytes and "!" are inside it', async () => {
  // a JPEG with a comment segment that holds NAK '!', ACK '.', ENQ '!' (a 100 KB picture holds such pairs anyway)
  const pic = concatBytes(JPEG.subarray(0, 2), Uint8Array.of(0xff, 0xfe, 0x00, 0x0a, 0x15, 0x21, 0x06, 0x2e, 0x05, 0x21, 0x15, 0x06), JPEG.subarray(2))
  assert.equal(extractImage(pic).done, true)
  const echo = B('IMGSNP1P1T1L1B\x06;IMGSHP6F80J2P\x06!') // the canceled photo's echo comes with its picture
  for (const size of [0, 1, 64]) {
    // the scanner ships the picture first, then answers the waiting command (it queued it)
    const t = makeRouter()
    const p = t.r.expect({ kind: 'menu', storage: '!', firstTag: 'TRGSSW', timeoutMs: 1500, items: 1 })
    t.feed(concatBytes(B('SCAN-1\r'), echo, pic, B('TRGSSW1\x06!')), size)
    const res = await state(p)
    assert.equal(res.status, 'ok', `chunk ${size}`)
    // the real reply (byte by byte it ends at its status byte: one item expected, the '!' is swallowed)
    assert.match(str(res.bytes), /^TRGSSW1\x06!?$/, `chunk ${size}: the real reply`)
    assert.equal(parseReply(res.bytes, { firstTag: 'TRGSSW' }).status, 'ack')
    assert.deepEqual(t.scans, ['SCAN-1'])
  }
  // the scanner lost the command: no reply - a time-out, not a refusal; the picture is dropped, also the part that
  // is still arriving after the time-out, and it is reported (a restore can be sent again)
  const dropped = []
  const t = makeRouter({ onPictureDropped: (b) => dropped.push(b.length) })
  const p = t.r.expect({ kind: 'menu', storage: '!', firstTag: 'TRGSSW', timeoutMs: 1500, items: 1 })
  const all = concatBytes(echo, pic)
  t.feed(all.subarray(0, 200), 16)
  t.clock.advance(400)
  assert.equal(await state(p), 'pending', 'no bare status byte ends it')
  t.clock.advance(1100)
  const res = await state(p)
  assert.equal(res.status, 'timeout')
  t.feed(all.subarray(200), 16)
  t.clock.advance(1000)
  assert.deepEqual(t.scans, [], 'no part of the picture became a scan')
  assert.equal(dropped.length, 1, 'the dropped picture is reported')
  assert.equal(t.r.mode, 'normal')
  t.feed('AFTER-1\r')
  assert.deepEqual(t.scans, ['AFTER-1'])
})

test('router: expect(text) - REVINF text before the echo ends at the echo, otherwise after idle', async () => {
  const info = 'Product Name: Xenon Ultra 1960g\r\nSerial Number: 24123B4567\r\n'
  // text first: complete at the echo (also without the final '.'); echo first (the Hyperion 1300g's order): at the
  // status after the text. A scan right after the reply is a scan.
  for (const raw of [
    info + 'REVINF\x06.', '\x16M\r' + info + 'REVINF\x06.\r\n', info + '\x16M\rREVINF\x06!', info + 'REVINF\x06\r\n',
    'REVINF' + info + '\x06.', '\x16M\rREVINF' + info + '\x06.', 'REVINF' + info + '\x06\r\n',
  ]) {
    const t = makeRouter()
    const p = t.r.expect({ kind: 'text', firstTag: 'REVINF', timeoutMs: 3000, idleMs: 300 })
    t.feed(raw + 'SCAN-1\r', 7)
    const res = await state(p)
    assert.equal(res.status, 'ok', visible(B(raw)))
    assert.equal(res.endedBy, 'terminator')
    assert.ok(str(res.bytes).includes('Serial Number: 24123B4567'))
    assert.ok(!str(res.bytes).includes('SCAN-1'))
    t.clock.advance(500)
    assert.deepEqual(t.scans, ['SCAN-1'], visible(B(raw)))
  }
  // the status right after the echo, or no status mark yet after the text: the text may still be coming, done after idle
  for (const raw of ['REVINF\x06.\r\n' + info, 'REVINF' + info + '\x06']) {
    const t = makeRouter()
    const p = t.r.expect({ kind: 'text', firstTag: 'REVINF', timeoutMs: 3000, idleMs: 300 })
    t.feed(raw, 7)
    t.clock.advance(299)
    assert.equal(await state(p), 'pending')
    t.clock.advance(1)
    const res = await state(p)
    assert.equal(res.status, 'ok')
    assert.ok(str(res.bytes).includes('Serial Number: 24123B4567'))
    t.clock.advance(500)
    assert.deepEqual(t.scans, [], 'info lines are not scans')
  }
  // a whole-table query ('?', no tag) ends after idle at its last status byte: a scan after it is a scan
  {
    const t = makeRouter()
    const p = t.r.expect({ kind: 'text', firstTag: '', timeoutMs: 3000, idleMs: 300 })
    t.feed('BEPBEP1\x06,LVL3\x06;BELBEP0\x06.\r\nSCAN-2\r', 5)
    t.clock.advance(300)
    const res = await state(p)
    assert.equal(str(res.bytes), 'BEPBEP1\x06,LVL3\x06;BELBEP0\x06.\r\n')
    t.clock.advance(200)
    assert.deepEqual(t.scans, ['SCAN-2'])
  }
  const t = makeRouter()
  const p = t.r.expect({ kind: 'text', firstTag: 'REVINF', timeoutMs: 3000 })
  t.feed(info) // never acknowledged
  t.clock.advance(3000)
  const res = await state(p)
  assert.equal(res.status, 'timeout')
  assert.ok(str(res.bytes).includes('Xenon'))
  t.clock.advance(500)
  assert.deepEqual(t.scans, [], 'text from a timed-out info request is not turned into scans')
})

// =================================================================================================
// catalog.js / sounds.js
// =================================================================================================
test('catalog: keys, types, defaults and pages are consistent', () => {
  const groups = new Set(GROUPS.map((g) => g.id))
  for (const e of CATALOG) {
    assert.match(e.key, /^[A-Z0-9_]{6}$/, e.key)
    assert.ok(groups.has(e.group), e.key)
    assert.ok(['bool', 'enum', 'int', 'hz'].includes(e.type), e.key)
    assert.ok(e.label && Number.isInteger(e.page), e.key)
    assert.equal(validateValue(e.key, e.default).ok, true, `default of ${e.key}`)
    for (const p of e.presets || []) assert.equal(validateValue(e.key, p.value).ok, true, `preset ${e.key}=${p.value}`)
  }
  assert.equal(CATALOG.length, new Set(CATALOG.map((e) => e.key)).size, 'no duplicate keys')
  assert.deepEqual(keysIn('sound'), ['BEPBEP', 'BEPLVL', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED', 'BEPFQ2', 'BEPERR', 'BEPPWR', 'BEPTRG', 'BELBEP'])
  assert.equal(BY_KEY.BEPLVL.default, '3')
  assert.equal(BY_KEY.MAXENA.default, '0')
  assert.deepEqual([BY_KEY.QRCWEB.on, BY_KEY.QRCWEB.off, BY_KEY.QRCWEB.default], ['0', '1', '1'])
  assert.deepEqual(TRIGGER_MODES.map((m) => m.id), ['PAPHHF', 'PAPHHS', 'PAPTPR', 'PAPSPN', 'PAPSPE'])
  assert.equal(ACTIONS.addCrSuffix.body, 'VSUFCR')
  assert.equal(ACTIONS.aimIdOn.body, 'PRECA2,BK2995C81')
  assert.equal(ACTIONS.centeringOn.body, 'DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49')
})

test('catalog: validateValue, valueLabel, diff and profiles', () => {
  assert.equal(validateValue('BEPLVL', '4').ok, false)
  assert.equal(validateValue('BEPFQ1', '399').ok, false)
  assert.equal(validateValue('BEPFQ1', '9000').ok, true)
  assert.equal(validateValue('BEPFQ2', '200').ok, true)
  assert.equal(validateValue('BEPRPT', '0').ok, false)
  assert.equal(validateValue('BEPRPT', '09').value, '9')
  assert.equal(validateValue('TRGSTO', '300001').ok, false)
  assert.equal(validateValue('BEPBEP', 'yes').ok, false)
  assert.equal(validateValue('DFM_EN', '2').ok, true, 'keys outside the catalog accept plain data')
  assert.equal(validateValue('DFM_EN', '2.').ok, false)
  assert.equal(valueLabel('BEPLVL', '2'), 'Medium')
  assert.equal(valueLabel('QRCWEB', '0'), 'On')
  assert.equal(valueLabel('POSTAL', '7'), 'Other (7)')
  assert.equal(valueLabel('DLYGRD', '500'), '500 ms')
  assert.equal(valueLabel('BEPFQ1', '2700'), 'Medium (2700 Hz)')
  assert.deepEqual(diffSettings({ BEPLVL: '3', MAXENA: '0' }, { BEPLVL: '3', MAXENA: '1' }).map((d) => [d.key, d.from, d.to]), [['MAXENA', '0', '1']])
  const prof = exportProfile({ BEPLVL: '2', MAXENA: '1', XYZXYZ: '1' }, { model: 'M', serialNumber: 'S', firmware: 'F' })
  assert.deepEqual(prof.settings, { BEPLVL: '2', MAXENA: '1' })
  const back = parseProfile(JSON.stringify(prof))
  assert.deepEqual(back.settings, { BEPLVL: '2', MAXENA: '1' })
  const bad = parseProfile({ settings: { BEPLVL: '9', NOPE12: '1', MAXENA: 1 } })
  assert.deepEqual(bad.settings, { MAXENA: '1' })
  assert.deepEqual(bad.unknown, ['NOPE12'])
  assert.equal(bad.invalid[0].key, 'BEPLVL')
  assert.ok(parseProfile('not json').error)
  assert.equal(Object.keys(defaultsOf(keysIn('codes'))).length, keysIn('codes').length)
})

test('texts: US spelling in the app and the docs (the UI is US English only)', () => {
  // British forms that slipped in before; status keys and identifiers such as 'cancelled' stay as they are.
  const BRITISH = /\b\w*(grey|colour|centre|recognis|behaviour|cancell|millimetre|organis|favourit|licence)\w*/i
  const KEYS = [/['"]cancelled['"]/g, /\.cancelled\b/g, /\bcancelled\s*[:(]/g, /\bconst cancelled\b/g, /\b[a-z]\w*Cancelled\b/g]
  const root = new URL('../', import.meta.url)
  const files = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = new URL(e.name + (e.isDirectory() ? '/' : ''), dir)
      if (e.isDirectory()) walk(f)
      else if (/\.(vue|js)$/.test(e.name)) files.push(f)
    }
  }
  walk(new URL('src/', root))
  for (const doc of readdirSync(new URL('../docs/', root))) if (doc.endsWith('.md')) files.push(new URL(`../docs/${doc}`, root))
  const found = []
  for (const f of files) {
    const code = !f.pathname.endsWith('.md')
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      let t = line
      if (code) {
        if (/^\s*(\*|\/\*)/.test(t)) return // comment lines
        t = t.replace(/(^|[^:'"`\w])\/\/.*$/, '$1') // line comments (not the // of a URL)
        for (const re of KEYS) t = t.replace(re, '')
      }
      const m = BRITISH.exec(t)
      if (m) found.push(`${f.pathname.split('/frontend/').pop()}:${i + 1}: ${m[0]}`)
    })
  }
  assert.ok(files.length > 50, 'the app sources were found')
  assert.deepEqual(found, [], 'British spellings (use gray, color, center, recognize, behavior, canceled, ...)')
})

test('sounds: "Light only" turns the light on and is matched by the beep alone; the setup-code sound is the cordless 1962\'s', () => {
  const silent = GOOD_PRESETS.find((p) => p.id === 'silent')
  assert.deepEqual(silent.values, { BEPBEP: '0', BEPLED: '1' })
  const base = { BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1' }
  assert.equal(matchPreset({ ...base, BEPBEP: '0', BEPLED: '0' }, GOOD_PRESETS), 'silent', 'no Custom box for a light that is off')
  assert.equal(matchPreset({ ...base, BEPBEP: '0', BEPLED: '1' }, GOOD_PRESETS), 'silent')
  const double = GOOD_PRESETS.find((p) => p.id === 'double')
  assert.match(double.help, /"2 beeps"/)
  assert.match(double.help, /cordless 1962/)
  assert.match(double.help, /corded 1960g it gives no description/)
})

test('sounds: presets, matchPreset, preview', () => {
  for (const p of GOOD_PRESETS) {
    for (const [k, v] of Object.entries(p.values)) assert.equal(validateValue(k, v).ok, true, `${p.id} ${k}`)
    if (p.id !== 'silent') assert.equal(p.values.BEPBEP, '1', p.id)
  }
  for (const p of ERROR_PRESETS) for (const [k, v] of Object.entries(p.values)) assert.equal(validateValue(k, v).ok, true, `${p.id} ${k}`)
  assert.equal(GOOD_PRESETS.find((p) => p.id === 'double').values.BEPRPT, '2')
  const std = { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1' }
  assert.equal(matchPreset(std, GOOD_PRESETS), 'standard')
  assert.equal(matchPreset({ ...std, BEPRPT: '2' }, GOOD_PRESETS), 'double')
  assert.equal(matchPreset({ ...std, BEPFQ1: '3000' }, GOOD_PRESETS), 'custom')
  assert.equal(matchPreset({ BEPBEP: '0' }, GOOD_PRESETS), 'silent')
  assert.equal(matchPreset({ BEPBEP: '1' }, GOOD_PRESETS), null, 'unknown values: no preset highlighted')
  assert.equal(matchPreset({ BEPFQ2: '250', BEPERR: '2' }, ERROR_PRESETS), 'razz2')
  assert.equal(matchPreset({ BEPFQ2: '3000', BEPERR: '1' }, ERROR_PRESETS), 'custom')
  // preview: no Web Audio in Node -> false; with a fake player it schedules beeps
  setTonePlayer(null)
  assert.equal(previewSound({ freq: 2700 }), false)
  const tones = []
  setTonePlayer((...a) => (tones.push(a), true))
  assert.equal(previewSound({ freq: 2700, volume: 0 }), false)
  assert.equal(tones.length, 0)
  assert.equal(previewSound({ freq: 2700, short: true, count: 3, volume: 2 }), true)
  assert.equal(tones.length, 3)
  assert.deepEqual(tones.map((t) => t[1]), [50, 50, 50])
  assert.ok(tones[1][2] > tones[0][2])
  tones.length = 0
  previewSound({ freq: 250, count: 1, kind: 'error' })
  assert.deepEqual([tones[0][0], tones[0][1], tones[0][3]], [250, 300, 'sawtooth'])
  assert.deepEqual(soundOf({ BEPBEP: '0', BEPLVL: '3' }).volume, 0)
  assert.deepEqual(soundOf({ BEPFQ2: '4200', BEPERR: '2' }, 'error'), { kind: 'error', freq: 4200, short: false, count: 2, volume: 3 })
  setTonePlayer(null)
})

// =================================================================================================
// device.js / feedback.js / lab.js with a fake scanner
// =================================================================================================
// Node shims: device.js imports the scan bus, which imports ui.js (localStorage / window at
// module level), and the app's modules import each other without file extensions (Vite style).
const memory = new Map()
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
}
globalThis.window = { addEventListener() {}, removeEventListener() {} }
// Photo options saved by an older QuickIMS (no version: '.' and no transfer protocol were its defaults)
memory.set('qims.honeywell', JSON.stringify({ autoHello: true, photo: { protocol: '', storage: '.', quality: 80 } }))
const HOOKS = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)
const hwMod = await import('../src/lib/scanner/honeywell/index.js')
const bus = await import('../src/lib/scanner/bus.js')
const ui = await import('../src/lib/ui.js')
const { hw, hwSettings } = hwMod

/** Fake 1960g in USB Serial mode: parses menu commands, keeps active/saved tables, replies. */
function createFakeScanner(opts = {}) {
  const o = {
    echoPrefix: false, trailer: '', chunkSize: 0, latencyMs: 1, silent: false, customPitch: true, hostAck: false, photoRefuse: false, noTerminator: false,
    revinf: 'Product Name: Xenon Ultra 1960g\r\nSoftware Part Number: BF000123BAA\r\nSerial Number: 24123B4567\r\n',
    ...opts,
  }
  const RANGES = {
    BEPLVL: [0, 3], BEPFQ1: [400, 9000], BEPFQ2: [200, 9000], BEPRPT: [1, 9], BEPERR: [1, 9], DFM_EN: [0, 4],
    TRGSTO: [0, 300000], DLYGRD: [0, 30000],
  }
  const BOOLS = ['BEPBEP', 'BEPBIP', 'BEPLED', 'BEPPWR', 'BEPTRG', 'BELBEP', 'TRGSSW', 'MAXENA', 'PDFENA', 'QRCWEB', 'DECWIN', 'TSTMNU']
  const defaults = { BEPBEP: '1', BEPLVL: '3', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1', BEPLED: '1', BEPFQ2: '250', BEPERR: '1', BEPPWR: '1', BEPTRG: '0', BELBEP: '0', TRGSSW: '1', TRGSTO: '30000', DLYGRD: '0', DFM_EN: '1', MAXENA: '0', PDFENA: '1', QRCWEB: '1', DECWIN: '0', TSTMNU: '0' }
  const active = new Map(Object.entries(defaults))
  const saved = new Map(Object.entries(defaults))
  const s = { o, active, saved, writes: [], commands: [], events: [], connected: true, waitingPhoto: null, queued: [] }
  const send = (text) => {
    const bytes = text instanceof Uint8Array ? text : B(text)
    setTimeout(() => {
      if (!s.connected) return
      const size = o.chunkSize || bytes.length
      for (let i = 0; i < bytes.length; i += size) hwMod.receiveBytes(bytes.slice(i, i + size))
    }, o.latencyMs)
  }
  const valid = (key, data) => {
    if (BOOLS.includes(key)) return data === '0' || data === '1'
    if (RANGES[key]) {
      if (!/^\d+$/.test(data)) return false
      const n = Number(data)
      if (key === 'BEPFQ1' && !o.customPitch) return ['1600', '2700', '4200'].includes(data)
      return n >= RANGES[key][0] && n <= RANGES[key][1]
    }
    return true
  }
  const ACTIONS_OK = new Set(['VSUFCR', 'SUFCA2', 'PRECA2', 'PREBK2', 'PAPHHF', 'PAPHHS', 'PAPTPR', 'PAPSPN', 'PAPSPE', 'PAP124', 'DEFOVR', 'DEFALT', 'DECTOP', 'DECBOT', 'DECRGT', 'DECLFT'])
  function handleMenu(body, storage) {
    s.commands.push({ body, storage })
    if (o.silent) return
    const table = storage === '.' ? saved : active
    if (/^REVINF$/i.test(body)) return send((o.echoPrefix ? '\x16M\r' : '') + o.revinf + 'REVINF\x06' + storage + o.trailer)
    // the '>' query (p. 240) has no example in the guide: papReply stands in for whatever a scanner sends
    if (/^PAP>$/i.test(body) && o.papReply !== undefined) return send(o.papReply + '\x06' + storage + o.trailer)
    if (body === '?') {
      // query in the Tag position: every setting of the table, ',' within a tag, ';' between tags
      const groups = new Map()
      for (const [k, v] of table) {
        if (!groups.has(k.slice(0, 3))) groups.set(k.slice(0, 3), [])
        groups.get(k.slice(0, 3)).push((groups.get(k.slice(0, 3)).length ? k.slice(3) : k) + v + '\x06')
      }
      return send((o.echoPrefix ? '\x16M\r' : '') + [...groups.values()].map((g) => g.join(',')).join(';') + storage + o.trailer)
    }
    if (/^IMGSNP/i.test(body)) {
      const ok = !o.photoRefuse
      const echo = body.replace(/;/g, ok ? '\x06;' : '\x15;') + (ok ? '\x06' : '\x15') + storage
      s.events.push({ type: 'photo', body })
      const ship = () => send(concatBytes(B((o.echoPrefix ? '\x16M\r' : '') + echo), ok ? JPEG : new Uint8Array(0), B(o.trailer)))
      if (ok && /IMGSNP[^;]*1T/i.test(body)) s.waitingPhoto = ship
      else ship()
      return
    }
    let out = ''
    let tag = ''
    let first = true
    const parts = body.split(/([,;])/)
    for (let i = 0; i < parts.length; i += 2) {
      const text = parts[i]
      const sep = parts[i + 1] ?? storage
      let key
      let data
      if (first || parts[i - 1] === ';') {
        tag = text.slice(0, 3).toUpperCase()
        key = text.slice(0, 6).toUpperCase()
        data = text.slice(6)
        if (text.length === 4 && text[3] === '?') {
          // query in the SubTag position: every setting of the tag
          const items = [...table].filter(([k]) => k.startsWith(tag))
          out += items.length ? items.map(([k, v], n) => (n ? k.slice(3) : k) + v + '\x06').join(',') : text + '\x05'
          out += sep
          first = false
          continue
        }
      } else {
        key = tag + text.slice(0, 3).toUpperCase()
        data = text.slice(3)
      }
      first = false
      const echoText = text
      let status = '\x06'
      let reply = echoText
      if (data === '?' || data === '^') {
        const v = data === '?' ? table.get(key) : defaults[key]
        if (v === undefined) status = key === 'HSTACK' && o.hostAck ? '\x06' : '\x05'
        else reply = echoText.slice(0, -1) + v
        if (key === 'HSTACK' && o.hostAck) reply = echoText.slice(0, -1) + '0'
      } else if (data === '*') {
        if (key === 'BEPFQ1') reply = echoText.slice(0, -1) + (o.customPitch ? '400-9000' : '1600|2700|4200')
        else if (key === 'BEPFQ2') reply = echoText.slice(0, -1) + '200-9000'
        else if (active.has(key)) reply = echoText.slice(0, -1) + '0-1'
        else status = '\x05'
      } else if (active.has(key)) {
        if (!valid(key, data)) status = '\x15'
        else {
          active.set(key, data)
          if (storage === '.') saved.set(key, data)
        }
      } else if (!ACTIONS_OK.has(key)) status = '\x05'
      else s.events.push({ type: 'action', key })
      out += reply + status + sep
    }
    if (o.noTerminator && /[.!]$/.test(out)) out = out.slice(0, -1)
    send((o.echoPrefix ? '\x16M\r' : '') + out + o.trailer)
  }
  function handle(bytes) {
      if (bytes.length === 1 && bytes[0] === BEL) {
        if (active.get('BELBEP') === '1') s.events.push({ type: 'bel' })
        return
      }
      if (bytes.length === 3 && bytes[0] === 0x16 && bytes[1] === 0x54 && bytes[2] === 0x0d) return void s.events.push({ type: 'trigger-on' })
      if (bytes.length === 3 && bytes[0] === 0x16 && bytes[1] === 0x55 && bytes[2] === 0x0d) return void s.events.push({ type: 'trigger-off' })
      let text = str(bytes)
      const prefixed = text.startsWith('\x16M\r')
      if (prefixed) text = text.slice(3)
      const storage = /[.!]$/.test(text) ? text.slice(-1) : ''
      handleMenu(storage ? text.slice(0, -1) : text, storage)
  }
  s.transport = {
    connected: () => s.connected,
    write: async (bytes) => {
      if (!s.connected) throw new Error('Scanner not connected')
      s.writes.push(bytes.slice())
      // busyWhileArmed: while a photo waits for its trigger, everything sent waits as well
      if (s.waitingPhoto && o.busyWhileArmed) return void s.queued.push(bytes.slice())
      handle(bytes)
    },
  }
  s.pullTrigger = () => {
    const ship = s.waitingPhoto
    s.waitingPhoto = null
    ship?.()
    for (const b of s.queued.splice(0)) handle(b)
  }
  s.scan = (text) => send(text + '\r')
  s.belCount = () => s.events.filter((e) => e.type === 'bel').length
  s.txText = () => s.writes.map((w) => visible(w))
  return s
}

async function connect(opts = {}, { autoHello = false } = {}) {
  hwMod.handleDisconnected()
  hwMod.clearRestores()
  const fake = createFakeScanner(opts)
  hwSettings.autoHello = autoHello
  hwSettings.commandTimeoutMs = 250
  hwMod.attachTransport(fake.transport)
  await hwMod.handleConnected()
  return fake
}
async function until(cond, ms = 3000, what = 'a condition') {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(5)
  }
}
function captureScans() {
  const got = []
  const off = bus.onScan(({ value }) => got.push(value), { allowRepeat: true })
  return { got, off }
}

test('device: expectedItems and firstTagOf', () => {
  assert.equal(hwMod.expectedItems('BEPLVL2,RPT2;BELBEP1'), 3)
  assert.equal(hwMod.expectedItems('BEPLVL?'), 1)
  assert.equal(hwMod.expectedItems('BEPLVL?,RPT?'), 2)
  assert.equal(hwMod.expectedItems('BEP?'), 0)
  assert.equal(hwMod.expectedItems('?'), 0)
  assert.equal(hwMod.expectedItems('DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49'), 5)
  assert.equal(hwMod.expectedItems('PRECA2,BK2995C81'), 2)
  assert.equal(hwMod.expectedItems('REVINF'), 1)
  assert.equal(hwMod.firstTagOf('BEPLVL?'), 'BEPLVL')
  assert.equal(hwMod.firstTagOf('bep?'), 'BEP')
  assert.equal(hwMod.firstTagOf('?'), '')
  assert.equal(hwMod.firstTagOf('DFM_EN2'), 'DFM_EN')
  // how each reply comes back: info text, a whole table, a picture, or a plain echo
  for (const [body, kind] of [
    ['REVINF', 'text'], ['plginf.', 'text'], ['?', 'text'], ['^!', 'text'], ['BEP?', 'menu'], ['BEPLVL3', 'menu'],
    ['IMGSNP1P0T;IMGSHP6F', 'image'], ['imgshp8f', 'image'], ['IMGSHP', 'image'], ['IMGSHP?', 'menu'], ['IMGSNP1P', 'menu'],
    ['DEFALT;VSUFCR', 'menu'], ['TSTMNU1;REVINF', 'text'], ['REVINF?', 'menu'],
  ]) assert.equal(hwMod.replyKindOf(body), kind, body)
})

test('device: connection check, hello (identity + sound settings), no-reply', async () => {
  let fake = await connect({}, { autoHello: true })
  assert.equal(hw.status, 'ready')
  assert.equal(hw.identity.model, 'Xenon Ultra 1960g')
  assert.equal(hw.identity.serialNumber, '24123B4567')
  assert.equal(hw.identity.firmware, 'BF000123BAA')
  assert.equal(hw.values.BEPLVL, '3')
  assert.equal(hw.values.BELBEP, '0')
  assert.equal(hw.values.BEPFQ2, '250')
  assert.deepEqual(fake.commands.map((c) => c.body + c.storage), ['BEPLVL?!', 'REVINF.', 'BEP?!', 'BELBEP?!'])
  assert.equal(hw.caps.commands, true)
  assert.equal(hw.caps.replyPrefix, false)
  assert.ok(hw.rttMs >= 0)
  assert.equal(hw.busy, false)

  fake = await connect({ echoPrefix: true, trailer: '\r\n', chunkSize: 1 }, { autoHello: true })
  assert.equal(hw.status, 'ready')
  assert.equal(hw.caps.replyPrefix, true)
  assert.equal(hw.identity.serialNumber, '24123B4567')
  assert.equal(hw.values.BEPRPT, '1')

  fake = await connect({ silent: true })
  assert.equal(hw.status, 'no-reply')
  const scans = captureScans()
  fake.scan('ITEM-42')
  await sleep(150)
  scans.off()
  assert.deepEqual(scans.got, ['ITEM-42'], 'scans still work without replies')
})

test('device: replies without the final "." are fast and correct; autoHello off only checks', async () => {
  let fake = await connect({ noTerminator: true, chunkSize: 1 }, { autoHello: true })
  assert.equal(hw.status, 'ready')
  assert.equal(hw.values.BEPFQ1, '2700')
  const t0 = Date.now()
  const r = await hwMod.applySettings({ BEPLVL: '2', BEPRPT: '2', BELBEP: '1' }, { temporary: true })
  assert.equal(r.status, 'ack')
  assert.ok(Date.now() - t0 < 120, `took ${Date.now() - t0} ms`)
  const items = await hwMod.query('BEP?')
  assert.ok(items.length >= 10, 'tag query ends after the quiet time')
  fake = await connect({}, { autoHello: false })
  assert.equal(hw.status, 'ready')
  assert.deepEqual(fake.commands.map((c) => c.body + c.storage), ['BEPLVL?!'])
  assert.equal(hw.identity, null)
})

test('device: a read stops at the first time-out (no command storm on a silent scanner)', async () => {
  const fake = await connect({ silent: true })
  const n = fake.commands.length
  const t0 = Date.now()
  const got = await hwMod.readSettings(['BEPLVL', 'BEPFQ1', 'BEPRPT', 'BELBEP', 'TRGSSW'])
  assert.deepEqual(got, {})
  assert.equal(fake.commands.length - n, 1)
  assert.ok(Date.now() - t0 < 600)
})

test('device: commands are queued one at a time', async () => {
  const fake = await connect({ latencyMs: 20 })
  const before = fake.writes.length
  const a = hwMod.command('BEPLVL?', { storage: '!' })
  const b = hwMod.command('BEPRPT?', { storage: '!' })
  const c = hwMod.query('BEPFQ1?')
  assert.equal(hw.busy, true)
  await sleep(5)
  assert.equal(fake.writes.length - before, 1, 'second command waits for the first reply')
  const [ra, rb, items] = await Promise.all([a, b, c])
  assert.equal(ra.status, 'ack')
  assert.deepEqual(ra.items, [{ tag: 'BEP', sub: 'LVL', data: '3', status: 'ack' }])
  assert.equal(rb.items[0].data, '1')
  assert.equal(items[0].data, '2700')
  assert.deepEqual(fake.commands.slice(-3).map((x) => x.body), ['BEPLVL?', 'BEPRPT?', 'BEPFQ1?'])
  assert.equal(hw.busy, false)
  assert.ok(hw.log.some((e) => e.dir === 'tx' && e.text.includes('BEPLVL?!')))
  assert.ok(hw.log.some((e) => e.dir === 'rx' && e.text.includes('BEPLVL3⟨ACK⟩!')))
  // a typed storage character is not doubled
  await hwMod.command('BEPLVL?!', { storage: '!' })
  assert.equal(fake.commands.at(-1).body, 'BEPLVL?')
  // unknown tag -> ENQ
  assert.equal((await hwMod.command('XYZABC1')).status, 'enq')
})

test('device: a command waits for a scan that is still arriving, so the scan is not cut in two', async () => {
  const fake = await connect()
  const { got, off } = captureScans()
  try {
    // a long code in two USB packets; QuickIMS sends a command between them
    const before = fake.writes.length
    hwMod.receiveBytes(B('LONG-QR-CODE-'))
    const r = hwMod.command('BEPLVL?', { storage: '!' })
    await sleep(15)
    assert.equal(fake.writes.length, before, 'the command waits for the line end')
    hwMod.receiveBytes(B('0123456789\r'))
    const reply = await r
    assert.equal(reply.status, 'ack')
    assert.deepEqual(got, ['LONG-QR-CODE-0123456789'])
    assert.equal(fake.writes.length, before + 1)
    // a scan without a suffix: the command is sent after the idle flush made it a scan
    hwSettings.idleFlushMs = 60
    const t0 = Date.now()
    hwMod.receiveBytes(B('NO-SUFFIX-1'))
    assert.equal((await hwMod.command('BEPLVL?', { storage: '!' })).status, 'ack')
    assert.ok(Date.now() - t0 >= 55, 'after the idle flush')
    assert.deepEqual(got, ['LONG-QR-CODE-0123456789', 'NO-SUFFIX-1'])
    // nothing open: no wait at all (the command goes out at once)
    const w = fake.writes.length
    const q = hwMod.command('BEPLVL?', { storage: '!' })
    await sleep(0)
    assert.equal(fake.writes.length, w + 1)
    await q
    // a photo canceled while a scan was still arriving: its command is never sent
    hwMod.receiveBytes(B('PARTIAL'))
    const n = fake.writes.length
    const photo = hwMod.capturePhoto({ waitForTrigger: false, instandOff: false })
    await sleep(5)
    hwMod.cancelCapture()
    hwMod.receiveBytes(B('-SCAN\r'))
    assert.equal((await photo).cancelled, true)
    assert.equal(fake.writes.length, n, 'no photo command')
    assert.deepEqual(got.at(-1), 'PARTIAL-SCAN')
  } finally {
    off()
    hwSettings.idleFlushMs = 100
  }
})

test('device: readSettings groups >= 3 keys of a tag into one TAG? query', async () => {
  const fake = await connect()
  fake.saved.set('BEPLVL', '1')
  const got = await hwMod.readSettings(['BEPLVL', 'BEPFQ1', 'BEPRPT', 'BELBEP', 'TRGSSW', 'TRGSTO'])
  assert.deepEqual(fake.commands.slice(-4).map((c) => c.body + c.storage), ['BEP?!', 'BELBEP?!', 'TRGSSW?!', 'TRGSTO?!'])
  assert.deepEqual(got, { BEPLVL: '3', BEPFQ1: '2700', BEPRPT: '1', BELBEP: '0', TRGSSW: '1', TRGSTO: '30000' })
  assert.equal(hw.values.BEPPWR, '1', 'other settings of the tag are kept too')
  const savedVals = await hwMod.readSettings(['BEPLVL'], { table: 'saved' })
  assert.equal(fake.commands.at(-1).body + fake.commands.at(-1).storage, 'BEPLVL?.')
  assert.deepEqual(savedVals, { BEPLVL: '1' })
  assert.equal(hw.saved.BEPLVL, '1')
  assert.equal(hw.values.BEPLVL, '3')
  const unknown = await hwMod.readSettings(['DPMENA'])
  assert.deepEqual(unknown, {})
  assert.equal(hw.unsupported.DPMENA, 'enq')
})

test('device: applySettings temporary vs saved, per-key status, splitting', async () => {
  const fake = await connect()
  let r = await hwMod.applySettings({ BEPLVL: '2', BELBEP: '1', BEPRPT: '2' }, { temporary: true })
  assert.equal(fake.commands.at(-1).body, 'BEPLVL2,RPT2;BELBEP1')
  assert.equal(fake.commands.at(-1).storage, '!')
  assert.deepEqual(r, { status: 'ack', perKey: { BEPLVL: 'ack', BEPRPT: 'ack', BELBEP: 'ack' } })
  assert.equal(fake.active.get('BEPLVL'), '2')
  assert.equal(fake.saved.get('BEPLVL'), '3')
  assert.equal(hw.values.BEPLVL, '2')
  assert.equal(hw.saved.BEPLVL, undefined)
  r = await hwMod.applySettings({ BEPLVL: '1' })
  assert.equal(fake.commands.at(-1).storage, '.')
  assert.equal(fake.saved.get('BEPLVL'), '1')
  assert.equal(hw.saved.BEPLVL, '1')
  // custom pitch refused by a scanner without custom pitch support
  fake.o.customPitch = false
  r = await hwMod.applySettings({ BEPFQ1: '3000', BEPRPT: '3' }, { temporary: true })
  assert.equal(r.status, 'mixed')
  assert.deepEqual(r.perKey, { BEPFQ1: 'nak', BEPRPT: 'ack' })
  assert.notEqual(hw.values.BEPFQ1, '3000', 'refused value is not taken over')
  assert.equal(hw.values.BEPRPT, '3')
  // invalid values never reach the scanner
  const n = fake.commands.length
  await assert.rejects(hwMod.applySettings({ BEPLVL: '7' }), /Volume/)
  assert.equal(fake.commands.length, n)
  // long change sets are split into commands of at most 180 characters
  const many = {}
  for (let i = 0; i < 40; i++) many[`ZZ${String(i).padStart(2, '0')}AB`] = '123456789'
  const parts = hwMod.splitCommands(many)
  assert.ok(parts.length > 1)
  for (const p of parts) assert.ok(p.body.length <= 180, p.body.length)
  assert.deepEqual(parts.flatMap((p) => p.keys), Object.keys(many))
})

test('device: runAction, trigger mode memory, factory reset', async () => {
  const fake = await connect()
  let r = await hwMod.runAction('VSUFCR')
  assert.equal(r.status, 'ack')
  assert.equal(fake.commands.at(-1).body + fake.commands.at(-1).storage, 'VSUFCR.')
  r = await hwMod.runAction('PAPTPR')
  assert.equal(hw.lastTriggerMode, 'PAPTPR')
  assert.equal(JSON.parse(localStorage.getItem('qims.honeywell.triggerMode')), 'PAPTPR')
  r = await hwMod.runAction('DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49')
  assert.equal(r.items.length, 5)
  assert.equal(hw.values.DECWIN, '1')
  r = await hwMod.factoryReset()
  assert.equal(r.status, 'ack')
  assert.deepEqual(fake.commands.slice(-2).map((c) => c.body + c.storage), ['DEFOVR.', 'DEFALT.'])
})

test('device: trigger and BEL bytes', async () => {
  const fake = await connect()
  fake.writes.length = 0
  assert.equal(await hwMod.trigger(true), true)
  assert.equal(await hwMod.trigger(false), true)
  assert.deepEqual(fake.writes.map((w) => [...w]), [[0x16, 0x54, 0x0d], [0x16, 0x55, 0x0d]])
  fake.writes.length = 0
  const t0 = Date.now()
  assert.equal(await hwMod.bel(3, 20), true)
  assert.ok(Date.now() - t0 >= 35, 'gaps between BEL bytes')
  assert.deepEqual(fake.writes.map((w) => [...w]), [[7], [7], [7]])
  assert.equal(await hwMod.bel(0), false)
  hwMod.handleDisconnected()
  fake.connected = false
  assert.equal(await hwMod.trigger(true), false, 'no throw when not connected')
  assert.equal(await hwMod.bel(1), false)
})

test('device: photo command letters for several option sets', async () => {
  const base = { waitForTrigger: true, lights: true, beep: true, quality: 80, size: 'full', rotate: 0, autoContrast: false, sharpen: false, protocol: '' }
  const cases = [
    [{}, 'IMGSNP1P1T1L1B;IMGSHP6F80J'],
    [{ waitForTrigger: false, lights: false, beep: false, quality: 50 }, 'IMGSNP1P0T0L0B;IMGSHP6F50J'],
    [{ size: 'half', rotate: 90 }, 'IMGSNP1P1T1L1B;IMGSHP6F80J2S1ir'],
    [{ size: 'third', rotate: 180, autoContrast: true }, 'IMGSNP1P1T1L1B;IMGSHP6F80J3S2ir1H'],
    [{ rotate: 270, sharpen: true, protocol: '0' }, 'IMGSNP1P1T1L1B;IMGSHP6F80J3ir14E0P'],
    [{ protocol: '2', quality: 150 }, 'IMGSNP1P1T1L1B;IMGSHP6F100J2P'],
    [{ protocol: '9', quality: 'x' }, 'IMGSNP1P1T1L1B;IMGSHP6F50J'],
  ]
  for (const [opts, want] of cases) assert.equal(hwMod.photoBody({ ...base, ...opts }), want, JSON.stringify(opts))
  // QuickIMS's defaults: the transfer protocol is always named (2P, User Guide p. 225), the volatile table ('!')
  assert.equal(hwMod.photoBody(), 'IMGSNP1P1T1L1B;IMGSHP6F80J2P')
  assert.deepEqual([hwMod.HW_DEFAULTS.photo.protocol, hwMod.HW_DEFAULTS.photo.storage], ['2', '!'])
})

test('settings: photo options saved by an older version are migrated once; other saved values stay', () => {
  // the stored settings seeded before the import: the old defaults ('' and '.') became 2P and '!'
  assert.deepEqual([hwSettings.photo.protocol, hwSettings.photo.storage, hwSettings.version], ['2', '!', 2])
  const stored = JSON.parse(memory.get('qims.honeywell'))
  assert.deepEqual([stored.version, stored.photo.protocol, stored.photo.storage], [2, '2', '!'], 'written back right away')
  const { parseHwSettings } = hwMod
  const v1 = (photo, extra = {}) => JSON.stringify({ idleFlushMs: 140, photo: { quality: 65, ...photo }, ...extra })
  let r = parseHwSettings(v1({ protocol: '', storage: '.' }))
  assert.equal(r.migrated, true)
  assert.deepEqual([r.settings.photo.protocol, r.settings.photo.storage, r.settings.photo.quality, r.settings.idleFlushMs], ['2', '!', 65, 140])
  r = parseHwSettings(v1({ protocol: '0', storage: '' })) // chosen in the Lab: kept
  assert.deepEqual([r.settings.photo.protocol, r.settings.photo.storage, r.migrated], ['0', '', true])
  r = parseHwSettings(v1({ protocol: '', storage: '.' }, { version: 2 })) // chosen after the update: kept
  assert.deepEqual([r.settings.photo.protocol, r.settings.photo.storage, r.migrated], ['', '.', false])
  r = parseHwSettings(null)
  assert.deepEqual([r.settings.photo.protocol, r.settings.photo.storage, r.settings.photo.immediateTimeoutMs, r.migrated], ['2', '!', 10000, false])
  assert.equal(parseHwSettings('{not json').settings.photo.storage, '!')
})

test('device: capturePhoto end to end (in-stand sensor off and restored, prefix/storage options)', async () => {
  let fake = await connect({ chunkSize: 64 })
  await hwMod.readSettings(['TRGSSW'])
  const p = hwMod.capturePhoto({ waitForTrigger: false, size: 'half', quality: 50, sharpen: true })
  const res = await p
  const bodies = fake.commands.map((c) => c.body + c.storage)
  const i = bodies.indexOf('IMGSNP1P0T1L1B;IMGSHP6F50J2S14E2P!')
  assert.ok(i > 0, bodies.join(' | '))
  assert.equal(bodies[i - 1], 'TRGSSW0!')
  assert.equal(bodies[i + 1], 'TRGSSW1!')
  assert.equal(fake.active.get('TRGSSW'), '1')
  assert.equal(res.format, 'jpeg')
  assert.equal(res.width, 16)
  assert.equal(res.height, 12)
  assert.equal(res.bytes, JPEG.length)
  assert.deepEqual([...res.image], [...JPEG])
  assert.ok(res.blob && res.blob.type === 'image/jpeg' && res.blob.size === JPEG.length)
  assert.match(res.rawHead, /^49 4D 47 53 4E 50/)
  assert.ok(res.rawTail.length > 0)
  assert.equal(hw.photo.capturing, false)

  // wait for trigger; without prefix and storage (Lab options); sensor already off -> no change
  fake = await connect({ echoPrefix: true, trailer: '\r\n' })
  fake.active.set('TRGSSW', '0')
  const scans = captureScans()
  const q = hwMod.capturePhoto({ waitForTrigger: true, prefix: false, storage: '', timeoutMs: 3000 })
  await sleep(60)
  assert.equal(hw.photo.capturing, true)
  assert.equal(hw.photo.waiting, true)
  const tx = fake.writes.map(str)
  assert.ok(tx.includes('IMGSNP1P1T1L1B;IMGSHP6F80J2P'), tx.join(' | '))
  assert.ok(!fake.commands.some((c) => c.body.startsWith('TRGSSW0')))
  fake.pullTrigger()
  const r2 = await q
  scans.off()
  assert.equal(r2.format, 'jpeg')
  assert.deepEqual(scans.got, [], 'picture bytes never become scans')
})

test('device: capturePhoto errors - refused, timeout, cancel, disconnect mid-capture', async () => {
  let fake = await connect({ photoRefuse: true })
  fake.active.set('TRGSSW', '0')
  await assert.rejects(hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 3000 }), (e) => e.code === 'refused' && /refused/.test(e.message))

  fake = await connect()
  fake.active.set('TRGSSW', '0')
  await assert.rejects(hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 400 }), (e) => e.code === 'timeout' && e.message === 'No picture received')

  fake = await connect()
  fake.active.set('TRGSSW', '0')
  const c = hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
  await sleep(50)
  hwMod.cancelCapture()
  const rc = await c
  assert.equal(rc.cancelled, true)
  assert.equal(hw.photo.capturing, false)
  const scans = captureScans()
  fake.pullTrigger() // the picture arrives after the cancel
  await sleep(100)
  fake.scan('AFTER-CANCEL')
  await sleep(600)
  scans.off()
  assert.deepEqual(scans.got, ['AFTER-CANCEL'])

  fake = await connect()
  fake.active.set('TRGSSW', '0')
  const d = hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
  await sleep(50)
  fake.connected = false
  hwMod.handleDisconnected()
  await assert.rejects(d, (e) => e.code === 'disconnected')
  assert.equal(hw.status, 'disconnected')
})

test('device: disconnect mid-command resolves "disconnected"', async () => {
  const fake = await connect({ silent: true })
  const p = hwMod.command('BEPLVL?', { storage: '!', timeoutMs: 5000 })
  const q = hwMod.readSettings(['BEPLVL', 'BEPRPT', 'BEPFQ1'])
  await sleep(20)
  fake.connected = false
  hwMod.handleDisconnected()
  const r = await p
  assert.equal(r.status, 'disconnected')
  assert.deepEqual(await q, {})
  assert.equal(hw.status, 'disconnected')
  assert.deepEqual(hw.values, {})
  assert.equal(hw.busy, false)
  assert.equal((await hwMod.command('BEPLVL?')).status, 'disconnected')
})

test('device: settingsDump parses the whole table; clearLog', async () => {
  const fake = await connect()
  fake.o.chunkSize = 9
  const d = await hwMod.settingsDump()
  assert.equal(fake.commands.at(-1).body + fake.commands.at(-1).storage, '?.')
  assert.equal(d.status, 'ack')
  assert.ok(d.lines.includes('BEPLVL=3') && d.lines.includes('BELBEP=0') && d.lines.includes('TRGSSW=1'), d.text)
  assert.ok(hw.log.length > 0)
  hwMod.clearLog()
  assert.equal(hw.log.length, 0)
})

test('device: REVINF text kind, revinf() identity and caps per scanner', async () => {
  const fake = await connect({ echoPrefix: true, chunkSize: 5 })
  const r = await hwMod.command('REVINF', { kind: 'text', timeoutMs: 2000 })
  assert.equal(r.status, 'ack')
  assert.ok(r.text.includes('Serial Number: 24123B4567'))
  assert.ok(!/REVINF/.test(r.text), r.text)
  const id = await hwMod.revinf()
  assert.equal(id.serialNumber, '24123B4567')
  hwMod.setCaps({ bel: true })
  const all = JSON.parse(localStorage.getItem('qims.honeywell.caps'))
  assert.equal(all['24123B4567'].bel, true)
  assert.equal(fake.commands.at(-1).body, 'REVINF')
})

test('feedback: ui.feedback routes to BEL in scanner/both modes, computer otherwise', async () => {
  const fake = await connect()
  fake.active.set('BELBEP', '1')
  // Beep on BEL not read yet: the scanner gets the BELs and the computer plays as well (one of them is heard)
  hwSettings.feedback.mode = 'scanner'
  hwSettings.feedback.gapMs = 5
  assert.equal(hw.values.BELBEP, undefined)
  assert.deepEqual(hwMod.routeFeedback('ok'), { computer: true }, 'BELBEP unknown: the computer plays too')
  await sleep(30)
  assert.equal(fake.belCount(), 1)
  await hwMod.readSettings(['BELBEP'])
  assert.equal(hw.values.BELBEP, '1')
  fake.writes.length = 0
  fake.events.length = 0
  hwSettings.feedback.patterns = { ok: 1, warn: 2, error: 3, read: 0 }
  hwMod.installScannerFeedback()
  hwSettings.feedback.mode = 'computer'
  assert.deepEqual(hwMod.routeFeedback('ok'), { computer: true })
  ui.feedback.ok()
  await sleep(30)
  assert.equal(fake.belCount(), 0)
  hwSettings.feedback.mode = 'scanner'
  assert.deepEqual(hwMod.routeFeedback('read'), { computer: false }, 'read pattern 0: no BEL, no computer tone')
  assert.deepEqual(hwMod.routeFeedback('read', 'serial'), { computer: false }, 'the scanner itself read it')
  for (const src of ['camera', 'keyboard', 'manual']) assert.deepEqual(hwMod.routeFeedback('read', src), { computer: true }, `${src}: the computer confirms the read`)
  hwSettings.feedback.patterns.read = 1
  assert.deepEqual(hwMod.routeFeedback('read', 'camera'), { computer: true })
  await sleep(20)
  assert.equal(fake.belCount(), 0, 'no BEL for a camera read')
  hwSettings.feedback.patterns.read = 0
  // Beep on BEL known to be off: the computer only, no BEL
  hw.values.BELBEP = '0'
  assert.deepEqual(hwMod.routeFeedback('error'), { computer: true })
  await sleep(40)
  assert.equal(fake.belCount(), 0)
  hw.values.BELBEP = '1'
  ui.feedback.error()
  await sleep(60)
  assert.equal(fake.belCount(), 3)
  hwSettings.feedback.mode = 'both'
  assert.deepEqual(hwMod.routeFeedback('warn'), { computer: true })
  await sleep(40)
  assert.equal(fake.belCount(), 5)
  assert.equal(await hwMod.testScannerFeedback('ok'), true)
  assert.equal(fake.belCount(), 6)
  // not ready -> computer only, no BEL
  hw.status = 'no-reply'
  assert.deepEqual(hwMod.routeFeedback('error'), { computer: true })
  hw.status = 'ready'
  // enabling a scanner mode turns Beep on BEL on (saved)
  fake.active.set('BELBEP', '0')
  hw.values.BELBEP = '0'
  const r = await hwMod.setFeedbackMode('scanner')
  assert.equal(r.status, 'ack')
  assert.equal(fake.saved.get('BELBEP'), '1')
  assert.equal(await hwMod.setFeedbackMode('scanner'), null, 'already on: nothing sent')
  hwSettings.feedback.mode = 'computer'
  ui.setSoundRouter(null)
})

test('feedback: every read sound of a page is given the source of the scan it confirms', () => {
  // Without a source the sound router takes the read for the COM scanner's, which beeps itself: in the scanner modes a
  // code from a keyboard-mode scanner, the camera or typed in would then get no read sound at all.
  const root = new URL('../src/', import.meta.url)
  const files = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = new URL(e.name + (e.isDirectory() ? '/' : ''), dir)
      if (e.isDirectory()) walk(f)
      else if (/\.(vue|js)$/.test(e.name)) files.push(f)
    }
  }
  walk(root)
  const bare = []
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/feedback\.read\(\s*\)/.test(line)) bare.push(`${f.pathname.split('/src/').pop()}:${i + 1}`)
    })
  }
  assert.ok(files.length > 50, 'the app sources were found')
  assert.deepEqual(bare, [], 'feedback.read() without the source of the scan')
  // the scan field says where its code came from, and the workflow runners hand that on
  const field = readFileSync(new URL('components/ScanField.vue', root), 'utf8')
  for (const src of ["'keyboard'", "'camera'", 'source']) assert.ok(field.includes(`emit('scan', scanned, ${src})`) || field.includes(`emit('scan', value, ${src})`), `ScanField: ${src}`)
  for (const name of ['AdjustRunner', 'AuditRunner', 'MoveRunner', 'TransitionRunner', 'ReceiveRunner']) {
    const code = readFileSync(new URL(`views/workflows/${name}.vue`, root), 'utf8')
    assert.match(code, /async function onScanned\(\{ value, source = 'manual' \}\)/, name)
    if (/function typed\(/.test(code)) assert.match(code, /function typed\(v, source = 'manual'\) \{\n  if \(v\.trim\(\)\) onScanned\(\{ value: v\.trim\(\), source \}\)/, name)
  }
})

test('feedback: the help of "Scanner beeps from QuickIMS" names every code that keeps the computer read sound, as the docs do', () => {
  // In the scanner modes the computer still plays the read sound of a code that did not come from the COM scanner
  // (routeFeedback). The help under "Play confirmations on" once named only the camera.
  const vue = readFileSync(new URL('../src/components/scanner/ScannerConfirm.vue', import.meta.url), 'utf8')
  const help = /\n\s+scanner:\s*'([^']+)'/.exec(vue)?.[1]
  assert.ok(help, 'the help of the scanner mode')
  const docs = readFileSync(new URL('../../docs/scanners.md', import.meta.url), 'utf8')
  const section = docs.slice(docs.indexOf('### QuickIMS confirmations on the scanner'), docs.indexOf('### Scanning')).replace(/\s+/g, ' ')
  assert.ok(section.length > 500, 'the docs section')
  const named = { camera: 'the camera', keyboard: 'a keyboard-mode scanner', manual: 'typed into a scan field' } // scan bus sources
  const mode = hwSettings.feedback.mode
  hwSettings.feedback.mode = 'scanner'
  try {
    for (const [source, words] of Object.entries(named)) {
      assert.deepEqual(hwMod.routeFeedback('read', source), { computer: true }, `${source}: the computer plays the read sound`)
      assert.ok(help.includes(words), `the help names ${words}`)
      assert.ok(section.includes(words), `the docs name ${words}`)
    }
    assert.deepEqual(hwMod.routeFeedback('read', 'serial'), { computer: false }, 'the COM scanner beeps itself')
  } finally {
    hwSettings.feedback.mode = mode
  }
  assert.match(help, /except for the read sound of a code from anywhere but the COM scanner: .* \(also in workflows and under This device\)\./)
  assert.match(section, /also in workflows and under \*This device\*/)
  assert.doesNotMatch(help, /read sound of the camera\./, 'not the camera alone')
})

test('feedback: "Already scanned" (double) is a routed kind - 4 BEL 50 ms apart in the scanner modes, the computer otherwise', async () => {
  assert.deepEqual(hwMod.FEEDBACK_KINDS, ['ok', 'warn', 'error', 'read', 'double'])
  assert.deepEqual(hwMod.HW_DEFAULTS.feedback.patterns, { ok: 1, warn: 2, error: 3, read: 0, double: 4 })
  assert.deepEqual(hwMod.HW_DEFAULTS.feedback.gapsMs, { double: 50 })
  const fake = await connect()
  fake.active.set('BELBEP', '1')
  await hwMod.readSettings(['BELBEP'])
  const times = []
  const write = fake.transport.write
  fake.transport.write = async (bytes) => {
    if (bytes.length === 1 && bytes[0] === BEL) times.push(Date.now())
    return write(bytes)
  }
  const saved = JSON.parse(JSON.stringify(hwSettings.feedback))
  hwSettings.feedback.patterns = { ok: 1, warn: 2, error: 3, read: 0, double: 4 }
  hwSettings.feedback.gapsMs = { double: 50 }
  hwSettings.feedback.gapMs = 150
  hwSettings.feedback.mode = 'computer'
  assert.deepEqual(hwMod.routeFeedback('double', 'serial'), { computer: true }, 'computer mode: the computer plays it')
  await sleep(320)
  assert.equal(fake.belCount(), 0)
  hwSettings.feedback.mode = 'scanner'
  for (const source of ['serial', 'keyboard', 'camera', 'manual', '']) {
    assert.deepEqual(hwMod.routeFeedback('double', source), { computer: false }, `${source || 'no source'}: routed to the scanner like ok/warn/error`)
    await until(() => fake.belCount() === 4, 2000, '4 BEL beeps')
    await sleep(60)
    assert.equal(fake.belCount(), 4, `${source}: exactly 4`)
    const gaps = times.slice(1).map((t, i) => t - times[i])
    assert.ok(gaps.every((g) => g >= 40 && g < 140), `${source}: the double pattern's own pause of 50 ms, not the shared 150 ms (${gaps})`)
    fake.events.length = 0
    times.length = 0
    await sleep(320) // the next pattern waits 2 x the shared pause anyway
  }
  // the shared pause when the event's own is 0; the test button uses the event's own pause too
  hwSettings.feedback.gapsMs.double = 0
  assert.equal(hwMod.feedbackGap('double'), 150)
  hwSettings.feedback.gapsMs.double = 50
  assert.equal(await hwMod.testScannerFeedback('double'), true)
  assert.equal(fake.belCount(), 4)
  const gaps = times.slice(1).map((t, i) => t - times[i])
  assert.ok(gaps.every((g) => g >= 40 && g < 140), `test button: ${gaps}`)
  // both: the scanner beeps and the computer plays
  hwSettings.feedback.mode = 'both'
  assert.deepEqual(hwMod.routeFeedback('double'), { computer: true })
  await sleep(400)
  Object.assign(hwSettings.feedback, saved)
  fake.transport.write = write
})

test('settings: merge() fills the double pattern and its pause into feedback settings stored before them', () => {
  const { parseHwSettings } = hwMod
  // stored by the version before (no double, no gapsMs): every stored value stays, the new ones get their defaults
  let r = parseHwSettings(JSON.stringify({ version: 2, feedback: { mode: 'scanner', patterns: { ok: 2, warn: 1, error: 3, read: 1 }, gapMs: 120 } }))
  assert.equal(r.migrated, false, 'no migration needed: the version stays 2')
  assert.deepEqual(r.settings.feedback, { mode: 'scanner', patterns: { ok: 2, warn: 1, error: 3, read: 1, double: 4 }, gapMs: 120, gapsMs: { double: 50 } })
  assert.equal(r.settings.version, 2)
  // version 1 (no version field): migrated as before, and filled
  r = parseHwSettings(JSON.stringify({ feedback: { mode: 'both' } }))
  assert.deepEqual([r.migrated, r.settings.version], [true, 2])
  assert.deepEqual(r.settings.feedback.patterns, { ok: 1, warn: 2, error: 3, read: 0, double: 4 })
  assert.deepEqual(r.settings.feedback.gapsMs, { double: 50 })
  // chosen values are kept; wrong types fall back to the defaults
  r = parseHwSettings(JSON.stringify({ version: 2, feedback: { patterns: { double: 2 }, gapsMs: { double: 0 } } }))
  assert.equal(r.settings.feedback.patterns.double, 2)
  assert.equal(r.settings.feedback.gapsMs.double, 0, '0 = the shared pause, kept')
  r = parseHwSettings(JSON.stringify({ version: 2, feedback: { patterns: { double: 'four' }, gapsMs: 'fast' } }))
  assert.equal(r.settings.feedback.patterns.double, 4)
  assert.deepEqual(r.settings.feedback.gapsMs, { double: 50 })
  assert.equal(hwMod.HW_SETTINGS_VERSION, 2, 'the settings version stays 2')
  // the live settings of this run were loaded through the same merge
  assert.equal(typeof hwSettings.feedback.gapsMs, 'object')
})

test('lab: beginSoundTest applies temporarily and restores once', async () => {
  const fake = await connect()
  await hwMod.readSettings(hwMod.keysIn('sound'))
  const t = await hwMod.beginSoundTest({ BEPFQ1: '4200', BEPBIP: '1', BEPRPT: '2' })
  assert.equal(t.result.status, 'ack')
  assert.equal(fake.commands.at(-1).body + fake.commands.at(-1).storage, 'BEPFQ14200,BIP1,RPT2!')
  assert.equal(fake.active.get('BEPFQ1'), '4200')
  assert.equal(fake.saved.get('BEPFQ1'), '2700')
  const n = fake.commands.length
  await Promise.all([t.restore(), t.restore()])
  await t.restore()
  assert.equal(fake.commands.length, n + 1, 'restore is idempotent')
  assert.equal(fake.commands.at(-1).body + fake.commands.at(-1).storage, 'BEPFQ12700,BIP0,RPT1!')
  assert.equal(fake.active.get('BEPRPT'), '1')
})

test('lab: beginErrorToneTest sets DFM_EN2! and restores (also automatically)', async () => {
  const fake = await connect()
  fake.active.set('DFM_EN', '3')
  const t = await hwMod.beginErrorToneTest()
  assert.equal(t.previous, '3')
  assert.equal(fake.active.get('DFM_EN'), '2')
  assert.equal(fake.saved.get('DFM_EN'), '1', 'never saved')
  await t.restore()
  assert.equal(fake.active.get('DFM_EN'), '3')
  const auto = await hwMod.beginErrorToneTest({ autoRestoreMs: 50 })
  assert.equal(fake.active.get('DFM_EN'), '2')
  await sleep(150)
  assert.equal(fake.active.get('DFM_EN'), '3')
  await auto.restore()
  const silent = await connect({ silent: true })
  await assert.rejects(hwMod.beginErrorToneTest(), /Could not read/)
  assert.ok(!silent.commands.some((c) => c.body.startsWith('DFM_EN2')))
})

test('device: a restore the scanner does not confirm waits, is reported and sent again (busy while a photo waits)', async () => {
  const fake = await connect({ busyWhileArmed: true })
  await hwMod.readSettings(['TRGSSW'])
  const t0 = ui.toasts.length
  const c = hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
  await until(() => fake.waitingPhoto, 2000, 'the photo to wait for its trigger')
  hwMod.cancelCapture()
  assert.equal((await c).cancelled, true)
  assert.equal(fake.active.get('TRGSSW'), '0', 'the scanner was busy: the sensor is still off')
  assert.deepEqual(Object.keys(hw.restores), ['TRGSSW'])
  assert.deepEqual([hw.restores.TRGSSW.value, hw.restores.TRGSSW.test], ['1', '0'])
  assert.equal(hw.values.TRGSSW, undefined, 'what the scanner uses is not known any more')
  assert.ok(JSON.parse(localStorage.getItem('qims.honeywell.restores')).TRGSSW, 'kept in this browser')
  assert.ok(ui.toasts.slice(t0).some((t) => t.kind === 'err' && /in-stand sensor may still be off/.test(t.message)), 'reported')
  // the trigger is pulled: the late picture is dropped, then QuickIMS sends the restore again
  const scans = captureScans()
  fake.pullTrigger()
  await until(() => !Object.keys(hw.restores).length, 3000, 'the restore to be confirmed')
  scans.off()
  assert.deepEqual(scans.got, [], 'the late picture is not a scan')
  assert.equal(fake.active.get('TRGSSW'), '1')
  assert.equal(hw.values.TRGSSW, '1')
  assert.equal(localStorage.getItem('qims.honeywell.restores'), null)
  assert.ok(ui.toasts.slice(t0).some((t) => t.kind === 'ok' && /in-stand sensor is on again/.test(t.message)))
  // the next photo after a restore that never came: the sensor is still off, and is put back after this photo
  const f2 = await connect({ busyWhileArmed: true })
  await hwMod.readSettings(['TRGSSW'])
  const c2 = hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 300 })
  await assert.rejects(c2, (e) => e.code === 'timeout')
  assert.ok(hw.restores.TRGSSW)
  f2.o.busyWhileArmed = false // say the scanner gave up waiting: commands work again, the sensor is still off
  f2.waitingPhoto = null
  f2.queued.length = 0
  const p3 = hwMod.capturePhoto({ waitForTrigger: false })
  assert.equal((await p3).format, 'jpeg')
  const bodies = f2.commands.map((x) => x.body + x.storage)
  assert.ok(!bodies.slice(-3).includes('TRGSSW0!'), 'already off: not turned off again')
  assert.equal(bodies.at(-1), 'TRGSSW1!', 'and turned back on after this photo')
  assert.equal(f2.active.get('TRGSSW'), '1')
  assert.deepEqual(Object.keys(hw.restores), [])
})

test('device: at the next connection a pending restore is checked first (power-off ends temporary values)', async () => {
  for (const [active, saved, sent] of [['0', '1', true], ['1', '1', false], ['0', '0', false]]) {
    const fake = await connect()
    hwMod.handleDisconnected()
    hw.restores.TRGSSW = { value: '1', test: '0', what: 'the in-stand sensor', problem: 'x', done: 'y', serialNumber: '', at: '' }
    fake.active.set('TRGSSW', active)
    fake.saved.set('TRGSSW', saved)
    fake.commands.length = 0
    hwMod.attachTransport(fake.transport)
    await hwMod.handleConnected()
    const bodies = fake.commands.map((x) => x.body + x.storage)
    assert.equal(bodies.includes('TRGSSW1!'), sent, `active ${active}, saved ${saved}: ${bodies.join(' | ')}`)
    assert.equal(bodies[1], 'TRGSSW?!', 'the active value is read first')
    assert.deepEqual(Object.keys(hw.restores), [], 'nothing left to put back')
    assert.equal(fake.active.get('TRGSSW'), sent ? '1' : active)
  }
})

test('lab: an error-sound test the scanner does not end is retried until it does, and says so', async () => {
  const fake = await connect()
  const t = await hwMod.beginErrorToneTest()
  assert.equal(fake.active.get('DFM_EN'), '2')
  fake.o.silent = true // the scanner stops answering
  const r = await t.restore()
  assert.equal(r.status, 'timeout')
  assert.equal(t.state, 'failed', 'not "ended": the scanner did not confirm it')
  assert.equal(hw.restores.DFM_EN.value, '1')
  assert.equal(fake.active.get('DFM_EN'), '2', 'still rejecting scans')
  // a new test meanwhile: it knows the value from before the first one, and takes the restore over
  fake.o.silent = false
  const t2 = await hwMod.beginErrorToneTest()
  assert.equal(t2.previous, '1')
  assert.deepEqual(Object.keys(hw.restores), [], 'the new test puts it back itself')
  await sleep(2300) // the first test's retry time: it must not end the new test
  assert.equal(fake.active.get('DFM_EN'), '2')
  fake.o.silent = true
  assert.equal((await t2.restore()).status, 'timeout')
  fake.o.silent = false
  await until(() => !hw.restores.DFM_EN, 4000, 'the retry after 2 s')
  assert.equal(fake.active.get('DFM_EN'), '1')
  const n = fake.commands.length
  assert.equal((await t2.restore()).status, 'ack', 'restore() now reports the background success')
  assert.equal(t2.state, 'restored')
  assert.equal(fake.commands.length, n, 'without sending anything again')
})

test('lab: the console asks before every interface-changing or reset command of the guide (p. 244), not before queries', () => {
  const ask = ['PAP_AT', 'PAPLTD', 'PAP232', 'PAPSPH', 'PAPSPT', 'PAP124', 'PAP125', 'PAP131', 'PAPRBY', 'PAPGLB', 'PAPBIO', 'PAPMAG',
    'PAPWNX', 'PAPBTL', 'PAPWMA', 'TRMUSB134', 'TRMUSB124', 'PAPDFT', 'PAPDFT&', 'DEFALT', 'DEFOVR', 'USBSPD1', 'HSTACK1', 'USBACK1',
    'pap_at', 'BEPLVL2;PAP124', 'PAPHHF,124', 'BEPLVL2;DEFALT']
  for (const body of ask) assert.ok(hwMod.consoleDanger(body), `${body} asks first`)
  assert.equal(hwMod.consoleDanger('PAPHHF,124').item, 'PAP124', 'the second item of a tag is checked with its tag')
  assert.match(hwMod.consoleDanger('PAPDFT&').why, /defaults/)
  // DEFOVR removes the custom defaults; only with DEFALT after it does the scanner go back to the factory defaults (p. 238)
  assert.match(hwMod.consoleDanger('DEFOVR').why, /^removes the custom defaults - the first step of the factory reset.*does not say what it changes on its own/)
  assert.doesNotMatch(hwMod.consoleDanger('DEFOVR').why, /returns to keyboard mode/)
  assert.match(hwMod.consoleDanger('DEFALT').why, /^activates the defaults: the custom defaults, or the factory defaults where there are none/)
  assert.match(hwMod.consoleDanger('PAP_AT').why, /interface/)
  const quiet = ['PAPHHF', 'PAPHHS', 'PAPTPR', 'PAPSPN', 'PAPSPE', 'PAP?', 'PAP>', 'PAP124?', 'DEFALT?', 'TRMUSB130', 'TRMUSB?', 'USBACK0', 'USBSPD0',
    'BEPLVL2', 'BEP?', 'REVINF', 'HSTACK?', '?']
  for (const body of quiet) assert.equal(hwMod.consoleDanger(body), null, `${body} is sent without asking`)
})

test('device: console commands keep the shown values current; readTriggerMode sends ">" alone', async () => {
  let fake = await connect()
  await hwMod.readSettings(['BELBEP', 'BEPLVL'])
  await hwMod.readSettings(['BEPLVL'], { table: 'saved' })
  let r = await hwMod.consoleCommand('BELBEP0', { storage: '.' })
  assert.equal(r.status, 'ack')
  assert.deepEqual([hw.values.BELBEP, hw.saved.BELBEP], ['0', '0'], 'a saved write is read back from both tables')
  r = await hwMod.consoleCommand('BEPLVL1', { storage: '!' })
  assert.deepEqual([hw.values.BEPLVL, hw.saved.BEPLVL], ['1', '3'], 'a temporary write changes only the active value')
  fake.active.set('BEPBIP', '1')
  await hwMod.consoleCommand('BEP?', { storage: '!' })
  assert.equal(hw.values.BEPBIP, '1', 'what a query returned is kept')
  await hwMod.consoleCommand('BEPLVL^', { storage: '!' })
  assert.equal(hw.values.BEPLVL, '1', 'a default query changes nothing')
  await hwMod.consoleCommand('BEPLVL*', { storage: '!' })
  assert.equal(hw.values.BEPLVL, '1', 'a range query changes nothing')
  await hwMod.consoleCommand('PAPHHS', { storage: '.' })
  assert.equal(hw.lastTriggerMode, 'PAPHHS')
  // with Beep on BEL now off, a confirmation goes to the computer, not to a silent scanner
  hwSettings.feedback.mode = 'scanner'
  assert.deepEqual(hwMod.routeFeedback('ok'), { computer: true })
  hwSettings.feedback.mode = 'computer'
  // the '>' query: alone, then a normal query checks that commands work
  fake.commands.length = 0
  let q = await hwMod.readTriggerMode()
  assert.deepEqual(fake.commands.map((c) => c.body + c.storage), ['PAP>!', 'BEPLVL?!'])
  assert.deepEqual([q.status, q.mode, q.after], ['enq', null, 'ack'])
  fake = await connect({ papReply: 'PAPHHS' })
  q = await hwMod.readTriggerMode()
  assert.deepEqual([q.status, q.mode, q.after], ['ack', 'PAPHHS', 'ack'])
  const res = await hwMod.runProbe('triggerQuery')
  assert.equal(res.status, 'ok')
  assert.match(res.summary, /reports PAPHHS \(Manual trigger – Enhanced\)/)
  assert.equal(hw.caps.triggerQuery.mode, 'PAPHHS')
  assert.ok(!(await hwMod.runAutoProbes()).some((x) => x.id === 'triggerQuery'), 'not part of the automatic tests')
})

test('lab: probes with scripted answers, report', async () => {
  const fake = await connect({ trailer: '\r\n' })
  fake.active.set('TRGSSW', '0')
  const answers = []
  const ask = async (question, choices) => {
    answers.push(question)
    assert.ok(choices.some((c) => c.value === 'yes'))
    return 'yes'
  }
  let r = await hwMod.runProbe('commands', ask)
  assert.equal(r.status, 'ok')
  assert.equal(hw.caps.replyTrailer, 'CRLF')
  assert.equal(hw.caps.replyPrefix, false)
  r = await hwMod.runProbe('identity', ask)
  assert.equal(r.status, 'ok')
  assert.match(r.summary, /24123B4567/)
  r = await hwMod.runProbe('customPitch', ask)
  assert.equal(hw.caps.customPitch, true)
  assert.equal(hw.caps.pitchRange, '400-9000')
  assert.equal(fake.active.get('BEPFQ1'), '2700', 'pitch restored')
  assert.equal(fake.active.get('BEPFQ2'), '250')
  r = await hwMod.runProbe('hostAck', ask)
  assert.equal(hw.caps.hostAck, 'absent')
  r = await hwMod.runProbe('bel', ask)
  assert.equal(r.status, 'ok')
  assert.equal(hw.caps.bel, true)
  assert.equal(hw.caps.belLikeGoodRead, true)
  assert.equal(fake.belCount(), 1)
  assert.equal(fake.active.get('BELBEP'), '0', 'Beep on BEL restored')
  r = await hwMod.runProbe('belBeepOff', ask)
  assert.equal(hw.caps.belWithGoodReadOff, true)
  assert.equal(fake.active.get('BEPBEP'), '1')
  r = await hwMod.runProbe('menuSound', ask)
  assert.equal(hw.caps.menuSoundOnCommand, 'temporary')
  r = await hwMod.runProbe('errorTone', ask)
  assert.equal(hw.caps.errorToneTest, true)
  assert.equal(fake.active.get('DFM_EN'), '1', 'data formatter restored')
  r = await hwMod.runProbe('photo', ask)
  assert.equal(r.status, 'ok', r.summary)
  assert.equal(hw.caps.photo.format, 'jpeg')
  assert.equal(hw.caps.photo.width, 16)
  r = await hwMod.runProbe('trigger', ask)
  assert.equal(hw.caps.trigger, true)
  assert.ok(fake.events.some((e) => e.type === 'trigger-on') && fake.events.some((e) => e.type === 'trigger-off'))
  assert.equal(hwMod.labState.running, null)
  assert.equal(hwMod.labState.results.bel.status, 'ok')
  await assert.rejects(hwMod.runProbe('nope', ask), /Unknown test/)
  // "no" path: custom pitch refused
  fake.o.customPitch = false
  await hwMod.runProbe('customPitch', ask)
  assert.equal(hw.caps.customPitch, false)
  assert.equal(hw.caps.pitchRange, '1600|2700|4200')
  const report = hwMod.buildReport()
  for (const part of ['Xenon Ultra 1960g', '24123B4567', 'after the reply: CRLF', 'Beep on BEL: ok', 'Last 40 log lines:']) assert.ok(report.includes(part), part)
  const auto = await hwMod.runAutoProbes()
  assert.deepEqual(auto.map((x) => x.id), ['commands', 'identity', 'customPitch', 'hostAck', 'photo'])
})

// =================================================================================================
// Optional: device.js against the independent simulator (e2e/honeywell-sim.js, written from the
// same User Guide by someone else). Skipped when the file is missing or does not load, or with
// HONEYWELL_SIM=0. Each framing variant runs the whole device API once.
// =================================================================================================
let Sim = null
if (process.env.HONEYWELL_SIM !== '0') {
  try {
    const { readFileSync, existsSync } = await import('node:fs')
    const vm = await import('node:vm')
    const file = new URL('../e2e/honeywell-sim.js', import.meta.url)
    if (existsSync(file)) {
      vm.runInThisContext(readFileSync(file, 'utf8'), { filename: 'honeywell-sim.js' })
      Sim = globalThis.QimsHoneywellSim || null
    }
  } catch (e) {
    console.log(`(simulator section skipped: ${e.message})`)
  }
}
const SIM_VARIANTS = [
  {},
  { echoPrefix: true, trailer: '\r\n', chunkSize: 1, imageFraming: 'syn-fe-len' },
  { echoStorage: false, itemSeparator: '\r\n', trailer: '\r' },
  { imageFraming: 'echo-first', chunkSize: 7, chunkGapMs: 1 },
  { echoPrefix: true, echoStorage: false, chunkSize: 3 },
]
async function simRig(opts) {
  hwMod.handleDisconnected()
  const sim = Sim.createScanner({ latencyMs: 1, ...opts })
  sim.onData((chunk) => hwMod.receiveBytes(chunk))
  hwMod.attachTransport({ write: async (b) => sim.feed(b), connected: () => true })
  hwSettings.autoHello = true
  hwSettings.commandTimeoutMs = 800
  await hwMod.handleConnected()
  return sim
}
for (const variant of Sim ? SIM_VARIANTS : []) {
  test(`simulator ${JSON.stringify(variant)}: whole device API`, async () => {
    const sim = await simRig(variant)
    const scans = captureScans()
    try {
      assert.equal(hw.status, 'ready')
      assert.ok(hw.identity?.serialNumber, 'identity from REVINF')
      for (const k of keysIn('sound')) assert.ok(hw.values[k] !== undefined, `sound value ${k}`)
      const keys = [...keysIn('scanning'), ...keysIn('codes'), ...keysIn('maintenance')]
      const all = await hwMod.readSettings(keys)
      assert.deepEqual(keys.filter((k) => all[k] === undefined), [], 'every catalog setting is read')
      let r = await hwMod.applySettings({ BEPLVL: '2', BEPRPT: '2', BELBEP: '1' }, { temporary: true })
      assert.equal(r.status, 'ack')
      assert.equal(sim.settings.get('BEPLVL'), '2')
      assert.notEqual(sim.saved.get('BEPLVL'), '2', 'temporary is not saved')
      r = await hwMod.applySettings({ BEPLVL: '1', MAXENA: '1' })
      assert.equal(r.status, 'ack')
      assert.equal(sim.saved.get('BEPLVL'), '1')
      assert.equal(sim.saved.get('MAXENA'), '1')
      assert.equal((await hwMod.applySettings({ BEPFQ1: '3000' }, { temporary: true })).status, 'ack')
      assert.ok((await hwMod.query('BEPFQ1*'))[0]?.data, 'range query')
      const bels = sim.belCount()
      await hwMod.bel(2, 10)
      await sleep(50)
      assert.equal(sim.belCount() - bels, 2)
      scans.got.length = 0
      sim.scan('ITEM-1')
      const q = hwMod.command('BEPLVL?', { storage: '!' })
      sim.scan('ITEM-2')
      assert.equal((await q).status, 'ack')
      await sleep(200)
      assert.deepEqual(scans.got, ['ITEM-1', 'ITEM-2'], 'scans around a command')
      for (const body of ['VSUFCR', 'PAPHHF', ACTIONS.centeringOn.body, ACTIONS.aimIdOn.body]) assert.equal((await hwMod.runAction(body)).status, 'ack', body)
      scans.got.length = 0
      sim.scan('AIM-TEST')
      await sleep(150)
      assert.match(scans.got[0] || '', /^\]C.AIM-TEST$/, 'AIM ID prefix after PRECA2,BK2995C81')
      assert.equal((await hwMod.runAction(ACTIONS.clearPrefixes.body)).status, 'ack')
      scans.got.length = 0
      sim.queueTriggerScan('TRIGGERED-1')
      await hwMod.trigger(true)
      await sleep(300)
      assert.deepEqual(scans.got, ['TRIGGERED-1'], 'scan started by QuickIMS')
      let p = await hwMod.capturePhoto({ waitForTrigger: false, size: 'half', quality: 50 })
      assert.equal(p.format, 'jpeg')
      assert.ok(p.width > 0 && p.height > 0)
      const waiting = hwMod.capturePhoto({ waitForTrigger: true, timeoutMs: 5000 })
      for (let i = 0; i < 100 && !hw.log.some((l) => l.dir === 'tx' && l.text.includes('IMGSNP1P1T')); i++) await sleep(10)
      await sleep(30)
      sim.pullTrigger()
      p = await waiting
      assert.equal(p.format, 'jpeg')
      assert.equal(sim.settings.get('TRGSSW'), '1', 'in-stand sensor restored')
      const t = await hwMod.beginErrorToneTest()
      scans.got.length = 0
      sim.scan('QIMS-SOUND-TEST')
      await sleep(200)
      await t.restore()
      assert.ok(sim.events.some((e) => e.type === 'error-tone'), 'error tone with DFM_EN2')
      assert.deepEqual(scans.got, [], 'the rejected test code is not sent')
      assert.equal(sim.settings.get('DFM_EN'), '1', 'data formatter restored')
      const dump = await hwMod.settingsDump()
      assert.equal(dump.status, 'ack')
      assert.ok(dump.lines.includes('MAXENA=1') && dump.lines.length > 20, `dump: ${dump.lines.length} lines`)
      const auto = await hwMod.runAutoProbes()
      assert.deepEqual(auto.filter((x) => x.status !== 'ok'), [], 'automatic Lab probes')
      assert.deepEqual(scans.got, [], 'no stray scans from replies or pictures')
    } finally {
      scans.off()
      sim.destroy?.()
    }
  })
}
if (Sim) {
  test('simulator {respond:false}: no-reply, scans still work', async () => {
    const sim = await simRig({ respond: false })
    const scans = captureScans()
    try {
      assert.equal(hw.status, 'no-reply')
      sim.scan('PLAIN-SCAN')
      await sleep(150)
      assert.deepEqual(scans.got, ['PLAIN-SCAN'])
    } finally {
      scans.off()
      sim.destroy?.()
    }
  })
}

if (Sim) {
  test('serial.js over the mock Web Serial port: line splitter, DTR/RTS, Honeywell sink, unplug, auto-reconnect', async () => {
    const serialMod = await import('../src/lib/scanner/serial.js')
    const waitFor = async (cond, ms = 2000) => {
      for (let t = 0; t < ms && !cond(); t += 10) await sleep(10)
      return cond()
    }
    hwMod.handleDisconnected()
    const sim = Sim.installMockSerial({ navigatorObject: globalThis.navigator, latencyMs: 1, granted: true, requireUserGesture: false })
    const scans = captureScans()
    const states = []
    const off = serialMod.onSerialState((s) => states.push(s.connected))
    try {
      serialMod.serial.supported = true // computed when serial.js loaded, before the mock existed
      serialMod.installSerial() // connect/disconnect events (no auto-connect at start: no document here)
      // 1) plain transport: the built-in line splitter turns lines into scans
      assert.equal(await serialMod.connectSerial({ prompt: false }), true)
      assert.equal(serialMod.serial.connected, true)
      assert.equal(await serialMod.connectSerial(), true, 'already connected')
      assert.match(serialMod.serial.info, /^USB 0c2e:[0-9a-f]{4} \(Honeywell\)$/)
      assert.equal(serialMod.serial.usb.vendorId, 0x0c2e)
      assert.ok(sim.events.some((e) => e.type === 'signals' && e.detail.dataTerminalReady && e.detail.requestToSend), 'DTR/RTS set after open')
      sim.scan('PLAIN-1')
      assert.ok(await waitFor(() => scans.got.length === 1))
      assert.deepEqual(scans.got, ['PLAIN-1'])
      await serialMod.writeSerial(menuCommand('BEPLVL?', '!'))
      assert.ok(await waitFor(() => serialMod.serial.rxBytes > 'PLAIN-1\r'.length))
      assert.equal(serialMod.serial.txBytes, 11)
      assert.ok(serialMod.serial.lastRxAt > 0)
      await serialMod.disconnectSerial()
      assert.equal(serialMod.serial.connected, false)
      assert.ok(sim.events.some((e) => e.type === 'port-close'), 'port closed (reader released first)')
      await assert.rejects(serialMod.writeSerial(Uint8Array.of(7)), /Scanner not connected/)
      // 2) the main.js wiring: installHoneywell takes over the byte stream and follows the port
      hwSettings.autoHello = true
      hwSettings.commandTimeoutMs = 800
      hwMod.installHoneywell()
      scans.got.length = 0
      assert.equal(await serialMod.connectSerial({ prompt: false }), true)
      assert.ok(await waitFor(() => hw.status === 'ready' && hw.values.BELBEP !== undefined), `status ${hw.status}`)
      assert.ok(hw.identity?.serialNumber)
      assert.equal((await hwMod.applySettings({ BEPLVL: '2' }, { temporary: true })).status, 'ack')
      assert.equal(sim.settings.get('BEPLVL'), '2')
      sim.scan('VIA-PORT')
      assert.ok(await waitFor(() => scans.got.length === 1))
      assert.deepEqual(scans.got, ['VIA-PORT'])
      // 3) unplugged while a command waits
      sim.setOpt('respond', false)
      const pending = hwMod.command('BEPLVL?', { storage: '!', timeoutMs: 3000 })
      await sleep(20)
      sim.disconnect()
      assert.equal((await pending).status, 'disconnected')
      assert.equal(serialMod.serial.connected, false)
      assert.equal(hw.status, 'disconnected')
      // 4) plugged in again: installSerial reconnects by itself, hello runs again
      sim.setOpt('respond', true)
      sim.reconnect()
      assert.ok(await waitFor(() => hw.status === 'ready' && !!hw.identity), `after reconnect: ${hw.status}`)
      assert.equal(serialMod.serial.connected, true)
      await serialMod.disconnectSerial()
      assert.equal(hw.status, 'disconnected')
      assert.deepEqual(states, [true, false, true, false, true, false])
    } finally {
      off()
      scans.off()
      await serialMod.disconnectSerial()
      sim.uninstall()
      serialMod.serial.supported = false
    }
  })
}

// ---- run --------------------------------------------------------------------------------------
let failedCount = 0
const started = Date.now()
for (const t of tests) {
  try {
    await t.fn()
    console.log(`ok   ${t.name}`)
  } catch (e) {
    failedCount++
    console.log(`FAIL ${t.name}\n     ${e?.stack || e}`)
  }
}
hwMod.handleDisconnected()
console.log(`\nhoneywell tests: ${tests.length}, failures: ${failedCount} (${Date.now() - started} ms)`)
process.exit(failedCount ? 1 : 0)
