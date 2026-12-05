// End-to-end test of automatic names (design v2, F1) through the item type editor, the item form and the items list:
//   1. Administration → Item types → Device → Auto-name → the quick setup "Prefix + serial number…" with "Ask when
//      scanning" (question "Name prefix") → Use this → Save: the rule {{input.prefix|after:"-"}}{{ident.serial|required}}
//      with the asked value "Name prefix", shown as chips and previewed with sample values - no {{…}} typed.
//   2. Items → New → Device: the Name box reads "Automatic: <serial>" and, once the prefix LOT7 is entered,
//      "Automatic: LOT7-<serial>"; Create → the item is named exactly as the preview said, its prefix LOT7 recorded.
//   3. The next New item: the prefix box is empty (never filled in by itself) and the chip "Last: LOT7" fills it with
//      one tap; that item is named LOT7-<its serial>.
//   4. Edit an item named by hand → Auto-name → "New name: …" (a prefix entered for it) → Use it → Save: the name the
//      server renders is stored, the prefix recorded and the change is in the item's history.
//   5. Items → select three Devices named by hand and a Consumable → Auto-name: the dry run "Code · Now · New" lists
//      the three with their new names, "Kept: 1 item (Consumable has no automatic name)"; a prefix entered there
//      changes the dry run; "Rename 3 items" → "3 renamed", and the names are changed (the Consumable keeps its own).
//   6. A Create whose answer is lost (the connection breaks): on a phone (390 x 844, touch) and a desktop the error "The
//      item may have been created …" is in view, read out (role=alert, focused) and toasted. "Check the Items list"
//      looks in place, the form staying as it is: while QuickIMS cannot be reached it says so; it finds the one item
//      QuickIMS made ("Found: <name> <code>", a link to it) or, when QuickIMS never got the request, says "Not found in
//      the Items list - you can create it again" (Create then makes it, once). The next Create sends nothing and asks
//      "This item may already exist" (a tap beside the question does nothing; "Check the Items list" checks; "Create
//      again" creates it once), and after a find "This item is already in the Items list". The link to the item found,
//      then Back: the form, the message, the answer and the question are still there (once: a reload after Back, or Back
//      after "Create again" saved the item on this device, starts an empty form). On the phone each of these
//      controls (the message's button, the link, the question's buttons) is at least 44 px to tap. A proxy 502 still
//      saves the item on this device without asking, and it is created when QuickIMS answers again.
//   7. A field's own error on a phone (the Device's Model made required for this step): Create → 422 "Please check the
//      fields" - the page does not jump to the box above the form; the focus is on Model and its error "Model is
//      required" is in view; with the model filled in, Create makes the item (no question).
//
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 SHOTS=/tmp/shots node e2e/naming.cjs
//
// It signs in with QUICKIMS_USER (default admin) / PASS (default correct-horse-1), like tour.cjs; it does not read $USER,
// which shells set to your own login name. A fresh instance needs that account: run e2e/smoke.cjs on it first, or start
// the server on a new data directory with ADMIN_USERNAME / ADMIN_PASSWORD (it then marks First Setup as complete itself,
// as e2e/scanner.cjs does). The items it creates get new names and serial numbers on every run and stay; at the end it
// puts the Device type's automatic name back, so it can run again on the same instance and the other E2E scripts find
// the seeded rule ("Ubiquiti U6-Lite"). Fails on any JavaScript error.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const RUN = Date.now().toString(36).toUpperCase() // makes this run's names and serial numbers unique
const RULE = '{{input.prefix|after:"-"}}{{ident.serial|required}}'
const SN1 = `SN-NM1-${RUN}`
const SN2 = `SN-NM2-${RUN}`
const SN_EDIT = `SN-NME-${RUN}`
const BULK = `Bulk-${RUN}` // the names of the items Auto-name renames in bulk start with this

const log = (...a) => console.log('•', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tid = (id) => `[data-testid="${id}"]`
const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim()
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
  await page.screenshot({ path: path.join(SHOTS, `naming-${name}.png`), fullPage })
}

function watch(page, expected = null) {
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  // 401: the app asks for the session before signing in; `expected`: the network errors a step causes on purpose
  page.on('console', (m) => m.type() === 'error' && !/401|ERR_INTERNET/.test(m.text()) && !expected?.test(m.text()) && errors.push(`${page.url()}: ${m.text()}`))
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

// ---- the item form -----------------------------------------------------------------------------------------------------
const placeholder = (page) => page.getAttribute(tid('name-input'), 'placeholder')
/** The Name box reads `want` (its placeholder: the name the item will get) - the preview follows the form as it changes. */
async function nameBoxReads(page, want) {
  try {
    await page.waitForFunction(([sel, w]) => document.querySelector(sel)?.getAttribute('placeholder') === w, [tid('name-input'), want], { timeout: 5000 })
  } catch {
    throw new Error(`the Name box reads "${await placeholder(page)}", expected "${want}"`)
  }
}
async function newDeviceForm(page) {
  await page.goto(BASE + '/items/new')
  await page.waitForSelector(tid('name-field'))
  await page.selectOption('form select >> nth=0', { label: 'Device' })
  await page.waitForSelector(tid('name-input-prefix')) // the asked value of the Device's rule
}
/** Create the item of the form -> its detail (GET /api/items/{id}). */
async function create(page) {
  await page.click('button:has-text("Create")')
  await page.waitForURL(/\/items\/\d+$/, { timeout: 15000 })
  return apiOk(page, 'GET', `/api/items/${page.url().split('/').pop()}`)
}

;(async () => {
  const browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  watch(page)
  current = page
  const restore = [] // what to put back at the end, newest first

  try {
    await signIn(page)
    log('signed in as', USER, '- this run:', RUN)
    let device
    let consumable

    await step('setup: First Setup done; the Device and Consumable types', async () => {
      await apiOk(page, 'POST', '/api/setup/complete') // a fresh instance started with ADMIN_USERNAME / ADMIN_PASSWORD
      const types = await apiOk(page, 'GET', '/api/item-types')
      device = types.find((t) => t.name === 'Device')
      consumable = types.find((t) => t.name === 'Consumable')
      assert.ok(device && consumable, 'the seeded Device and Consumable types')
      assert.ok(device.fields.some((f) => f.key === 'serial' && f.type === 'code' && f.lookup), 'the Device has its Serial number field')
      restore.unshift(() => api(page, 'PUT', `/api/item-types/${device.id}`, device))
    })

    // ---- 1. the quick setup ---------------------------------------------------------------------------------------------
    await step('1. Item types → Device → Auto-name → "Prefix + serial number…" → Ask when scanning → Use this → Save', async () => {
      await page.goto(BASE + '/settings/item-types')
      await page.locator('.list-item', { has: page.locator('.title', { hasText: /^\s*Device\s*(archived)?\s*$/ }) }).locator('button').first().click()
      await page.waitForSelector(tid('name-rule-card'))
      assert.equal(await page.getAttribute(tid('name-rule-on'), 'aria-pressed'), 'true', 'the Device names its items')
      await page.click(tid('quick-prefix'))
      await page.waitForSelector(tid('prefix-setup'))
      await page.check(`${tid('prefix-setup')} input[value=ask]`)
      assert.equal(await page.inputValue('#px-question'), 'Name prefix', 'the question')
      assert.equal(await page.inputValue('#px-sep'), '-', 'between prefix and serial number')
      assert.equal(norm(await page.innerText(tid('prefix-example'))), 'Example: LOT7-SN123456789')
      await shot(page, '1-prefix-setup')
      await page.click(tid('prefix-use'))
      await page.waitForSelector(tid('prefix-setup'), { state: 'detached' })
      const parts = (await page.locator(`${tid('name-rule-card')} .tc-chip`).allInnerTexts()).map(norm)
      assert.ok(parts.some((p) => p.includes('Name prefix')) && parts.some((p) => p.includes('Serial number')), `the parts: ${parts.join(' | ')}`)
      assert.match(norm(await page.innerText(tid('composer-preview'))), /LOT7-SN123456789/, 'the preview with sample values')
      const saved = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/item-types/${device.id}` && r.request().method() === 'PUT')
      await page.click('.modal-foot button:has-text("Save")')
      assert.equal((await saved).status(), 200, 'Save')
      await page.waitForSelector('.toast.ok:has-text("Saved")')
      await shot(page, '1-card')
      await page.click('.modal-foot button:has-text("Close")')
      await page.waitForSelector(tid('name-rule-card'), { state: 'detached' })
      const t = (await apiOk(page, 'GET', '/api/item-types')).find((x) => x.id === device.id)
      assert.equal(t.name_template, RULE, 'the stored rule')
      assert.deepEqual(t.naming, { inputs: [{ key: 'prefix', label: 'Name prefix' }] }, 'the asked value')
    })

    // ---- 2. New item: the preview follows the prefix; the saved name is the preview ---------------------------------------
    let first
    await step('2. New item: "Automatic: <serial>", the prefix LOT7 → "Automatic: LOT7-<serial>"; Create → named as the preview said', async () => {
      await newDeviceForm(page)
      assert.equal(await page.inputValue('#ni-prefix'), '', 'the prefix box starts empty')
      assert.equal(await page.locator(tid('name-last-prefix')).count(), 0, 'no "Last:" chip on a browser that never used it')
      await page.fill('#f-manufacturer', 'Ubiquiti')
      await page.fill('#f-model', 'U6-Lite')
      await page.fill('#f-serial', SN1)
      await nameBoxReads(page, `Automatic: ${SN1}`)
      await page.fill('#ni-prefix', 'LOT7')
      await nameBoxReads(page, `Automatic: LOT7-${SN1}`)
      assert.equal(await page.inputValue(tid('name-input')), '', 'the box itself stays empty (linked)')
      assert.equal(norm(await page.locator(`${tid('name-field')} > span.help`).first().innerText()), 'Automatic – type to use your own name.')
      await shot(page, '2-new-item', true)
      const preview = (await placeholder(page)).replace(/^Automatic: /, '')
      first = await create(page)
      assert.equal(first.name, preview, 'the created item is named as the preview said')
      assert.equal(first.name, `LOT7-${SN1}`)
      assert.deepEqual(first.name_input, { prefix: 'LOT7' }, 'the prefix is recorded with the item')
    })

    // ---- 3. the next New item: empty, and "Last: LOT7" fills it ------------------------------------------------------------
    await step('3. the next New item: the prefix box is empty; the chip "Last: LOT7" fills it; the item is LOT7-<serial>', async () => {
      await newDeviceForm(page)
      assert.equal(await page.inputValue('#ni-prefix'), '', 'never filled in by itself')
      await page.waitForSelector(tid('name-last-prefix'))
      assert.equal(norm(await page.textContent(tid('name-last-prefix'))), 'Last: LOT7')
      await page.fill('#f-serial', SN2)
      await nameBoxReads(page, `Automatic: ${SN2}`)
      await shot(page, '3-last-chip', true)
      await page.click(tid('name-last-prefix'))
      assert.equal(await page.inputValue('#ni-prefix'), 'LOT7', 'one tap fills it')
      await nameBoxReads(page, `Automatic: LOT7-${SN2}`)
      const it = await create(page)
      assert.equal(it.name, `LOT7-${SN2}`)
    })

    // ---- 4. Edit → Auto-name → Use it → Save ------------------------------------------------------------------------------
    await step('4. Edit an item named by hand → Auto-name → "New name: …" with a prefix → Use it → Save: renamed, recorded, in the history', async () => {
      const handNamed = await apiOk(page, 'POST', '/api/items', { item_type_id: device.id, name: `Hand-named ${RUN}`, attributes: { manufacturer: 'Ubiquiti', model: 'U6-Pro', serial: SN_EDIT } })
      assert.equal(handNamed.name, `Hand-named ${RUN}`, 'a typed name wins over the rule')
      await page.goto(`${BASE}/items/${handNamed.id}/edit`)
      await page.waitForSelector(tid('name-field'))
      await page.waitForFunction(([sel, v]) => document.querySelector(sel)?.value === v, [tid('name-input'), `Hand-named ${RUN}`])
      await page.click(tid('auto-name'))
      await page.waitForSelector(tid('auto-name-new'))
      assert.match(norm(await page.innerText(tid('auto-name-new'))), new RegExp(`^New name: ${SN_EDIT}\\b`), 'the rule without a recorded prefix')
      await page.fill('#ni-prefix', 'LOT9') // the asked value, offered while renaming
      await waitFor('the new name with the prefix', async () => norm(await page.innerText(tid('auto-name-new'))).startsWith(`New name: LOT9-${SN_EDIT}`), 5000)
      await shot(page, '4-edit-new-name', true)
      await page.click(tid('auto-name-use'))
      await page.waitForSelector(tid('auto-name-new'), { state: 'detached' })
      assert.equal(await page.inputValue(tid('name-input')), `LOT9-${SN_EDIT}`, 'Use it puts the new name into the box')
      const saved = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/items/${handNamed.id}` && r.request().method() === 'PATCH')
      await page.click('button[type=submit]:has-text("Save")')
      assert.equal((await saved).status(), 200, 'Save')
      await page.waitForURL(new RegExp(`/items/${handNamed.id}$`))
      const it = await apiOk(page, 'GET', `/api/items/${handNamed.id}`)
      assert.equal(it.name, `LOT9-${SN_EDIT}`, 'the name the server rendered')
      assert.deepEqual(it.name_input, { prefix: 'LOT9' }, 'the prefix given for the rename is recorded')
      const events = await apiOk(page, 'GET', `/api/history?entity_type=item&entity_id=${handNamed.id}`)
      const renamed = events.find((e) => e.action === 'updated' && JSON.stringify(e.data || {}).includes(`LOT9-${SN_EDIT}`))
      assert.ok(renamed, `the rename is in the history: ${JSON.stringify(events.map((e) => [e.action, e.summary]))}`)
    })

    // ---- 5. bulk Auto-name ------------------------------------------------------------------------------------------------
    await step('5. Items → 3 Devices + a Consumable → Auto-name: the dry run, "Kept: 1 item", a prefix; Rename 3 items → "3 renamed"', async () => {
      const ids = []
      for (const n of [1, 2, 3]) {
        ids.push((await apiOk(page, 'POST', '/api/items', { item_type_id: device.id, name: `${BULK} device ${n}`, attributes: { manufacturer: 'Ubiquiti', model: 'U6-Lite', serial: `SN-NMB${n}-${RUN}` } })).id)
      }
      const cable = await apiOk(page, 'POST', '/api/items', { item_type_id: consumable.id, name: `${BULK} cable`, quantity: 5, attributes: { part_number: `CAT6-NM-${RUN}` } })
      await page.goto(`${BASE}/items?q=${encodeURIComponent(BULK)}`)
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 4, null, { timeout: 10000 })
      await page.click('table thead input[type=checkbox]')
      await page.waitForSelector('.selbar:has-text("4 selected")')
      const bar = (await page.locator('.selbar .btn').allInnerTexts()).map(norm)
      assert.equal(bar.indexOf('Auto-name'), bar.indexOf('Status') + 1, `Auto-name comes after Status: ${bar.join(' | ')}`)
      await page.click(tid('bulk-auto-name'))
      await page.waitForSelector('.modal:has-text("Auto-name 4 items")')
      await page.waitForSelector(tid('auto-name-preview'))
      assert.deepEqual((await page.locator(`${tid('auto-name-preview')} thead th`).allTextContents()).map(norm), ['Code', 'Now', 'New'])
      // the rows as "<now> → <new>" (the codes are the server's), sorted
      const dryRun = () => page.$$eval(`${tid('auto-name-preview')} tbody tr`, (trs) => trs.map((tr) => [...tr.cells].slice(1).map((c) => c.textContent.replace(/\s+/g, ' ').trim()).join(' → ')).sort())
      const renames = (prefix) => [1, 2, 3].map((n) => `${BULK} device ${n} → ${prefix}SN-NMB${n}-${RUN}`).sort()
      assert.deepEqual(await dryRun(), renames(''), 'the dry run: each item keeps its own (no) prefix')
      assert.equal(norm(await page.innerText(tid('auto-name-kept'))), 'Kept: 1 item (Consumable has no automatic name)')
      assert.equal(await page.getAttribute('#an-prefix', 'placeholder'), "Keep each item's own")
      await page.fill('#an-prefix', 'LOT8')
      await waitFor('the dry run with the prefix LOT8', async () => JSON.stringify(await dryRun()) === JSON.stringify(renames('LOT8-')), 8000)
      await page.waitForFunction(() => {
        const b = document.querySelector('[data-testid="auto-name-run"]')
        return b && !b.disabled && b.textContent.replace(/\s+/g, ' ').trim() === 'Rename 3 items'
      }, null, { timeout: 8000 })
      await shot(page, '5-bulk')
      await page.click(tid('auto-name-run'))
      await page.waitForSelector('.toast.ok:has-text("3 renamed")')
      await page.waitForSelector('.modal', { state: 'detached' })
      for (const [i, id] of ids.entries()) assert.equal((await apiOk(page, 'GET', `/api/items/${id}`)).name, `LOT8-SN-NMB${i + 1}-${RUN}`, `device ${i + 1} renamed`)
      assert.equal((await apiOk(page, 'GET', `/api/items/${cable.id}`)).name, `${BULK} cable`, 'the Consumable keeps its name')
    })

    // ---- 6. a Create whose answer is lost -----------------------------------------------------------------------------------
    await step('6. Create, the answer lost: the error in view, read out and toasted; Check the Items list in place (cannot check, found, not found), the form kept, also after Back; the next Create asks first; a 502 still queues', async () => {
      const ERROR = tid('item-form-error')
      const RESULT = tid('item-check-result')
      const QUESTION = '.modal[role=alertdialog]'
      const withSerial = async (p, sn) => (await apiOk(p, 'GET', `/api/items?q=${encodeURIComponent(sn)}&per_page=10`)).items
      // POST /api/items breaks off: after QuickIMS answered (`made`: the item exists) or before it got the request
      const lose = (made) => async (route) => {
        if (route.request().method() !== 'POST') return route.continue()
        if (made) await route.fetch()
        await route.abort('connectionreset')
      }
      async function fillDevice(p, sn) {
        await newDeviceForm(p)
        await p.fill('#f-manufacturer', 'Ubiquiti')
        await p.fill('#f-model', 'U6-Lite')
        await p.fill('#f-serial', sn)
      }
      async function openForm(viewport, touch, sn) {
        const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, deviceScaleFactor: 1 })
        const p = await ctx.newPage()
        p.setDefaultTimeout(15000)
        watch(p, /ERR_CONNECTION_RESET|status of 502/)
        current = p
        const sent = { creates: 0 } // POST /api/items and /api/ops: what could create an item
        p.on('request', (r) => r.method() === 'POST' && /^\/api\/(items|ops)$/.test(new URL(r.url()).pathname) && sent.creates++)
        await signIn(p)
        await fillDevice(p, sn)
        return { ctx, p, sent, create: p.locator('form button[type=submit]') }
      }
      /** The lost answer's error: on screen, an alert with the focus, a toast and the "Check the Items list" button. */
      async function errorShown(p, label) {
        await p.waitForSelector(`${ERROR}:has-text("The item may have been created - check the Items list before you create it again.")`)
        await waitFor(`${label}: the error in view`, () => p.evaluate((sel) => {
          const r = document.querySelector(sel).getBoundingClientRect()
          return r.top >= 0 && r.bottom <= innerHeight
        }, ERROR), 3000)
        assert.equal(await p.getAttribute(ERROR, 'role'), 'alert', `${label}: read out`)
        assert.ok(await p.evaluate((sel) => document.activeElement === document.querySelector(sel), ERROR), `${label}: the focus is on the error`)
        await p.waitForSelector('.toast.err:has-text("The item may have been created - check the Items list")')
        assert.equal(norm(await p.innerText(tid('item-check-list'))), 'Check the Items list', label)
      }
      async function asks(p, label) {
        await p.waitForSelector(`${QUESTION}:has-text("This item may already exist")`)
        assert.equal(norm(await p.innerText(`${QUESTION} p`)), 'Check the Items list first, or create it again?', label)
        assert.equal(norm(await p.innerText(tid('dialog-confirm'))), 'Check the Items list', label)
        assert.equal(norm(await p.innerText(tid('dialog-cancel'))), 'Create again', label)
      }
      /** The check's answer shows next to the error, in view; the form is as it was. */
      async function answered(p, state, sn, label) {
        await p.waitForSelector(`${RESULT}[data-state="${state}"]`)
        await waitFor(`${label}: the answer in view`, () => p.evaluate((sel) => {
          const r = document.querySelector(sel).getBoundingClientRect()
          return r.top >= 0 && r.bottom <= innerHeight
        }, RESULT), 3000)
        await formKept(p, sn, label)
        return norm(await p.innerText(RESULT))
      }
      /** On a phone the recovery controls are touch targets of at least 44 px (design principle 9). */
      async function touchSize(p, sel, label) {
        const box = await p.locator(sel).first().boundingBox()
        assert.ok(box && box.height >= 44 && box.width >= 44, `${label}: at least 44 px to tap (${JSON.stringify(box)})`)
      }
      async function formKept(p, sn, label) {
        assert.equal(new URL(p.url()).pathname, '/items/new', `${label}: the form stays`)
        const now = await p.evaluate(() => ({
          type: document.querySelector('form select').selectedOptions[0]?.textContent.trim(),
          manufacturer: document.querySelector('#f-manufacturer')?.value, model: document.querySelector('#f-model')?.value,
          serial: document.querySelector('#f-serial')?.value,
        }))
        assert.deepEqual(now, { type: 'Device', manufacturer: 'Ubiquiti', model: 'U6-Lite', serial: sn }, `${label}: what was entered`)
      }

      // phone: QuickIMS made the item, the answer was lost on the way back
      const SN_LOST = `SN-NML-${RUN}`
      const phone = await openForm({ width: 390, height: 844 }, true, SN_LOST)
      try {
        const { p, sent, create } = phone
        const h = lose(true)
        await p.route('**/api/items', h)
        await create.tap()
        await errorShown(p, 'phone')
        await touchSize(p, tid('item-check-list'), 'phone: Check the Items list')
        await shot(p, '6-phone-lost-answer')
        await p.unroute('**/api/items', h)
        const made = await withSerial(p, SN_LOST)
        assert.equal(made.length, 1, 'QuickIMS made the item once')
        const before = sent.creates
        // QuickIMS cannot be reached yet: the check says so, and nothing else changes
        const down = (route) => route.abort('connectionreset')
        await p.route('**/api/lookup/batch', down)
        await p.tap(tid('item-check-list'))
        assert.equal(await answered(p, 'error', SN_LOST, 'phone, cannot check'), 'Could not check the Items list: No connection to the server')
        await p.unroute('**/api/lookup/batch', down)
        // the next Create asks; a tap beside the question: neither - nothing is sent, the form stays
        await create.tap()
        await asks(p, 'phone')
        for (const b of ['dialog-confirm', 'dialog-cancel']) await touchSize(p, tid(b), `phone: the question's ${b}`)
        await shot(p, '6-phone-question')
        const beside = await p.evaluate((sel) => ({ x: 20, y: Math.round(document.querySelector(sel).getBoundingClientRect().top / 2) }), QUESTION)
        assert.ok(await p.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('modal-backdrop'), beside), 'beside the question is the backdrop')
        await p.touchscreen.tap(beside.x, beside.y)
        await p.waitForSelector(QUESTION, { state: 'detached' })
        await formKept(p, SN_LOST, 'phone, a tap beside')
        // Check the Items list (the question's button): found in place, with a link to the item; the form stays
        await create.tap()
        await asks(p, 'phone, again')
        await p.tap(tid('dialog-confirm'))
        const said = await answered(p, 'found', SN_LOST, 'phone, found')
        assert.equal(said, `Found: ${made[0].name} ${made[0].code} Serial number: ${SN_LOST}`, 'the item found and why')
        assert.equal(await p.getAttribute(tid('item-check-found'), 'href'), `/items/${made[0].id}`, 'a link to the item found')
        await shot(p, '6-phone-found')
        await touchSize(p, tid('item-check-found'), 'phone: the item found')
        // found: the next Create asks whether to make a second one (Cancel: nothing is sent)
        await create.tap()
        await p.waitForSelector(`${QUESTION}:has-text("This item is already in the Items list")`)
        assert.equal(norm(await p.innerText(`${QUESTION} p`)), `Found: ${made[0].name} (${made[0].code}). Create it again anyway?`)
        assert.equal(norm(await p.innerText(tid('dialog-confirm'))), 'Create again')
        await p.tap(tid('dialog-cancel'))
        await p.waitForSelector(QUESTION, { state: 'detached' })
        // the link to the item, then Back: the form, the message, the answer and the question are all still there
        await p.tap(tid('item-check-found'))
        await p.waitForURL((u) => u.pathname === `/items/${made[0].id}`)
        await p.waitForSelector(`text=${made[0].code}`)
        await p.goBack()
        await p.waitForURL((u) => u.pathname === '/items/new')
        await p.waitForSelector(`${RESULT}[data-state="found"]`)
        await formKept(p, SN_LOST, 'phone, after Back')
        assert.match(norm(await p.innerText(ERROR)), /The item may have been created - check the Items list before you create it again\./, 'the message after Back')
        await shot(p, '6-phone-after-back')
        await create.tap()
        await p.waitForSelector(`${QUESTION}:has-text("This item is already in the Items list")`)
        await p.tap(tid('dialog-cancel'))
        await p.waitForSelector(QUESTION, { state: 'detached' })
        // another serial number typed in: that answer was about other values - it goes, and Create asks in general again
        await p.fill('#f-serial', `${SN_LOST}-2`)
        await p.waitForSelector(RESULT, { state: 'detached' })
        await create.tap()
        await asks(p, 'phone, the serial number changed')
        await p.tap(tid('dialog-confirm')) // Check the Items list: the new serial number
        assert.equal(await answered(p, 'none', `${SN_LOST}-2`, 'phone, the new serial number'), 'Not found in the Items list - you can create it again.')
        assert.equal(sent.creates, before, 'nothing was sent after the lost answer')
        assert.equal((await withSerial(p, SN_LOST)).length, 1, 'still one item')

        // the kept form is used once: left by the navigation (kept), Back (back again), then Create again on purpose
        // while QuickIMS is down (saved on this device, the Sync page) - Back from there starts an empty form, and the
        // old one never comes back
        const SN_KEEP = `SN-NMK-${RUN}`
        await fillDevice(p, SN_KEEP)
        let h2 = lose(false)
        await p.route('**/api/items', h2)
        await create.tap()
        await errorShown(p, 'phone, kept')
        await p.unroute('**/api/items', h2)
        await p.tap('.bottomnav a[href="/items"]')
        await p.waitForURL((u) => u.pathname === '/items')
        await p.goBack()
        await p.waitForURL((u) => u.pathname === '/items/new')
        await p.waitForSelector(ERROR)
        await formKept(p, SN_KEEP, 'phone, kept after Back')
        const proxyDown = (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 502, contentType: 'text/html', body: '<html><head><title>502 Bad Gateway</title></head></html>' }) : route.continue())
        for (const url of ['**/api/items', '**/api/ops']) await p.route(url, proxyDown)
        await create.tap()
        await asks(p, 'phone, kept')
        await p.tap(tid('dialog-cancel')) // Create again
        await p.waitForSelector('.toast:has-text("Saved on this device - it will be created when the connection is back")')
        await p.waitForURL((u) => u.pathname === '/queue')
        for (const url of ['**/api/items', '**/api/ops']) await p.unroute(url, proxyDown)
        await p.goBack()
        await p.waitForURL((u) => u.pathname === '/items/new')
        await p.waitForSelector(tid('name-field'))
        await sleep(500)
        assert.equal(await p.locator(ERROR).count(), 0, 'Back after Create again: no old message')
        assert.equal(await p.evaluate(() => document.querySelector('#f-serial')?.value ?? ''), '', 'Back after Create again: an empty form')
        await waitFor('the item saved on this device created once QuickIMS answers again', async () => (await withSerial(p, SN_KEEP)).length === 1, 20000)
      } finally {
        await phone.ctx.close()
      }

      // desktop: QuickIMS never got the request; the check finds nothing, and Create makes the item, once
      const SN_RETRY = `SN-NMR-${RUN}`
      const desk = await openForm({ width: 1280, height: 860 }, false, SN_RETRY)
      try {
        const { p, sent, create } = desk
        let h = lose(false)
        await p.route('**/api/items', h)
        await create.click()
        await errorShown(p, 'desktop')
        await p.unroute('**/api/items', h)
        assert.equal((await withSerial(p, SN_RETRY)).length, 0, 'not made')
        let before = sent.creates
        await p.click(tid('item-check-list')) // the error's own button
        assert.equal(await answered(p, 'none', SN_RETRY, 'desktop, not found'), 'Not found in the Items list - you can create it again.')
        assert.equal(sent.creates, before, 'the check sends nothing that could create an item')
        await shot(p, '6-desktop-not-found')
        await create.click()
        await p.waitForURL(/\/items\/\d+$/)
        assert.equal(await p.locator(QUESTION).count(), 0, 'not found: no question')
        assert.equal((await withSerial(p, SN_RETRY)).length, 1, 'created once')
        assert.equal(sent.creates, before + 1, 'one request')

        // "Create again" from the question makes the item, once
        const SN_AGAIN = `SN-NMA-${RUN}`
        await fillDevice(p, SN_AGAIN)
        h = lose(false)
        await p.route('**/api/items', h)
        await create.click()
        await errorShown(p, 'desktop, again')
        await p.unroute('**/api/items', h)
        before = sent.creates
        await create.click()
        await asks(p, 'desktop')
        await p.click(tid('dialog-cancel'))
        await p.waitForURL(/\/items\/\d+$/)
        assert.equal((await withSerial(p, SN_AGAIN)).length, 1, 'Create again made it once')
        assert.equal(sent.creates, before + 1, 'one request')

        // the form kept for Back is used once: a reload after Back starts an empty form, as a reload always did
        const SN_BACK = `SN-NMB-${RUN}`
        await fillDevice(p, SN_BACK)
        h = lose(false)
        await p.route('**/api/items', h)
        await create.click()
        await errorShown(p, 'desktop, kept')
        await p.unroute('**/api/items', h)
        await p.click('.sidebar a[href="/items"]')
        await p.waitForURL((u) => u.pathname === '/items')
        await p.goBack()
        await p.waitForURL((u) => u.pathname === '/items/new')
        await p.waitForSelector(ERROR)
        await formKept(p, SN_BACK, 'desktop, kept after Back')
        await p.reload()
        await p.waitForSelector(tid('name-field'))
        await sleep(500)
        assert.equal(await p.locator(ERROR).count(), 0, 'a reload after Back: no old message')
        assert.equal(await p.evaluate(() => document.querySelector('#f-serial')?.value ?? ''), '', 'a reload after Back: an empty form')

        // the proxy's own 502 (QuickIMS is down, it did not get the request): saved on this device at once, no question
        const SN_502 = `SN-NMQ-${RUN}`
        await fillDevice(p, SN_502)
        const down = (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 502, contentType: 'text/html', body: '<html><head><title>502 Bad Gateway</title></head></html>' }) : route.continue())
        for (const url of ['**/api/items', '**/api/ops']) await p.route(url, down)
        await create.click()
        await p.waitForSelector('.toast:has-text("Saved on this device - it will be created when the connection is back")')
        await p.waitForURL((u) => u.pathname === '/queue')
        assert.equal(await p.locator(QUESTION).count(), 0, 'no question')
        assert.equal((await withSerial(p, SN_502)).length, 0, 'waits on this device')
        for (const url of ['**/api/items', '**/api/ops']) await p.unroute(url, down)
        await waitFor('the queued item created once QuickIMS answers again', async () => (await withSerial(p, SN_502)).length === 1, 20000)
      } finally {
        await desk.ctx.close()
        current = page
      }
    })

    // ---- 7. a field's own error -----------------------------------------------------------------------------------------
    await step('7. a phone, 422 "Please check the fields": the view and the focus stay on the field with the error (Model), not on the box above the form', async () => {
      const now = (await apiOk(page, 'GET', '/api/item-types')).find((t) => t.id === device.id)
      await apiOk(page, 'PUT', `/api/item-types/${device.id}`, { ...now, fields: now.fields.map((f) => (f.key === 'model' ? { ...f, required: true } : f)) })
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 })
      try {
        const p = await ctx.newPage()
        p.setDefaultTimeout(15000)
        watch(p, /status of 422/)
        current = p
        await signIn(p)
        const SN_422 = `SN-NMF-${RUN}`
        await newDeviceForm(p)
        await p.fill('#f-manufacturer', 'Ubiquiti')
        await p.fill('#f-serial', SN_422) // the Model stays empty
        const create = p.locator('form button[type=submit]')
        await create.scrollIntoViewIfNeeded()
        const before = await p.evaluate(() => Math.round(scrollY))
        assert.ok(before > 0, `the phone scrolls down to Create (${before} px)`)
        const answered = p.waitForResponse((r) => new URL(r.url()).pathname === '/api/items' && r.request().method() === 'POST')
        await create.tap()
        assert.equal((await answered).status(), 422, 'the server asks for the Model')
        await p.waitForSelector(`${tid('item-form-error')}:has-text("Please check the fields")`)
        await p.waitForFunction(() => document.activeElement?.id === 'f-model', null, { timeout: 3000 }).catch(() => {})
        const at = await p.evaluate(() => {
          const err = document.querySelector('#f-model')?.closest('.field')?.querySelector('.error')
          const r = err?.getBoundingClientRect()
          const top = document.querySelector('.topbar').getBoundingClientRect().bottom
          const navTop = document.querySelector('.bottomnav').getBoundingClientRect().top
          return {
            text: err?.textContent.trim(), inView: !!r && r.top >= top && r.bottom <= navTop, scrollY: Math.round(scrollY),
            focus: document.activeElement?.id || document.activeElement?.dataset?.testid || document.activeElement?.tagName,
          }
        })
        await shot(p, '7-phone-field-error')
        assert.equal(at.text, 'Model is required', 'the field says what is missing')
        assert.equal(at.focus, 'f-model', `the focus is on Model (${JSON.stringify(at)})`)
        assert.ok(at.inView, `Model's error is in view (${JSON.stringify(at)})`)
        // the box appears above the form; the browser keeps what is in view where it was (scroll anchoring) - the page
        // never moves up to the box
        assert.ok(at.scrollY >= before - 2, `the page stays where it was: no jump to the box above the form (${before} → ${at.scrollY})`)
        await p.fill('#f-model', 'U6-Lite')
        await create.tap()
        await p.waitForURL(/\/items\/\d+$/)
        assert.equal(await p.locator('.modal[role=alertdialog]').count(), 0, 'no question')
        const made = (await apiOk(p, 'GET', `/api/items?q=${encodeURIComponent(SN_422)}&per_page=10`)).items
        assert.equal(made.length, 1, 'created once the Model is filled in')
      } finally {
        await ctx.close()
        current = page
        await apiOk(page, 'PUT', `/api/item-types/${device.id}`, now) // the Model as it was
      }
    })
  } finally {
    for (const undo of restore) await undo().catch(() => {})
    await browser.close()
  }

  if (errors.length) {
    console.log('JavaScript errors:\n  ' + errors.join('\n  '))
    process.exit(1)
  }
  log('NAMING OK')
})().catch((e) => {
  console.error('NAMING FAILED:', e.message)
  process.exit(1)
})
