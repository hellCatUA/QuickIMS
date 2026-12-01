// End-to-end test of the label editor and of the label a status chooses (design v2, F4), with a fake BIXOLON SRP-S300
// (e2e/fake-srp.cjs) as this device's label printer and the simulated Honeywell 1960g in USB Serial (COM) mode
// (e2e/honeywell-sim.js):
//   1. Administration → Label templates → "Add 40 mm roll templates"; "Item 32x20 - 40 mm roll" opens with the printer
//      line "Fits the 32 mm print width ✓" and closes without a question when nothing was changed.
//   2. Mouse: the type text dragged 5 mm to the right snaps to the 0.5 mm grid, a guide shows at the QR code's edge
//      while it is dragged there, and the saved x grows by 5 ± 0.5 mm.
//   3. The name text resized with a corner handle, Undo, Redo; Escape deselects without closing the editor.
//   4. + Field: Escape in the field picker closes only the picker (the dialog, the editor and its edits stay);
//      Category → Category short name adds an element without typing {{…}}.
//   5. A COM scan of an item's QuickIMS label previews the label with that item: the layout check prints its
//      category's short name. A QR code made too small shows "QR code too small for … - make it bigger" on the element,
//      its chip and in the inspector. Saved: the new element is {{category.short}}, without the editor's own keys.
//   6. Unsaved changes: Close asks "Discard changes to this template?" - Keep editing, Escape asks again, Discard
//      closes and nothing is saved.
//   7. A phone (390 × 844, touch): the type text dragged 5 mm to the right with a finger → saved x + 5 ± 0.5 mm; the
//      handles take a 44 px finger, also at the label's edge; no sideways scrolling.
//   8. Administration → Statuses → RMA → "Add the RMA 32×40 template" adds "Item RMA 32x40 - 40 mm roll" and chooses
//      it; Save; the template's editor then says "Used by: Status RMA".
//   9. The print dialog's "Use as default on this device" remembers the everyday 32x20 template (one label of 160 rows).
//  10. Administration → Workflows → RMA: "Print label after the change" = Automatically, template Automatic.
//  11. The RMA workflow: after the item is scanned (COM) and its fault entered, the item is in RMA and its label prints
//      by itself: one label 256 dots wide and 320 rows - the RMA template, chosen by the item's new status. A build
//      whose workflow editor has no "Print label after the change" (the transition print comes with Lane B's
//      TransitionRunner) skips step 10 and this print, and says so.
//  12. The item's print dialog opens on "Automatic – Item RMA 32x40 (status RMA)" although this device remembers the
//      everyday template; the preview and the print are 256 × 320 dots, and the label has the status, the code, the
//      RMA number, the fault and "To vendor <the tracking number>" (the newest one), each whole.
//
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8897 SHOTS=/tmp/shots node e2e/label-editor.cjs
//
// It signs in with QUICKIMS_USER (default admin) / PASS (default correct-horse-1), like tour.cjs; it does not read $USER,
// which shells set to your own login name. A fresh instance needs that account: run e2e/smoke.cjs on it first, or start
// the server on a new data directory with ADMIN_USERNAME / ADMIN_PASSWORD (it then marks First Setup as complete itself,
// as e2e/scanner.cjs does).
//   PRINTER_PORT (default 8897), PRINTER_HOST (default 127.0.0.1): where the fake SRP-S300 listens. The QuickIMS server
//   connects to it there, so run the server on the same machine.
// Everything it creates gets a new name on every run (a category, items, a printer). At the end it puts the "Item 32x20 -
// 40 mm roll" template, the RMA status and the RMA workflow back, removes its printer and - when this run added it -
// the RMA template, so it can run again on the same instance and the other E2E scripts find the seeded settings. The
// items and the category it creates stay. Fails on any JavaScript error.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { FakeSRP, checkLabels } = require('./fake-srp.cjs')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const PRINTER_PORT = Number(process.env.PRINTER_PORT || 8897)
const PRINTER_HOST = process.env.PRINTER_HOST || '127.0.0.1'
const SIM_PATH = path.join(__dirname, 'honeywell-sim.js')
const RUN = Date.now().toString(36).toUpperCase() // makes this run's names unique
const T20 = 'Item 32x20 - 40 mm roll' // QR code on the left, 32 x 20 mm = 256 x 160 dots at 203 dpi
const RMA_TEMPLATE = 'Item RMA 32x40 - 40 mm roll' // preset rma40, 256 x 320 dots
const TYPE_TEXT = 4 // the 32x20 template's {{type}} text: 0.6 mm from the left, no guide within 1.5 mm when moved 5 mm
const NAME_TEXT = 1 // its {{name}} text
const SHORT = `SW${RUN.slice(-4)}` // the short name of this run's category
const UPS = '1Z999AA10123456784' // a UPS sample number with a valid check digit
const DESKTOP = { width: 1280, height: 860 }
const PHONE = { width: 390, height: 844 }

const log = (...a) => console.log('•', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tid = (id) => `[data-testid="${id}"]`
const near = (got, want, eps, what) => assert.ok(Math.abs(got - want) <= eps + 1e-9, `${what}: ${got}, expected ${want} ± ${eps}`)
const errors = []
let current = null // the page of the running step (screenshot on failure)

async function step(name, fn) {
  const t0 = Date.now()
  try {
    await fn()
  } catch (e) {
    if (current) await shot(current, `FAIL-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 50)}`, true).catch(() => {})
    e.message = `${name}: ${e.message}`
    throw e
  }
  log(`${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
}

async function shot(page, name, fullPage = false) {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `label-editor-${name}.png`), fullPage })
}

function watch(page) {
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  // 401: the app asks for the session before signing in
  page.on('console', (m) => m.type() === 'error' && !/401|ERR_INTERNET/.test(m.text()) && errors.push(`${page.url()}: ${m.text()}`))
}

// ---- browser helpers -----------------------------------------------------------------------------------------------
/** fetch() as the signed-in user, with the CSRF token -> {status, json}. */
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json().catch(() => null) }
  }, { method, url, body })
}
async function apiOk(page, method, url, body) {
  const r = await api(page, method, url, body)
  assert.ok(r.status < 300, `${method} ${url}: ${r.status} ${JSON.stringify(r.json)}`)
  return r.json
}
async function waitFor(what, fn, timeout = 10000) {
  const end = Date.now() + timeout
  for (;;) {
    if (await fn()) return
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}
const templateNamed = async (page, name) => (await apiOk(page, 'GET', '/api/label-templates')).find((t) => t.name === name)

async function newContext(browser, { sim = false, phone = false } = {}) {
  const context = await browser.newContext({ viewport: phone ? PHONE : DESKTOP, hasTouch: phone, isMobile: phone, deviceScaleFactor: 1 })
  if (sim) {
    await context.addInitScript({ path: SIM_PATH })
    await context.addInitScript((o) => window.QimsHoneywellSim.installMockSerial(o), { latencyMs: 2, granted: true })
  }
  return context
}

async function signIn(page) {
  await page.goto(BASE + '/login?manual=1') // the local form also where single sign-on signs in automatically
  await page.fill('#u', USER)
  await page.fill('#p', PASS)
  await page.click('button[type=submit]')
  await page.waitForFunction(() => !location.pathname.startsWith('/login') || !!document.querySelector('[data-testid="login-local"] .error'), null, { timeout: 15000 }).catch(() => {})
  const state = await page.evaluate(async () => ({
    signedIn: (await fetch('/api/me')).ok,
    status: await fetch('/api/setup/status').then((r) => r.json()).catch(() => null),
  }))
  if (!state.signedIn) {
    if (state.status?.has_admin === false) throw new Error(`${BASE} has no administrator yet: run e2e/smoke.cjs on it first, or start the server with ADMIN_USERNAME and ADMIN_PASSWORD`)
    throw new Error(`Sign-in as "${USER}" failed: set QUICKIMS_USER and PASS (the script does not read $USER)`)
  }
}

// ---- the simulated COM scanner (window.__qimsSim) ------------------------------------------------------------------
const comScan = (page, value) => page.evaluate((v) => window.__qimsSim.scan(v), value)
/** Wait until the scanner's traffic (commands, replies) has been quiet for `quiet` ms. */
async function settle(page, quiet = 400, max = 10000) {
  const start = Date.now()
  let last = null
  let since = Date.now()
  while (Date.now() - start < max) {
    const sig = await page.evaluate(() => {
      const s = window.__qimsSim
      const at = (a) => (a && a.length ? a[a.length - 1].at : 0)
      return [at(s.commands), at(s.rxLog), at(s.txLog)].join('/')
    })
    if (sig !== last) {
      last = sig
      since = Date.now()
    } else if (Date.now() - since >= quiet) return
    await sleep(80)
  }
}
/** The COM scanner is connected on this page (top bar) and quiet. */
async function scannerReady(page) {
  await page.waitForFunction(() => /COM scanner: Ready/.test(document.querySelector('[data-testid="topbar-scanner"]')?.getAttribute('title') || ''), null, { timeout: 15000 })
  await settle(page)
}

// ---- the label editor ----------------------------------------------------------------------------------------------
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The row of the template list whose name is exactly `name` (its "default" chip aside). */
const templateRow = (page, name) => page.locator('.list-item').filter({ has: page.locator('.title', { hasText: new RegExp(`^\\s*${escRe(name)}\\s*(default)?\\s*$`) }) })
async function openEditor(page, name) {
  await page.goto(BASE + '/settings/labels')
  await templateRow(page, name).locator('button[title="Edit"]').click()
  await page.waitForSelector(tid('label-editor'))
  await page.waitForSelector(`${tid('label-canvas')} img.lc-img`, { timeout: 15000 }) // the first layout check is in
}
async function saveEditor(page) {
  const answer = page.waitForResponse((r) => /^\/api\/label-templates(\/\d+)?$/.test(new URL(r.url()).pathname) && ['PUT', 'POST'].includes(r.request().method()))
  await page.click(tid('label-save'))
  const r = await answer
  assert.equal(r.status(), 200, `Save answered ${r.status()}: ${await r.text().catch(() => '')}`)
  await page.waitForSelector(`${tid('label-save')}:not([disabled])`) // saved and the bootstrap reloaded
}
/** Close; nothing was changed, so the editor closes without a question. */
async function closeEditor(page) {
  await page.click('.modal-foot button:has-text("Close")')
  try {
    await page.waitForSelector(tid('label-editor'), { state: 'detached', timeout: 5000 })
  } catch {
    throw new Error((await page.locator(tid('label-discard')).count()) ? 'Close asked "Discard changes to this template?" although nothing was changed' : 'the editor did not close')
  }
}
const chips = (page) => page.locator(`${tid('element-chips')} .ec-chip`)
const numberIn = async (page, sel) => Number(await page.inputValue(sel))
/** Pixels per millimeter of the canvas. */
const scaleOf = (page, widthMm) => page.$eval(tid('label-canvas'), (c, w) => c.getBoundingClientRect().width / w, widthMm)
const center = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
async function mouseDrag(page, from, to, { steps = 12, release = true } = {}) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let k = 1; k <= steps; k++) await page.mouse.move(from.x + ((to.x - from.x) * k) / steps, from.y + ((to.y - from.y) * k) / steps)
  if (release) await page.mouse.up()
}
/** A finger: touch events through the DevTools protocol (the page sees pointer events of type touch). */
async function touchDrag(page, cdp, from, to, steps = 12) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] })
  for (let k = 1; k <= steps; k++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + ((to.x - from.x) * k) / steps, y: from.y + ((to.y - from.y) * k) / steps }] })
    await sleep(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}
/** Every answer of the layout check (POST /api/labels/layout) this page gets, in order. */
function recordLayouts(page) {
  const list = []
  page.on('response', async (r) => {
    if (r.request().method() !== 'POST' || new URL(r.url()).pathname !== '/api/labels/layout' || r.status() !== 200) return
    try {
      list.push(await r.json())
    } catch {
      /* the page went on */
    }
  })
  return list
}
const layoutTexts = (lay) => (lay?.elements || []).map((e) => e.text).filter((t) => typeof t === 'string')

// ---- printing ------------------------------------------------------------------------------------------------------
async function openPrintDialog(page, itemId) {
  await page.goto(`${BASE}/items/${itemId}`)
  await page.click('button:text-is("Label")')
  await page.waitForSelector(tid('print-template'))
  await page.waitForSelector('.modal .label-preview img', { timeout: 15000 })
}
/** The print dialog's first template option (Automatic) reads `want` once the preview has said which template it is. */
async function automaticReads(page, want) {
  try {
    await page.waitForFunction((w) => document.querySelector('[data-testid="print-template"] option')?.textContent.trim() === w, want, { timeout: 10000 })
  } catch {
    const got = await page.locator(`${tid('print-template')} option`).first().innerText()
    throw new Error(`the first template option reads "${got.trim()}", expected "${want}"`)
  }
}
async function printNow(page, printerName) {
  await page.click(tid('print-submit'))
  await page.waitForSelector(`.toast.ok:has-text("Sent 1 label to ${printerName}")`, { timeout: 30000 })
  await page.waitForSelector('.modal', { state: 'detached' })
}

;(async () => {
  const fake = new FakeSRP({ port: PRINTER_PORT, host: PRINTER_HOST })
  await fake.listen()
  const browser = await chromium.launch()
  const context = await newContext(browser, { sim: true })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  watch(page)
  current = page
  const layouts = recordLayouts(page)
  const restore = [] // what to put back at the end, newest first

  try {
    await signIn(page)
    log('signed in as', USER, '- this run:', RUN)
    let printer
    let win // the printable window of the fake SRP-S300: [first, last] dot
    let t20 // the 32x20 template as it was stored at the start
    let category
    let itemSw
    let itemRma
    let itemPlain
    let rmaStatus
    let rmaWorkflow

    // ---- setup ---------------------------------------------------------------------------------------------------------
    await step('setup: the 40 mm roll templates, a category with a short name, items, the SRP-S300 as this device\'s printer, the COM scanner', async () => {
      await apiOk(page, 'POST', '/api/setup/complete') // a fresh instance started with ADMIN_USERNAME / ADMIN_PASSWORD
      // Administration → Label templates → Add 40 mm roll templates (a fresh database has them already: the button
      // then only offers to make them the defaults, which this test does not want)
      await page.goto(BASE + '/settings/labels')
      await page.click(tid('add-roll40-templates'))
      await page.waitForSelector(tid('preset-templates'))
      const add = page.locator(tid('preset-add'))
      if (/^\s*Add \d+ templates?/.test(await add.innerText()) && (await add.isEnabled())) {
        await add.click()
        await page.waitForSelector('.toast.ok:has-text("Added")')
      } else await page.click('.modal-foot button:has-text("Cancel")')
      await page.waitForSelector(tid('preset-templates'), { state: 'detached' })
      t20 = await templateNamed(page, T20)
      assert.ok(t20, `the template "${T20}" exists`)
      assert.equal(t20.elements[TYPE_TEXT].text, '{{type}}', 'the 32x20 template has its type text in place 5')
      restore.unshift(() => api(page, 'PUT', `/api/label-templates/${t20.id}`, t20))

      const boot = await apiOk(page, 'GET', '/api/bootstrap')
      const device = boot.item_types.find((t) => t.name === 'Device')
      const equipment = boot.categories.find((c) => c.name === 'Equipment')
      rmaStatus = boot.statuses.find((s) => s.name === 'RMA')
      rmaWorkflow = boot.workflows.find((w) => w.name === 'RMA' && w.kind === 'transition')
      assert.ok(device && rmaStatus && rmaWorkflow, 'the seeded Device type, RMA status and RMA workflow')
      restore.unshift(() => api(page, 'PUT', `/api/statuses/${rmaStatus.id}`, rmaStatus))
      restore.unshift(() => api(page, 'PUT', `/api/workflows/${rmaWorkflow.id}`, rmaWorkflow))
      category = await apiOk(page, 'POST', '/api/categories', { name: `E2E switches ${RUN}`, parent_id: equipment?.id ?? null, short_name: SHORT, icon: 'lan', fields: [] })
      assert.equal(category.short_name, SHORT)
      const item = (extra) => apiOk(page, 'POST', '/api/items', { item_type_id: device.id, ...extra })
      itemSw = await item({ category_id: category.id, attributes: { manufacturer: 'Ubiquiti', model: 'USW-Lite-8', serial: `SN-LE-SW-${RUN}` } })
      itemRma = await item({ attributes: { manufacturer: 'Ubiquiti', model: 'U6-Lite', serial: `SN-LE-RMA-${RUN}` } })
      itemPlain = await item({ attributes: { manufacturer: 'Ubiquiti', model: 'U6-Pro', serial: `SN-LE-P-${RUN}` } })

      const defaults = await apiOk(page, 'GET', '/api/printers/escpos-defaults?paper_mm=40&dpi=203&kind=escpos_tcp')
      printer = await apiOk(page, 'POST', '/api/printers', {
        name: `SRP-S300 labels ${RUN}`, kind: 'escpos_tcp', host: PRINTER_HOST, port: PRINTER_PORT, dpi: 203, is_default: false, is_active: true,
        options: { ...defaults.options },
      })
      restore.unshift(() => api(page, 'DELETE', `/api/printers/${printer.id}`))
      win = [printer.options.offset_x_dots, printer.options.offset_x_dots + printer.options.print_width_dots - 1]
      assert.equal(printer.options.print_width_dots, 256, 'the 40 mm roll prints 256 dots')

      // This device → Printing: the SRP-S300
      await page.goto(BASE + '/me')
      await page.locator('.field', { has: page.locator('label', { hasText: 'Default printer on this device' }) }).locator('select').selectOption(String(printer.id))
      await waitFor('the device printer to be saved', () => page.evaluate((id) => JSON.parse(localStorage.getItem('qims.device') || '{}').printerId === id, printer.id))
      // Scanner settings: connect the COM scanner once; later pages connect to it by themselves
      await page.goto(BASE + '/me/scanner')
      await page.waitForSelector(tid('scanner-status'))
      if (!/Ready/.test(await page.innerText(tid('scanner-status')))) await page.click(tid('scanner-connect'))
      await page.waitForFunction(() => /Ready/.test(document.querySelector('[data-testid="scanner-status"]')?.textContent || ''), null, { timeout: 15000 })
      await settle(page)
    })

    // ---- 1. the editor opens; closing without a change asks nothing -------------------------------------------------
    await step('1. the 32x20 template opens with "Fits the 32 mm print width ✓" and closes without a question', async () => {
      await openEditor(page, T20)
      const line = (await page.innerText(tid('label-printer-line'))).trim()
      assert.equal(line, `Printer: ${printer.name} (this device) · 203 dpi · Fits the 32 mm print width ✓`)
      assert.equal(await chips(page).count(), t20.elements.length, 'one chip per element')
      await shot(page, '1-editor')
      await closeEditor(page)
      await openEditor(page, T20)
      await page.keyboard.press('Escape') // nothing selected, nothing changed: Escape closes too
      await page.waitForSelector(tid('label-editor'), { state: 'detached', timeout: 5000 })
    })

    // ---- 2. drag with the mouse ------------------------------------------------------------------------------------
    await step('2. mouse: the type text dragged 5 mm right snaps to 0.5 mm, a guide shows at the QR code\'s edge, saved x + 5 ± 0.5', async () => {
      await openEditor(page, T20)
      await page.click(tid('label-snap-0.5'))
      const before = t20.elements[TYPE_TEXT]
      const scale = await scaleOf(page, t20.width_mm)
      const from = center(await page.locator(tid(`label-el-${TYPE_TEXT}`)).boundingBox())
      await mouseDrag(page, from, { x: from.x + 5 * scale, y: from.y })
      near(await numberIn(page, tid('inspector-x')), before.x + 5, 0.5, 'x after the drag')
      // while dragging its left edge near the QR code's right edge (15.2 mm), a guide shows there
      const x1 = await numberIn(page, tid('inspector-x'))
      const from2 = center(await page.locator(tid(`label-el-${TYPE_TEXT}`)).boundingBox())
      await mouseDrag(page, from2, { x: from2.x + (15.0 - x1) * scale, y: from2.y }, { release: false })
      const guide = await page.evaluate(() => {
        const g = document.querySelector('.lc-guide.v')
        const c = document.querySelector('[data-testid="label-canvas"]').getBoundingClientRect()
        return g ? g.getBoundingClientRect().left - c.left : null
      })
      await shot(page, '2-guide')
      await page.mouse.move(from2.x, from2.y, { steps: 6 }) // back to where it was: this drag changes nothing
      await page.mouse.up()
      assert.ok(guide !== null, 'a vertical guide while dragging')
      near(guide / scale, 15.2, 0.1, 'the guide (mm from the left)')
      near(await numberIn(page, tid('inspector-x')), x1, 0.001, 'x after the drag back')
      await saveEditor(page)
      const after = (await templateNamed(page, T20)).elements[TYPE_TEXT]
      near(after.x, before.x + 5, 0.5, 'the saved x')
      assert.equal(Math.round(after.x * 2), after.x * 2, `on the 0.5 mm grid: ${after.x}`)
      assert.equal(after.w, before.w, 'the width is unchanged')
      assert.equal(after.text, before.text, 'the same element')
      await closeEditor(page) // saved: no question
    })

    // ---- 3. resize, Undo, Redo, Escape ----------------------------------------------------------------------------------
    let w1 // the name text's width after the resize (the editor stays open for steps 4 and 5)
    await step('3. resize the name text with a corner handle, Undo, Redo; Escape deselects without closing', async () => {
      await openEditor(page, T20)
      await page.click(tid(`element-chip-${NAME_TEXT}`))
      await page.waitForSelector(tid('inspector-text'))
      const scale = await scaleOf(page, t20.width_mm)
      const w0 = await numberIn(page, tid('inspector-w'))
      const h0 = await numberIn(page, tid('inspector-h'))
      const handle = center(await page.locator(`${tid(`label-el-${NAME_TEXT}`)} ${tid('label-handle-se')}`).boundingBox())
      await mouseDrag(page, handle, { x: handle.x - 3 * scale, y: handle.y - 2 * scale })
      w1 = await numberIn(page, tid('inspector-w'))
      const h1 = await numberIn(page, tid('inspector-h'))
      assert.ok(w1 < w0 - 2 && h1 < h0 - 1, `resized: ${w0} x ${h0} -> ${w1} x ${h1} mm`)
      await page.click(tid('label-undo'))
      assert.equal(await numberIn(page, tid('inspector-w')), w0, 'Undo: the width before')
      assert.equal(await numberIn(page, tid('inspector-h')), h0, 'Undo: the height before')
      await page.click(tid('label-redo'))
      assert.equal(await numberIn(page, tid('inspector-w')), w1, 'Redo: the new width')
      assert.equal(await numberIn(page, tid('inspector-h')), h1, 'Redo: the new height')
      await page.focus(tid('label-canvas'))
      await page.keyboard.press('Escape')
      await page.waitForSelector(tid('label-inspector-hint'))
      assert.equal(await page.locator(tid('label-editor')).count(), 1, 'Escape deselected, the editor stays')
      assert.equal(await page.locator(tid('label-discard')).count(), 0, 'and asks nothing')
    })

    // ---- 4. + Field ---------------------------------------------------------------------------------------------------
    await step('4. + Field: Escape in the field picker closes only the picker; Category → Category short name adds an element', async () => {
      // Escape in the field picker (it opens at once) closes only the picker
      const n0 = await chips(page).count()
      await page.click(tid('label-add-field'))
      await page.waitForSelector(tid('field-picker-sheet'))
      await page.keyboard.press('Escape')
      await page.waitForSelector(tid('field-picker-sheet'), { state: 'detached' })
      assert.equal(await page.locator(tid('add-field-dialog')).count(), 1, 'Escape in the picker: the add-field dialog stays')
      assert.equal(await page.locator(tid('label-editor')).count(), 1, 'Escape in the picker: the editor stays')
      // Category → Category short name
      await page.click(`${tid('add-field-dialog')} ${tid('field-picker')}`)
      await page.waitForSelector(tid('field-picker-sheet'))
      await page.click(`${tid('field-picker-sheet')} [data-source=category]`)
      await page.click(`${tid('field-picker-sheet')} .fp-field:has-text("Category short name")`)
      await page.waitForSelector(tid('field-picker-sheet'), { state: 'detached' })
      assert.equal(await page.getAttribute(tid('add-field-as-text'), 'aria-checked'), 'true', 'shown as text')
      await shot(page, '4-add-field')
      await page.click(tid('add-field-add'))
      await page.waitForSelector(tid('add-field-dialog'), { state: 'detached' })
      assert.equal(await chips(page).count(), n0 + 1, 'one element more')
      assert.equal((await chips(page).last().innerText()).trim(), 'Category short name', 'its chip')
      await page.waitForSelector(tid('inspector-text')) // the new element is selected
      // the edits made before stay
      await page.click(tid(`element-chip-${NAME_TEXT}`))
      assert.equal(await numberIn(page, tid('inspector-w')), w1, 'the resized width is still there')
    })

    // ---- 5. preview with a real item by a COM scan; a QR code too small; save ------------------------------------------
    await step('5. a COM scan of an item\'s label previews it (its category\'s short name); a too-small QR warns; saved {{category.short}}', async () => {
      await scannerReady(page)
      const mark = layouts.length
      await comScan(page, itemSw.code)
      await page.waitForSelector(tid('label-preview-chip'), { timeout: 10000 })
      const chip = await page.innerText(tid('label-preview-chip'))
      assert.ok(chip.includes(itemSw.code), `the preview chip names the item: ${chip}`)
      await waitFor(`a layout check that prints the short name ${SHORT}`, () => layouts.slice(mark).some((l) => layoutTexts(l).includes(SHORT)), 15000)
      assert.ok(new URL(page.url()).pathname === '/settings/labels', `the scan stayed in the editor: ${page.url()}`)
      await shot(page, '5-item-preview')

      // a QR code too small for its content
      await page.click(tid('element-chip-0'))
      await page.waitForSelector(tid('inspector-qr'))
      const size0 = await numberIn(page, '[id$="-qsize"]')
      await page.fill('[id$="-qsize"]', '2')
      await page.waitForSelector(`${tid('element-chip-0')} .ec-warn`, { timeout: 10000 })
      const notes = await page.innerText(tid('inspector-warnings'))
      assert.match(notes, /QR code too small for \d+ characters - make it bigger/, 'the inspector says why')
      assert.equal(await page.locator(`${tid('label-el-0')}.warn`).count(), 1, 'the element is marked on the canvas')
      await shot(page, '5-qr-too-small')
      await page.click(tid('label-undo'))
      await waitFor('the QR code back at its size', async () => (await numberIn(page, '[id$="-qsize"]')) === size0)
      await page.waitForSelector(`${tid('element-chip-0')} .ec-warn`, { state: 'detached', timeout: 10000 })

      await saveEditor(page)
      const saved = await templateNamed(page, T20)
      assert.equal(saved.elements.length, t20.elements.length + 1, 'saved with the new element')
      const added = saved.elements[saved.elements.length - 1]
      assert.equal(added.type, 'text')
      assert.equal(added.text, '{{category.short}}', 'the field as the template stores it')
      assert.equal(saved.elements[0].size, t20.elements[0].size, 'the QR code size as before (undone)')
      assert.ok(saved.elements.every((e) => !Object.keys(e).some((k) => k.startsWith('_'))), 'no editor-only keys saved')
      await closeEditor(page)
    })

    // ---- 6. unsaved changes -----------------------------------------------------------------------------------------
    await step('6. unsaved changes: Close asks "Discard changes to this template?"; Keep editing; Escape asks again; Discard', async () => {
      const stored = await templateNamed(page, T20)
      await openEditor(page, T20)
      if (!(await page.locator('#lt-name').isVisible())) await page.click(tid('label-meta-toggle'))
      await page.fill('#lt-name', `${T20} (edited)`)
      await page.click('.modal-foot button:has-text("Close")')
      await page.waitForSelector(tid('label-discard'))
      assert.equal((await page.innerText(`${tid('label-discard')} .ps-title`)).trim(), 'Discard changes to this template?')
      await shot(page, '6-discard')
      await page.click(tid('label-keep-editing'))
      await page.waitForSelector(tid('label-discard'), { state: 'detached' })
      assert.equal(await page.inputValue('#lt-name'), `${T20} (edited)`, 'Keep editing keeps the edit')
      await page.keyboard.press('Escape') // nothing selected, the name box has the focus
      await page.waitForSelector(tid('label-discard'))
      await page.click(tid('label-discard-yes'))
      await page.waitForSelector(tid('label-editor'), { state: 'detached' })
      assert.deepEqual(await templateNamed(page, T20), stored, 'nothing was saved')
    })

    // ---- 7. a phone with a finger ------------------------------------------------------------------------------------------
    await step('7. phone 390 × 844 with touch: the type text dragged 5 mm right with a finger → saved x + 5 ± 0.5; 44 px handles', async () => {
      const stored = await templateNamed(page, T20)
      stored.elements[TYPE_TEXT] = { ...t20.elements[TYPE_TEXT] } // back where the template had it
      await apiOk(page, 'PUT', `/api/label-templates/${stored.id}`, stored)
      const phone = await newContext(browser, { phone: true })
      const pp = await phone.newPage()
      pp.setDefaultTimeout(15000)
      watch(pp)
      current = pp
      try {
        const cdp = await phone.newCDPSession(pp)
        await signIn(pp)
        await openEditor(pp, T20)
        const before = t20.elements[TYPE_TEXT]
        const scale = await scaleOf(pp, t20.width_mm)
        assert.ok(scale > 8, `the label fills the phone's width: ${scale.toFixed(1)} px per mm`)
        const box = pp.locator(tid(`label-el-${TYPE_TEXT}`))
        await box.scrollIntoViewIfNeeded()
        const from = center(await box.boundingBox())
        await touchDrag(pp, cdp, from, { x: from.x + 5 * scale, y: from.y })
        await waitFor('the inspector of the dragged text', async () => (await pp.locator(tid('inspector-x')).count()) === 1)
        near(await numberIn(pp, tid('inspector-x')), before.x + 5, 0.5, 'x after the finger drag')
        // a handle takes a finger: its touch area is at least 44 px, also where the element ends at the label's edge
        // (the name text ends 0.4 mm from the right edge). Measured as a finger finds it: the extent, through the drawn
        // handle's center, of the points where the page hit-tests the handle (its larger ::before area, less what the
        // canvas clips).
        const hitOf = (i, hd) => pp.evaluate(([i, hd]) => {
          const h = document.querySelector(`[data-testid="label-el-${i}"] [data-testid="label-handle-${hd}"]`)
          if (!h) return { w: 0, h: 0, selected: document.querySelector('.lc-box.sel')?.dataset.index ?? null }
          h.scrollIntoView({ block: 'center' }) // the whole touch area on the screen
          const r = h.getBoundingClientRect()
          const cx = r.left + r.width / 2
          const cy = r.top + r.height / 2
          const hits = (x, y) => document.elementFromPoint(x, y) === h
          let x0 = cx
          let x1 = cx
          let y0 = cy
          let y1 = cy
          while (hits(x0 - 1, cy) && x0 > cx - 80) x0--
          while (hits(x1 + 1, cy) && x1 < cx + 80) x1++
          while (hits(cx, y0 - 1) && y0 > cy - 80) y0--
          while (hits(cx, y1 + 1) && y1 < cy + 80) y1++
          return { w: x1 - x0 + 1, h: y1 - y0 + 1 }
        }, [i, hd])
        for (const [i, handles] of [[0, ['se']], [NAME_TEXT, ['se', 'ne']]]) {
          await pp.click(tid(`element-chip-${i}`)) // selects it (a second tap on its chip would deselect it)
          for (const hd of handles) {
            const hit = await hitOf(i, hd)
            assert.ok(hit.w >= 44 && hit.h >= 44, `the touch area of element ${i}'s ${hd} handle: ${JSON.stringify(hit)}`)
          }
        }
        const sideways = await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        assert.ok(sideways <= 1, `the page scrolls sideways by ${sideways} px`)
        const sheetSideways = await pp.evaluate(() => { const m = document.querySelector('.modal'); return m.scrollWidth - m.clientWidth })
        assert.ok(sheetSideways <= 1, `the editor's sheet scrolls sideways by ${sheetSideways} px`)
        await shot(pp, '7-phone')
        await saveEditor(pp)
        const after = (await templateNamed(pp, T20)).elements[TYPE_TEXT]
        near(after.x, before.x + 5, 0.5, 'the saved x (finger)')
        assert.equal(after.w, before.w, 'the width is unchanged (finger)')
      } finally {
        current = page
        await phone.close()
      }
    })

    // ---- 8. the RMA status chooses its template --------------------------------------------------------------------------
    await step('8. Statuses → RMA → "Add the RMA 32×40 template" adds and chooses it; its editor says "Used by: Status RMA"', async () => {
      const had = await templateNamed(page, RMA_TEMPLATE)
      await page.goto(BASE + '/settings/statuses')
      await page.locator('.list-item', { has: page.locator('.status-chip, .chip', { hasText: /^RMA$/ }) }).first().locator('button').nth(2).click()
      await page.waitForSelector(tid('status-template'))
      if (had) {
        // an earlier run (or a person) added it already: the button is gone, the template is chosen from the list
        log(`  "${RMA_TEMPLATE}" was there before this run: chosen from the list instead of added`)
        assert.equal(await page.locator(tid('add-rma-template')).count(), 0, 'no "Add the RMA 32×40 template" while it exists')
        await page.selectOption(tid('status-template'), { label: RMA_TEMPLATE })
      } else {
        await page.click(tid('add-rma-template'))
        await page.waitForFunction((n) => document.querySelector('[data-testid="status-template"]')?.selectedOptions[0]?.textContent.trim() === n, RMA_TEMPLATE, { timeout: 10000 })
        assert.equal(await page.locator(tid('add-rma-template')).count(), 0, 'the button goes once the template exists')
        const added = await templateNamed(page, RMA_TEMPLATE)
        assert.ok(added, 'the rma40 template was added')
        assert.equal(added.width_mm, 32)
        assert.equal(added.height_mm, 40)
        restore.unshift(() => api(page, 'DELETE', `/api/label-templates/${added.id}`)) // also clears the status link
      }
      await shot(page, '8-status')
      await page.click('.modal-foot button:has-text("Save")')
      await page.waitForSelector('.modal', { state: 'detached' })
      const tpl = await templateNamed(page, RMA_TEMPLATE)
      assert.equal((await apiOk(page, 'GET', '/api/statuses')).find((s) => s.id === rmaStatus.id).label_template_id, tpl.id, 'the RMA status prints it')
      await openEditor(page, RMA_TEMPLATE)
      const used = (await page.innerText(tid('label-used-by'))).trim()
      assert.ok(used.startsWith('Used by: Status RMA'), used)
      assert.equal((await page.innerText(tid('label-printer-line'))).trim(), `Printer: ${printer.name} (this device) · 203 dpi · Fits the 32 mm print width ✓`)
      await closeEditor(page)
    })

    // ---- 9. this device remembers the everyday template ----------------------------------------------------------------
    await step('9. the print dialog\'s "Use as default on this device" remembers the 32x20 template (printed 256 dots wide, 160 rows)', async () => {
      const t = await templateNamed(page, T20)
      await openPrintDialog(page, itemPlain.id)
      assert.equal(await page.$eval(tid('print-template'), (s) => s.selectedIndex), 0, 'the dialog opens on Automatic')
      await page.selectOption(tid('print-template'), String(t.id))
      assert.equal(await page.inputValue(tid('print-printer')), String(printer.id), 'this device\'s printer')
      await page.check('.modal label:has-text("Use as default on this device") input')
      const mark = fake.seq
      await printNow(page, printer.name)
      checkLabels(await fake.onePrint(mark, 'the everyday label'), { count: 1, rows: 160, window: win, what: 'the everyday label' })
      const device = await page.evaluate(() => JSON.parse(localStorage.getItem('qims.device') || '{}'))
      assert.equal(device.templateItem, t.id, 'remembered on this device')
    })

    // ---- 10. the RMA workflow prints the RMA label by itself ---------------------------------------------------------------
    const tracking = UPS
    // the RMA template's line holds "RMA " and up to 11 characters (a second line when needed)
    const rmaNumber = `R-${String(Date.now() % 10000).padStart(4, '0')}`
    const fault = `No power ${RUN.slice(-4)}`
    let printsAfter = false // the workflow editor offers "Print label after the change" (and the runner prints)
    await step('10. Administration → Workflows → RMA: "Print label after the change" = Automatically, template Automatic (where the editor has it)', async () => {
      await page.goto(BASE + '/settings/workflows')
      await page.locator('.list-item', { has: page.locator('.title', { hasText: /^\s*RMA\s*(off)?\s*$/ }) }).locator('button').first().click()
      await page.waitForSelector('.modal:has-text("Questions")')
      printsAfter = (await page.locator(tid('wf-print-mode')).count()) > 0
      if (!printsAfter) {
        log('  this build\'s workflow editor has no "Print label after the change" (the transition print comes with Lane B): step 11 runs the change without its print')
        await page.click('.modal-head button[title="Close"]')
        await page.waitForSelector('.modal', { state: 'detached' })
        return
      }
      await page.selectOption(tid('wf-print-mode'), 'auto')
      await page.waitForSelector(tid('wf-print-template'))
      assert.equal(await page.$eval(tid('wf-print-template'), (s) => s.selectedOptions[0].textContent.trim()), 'Automatic (status, category or type)')
      await shot(page, '10-workflow')
      await page.click('.modal-foot button:has-text("Save")')
      await page.waitForSelector('.toast.ok:has-text("Workflow saved")')
      const print = (await apiOk(page, 'GET', '/api/workflows')).find((w) => w.id === rmaWorkflow.id).options.print
      assert.equal(print.mode, 'auto')
      assert.equal(print.template_id ?? null, null)
    })

    await step(`11. the RMA workflow: a COM scan of the item and its fault → the item is in RMA${printsAfter ? ' and one label 256 × 320 prints by itself' : ' (its automatic print: skipped in this build)'}`, async () => {
      await page.goto(`${BASE}/workflows/${rmaWorkflow.id}`)
      await page.waitForSelector('button:has-text("Start scanning items")')
      await page.fill('.field:has(> label:text-is("RMA number")) input', rmaNumber)
      await page.fill('.field:has(> label:text-is("Tracking number to vendor")) input', tracking)
      await page.click('button:has-text("Start scanning items")')
      await page.waitForSelector('input[placeholder="Scan items (QuickIMS label or serial number)"]')
      await scannerReady(page)
      const mark = fake.seq
      await comScan(page, itemRma.code)
      await page.waitForSelector('.modal textarea') // the item's question: Fault / reason
      await page.fill('.modal textarea', fault)
      await page.click('.modal-foot button:has-text("Save")')
      await page.waitForSelector('.result-row .state.ok', { timeout: 15000 })
      const now = await apiOk(page, 'GET', `/api/items/${itemRma.id}`)
      assert.equal(now.status?.id, rmaStatus.id, 'the item is in RMA')
      assert.equal(now.attributes.rma_number, rmaNumber)
      assert.equal(now.attributes.rma_reason, fault)
      await shot(page, '11-rma-run')
      if (printsAfter) {
        const job = await fake.onePrint(mark, 'the label after the change', 30000)
        checkLabels(job, { count: 1, rows: 320, window: win, what: 'the RMA label after the change' })
      }
    })

    // ---- 12. the print dialog: Automatic names the status template, over this device's default ---------------------------
    await step('12. the RMA item\'s print dialog: "Automatic – Item RMA 32x40 (status RMA)" over the device default; 256 × 320; its texts', async () => {
      const device = await page.evaluate(() => JSON.parse(localStorage.getItem('qims.device') || '{}'))
      assert.equal(device.templateItem, (await templateNamed(page, T20)).id, 'this device still remembers the 32x20 template')
      await openPrintDialog(page, itemRma.id)
      await automaticReads(page, 'Automatic – Item RMA 32x40 (status RMA)')
      assert.equal(await page.$eval(tid('print-template'), (s) => s.selectedIndex), 0, 'the dialog opens on Automatic')
      await page.waitForFunction(() => {
        const i = document.querySelector('.modal .label-preview img')
        return i && i.complete && i.naturalWidth === 256 && i.naturalHeight === 320
      }, null, { timeout: 10000 }).catch(async () => {
        const size = await page.evaluate(() => { const i = document.querySelector('.modal .label-preview img'); return [i?.naturalWidth, i?.naturalHeight] })
        throw new Error(`the preview is ${size.join(' x ')} dots, expected the RMA label (256 x 320)`)
      })
      await shot(page, '12-print-dialog')
      const mark = fake.seq
      await printNow(page, printer.name)
      checkLabels(await fake.onePrint(mark, 'the RMA label from the dialog'), { count: 1, rows: 320, window: win, what: 'the RMA label from the dialog' })
      // what the RMA label says for this item (the layout check of the template with this item)
      const tpl = await templateNamed(page, RMA_TEMPLATE)
      const lay = await apiOk(page, 'POST', '/api/labels/layout', { template_id: tpl.id, target: { type: 'item', id: itemRma.id }, dpi: 203 })
      const elementWith = (text) => lay.elements.find((e) => e.text === text)
      for (const want of ['RMA', itemRma.code, `RMA ${rmaNumber}`, fault]) {
        const e = elementWith(want)
        assert.ok(e, `the RMA label has "${want}": ${JSON.stringify(layoutTexts(lay))}`)
        assert.ok(!e.cut && !e.error, `"${want}" is printed whole: ${JSON.stringify(e)}`)
      }
      // the newest tracking number (the one to the vendor), whole: "To vendor" and the UPS number take two lines
      const vendor = elementWith(`To vendor ${tracking}`)
      assert.ok(vendor, `the RMA label has "To vendor ${tracking}": ${JSON.stringify(layoutTexts(lay))}`)
      assert.ok(!vendor.cut && !vendor.error, `"To vendor ${tracking}" is printed whole: ${JSON.stringify(vendor)}`)
    })
  } finally {
    for (const undo of restore) await undo().catch(() => {})
    await browser.close()
    await fake.close()
  }

  if (errors.length) {
    console.log('JavaScript errors:\n  ' + errors.join('\n  '))
    process.exit(1)
  }
  log('LABEL EDITOR OK')
})().catch((e) => {
  console.error('LABEL EDITOR FAILED:', e.message)
  process.exit(1)
})
