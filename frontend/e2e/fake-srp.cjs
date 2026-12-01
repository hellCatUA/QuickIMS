// A fake BIXOLON SRP-S300 for the E2E tests: a Node TCP server on raw port 9100 semantics that answers DLE EOT n
// (real-time status, one byte) and GS I n (0x5F + text + NUL) like the printer, records every connection and
// decodes the ESC/POS bytes QuickIMS sends: ESC @, GS a 0, GS v 0 raster images with their header and exact data
// length, GS V 65 n (partial cut), BS V 66 n (full cut), ESC J n (feed) - BIXOLON Command Manual V1.02 p.13-15,
// 31, 35, 99-100, 102, 105, 115-116, 120-121. Extracted from e2e/printer.cjs, which keeps its own copy.
//
//   const { FakeSRP, labelsOf, checkLabels } = require('./fake-srp.cjs')
//   const fake = new FakeSRP({ port: 8891 })          // host 127.0.0.1; the QuickIMS server connects to it
//   await fake.listen()
//   const mark = fake.seq                              // connections so far
//   ... print from the app to an escpos_tcp printer at 127.0.0.1:8891 ...
//   const job = await fake.onePrint(mark, 'batch')    // exactly one print job after mark
//   checkLabels(job, { count: 2, rows: 160, window: [160, 415] })  // 2 labels of 20 mm, ink inside 256 dots
//   await fake.close()
//
// A label is one GS v 0 image (with "One strip, cut after the last label" a label and its gap are one image).
// Every image is a whole print line (72 bytes = 576 dots on the SRP-S300): the label sits in the printable
// window (256 dots at offset 160 for the 40 mm roll), so its width shows as the printed dots' extent, which
// labelsOf() reports as ink {x0, x1, count}.
//
// Run it alone for a self-test: node e2e/fake-srp.cjs
const net = require('net')

const MODEL = 'SRP-S300'
const FIRMWARE = 'V02.00 E2E'

/** Length of the command at buf[i]: 0 = incomplete, -1 = unknown byte. */
function commandLength(buf, i) {
  const left = buf.length - i
  if (left < 2) return 0
  const [a, b] = [buf[i], buf[i + 1]]
  if (a === 0x1b && b === 0x40) return 2 // ESC @
  const three = (a === 0x1d && b === 0x61) || (a === 0x1b && b === 0x4a) || (a === 0x10 && b === 0x04) || (a === 0x1d && b === 0x49)
  if (three) return left >= 3 ? 3 : 0 // GS a n, ESC J n, DLE EOT n, GS I n
  if ((a === 0x1d && b === 0x56) || (a === 0x08 && b === 0x56)) { // GS V m n / BS V m n (m = 65 / 66 only)
    if (left < 3) return 0
    const want = a === 0x1d ? 0x41 : 0x42
    if (buf[i + 2] !== want) return -1
    return left >= 4 ? 4 : 0
  }
  if (a === 0x1d && b === 0x76) { // GS v 0 m xL xH yL yH d1..dk
    if (left < 3) return 0
    if (buf[i + 2] !== 0x30) return -1
    if (left < 8) return 0
    const len = 8 + (buf[i + 4] | (buf[i + 5] << 8)) * (buf[i + 6] | (buf[i + 7] << 8))
    return left >= len ? len : 0
  }
  return -1
}

/** The ops of a whole connection; throws on anything QuickIMS should never send. */
function decode(buf) {
  const ops = []
  let i = 0
  while (i < buf.length) {
    const len = commandLength(buf, i)
    if (len === 0) throw new Error(`truncated command at byte ${i} of ${buf.length}`)
    if (len < 0) throw new Error(`unknown byte 0x${buf[i].toString(16).padStart(2, '0')} at ${i}`)
    const [a, b, c] = [buf[i], buf[i + 1], buf[i + 2]]
    if (a === 0x1b && b === 0x40) ops.push({ op: 'init' })
    else if (a === 0x1d && b === 0x61) ops.push({ op: 'asb', n: c })
    else if (a === 0x1b && b === 0x4a) ops.push({ op: 'feed', n: c })
    else if (a === 0x10 && b === 0x04) ops.push({ op: 'status', n: c })
    else if (a === 0x1d && b === 0x49) ops.push({ op: 'id', n: c })
    else if (b === 0x56) ops.push({ op: 'cut', kind: a === 0x1d ? 'partial' : 'full', n: buf[i + 3] })
    else {
      const m = buf[i + 3]
      const xb = buf[i + 4] | (buf[i + 5] << 8)
      const rows = buf[i + 6] | (buf[i + 7] << 8)
      // Command Manual V1.02 p.115: 1 <= x <= 128 bytes (xH = 0), 1 <= y <= 4095 rows, k = x * y data bytes
      if (buf[i + 5] !== 0 || xb < 1 || xb > 128 || rows < 1 || rows > 4095) throw new Error(`GS v 0 out of range at ${i}: x=${xb} y=${rows}`)
      ops.push({ op: 'raster', m, xb, rows, header: [...buf.subarray(i, i + 8)], data: buf.subarray(i + 8, i + len) })
    }
    i += len
  }
  return ops
}

const PRINT_OPS = ['init', 'raster', 'cut', 'feed']
/** A connection that printed (not just a status or identity query). */
const isPrint = (conn) => !!conn.error || conn.ops.some((o) => PRINT_OPS.includes(o.op))
/** The ops of a job without the status and identity queries. */
const jobOps = (conn) => conn.ops.filter((o) => o.op !== 'status' && o.op !== 'id')

/** The ops in short: ['init', 'asb(0)', 'raster(72x160)', 'cut-partial(16)', ...]. */
function summary(ops) {
  return ops.map((o) => {
    if (o.op === 'raster') return `raster(${o.xb}x${o.rows})`
    if (o.op === 'cut') return `cut-${o.kind}(${o.n})`
    return o.n === undefined ? o.op : `${o.op}(${o.n})`
  })
}

/** Printed dots (bit 1, MSB = leftmost dot) of a raster op, rows y0..y1-1: {x0, x1, count} or null. */
function ink(r, y0 = 0, y1 = r.rows, x0 = 0, x1 = r.xb * 8) {
  let lo = Infinity
  let hi = -1
  let count = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (r.data[y * r.xb + (x >> 3)] & (0x80 >> (x & 7))) {
        count++
        if (x < lo) lo = x
        if (x > hi) hi = x
      }
    }
  }
  return hi < 0 ? null : { x0: lo, x1: hi, count }
}

/** The labels (GS v 0 images) of a job in print order: [{rows, lineDots, ink: {x0, x1, count} | null}]. */
function labelsOf(conn) {
  return conn.ops.filter((o) => o.op === 'raster').map((r) => ({ rows: r.rows, lineDots: r.xb * 8, ink: ink(r) }))
}

/** The cuts of a job: [{kind: 'partial' | 'full', n}]. */
function cutsOf(conn) {
  return conn.ops.filter((o) => o.op === 'cut').map((o) => ({ kind: o.kind, n: o.n }))
}

/**
 * Throws unless the job holds `count` labels (and `cuts` cuts, default one per label), each `rows` rows high
 * (a number, or an array in print order), with every printed dot inside `window` = [first, last] dot of the
 * printable window (e.g. [160, 415] for 256 dots at offset 160). -> labelsOf(conn)
 */
function checkLabels(conn, { count, rows, window, cuts = count, what = 'print job' } = {}) {
  if (conn.error) throw new Error(`${what}: the printer received bytes QuickIMS should never send: ${conn.error}`)
  const labels = labelsOf(conn)
  const said = summary(jobOps(conn)).join(' ')
  if (count !== undefined && labels.length !== count) throw new Error(`${what}: expected ${count} labels, got ${labels.length} (${said})`)
  const nCuts = cutsOf(conn).length
  if (cuts !== undefined && nCuts !== cuts) throw new Error(`${what}: expected ${cuts} cuts, got ${nCuts} (${said})`)
  labels.forEach((l, i) => {
    const want = Array.isArray(rows) ? rows[i] : rows
    if (want !== undefined && l.rows !== want) throw new Error(`${what}: label ${i + 1} has ${l.rows} rows, expected ${want} (${said})`)
    if (!l.ink) throw new Error(`${what}: label ${i + 1} prints nothing`)
    if (window && (l.ink.x0 < window[0] || l.ink.x1 > window[1])) {
      throw new Error(`${what}: label ${i + 1} prints dots ${l.ink.x0}..${l.ink.x1}, outside the printable window ${window[0]}..${window[1]}`)
    }
  })
  return labels
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class FakeSRP {
  /** port (default 8891), host (default 127.0.0.1), model and firmware (the GS I answers). */
  constructor({ port = 8891, host = '127.0.0.1', model = MODEL, firmware = FIRMWARE } = {}) {
    this.port = port
    this.host = host
    this.model = model
    this.firmware = firmware
    this.status = { 2: 0x12, 3: 0x12, 4: 0x12 } // DLE EOT replies, 0x12 = fixed bits only = nothing wrong
    this.silent = false // true: answer nothing (status unknown)
    this.seq = 0 // connections opened so far
    this.conns = [] // closed connections {seq, bytes, ops, error}
    this.server = net.createServer((sock) => this.onConnection(sock))
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, this.host, resolve)
    })
  }

  close() {
    return new Promise((resolve) => {
      this.server.closeAllConnections?.()
      this.server.close(() => resolve())
    })
  }

  onConnection(sock) {
    const seq = ++this.seq
    let buf = Buffer.alloc(0)
    let scanned = 0
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      // Answer queries as soon as a whole command is in; raster data is skipped, not scanned for queries.
      while (scanned < buf.length) {
        const len = commandLength(buf, scanned)
        if (len === 0) break
        if (len < 0) { // garbage: stop answering, decode() reports it
          scanned = Infinity
          break
        }
        const [a, b, c] = [buf[scanned], buf[scanned + 1], buf[scanned + 2]]
        if (!this.silent && a === 0x10 && b === 0x04) sock.write(Buffer.from([this.status[c] ?? 0x12]))
        if (!this.silent && a === 0x1d && b === 0x49) {
          const text = { 65: this.firmware, 66: 'BIXOLON', 67: this.model }[c] || ''
          sock.write(Buffer.concat([Buffer.from([0x5f]), Buffer.from(text, 'ascii'), Buffer.from([0])]))
        }
        scanned += len
      }
    })
    sock.on('error', () => {})
    sock.on('close', () => {
      const conn = { seq, bytes: buf, ops: [], error: null }
      try {
        conn.ops = decode(buf)
      } catch (e) {
        conn.error = e.message
      }
      this.conns.push(conn)
    })
  }

  /** The connections closed after `mark` (a value of this.seq), oldest first. */
  since(mark) {
    return this.conns.filter((c) => c.seq > mark).sort((a, b) => a.seq - b.seq)
  }

  /** The print jobs after `mark`, waiting until there are `count` (then a moment longer, for one too many). */
  async jobs(mark, { count = 1, timeoutMs = 25000, what = 'print' } = {}) {
    const t0 = Date.now()
    let jobs = []
    while ((jobs = this.since(mark).filter(isPrint)).length < count) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`${what}: ${jobs.length} of ${count} print jobs reached the fake printer`)
      await sleep(50)
    }
    await sleep(400)
    return this.since(mark).filter(isPrint)
  }

  /** Exactly one print job after `mark` (waits for it, then makes sure no second one follows). */
  async onePrint(mark, what, timeoutMs = 25000) {
    const jobs = await this.jobs(mark, { count: 1, timeoutMs, what })
    if (jobs.length !== 1) throw new Error(`${what}: print jobs: expected 1, got ${jobs.length}`)
    if (jobs[0].error) throw new Error(`${what}: the printer received bytes QuickIMS should never send: ${jobs[0].error}`)
    return jobs[0]
  }

  /** After a refusal: the printer was asked for its status and got nothing to print. */
  async nothingPrinted(mark, what) {
    await sleep(500)
    const conns = this.since(mark)
    if (!conns.length) throw new Error(`${what}: the printer was not even asked for its status`)
    const printed = conns.filter(isPrint)
    if (printed.length) throw new Error(`${what}: the printer received a job: ${printed.map((c) => c.error || summary(jobOps(c)).join(' ')).join(' | ')}`)
    for (const c of conns) {
      if (!c.ops.every((o) => o.op === 'status' || o.op === 'id')) throw new Error(`${what}: unexpected bytes ${summary(c.ops)}`)
    }
  }
}

module.exports = { FakeSRP, commandLength, decode, isPrint, jobOps, summary, ink, labelsOf, cutsOf, checkLabels, MODEL, FIRMWARE }

// ---- self-test: node e2e/fake-srp.cjs -----------------------------------------------------------------------
if (require.main === module) {
  const port = Number(process.env.PRINTER_PORT || 8891)
  ;(async () => {
    const fake = new FakeSRP({ port })
    await fake.listen()
    const mark = fake.seq
    // a job like escpos.build_job: status queries, ESC @, GS a 0, two 20 mm labels in a 256-dot window at 160, cuts
    const label = (rows) => {
      const xb = 72
      const data = Buffer.alloc(xb * rows)
      for (let y = 0; y < rows; y++) for (const x of [170, 300, 410]) data[y * xb + (x >> 3)] |= 0x80 >> (x & 7)
      return Buffer.concat([Buffer.from([0x1d, 0x76, 0x30, 0x00, xb, 0, rows & 0xff, rows >> 8]), data])
    }
    const cut = Buffer.from([0x1d, 0x56, 0x41, 16])
    const sock = net.connect(port, '127.0.0.1')
    const replies = []
    sock.on('data', (d) => replies.push(...d))
    await new Promise((r) => sock.once('connect', r))
    sock.write(Buffer.from([0x10, 0x04, 2, 0x10, 0x04, 3, 0x10, 0x04, 4, 0x1d, 0x49, 67]))
    await sleep(100)
    sock.end(Buffer.concat([Buffer.from([0x1b, 0x40, 0x1d, 0x61, 0x00]), label(160), cut, label(160), cut]))
    const job = await fake.onePrint(mark, 'self-test')
    const labels = checkLabels(job, { count: 2, rows: 160, window: [160, 415], what: 'self-test' })
    const want = 'init asb(0) raster(72x160) cut-partial(16) raster(72x160) cut-partial(16)'
    if (summary(jobOps(job)).join(' ') !== want) throw new Error(`self-test: ${summary(jobOps(job)).join(' ')}`)
    if (replies.length !== 3 + 1 + MODEL.length + 1 || replies[3] !== 0x5f) throw new Error(`self-test: replies ${replies}`)
    let refused = false
    try {
      checkLabels(job, { count: 2, rows: 160, window: [200, 415] })
    } catch {
      refused = true
    }
    if (!refused) throw new Error('self-test: ink outside the window was not reported')
    await fake.close()
    console.log(`fake-srp self-test OK: ${labels.length} labels, ink ${labels[0].ink.x0}..${labels[0].ink.x1}`)
  })().catch((e) => {
    console.error('fake-srp self-test FAILED:', e.message)
    process.exit(1)
  })
}
