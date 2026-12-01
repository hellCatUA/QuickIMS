// End-to-end test of Quick scan in Receive (design v2, F2) with the simulated Honeywell 1960g in USB Serial (COM)
// mode (e2e/honeywell-sim.js: every scan arrives as the COM scanner sends it) and a fake BIXOLON SRP-S300
// (e2e/fake-srp.cjs) as this device's label printer:
//   1. Set up through the API: the scan rules "Several values with names" and "Serial number after S/N" (in the order
//      "Add common rules" adds them), the categories Wi-Fi (short name AP) and Switches (SW), the Device rule
//      {{category.short|after:"-"}}{{ident.serial|required}}, an escpos_tcp printer at the fake SRP-S300 chosen as
//      this device's printer (This device → Printing), the Receive workflow printing labels Automatically, and the
//      confirmation mode "Scanner beeps from QuickIMS" (Scanner settings → Sounds).
//   2. Receive → Quick scan → Category Wi-Fi → Start scanning. COM scans: a UPS tracking number (New parcel), the
//      shelf label, "S/N: E2E-1", the two-line code "SN:E2E-2⏎MAC:78:45:58:…" (one device with both values),
//      "S/N: E2E-1" again (Already scanned · #1, 4 BEL about 50 ms apart, no new row) and the serial number of an
//      item that is already in QuickIMS (a red row, 3 BEL).
//   3. A reload in the middle: Continue brings back the same 3 rows, their flags and the context.
//   4. Review: device #2 → Switches; Confirm 2 devices → AP-E2E-1 and SW-E2E-2 with the MAC address, the parcel's
//      tracking number, the shelf and the status; one summary sound; one print job with 2 labels, each inside the
//      256-dot window of the 40 mm roll with its own cut, in scan order (compared dot for dot with each label alone).
//   5. Offline: /api/ops answers 502 like a reverse proxy whose QuickIMS is down (as e2e/proxy-down.cjs imitates
//      it). New batch; a serial scanned on the setup screen starts the batch; Confirm → "Waiting for connection",
//      also after a reload; back up → created, its label prints by itself, and a lookup without a connection finds
//      the new serial.
//   6. Two browsers confirm the same new serial number at the same moment → one item; the other row says
//      "… is already on …".
//   7. A phone (390 × 844, touch): the setup, the scanning screen with its bottom bar, the review cards with theirs –
//      all above the navigation and without sideways scrolling; a card's category chip changes the category in 2 taps.
//      Each screen opens at its top: with 12 devices and the list scrolled to its end, Review shows its title, counts,
//      filters and Check again, and Back to scanning the counter. Confirm 12 devices (one refused: its serial number
//      got onto an item meanwhile) → the results open at their top; Fix → Save and send of that row at the end of the
//      list keeps the list where it is. Labels are not printed in this step (print mode No meanwhile).
//   8. A reload while saving: the server creates the devices but its answer never reaches the page; after the reload
//      Continue sends the same operations again and the server answers "duplicate" - each device exists once and
//      its label prints once.
//
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 PRINTER_PORT=8896 SHOTS=/tmp/shots node e2e/quick-receive.cjs
//
// It signs in with QUICKIMS_USER (default admin) / PASS (default correct-horse-1), like tour.cjs; it does not read
// $USER, which shells set to your own login name. A fresh instance needs that account: run e2e/smoke.cjs on it
// first, or start the server on a new data directory with ADMIN_USERNAME / ADMIN_PASSWORD (it then marks First Setup
// as complete itself, as e2e/scanner.cjs does).
//   PRINTER_PORT (default 8896), PRINTER_HOST (default 127.0.0.1): where the fake SRP-S300 listens. The QuickIMS
//   server connects to it there, so run the server on the same machine.
//   SIM_OPTS='{"chunkSize":1}' passes simulator options (see the head of e2e/honeywell-sim.js).
//   COLOR_SCHEME=dark runs every browser in the dark theme (for the screenshots).
// On an instance whose Receive workflow takes several types counted per unit, it remembers Device as this device's last
// type for that workflow (as Receive does after a run), so Quick scan starts with Device.
// Everything it creates gets a new name on every run (categories, a shelf, items, a printer, rules), and at the end
// it puts the Device rule and the workflow's options back and removes its scan rules and printer, so it can run again
// on the same instance and the other E2E scripts find the seeded settings. Fails on any JavaScript error.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { FakeSRP, checkLabels, decode } = require('./fake-srp.cjs')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const PRINTER_PORT = Number(process.env.PRINTER_PORT || 8896)
const PRINTER_HOST = process.env.PRINTER_HOST || '127.0.0.1'
const SIM_OPTS = JSON.parse(process.env.SIM_OPTS || '{}')
const COLOR_SCHEME = process.env.COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const SIM_PATH = path.join(__dirname, 'honeywell-sim.js')
const RUN = Date.now().toString(36).toUpperCase() // makes this run's names unique
const UPS = '1Z999AA10123456784' // a UPS sample number with a valid check digit
const E1 = `E2E-1-${RUN}`
const E2 = `E2E-2-${RUN}`
const E3 = `E2E-3-${RUN}`
const E4 = `E2E-4-${RUN}`
// MAC addresses are identity values too (a device already in QuickIMS has its own), so each run has its own
const macOf = (n) => '78:45:58:' + [16, 8, 0].map((b) => ((n >> b) & 255).toString(16).toUpperCase().padStart(2, '0')).join(':')
const STAMP = Date.now() & 0xffffff
const MAC2 = macOf(STAMP)
const MAC_PHONE = macOf(STAMP ^ 0x800000)
const OLD = `OLD-${RUN}` // the serial number of an item that is already in QuickIMS
const RULE = '{{category.short|after:"-"}}{{ident.serial|required}}'
const NPM_502 = '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>openresty</center>\r\n</body>\r\n</html>\r\n'
const DESKTOP = { width: 1280, height: 860 }
const PHONE = { width: 390, height: 844 }

const log = (...a) => console.log('•', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tid = (id) => `[data-testid="${id}"]`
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
  await page.screenshot({ path: path.join(SHOTS, `quick-${COLOR_SCHEME === 'dark' ? 'dark-' : ''}${name}.png`), fullPage })
}

function watch(page) {
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  // 401: the app asks for the session before signing in; 502 and ERR_INTERNET_DISCONNECTED: the requests this test
  // answers like a proxy whose QuickIMS is down, or takes offline, on purpose
  page.on('console', (m) => m.type() === 'error' && !/401|502|ERR_INTERNET/.test(m.text()) && errors.push(`${page.url()}: ${m.text()}`))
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
/** Items (not archived) found by a code or serial number. */
async function itemsBy(page, code) {
  const r = await apiOk(page, 'GET', `/api/lookup?code=${encodeURIComponent(code)}`)
  return r.matches.filter((m) => m.entity_type === 'item')
}

// On an instance whose Receive workflow takes several types counted per unit (an upgraded one with its own data), Quick
// scan preselects the type this device used last; step 1 then sets that up for Device in every browser of the run.
let REMEMBERED = null

async function newContext(browser, { sim = true, viewport = DESKTOP, touch = false } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: 1, colorScheme: COLOR_SCHEME })
  if (sim) {
    await context.addInitScript({ path: SIM_PATH })
    await context.addInitScript((o) => window.QimsHoneywellSim.installMockSerial(o), { latencyMs: 2, granted: true, ...SIM_OPTS })
  }
  if (REMEMBERED) {
    await context.addInitScript(({ key, value }) => {
      try {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
      } catch {}
    }, REMEMBERED)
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

// The simulated scanner (window.__qimsSim): scans, and what reached it
const scan = (page, value) => page.evaluate((v) => window.__qimsSim.scan(v), value)
const simEvents = (page, type, t) => page.evaluate(([ty, t]) => window.__qimsSim.events.filter((e) => e.at >= t && e.type === ty).map((e) => e.at), [type, t])
/** Exactly n BEL beeps reached the scanner since t (waits for them, then a moment longer for one too many) -> times. */
async function expectBels(page, t, n, timeout = 8000) {
  const end = Date.now() + timeout
  while ((await simEvents(page, 'bel', t)).length < n) {
    if (Date.now() > end) throw new Error(`expected ${n} BEL beep(s), got ${(await simEvents(page, 'bel', t)).length}`)
    await sleep(50)
  }
  await sleep(700)
  const at = await simEvents(page, 'bel', t)
  assert.equal(at.length, n, `expected ${n} BEL beep(s), got ${at.length}`)
  return at
}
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

async function waitText(page, sel, re, timeout = 10000) {
  await page.waitForFunction(([s, src, fl]) => [...document.querySelectorAll(s)].some((e) => new RegExp(src, fl).test(e.innerText)), [sel, re.source, re.flags], { timeout })
}
/** The banner of the scanning screen says `re`; -> its tone (green, amber, red, blue, gray). */
async function banner(page, re, timeout = 8000) {
  await waitText(page, `${tid('quick-banner')} .qs-banner-text`, re, timeout)
  return page.$eval(tid('quick-banner'), (el) => [...el.classList].find((c) => c.startsWith('tone-'))?.slice(5))
}
const rows = (page) => page.$$eval(`${tid('quick-list')} .qrow`, (els) => els.map((e) => ({ n: Number(e.dataset.n), text: e.innerText.replace(/\s+/g, ' ').trim() })))
async function noSidewaysScroll(page, what) {
  const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))
  assert.ok(w.sw <= w.cw + 1, `${what}: the page scrolls sideways (${w.sw} > ${w.cw} px)`)
}
/** The page is at its top and `sel` is in view below the top bar (a screen of Quick scan opened at its top). */
async function atItsTop(page, sel, what) {
  const at = await page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect()
    const top = document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0
    return { scrollY: Math.round(scrollY), shown: !!r && r.top >= top - 1 && r.bottom <= innerHeight }
  }, sel)
  assert.ok(at.scrollY === 0 && at.shown, `${what}: opens at its top (${JSON.stringify(at)})`)
}
/** The bar is on screen, in one piece, above the phone navigation. */
async function barAboveNav(page, sel, what) {
  const bar = await page.locator(sel).boundingBox()
  const nav = await page.locator('.bottomnav').boundingBox()
  assert.ok(bar && nav, `${what}: the bar and the navigation are shown`)
  assert.ok(bar.y >= 0 && bar.y + bar.height <= nav.y + 1, `${what}: the bar sits above the navigation: ${JSON.stringify({ bar, nav })}`)
  assert.ok(nav.y + nav.height <= PHONE.height + 1, `${what}: the navigation is on screen`)
}
/** This device's IndexedDB code index knows these normalized values. */
const indexKnows = (page, values) => page.evaluate((values) => new Promise((resolve) => {
  const req = indexedDB.open('quickims')
  req.onerror = () => resolve(false)
  req.onsuccess = () => {
    const db = req.result
    try {
      const get = db.transaction('kv').objectStore('kv').get('codeindex')
      get.onsuccess = () => {
        const all = JSON.stringify(get.result || {})
        resolve(values.every((v) => all.includes(JSON.stringify(v))))
        db.close()
      }
      get.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  }
}), values)
async function waitFor(what, fn, timeout = 20000) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(250)
  }
}

/** The Receive workflow in Quick scan, on its setup screen, with no batch saved on this device. */
async function quickSetup(page, wf) {
  await page.goto(`${BASE}/workflows/${wf.id}`)
  await page.waitForSelector(`${tid('receive-mode')} button.on`)
  if ((await page.getAttribute(`${tid('receive-mode')} button.on`, 'data-mode')) !== 'quick') await page.click(`${tid('receive-mode')} button[data-mode=quick]`)
  await page.waitForSelector(tid('quick-setup'))
  for (let i = 0; i < 3 && (await page.locator(tid('quick-discard')).count()); i++) {
    await page.click(tid('quick-discard'))
    await page.click(tid('dialog-confirm'))
    await page.waitForSelector(tid('quick-discard'), { state: 'detached' })
  }
  await page.waitForSelector(tid('quick-start'))
}
async function pickLocation(page, name) {
  await page.waitForSelector('.modal input')
  await page.fill('.modal input', name)
  await page.click(`.modal .list-item:has-text("${name}")`)
  await page.waitForSelector('.modal', { state: 'detached' })
}
async function typeSerial(page, value) {
  const input = page.locator(`${tid('quick-manual')} input`)
  await input.fill(value)
  await input.press('Enter')
}
/** The ESC/POS bytes of one item's label alone, as this printer would get it (POST /api/labels/escpos records nothing). */
async function labelAlone(page, printerId, itemId) {
  const out = await page.evaluate(async ({ printerId, itemId }) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch('/api/labels/escpos', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token },
      body: JSON.stringify({ printer_id: printerId, targets: [{ type: 'item', id: itemId }], skip_errors: true }),
    })
    return { status: r.status, bytes: r.ok ? [...new Uint8Array(await r.arrayBuffer())] : await r.text() }
  }, { printerId, itemId })
  assert.equal(out.status, 200, `the label of item ${itemId} alone: ${out.bytes}`)
  return decode(Buffer.from(out.bytes)).filter((o) => o.op === 'raster')
}

;(async () => {
  const fake = new FakeSRP({ port: PRINTER_PORT, host: PRINTER_HOST })
  await fake.listen()
  const browser = await chromium.launch()
  const context = await newContext(browser)
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  watch(page)
  current = page
  const printBodies = [] // the bodies of POST /api/labels/print, in order
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/labels/print') printBodies.push(JSON.parse(req.postData() || '{}'))
  })
  const restore = [] // what to put back at the end, newest first

  try {
    await signIn(page)
    log('signed in as', USER, '- this run:', RUN)
    let wf
    let device
    let printer
    let wifi
    let sw
    let shelf
    let existing
    const created = {} // serial -> item detail

    // ---- 1. set up through the API ---------------------------------------------------------------------------------
    await step('1. rules, categories AP and SW, the Device rule, the SRP-S300 as this device\'s printer, print Automatically, scanner beeps', async () => {
      await apiOk(page, 'POST', '/api/setup/complete') // a fresh instance started with ADMIN_USERNAME / ADMIN_PASSWORD
      const boot = await apiOk(page, 'GET', '/api/bootstrap')
      wf = boot.workflows.find((w) => w.kind === 'receive' && w.is_active !== false)
      device = boot.item_types.find((t) => t.name === 'Device')
      const equipment = boot.categories.find((c) => c.name === 'Equipment')
      const shelfType = boot.location_types.find((t) => t.name === 'Shelf')
      const template = boot.label_templates.find((t) => t.name === 'Item 32x20 - 40 mm roll')
      assert.ok(wf && device && equipment && shelfType && template, 'the seeded Receive workflow, Device, Equipment, Shelf and the 32x20 roll template')
      assert.ok(['ask', 'auto'].includes(wf.options.code ?? 'ask') && wf.options.quick?.enabled !== false, 'the Receive workflow offers Quick scan')
      const allowed = wf.options.item_type_ids || []
      const units = boot.item_types.filter((t) => !t.is_archived && t.tracking !== 'bulk' && (!allowed.length || allowed.includes(t.id)))
      if (units.length > 1) {
        // the type Receive remembers for this workflow on this device (Quick scan preselects it), here and in later browsers
        REMEMBERED = { key: `qims.receive.type.${wf.id}`, value: String(device.id) }
        await page.evaluate(({ key, value }) => localStorage.setItem(key, value), REMEMBERED)
        log(`the workflow receives ${units.length} unit types: Device is remembered as this device's last type`)
      }

      // the two common rules, "Several values with names" first (its rank: "Text after SN" would read "SN:…;MAC:…" whole)
      for (const body of [
        { name: 'Several values with names', enabled: true, type_ids: [], outputs: [
          { ref: 'ident.serial', from: { kind: 'key', key: 'SN' }, optional: true },
          { ref: 'ident.mac', from: { kind: 'key', key: 'MAC' }, optional: true },
          { ref: 'ident.mpn', from: { kind: 'key', key: 'PN' }, optional: true },
        ] },
        { name: 'Serial number after S/N', enabled: true, type_ids: [], outputs: [{ ref: 'ident.serial', from: { kind: 'after', texts: ['S/N', 'SN', 'Serial'] } }] },
      ]) {
        const rule = await apiOk(page, 'POST', '/api/scan-rules', { ...body, name: `${body.name} ${RUN}` })
        restore.unshift(() => api(page, 'DELETE', `/api/scan-rules/${rule.id}`))
      }
      wifi = await apiOk(page, 'POST', '/api/categories', { name: `Wi-Fi ${RUN}`, parent_id: equipment.id, short_name: 'AP', icon: 'wifi', fields: [] })
      sw = await apiOk(page, 'POST', '/api/categories', { name: `Switches ${RUN}`, parent_id: equipment.id, short_name: 'SW', icon: 'lan', fields: [] })
      assert.equal(wifi.short_name, 'AP')
      await apiOk(page, 'PUT', `/api/item-types/${device.id}`, { ...device, name_template: RULE })
      restore.unshift(() => api(page, 'PUT', `/api/item-types/${device.id}`, device))
      const defaults = await apiOk(page, 'GET', '/api/printers/escpos-defaults?paper_mm=40&dpi=203')
      printer = await apiOk(page, 'POST', '/api/printers', {
        name: `SRP-S300 ${RUN}`, kind: 'escpos_tcp', host: PRINTER_HOST, port: PRINTER_PORT, dpi: 203, is_default: false, is_active: true,
        default_template_id: template.id, options: { ...defaults.options },
      })
      restore.unshift(() => api(page, 'DELETE', `/api/printers/${printer.id}`))
      await apiOk(page, 'PUT', `/api/workflows/${wf.id}`, { ...wf, options: { ...wf.options, print: { mode: 'auto', template_id: null, copies: 1 } } })
      restore.unshift(() => api(page, 'PUT', `/api/workflows/${wf.id}`, wf))
      shelf = await apiOk(page, 'POST', '/api/locations', { name: `Dock ${RUN}`, location_type_id: shelfType.id })
      existing = await apiOk(page, 'POST', '/api/items', { item_type_id: device.id, attributes: { manufacturer: 'Ubiquiti', model: 'U6-Lite', serial: OLD } })

      // This device → Printing: the SRP-S300
      await page.goto(BASE + '/me')
      const select = page.locator('.field', { has: page.locator('label', { hasText: 'Default printer on this device' }) }).locator('select')
      await select.selectOption(String(printer.id))
      await waitFor('the device printer to be saved', () => page.evaluate((id) => JSON.parse(localStorage.getItem('qims.device') || '{}').printerId === id, printer.id), 5000)
      // Scanner settings → Sounds: QuickIMS confirmations as beeps on the scanner (turns on Beep on BEL)
      await page.goto(BASE + '/me/scanner?tab=sounds')
      await page.waitForSelector(tid('scanner-status'))
      if (!/Ready/.test(await page.innerText(tid('scanner-status')))) await page.click(tid('scanner-connect'))
      await waitText(page, tid('scanner-status'), /Ready/, 15000)
      await settle(page)
      await page.selectOption(tid('confirm-mode'), 'scanner')
      await waitFor('Beep on BEL on the scanner', () => page.evaluate(() => window.__qimsSim.saved.get('BELBEP') === '1'), 10000)
      await settle(page)
    })

    // ---- 2. Quick scan: setup, parcel, shelf, serials, a two-line code, a repeat, a device already in QuickIMS --------
    await step('2. Quick scan → Wi-Fi → Start scanning; COM scans: parcel, shelf, E2E-1, E2E-2 + MAC, E2E-1 again (BEL 4), a known serial (BEL 3)', async () => {
      await page.goto(`${BASE}/workflows/${wf.id}`)
      await page.waitForSelector(tid('receive-mode'))
      assert.equal(await page.getAttribute(`${tid('receive-mode')} button.on`, 'data-mode'), 'one', 'One by one on a fresh browser')
      await page.click(`${tid('receive-mode')} button[data-mode=quick]`)
      await page.waitForSelector(tid('quick-setup'))
      assert.equal(await page.locator('.card select').first().getAttribute('data-testid'), 'quick-type', 'the type select is the first select of the card')
      assert.equal(await page.inputValue(tid('quick-type')), String(device.id), REMEMBERED ? 'the remembered unit type is chosen' : 'the only unit type is chosen')
      await page.selectOption(tid('quick-category'), String(wifi.id))
      await shot(page, '1-setup')
      await page.click(tid('quick-start'))
      await page.waitForSelector(tid('quick-scan'))
      await scannerReady(page)
      await waitFor('the code index to know the item already in QuickIMS', () => indexKnows(page, [OLD.toUpperCase(), existing.code]))

      let t = Date.now()
      await scan(page, UPS)
      assert.equal(await banner(page, /^New parcel · UPS 1Z999AA1… – for the next devices/), 'blue')
      await expectBels(page, t, 1)
      t = Date.now()
      await scan(page, shelf.code)
      assert.equal(await banner(page, new RegExp(`^Location: .*Dock ${RUN} – for the next devices`)), 'blue')
      await expectBels(page, t, 1)
      t = Date.now()
      await scan(page, `S/N: ${E1}`)
      assert.equal(await banner(page, new RegExp(`^#1 · ${E1}$`)), 'green')
      await expectBels(page, t, 1)
      t = Date.now()
      await scan(page, `SN:${E2}\r\nMAC:${MAC2}`) // a 2D code with two lines: the scanner sends them one by one
      assert.equal(await banner(page, new RegExp(`^#2 · ${E2}$`)), 'green')
      await expectBels(page, t, 1)
      let list = await rows(page)
      assert.equal(list.length, 2, 'two devices: ' + JSON.stringify(list))
      assert.match(list[0].text, new RegExp(`#2 ${E2} MAC ${MAC2}`), 'one device with both values')

      t = Date.now()
      await scan(page, `S/N: ${E1}`)
      assert.equal(await banner(page, /^Already scanned · #1$/), 'amber')
      const at = await expectBels(page, t, 4)
      const gaps = at.slice(1).map((x, i) => x - at[i])
      const mean = (at[3] - at[0]) / 3
      assert.ok(mean >= 30 && mean <= 110 && gaps.every((g) => g >= 15), `4 beeps about 50 ms apart: ${gaps.join(', ')} ms`)
      await waitText(page, `${tid('quick-list')} .qrow[data-n="1"]`, /×2/)
      assert.equal((await rows(page)).length, 2, 'a repeat adds no device')

      t = Date.now()
      await scan(page, OLD)
      assert.equal(await banner(page, new RegExp(`^Already in QuickIMS · .*\\(${existing.code}\\)$`)), 'red')
      await expectBels(page, t, 3)
      list = await rows(page)
      assert.equal(list.length, 3)
      assert.equal(list[0].n, 3)
      assert.match(list[0].text, /In QuickIMS/)
      assert.match(await page.innerText(tid('quick-count')), /3\s*devices[\s\S]*1 repeat ignored[\s\S]*1 in QuickIMS/)
      assert.match(await page.innerText(tid('quick-context')), new RegExp(`Wi-Fi ${RUN}[\\s\\S]*Dock ${RUN}[\\s\\S]*UPS 1Z999AA1`))
      await shot(page, '2-scanning')
    })

    // ---- 3. a reload in the middle ---------------------------------------------------------------------------------
    await step('3. reload → Continue → the same 3 rows, their flags and the context', async () => {
      await page.reload()
      await page.waitForSelector(tid('quick-resume'))
      assert.match(await page.innerText(tid('quick-resume')), /A batch from .* is not finished \(3 devices\)\./)
      await page.click(tid('quick-continue'))
      await page.waitForSelector(tid('quick-scan'))
      const list = await rows(page)
      assert.deepEqual(list.map((r) => r.n), [3, 2, 1])
      assert.match(list[0].text, new RegExp(`${OLD}.*In QuickIMS`))
      assert.match(list[1].text, new RegExp(`${E2} MAC ${MAC2}`))
      assert.match(list[2].text, new RegExp(`${E1}.*×2`))
      assert.match(await page.innerText(tid('quick-count')), /3\s*devices[\s\S]*1 repeat ignored[\s\S]*1 in QuickIMS/)
      assert.match(await page.innerText(tid('quick-context')), new RegExp(`Wi-Fi ${RUN}[\\s\\S]*Dock ${RUN}[\\s\\S]*UPS 1Z999AA1`))
      await scannerReady(page)
      // the batch's double-scan session came back with it
      const t = Date.now()
      await scan(page, `S/N: ${E1}`)
      assert.equal(await banner(page, /^Already scanned · #1$/), 'amber')
      await expectBels(page, t, 4)
      await waitText(page, `${tid('quick-list')} .qrow[data-n="1"]`, /×3/)
    })

    // ---- 4. review, confirm, labels --------------------------------------------------------------------------------
    await step('4. review: #2 → Switches; Confirm 2 devices → AP-E2E-1, SW-E2E-2; one job of 2 labels in scan order', async () => {
      await page.click(tid('quick-review'))
      await page.waitForSelector(tid('quick-review-list'))
      await waitText(page, tid('quick-check'), /Checked with QuickIMS \d/)
      // the desktop table: the category of #2 in its row (the phone card's chip: step 7)
      await page.locator(`[data-review-row] select[aria-label="Category of #2"]`).selectOption(String(sw.id))
      assert.equal(await page.inputValue(`[data-review-row] select[aria-label="Category of #1"]`), String(wifi.id), '#1 keeps Wi-Fi')
      const shown = (n) => page.$eval(`[data-review-row] select[aria-label="Category of #${n}"]`, (s) => s.selectedOptions[0].text)
      assert.deepEqual([await shown(1), await shown(2)], [`Wi-Fi ${RUN} (Equipment)`, `Switches ${RUN} (Equipment)`], 'the narrow select names the category first')
      assert.match(await page.innerText(tid('quick-summary')), /^2 ready · 0 need attention · 1 skipped · 2 repeats ignored$/)
      assert.equal(await page.innerText(tid('quick-confirm')), 'Confirm 2 devices')
      await shot(page, '3-review')
      const mark = fake.seq
      const prints = printBodies.length
      const t = Date.now()
      await page.click(tid('quick-confirm'))
      await page.waitForSelector(tid('quick-results'))
      await waitText(page, tid('quick-results-line'), /^2 created · 1 skipped$/, 20000)
      await waitText(page, tid('quick-labels'), new RegExp(`Printed 2 labels on SRP-S300 ${RUN}`), 20000)
      const job = await fake.onePrint(mark, 'the batch\'s labels')
      const labels = checkLabels(job, { count: 2, rows: 160, window: [160, 415], what: 'the batch\'s labels' })
      await expectBels(page, t, 1) // one summary sound, not one per device
      await shot(page, '4-results')

      for (const [serial, cat, name] of [[E1, wifi, `AP-${E1}`], [E2, sw, `SW-${E2}`]]) {
        const found = await itemsBy(page, serial)
        assert.equal(found.length, 1, `${serial} exists once`)
        const d = await apiOk(page, 'GET', `/api/items/${found[0].id}`)
        created[serial] = d
        assert.equal(d.name, name)
        assert.equal(d.category_id ?? d.category?.id, cat.id, `${serial}: its category`)
        assert.equal(d.location?.id, shelf.id, `${serial}: the shelf`)
        assert.equal(d.attributes.serial, serial)
        assert.ok(d.identifiers.some((i) => i.kind === 'tracking' && i.value === UPS), `${serial}: the parcel's tracking number`)
        assert.equal(d.status?.id ?? d.status_id, wf.options.status_id ?? d.status?.id, `${serial}: the workflow's status`)
      }
      assert.equal(created[E2].attributes.mac, MAC2, 'the MAC address of E2E-2')
      assert.equal((await itemsBy(page, OLD)).length, 1, 'the device already in QuickIMS was skipped')
      assert.match(await page.innerText(`[data-result-row]:has-text("#1")`), new RegExp(`AP-${E1}`))

      // in scan order: the app asked for #1 then #2, and the printer got exactly those labels in that order
      assert.equal(printBodies.length, prints + 1, 'one print request')
      const body = printBodies[printBodies.length - 1]
      assert.deepEqual(body.targets, [{ type: 'item', id: created[E1].id }, { type: 'item', id: created[E2].id }])
      assert.equal(body.skip_errors, true)
      assert.equal(body.fallback_template_id, undefined, 'automatic prints send no device default')
      const rasters = job.ops.filter((o) => o.op === 'raster')
      for (const [i, serial] of [E1, E2].entries()) {
        const [alone] = await labelAlone(page, printer.id, created[serial].id)
        assert.ok(alone && alone.data.equals(rasters[i].data), `label ${i + 1} of the job is the label of ${serial}`)
      }
      assert.ok(!rasters[0].data.equals(rasters[1].data), 'the two labels differ')
      log(`  printed: 2 labels of ${labels[0].rows} rows, ink ${labels.map((l) => `${l.ink.x0}..${l.ink.x1}`).join(' and ')}`)
    })

    // ---- 5. offline: the server cannot be reached while confirming -------------------------------------------------------
    await step('5. New batch; a serial on the setup screen starts it; Confirm while /api/ops answers 502 → waiting; back → created and printed; found offline', async () => {
      await page.click(tid('quick-new-batch'))
      await page.waitForSelector(tid('quick-setup'))
      assert.match(await page.innerText(tid('quick-location')), new RegExp(`Dock ${RUN}`), 'New batch keeps the location')
      assert.equal(await page.inputValue(tid('quick-category')), String(wifi.id), 'New batch keeps the category')
      assert.equal(await page.inputValue('[data-scan-key="p:inbound_tracking"] input'), '', 'New batch clears the parcel')
      let t = Date.now()
      await scan(page, E3) // on the setup screen: starts the batch as its first scan
      await page.waitForSelector(tid('quick-scan'))
      await page.waitForSelector('.toast:has-text("Started scanning")')
      assert.equal(await banner(page, new RegExp(`^#1 · ${E3}$`)), 'green')
      await expectBels(page, t, 1)
      await page.click(tid('quick-review'))
      await waitText(page, tid('quick-check'), /Checked with QuickIMS \d/)

      // QuickIMS goes down behind the proxy: /api/ops answers the proxy's 502 page
      const down = (route) => route.fulfill({ status: 502, contentType: 'text/html', body: NPM_502 })
      await page.route('**/api/ops', down)
      const mark = fake.seq
      await page.click(tid('quick-confirm'))
      await waitText(page, `${tid('quick-results')} [data-result-row]`, /Waiting for connection/, 20000)
      await waitText(page, tid('quick-results-line'), /^0 created · 1 waiting for the connection$/)
      await waitText(page, tid('quick-labels-waiting'), /^1 label waits for the connection$/)
      await shot(page, '5-waiting')
      assert.equal((await itemsBy(page, E3)).length, 0, 'nothing created yet')
      // a reload loses nothing: the operation waits on this device and the row follows it
      await page.reload()
      await page.waitForSelector(tid('quick-resume'))
      await page.click(tid('quick-continue'))
      await waitText(page, `${tid('quick-results')} [data-result-row]`, /Waiting for connection/, 20000)
      await waitText(page, tid('quick-results-line'), /^0 created · 1 waiting for the connection$/)

      // back up: the queue sends it by itself, the label prints while the screen is open
      await page.unroute('**/api/ops', down)
      await waitText(page, tid('quick-results-line'), /^1 created$/, 45000)
      const job = await fake.onePrint(mark, 'the label once the device is created', 30000)
      checkLabels(job, { count: 1, rows: 160, window: [160, 415], what: 'the label once the device is created' })
      await waitText(page, tid('quick-labels'), /Printed 1 label on/)
      const [item] = await itemsBy(page, E3)
      assert.ok(item, `${E3} was created`)
      assert.equal(item.item.name, `AP-${E3}`)

      // no connection at all: on the Scan page the COM scanner's scan is looked up on this device, whose copy of the
      // code index learned the new serial number from the receive result
      await context.setOffline(true)
      try {
        await page.click('nav.sidebar a[href="/scan"]')
        await page.waitForURL(BASE + '/scan')
        await scan(page, E3)
        await page.waitForSelector(`main a.list-item[href="/items/${item.id}"]`, { timeout: 10000 })
        await waitText(page, 'main', /offline lookup/)
      } finally {
        await context.setOffline(false)
        await page.evaluate(() => window.dispatchEvent(new Event('online')))
      }
    })

    // ---- 6. two browsers, one serial number ----------------------------------------------------------------------------
    await step('6. two browsers confirm the same new serial at once → one item; the other row says "… is already on …"', async () => {
      const c2 = await newContext(browser, { sim: false })
      const p2 = await c2.newPage()
      p2.setDefaultTimeout(15000)
      watch(p2)
      try {
        await signIn(p2)
        // this browser: a new batch, the serial scanned on the COM scanner
        await page.goto(`${BASE}/workflows/${wf.id}`)
        await page.waitForSelector(tid('quick-resume'))
        assert.match(await page.innerText(tid('quick-resume')), /A batch from .* is not finished \(1 device\)\./, 'the confirmed batch of step 5 is offered')
        await page.click(tid('quick-discard'))
        await waitText(page, '.modal', /Clear the list\? Created items stay in QuickIMS\./)
        await page.click(tid('dialog-confirm'))
        await page.waitForSelector(tid('quick-start'))
        await page.click(tid('quick-location'))
        await pickLocation(page, `Dock ${RUN}`)
        await page.click(tid('quick-start'))
        await page.waitForSelector(tid('quick-scan'))
        await scannerReady(page)
        await scan(page, `S/N: ${E4}`)
        await banner(page, new RegExp(`^#1 · ${E4}$`))
        await page.click(tid('quick-review'))
        await waitText(page, tid('quick-check'), /Checked with QuickIMS \d/)
        // the other browser: typed into the manual entry
        await quickSetup(p2, wf)
        await p2.click(tid('quick-location'))
        await pickLocation(p2, `Dock ${RUN}`)
        await p2.click(tid('quick-start'))
        await p2.waitForSelector(tid('quick-scan'))
        await typeSerial(p2, E4)
        await banner(p2, new RegExp(`^#1 · ${E4}$`))
        await p2.click(tid('quick-review'))
        await waitText(p2, tid('quick-check'), /Checked with QuickIMS \d/)
        assert.equal(await p2.innerText(tid('quick-confirm')), 'Confirm 1 device')

        await Promise.all([page.click(tid('quick-confirm')), p2.click(tid('quick-confirm'))])
        const outcome = async (p) => {
          await waitText(p, tid('quick-results-line'), /^(1 created|0 created · 1 failed)$/, 25000)
          return (await p.innerText(tid('quick-results-line'))).startsWith('1 created') ? 'created' : 'failed'
        }
        const [o1, o2] = await Promise.all([outcome(page), outcome(p2)])
        assert.deepEqual([o1, o2].sort(), ['created', 'failed'], `one browser creates it, the other is refused: ${o1} / ${o2}`)
        const loser = o1 === 'failed' ? page : p2
        const said = await loser.innerText(`${tid('quick-results')} [data-result-row] .error`)
        assert.match(said, new RegExp(`^Serial number ${E4} is already on .*\\(`), 'the refused row says why')
        assert.equal((await itemsBy(page, E4)).length, 1, 'one item')
        await shot(loser, '6-refused')
        log(`  ${o1 === 'created' ? 'this browser' : 'the other browser'} created it; the other row: "${said}"`)
      } finally {
        await c2.close()
      }
    })

    // ---- 7. a phone ----------------------------------------------------------------------------------------------------------
    await step('7. phone 390 × 844 with touch: setup, scanning, review cards and their bars on screen, no sideways scroll; the category chip in 2 taps; each screen opens at its top, Fix → Save and send stays put', async () => {
      // labels are not printed in this step: Automatically without a printer on this phone would open the print dialog
      // after Confirm (step 8 prints again)
      const printing = { ...wf, options: { ...wf.options, print: { mode: 'auto', template_id: null, copies: 1 } } }
      await apiOk(page, 'PUT', `/api/workflows/${wf.id}`, { ...printing, options: { ...printing.options, print: { ...printing.options.print, mode: 'none' } } })
      const c3 = await newContext(browser, { sim: false, viewport: PHONE, touch: true })
      const p3 = await c3.newPage()
      p3.setDefaultTimeout(15000)
      watch(p3)
      current = p3
      try {
        await signIn(p3)
        await quickSetup(p3, wf)
        await p3.tap(tid('quick-location')) // the workflow asks for a location: Confirm needs one
        await pickLocation(p3, `Dock ${RUN}`)
        await noSidewaysScroll(p3, 'setup')
        await shot(p3, '7-phone-setup', true)
        await p3.tap(tid('quick-start'))
        await p3.waitForSelector(tid('quick-scan'))
        await atItsTop(p3, tid('quick-count'), 'the scanning screen after Start scanning')
        for (const v of [`PH-1-${RUN}`, `SN:PH-2-${RUN};MAC:${MAC_PHONE}`, UPS, `PH-3-${RUN}`]) {
          await typeSerial(p3, v)
          await sleep(150)
        }
        await banner(p3, new RegExp(`^#3 · PH-3-${RUN}$`))
        assert.equal((await rows(p3)).length, 3)
        await noSidewaysScroll(p3, 'scanning')
        await barAboveNav(p3, '.qs-bar', 'scanning')
        assert.ok(await p3.locator(tid('quick-review')).isVisible(), 'Review (3) is visible')
        assert.equal(await p3.innerText(tid('quick-review')), 'Review (3)')
        await shot(p3, '7-phone-scanning')
        await p3.tap(tid('quick-review'))
        await p3.waitForSelector('.qr-card[data-n="1"]')
        assert.equal(await p3.locator('.qr-card').count(), 3, 'a card per device')
        await noSidewaysScroll(p3, 'review')
        await barAboveNav(p3, '.qr-bar', 'review')
        assert.ok(await p3.locator(tid('quick-confirm')).isVisible(), 'the Confirm button is visible')
        // 2 taps: the card's category chip, then the category
        await p3.tap('.qr-card[data-n="2"] [data-chip=category]')
        await p3.tap(`${tid('quick-picker')} .qp-opt:has-text("Switches ${RUN}")`)
        await waitText(p3, '.qr-card[data-n="2"] [data-chip=category]', new RegExp(`Switches ${RUN}`))
        assert.match(await p3.innerText('.qr-card[data-n="1"] [data-chip=category]'), /Equipment|Type default|Wi-Fi/, '#1 keeps its category')
        await noSidewaysScroll(p3, 'review after the change')
        await shot(p3, '7-phone-review')
        // each screen opens at its top, not at the scroll position of the one before: Back to scanning, 12 devices,
        // the list scrolled to its end → Review shows its title, counts, filters and Check again; and back again
        await p3.tap(tid('quick-back'))
        await p3.waitForSelector(tid('quick-scan'))
        await atItsTop(p3, tid('quick-count'), 'the scanning screen after Back to scanning')
        for (let i = 4; i <= 12; i++) {
          await typeSerial(p3, `PH-${i}-${RUN}`)
          await sleep(120)
        }
        await banner(p3, new RegExp(`^#12 · PH-12-${RUN}$`))
        const scrolled = await p3.evaluate(() => {
          window.scrollTo(0, document.documentElement.scrollHeight)
          return Math.round(scrollY)
        })
        assert.ok(scrolled > 300, `the scanning screen scrolls to the end of its list (${scrolled} px)`)
        await p3.tap(tid('quick-review'))
        await p3.waitForSelector('.qr-card[data-n="12"]')
        await atItsTop(p3, '.qr-head h2', 'the review')
        for (const sel of [tid('quick-summary'), '.qr-pills', tid('quick-check')]) await atItsTop(p3, sel, `the review: ${sel}`)
        await shot(p3, '7-phone-review-opens-at-top')
        await p3.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        await p3.tap(tid('quick-back'))
        await p3.waitForSelector(tid('quick-scan'))
        await atItsTop(p3, tid('quick-count'), 'the scanning screen after the review was scrolled')

        // the results open at their top too; there, Fix → Save and send of a refused row at the end of the list keeps
        // the list where it is (saving and done are the same screen) - no jump back to the top after each fix
        await p3.tap(tid('quick-review'))
        await p3.waitForSelector('.qr-card[data-n="12"]')
        await waitText(p3, tid('quick-check'), /Checked with QuickIMS \d/)
        await p3.waitForSelector(`${tid('quick-check')} button:not([disabled])`) // the check that the review ran is done
        // #12's serial gets onto an item in QuickIMS behind the batch's back: the server refuses that row at Confirm
        await apiOk(p3, 'POST', '/api/items', { item_type_id: device.id, attributes: { manufacturer: 'Other', model: 'X', serial: `PH-12-${RUN}` } })
        assert.equal(await p3.innerText(tid('quick-confirm')), 'Confirm 12 devices')
        await p3.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
        await p3.tap(tid('quick-confirm'))
        await waitText(p3, tid('quick-results-line'), /^11 created · 1 failed$/, 30000)
        await atItsTop(p3, '.qresults .card h2', 'the results after Confirm')
        const before = await p3.evaluate(() => {
          window.scrollTo(0, document.documentElement.scrollHeight)
          return Math.round(scrollY)
        })
        assert.ok(before > 300, `the results scroll to the refused row at the end (${before} px)`)
        await p3.tap(tid('quick-fix'))
        await p3.waitForSelector('#qrs-key')
        await p3.fill('#qrs-key', `PH-12B-${RUN}`)
        await p3.tap(tid('quick-row-send'))
        await waitText(p3, tid('quick-results-line'), /^12 created$/, 30000)
        await sleep(300)
        const after = await p3.evaluate(() => {
          const last = [...document.querySelectorAll('[data-result-row]')].pop().getBoundingClientRect()
          const top = document.querySelector('.topbar').getBoundingClientRect().bottom
          return { scrollY: Math.round(scrollY), lastRowShown: last.top >= top && last.bottom <= innerHeight }
        })
        await shot(p3, '7-phone-results-after-fix')
        // (the fixed row is one line shorter than its error was, so the end of the list moves up by that much)
        assert.ok(after.scrollY > before - 120 && after.lastRowShown, `Fix → Save and send stays at the fixed row (${before} → ${JSON.stringify(after)})`)
        assert.equal((await itemsBy(p3, `PH-12B-${RUN}`)).length, 1, 'the fixed row was created')
      } finally {
        current = page
        await c3.close()
        await apiOk(page, 'PUT', `/api/workflows/${wf.id}`, printing) // print Automatically again (step 8)
      }
    })

    // ---- 8. a reload while saving ----------------------------------------------------------------------------------------
    await step('8. a reload while saving: the server created both devices, its answer was lost; Continue → each exists once, labels print once', async () => {
      const E5 = `E2E-5-${RUN}`
      const E6 = `E2E-6-${RUN}`
      await quickSetup(page, wf) // clears the list of step 6 ("Clear the list? Created items stay in QuickIMS.")
      await page.click(tid('quick-location'))
      await pickLocation(page, `Dock ${RUN}`)
      await page.click(tid('quick-start'))
      await page.waitForSelector(tid('quick-scan'))
      await scannerReady(page)
      for (const [n, v] of [[1, E5], [2, E6]]) {
        await scan(page, `S/N: ${v}`)
        await banner(page, new RegExp(`^#${n} · ${v}$`))
      }
      await page.click(tid('quick-review'))
      await waitText(page, tid('quick-check'), /Checked with QuickIMS \d/)
      // the server applies the operations, but its answer never reaches this page: it reloads first. The route stays
      // until the end (removing it would let the held request through to the old page); the page after the reload
      // sends the same operations again, and those go through.
      let calls = 0
      const lost = async (route) => {
        if (calls++) return route.continue()
        const res = await route.fetch()
        await sleep(8000)
        await route.fulfill({ response: res }).catch(() => {})
      }
      await page.route('**/api/ops', lost)
      const mark = fake.seq
      await page.click(tid('quick-confirm'))
      await waitFor('the server to create both devices', async () => (await itemsBy(page, E5)).length === 1 && (await itemsBy(page, E6)).length === 1, 15000)
      await page.reload()
      await page.waitForSelector(tid('quick-resume'))
      assert.match(await page.innerText(tid('quick-resume')), /A batch from .* is not finished \(2 devices\)\./)
      const prints = printBodies.length
      await page.click(tid('quick-continue'))
      await waitText(page, tid('quick-results-line'), /^2 created$/, 30000)
      assert.ok(calls >= 2, 'the operations were sent again after the reload')
      for (const v of [E5, E6]) assert.equal((await itemsBy(page, v)).length, 1, `${v} exists once`)
      const job = await fake.onePrint(mark, 'the labels after the reload', 30000)
      checkLabels(job, { count: 2, rows: 160, window: [160, 415], what: 'the labels after the reload' })
      const sent = printBodies.slice(prints)
      assert.equal(sent.length, 1, 'one print request')
      const ids = await Promise.all([E5, E6].map(async (v) => (await itemsBy(page, v))[0].id))
      assert.deepEqual(sent[0].targets, ids.map((id) => ({ type: 'item', id })), 'in scan order')
      await page.unroute('**/api/ops', lost)
      await page.click(tid('quick-done'))
      await page.waitForURL(BASE + '/workflows')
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
  log('QUICK RECEIVE OK')
})().catch((e) => {
  console.error('QUICK RECEIVE FAILED:', e.message)
  process.exit(1)
})
