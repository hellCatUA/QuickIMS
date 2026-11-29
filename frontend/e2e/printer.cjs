// End-to-end test: BIXOLON SRP-S300 printing (ESC/POS raster over raw TCP) through the QuickIMS UI.
//
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 SHOTS=/tmp/shots node e2e/printer.cjs
//
// Against an instance that is already set up it signs in with QUICKIMS_USER (default admin) / PASS, like
// tour.cjs; it does not read $USER, which shells set to your own login name. On a fresh instance give the setup token instead,
// as for smoke.cjs: TOKEN=<setup token> (container log or DATA_DIR/setup_token) and PASS for the new
// administrator "admin"; the script then runs First Setup and picks the SRP-S300 in its printer step.
//   PRINTER_PORT (default 8891), PRINTER_HOST (default 127.0.0.1): where the fake printer listens. The
//   QuickIMS server connects to it there, so run the server on the same machine.
//   SDK_PORT (default PRINTER_PORT + 1): a stub BIXOLON Web Print SDK on 127.0.0.1 (USB on this computer).
//   DEAD_PORT (default PRINTER_PORT + 2): a port where nothing listens (a printer that does not answer).
//
// This script starts nothing but that fake printer and the stub SDK: a Node TCP server that answers DLE EOT n (real-time
// status, one byte) and GS I n (0x5F + text + NUL) like the SRP-S300 and records every connection. It
// decodes the bytes itself - ESC @, GS a 0, GS v 0 with its header and exact data length, GS V 65 n
// (partial cut), BS V 66 n (full cut), ESC J n (feed); BIXOLON Command Manual V1.02 p.13-15, 31, 35,
// 99-100, 102, 105, 115-116, 120-121 - and checks, through Administration -> Printers, the print dialog
// and (fresh instance only) First Setup:
//   - a new SRP-S300 network printer gets the 40 mm roll defaults: 256-dot window at offset 160 of 576;
//   - Check shows model, firmware and status and prints nothing;
//   - every job: status query first, then ESC @, GS a 0, raster rows of 72 bytes (576 dots) with no
//     printed dot outside the printable window, then the cut that is set (partial, full, tear-off feed);
//   - alignment print and calibration wizard: new offset = offset + round((R - L) / 2 x 8 dots),
//     "side missing" moves 3 mm, the second alignment print lands at the new offset;
//   - copies: one cut per label, or one strip with gaps and a single cut at the end; the length
//     estimate under "Preview on the roll" for each cut mode;
//   - status refusal: cover open / paper end / cutter error -> the UI shows the error and the printer
//     receives nothing but the status queries; a printer that does not answer still prints, and the
//     print dialog says it is working meanwhile;
//   - First Setup (fresh instance): a printer that does not answer shows its error next to the step's
//     buttons on a phone, and Skip asks whether to keep or remove the printer it saved;
//   - a new printer is marked "not calibrated" and the form offers Calibrate next; the wizard clears it, a
//     +1 mm / -1 mm fine-tune keeps it, a paper preset there and back (window centered again) sets it again;
//   - Print line width: the calibrated offset is kept or restored, never re-clamped silently, with a warning;
//   - Preview on the roll shows no stale picture next to an error; Rotate 90 prints a 32x40 label upright;
//   - an inactive printer stays listed (Edit, Delete) and is offered again once it is active; on a phone (390
//     and 360 px) the chips of a long name (inactive, not calibrated) are not cut off;
//   - Web Print SDK printers: only addresses on this computer, the reload hint (not "save"), and the item
//     history records a print only after the SDK printed it;
//   - phone: Administration sections in a select, the Connection select shows the chosen connection, no
//     toast over the calibration steps, the print dialog's error or a form's Save button; at 768, 1024 and
//     1280 px every Administration tab is on screen (the tab row wraps); on a desktop, a toast covers none of
//     the open printer form (wide, taller than the window) and none of its buttons;
//   - the "SRP-S300 setup" box names the sockets on the back (serial card, DK cash drawer port, Wi-Fi card),
//     the Wi-Fi card's Soft AP and https:// web page, the old IFJ-EL address, black mark rolls, VMSM item 9
//     and the darkness Setting method; First Setup's connection hint names the Function key and the DK
//     socket, and its printer step points to Administration -> Printers.
// Cleanup: at the start it deletes printers named "E2E SRP-S300" (left over from an aborted run), at the end
// every printer that points at PRINTER_HOST:PRINTER_PORT - also ones it did not create - and the stub SDK
// printer. "BIXOLON SRP-S300 spare", which it adds on the way, it deletes again right away (and an old one
// before adding it). The item it creates stays.
const { chromium } = require('playwright')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const TOKEN = process.env.TOKEN || ''
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const PRINTER_HOST = process.env.PRINTER_HOST || '127.0.0.1'
const PRINTER_PORT = Number(process.env.PRINTER_PORT || 8891)
const SDK_PORT = Number(process.env.SDK_PORT || PRINTER_PORT + 1)
const DEAD_PORT = Number(process.env.DEAD_PORT || PRINTER_PORT + 2)
const NAME = 'E2E SRP-S300'
const SDK_NAME = 'E2E WebPrint SDK printer'
const TALL = 'Item 32x40 - 40 mm roll' // QR code on top, 32 x 40 mm = 256 x 320 dots
const RELOAD_HINT = 'This printer was set up after this page was opened. Reload the page and try again.'
const MODEL = 'SRP-S300'
const FIRMWARE = 'V02.00 E2E'
const TEMPLATE = 'Item 32x20 - 40 mm roll' // 32 x 20 mm = 256 x 160 dots at 203 dpi (8 dots/mm)

// 40 mm roll on the SRP-S300 (User's Manual V2.01 p.41: 40 mm paper prints 32 mm = 256 dots; the print
// line is 576 dots = 72 bytes per raster row, GS W default "when 80mm width of paper used", Command
// Manual V1.02 p.103). The default window is centered: (576 - 256) / 2 = 160.
const HEAD_DOTS = 576
const WIDTH_DOTS = 256
const DOTS_PER_MM = 8
const FEED_UNITS_PER_MM = 16 // vertical motion unit 0.0625 mm at 203 dpi (Command Manual V1.02 p.35)

const log = (...a) => console.log('•', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const norm = (t) => t.replace(/\s+/g, ' ').trim()
function fail(m) {
  throw new Error(m)
}
function assert(cond, msg) {
  if (!cond) fail(msg)
}
function eq(got, want, msg) {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${msg}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
}

// ---- ESC/POS decoding (independent of the backend's decode_job) ---------------------------------------------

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
const isPrint = (conn) => !!conn.error || conn.ops.some((o) => PRINT_OPS.includes(o.op))
const jobOps = (conn) => conn.ops.filter((o) => o.op !== 'status' && o.op !== 'id')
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

/** Every raster: GS v 0 m=0, 72 bytes per row, all printed dots inside [lo, hi]. */
function checkRasters(conn, lo, hi, what) {
  const rasters = conn.ops.filter((o) => o.op === 'raster')
  assert(rasters.length, `${what}: no raster image`)
  for (const r of rasters) {
    eq(r.header, [0x1d, 0x76, 0x30, 0x00, HEAD_DOTS / 8, 0, r.rows & 0xff, r.rows >> 8], `${what}: GS v 0 header`)
    eq(r.data.length, r.xb * r.rows, `${what}: raster data length`)
    const box = ink(r)
    assert(box, `${what}: raster without printed dots`)
    assert(box.x0 >= lo && box.x1 <= hi, `${what}: printed dots at ${box.x0}..${box.x1}, outside the printable window ${lo}..${hi}`)
  }
  return rasters
}

/** The printer was asked DLE EOT 2, 3, 4 on the same connection before the job started. */
function checkStatusFirst(conn, what) {
  eq(summary(conn.ops.slice(0, 3)), ['status(2)', 'status(3)', 'status(4)'], `${what}: status query before the job`)
}

// ---- fake BIXOLON SRP-S300 on raw TCP -------------------------------------------------------------------------

class FakeSRP {
  constructor() {
    this.status = { 2: 0x12, 3: 0x12, 4: 0x12 } // DLE EOT replies, 0x12 = fixed bits only = nothing wrong
    this.silent = false // true: answer nothing (status unknown)
    this.seq = 0 // connections opened so far
    this.conns = [] // closed connections {seq, bytes, ops, error}
    this.server = net.createServer((sock) => this.onConnection(sock))
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(PRINTER_PORT, PRINTER_HOST, resolve)
    })
  }

  close() {
    return new Promise((resolve) => this.server.close(() => resolve()))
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
          const text = { 65: FIRMWARE, 66: 'BIXOLON', 67: MODEL }[c] || ''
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

  since(mark) {
    return this.conns.filter((c) => c.seq > mark).sort((a, b) => a.seq - b.seq)
  }

  /** Exactly one print job after `mark` (waits for it, then makes sure no second one follows). */
  async onePrint(mark, what, timeoutMs = 25000) {
    const t0 = Date.now()
    let jobs = []
    while (!(jobs = this.since(mark).filter(isPrint)).length) {
      if (Date.now() - t0 > timeoutMs) fail(`${what}: no print job reached the fake printer`)
      await sleep(50)
    }
    await sleep(400)
    jobs = this.since(mark).filter(isPrint)
    eq(jobs.length, 1, `${what}: print jobs`)
    if (jobs[0].error) fail(`${what}: the printer received bytes QuickIMS should never send: ${jobs[0].error}`)
    return jobs[0]
  }

  /** After a refusal: the printer was asked for its status and got nothing to print. */
  async nothingPrinted(mark, what) {
    await sleep(500)
    const conns = this.since(mark)
    assert(conns.length >= 1, `${what}: the printer was not even asked for its status`)
    const printed = conns.filter(isPrint)
    assert(!printed.length, `${what}: the printer received a job: ${printed.map((c) => c.error || summary(jobOps(c)).join(' ')).join(' | ')}`)
    for (const c of conns) assert(c.ops.every((o) => o.op === 'status' || o.op === 'id'), `${what}: unexpected bytes ${summary(c.ops)}`)
  }
}

// ---- stub BIXOLON Web Print SDK on this computer ------------------------------------------------------------
// Just enough of the protocol (scripts/test-webprint.mjs has the full fake): POST /WebPrintSDK/<logical name> with
// {"id":n,"functions":{"func0":{"checkPrinterStatus":[]},"func1":{"directPrintHex":["1b40.."]}}} gets its final
// Result at once - `result`: 'success', or an SDK error such as 'printer cover open' (then nothing is printed).
class StubSdk {
  constructor() {
    this.result = 'success'
    this.jobs = [] // the bytes of every directPrintHex that "printed"
    this.server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')))
    })
  }

  handle(req, res, body) {
    const send = (status, payload) => {
      res.writeHead(status, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/html' })
      res.end(payload === undefined ? '' : JSON.stringify(payload))
    }
    const m = /^\/WebPrintSDK\/([^/]+)(\/checkStatus)?$/.exec(req.url)
    if (req.method !== 'POST' || !m || decodeURIComponent(m[1]) !== 'Printer1') return send(404)
    let data
    try {
      data = JSON.parse(body)
    } catch {
      return send(200, { RequestID: 0, Result: 'invalid json data' })
    }
    if (m[2]) return send(200, { RequestID: data.RequestID, ResponseID: data.ResponseID, Result: this.result })
    if (this.result === 'success') {
      for (const f of Object.values(data.functions || {})) {
        const [name, params] = Object.entries(f)[0]
        if (name === 'directPrintHex') this.jobs.push(Buffer.from(params[0], 'hex'))
      }
    }
    return send(200, { RequestID: data.id, ResponseID: `R${data.id}`, Result: this.result })
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(SDK_PORT, '127.0.0.1', resolve)
    })
  }

  close() {
    return new Promise((resolve) => {
      this.server.closeAllConnections?.()
      this.server.close(() => resolve())
    })
  }
}

// ---- browser helpers ----------------------------------------------------------------------------------------

async function shot(page, name) {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `printer-${name}.png`), fullPage: false })
}
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json().catch(() => null) }
  }, { method, url, body })
}
async function login(page) {
  await page.goto(BASE + '/login?manual=1') // the local form also where single sign-on signs in automatically
  await page.fill('#u', USER)
  await page.fill('#p', PASS)
  await page.click('button[type=submit]')
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 })
    .catch(() => fail(`Sign-in as "${USER}" failed: set QUICKIMS_USER and PASS`))
}
const printerRow = (page, name) => page.locator('.printer-row', { has: page.locator('.title', { hasText: name }) }).first()
/** The length estimate under "Preview on the roll" in the open printer form, once it contains `contains`. */
async function lengthText(page, contains) {
  const el = page.locator('.modal [data-testid=piece-length]', { hasText: contains })
  await el.waitFor({ timeout: 20000 })
  return (await el.innerText()).replace(/\s+/g, ' ').trim()
}

/** How many toasts overlap the element (on phones they must not cover bottom-sheet text and buttons). */
async function toastsOver(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error(`${sel} not found`)
    const r = el.getBoundingClientRect()
    return [...document.querySelectorAll('.toasts .toast')].map((t) => t.getBoundingClientRect())
      .filter((t) => t.bottom > r.top && t.top < r.bottom && t.right > r.left && t.left < r.right).length
  }, selector)
}
/**
 * Toasts over an open dialog (lib/ui.js keeps them apart): { covered: buttons of the dialog a toast covers (checked at
 * their middle and near both ends), overlap: toasts over a dialog, toasts: how many are shown }.
 */
async function toastsOverDialogs(page) {
  return page.evaluate(() => {
    const covered = []
    let overlap = 0
    const toasts = [...document.querySelectorAll('.toast')].map((t) => t.getBoundingClientRect())
    for (const modal of document.querySelectorAll('.modal')) {
      const m = modal.getBoundingClientRect()
      overlap += toasts.filter((t) => t.right > m.left && t.left < m.right && t.bottom > m.top && t.top < m.bottom).length
      for (const b of modal.querySelectorAll('button')) {
        const r = b.getBoundingClientRect()
        if (!r.width || !r.height || r.top < m.top || r.bottom > m.bottom) continue // hidden, or scrolled out of the dialog
        const y = r.top + r.height / 2
        if ([r.left + 4, r.left + r.width / 2, r.right - 4].some((x) => document.elementFromPoint(x, y)?.closest('.toast'))) covered.push(b.dataset.testid || b.textContent.trim())
      }
    }
    return { covered, overlap, toasts: toasts.length }
  })
}
/** The element at the center of `selector` is that element (nothing covers it). */
async function uncovered(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }, selector)
}

async function dismissResult(row) {
  const btn = row.locator('[data-testid=printer-result] button[title=Dismiss]')
  if (await btn.count()) await btn.click()
}
/** Click a button in the printer's row and return the text of the result panel that appears. */
async function rowAction(row, testid, expectText) {
  await dismissResult(row)
  await row.locator(`[data-testid=${testid}]`).click()
  const result = row.locator('[data-testid=printer-result]', { hasText: expectText })
  await result.waitFor({ timeout: 30000 })
  return (await result.innerText()).replace(/\s+/g, ' ').trim()
}

;(async () => {
  const fake = new FakeSRP()
  await fake.listen()
  log(`fake SRP-S300 listening on ${PRINTER_HOST}:${PRINTER_PORT}`)
  const browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const errors = []
  let allowed = [] // console errors expected in the current step (e.g. the 409 of a refused print)
  const watch = (pg) => {
    pg.on('pageerror', (e) => errors.push(`${pg.url()}: ${e.message}`))
    pg.on('console', (m) => {
      if (m.type() !== 'error') return
      const t = m.text()
      if (/401/.test(t) || allowed.some((re) => re.test(t))) return
      errors.push(`${pg.url()}: ${t}`)
    })
  }
  watch(page)
  let phoneCtx = null
  let sdk = null
  let signedIn = false
  try {
    // ---- sign in, or First Setup with the SRP-S300 -------------------------------------------------------------
    const setup = await (await fetch(BASE + '/api/setup/status')).json()
    if (setup.setup_completed) {
      await login(page)
      signedIn = true
      log('signed in as', USER)
    } else {
      if (setup.has_admin) {
        await login(page) // ADMIN_USERNAME / ADMIN_PASSWORD made the administrator: the wizard goes on from there
        await page.waitForURL(/\/setup/)
      } else {
        if (!TOKEN) fail('This QuickIMS is not set up yet: TOKEN (the setup token) is required')
        await page.goto(BASE + '/')
        await page.waitForURL(/\/setup/)
        await page.fill('input.mono', TOKEN)
        const pw = page.locator('input[type=password]')
        await pw.nth(0).fill(PASS)
        await pw.nth(1).fill(PASS)
        await page.click('button:has-text("Create and continue")')
      }
      signedIn = true
      await page.waitForSelector('text=Addresses')
      // opened at http://<ip>:<port>, the wizard proposes no QuickIMS address (it wants the https:// name): give BASE
      const address = page.locator('[data-testid=setup-public-url]')
      if (!(await address.inputValue())) await address.fill(BASE)
      await page.fill('input[placeholder="https://cloud.example.com"]', 'https://cloud.example.com')
      await page.click('button:has-text("Save and continue")')
      await page.waitForSelector('text=Sign-in with Nextcloud')
      await page.selectOption('select', 'none')
      await page.click('button:has-text("Save and continue")')
      await page.waitForSelector('text=Bixolon label printer')
      eq(await page.inputValue('[data-testid=setup-printer-model]'), 'srp', 'wizard: default printer')
      eq(await page.inputValue('[data-testid=setup-printer-kind]'), 'escpos_tcp', 'wizard: default connection')
      assert(await page.isChecked('[data-testid=setup-roll-templates]'), 'wizard: "Use the 40 mm roll templates as defaults" is on')
      const kindHelp = norm(await page.innerText('[data-testid=setup-printer-kind-help]'))
      for (const want of ['Function key', 'DK']) assert(kindHelp.includes(want), `wizard connection hint mentions "${want}": ${kindHelp}`)
      const stepNote = norm(await page.innerText('[data-testid=setup-step-note]'))
      assert(stepNote.includes('Administration → Printers') && !stepNote.includes('Administration → System'),
        'wizard: the printer step points to Administration → Printers: ' + stepNote)

      // A printer that does not answer (nothing listens at DEAD_PORT), on a phone scrolled down to the buttons:
      // the error shows next to them; Skip then asks whether to keep the printer that was saved as the default.
      await page.setViewportSize({ width: 390, height: 844 })
      await page.fill('[data-testid=setup-printer-host]', PRINTER_HOST)
      await page.fill('#sw-port', String(DEAD_PORT))
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await page.click('[data-testid=setup-printer-test]')
      const setupErr = page.locator('[data-testid=setup-printer-error]')
      await setupErr.waitFor({ timeout: 30000 })
      assert((await setupErr.innerText()).includes(`Cannot connect to ${PRINTER_HOST}:${DEAD_PORT}`), 'wizard error: ' + (await setupErr.innerText()))
      const eb = await setupErr.boundingBox()
      assert(eb && eb.y >= 0 && eb.y + eb.height <= 844, `wizard, phone: the printer error is on screen (${JSON.stringify(eb)})`)
      eq(await page.locator('.page > .notice.error').count(), 0, 'wizard: the printer error is next to the buttons, not at the top')
      await shot(page, '00-wizard-phone-error')
      await page.click('[data-testid=setup-printer-skip]')
      await page.waitForSelector('[data-testid=dialog-confirm]')
      const ask = norm(await page.innerText('.modal[role=alertdialog]'))
      assert(ask.includes('did not answer') && ask.includes(`(${PRINTER_HOST}:${DEAD_PORT})`) && ask.includes('40 mm roll templates'), 'Skip asks about the printer: ' + ask)
      eq(norm(await page.innerText('[data-testid=dialog-cancel]')), 'Keep printer', 'Skip: keep')
      await page.click('[data-testid=dialog-confirm]') // Remove printer
      await page.waitForSelector('[data-testid=setup-done-printer]:has-text("No label printer")')
      eq((await api(page, 'GET', '/api/printers')).json, [], 'Skip + Remove printer: no printer, labels open as PDF')
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.click('[data-testid=setup-back]') // Done -> back to the printer step
      await page.waitForSelector('text=Bixolon label printer')
      // after a reload the wizard starts again at Addresses and can still save (it loads the session itself)
      await page.goto(BASE + '/setup')
      await page.waitForSelector('text=Addresses')
      await page.click('button:has-text("Save and continue")')
      await page.waitForSelector('text=Sign-in with Nextcloud')
      await page.selectOption('select', 'none')
      await page.click('button:has-text("Save and continue")')
      await page.waitForSelector('text=Bixolon label printer')
      log('First Setup: unreachable printer - error next to the buttons on a phone; Skip asked, Remove left no printer')

      await page.fill('[data-testid=setup-printer-host]', PRINTER_HOST)
      await page.fill('#sw-port', String(PRINTER_PORT))
      const mark = fake.seq
      await page.click('[data-testid=setup-printer-test]')
      await page.waitForSelector('text=Alignment frame printed', { timeout: 30000 })
      const job = await fake.onePrint(mark, 'wizard alignment print')
      checkStatusFirst(job, 'wizard alignment print')
      eq(summary(jobOps(job)), ['init', 'asb(0)', `raster(72x${24 * DOTS_PER_MM})`, 'cut-partial(16)'], 'wizard alignment print')
      const [frame] = checkRasters(job, 160, 415, 'wizard alignment print')
      eq([ink(frame, 0, 1).x0, ink(frame, 0, 1).x1], [160, 415], 'wizard alignment print: the first row is the frame on the window edges')
      await shot(page, '01-wizard')
      await page.click('button:has-text("Save and continue")')
      const done = norm(await page.innerText('[data-testid=setup-done-printer]'))
      eq(done, `Default printer: BIXOLON SRP-S300 (${PRINTER_HOST}:${PRINTER_PORT}).`, 'wizard Done step names the printer')
      await page.click('button:has-text("Start using QuickIMS")')
      await page.waitForURL(BASE + '/')
      const tpls = (await api(page, 'GET', '/api/label-templates')).json
      eq(tpls.filter((t) => t.is_default).map((t) => t.name).sort(),
        ['Blank QR 32x20 - 40 mm roll', 'Item 32x20 - 40 mm roll', 'Location 32x20 - 40 mm roll'], 'wizard: 40 mm roll templates are the defaults')
      log('First Setup: SRP-S300 on the network, alignment frame printed at 160..415, 40 mm templates are defaults')
    }

    // leftovers of an aborted run, and the template this test prints
    for (const p of (await api(page, 'GET', '/api/printers')).json.filter((x) => x.name === NAME)) await api(page, 'DELETE', `/api/printers/${p.id}`)
    let tpl = (await api(page, 'GET', '/api/label-templates')).json.find((t) => t.name === TEMPLATE)
    if (!tpl) {
      eq((await api(page, 'POST', '/api/label-templates/presets', { preset: 'roll40' })).status, 200, 'add the 40 mm roll templates')
      tpl = (await api(page, 'GET', '/api/label-templates')).json.find((t) => t.name === TEMPLATE)
    }
    eq([tpl.width_mm, tpl.height_mm], [32, 20], `${TEMPLATE} size`)

    // ---- Administration: every section tab is on screen at tablet and laptop widths (the tab row wraps) --------
    for (const [width, height] of [[768, 1024], [1024, 768], [1280, 900]]) {
      await page.setViewportSize({ width, height })
      await page.goto(BASE + '/settings/system')
      await page.waitForSelector('nav.settings-tabs a')
      const off = await page.evaluate(() => {
        const nav = document.querySelector('nav.settings-tabs')
        const nb = nav.getBoundingClientRect()
        const out = [...nav.querySelectorAll('a')].filter((a) => {
          const b = a.getBoundingClientRect()
          return !b.width || b.left < nb.left - 1 || b.right > nb.right + 1 || b.right > innerWidth
        }).map((a) => a.textContent.trim())
        if (nav.scrollWidth > nav.clientWidth + 1) out.push(`(the row scrolls: ${nav.scrollWidth} > ${nav.clientWidth} px)`)
        return out
      })
      eq(off, [], `${width} px wide: Administration tabs off screen`)
    }
    await page.click('nav.settings-tabs a:has-text("Printers")')
    await page.waitForURL(/\/settings\/printers$/)
    log('Administration tabs: all on screen at 768, 1024 and 1280 px (the row wraps); Printers opens from its tab')

    // ---- Settings -> Printers: new SRP-S300 network printer ------------------------------------------------------
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    // the "SRP-S300 setup" box: what the manuals say beyond USB / RJ45 (User's Manual V2.01 2-2 p.13-20, p.25,
    // p.33, p.37; Network Connection Manual V1.04 p.51; Unified POS Utility Manual Rev 1.11 p.7)
    const srpHelp = page.locator('[data-testid=srp-setup-help]').first()
    await srpHelp.locator('summary').click()
    const helpText = norm(await srpHelp.innerText())
    for (const want of ['25-pin', 'DK', 'Wi-Fi', 'Soft AP', 'https://192.168.1.1', '192.168.192.123', 'black mark', '2-2', 'item 9', 'Setting method']) {
      assert(helpText.includes(want), `"SRP-S300 setup" mentions "${want}"`)
    }
    await srpHelp.locator('summary').click()
    log('SRP-S300 setup box: serial card, DK port, Wi-Fi Soft AP and https:// web page, old IFJ-EL address, black mark rolls, VMSM 9, Setting method')
    await page.click('[data-testid=printer-new]')
    await page.waitForSelector('.modal [data-testid=paper-40].on')
    eq(await page.inputValue('[data-testid=printer-kind]'), 'escpos_tcp', 'new printer: default connection')
    eq(await page.inputValue('#pr-name'), 'BIXOLON SRP-S300', 'new printer: default name')
    eq([await page.inputValue('[data-testid=escpos-width]'), await page.inputValue('[data-testid=escpos-offset]'), await page.inputValue('[data-testid=escpos-head]')],
      [WIDTH_DOTS, (HEAD_DOTS - WIDTH_DOTS) / 2, HEAD_DOTS].map(String), 'new printer: printable width / offset / print line for the 40 mm roll')
    eq(await page.inputValue('[data-testid=escpos-cut-mode]'), 'partial', 'new printer: cut')
    await page.fill('#pr-name', NAME)
    await page.fill('[data-testid=printer-host]', PRINTER_HOST)
    await page.fill('[data-testid=printer-port]', String(PRINTER_PORT))
    await page.selectOption('#pr-tpl', { label: TEMPLATE })
    await page.waitForSelector('.modal [data-testid=roll-preview-img]')
    let text = await lengthText(page, 'Label 32 × 20 mm as printed')
    assert(text.includes('Each piece is about 21 mm long: 20 mm label + 1 mm feed, plus the blank at the top'), 'length estimate, cut after each label: ' + text)
    let saved = page.waitForResponse((r) => r.url().endsWith('/api/printers') && r.request().method() === 'POST')
    await page.click('[data-testid=printer-save]')
    eq((await saved).status(), 200, 'save the new printer')
    text = norm(await page.innerText('.modal [data-testid=calibrate-next]'))
    assert(text.startsWith('Next: Calibrate.') && (await page.locator('[data-testid=calibrate-next-start]').count()), 'new printer: Calibrate is offered next: ' + text)
    await page.click('.modal-foot button:has-text("Close")')
    const getPrinter = async () => (await api(page, 'GET', '/api/printers')).json.find((x) => x.name === NAME)
    const P = await getPrinter()
    assert(P, 'printer saved')
    const o = P.options
    eq([P.kind, P.host, P.port, P.dpi, P.default_template_id], ['escpos_tcp', PRINTER_HOST, PRINTER_PORT, 203, tpl.id], 'saved printer')
    eq([o.paper_mm, o.head_dots, o.print_width_dots, o.offset_x_dots, o.cut, o.cut_each, o.feed_mm, o.status_check, o.rotate, o.auto_rotate, o.calibrated],
      [40, HEAD_DOTS, WIDTH_DOTS, (HEAD_DOTS - WIDTH_DOTS) / 2, 'partial', true, 1, true, 0, true, false], 'saved ESC/POS options')
    const row = printerRow(page, NAME)
    await row.waitFor()
    assert(await row.locator('[data-testid=printer-uncalibrated]').count(), 'new printer: marked "not calibrated" in the list')
    log('created', NAME, 'at', `${PRINTER_HOST}:${PRINTER_PORT}`, '- 40 mm roll, window 160..415, not calibrated, Calibrate offered')

    // ---- a toast while the printer form is open (wide, taller than the window) covers none of it -----------------------
    await row.locator('[data-testid=printer-edit]').click()
    await page.waitForSelector('.modal [data-testid=escpos-cut]')
    await page.fill('#pr-feed', '99') // more than 50 mm: the server refuses it
    allowed = [/status of 400/]
    await page.click('[data-testid=printer-save]')
    await page.locator('.toast.err', { hasText: 'Feed before cut must be between' }).waitFor()
    const over = await toastsOverDialogs(page)
    assert(over.toasts > 0 && !over.covered.length && !over.overlap, 'desktop: the Save error toast covers none of the printer form ' + JSON.stringify(over))
    assert(await uncovered(page, '[data-testid=printer-save]'), 'desktop: the Save button is not covered by the toast')
    await shot(page, '01b-printer-form-error-toast')
    allowed = []
    await page.click('.modal-foot button:has-text("Close")')
    await page.locator('.toast.err').evaluateAll((els) => els.forEach((el) => el.click())) // dismissed: none left for later steps
    log('printer form: the Save error toast covers none of the form or its buttons')

    // ---- Check: model, firmware, status; nothing printed ------------------------------------------------------------
    let mark = fake.seq
    text = await rowAction(row, 'printer-check', 'is ready')
    assert(text.includes(`${MODEL} at ${PRINTER_HOST}:${PRINTER_PORT} is ready, firmware ${FIRMWARE}`), 'check message: ' + text)
    assert(text.includes(`Model: ${MODEL} · Firmware: ${FIRMWARE} · Status: ready`), 'check details: ' + text)
    await sleep(400)
    let conns = fake.since(mark)
    eq(conns.map((c) => summary(c.ops)), [['status(2)', 'status(3)', 'status(4)', 'id(67)', 'id(65)']], 'check: DLE EOT 2/3/4 and GS I 67/65 only')
    await shot(page, '02-checked')
    log('check:', text)

    // ---- Alignment print from the list -------------------------------------------------------------------------------
    mark = fake.seq
    await rowAction(row, 'printer-align', `Alignment print sent to ${NAME}`)
    let job = await fake.onePrint(mark, 'alignment print')
    checkStatusFirst(job, 'alignment print')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'raster(72x192)', 'cut-partial(16)'], 'alignment print')
    let [frame] = checkRasters(job, 160, 415, 'alignment print')
    eq([ink(frame, 0, 1).x0, ink(frame, 0, 1).x1], [160, 415], 'alignment print: the first row is the frame on the window edges')
    log('alignment print:', summary(jobOps(job)).join(' '), '- frame at 160..415')

    // ---- Calibration wizard: math, save, print again ---------------------------------------------------------------
    await row.locator('[data-testid=printer-calibrate]').click()
    await page.waitForSelector('[data-testid=calibrate-step-1]')
    mark = fake.seq
    await page.click('[data-testid=calibrate-print]')
    await page.waitForSelector('[data-testid=calibrate-step-2]')
    job = await fake.onePrint(mark, 'calibration: first alignment print')
    ;[frame] = checkRasters(job, 160, 415, 'calibration: first alignment print')
    const newOffset = async () => (await page.innerText('[data-testid=calibrate-new-offset]')).trim()
    await page.click('[data-testid=calibrate-missing-left]')
    eq(await newOffset(), String(160 + 3 * DOTS_PER_MM), 'left side missing: the print moves 3 mm to the right')
    await page.click('[data-testid=calibrate-missing-right]')
    eq(await newOffset(), String(160 - 3 * DOTS_PER_MM), 'right side missing: the print moves 3 mm to the left')
    await page.click('[data-testid=calibrate-missing-right]') // off again
    for (const [L, R] of [[1, 6], [5, 0], [4, 2.5]]) {
      await page.fill('[data-testid=calibrate-left]', String(L))
      await page.fill('[data-testid=calibrate-right]', String(R))
      eq(await newOffset(), String(160 + Math.round(((R - L) / 2) * DOTS_PER_MM)), `calibration L=${L} R=${R}: offset + round((R - L) / 2 x 8)`)
    }
    text = await page.innerText('[data-testid=calibrate-result]')
    assert(text.includes('was 160 dots') && text.includes('moves 0.8 mm to the left'), 'calibration shift text: ' + text)
    await page.fill('[data-testid=calibrate-top]', '14.5')
    await shot(page, '03-calibrate')
    mark = fake.seq
    saved = page.waitForResponse((r) => r.url().endsWith(`/api/printers/${P.id}`) && r.request().method() === 'PUT')
    await page.click('[data-testid=calibrate-save-print]')
    eq((await saved).status(), 200, 'calibration saved')
    await page.waitForSelector('[data-testid=calibrate-step-3]:has-text("The frame was printed again")', { timeout: 30000 })
    eq((await page.innerText('[data-testid=calibrate-saved-offset]')).trim(), '154', 'calibration: saved offset shown')
    job = await fake.onePrint(mark, 'calibration: second alignment print')
    ;[frame] = checkRasters(job, 154, 409, 'calibration: second alignment print')
    eq([ink(frame, 0, 1).x0, ink(frame, 0, 1).x1], [154, 409], 'calibration: the frame moved 6 dots to the left')
    eq(await toastsOver(page, '[data-testid=calibrate-step-3] p'), 0, 'calibration step 3: no toast over the instructions')
    await page.click('.modal-foot button:has-text("Done")')
    const P2 = await getPrinter()
    eq([P2.options.offset_x_dots, P2.options.top_margin_mm, P2.options.calibrated], [154, 14.5, true], 'calibration: saved offset, top margin, calibrated')
    await row.locator('[data-testid=printer-uncalibrated]').waitFor({ state: 'detached' })
    log('calibration wizard: 160 -> 154 dots (L 4 mm, R 2.5 mm), top blank 14.5 mm, reprint at 154..409, calibrated')

    // ---- Print line width: the calibrated offset is kept or restored, never re-clamped silently ---------------
    await row.locator('[data-testid=printer-edit]').click()
    await page.waitForSelector('.modal [data-testid=escpos-cut]')
    const setHead = async (v) => {
      await page.fill('#pr-head', String(v))
      await page.press('#pr-head', 'Tab') // v-model.lazy: the change event
    }
    await setHead(320)
    text = norm(await page.innerText('[data-testid=head-changed-warning]'))
    assert(text.includes('from 576 to 320 dots') && text.includes('it is not the paper width') && text.includes('from 154 to 64 dots')
      && text.includes('mm to the left') && text.includes('calibrate again'), 'print line 320: warning ' + text)
    eq(await page.inputValue('#pr-offset'), '64', 'print line 320: the 256-dot window has to move')
    await setHead(416)
    eq(await page.inputValue('#pr-offset'), '154', 'print line 416: the calibrated offset fits again')
    text = norm(await page.innerText('[data-testid=head-changed-warning]'))
    assert(text.includes('from 576 to 416 dots') && !text.includes('had to change'), 'print line 416: warning ' + text)
    await setHead(576)
    eq(await page.inputValue('#pr-offset'), '154', 'back to 576: the calibrated offset')
    eq(await page.locator('[data-testid=head-changed-warning]').count(), 0, 'back to 576: no warning')
    // ---- Preview on the roll: no picture of the last settings that worked next to an error --------------------
    await page.selectOption('.modal select[aria-label="Template for the preview"]', { label: 'Item 50x25 · 50×25 mm' })
    await lengthText(page, '(turned 90°)')
    allowed = [/status of 400/] // the preview of a label that does not fit is refused
    await page.uncheck('[data-testid=escpos-auto-rotate]')
    await page.waitForSelector('.modal [data-testid=roll-preview-error]:has-text("This label is 50.0 mm wide")')
    eq(await page.locator('.modal [data-testid=roll-preview-img]').count(), 0, 'preview error: no stale picture')
    await page.check('[data-testid=escpos-auto-rotate]')
    await page.waitForSelector('.modal [data-testid=roll-preview-img]')
    allowed = []
    await page.click('.modal-foot button:has-text("Close")') // nothing saved
    const P3 = await getPrinter()
    eq([P3.options.head_dots, P3.options.offset_x_dots, P3.options.auto_rotate, P3.options.calibrated], [576, 154, true, true], 'closed without saving')
    log('print line width 320 / 416 / 576: offset 64 (warned) / 154 / 154; preview error without a stale picture')

    // ---- Test print: the printer's default template ------------------------------------------------------------
    mark = fake.seq
    await rowAction(row, 'printer-test', `Test label sent to ${NAME}`)
    job = await fake.onePrint(mark, 'test print')
    checkStatusFirst(job, 'test print')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'raster(72x160)', 'cut-partial(16)'], `test print (${TEMPLATE})`)
    const [label] = checkRasters(job, 154, 409, 'test print')
    // the template has its QR code on the left (x 0.6..15.2 mm): an upright, unmirrored image is darker there
    const left = ink(label, 0, 120, 154, 154 + 128)?.count || 0
    const right = ink(label, 0, 120, 154 + 128, 410)?.count || 0
    assert(left > 1.5 * right, `test print: QR code side ${left} dots vs text side ${right} dots - the image is mirrored or turned`)
    log('test print:', summary(jobOps(job)).join(' '), '- inside 154..409')

    // ---- Feed & cut, then the other cut modes ---------------------------------------------------------------------
    mark = fake.seq
    await rowAction(row, 'printer-feed-cut', `Feed & cut sent to ${NAME}`)
    job = await fake.onePrint(mark, 'feed & cut')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'cut-partial(16)'], 'feed & cut: GS V 65 n with n = 1 mm x 16')

    async function editPrinter(change, check) {
      await dismissResult(row)
      await row.locator('[data-testid=printer-edit]').click()
      await page.waitForSelector('.modal [data-testid=escpos-cut]')
      await change()
      const put = page.waitForResponse((r) => r.url().endsWith(`/api/printers/${P.id}`) && r.request().method() === 'PUT')
      await page.click('[data-testid=printer-save]')
      eq((await put).status(), 200, 'printer settings saved')
      await page.click('.modal-foot button:has-text("Close")')
      const opts = (await getPrinter()).options
      for (const [k, v] of Object.entries(check)) eq(opts[k], v, `saved option ${k}`)
    }
    // a fine-tune after calibrating keeps the printer calibrated (the paper and the print line did not change)
    await editPrinter(async () => {
      await page.click('[data-testid=offset-plus]')
      eq(await page.inputValue('#pr-offset'), String(154 + DOTS_PER_MM), '+1 mm: 8 dots to the right')
    }, { offset_x_dots: 154 + DOTS_PER_MM, calibrated: true })
    await row.locator('.sub', { hasText: `offset ${154 + DOTS_PER_MM} dots` }).waitFor()
    eq(await row.locator('[data-testid=printer-uncalibrated]').count(), 0, '+1 mm after calibrating: not marked "not calibrated"')
    await editPrinter(async () => {
      await page.click('[data-testid=offset-minus]')
    }, { offset_x_dots: 154, calibrated: true })
    await row.locator('.sub', { hasText: 'offset 154 dots' }).waitFor()
    log('fine-tune after calibrating: +1 mm (162 dots) and -1 mm (154) keep the printer calibrated')
    await editPrinter(async () => {
      await page.selectOption('[data-testid=escpos-cut-mode]', 'full')
      await page.fill('#pr-feed', '2.5')
    }, { cut: 'full', feed_mm: 2.5, offset_x_dots: 154 })
    mark = fake.seq
    await rowAction(row, 'printer-feed-cut', `Feed & cut sent to ${NAME}`)
    job = await fake.onePrint(mark, 'feed & full cut')
    eq(summary(jobOps(job)), ['init', 'asb(0)', `cut-full(${2.5 * FEED_UNITS_PER_MM})`], 'feed & cut: BS V 66 n, 2.5 mm = 40 units')
    mark = fake.seq
    await rowAction(row, 'printer-test', `Test label sent to ${NAME}`)
    job = await fake.onePrint(mark, 'test print, full cut')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'raster(72x160)', 'cut-full(40)'], 'test print with full cut')
    await editPrinter(async () => {
      await page.selectOption('[data-testid=escpos-cut-mode]', 'none')
      await page.fill('#pr-feed', '1')
      await page.fill('#pr-tear', '15')
      const t = await lengthText(page, 'No cut:')
      assert(t.includes('No cut: about 21 mm per label (20 mm label + 1 mm feed); after the last label the paper moves 15 mm more for the tear bar.'), 'length estimate, no cut: ' + t)
    }, { cut: 'none', feed_mm: 1, tear_feed_mm: 15 })
    mark = fake.seq
    await rowAction(row, 'printer-feed-cut', `Feed & cut sent to ${NAME}`)
    job = await fake.onePrint(mark, 'tear-off feed')
    // no cut: (1 + 15) mm x 16 = 256 units, ESC J takes at most 255
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'feed(255)', 'feed(1)'], 'tear-off feed: ESC J 255 + ESC J 1, no cut')
    await editPrinter(async () => {
      await page.selectOption('[data-testid=escpos-cut-mode]', 'partial')
    }, { cut: 'partial', feed_mm: 1 })
    log('cut modes: partial GS V 65 16, full BS V 66 40, tear-off ESC J 255 + ESC J 1')

    // ---- Copies from the print dialog ------------------------------------------------------------------------------
    const types = (await api(page, 'GET', '/api/item-types')).json
    const device = types.find((t) => t.name === 'Device') || types[0]
    const serial = `SN-E2E-PRN-${Date.now()}`
    const created = await api(page, 'POST', '/api/items', { item_type_id: device.id, attributes: device.name === 'Device' ? { manufacturer: 'E2E', model: 'Label test', serial } : {} })
    eq(created.status, 200, 'item for the print dialog: ' + JSON.stringify(created.json))
    const item = created.json
    async function printDialog(copies) {
      await page.goto(`${BASE}/items/${item.id}`)
      await page.click('button:has-text("Label")')
      await page.waitForSelector('[data-testid=print-printer]')
      await page.selectOption('[data-testid=print-template]', String(tpl.id))
      await page.selectOption('[data-testid=print-printer]', String(P.id))
      await page.fill('.modal input[type=number]', String(copies))
      eq((await page.innerText('[data-testid=print-submit]')).trim(), 'Print', 'print dialog button for an SRP printer')
      await page.click('[data-testid=print-submit]')
    }
    mark = fake.seq
    await printDialog(3)
    await page.waitForSelector(`.toast.ok:has-text("Sent 3 labels to ${NAME}")`)
    job = await fake.onePrint(mark, 'print dialog, 3 copies')
    checkStatusFirst(job, 'print dialog')
    eq(summary(jobOps(job)), ['init', 'asb(0)', ...Array(3).fill(['raster(72x160)', 'cut-partial(16)']).flat()], '3 copies, a cut after each label')
    checkRasters(job, 154, 409, '3 copies')
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    await editPrinter(async () => {
      await page.selectOption('#pr-cut-each', { label: 'One strip, cut after the last label' })
      await page.fill('#pr-gap', '3')
      const t = await lengthText(page, 'One strip per print')
      assert(t.includes('One strip per print: about 23 mm per label (20 mm label + 3 mm gap), plus 14.5 mm blank at the top and 1 mm feed at the end.'), 'length estimate, one strip: ' + t)
    }, { cut_each: false, gap_mm: 3 })
    mark = fake.seq
    await printDialog(3)
    await page.waitForSelector(`.toast.ok:has-text("Sent 3 labels to ${NAME}")`)
    job = await fake.onePrint(mark, 'print dialog, one strip')
    const gap = 3 * DOTS_PER_MM
    eq(summary(jobOps(job)), ['init', 'asb(0)', `raster(72x${160 + gap})`, `raster(72x${160 + gap})`, 'raster(72x160)', 'cut-partial(16)'],
      'one strip: label + 3 mm gap, twice, then the last label and one cut')
    const strip = checkRasters(job, 154, 409, 'one strip')
    const dashed = []
    for (let y = 160; y < 160 + gap; y++) if (ink(strip[0], y, y + 1)) dashed.push(y)
    eq(dashed, [160 + gap / 2], 'one strip: one dashed line in the middle of the gap')
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    await editPrinter(async () => {
      await page.selectOption('#pr-cut-each', { label: 'Cut after each label' })
    }, { cut_each: true })
    log('copies: 3 labels with 3 cuts; one strip with 2 gaps and 1 cut')

    // ---- Rotate 90°: a label that fits as designed prints upright (not upside down), and the dialog says so ----
    const tall = (await api(page, 'GET', '/api/label-templates')).json.find((t) => t.name === TALL)
    let cur = await getPrinter()
    eq((await api(page, 'PUT', `/api/printers/${P.id}`, { ...cur, options: { ...cur.options, rotate: 90 } })).status, 200, 'Rotate 90')
    await page.goto(`${BASE}/items/${item.id}`)
    await page.click('button:has-text("Label")')
    await page.waitForSelector('[data-testid=print-printer]')
    await page.selectOption('[data-testid=print-printer]', String(P.id))
    await page.selectOption('[data-testid=print-template]', String(tall.id))
    text = norm(await page.innerText('[data-testid=print-fit-note]'))
    assert(text.includes('fits the 40 mm roll as designed, so it prints upright') && text.includes("Rotate setting (90°)"), 'Rotate 90 + 32x40 note: ' + text)
    assert((await page.locator(`[data-testid=print-template] option[value="${tall.id}"]`).innerText()).includes('· prints upright'), 'template option: prints upright')
    mark = fake.seq
    await page.click('[data-testid=print-submit]')
    await page.waitForSelector(`.toast.ok:has-text("Sent 1 label to ${NAME}")`)
    job = await fake.onePrint(mark, 'Rotate 90, 32x40')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'raster(72x320)', 'cut-partial(16)'], 'Rotate 90 + 32x40: 40 mm long, not turned sideways')
    const [upright] = checkRasters(job, 154, 409, 'Rotate 90 + 32x40')
    const qrHalf = ink(upright, 0, 160)?.count || 0
    const textHalf = ink(upright, 160, 320)?.count || 0
    assert(qrHalf > 1.5 * textHalf, `Rotate 90 + 32x40: the QR code must be at the top (top ${qrHalf} dots, bottom ${textHalf}) - upside down?`)
    cur = await getPrinter()
    eq((await api(page, 'PUT', `/api/printers/${P.id}`, { ...cur, options: { ...cur.options, rotate: 0 } })).status, 200, 'Rotate 0 again')
    log('Rotate 90 + Item 32x40: prints upright (QR code on top), the dialog says "prints upright"')
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')

    // ---- Status refusal: the printer is not ready -> error in the UI, nothing printed -------------------------
    allowed = [/status of 409/]
    const refusals = [
      ['cover open', { 2: 0x16 }, 'The printer cover is open. Close it and try again.', 'cover open'],
      ['paper end (paper roll sensor)', { 4: 0x72 }, 'The printer is out of paper. Load a new roll and try again.', 'out of paper'],
      ['printing stopped at paper end', { 2: 0x32 }, 'The printer is out of paper. Load a new roll and try again.', 'out of paper'],
      ['autocutter error', { 3: 0x1a }, 'The printer reports a cutter error.', 'cutter error'],
      ['error', { 2: 0x52 }, 'The printer reports an error (cover, paper or cutter).', 'error'],
    ]
    for (const [what, bytes, message, words] of refusals) {
      fake.status = { 2: 0x12, 3: 0x12, 4: 0x12, ...bytes }
      mark = fake.seq
      text = await rowAction(row, 'printer-test', message)
      await fake.nothingPrinted(mark, `test print with ${what}`)
      assert(await row.locator('[data-testid=printer-result].error').count(), `${what}: shown as an error`)
      mark = fake.seq
      text = await rowAction(row, 'printer-check', `Status: ${words}`)
      await fake.nothingPrinted(mark, `check with ${what}`)
      log(`${what}: refused, nothing printed -`, message)
    }
    fake.status = { 2: 0x16, 3: 0x12, 4: 0x12 } // cover open again, now from the print dialog
    await dismissResult(row)
    mark = fake.seq
    await printDialog(1)
    await page.waitForSelector('[data-testid=print-error]:has-text("The printer cover is open. Close it and try again.")')
    await shot(page, '04-print-dialog-cover-open')
    await fake.nothingPrinted(mark, 'print dialog with the cover open')
    await page.click('.modal-foot button:has-text("Cancel")')
    allowed = []
    fake.status = { 2: 0x12, 3: 0x12, 4: 0x12 }
    log('print dialog with the cover open: error shown in the dialog, nothing printed')

    // ---- A printer that does not answer the status request still prints ----------------------------------
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    fake.silent = true
    mark = fake.seq
    await rowAction(row, 'printer-test', `Test label sent to ${NAME}`)
    job = await fake.onePrint(mark, 'test print, no status answer')
    eq(summary(job.ops.slice(0, 1)), ['status(2)'], 'no answer: QuickIMS asked once and waited')
    eq(summary(jobOps(job)), ['init', 'asb(0)', 'raster(72x160)', 'cut-partial(16)'], 'no answer: printed anyway')
    text = await rowAction(row, 'printer-check', 'status is unknown')
    assert(text.includes('did not answer the status request'), 'check without an answer: ' + text)
    // the print dialog shows that it is working while QuickIMS waits for the printer
    await page.goto(`${BASE}/items/${item.id}`)
    await page.click('button:has-text("Label")')
    await page.waitForSelector('[data-testid=print-printer]')
    await page.selectOption('[data-testid=print-template]', String(tpl.id))
    await page.selectOption('[data-testid=print-printer]', String(P.id))
    mark = fake.seq
    await page.click('[data-testid=print-submit]')
    await page.waitForSelector('[data-testid=print-submit]:has-text("Printing…")', { timeout: 1500 })
    assert(await page.isDisabled('[data-testid=print-submit]'), 'printing: the button is disabled')
    text = norm(await page.innerText('[data-testid=print-progress]'))
    assert(text.startsWith(`Sending to ${NAME} (${PRINTER_HOST}:${PRINTER_PORT})…`) && text.includes('20 seconds'), 'progress text: ' + text)
    await page.waitForSelector(`.toast.ok:has-text("Sent 1 label to ${NAME}")`)
    await fake.onePrint(mark, 'print dialog, no status answer')
    fake.silent = false
    log('no status answer: printed anyway; Check says the status is unknown; the dialog shows "Printing…" meanwhile')

    // ---- An inactive printer stays listed: Edit switches it on again ------------------------------------------
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    await editPrinter(async () => {
      await page.uncheck('[data-testid=printer-active]')
    }, {})
    await row.locator('[data-testid=printer-inactive]').waitFor()
    eq(await row.locator('[data-testid=printer-check]').count(), 0, 'inactive printer: no print actions in its row')
    eq((await getPrinter()).is_active, false, 'saved as inactive')
    const offered = async () => {
      await page.goto(`${BASE}/items/${item.id}`)
      await page.click('button:has-text("Label")')
      await page.waitForSelector('[data-testid=print-printer]')
      const values = await page.$$eval('[data-testid=print-printer] option', (os) => os.map((x) => x.value))
      await page.click('.modal-foot button:has-text("Cancel")')
      return values
    }
    assert(!(await offered()).includes(String(P.id)), 'inactive printer: not offered in the print dialog')
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    await editPrinter(async () => {
      await page.check('[data-testid=printer-active]')
    }, {})
    await row.locator('[data-testid=printer-inactive]').waitFor({ state: 'detached' })
    assert((await offered()).includes(String(P.id)), 'active again: offered in the print dialog')
    log('inactive printer: listed with "inactive", edited, switched on again, offered again')

    // ---- A paper preset there and back centers the window again: no longer calibrated. Chips on a phone ---------
    const SPARE = 'BIXOLON SRP-S300 spare' // inactive, so no print dialog offers it; deleted again below
    for (const p of (await api(page, 'GET', '/api/printers')).json.filter((x) => x.name === SPARE)) await api(page, 'DELETE', `/api/printers/${p.id}`)
    const defaults = (await api(page, 'GET', '/api/printers/escpos-defaults?paper_mm=40&dpi=203')).json
    const spare = (await api(page, 'POST', '/api/printers', {
      name: SPARE, kind: 'escpos_tcp', host: PRINTER_HOST, port: PRINTER_PORT, dpi: 203, is_default: false, is_active: false,
      default_template_id: null, options: { ...defaults.options, offset_x_dots: 150, calibrated: true },
    })).json
    assert(spare?.id && spare.options?.calibrated === true, 'spare printer saved as calibrated: ' + JSON.stringify(spare))
    await page.goto(BASE + '/settings/printers')
    const srow = printerRow(page, SPARE)
    await srow.locator('[data-testid=printer-inactive]').waitFor()
    eq(await srow.locator('[data-testid=printer-uncalibrated]').count(), 0, 'spare printer: calibrated')
    await srow.locator('[data-testid=printer-edit]').click()
    await page.waitForSelector('.modal [data-testid=escpos-cut]')
    await page.click('.modal [data-testid=paper-58]')
    await page.waitForSelector('.modal [data-testid=paper-58].on')
    await page.click('.modal [data-testid=paper-40]')
    await page.waitForSelector('.modal [data-testid=paper-40].on')
    eq(await page.inputValue('#pr-offset'), String((HEAD_DOTS - WIDTH_DOTS) / 2), 'paper 58 mm and back to 40 mm: the window is centered again')
    const sparePut = page.waitForResponse((r) => r.url().endsWith(`/api/printers/${spare.id}`) && r.request().method() === 'PUT')
    await page.click('[data-testid=printer-save]')
    eq((await sparePut).status(), 200, 'spare printer saved')
    await page.click('.modal-foot button:has-text("Close")')
    const S0 = (await api(page, 'GET', '/api/printers')).json.find((x) => x.id === spare.id)
    eq([S0.options.paper_mm, S0.options.offset_x_dots, S0.options.calibrated], [40, (HEAD_DOTS - WIDTH_DOTS) / 2, false], 'paper preset there and back: saved as not calibrated')
    await srow.locator('[data-testid=printer-uncalibrated]').waitFor()
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 800 })
      const chips = await page.evaluate(() => {
        const out = { cut: [], spare: 0 }
        for (const row of document.querySelectorAll('.printer-row')) {
          const name = row.querySelector('.title').firstChild.textContent.trim()
          for (const chip of row.querySelectorAll('.title .chip')) {
            if (name.endsWith('spare')) out.spare++
            const cb = chip.getBoundingClientRect()
            let cut = cb.left < 0 || cb.right > innerWidth
            for (let el = chip.parentElement; el && el !== row; el = el.parentElement) {
              if (getComputedStyle(el).overflowX === 'visible') continue
              const eb = el.getBoundingClientRect()
              if (cb.left < eb.left - 0.5 || cb.right > eb.right + 0.5) cut = true
            }
            if (cut) out.cut.push(`${name}: ${chip.textContent.trim()}`)
          }
        }
        return out
      })
      eq(chips.spare, 2, `${width} px wide: the spare printer shows "inactive" and "not calibrated"`)
      eq(chips.cut, [], `${width} px wide: printer chips cut off`)
      await shot(page, `05-printers-${width}`)
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    eq((await api(page, 'DELETE', `/api/printers/${spare.id}`)).status, 200, 'spare printer deleted')
    log('paper preset 58 mm and back: window centered, not calibrated; at 390 and 360 px no printer chip is cut off')
    await page.goto(BASE + '/settings/printers')
    await page.waitForSelector('text=Network label printers')
    await shot(page, '05-printers')

    // ---- USB on this computer (BIXOLON Web Print SDK), with the stub SDK on 127.0.0.1:SDK_PORT ---------------
    sdk = new StubSdk()
    await sdk.listen()
    await page.click('[data-testid=printer-new]')
    await page.waitForSelector('.modal [data-testid=paper-40].on')
    await page.selectOption('[data-testid=printer-kind]', 'escpos_sdk')
    await page.fill('#pr-name', SDK_NAME)
    // the SDK is a service on the computer that prints: no other host (it would also widen the page's CSP)
    await page.fill('[data-testid=printer-sdk-url]', 'http://192.168.1.10:18080/WebPrintSDK/')
    await page.waitForSelector('[data-testid=printer-sdk-url-error]:has-text("use 127.0.0.1")')
    await page.fill('[data-testid=printer-sdk-url]', `http://127.0.0.1:${SDK_PORT}/WebPrintSDK/`)
    eq(await page.locator('[data-testid=printer-sdk-url-error]').count(), 0, 'SDK address on this computer: no error')
    await page.fill('[data-testid=printer-sdk-name]', 'Printer1')
    await page.selectOption('#pr-tpl', { label: TEMPLATE })
    saved = page.waitForResponse((r) => r.url().endsWith('/api/printers') && r.request().method() === 'POST')
    await page.click('[data-testid=printer-save]')
    eq((await saved).status(), 200, 'save the Web Print SDK printer')
    await page.click('.modal-foot button:has-text("Close")')
    await page.waitForSelector('[data-testid=printer-reload-notice]')
    const S = (await api(page, 'GET', '/api/printers')).json.find((x) => x.name === SDK_NAME)
    const sdkEvents = async () => (await api(page, 'GET', `/api/history?entity_type=item&entity_id=${item.id}`)).json
      .filter((h) => h.action === 'printed' && h.summary.includes(`on ${SDK_NAME} via this computer`)).length
    async function printSdk() {
      await page.click('button:has-text("Label")')
      await page.waitForSelector('[data-testid=print-printer]')
      await page.selectOption('[data-testid=print-template]', String(tpl.id))
      await page.selectOption('[data-testid=print-printer]', String(S.id))
      await page.click('[data-testid=print-submit]')
    }
    // This page was loaded before the printer existed, so its CSP does not allow the SDK yet: the dialog says to
    // reload (an editor cannot save printer settings, and the printer is saved anyway). Nothing is recorded.
    allowed = [/Content Security Policy|Refused to connect/]
    await page.click('.sidebar a[href="/items"]') // in-app navigation: the page (and its CSP) stays
    await page.click(`tr.clickable:has-text("${item.code}")`)
    await page.waitForURL(`${BASE}/items/${item.id}`)
    await page.waitForSelector('button:has-text("Label")')
    await printSdk()
    const perr = page.locator('[data-testid=print-error]')
    await perr.waitFor()
    text = norm(await perr.innerText())
    assert(text.includes(`This page does not allow connections to http://127.0.0.1:${SDK_PORT} yet.`) && text.includes(RELOAD_HINT)
      && !/save/i.test(text), 'print before the reload: ' + text)
    eq(sdk.jobs.length, 0, 'nothing reached the SDK')
    eq(await sdkEvents(), 0, 'nothing printed, nothing in the history')
    await perr.locator('button:has-text("Reload page")').click()
    await page.waitForLoadState('load')
    allowed = []
    // after the reload: printed through the SDK, then recorded once
    await page.waitForSelector('button:has-text("Label")')
    await printSdk()
    await page.waitForSelector(`.toast.ok:has-text("Sent 1 label to ${SDK_NAME}")`)
    eq(sdk.jobs.length, 1, 'one job reached the SDK')
    eq(summary(decode(sdk.jobs[0])), ['init', 'asb(0)', 'raster(72x160)', 'cut-partial(16)'], 'the SDK got the ESC/POS job')
    eq(await sdkEvents(), 1, 'the SDK printed it: one history entry')
    // the SDK reports a printer problem: nothing printed, nothing recorded
    sdk.result = 'printer cover open'
    await printSdk()
    await page.waitForSelector('[data-testid=print-error]:has-text("The printer cover is open")')
    await page.click('.modal-foot button:has-text("Cancel")')
    eq(await sdkEvents(), 1, 'cover open: no history entry')
    sdk.result = 'success'
    await sdk.close() // from now on the SDK is "not running"
    log('Web Print SDK: only 127.0.0.1 addresses; before a reload the dialog says to reload; history only after the SDK printed')

    // ---- Phone (390 x 844) ---------------------------------------------------------------------------------
    phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true })
    const phone = await phoneCtx.newPage()
    watch(phone)
    await login(phone)
    // Administration: the sections are a select on a phone, so Printers is never off-screen
    await phone.locator('.bottomnav a', { hasText: 'More' }).click()
    await phone.click('.modal .list-item:has-text("Administration")')
    const section = phone.locator('[data-testid=settings-section]')
    await section.waitFor()
    const sb = await section.boundingBox()
    assert(sb && sb.x >= 0 && sb.x + sb.width <= 390 && sb.y + sb.height <= 844, 'phone: the section select is on screen ' + JSON.stringify(sb))
    assert((await section.locator('option').allInnerTexts()).map((t) => t.trim()).includes('Printers'), 'phone: Printers is a section')
    await section.selectOption('/settings/printers')
    await phone.waitForURL(/\/settings\/printers$/)
    await phone.waitForSelector('text=Network label printers')
    // the closed Connection select shows which connection is chosen
    await phone.click('[data-testid=printer-new]')
    await phone.waitForSelector('.modal [data-testid=paper-40].on')
    for (const kind of ['escpos_tcp', 'escpos_usb', 'escpos_sdk']) {
      await phone.selectOption('[data-testid=printer-kind]', kind)
      const m = await phone.evaluate(() => {
        const sel = document.querySelector('[data-testid=printer-kind]')
        const cs = getComputedStyle(sel)
        const c = document.createElement('canvas').getContext('2d')
        c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const t = sel.options[sel.selectedIndex].text
        return { t, width: c.measureText(t).width, avail: sel.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) }
      })
      assert(m.width <= m.avail, `phone: "${m.t}" (${Math.round(m.width)} px) fits the closed select (${Math.round(m.avail)} px)`)
    }
    await phone.click('.modal-foot button:has-text("Close")')
    // a toast while a bottom sheet is open sits at the top, not over the sheet's buttons
    const prow = printerRow(phone, NAME)
    await prow.locator('[data-testid=printer-edit]').click()
    await phone.waitForSelector('.modal [data-testid=escpos-cut]')
    await phone.fill('#pr-feed', '99') // more than 50 mm: the server refuses it
    allowed = [/status of 400/]
    await phone.click('[data-testid=printer-save]')
    const errToast = phone.locator('.toast.err', { hasText: 'Feed before cut must be between' })
    await errToast.waitFor()
    const tb = await errToast.boundingBox()
    assert(tb.y < 150, 'phone: with a sheet open the toast is at the top, y = ' + tb.y)
    assert(await uncovered(phone, '[data-testid=printer-save]'), 'phone: the Save button is not covered by the toast')
    allowed = []
    await phone.click('.modal-foot button:has-text("Close")')
    // calibration steps on a phone: no toast over the instructions
    await prow.locator('[data-testid=printer-calibrate]').click()
    await phone.waitForSelector('[data-testid=calibrate-step-1]')
    mark = fake.seq
    await phone.click('[data-testid=calibrate-print]')
    await phone.waitForSelector('[data-testid=calibrate-step-2]')
    await fake.onePrint(mark, 'phone: alignment print')
    await phone.fill('[data-testid=calibrate-left]', '3')
    await phone.fill('[data-testid=calibrate-right]', '3.5')
    mark = fake.seq
    await phone.click('[data-testid=calibrate-save-print]')
    await phone.waitForSelector('[data-testid=calibrate-step-3]:has-text("The frame was printed again")', { timeout: 30000 })
    await fake.onePrint(mark, 'phone: second alignment print')
    eq(await toastsOver(phone, '[data-testid=calibrate-step-3] p'), 0, 'phone: no toast over calibration step 3')
    await shot(phone, '06-phone-calibrate-step3')
    await phone.click('.modal-foot button:has-text("Done")')
    // the print dialog's Web Print SDK error is not hidden by a toast
    allowed = [/ERR_CONNECTION_REFUSED|Failed to load resource/]
    await phone.goto(`${BASE}/items/${item.id}`)
    await phone.click('button:has-text("Label")')
    await phone.waitForSelector('[data-testid=print-printer]')
    await phone.selectOption('[data-testid=print-printer]', String(S.id))
    await phone.click('[data-testid=print-submit]')
    await phone.waitForSelector('[data-testid=print-error]:has-text("Web Print SDK is not running on this computer.")', { timeout: 30000 })
    eq(await toastsOver(phone, '[data-testid=print-error]'), 0, 'phone: no toast over the print error')
    await shot(phone, '07-phone-sdk-down')
    await phone.click('.modal-foot button:has-text("Cancel")')
    allowed = []
    eq(await sdkEvents(), 1, 'SDK not running: no history entry')
    log('phone: section select, short connection names, toasts at the top over sheets, none over calibration or the print error')
  } catch (e) {
    console.error('PRINTER E2E FAILED:', e.message)
    process.exitCode = 1
  } finally {
    if (signedIn) {
      try { // remove the printers that point at the fake printer and the stub SDK (they stop now)
        const printers = (await api(page, 'GET', '/api/printers')).json || []
        for (const p of printers.filter((x) => (x.host === PRINTER_HOST && x.port === PRINTER_PORT) || x.name === SDK_NAME)) {
          await api(page, 'DELETE', `/api/printers/${p.id}`)
        }
      } catch (e) {
        console.error('cleanup failed:', e.message)
      }
    }
    await phoneCtx?.close()
    await browser.close()
    await fake.close()
    await sdk?.close().catch(() => {})
    log(`fake printer stopped after ${fake.seq} connections`)
  }
  if (errors.length) {
    console.log('Browser errors:\n  ' + errors.join('\n  '))
    process.exitCode = 1
  }
  if (!process.exitCode) log('PRINTER E2E OK')
})()
