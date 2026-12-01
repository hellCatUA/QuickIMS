// End-to-end test of the Honeywell scanner in USB Serial (COM port) mode, against the simulated
// scanner of e2e/honeywell-sim.js (it replaces navigator.serial with a mock port). It uses every
// control of the scanner settings page (/me/scanner) and the scanner features elsewhere (photo
// from the scanner in attachments, trigger button in scan fields, confirmation beeps on /scan, top
// bar, sidebar, phone menu, device page), and checks both what reached the scanner (its active
// and saved settings, events, BEL beeps, commands) and what the page shows. Fails on page errors.
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=… SHOTS=/tmp/shots node e2e/scanner.cjs
// It signs in with QUICKIMS_USER (default admin) / PASS (default correct-horse-1); it does not read $USER, which
// shells set to your own login name. The instance needs that account: run it after e2e/smoke.cjs (see the
// README), or start the server on a new data directory with ADMIN_USERNAME / ADMIN_PASSWORD. It then marks the
// setup as complete itself and creates its own item.
// SIM_OPTS='{"chunkSize":1}' passes simulator options (see the head of e2e/honeywell-sim.js) for
// the whole run. After the full run the core flow runs again with the reply framing variant of
// the spec (SYN M CR echoed, CR LF after every reply, 1-byte chunks, length-framed pictures);
// VARIANT=0 skips it. SECTIONS=sounds,photo runs only some sections (setup and connect always run); the
// sections: sounds scanning codes photo attachments lab advanced elsewhere limited ports open-error insecure
// mobile unsupported fixes variant. 'ports': another allowed serial device listed before the scanner (Choose
// another port…, Show all ports, Forget this port, replug); 'open-error': a port the system does not open (the
// per-system steps on the Scanner page and This device); 'insecure': QuickIMS at a plain http:// address that is
// not localhost (only when BASE is http://127.0.0.1 or http://localhost: a second Chromium maps inv.test there);
// 'fixes': texts checked against the guide, the "Light only" preset, This device → Feedback, the Lab console's
// guard and read-back, the '>' trigger mode query, leaving the page with unsaved changes, a test value not put
// back yet (shown on every tab, under This device and in the top bar).
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const BASE = process.env.BASE || 'http://127.0.0.1:8000'
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const SIM_PATH = path.join(__dirname, 'honeywell-sim.js')
const SIM_OPTS = parseJson(process.env.SIM_OPTS, 'SIM_OPTS')
const VARIANT_OPTS = { echoPrefix: true, trailer: '\r\n', chunkSize: 1, imageFraming: 'syn-fe-len' }
const SECTIONS = (process.env.SECTIONS || '').split(',').map((s) => s.trim()).filter(Boolean)
const want = (s) => !SECTIONS.length || SECTIONS.includes(s)
const TAG = Object.keys(SIM_OPTS).length ? 'opts-' : ''
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qims-scanner-e2e-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tid = (id) => `[data-testid="${id}"]`

const TABS = ['connection', 'sounds', 'scanning', 'codes', 'photo', 'lab', 'advanced']
const SOUND_KEYS = ['BEPLVL', 'BEPBEP', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED', 'BEPFQ2', 'BEPERR', 'BEPPWR', 'BEPTRG']
const GOOD_KEYS = ['BEPLVL', 'BEPBEP', 'BEPFQ1', 'BEPBIP', 'BEPRPT', 'BEPLED']
const SOUND_DEFAULTS = { BEPLVL: '3', BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1', BEPLED: '1', BEPFQ2: '250', BEPERR: '1', BEPPWR: '1', BEPTRG: '0' }
// lib/scanner/honeywell/sounds.js, written out so the test notices when a preset changes
const GOOD_PRESETS = {
  standard: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1' },
  double: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '2' },
  chirp: { BEPBEP: '1', BEPFQ1: '4200', BEPBIP: '1', BEPRPT: '1' },
  low: { BEPBEP: '1', BEPFQ1: '1600', BEPBIP: '0', BEPRPT: '1' },
  triple: { BEPBEP: '1', BEPFQ1: '2700', BEPBIP: '1', BEPRPT: '3' },
  silent: { BEPBEP: '0', BEPLED: '1' },
}
const ERROR_PRESETS = {
  razz: { BEPFQ2: '250', BEPERR: '1' },
  razz2: { BEPFQ2: '250', BEPERR: '2' },
  medium: { BEPFQ2: '3250', BEPERR: '1' },
  high: { BEPFQ2: '4200', BEPERR: '1' },
}
// sounds.js: "Light only" also turns the good-read light on (its name promises it); it is matched by BEPBEP alone
const SCANNING_DEFAULTS = { DLYGRD: '0', DLYRRD: '750', DLY2RR: '0', TRGPTO: '5000', TRGSTO: '30000', TRGSSW: '1', SCNLED: '1', SCNAIM: '2', DECWIN: '0', DECLDI: '0', TRGPCK: '1' }
const CODES_DEFAULTS = { QRCENA: '1', IDMENA: '1', PDFENA: '1', AZTENA: '1', MAXENA: '0', MPDENA: '0', COMENA: '0', DOTENA: '0', QRCWEB: '1', DPMENA: '0', POSTAL: '0', RMVFNC: '0' }
const TRIGGER_MODES = ['PAPHHF', 'PAPHHS', 'PAPTPR', 'PAPSPN', 'PAPSPE']
const AUTO_PROBES = ['commands', 'identity', 'customPitch', 'hostAck', 'photo']

function parseJson(text, name) {
  try {
    return JSON.parse(text || '{}')
  } catch (e) {
    console.error(`${name} is not valid JSON: ${e.message}`)
    process.exit(2)
  }
}

// ---- results, page errors, screenshots -----------------------------------------------------
const results = []
const errors = []
let current = null // the page of the running step (failure screenshots, recovery)

async function step(name, fn) {
  const t0 = Date.now()
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ok   ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  } catch (e) {
    results.push({ name, ok: false, error: e })
    console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n').slice(0, 8).join('\n       ')}`)
    if (current) {
      await shot(current, `FAIL-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}`).catch(() => {})
      await recover(current)
    }
  }
}

function watchErrors(page) {
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  page.on('console', (m) => {
    // 401: the app asks for the session before signing in; ERR_INTERNET_DISCONNECTED: the
    // upload this test aborts on purpose
    if (m.type() === 'error' && !/401|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${page.url()}: console: ${m.text()}`)
  })
}

async function shot(page, name, fullPage = false) {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `e2e-${TAG}${name}.png`), fullPage })
}

// After a failed step: close dialogs so the next step can run.
async function recover(page) {
  try {
    for (let i = 0; i < 3; i++) {
      const cancel = page.locator('.modal[role=alertdialog] .modal-foot button').first()
      if (await cancel.count()) await cancel.click({ timeout: 2000 }).catch(() => {})
      if (await page.locator('.modal').count()) await page.keyboard.press('Escape').catch(() => {})
      await sleep(200)
    }
    await settle(page, 300, 5000)
  } catch {
    /* the next step starts from a fresh page anyway */
  }
}

// ---- browser helpers -------------------------------------------------------------------------
// Records every tone the app plays on the computer speaker (previews, confirmation sounds).
function toneSpy() {
  window.__qimsTones = []
  const proto = window.OscillatorNode && window.OscillatorNode.prototype
  if (!proto) return
  const start = proto.start
  proto.start = function (...args) {
    try {
      window.__qimsTones.push({ freq: this.frequency.value, type: this.type })
    } catch {
      /* ignore */
    }
    return start.apply(this, args)
  }
}

async function openPage(browser, { viewport = { width: 1280, height: 860 }, sim = {}, storageState, init = null } = {}) {
  const context = await browser.newContext({ viewport, acceptDownloads: true, storageState, permissions: ['clipboard-read', 'clipboard-write'] })
  await context.addInitScript(toneSpy)
  if (init) await context.addInitScript(init)
  if (sim) {
    await context.addInitScript({ path: SIM_PATH })
    await context.addInitScript((o) => window.QimsHoneywellSim.installMockSerial(o), { latencyMs: 2, ...SIM_OPTS, ...sim })
  }
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  watchErrors(page)
  // Unsaved scanner changes make a reload ask first ("Leave site?"): count those prompts and leave.
  page.beforeUnloads = 0
  page.on('dialog', (d) => {
    if (d.type() !== 'beforeunload') return d.dismiss().catch(() => {})
    page.beforeUnloads++
    return d.accept().catch(() => {})
  })
  return { context, page }
}
const cookiesOnly = (state) => ({ cookies: state.cookies, origins: [] })

const text = async (page, id) => (await page.innerText(tid(id))).trim()
const pressed = async (page, id) => (await page.getAttribute(tid(id), 'aria-pressed')) === 'true'
const count = (page, sel) => page.locator(sel).count()

async function waitText(page, id, re, timeout = 10000) {
  await page.waitForFunction(
    ([id, src, flags]) => new RegExp(src, flags).test(document.querySelector(`[data-testid="${id}"]`)?.textContent || ''),
    [id, re.source, re.flags],
    { timeout },
  )
}
const waitStatus = (page, s, timeout = 15000) => waitText(page, 'scanner-status', new RegExp(s), timeout)
// The COM scanner answers commands (the top-bar link is on every page).
async function waitReady(page, timeout = 15000) {
  await page.waitForFunction(() => /COM scanner: Ready/.test(document.querySelector('[data-testid="topbar-scanner"]')?.getAttribute('title') || ''), null, { timeout })
}
async function expectToast(page, re, timeout = 8000) {
  await page.waitForFunction(([src, flags]) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src, flags).test(t.textContent)), [re.source, re.flags], { timeout })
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
// App confirm dialog (lib/ui.js confirmDialog): Cancel is the first button, the action the last.
async function answerDialog(page, accept, title = null) {
  const dlg = page.locator('.modal[role=alertdialog]')
  await dlg.waitFor({ timeout: 5000 })
  if (title) assert.match(await dlg.locator('h2').innerText(), title)
  await dlg.locator('.modal-foot button').nth(accept ? 1 : 0).click()
  await dlg.waitFor({ state: 'detached', timeout: 5000 })
}
async function openTab(page, id) {
  await page.click(tid(`tab-${id}`))
  await page.waitForFunction((id) => new URL(location.href).searchParams.get('tab') === id, id)
  await settle(page)
}
// The element is fully visible below the top bar, and smooth scrolling has finished (same place
// in two checks 100 ms apart).
async function waitInView(page, id, timeout = 5000) {
  await page.waitForFunction(
    (id) => {
      const r = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect()
      const head = document.querySelector('header.topbar')?.getBoundingClientRect().bottom || 0
      const still = window.__qimsLastTop === r?.top
      window.__qimsLastTop = r?.top
      return !!r && r.height > 0 && r.top >= head - 1 && r.bottom <= innerHeight && still
    },
    id,
    { timeout, polling: 100 },
  )
}
async function noHScroll(page, label) {
  const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))
  assert.ok(w.sw <= w.cw + 1, `${label}: the page scrolls sideways (${w.sw} > ${w.cw} px)`)
}
async function download(page, click) {
  const [d] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), click()])
  const file = path.join(TMP, d.suggestedFilename())
  await d.saveAs(file)
  return { name: d.suggestedFilename(), file, text: fs.readFileSync(file, 'utf8'), bytes: fs.readFileSync(file) }
}
const hwSettingsLS = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('qims.honeywell') || '{}'))
const tones = (page) => page.evaluate(() => window.__qimsTones.length)
const tonesSince = (page, n) => page.evaluate((n) => window.__qimsTones.slice(n), n)

// ---- the simulated scanner (window.__qimsSim) ---------------------------------------------------
// Times are Date.now() values: the simulator stamps commands and events with the same clock.
const S = {
  /** Commands the scanner received since `t`, as text ('BEPLVL?!'). */
  since: (page, t) => page.evaluate((t) => window.__qimsSim.commands.filter((c) => c.at >= t).map((c) => c.text), t),
  get: (page, key, table = 'active') => page.evaluate(([k, tb]) => window.__qimsSim.get(k, tb) ?? null, [key, table]),
  many: (page, keys, table = 'active') => page.evaluate(([ks, tb]) => Object.fromEntries(ks.map((k) => [k, window.__qimsSim.get(k, tb) ?? null])), [keys, table]),
  events: (page, type, t) =>
    page.evaluate(([ty, t]) => window.__qimsSim.events.filter((e) => e.at >= t && (!ty || e.type === ty)).map((e) => ({ type: e.type, at: e.at, detail: e.detail })), [type, t]),
  scan: (page, value, opts = {}) => page.evaluate(([v, o]) => window.__qimsSim.scan(v, o), [value, opts]),
  state: (page) => page.evaluate(() => window.__qimsSim.state()),
  run: (page, fn, arg) => page.evaluate(fn, arg),
}
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]))

async function waitEvents(page, type, t, n = 1, { timeout = 10000, where = null } = {}) {
  const end = Date.now() + timeout
  for (;;) {
    const list = (await S.events(page, type, t)).filter((e) => !where || where(e))
    if (list.length >= n) return list
    if (Date.now() > end) throw new Error(`expected ${n} "${type}" event(s) from the scanner, got ${list.length}`)
    await sleep(60)
  }
}
const waitArmed = (page, t) => waitEvents(page, 'photo', t, 1, { where: (e) => e.detail.phase === 'armed' })
// Exactly n BEL beeps since t (waits for them, then makes sure no more follow).
async function expectBels(page, t, n) {
  if (n) await waitEvents(page, 'bel', t, n, { timeout: 5000 })
  await sleep(500)
  const got = (await S.events(page, 'bel', t)).length
  assert.equal(got, n, `expected ${n} BEL beep(s) on the scanner, got ${got}`)
}

// Wait until QuickIMS and the scanner are quiet: no command, no byte in either direction and no
// busy indicator for `quiet` ms.
async function settle(page, quiet = 400, max = 12000) {
  const start = Date.now()
  let last = null
  let since = Date.now()
  while (Date.now() - start < max) {
    let sig = 'x'
    try {
      sig = await page.evaluate(() => {
        const s = window.__qimsSim
        const at = (a) => (a && a.length ? a[a.length - 1].at : 0)
        return [s ? at(s.commands) : 0, s ? at(s.rxLog) : 0, s ? at(s.txLog) : 0, document.querySelector('[data-testid="scanner-busy"]') ? 'busy' : ''].join('/')
      })
    } catch {
      sig = `navigating ${Date.now()}`
    }
    if (sig !== last) {
      last = sig
      since = Date.now()
    } else if (!sig.endsWith('busy') && Date.now() - since >= quiet) return
    await sleep(60)
  }
}

// Start a section from a known state: factory-fresh scanner, freshly loaded page, scanner ready.
async function fresh(page, url) {
  await recover(page)
  await page
    .evaluate(() => {
      const s = window.__qimsSim
      if (!s) return
      s.reset()
      if (!s.attached) s.reconnect()
    })
    .catch(() => {})
  await page.goto(BASE + url)
  await waitReady(page)
  await settle(page)
}

async function expectSaved(page, values, label = '') {
  assert.deepEqual(await S.many(page, Object.keys(values), 'saved'), values, `${label} saved on the scanner`)
}
async function expectActive(page, values, label = '') {
  assert.deepEqual(await S.many(page, Object.keys(values), 'active'), values, `${label} active on the scanner`)
}
// Commands that change something (a query such as 'BEPLVL?!' only reads).
const writes = (cmds) => cmds.filter((c) => !/[?^*][.!]?$/.test(c))
const allEnd = (cmds, ch) => cmds.length > 0 && cmds.every((c) => c.endsWith(ch))

// ================================================================================================
// setup
// ================================================================================================
async function setup(page) {
  const user = USER
  await page.goto(BASE + '/login?manual=1') // the local form also where single sign-on signs in automatically
  let failure = null
  try {
    await page.fill('#u', user, { timeout: 10000 })
    await page.fill('#p', PASS)
    await page.click('button[type=submit]')
    // signed in (another page), or refused (the form shows an error): no need to wait for a time-out
    await page.waitForFunction(() => !location.pathname.startsWith('/login') || !!document.querySelector('[data-testid="login-local"] .error'), null, { timeout: 10000 })
  } catch (e) {
    failure = e
  }
  // Signed in? A new URL alone does not say so: on an instance without an administrator the login page moves
  // on to First Setup by itself. Say why instead of failing later with a bare timeout or a 401.
  const state = await page.evaluate(async () => ({
    signedIn: (await fetch('/api/me')).ok,
    status: await fetch('/api/setup/status').then((r) => r.json()).catch(() => null),
  })).catch(() => ({}))
  if (!state.signedIn) {
    if (state.status?.has_admin === false) {
      throw new Error(`${BASE} has no administrator yet (First Setup was not done): run e2e/smoke.cjs on it first, or start the server with ADMIN_USERNAME and ADMIN_PASSWORD`)
    }
    const said = await page.locator('[data-testid="login-local"] .error').first().innerText({ timeout: 1000 }).catch(() => '')
    throw new Error(`Sign-in as "${user}" failed${said ? ` (${said})` : ''}: set QUICKIMS_USER and PASS.${failure ? ' ' + String(failure.message).split('\n')[0] : ''}`)
  }
  const r = await page.evaluate(async (serial) => {
    const me = await (await fetch('/api/me')).json()
    const h = { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }
    await fetch('/api/setup/complete', { method: 'POST', headers: h })
    const types = await (await fetch('/api/item-types')).json()
    const device = types.find((t) => t.name === 'Device') || types[0]
    const res = await fetch('/api/items', { method: 'POST', headers: h, body: JSON.stringify({ item_type_id: device.id, attributes: { manufacturer: 'Honeywell', model: 'E2E target', serial } }) })
    return { status: res.status, item: await res.json() }
  }, `SN-SCANNER-E2E-${Date.now()}`)
  assert.ok(r.status < 300 && r.item.id && r.item.code, `item created: ${JSON.stringify(r)}`)
  return { id: r.item.id, code: r.item.code }
}

// ================================================================================================
// header, tabs, Connection tab
// ================================================================================================
async function connectSection(page) {
  await step('connect: Connect picks the port; QuickIMS asks the scanner who it is', async () => {
    await page.goto(BASE + '/me/scanner')
    await page.waitForSelector(tid('scanner-status'))
    assert.equal(await text(page, 'scanner-status'), 'Not connected')
    assert.equal(await count(page, tid('scanner-disconnect')), 0)
    await shot(page, '01-not-connected')
    const t = Date.now()
    await page.click(tid('scanner-connect'))
    await waitStatus(page, 'Ready')
    await settle(page)
    const cmds = await S.since(page, t)
    assert.deepEqual(cmds.slice(0, 2), ['BEPLVL?!', 'REVINF.'], `hello: ${cmds.join(' ')}`)
    assert.ok(cmds.includes('BEP?!') && cmds.includes('BELBEP?!'), `sound settings read: ${cmds.join(' ')}`)
    const ev = await S.events(page, null, t)
    assert.ok(ev.some((e) => e.type === 'port-request' && e.detail.result === 'granted'), 'the port chooser was used')
    assert.ok(ev.some((e) => e.type === 'port-open'), 'port opened')
    assert.ok(ev.some((e) => e.type === 'signals' && e.detail.dataTerminalReady && e.detail.requestToSend), 'DTR and RTS set')
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    assert.equal(await text(page, 'scanner-identity'), `${id.productName} · S/N ${id.serial} · ${id.firmware}`)
    assert.match(await text(page, 'scanner-port'), /USB 0c2e:0b61 \(Honeywell\)/)
    const asked = ev.find((e) => e.type === 'port-request' && e.detail.result === 'granted')
    assert.deepEqual(asked.detail.filters, [{ usbVendorId: 0x0c2e }, { usbVendorId: 0x0536 }], 'the port list shows Honeywell devices')
    assert.equal(ev.find((e) => e.type === 'port-open').detail.bufferSize, 65536, 'opened with 64 KiB buffers (photos)')
    assert.ok(await count(page, tid('scanner-choose-port')), 'Choose another port… in the header')
    assert.ok(await count(page, tid('scanner-forget-port')), 'Forget this port in the header')
    assert.ok(await count(page, tid('sound-volume-3')), 'the Sounds tab is shown first when the scanner is ready')
    await shot(page, '02-ready')
  })

  await step('connection: troubleshooting tips for Linux, the wrong device and the system log', async () => {
    await openTab(page, 'connection')
    await page.click(`${tid('scanner-tips')} summary`)
    const tips = await text(page, 'scanner-tips')
    for (const want of ['sudo usermod -aG dialout "$USER"', 'log out and back in', 'ModemManager', 'ATTRS{idVendor}=="0c2e", ENV{ID_MM_DEVICE_IGNORE}="1"',
      'sudo udevadm control --reload-rules', 'sudo snap connect chromium:raw-usb', 'Google Chrome from its .deb package does not', 'not tested with the 1960g',
      'Choose another port…', 'Forget this port', 'about://device-log', 'SerialAllowUsbDevicesForUrls']) {
      assert.ok(tips.includes(want), `the tips mention ${want}`)
    }
    await page.click(`${tid('scanner-tips')} summary`)
  })

  await step('tabs: every tab opens from its button and from ?tab=', async () => {
    const marker = { connection: 'scanner-check', sounds: 'sound-volume-3', scanning: 'trigger-mode-PAPHHF', codes: 'codes-carrier', photo: 'photo-test', lab: 'lab-run-auto', advanced: 'profile-export' }
    for (const t of TABS) {
      await openTab(page, t)
      await page.waitForSelector(tid(marker[t]))
      assert.equal(await page.getAttribute(tid(`tab-${t}`), 'aria-selected'), 'true')
    }
    await page.goto(BASE + '/me/scanner?tab=codes')
    await page.waitForSelector(tid('codes-carrier'))
    await waitReady(page)
    await settle(page)
  })

  await step('connection: check connection, prepare the scanner (cancel and confirm)', async () => {
    await openTab(page, 'connection')
    let t = Date.now()
    await page.click(tid('scanner-check'))
    await waitText(page, 'scanner-check-result', /answered in \d+ ms/)
    await settle(page)
    assert.equal((await S.since(page, t))[0], 'BEPLVL?!')
    t = Date.now()
    await page.click(tid('scanner-prepare'))
    await answerDialog(page, false, /Prepare the scanner/)
    await sleep(300)
    assert.deepEqual(writes(await S.since(page, t)), [], 'cancel sends nothing')
    // the scanner has no suffix yet: prepare adds the CR
    await S.run(page, () => window.__qimsSim.setOpt('suffix', ''))
    t = Date.now()
    await page.click(tid('scanner-prepare'))
    await answerDialog(page, true)
    await waitText(page, 'scanner-prepare-result', /Done/)
    assert.deepEqual(await S.since(page, t), ['VSUFCR.'])
    assert.equal((await S.state(page)).suffix, '990D', 'CR suffix for all symbologies')
    assert.ok(await count(page, `${tid('setup-step-prepare')}.done`), 'setup step marked as done')
    assert.ok((await S.since(page, 0)).some((c) => /^USB(ACK|CTS)?\?!$/.test(c)), 'USB serial options read')
    assert.match(await text(page, 'conn-usback'), /Off/)
  })

  await step('connection: QuickIMS settings for the scanner are remembered', async () => {
    const scanLS = () => page.evaluate(() => JSON.parse(localStorage.getItem('qims.scanner') || '{}'))
    await page.uncheck(tid('conn-autohello'))
    await page.uncheck(tid('conn-trigger-button'))
    await page.selectOption(tid('conn-encoding'), 'windows-1252')
    await page.fill(tid('conn-idle-flush'), '250')
    await page.press(tid('conn-idle-flush'), 'Tab')
    await page.fill(tid('conn-timeout'), '50') // below the minimum: not taken
    await page.press(tid('conn-timeout'), 'Tab')
    await page.uncheck(tid('conn-autoconnect'))
    await sleep(200)
    const CONN = ['autoHello', 'triggerButton', 'encoding', 'idleFlushMs', 'commandTimeoutMs']
    let hs = await hwSettingsLS(page)
    assert.deepEqual(pick(hs, CONN), { autoHello: false, triggerButton: false, encoding: 'windows-1252', idleFlushMs: 250, commandTimeoutMs: 1500 })
    assert.equal(await page.inputValue(tid('conn-timeout')), '1500')
    assert.equal((await scanLS()).serialAutoConnect, false)
    await page.check(tid('conn-autohello'))
    await page.check(tid('conn-trigger-button'))
    await page.selectOption(tid('conn-encoding'), 'auto')
    await page.fill(tid('conn-idle-flush'), '100')
    await page.press(tid('conn-idle-flush'), 'Tab')
    await page.fill(tid('conn-timeout'), '2000')
    await page.press(tid('conn-timeout'), 'Tab')
    await page.check(tid('conn-autoconnect'))
    await sleep(200)
    hs = await hwSettingsLS(page)
    assert.deepEqual(pick(hs, CONN), { autoHello: true, triggerButton: true, encoding: 'auto', idleFlushMs: 100, commandTimeoutMs: 2000 })
    assert.equal((await scanLS()).serialAutoConnect, true)
    await page.fill(tid('conn-timeout'), '1500')
    await page.press(tid('conn-timeout'), 'Tab')
  })

  await step('connection: scans on this page are listed, not opened', async () => {
    await S.scan(page, 'PAGE-SCAN-1')
    await page.waitForSelector(`${tid('page-scan')}:has-text("PAGE-SCAN-1")`)
    assert.match(await text(page, 'scanner-last-scan'), /PAGE-SCAN-1/)
    assert.match(page.url(), /\/me\/scanner/)
    await shot(page, '03-connection')
  })

  await step('connection: the text encoding setting decides how scan bytes become text', async () => {
    const scanBytes = (a) => page.evaluate((a) => window.__qimsSim.scan(new Uint8Array(a)), a)
    const CP1252 = [0x43, 0x41, 0x46, 0xc9, 0x2d, 0x31] // 'CAFÉ-1' in Windows-1252
    const UTF8 = [0x43, 0x41, 0x46, 0xc3, 0x89, 0x2d, 0x32] // 'CAFÉ-2' in UTF-8
    await scanBytes(CP1252) // automatic: UTF-8, else Windows-1252
    await waitText(page, 'scanner-last-scan', /CAFÉ-1/)
    await scanBytes(UTF8)
    await waitText(page, 'scanner-last-scan', /CAFÉ-2/)
    await page.selectOption(tid('conn-encoding'), 'utf-8')
    await scanBytes(CP1252)
    await waitText(page, 'scanner-last-scan', /CAF\uFFFD-1/)
    await page.selectOption(tid('conn-encoding'), 'windows-1252')
    await scanBytes(UTF8)
    await waitText(page, 'scanner-last-scan', /CAFÃ‰-2/)
    await page.selectOption(tid('conn-encoding'), 'auto')
  })

  await step('connection: ACK/NAK mode on the scanner is shown and can be turned off (cancel, confirm)', async () => {
    await S.run(page, () => {
      window.__qimsSim.settings.set('USBACK', '1')
      window.__qimsSim.saved.set('USBACK', '1')
    })
    await page.click(tid('scanner-refresh'))
    await waitText(page, 'conn-usback', /On/)
    assert.ok(await page.locator('.notice:has-text("ACK/NAK mode is on")').isVisible())
    assert.ok(await page.locator(tid('scanner-usback-warning')).isVisible(), 'the warning is in the header')
    await page.click(tid('conn-usback-off'))
    await answerDialog(page, false, /ACK\/NAK/)
    assert.equal(await S.get(page, 'USBACK', 'saved'), '1')
    await page.click(tid('conn-usback-off'))
    await answerDialog(page, true)
    await waitText(page, 'conn-usback', /Off \(factory default\)/)
    assert.equal(await S.get(page, 'USBACK', 'saved'), '0')
    assert.equal(await count(page, '.notice:has-text("ACK/NAK mode is on")'), 0)
  })

  await step('connection: ACK/NAK mode is read on connect - the warning on every tab, This device and the top bar', async () => {
    await openTab(page, 'sounds')
    await S.run(page, () => {
      const s = window.__qimsSim
      s.settings.set('USBACK', '1')
      s.saved.set('USBACK', '1')
      s.disconnect() // unplugged and plugged in again: QuickIMS connects again by itself
      s.reconnect()
    })
    const t = Date.now() - 200
    await page.waitForSelector(tid('scanner-usback-warning'))
    await settle(page)
    const cmds = await S.since(page, t)
    assert.ok(cmds.includes('USBACK?!') && cmds.includes('USBCTS?!'), `read on connect: ${cmds.join(' ')}`)
    assert.ok(cmds.indexOf('USBACK?!') > cmds.indexOf('BELBEP?!'), 'after the connection check and the sound settings')
    assert.match(page.url(), /tab=sounds/)
    await openTab(page, 'scanning')
    assert.ok(await page.locator(tid('scanner-usback-warning')).isVisible(), 'on the Scanning tab too')
    assert.match(await page.getAttribute(tid('topbar-scanner'), 'title'), /ACK\/NAK mode is on/)
    await page.goto(BASE + '/me')
    await page.waitForSelector(tid('device-scanner-usback'))
    await shot(page, '06-device-usback')
    await page.click(`${tid('device-scanner-usback')} a`)
    await page.waitForURL(/\/me\/scanner\?tab=connection/)
    await waitReady(page)
    await settle(page)
    await page.click(tid('scanner-usback-off'))
    await answerDialog(page, true, /ACK\/NAK/)
    await page.waitForSelector(tid('scanner-usback-warning'), { state: 'detached' })
    assert.equal(await S.get(page, 'USBACK', 'saved'), '0')
    assert.doesNotMatch(await page.getAttribute(tid('topbar-scanner'), 'title'), /ACK\/NAK/)
  })

  await step('header: reload from the scanner reads identity and both tables', async () => {
    await openTab(page, 'sounds')
    const t = Date.now()
    await page.click(tid('scanner-refresh'))
    await expectToast(page, /Read \d+ settings from the scanner/)
    await settle(page)
    const cmds = await S.since(page, t)
    assert.ok(cmds.includes('REVINF.') && cmds.includes('BEP?!') && cmds.includes('BEP?.'), `reload: ${cmds.join(' ')}`)
  })

  await step('header: disconnect, connect again; a scanner that does not answer', async () => {
    await page.click(tid('scanner-disconnect'))
    await waitStatus(page, 'Not connected')
    assert.ok((await S.events(page, 'port-close', Date.now() - 5000)).length >= 1, 'port closed')
    await page.click(tid('scanner-connect'))
    await waitStatus(page, 'Ready')
    await settle(page)
    // the scanner stops answering commands (another mode, another brand)
    await page.click(tid('scanner-disconnect'))
    await waitStatus(page, 'Not connected')
    await S.run(page, () => window.__qimsSim.setOpt('respond', false))
    await page.click(tid('scanner-connect'))
    await waitStatus(page, 'no replies', 10000)
    assert.ok(await page.locator(tid('scanner-no-reply')).isVisible())
    assert.match(await text(page, 'scanner-wrong-port'), /^QuickIMS may be connected to the wrong port \(USB 0c2e:0b61 \(Honeywell\)\)/)
    assert.ok(await count(page, tid('scanner-no-reply-choose')), 'the notice offers Choose another port…')
    assert.ok(await page.locator(tid('good-test')).isDisabled(), 'sound tests need answers')
    // scans still arrive
    await S.scan(page, 'NO-REPLY-SCAN')
    await waitText(page, 'scanner-last-scan', /NO-REPLY-SCAN/)
    await shot(page, '04-no-reply')
    await S.run(page, () => window.__qimsSim.setOpt('respond', true))
    await openTab(page, 'connection')
    await page.click(tid('scanner-check'))
    await waitStatus(page, 'Ready')
    await settle(page)
    assert.equal(await count(page, tid('scanner-no-reply')), 0)
  })

  await step('unplug and plug in again: QuickIMS reconnects by itself', async () => {
    const t = Date.now()
    await S.run(page, () => window.__qimsSim.disconnect())
    await waitStatus(page, 'Not connected')
    await S.run(page, () => window.__qimsSim.reconnect())
    await waitStatus(page, 'Ready')
    await settle(page)
    assert.ok((await S.since(page, t)).includes('BEPLVL?!'), 'checked again after reconnecting')
  })
}

// ================================================================================================
// Sounds tab
// ================================================================================================
async function soundsSection(page) {
  await step('sounds: volume and presets are drafts (nothing is sent)', async () => {
    await fresh(page, '/me/scanner?tab=sounds')
    await page.waitForSelector(tid('sound-volume-3'))
    await settle(page)
    const t = Date.now()
    for (const v of ['0', '1', '2', '3']) {
      await page.click(tid(`sound-volume-${v}`))
      assert.equal(await pressed(page, `sound-volume-${v}`), true, `volume ${v} selected`)
    }
    assert.equal(await count(page, tid('sounds-savebar')), 0, 'High = the scanner value: nothing to save')
    await page.click(tid('sound-volume-2'))
    await page.waitForSelector(tid('sounds-save'))
    assert.match(await text(page, 'sounds-savebar'), /1 unsaved change\b[\s\S]*Volume: High → Medium/)
    const goodText = {
      standard: '1 beep · 2700 Hz · normal', double: '2 beeps · 2700 Hz · normal', chirp: '1 beep · 4200 Hz · short',
      low: '1 beep · 1600 Hz · normal', triple: '3 beeps · 2700 Hz · short', silent: 'No beep · light only',
    }
    for (const id of Object.keys(GOOD_PRESETS)) {
      await page.click(tid(`good-preset-${id}`))
      assert.equal(await pressed(page, `good-preset-${id}`), true, `${id} selected`)
      assert.equal(await text(page, 'good-summary'), goodText[id])
    }
    const errorText = { razz: '1 beep · 250 Hz (razz)', razz2: '2 beeps · 250 Hz (razz)', medium: '1 beep · 3250 Hz', high: '1 beep · 4200 Hz' }
    for (const id of Object.keys(ERROR_PRESETS)) {
      await page.click(tid(`error-preset-${id}`))
      assert.equal(await pressed(page, `error-preset-${id}`), true, `${id} selected`)
      assert.equal(await text(page, 'error-summary'), errorText[id])
    }
    // the double beep explains why it is the closest to the setup-code sound
    await page.click(tid('good-preset-double'))
    assert.match(await page.innerText(tid('good-section')), /"2 beeps"/)
    // a draft survives a tab switch
    await openTab(page, 'codes')
    await openTab(page, 'sounds')
    assert.equal(await pressed(page, 'sound-volume-2'), true, 'volume draft kept')
    assert.equal(await pressed(page, 'good-preset-double'), true, 'preset draft kept')
    assert.equal(await pressed(page, 'error-preset-high'), true)
    assert.ok(await count(page, `${tid('tab-sounds')} .unsaved-dot`), 'the tab shows unsaved changes')
    assert.deepEqual(writes(await S.since(page, t)), [], 'drafts send nothing')
    await expectActive(page, SOUND_DEFAULTS)
    await shot(page, '10-sounds-draft', true)
  })

  await step('sounds: previews play an approximate sound on this computer', async () => {
    for (const [id, v] of Object.entries(GOOD_PRESETS)) {
      const n = await tones(page)
      await page.click(tid(`good-preview-${id}`))
      await sleep(80)
      const got = await tonesSince(page, n)
      if (id === 'silent') {
        assert.equal(got.length, 0, 'light only: no sound')
        await expectToast(page, /Light only/)
      } else {
        assert.equal(got.length, Number(v.BEPRPT), `${id}: one tone per beep`)
        assert.ok(got.every((x) => x.freq === Number(v.BEPFQ1) && x.type === 'square'), `${id}: ${JSON.stringify(got)}`)
      }
    }
    for (const [id, v] of Object.entries(ERROR_PRESETS)) {
      const n = await tones(page)
      await page.click(tid(`error-preview-${id}`))
      await sleep(80)
      const got = await tonesSince(page, n)
      assert.equal(got.length, Number(v.BEPERR), `${id}: one tone per beep`)
      assert.ok(got.every((x) => x.freq === Number(v.BEPFQ2) && x.type === (v.BEPFQ2 === '250' ? 'sawtooth' : 'square')), `${id}: ${JSON.stringify(got)}`)
    }
    // the section buttons preview the draft
    await page.click(tid('good-preset-triple'))
    let n = await tones(page)
    await page.click(tid('good-preview'))
    await sleep(80)
    let got = await tonesSince(page, n)
    assert.equal(got.length, 3)
    assert.ok(got.every((x) => x.freq === 2700))
    await page.click(tid('error-preset-razz2'))
    n = await tones(page)
    await page.click(tid('error-preview'))
    await sleep(80)
    got = await tonesSince(page, n)
    assert.equal(got.length, 2)
    assert.ok(got.every((x) => x.freq === 250 && x.type === 'sawtooth'))
    // volume Off: nothing to hear
    await page.click(tid('sound-volume-0'))
    n = await tones(page)
    await page.click(tid('good-preview'))
    await expectToast(page, /The volume is Off/)
    assert.equal((await tonesSince(page, n)).length, 0)
    await page.click(tid('sound-volume-2'))
    await page.click(tid('error-preset-razz')) // = the scanner's error sound: no error draft
  })

  await step('sounds: every scan-sound preset tested on the scanner, temporarily', async () => {
    let draft = { ...pick(SOUND_DEFAULTS, GOOD_KEYS), BEPLVL: '2' }
    for (const id of ['double', 'chirp', 'low', 'triple', 'silent', 'standard']) {
      draft = { ...draft, ...GOOD_PRESETS[id] }
      await page.click(tid(`good-preset-${id}`))
      const t = Date.now()
      await page.click(tid('good-test'))
      await page.waitForSelector(tid('test-panel'))
      await settle(page)
      const sent = await S.since(page, t)
      assert.ok(sent.every((c) => c.endsWith('!')), `${id}: a test only sends temporary commands: ${sent.join(' ')}`)
      await expectActive(page, draft, id)
      await expectSaved(page, pick(SOUND_DEFAULTS, GOOD_KEYS), `${id}: nothing`)
      assert.equal(await page.getAttribute(tid('test-code'), 'src'), '/scanner-test-code.svg')
      assert.ok(await page.$eval(tid('test-code'), (img) => img.complete && img.naturalWidth > 0), 'the test code image loads')
      if (id === 'double') assert.ok(await page.evaluate(async () => (await (await fetch('/sw.js')).text()).includes('/scanner-test-code.svg')), 'the test code is precached for offline use')
      assert.equal(await count(page, tid('test-keep')), 0, 'Keep only after a scan')
      const t2 = Date.now()
      await S.scan(page, 'QIMS-SOUND-TEST')
      await page.waitForSelector(tid('test-keep'))
      const [beep] = await waitEvents(page, 'beep', t2)
      const want = { audible: draft.BEPBEP === '1', volume: 2, pitch: Number(draft.BEPFQ1), short: draft.BEPBIP === '1', count: Number(draft.BEPRPT), light: true }
      assert.deepEqual(pick(beep.detail, Object.keys(want)), want, `${id}: the scanner played the sound under test`)
      assert.match(await text(page, 'test-status'), /QIMS-SOUND-TEST/)
      assert.match(page.url(), /\/me\/scanner/, 'the test scan did not open another page')
      if (id === 'double') await shot(page, '11-sound-test')
      await page.click(tid('test-close'))
      await page.waitForSelector(tid('test-panel'), { state: 'detached' })
      await settle(page)
      await expectActive(page, pick(SOUND_DEFAULTS, GOOD_KEYS), `${id}: closing the test puts the scanner back -`)
    }
  })

  await step('sounds: test, try another, keep (saved on the scanner)', async () => {
    await page.click(tid('good-preset-double'))
    let t = Date.now()
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    await S.scan(page, 'QIMS-SOUND-TEST')
    await page.waitForSelector(tid('test-keep'))
    assert.equal((await waitEvents(page, 'beep', t))[0].detail.count, 2)
    await page.click(tid('test-retry'))
    await page.click(tid('test-pick-chirp'))
    await waitText(page, 'test-status', /Waiting for a scan/)
    await settle(page)
    await expectActive(page, { BEPLVL: '2', ...GOOD_PRESETS.chirp })
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST')
    await page.waitForSelector(tid('test-keep'))
    const [beep] = await waitEvents(page, 'beep', t)
    assert.deepEqual(pick(beep.detail, ['pitch', 'short', 'count']), { pitch: 4200, short: true, count: 1 })
    t = Date.now()
    await page.click(tid('test-keep'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await expectToast(page, /Saved to the scanner/)
    await settle(page)
    const sent = await S.since(page, t)
    assert.ok(sent.some((c) => c.endsWith('.')), `keep saves: ${sent.join(' ')}`)
    await expectSaved(page, { BEPLVL: '2', ...GOOD_PRESETS.chirp })
    await expectActive(page, { BEPLVL: '2', ...GOOD_PRESETS.chirp })
    assert.equal(await pressed(page, 'good-preset-chirp'), true)
    assert.match(await page.innerText(`${tid('good-preset-chirp')}`), /On the scanner/)
    assert.equal(await count(page, tid('sounds-savebar')), 0, 'nothing left to save')
    // the same sound again: nothing to save, nothing sent
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST')
    await page.click(tid('test-keep'))
    await expectToast(page, /Already saved on the scanner/)
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    assert.deepEqual(writes(await S.since(page, t)), [])
  })

  await step('sounds: discard drops the draft; the scanner keeps its saved sound', async () => {
    await page.click(tid('sound-volume-0'))
    await page.click(tid('good-preset-low'))
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    await expectActive(page, { BEPLVL: '0', BEPFQ1: '1600' })
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    await expectActive(page, { BEPLVL: '2', BEPFQ1: '4200' }, 'closed:')
    assert.match(await text(page, 'sounds-savebar'), /3 unsaved changes/)
    const t = Date.now()
    await page.click(tid('sounds-discard'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    assert.equal(await pressed(page, 'sound-volume-2'), true)
    assert.equal(await pressed(page, 'good-preset-chirp'), true)
    await settle(page)
    assert.deepEqual(await S.many(page, SOUND_KEYS, 'active'), await S.many(page, SOUND_KEYS, 'saved'), 'active = saved')
    assert.deepEqual(writes(await S.since(page, t)), [])
  })

  await step('sounds: leaving the page during a test puts the scanner back', async () => {
    await page.click(tid('good-preset-triple'))
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    await expectActive(page, { BEPRPT: '3', BEPFQ1: '2700' })
    await page.evaluate(() => document.querySelector('a[href="/me"]').click()) // the page's own link (the modal covers it)
    await page.waitForURL(/\/me$/)
    await settle(page)
    await expectActive(page, { BEPRPT: '1', BEPFQ1: '4200', BEPBIP: '1' }, 'left the page:')
    await page.goBack()
    await page.waitForSelector(tid('sounds-save'))
    assert.equal(await pressed(page, 'good-preset-triple'), true, 'the draft is kept')
    await page.click(tid('sounds-discard'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
  })

  await step('sounds: unplugging the scanner ends a test; it starts again with its saved sound', async () => {
    const saved = await S.many(page, SOUND_KEYS, 'saved')
    await page.click(tid('sound-volume-1'))
    await page.click(tid('good-preset-triple'))
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    await expectActive(page, { BEPLVL: '1', BEPRPT: '3' })
    await S.run(page, () => window.__qimsSim.disconnect())
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await expectToast(page, /disconnected - the test ended/)
    await waitStatus(page, 'Not connected')
    await S.run(page, () => window.__qimsSim.reconnect())
    await waitStatus(page, 'Ready')
    await settle(page)
    await expectActive(page, saved, 'power was lost:')
    assert.match(await text(page, 'sounds-savebar'), /3 unsaved changes/, 'the draft is kept')
    const t = Date.now()
    await page.click(tid('sounds-discard'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    assert.deepEqual(writes(await S.since(page, t)), [])
  })

  await step('sounds: custom pitch, length, beeps, light, error sound and other sounds; save', async () => {
    await page.click(tid('good-preset-custom'))
    await page.waitForSelector(tid('good-custom'))
    for (const hz of ['1600', '2700', '4200']) {
      await page.click(tid(`good-custom-pitch-${hz}`))
      assert.equal(await pressed(page, `good-custom-pitch-${hz}`), true)
    }
    await page.fill(tid('good-custom-pitch'), '3000')
    for (const v of ['1', '0']) {
      await page.click(tid(`good-custom-length-${v}`))
      assert.equal(await pressed(page, `good-custom-length-${v}`), true)
    }
    await page.click(tid('good-custom-count-3'))
    assert.equal(await pressed(page, 'good-custom-count-3'), true)
    await page.fill(tid('good-custom-count'), '4')
    await page.uncheck(tid('good-light'))
    assert.equal(await text(page, 'good-summary'), '4 beeps · 3000 Hz · normal')
    await page.click(tid('error-custom-pitch-3250'))
    assert.equal(await pressed(page, 'error-preset-medium'), true)
    await page.fill(tid('error-custom-pitch'), '3000')
    await page.fill(tid('error-custom-count'), '2')
    assert.equal(await text(page, 'error-summary'), '2 beeps · 3000 Hz · custom')
    await page.uncheck(tid('sound-powerup'))
    await page.check(tid('sound-trigger-click'))
    // a value outside the range does not change the draft and is put back on leaving the field
    await page.fill(tid('good-custom-pitch'), '99999')
    assert.ok(await page.locator('.error:has-text("Enter a whole number from 400-9000 Hz")').isVisible())
    assert.equal(await text(page, 'good-summary'), '4 beeps · 3000 Hz · normal')
    await page.press(tid('good-custom-pitch'), 'Tab')
    assert.equal(await page.inputValue(tid('good-custom-pitch')), '3000')
    // a QuickIMS photo setting, applied right away
    await page.uncheck(tid('sound-photo-beep'))
    assert.equal((await hwSettingsLS(page)).photo.beep, false)
    await page.check(tid('sound-photo-beep'))
    assert.equal((await hwSettingsLS(page)).photo.beep, true)
    await shot(page, '12-sounds-custom', true)
    const t = Date.now()
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    const sent = await S.since(page, t)
    assert.ok(allEnd(sent, '.'), `save uses saved commands: ${sent.join(' ')}`)
    await expectSaved(page, { BEPFQ1: '3000', BEPBIP: '0', BEPRPT: '4', BEPLED: '0', BEPFQ2: '3000', BEPERR: '2', BEPPWR: '0', BEPTRG: '1' })
    assert.equal(await pressed(page, 'good-preset-custom'), true)
    // the scanner sounds like that now
    let t2 = Date.now()
    await S.scan(page, 'CUSTOM-SOUND')
    const [beep] = await waitEvents(page, 'beep', t2)
    assert.deepEqual(pick(beep.detail, ['pitch', 'count', 'short', 'light']), { pitch: 3000, count: 4, short: false, light: false })
    t2 = Date.now()
    await S.run(page, () => window.__qimsSim.pullTrigger())
    await waitEvents(page, 'trigger-click', t2)
    // power-up beep off: unplugged and plugged in again, the scanner starts silently
    t2 = Date.now()
    await S.run(page, () => window.__qimsSim.powerCycle())
    const [up] = await waitEvents(page, 'power-up', t2)
    assert.equal(up.detail.beep, false)
    await waitStatus(page, 'Ready')
    await settle(page)
  })

  await step('sounds: restore the Honeywell defaults (cancel, confirm)', async () => {
    let t = Date.now()
    await page.click(tid('sounds-defaults'))
    await answerDialog(page, false, /Honeywell default sounds/)
    await sleep(300)
    assert.deepEqual(writes(await S.since(page, t)), [])
    t = Date.now()
    await page.click(tid('sounds-defaults'))
    await answerDialog(page, true)
    await expectToast(page, /default sounds restored/)
    await settle(page)
    assert.ok(allEnd(await S.since(page, t), '.'))
    await expectSaved(page, SOUND_DEFAULTS)
    assert.equal(await pressed(page, 'good-preset-standard'), true)
    assert.equal(await pressed(page, 'error-preset-razz'), true)
  })

  await step('sounds: error sound test (experimental) restores the data formatter', async () => {
    await page.click(tid('error-preset-medium'))
    let t = Date.now()
    await page.click(tid('error-test'))
    await page.waitForSelector(`${tid('test-panel')}[data-kind="error"]`)
    await settle(page)
    const sent = await S.since(page, t)
    assert.ok(sent.every((c) => c.endsWith('!')) && sent.some((c) => /DFM_EN2/.test(c)), `temporary only: ${sent.join(' ')}`)
    await expectActive(page, { DFM_EN: '2', BEPFQ2: '3250', BEPERR: '1' })
    await expectSaved(page, { DFM_EN: '1', BEPFQ2: '250' })
    assert.match(await page.innerText(tid('test-panel')), /Experimental/)
    // the guide names a volume for the good-read beep only: no claim about the error sound's volume
    assert.match(await text(page, 'test-sound'), /good-read volume \w+ \(its effect on the error sound is not documented\)/)
    assert.ok(await count(page, tid('test-keep')), 'the error test asks right away')
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST', { symbology: 'qr' })
    const [tone] = await waitEvents(page, 'error-tone', t)
    assert.deepEqual(pick(tone.detail, ['pitch', 'count']), { pitch: 3250, count: 1 })
    assert.equal((await waitEvents(page, 'scan', t))[0].detail.sent, false, 'the rejected code is not sent')
    await sleep(300)
    assert.equal(await count(page, tid('test-leak')), 0)
    await shot(page, '13-error-test')
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    await expectActive(page, { DFM_EN: '1', BEPFQ2: '250' }, 'closed:')
    // test another error sound and keep it
    await page.click(tid('error-preset-high'))
    await page.click(tid('error-test'))
    await page.waitForSelector(`${tid('test-panel')}[data-kind="error"]`)
    await settle(page)
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST', { symbology: 'qr' })
    assert.equal((await waitEvents(page, 'error-tone', t))[0].detail.pitch, 4200)
    await page.click(tid('test-keep'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { BEPFQ2: '4200', BEPERR: '1', DFM_EN: '1' })
    await expectActive(page, { BEPFQ2: '4200', DFM_EN: '1' }, 'kept:')
    assert.equal(await pressed(page, 'error-preset-high'), true)
    // back to the default error sound
    await page.click(tid('error-preset-razz'))
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { BEPFQ2: '250' })
  })

  await step('sounds: an error test the scanner does not end is reported and retried; "back to normal" only after that; its toast covers no button', async () => {
    await page.click(tid('error-test'))
    await page.waitForSelector(`${tid('test-panel')}[data-kind="error"]`)
    await settle(page)
    await expectActive(page, { DFM_EN: '2' })
    await S.run(page, () => window.__qimsSim.setOpt('respond', false)) // the scanner stops answering
    // the automatic end after 20 s is not confirmed: the panel says so instead of "back to normal"
    await waitText(page, 'test-status', /Not ended/, 30000)
    assert.doesNotMatch(await text(page, 'test-panel'), /back to normal/)
    await expectToast(page, /may still reject every scan/)
    assert.equal(await S.get(page, 'DFM_EN'), '2')
    await shot(page, '14-error-test-not-ended')
    // its toast (9 s) is beside, above or below the dialog, never over "Keep (save to scanner)" or another button
    for (const [width, height] of [[1280, 860], [1366, 768], [1920, 1080], [390, 844]]) {
      await page.setViewportSize({ width, height })
      await sleep(150)
      const over = await toastsOverDialogs(page)
      assert.ok(over.toasts > 0 && !over.covered.length && !over.overlap, `${width} x ${height}: a toast over the dialog ${JSON.stringify(over)}`)
      if (width === 390) await shot(page, '14b-phone-error-test-not-ended')
    }
    await page.setViewportSize({ width: 1280, height: 860 })
    await S.run(page, () => window.__qimsSim.setOpt('respond', true))
    await page.click(tid('test-retry-restore'))
    await waitText(page, 'test-status', /back to normal/, 10000)
    await expectActive(page, { DFM_EN: '1' })
    // closed while the scanner does not answer: a notice on the tab until a retry gets through
    await page.click(tid('test-restart'))
    await waitText(page, 'test-status', /\d+ s/)
    await settle(page)
    await expectActive(page, { DFM_EN: '2' })
    await S.run(page, () => window.__qimsSim.setOpt('respond', false))
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await waitText(page, 'scanner-restore-notice', /may still reject every scan/, 10000)
    await shot(page, '15-sounds-restore-notice')
    await S.run(page, () => window.__qimsSim.setOpt('respond', true))
    await page.waitForSelector(tid('scanner-restore-notice'), { state: 'detached', timeout: 15000 })
    await expectActive(page, { DFM_EN: '1' })
    await settle(page)
  })

  await step('sounds: temporary values on the scanner (use saved / save them)', async () => {
    await S.run(page, () => window.__qimsSim.settings.set('BEPLVL', '1'))
    await page.click(tid('scanner-refresh'))
    await page.waitForSelector(tid('sounds-temp-undo'))
    assert.match(await text(page, 'sounds-savebar'), /temporary values[\s\S]*Volume Low \(saved: High\)/)
    await page.click(tid('sounds-temp-undo'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'BEPLVL'), '3')
    await S.run(page, () => window.__qimsSim.settings.set('BEPLVL', '2'))
    await page.click(tid('scanner-refresh'))
    await page.waitForSelector(tid('sounds-temp-keep'))
    await page.click(tid('sounds-temp-keep'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'BEPLVL', 'saved'), '2')
    await page.click(tid('sound-volume-3'))
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'BEPLVL', 'saved'), '3')
  })

  await step('confirmations: scanner mode turns on Beep on BEL; patterns, tests, gap', async () => {
    assert.match(await text(page, 'confirm-bel-state'), /Off/)
    assert.match(await text(page, 'confirm-bel-lab'), /^Lab: /)
    let t = Date.now()
    await page.selectOption(tid('confirm-mode'), 'scanner')
    await expectToast(page, /Beep on BEL is on/)
    await settle(page)
    assert.ok((await S.since(page, t)).includes('BELBEP1.'))
    assert.equal(await S.get(page, 'BELBEP', 'saved'), '1')
    await waitText(page, 'confirm-bel-state', /On/)
    for (const [k, v] of Object.entries({ ok: '2', warn: '1', error: '3', read: '1' })) await page.selectOption(tid(`confirm-pattern-${k}`), v)
    await page.fill(tid('confirm-gap'), '120')
    await page.press(tid('confirm-gap'), 'Tab')
    const fb = (await hwSettingsLS(page)).feedback
    assert.deepEqual(fb, { mode: 'scanner', patterns: { ok: 2, warn: 1, error: 3, read: 1, double: 4 }, gapMs: 120, gapsMs: { double: 50 } })
    for (const [k, n] of [['ok', 2], ['warn', 1], ['error', 3], ['read', 1]]) {
      t = Date.now()
      const n0 = await tones(page)
      await page.click(tid(`confirm-test-${k}`))
      await expectBels(page, t, n)
      assert.equal((await tonesSince(page, n0)).length, 0, `${k}: the computer stays quiet in scanner mode`)
      if (k === 'error') {
        const at = (await S.events(page, 'bel', t)).map((e) => e.at)
        assert.ok(at[1] - at[0] >= 100 && at[2] - at[1] >= 100, `beeps ${at.join(', ')} are about 120 ms apart`)
      }
    }
    // both: the scanner beeps and the computer plays its sound
    await page.selectOption(tid('confirm-mode'), 'both')
    await sleep(200)
    t = Date.now()
    const n0 = await tones(page)
    await page.click(tid('confirm-test-ok'))
    await expectBels(page, t, 2)
    assert.ok((await tonesSince(page, n0)).length > 0, 'the computer plays too')
    await page.selectOption(tid('confirm-mode'), 'scanner')
    await page.selectOption(tid('confirm-pattern-read'), '0')
    await shot(page, '14-confirmations', true)
  })

  await step('confirmations: Already scanned - 4 beeps, Fast; Test and On scanner give BEL 4; its Pause; On scanner per event', async () => {
    assert.equal(await page.inputValue(tid('confirm-pattern-double')), '4')
    assert.equal(await page.inputValue(tid('confirm-gap-double')), '50')
    assert.deepEqual(await page.locator(`${tid('confirm-gap-double')} option`).allInnerTexts(), ['Same as the others', 'Fast (50 ms)'])
    const belTimes = async (t) => (await S.events(page, 'bel', t)).map((e) => e.at)
    const apart = (at) => at.slice(1).map((x, i) => x - at[i])
    // Test plays the event as QuickIMS does: in this mode the scanner's 4 beeps, with the row's own fast pause
    let t = Date.now()
    const n0 = await tones(page)
    await page.click(tid('confirm-test-double'))
    await expectBels(page, t, 4)
    assert.ok(apart(await belTimes(t)).every((g) => g < 110), `Fast: 50 ms, not the shared 120 ms: ${apart(await belTimes(t)).join(', ')}`)
    assert.equal((await tonesSince(page, n0)).length, 0, 'the computer stays quiet in scanner mode')
    // On scanner: the beeps on the scanner only, each event with its own pause
    t = Date.now()
    await page.click(tid('confirm-scanner-double'))
    await expectBels(page, t, 4)
    t = Date.now()
    await page.click(tid('confirm-scanner-ok'))
    await expectBels(page, t, 2)
    assert.ok(apart(await belTimes(t))[0] >= 100, 'Scan accepted keeps the shared pause')
    assert.equal(await page.isDisabled(tid('confirm-scanner-read')), true, 'Every scan has no beep to play')
    // Pause: the same as the others (stored as 0), then Fast again
    await page.selectOption(tid('confirm-gap-double'), '0')
    assert.deepEqual((await hwSettingsLS(page)).feedback.gapsMs, { double: 0 })
    t = Date.now()
    await page.click(tid('confirm-scanner-double'))
    await expectBels(page, t, 4)
    assert.ok(apart(await belTimes(t)).every((g) => g >= 100), `the shared 120 ms: ${apart(await belTimes(t)).join(', ')}`)
    await page.selectOption(tid('confirm-gap-double'), '50')
    assert.deepEqual((await hwSettingsLS(page)).feedback.gapsMs, { double: 50 })
  })

  await step("confirmations: turn the scanner's own good-read beep off (cancel, confirm) and on", async () => {
    await page.click(tid('confirm-own-beep-off'))
    await answerDialog(page, false, /good-read beep/)
    assert.equal(await page.isChecked(tid('confirm-own-beep-off')), false)
    assert.equal(await S.get(page, 'BEPBEP', 'saved'), '1')
    await page.click(tid('confirm-own-beep-off'))
    await answerDialog(page, true)
    await expectToast(page, /good-read beep is off/)
    await settle(page)
    assert.equal(await S.get(page, 'BEPBEP', 'saved'), '0')
    assert.equal(await page.isChecked(tid('confirm-own-beep-off')), true)
    assert.equal(await pressed(page, 'good-preset-silent'), true)
    // the scanner gives no good-read beep now (the light still flashes)
    const t = Date.now()
    await S.scan(page, 'SILENT-READ')
    const [beep] = await waitEvents(page, 'beep', t)
    assert.deepEqual(pick(beep.detail, ['audible', 'light']), { audible: false, light: true })
    await page.click(tid('confirm-own-beep-off'))
    await expectToast(page, /good-read beep is on/)
    await settle(page)
    assert.equal(await S.get(page, 'BEPBEP', 'saved'), '1')
  })
}

// Two scans 100 ms apart in scanner mode (design v2 F5, BEL queue): the answers are whole patterns - Scan accepted
// (2 beeps) and Scan rejected (3) never mix, in whichever order the lookups finish - and the second pattern starts no
// sooner than twice the shared pause (2 x 120 ms, set before) after the first one's last beep.
async function belQueue(page, item, { ok = 2, error = 3, gapMs = 120 } = {}) {
  await page.goto(BASE + '/scan')
  await waitReady(page)
  await settle(page)
  const t = Date.now()
  await S.scan(page, item.code)
  await sleep(100)
  await S.scan(page, 'QIMS-NO-SUCH-CODE-7')
  await page.waitForSelector(`main a.list-item[href="/items/${item.id}"]`)
  await page.waitForSelector('main .title:has-text("QIMS-NO-SUCH-CODE-7")')
  await expectBels(page, t, ok + error)
  const at = (await S.events(page, 'bel', t)).map((e) => e.at)
  const gaps = at.slice(1).map((x, i) => x - at[i])
  const split = gaps.indexOf(Math.max(...gaps)) + 1 // the first beep of the second pattern
  const said = `${gaps.join(', ')} ms between the beeps`
  assert.ok(split === ok || split === error, `two whole patterns of ${ok} and ${error} beeps, not mixed: ${said}`)
  assert.ok(gaps[split - 1] >= 2 * gapMs - 10, `the second pattern waits 2 x ${gapMs} ms after the first: ${said}`)
  assert.ok(gaps.every((g, i) => i === split - 1 || (g >= gapMs - 40 && g < 2 * gapMs - 40)), `the beeps of one pattern are ${gapMs} ms apart: ${said}`)
}

// Scan page: QuickIMS confirmations played on the scanner (mode and patterns set before).
async function scanFeedback(page, item, { ok = 2, error = 3 } = {}) {
  await page.goto(BASE + '/scan')
  await waitReady(page)
  await settle(page)
  let t = Date.now()
  let n0 = await tones(page)
  await S.scan(page, item.code)
  await page.waitForSelector(`main a.list-item[href="/items/${item.id}"]`)
  await expectBels(page, t, ok)
  assert.equal((await tonesSince(page, n0)).length, 0, 'the computer stays quiet')
  // a code that matches nothing: the error pattern
  t = Date.now()
  await S.scan(page, 'QIMS-NO-SUCH-CODE-9')
  await page.waitForSelector('main .title:has-text("QIMS-NO-SUCH-CODE-9")')
  await expectBels(page, t, error)
  // Beep on BEL off on the scanner (someone scanned the "Beep on BEL - Off" code from the User
  // Guide, or after a factory reset): the scanner cannot beep, so the computer plays the
  // confirmation (instead of nobody)
  await S.run(page, () => window.__qimsSim.scanMenuCode('BELBEP0'))
  assert.equal(await S.get(page, 'BELBEP', 'saved'), '0')
  await page.reload()
  await waitReady(page)
  await settle(page)
  t = Date.now()
  n0 = await tones(page)
  await S.scan(page, item.code)
  await page.waitForFunction((id) => document.querySelectorAll(`main a.list-item[href="/items/${id}"]`).length >= 1, item.id)
  await sleep(400)
  assert.equal(await page.evaluate((t) => window.__qimsSim.txLog.filter((e) => e.at >= t && e.text.includes('\x07')).length, t), 0, 'no BEL sent to a scanner that cannot beep')
  assert.ok((await tonesSince(page, n0)).length > 0, 'the computer plays the confirmation instead')
  // the computer speaker again
  await page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem('qims.honeywell') || '{}')
    v.feedback = { ...(v.feedback || {}), mode: 'computer' }
    localStorage.setItem('qims.honeywell', JSON.stringify(v))
  })
  await page.reload()
  await waitReady(page)
  await settle(page)
  t = Date.now()
  n0 = await tones(page)
  await S.scan(page, item.code)
  await page.waitForFunction((id) => document.querySelectorAll(`main a.list-item[href="/items/${id}"]`).length >= 1, item.id)
  await expectBels(page, t, 0)
  assert.ok((await tonesSince(page, n0)).length > 0, 'the computer plays the confirmation')
}

// ================================================================================================
// Scanning tab
// ================================================================================================
async function scanningSection(page) {
  await step('scanning: the tab reads its settings; every trigger mode is sent on save', async () => {
    await fresh(page, '/me/scanner?tab=scanning')
    await page.waitForSelector(tid('trigger-mode-PAPHHF'))
    await settle(page)
    const read = await S.since(page, 0)
    assert.ok(read.includes('DEC?!') && read.includes('TRG?!'), `scanning settings read: ${read.join(' ')}`)
    for (const m of TRIGGER_MODES) {
      await page.click(tid(`trigger-mode-${m}`))
      assert.equal(await pressed(page, `trigger-mode-${m}`), true)
      assert.match(await page.innerText(tid(`trigger-mode-${m}`)), /Selected - not saved/)
      assert.match(await text(page, 'scanning-savebar'), /Trigger mode/)
      const t = Date.now()
      await page.click(tid('scanning-save'))
      await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
      await settle(page)
      assert.deepEqual(await S.since(page, t), [`${m}.`])
      assert.equal((await S.state(page)).triggerMode, m)
      assert.match(await page.innerText(tid(`trigger-mode-${m}`)), /Last set by QuickIMS/)
    }
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('qims.honeywell.triggerMode'))), 'PAPSPE', 'the last mode is remembered')
    // choosing the same tile again takes it out of the draft
    await page.click(tid('trigger-mode-PAPHHF'))
    await page.waitForSelector(tid('scanning-savebar'))
    await page.click(tid('trigger-mode-PAPHHF'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await shot(page, '20-scanning', true)
  })

  await step('scanning: every setting is a draft until saved', async () => {
    const t = Date.now()
    await page.click(tid('setting-DLYGRD-1000'))
    await page.fill(tid('setting-DLYRRD'), '1200')
    await page.selectOption(tid('setting-DLY2RR'), '3000')
    await page.click(tid('setting-TRGPTO-10000'))
    await page.fill(tid('setting-TRGSTO'), '20000')
    await page.uncheck(tid('setting-TRGSSW'))
    await page.uncheck(tid('setting-SCNLED'))
    await page.click(tid('setting-SCNAIM-0'))
    await page.check(tid('setting-DECWIN'))
    await page.check(tid('setting-DECLDI'))
    await page.click(tid('setting-TRGPCK-0'))
    assert.match(await text(page, 'scanning-savebar'), /11 unsaved changes/)
    assert.deepEqual(writes(await S.since(page, t)), [], 'drafts send nothing')
    const t2 = Date.now()
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    assert.ok(allEnd(await S.since(page, t2), '.'))
    await expectSaved(page, { DLYGRD: '1000', DLYRRD: '1200', DLY2RR: '3000', TRGPTO: '10000', TRGSTO: '20000', TRGSSW: '0', SCNLED: '0', SCNAIM: '0', DECWIN: '1', DECLDI: '1', TRGPCK: '0' })
    // and back to the factory values
    await page.click(tid('setting-DLYGRD-0'))
    await page.click(tid('setting-DLYRRD-750'))
    await page.selectOption(tid('setting-DLY2RR'), '0')
    await page.click(tid('setting-TRGPTO-5000'))
    await page.click(tid('setting-TRGSTO-30000'))
    await page.check(tid('setting-TRGSSW'))
    await page.check(tid('setting-SCNLED'))
    await page.click(tid('setting-SCNAIM-2'))
    await page.uncheck(tid('setting-DECWIN'))
    await page.uncheck(tid('setting-DECLDI'))
    await page.click(tid('setting-TRGPCK-1'))
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, SCANNING_DEFAULTS)
  })

  await step('scanning: single code centering on and off; discard', async () => {
    await page.check(tid('setting-centering'))
    assert.equal(await page.isChecked(tid('setting-DECWIN')), true, 'centering turns the window on in the draft')
    let t = Date.now()
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    assert.ok((await S.since(page, t)).includes('DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49.'))
    await expectSaved(page, { DECWIN: '1', DECTOP: '49', DECBOT: '51', DECLFT: '49', DECRGT: '51' })
    assert.equal(await page.isChecked(tid('setting-centering')), true)
    await page.uncheck(tid('setting-centering'))
    t = Date.now()
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    assert.ok((await S.since(page, t)).includes('DECWIN0.'))
    assert.equal(await S.get(page, 'DECWIN', 'saved'), '0')
    // discard
    await page.click(tid('setting-SCNAIM-0'))
    await page.waitForSelector(tid('scanning-save'))
    t = Date.now()
    await page.click(tid('scanning-discard'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    assert.equal(await pressed(page, 'setting-SCNAIM-2'), true)
    await settle(page)
    assert.deepEqual(writes(await S.since(page, t)), [])
  })

  await step('scanning: trigger a scan from QuickIMS, stop it', async () => {
    await page.click(tid('trigger-mode-PAPHHF'))
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal((await S.state(page)).triggerMode, 'PAPHHF')
    await S.run(page, () => window.__qimsSim.queueTriggerScan('TRIGGERED-1'))
    let t = Date.now()
    await page.click(tid('scanning-trigger'))
    await waitText(page, 'scanning-last-scan', /TRIGGERED-1/)
    const [on] = await waitEvents(page, 'trigger-on', t)
    assert.equal(on.detail.ignored, false)
    assert.match(page.url(), /\/me\/scanner/)
    t = Date.now()
    await page.click(tid('scanning-trigger'))
    await waitEvents(page, 'trigger-on', t)
    await page.click(tid('scanning-stop'))
    await waitEvents(page, 'trigger-off', t)
    assert.equal((await S.state(page)).triggerActive, false)
  })
}

// ================================================================================================
// Codes tab
// ================================================================================================
async function codesSection(page) {
  await step('codes: every symbology and special code is a draft until saved', async () => {
    await fresh(page, '/me/scanner?tab=codes')
    await page.waitForSelector(tid('setting-QRCENA'))
    await settle(page)
    const t = Date.now()
    for (const k of ['QRCENA', 'IDMENA', 'PDFENA', 'AZTENA']) await page.uncheck(tid(`setting-${k}`))
    for (const k of ['MAXENA', 'MPDENA', 'COMENA', 'DOTENA', 'QRCWEB']) await page.check(tid(`setting-${k}`))
    await page.selectOption(tid('setting-DPMENA'), '2')
    await page.selectOption(tid('setting-POSTAL'), '10')
    await page.click(tid('setting-RMVFNC-1'))
    assert.match(await text(page, 'codes-savebar'), /12 unsaved changes/)
    assert.deepEqual(writes(await S.since(page, t)), [])
    const t2 = Date.now()
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    assert.ok(allEnd(await S.since(page, t2), '.'))
    await expectSaved(page, { QRCENA: '0', IDMENA: '0', PDFENA: '0', AZTENA: '0', MAXENA: '1', MPDENA: '1', COMENA: '1', DOTENA: '1', QRCWEB: '0', DPMENA: '2', POSTAL: '10', RMVFNC: '1' })
    // control characters stripped (RMVFNC1)
    await S.run(page, () => window.__qimsSim.scan('GS1\x1dDATA-1'))
    await waitText(page, 'scanner-last-scan', /GS1DATA-1/)
    // QR Code off: the scanner does not read QR codes any more
    const t3 = Date.now()
    await S.scan(page, 'QR-WHILE-OFF', { symbology: 'qr' })
    const [ev] = await waitEvents(page, 'scan', t3)
    assert.equal(ev.detail.sent, false)
    await sleep(300)
    assert.doesNotMatch(await page.innerText('.scanner-head'), /QR-WHILE-OFF/)
  })

  await step('codes: carrier labels preset; back to the defaults; discard', async () => {
    await page.click(tid('codes-carrier'))
    await page.waitForSelector(tid('codes-save'))
    assert.equal(await page.isChecked(tid('setting-PDFENA')), true)
    assert.equal(await page.isChecked(tid('setting-MAXENA')), true)
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { MAXENA: '1', PDFENA: '1' })
    for (const k of ['QRCENA', 'IDMENA', 'AZTENA']) await page.check(tid(`setting-${k}`))
    for (const k of ['MAXENA', 'MPDENA', 'COMENA', 'DOTENA', 'QRCWEB']) await page.uncheck(tid(`setting-${k}`))
    await page.selectOption(tid('setting-DPMENA'), '0')
    await page.selectOption(tid('setting-POSTAL'), '0')
    await page.click(tid('setting-RMVFNC-0'))
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, CODES_DEFAULTS)
    // control characters are sent again (RMVFNC0); the page shows them
    await S.run(page, () => window.__qimsSim.scan('GS1\x1dDATA-2'))
    await waitText(page, 'scanner-last-scan', /GS1⟨GS⟩DATA-2/)
    // QR codes with a web link: blocked by default, read once allowed
    let t = Date.now()
    await S.scan(page, 'https://example.com/qims-1', { symbology: 'qr' })
    assert.equal((await waitEvents(page, 'scan', t))[0].detail.sent, false, 'QR web links are blocked by default')
    await page.check(tid('setting-QRCWEB'))
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'QRCWEB', 'saved'), '0')
    await S.scan(page, 'https://example.com/qims-2', { symbology: 'qr' })
    await waitText(page, 'scanner-last-scan', /example\.com\/qims-2/)
    assert.match(page.url(), /\/me\/scanner/)
    await page.uncheck(tid('setting-QRCWEB'))
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'QRCWEB', 'saved'), '1')
    await page.uncheck(tid('setting-AZTENA'))
    await page.waitForSelector(tid('codes-save'))
    t = Date.now()
    await page.click(tid('codes-discard'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    assert.equal(await page.isChecked(tid('setting-AZTENA')), true)
    assert.deepEqual(writes(await S.since(page, t)), [])
  })

  await step('codes: data format actions (cancel, confirm) change what the scanner sends', async () => {
    const lastScan = () => text(page, 'scanner-last-scan')
    const actions = [
      ['data-clear-suffix', 'SUFCA2.', async () => {
        assert.equal((await S.state(page)).suffix, '')
        await S.scan(page, 'NO-SUFFIX-1') // ends by the idle flush
        await waitText(page, 'scanner-last-scan', /NO-SUFFIX-1/)
      }],
      ['data-add-cr', 'VSUFCR.', async () => {
        assert.equal((await S.state(page)).suffix, '990D')
        await S.scan(page, 'CR-SUFFIX-1')
        await waitText(page, 'scanner-last-scan', /CR-SUFFIX-1/)
      }],
      ['data-aim-on', 'PRECA2,BK2995C81.', async () => {
        assert.equal((await S.state(page)).prefix, '995C81')
        await S.scan(page, 'AIM-CHECK-1')
        await waitText(page, 'scanner-last-scan', /AIM-CHECK-1/)
        assert.match(await lastScan(), /\]C\dAIM-CHECK-1/, 'the AIM ID comes first')
      }],
      ['data-aim-off', 'PRECA2.', async () => {
        assert.equal((await S.state(page)).prefix, '')
        await S.scan(page, 'AIM-OFF-1')
        await waitText(page, 'scanner-last-scan', /AIM-OFF-1/)
        assert.match(await lastScan(), /Last scan: AIM-OFF-1$/)
      }],
    ]
    for (const [id, body, check] of actions) {
      let t = Date.now()
      await page.click(tid(id))
      await answerDialog(page, false)
      await sleep(300)
      assert.deepEqual(writes(await S.since(page, t)), [], `${id}: cancel sends nothing`)
      t = Date.now()
      await page.click(tid(id))
      await answerDialog(page, true)
      await waitText(page, `${id}-result`, /Done/)
      assert.deepEqual(await S.since(page, t), [body], id)
      await check()
    }
    await shot(page, '21-codes', true)
  })
}

// ================================================================================================
// Photo tab, photo from the scanner in attachments
// ================================================================================================
const lastShipped = async (page, t) => (await waitEvents(page, 'photo', t, 1, { timeout: 30000, where: (e) => e.detail.phase === 'shipped' })).pop().detail

async function photoNow(page) {
  if (await page.isChecked(tid('photo-wait-trigger'))) await page.uncheck(tid('photo-wait-trigger'))
  await S.run(page, () => window.__qimsSim.settings.set('TRGSSW', '1'))
  const t = Date.now()
  await page.click(tid('photo-test'))
  await page.waitForSelector(tid('photo-test-image'), { timeout: 45000 })
  await settle(page)
  const sent = await S.since(page, t)
  const i = sent.findIndex((c) => /IMGSNP1P0T1L1B;IMGSHP6F80J2P!$/.test(c)) // 2P and '!' by default
  assert.ok(i > 0 && /TRGSSW0!/.test(sent[i - 1]) && /TRGSSW1!/.test(sent[i + 1] || ''), `the in-stand sensor is off just for the photo: ${sent.join(' | ')}`)
  assert.equal(await S.get(page, 'TRGSSW'), '1')
  const img = await lastShipped(page, t)
  assert.equal(img.format, 'jpeg')
  const info = await text(page, 'photo-test-info')
  assert.match(info, /JPEG \(grayscale\)/, 'the color depth comes from the picture (the simulator sends a grayscale JPEG)')
  assert.match(info, /\d+ (bytes|KB)/)
  assert.match(info, new RegExp(`${img.width} × ${img.height} pixels`))
  assert.equal(await page.$eval(tid('photo-test-image'), (el) => el.naturalWidth), img.width, 'the picture decodes')
}

async function photoAfterTrigger(page) {
  if (!(await page.isChecked(tid('photo-wait-trigger')))) await page.check(tid('photo-wait-trigger'))
  const t = Date.now()
  await page.click(tid('photo-test'))
  await waitText(page, 'photo-progress', /pull the trigger/i)
  await waitArmed(page, t)
  assert.equal(await count(page, tid('photo-test-image')), 0)
  await S.run(page, () => window.__qimsSim.pullTrigger())
  await page.waitForSelector(tid('photo-test-image'), { timeout: 45000 })
  await settle(page)
  const img = await lastShipped(page, t)
  assert.equal(img.source, 'trigger')
  assert.equal(await page.$eval(tid('photo-test-image'), (el) => el.naturalWidth), img.width)
  assert.equal(await S.get(page, 'TRGSSW'), '1')
}

async function photoSection(page) {
  await step('photo: every option changes the photo command and is remembered', async () => {
    await fresh(page, '/me/scanner?tab=photo')
    await page.waitForSelector(tid('photo-test'))
    const cmd = () => text(page, 'photo-command')
    assert.match(await cmd(), /IMGSNP1P1T1L1B;IMGSHP6F80J2P$/)
    assert.equal(await count(page, tid('photo-timeout-now')), 0)
    await page.uncheck(tid('photo-wait-trigger'))
    assert.match(await cmd(), /IMGSNP1P0T1L1B;IMGSHP6F80J2P$/)
    // a photo taken at once: its time-out is a setting too
    assert.equal(await page.inputValue(tid('photo-timeout-now')), '10000')
    await page.selectOption(tid('photo-timeout-now'), '20000')
    assert.equal((await hwSettingsLS(page)).photo.immediateTimeoutMs, 20000)
    await page.uncheck(tid('photo-lights'))
    await page.uncheck(tid('photo-beep'))
    assert.match(await cmd(), /IMGSNP1P0T0L0B;/)
    await page.fill(tid('photo-quality'), '55')
    await page.press(tid('photo-quality'), 'Tab')
    assert.match(await cmd(), /IMGSHP6F55J2P$/)
    for (const [size, mod] of [['half', '2S'], ['third', '3S']]) {
      await page.selectOption(tid('photo-size'), size)
      assert.match(await cmd(), new RegExp(`IMGSHP6F55J${mod}2P$`))
    }
    await page.selectOption(tid('photo-size'), 'full')
    for (const [deg, mod] of [['90', '1ir'], ['180', '2ir'], ['270', '3ir']]) {
      await page.selectOption(tid('photo-rotate'), deg)
      assert.match(await cmd(), new RegExp(`IMGSHP6F55J${mod}2P$`))
    }
    await page.check(tid('photo-contrast'))
    await page.check(tid('photo-sharpen'))
    assert.match(await cmd(), /IMGSHP6F55J3ir1H14E2P$/)
    await page.uncheck(tid('photo-instand'))
    await page.fill(tid('photo-quality'), '500') // clamped
    await page.press(tid('photo-quality'), 'Tab')
    assert.equal(await page.inputValue(tid('photo-quality')), '100')
    const p = (await hwSettingsLS(page)).photo
    assert.deepEqual(pick(p, ['waitForTrigger', 'lights', 'beep', 'quality', 'size', 'rotate', 'autoContrast', 'sharpen', 'instandOff']), {
      waitForTrigger: false, lights: false, beep: false, quality: 100, size: 'full', rotate: 270, autoContrast: true, sharpen: true, instandOff: false,
    })
    await page.click(tid('photo-defaults'))
    await answerDialog(page, false)
    assert.match(await cmd(), /IMGSHP6F100J3ir1H14E2P$/)
    await page.click(tid('photo-defaults'))
    await answerDialog(page, true)
    assert.match(await cmd(), /IMGSNP1P1T1L1B;IMGSHP6F80J2P$/)
    assert.deepEqual(pick((await hwSettingsLS(page)).photo, ['instandOff', 'immediateTimeoutMs', 'storage', 'protocol']), { instandOff: true, immediateTimeoutMs: 10000, storage: '!', protocol: '2' })
  })

  await step('photo: test photo right away (the in-stand sensor is off just for it)', async () => {
    await photoNow(page)
    await shot(page, '30-photo')
    const d = await download(page, () => page.click(tid('photo-save')))
    assert.match(d.name, /^scanner-\d{8}-\d{6}\.jpg$/)
    assert.deepEqual([...d.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG file')
  })

  await step('photo: test photo after the trigger is pulled', async () => {
    await photoAfterTrigger(page)
  })

  await step('photo: cancel while waiting for the trigger - the sensor is turned back on once the scanner answers', async () => {
    // The simulated scanner handles nothing else while a photo waits for its trigger (busyWhileArmed 'queue'):
    // the in-stand sensor cannot be turned back on until the trigger is pulled.
    const t = Date.now()
    await page.click(tid('photo-test'))
    await waitArmed(page, t)
    await page.click(tid('photo-cancel'))
    await page.waitForFunction(() => /Canceled\. The scanner may still be waiting for its trigger/.test(document.body.innerText))
    if ((SIM_OPTS.busyWhileArmed || 'queue') !== 'answer') {
      await expectToast(page, /in-stand sensor may still be off/)
      await waitText(page, 'scanner-restore-notice', /in-stand sensor may still be off/)
      assert.equal(await S.get(page, 'TRGSSW'), '0', 'still off: the scanner is busy')
      await shot(page, '35-photo-restore-waiting')
    }
    assert.equal(await page.isDisabled(tid('photo-test')), false)
    // the user pulls the trigger: the late picture is ignored, then the sensor is turned back on
    await S.run(page, () => window.__qimsSim.pullTrigger())
    await page.waitForFunction(() => window.__qimsSim.settings.get('TRGSSW') === '1', null, { timeout: 8000 })
    await page.waitForSelector(tid('scanner-restore-notice'), { state: 'detached', timeout: 8000 })
    assert.match(page.url(), /\/me\/scanner\?tab=photo/)
    assert.equal(await count(page, tid('photo-test-image')), 0)
  })

  await step('photo: a stray CR while waiting keeps the "may still be waiting" note (only a picture counts)', async () => {
    const t = Date.now()
    await page.click(tid('photo-test'))
    await waitArmed(page, t)
    await S.scan(page, '') // a lone CR (as a CR LF trailer after a reply could be) reaches the waiting photo
    await sleep(150)
    assert.equal(await S.run(page, () => window.__qimsSim.state().photoPending), true)
    await page.click(tid('photo-cancel'))
    await page.waitForFunction(() => /Canceled\. The scanner may still be waiting for its trigger/.test(document.body.innerText))
    await S.run(page, () => window.__qimsSim.pullTrigger())
    await page.waitForFunction(() => window.__qimsSim.settings.get('TRGSSW') === '1', null, { timeout: 8000 })
    await page.waitForSelector(tid('scanner-restore-notice'), { state: 'detached', timeout: 8000 })
  })
}

const attachmentsOf = (page, id) => page.evaluate(async (id) => (await (await fetch(`/api/attachments?entity_type=item&entity_id=${id}`)).json()), id)

async function attachFromScanner(page, item) {
  const before = (await attachmentsOf(page, item.id)).length
  const t = Date.now()
  await page.click(tid('attach-from-scanner'))
  await page.waitForSelector(tid('scanner-photo-dialog'))
  await page.waitForSelector(tid('scanner-photo-aim'))
  await waitArmed(page, t)
  await S.run(page, () => window.__qimsSim.pullTrigger())
  await page.waitForSelector(tid('scanner-photo-preview'), { timeout: 45000 })
  await page.click(tid('scanner-photo-attach'))
  await page.waitForSelector(tid('scanner-photo-dialog'), { state: 'detached', timeout: 15000 })
  const list = await attachmentsOf(page, item.id)
  assert.equal(list.length, before + 1, 'one more attachment')
  const added = list.find((f) => /^scanner-\d{8}-\d{6}\.jpg$/.test(f.filename))
  assert.ok(added, `uploaded as scanner-<date>-<time>.jpg: ${list.map((f) => f.filename).join(', ')}`)
  assert.equal(added.has_thumb, true)
  await page.waitForSelector(`.thumbs img[alt="${added.filename}"]`)
  assert.equal(await S.get(page, 'TRGSSW'), '1')
  return added
}

async function attachSection(page, item) {
  await step('attachments: "From scanner" - cancel while waiting', async () => {
    await fresh(page, `/items/${item.id}`)
    await page.waitForSelector(tid('attach-from-scanner'))
    const t = Date.now()
    await page.click(tid('attach-from-scanner'))
    await page.waitForSelector(tid('scanner-photo-dialog'))
    await waitText(page, 'scanner-photo-dialog', /pull the trigger/i)
    await waitArmed(page, t)
    await shot(page, '31-attach-waiting')
    await page.click(tid('scanner-photo-cancel'))
    await page.waitForSelector(tid('scanner-photo-dialog'), { state: 'detached' })
    await expectToast(page, /may still be waiting/)
    await S.run(page, () => window.__qimsSim.pullTrigger()) // the late picture is ignored; then the sensor goes back on
    await page.waitForFunction(() => window.__qimsSim.settings.get('TRGSSW') === '1', null, { timeout: 8000 })
    await sleep(300)
    assert.ok(page.url().endsWith(`/items/${item.id}`))
    assert.equal((await attachmentsOf(page, item.id)).length, 0)
  })

  await step('attachments: "From scanner" - retake, upload error keeps the photo, attach', async () => {
    let t = Date.now()
    await page.click(tid('attach-from-scanner'))
    await page.waitForSelector(tid('scanner-photo-aim'))
    await waitArmed(page, t)
    await S.run(page, () => window.__qimsSim.pullTrigger())
    await page.waitForSelector(tid('scanner-photo-preview'), { timeout: 45000 })
    // a scan while the dialog is open does not leave the item
    await S.scan(page, 'IGNORED-WHILE-OPEN')
    await waitText(page, 'scanner-photo-dialog', /IGNORED-WHILE-OPEN/)
    assert.ok(page.url().endsWith(`/items/${item.id}`))
    t = Date.now()
    await page.click(tid('scanner-photo-retake'))
    await page.waitForSelector(tid('scanner-photo-aim'))
    await waitArmed(page, t)
    await S.run(page, () => window.__qimsSim.pullTrigger())
    await page.waitForSelector(tid('scanner-photo-preview'), { timeout: 45000 })
    await lastShipped(page, t)
    await shot(page, '32-attach-preview')
    await page.route('**/api/attachments', (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()))
    await page.click(tid('scanner-photo-attach'))
    await waitText(page, 'scanner-photo-upload-error', /No connection to the server/)
    assert.ok(await page.locator(tid('scanner-photo-preview')).isVisible(), 'the photo is kept')
    const d = await download(page, () => page.click(tid('scanner-photo-save'))) // keep a copy on this device
    assert.match(d.name, /^scanner-\d{8}-\d{6}\.jpg$/)
    assert.deepEqual([...d.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff])
    await page.unroute('**/api/attachments')
    await page.click(tid('scanner-photo-attach'))
    await page.waitForSelector(tid('scanner-photo-dialog'), { state: 'detached', timeout: 15000 })
    const list = await attachmentsOf(page, item.id)
    assert.equal(list.length, 1)
    assert.match(list[0].filename, /^scanner-\d{8}-\d{6}\.jpg$/)
    await page.waitForSelector(`.thumbs img[alt="${list[0].filename}"]`)
    await shot(page, '33-attached')
  })

  await step('attachments: "From scanner" again: the new photo appears in the list', async () => {
    await attachFromScanner(page, item)
  })

  await step('attachments: the scanner is unplugged while the dialog waits - clear message, button hidden', async () => {
    const t = Date.now()
    await page.click(tid('attach-from-scanner'))
    await page.waitForSelector(tid('scanner-photo-aim'))
    await waitArmed(page, t)
    await S.run(page, () => window.__qimsSim.disconnect())
    await waitText(page, 'scanner-photo-error', /disconnected/i)
    assert.equal(await page.isDisabled(tid('scanner-photo-retake')), true)
    await shot(page, '34-attach-unplugged')
    await page.click(tid('scanner-photo-cancel'))
    await page.waitForSelector(tid('scanner-photo-dialog'), { state: 'detached' })
    assert.equal(await count(page, tid('attach-from-scanner')), 0, 'no "From scanner" without a ready scanner')
    await S.run(page, () => window.__qimsSim.reconnect())
    await page.waitForSelector(tid('attach-from-scanner'))
    await settle(page)
    assert.equal(await S.get(page, 'TRGSSW'), '1')
  })
}

// ================================================================================================
// Lab tab
// ================================================================================================
const waitLab = (page, id, status, timeout = 20000) => waitText(page, `lab-status-${id}`, new RegExp(`^\\s*${status}\\s*$`), timeout)

async function labAuto(page) {
  const t = Date.now()
  await page.click(tid('lab-run-auto'))
  for (const id of AUTO_PROBES) await waitLab(page, id, 'Done', 60000)
  await settle(page)
  const sent = await S.since(page, t)
  for (const re of [/^BEPLVL\?!$/, /^REVINF\.$/, /^BEPFQ1\*!$/, /^BEPFQ13000!$/, /^HSTACK\?!$/, /^IMGSNP1P0T/]) assert.ok(sent.some((c) => re.test(c)), `${re} sent: ${sent.join(' ')}`)
  const id = await S.run(page, () => window.__qimsSim.opts.identity)
  assert.match(await text(page, 'lab-summary-identity'), new RegExp(`${id.productName} · S/N ${id.serial}`))
  assert.match(await text(page, 'lab-summary-customPitch'), /accepted/)
  assert.match(await text(page, 'lab-summary-hostAck'), /Not supported/)
  assert.match(await text(page, 'lab-summary-photo'), /JPEG \d+ × \d+ \(grayscale\), \d+ (bytes|KB) in/)
  assert.doesNotMatch(await text(page, 'lab-summary-photo'), /\b0 KB\b/)
  await page.waitForSelector(tid('lab-photo-image'))
  await expectActive(page, { BEPFQ1: '2700', BEPFQ2: '250' }, 'pitches restored -')
}

async function consoleSend(page, body, storage) {
  await page.fill(tid('console-input'), body)
  if (storage !== undefined) await page.selectOption(tid('console-storage'), storage)
  const t = Date.now()
  await page.click(tid('console-send'))
  await page.waitForFunction(() => document.querySelector('[data-testid="console-send"]') && !document.querySelector('[data-testid="console-send"] .spin'), null, { timeout: 20000 })
  await settle(page)
  return S.since(page, t)
}

async function labSection(page) {
  await step('lab: automatic tests', async () => {
    await fresh(page, '/me/scanner?tab=lab')
    await page.waitForSelector(tid('lab-run-auto'))
    for (const id of ['commands', 'identity', 'customPitch', 'hostAck', 'bel', 'belBeepOff', 'menuSound', 'errorTone', 'photo', 'trigger']) await page.waitForSelector(tid(`lab-probe-${id}`))
    await labAuto(page)
    await shot(page, '40-lab', true)
  })

  await step('lab: each automatic test on its own', async () => {
    const cmd = { commands: /^BEPLVL\?!$/, identity: /^REVINF\.$/, customPitch: /^BEPFQ2\*!$/, hostAck: /^HSTACK\?!$/, photo: /^IMGSNP/ }
    for (const id of AUTO_PROBES) {
      const t = Date.now()
      await page.click(tid(`lab-probe-${id}`))
      await page.waitForFunction((id) => !document.querySelector(`[data-testid="lab-probe-${id}"]`).disabled && !document.querySelector(`[data-testid="lab-probe-${id}"] .spin`), id, { timeout: 30000 })
      await waitLab(page, id, 'Done')
      await settle(page)
      assert.ok((await S.since(page, t)).some((c) => cmd[id].test(c)), `${id} ran`)
    }
    assert.match(await text(page, 'lab-summary-commands'), /prefix (not )?echoed/)
  })

  await step('lab: Beep on BEL - the question, "Beep again", two answers; restored', async () => {
    const t = Date.now()
    await page.click(tid('lab-probe-bel'))
    await page.waitForSelector(tid('lab-ask-dialog'))
    assert.equal(await text(page, 'lab-ask-question'), 'Did the scanner beep just now?')
    for (const v of ['yes', 'no', 'unsure']) await page.waitForSelector(tid(`lab-answer-${v}`))
    await expectBels(page, t, 1)
    await shot(page, '41-lab-ask')
    await page.click(tid('lab-ask-repeat'))
    await waitEvents(page, 'bel', t, 2)
    await page.click(tid('lab-answer-yes'))
    await waitText(page, 'lab-ask-question', /normal scan/)
    await page.click(tid('lab-answer-unsure'))
    await waitLab(page, 'bel', 'Done')
    assert.match(await text(page, 'lab-summary-bel'), /BEL makes the scanner beep/)
    await settle(page)
    assert.equal(await S.get(page, 'BELBEP'), '0', 'Beep on BEL put back')
  })

  await step('lab: BEL with the good-read beep off - answer "No"; closing a question skips', async () => {
    let t = Date.now()
    await page.click(tid('lab-probe-belBeepOff'))
    await page.waitForSelector(tid('lab-ask-dialog'))
    await expectActive(page, { BEPBEP: '0', BELBEP: '1' })
    await expectBels(page, t, 1)
    await page.click(tid('lab-answer-no'))
    await waitLab(page, 'belBeepOff', 'Done')
    assert.match(await text(page, 'lab-summary-belBeepOff'), /silent/)
    await settle(page)
    await expectActive(page, { BEPBEP: '1', BELBEP: '0' }, 'restored -')
    t = Date.now()
    await page.click(tid('lab-probe-belBeepOff'))
    await page.waitForSelector(tid('lab-ask-dialog'))
    await page.keyboard.press('Escape')
    await waitLab(page, 'belBeepOff', 'Skipped')
    await settle(page)
    await expectActive(page, { BEPBEP: '1', BELBEP: '0' }, 'skipped, restored -')
  })

  await step('lab: setup-code sound on commands', async () => {
    const t = Date.now()
    await page.click(tid('lab-probe-menuSound'))
    await page.waitForSelector(tid('lab-ask-dialog'))
    await page.click(tid('lab-answer-no'))
    await waitText(page, 'lab-ask-question', /this time/)
    await page.click(tid('lab-answer-no'))
    await waitLab(page, 'menuSound', 'Done')
    assert.match(await text(page, 'lab-summary-menuSound'), /Commands make no sound/)
    const sent = await S.since(page, t)
    assert.ok(sent.includes('BEPLED1!') && sent.includes('BEPLED1.'), `same value, temporary then saved: ${sent.join(' ')}`)
  })

  await step('lab: error sound test with the on-screen code (yes, then skip)', async () => {
    let t = Date.now()
    await page.click(tid('lab-probe-errorTone'))
    await page.waitForSelector(tid('lab-test-code'))
    assert.ok(await page.$eval(tid('lab-test-code'), (img) => img.complete && img.naturalWidth > 0), 'test code loads')
    await page.waitForFunction(() => window.__qimsSim.settings.get('DFM_EN') === '2')
    await S.scan(page, 'QIMS-SOUND-TEST', { symbology: 'qr' })
    await waitEvents(page, 'error-tone', t)
    await page.click(tid('lab-answer-yes'))
    await waitLab(page, 'errorTone', 'Done')
    await page.waitForFunction(() => window.__qimsSim.settings.get('DFM_EN') === '1', null, { timeout: 5000 })
    assert.match(page.url(), /\/me\/scanner/)
    t = Date.now()
    await page.click(tid('lab-probe-errorTone'))
    await page.waitForSelector(tid('lab-answer-skip'))
    await page.click(tid('lab-answer-skip'))
    await waitLab(page, 'errorTone', 'Skipped')
    await page.waitForFunction(() => window.__qimsSim.settings.get('DFM_EN') === '1', null, { timeout: 5000 })
  })

  await step('lab: going Back during a question skips the test and puts the scanner back', async () => {
    // reach the Lab through the app, so that Back stays inside it
    await page.evaluate(() => document.querySelector('a[href="/me"]').click())
    await page.waitForURL(/\/me$/)
    await page.click(tid('device-scanner-settings'))
    await page.waitForURL(/\/me\/scanner/)
    await openTab(page, 'lab')
    await page.click(tid('lab-probe-errorTone'))
    await page.waitForSelector(tid('lab-test-code'))
    await page.waitForFunction(() => window.__qimsSim.settings.get('DFM_EN') === '2')
    await page.goBack()
    await page.waitForURL(/\/me$/)
    await page.waitForFunction(() => window.__qimsSim.settings.get('DFM_EN') === '1', null, { timeout: 5000 })
    await page.goForward()
    await page.waitForURL(/tab=lab/)
    await waitLab(page, 'errorTone', 'Skipped')
    await settle(page)
  })

  await step('lab: trigger from QuickIMS', async () => {
    await S.run(page, () => window.__qimsSim.queueTriggerScan('LAB-TRIGGER-1'))
    const t = Date.now()
    await page.click(tid('lab-probe-trigger'))
    await page.waitForSelector(tid('lab-ask-dialog'))
    await waitEvents(page, 'trigger-on', t)
    await page.click(tid('lab-ask-repeat'))
    await waitEvents(page, 'trigger-on', t, 2)
    await page.click(tid('lab-answer-yes'))
    await waitLab(page, 'trigger', 'Done')
    await waitEvents(page, 'trigger-off', t)
    assert.match(await text(page, 'lab-summary-trigger'), /can be triggered/)
    assert.match(page.url(), /\/me\/scanner/)
  })

  await step('lab: copy the report', async () => {
    await page.click(tid('lab-report-copy'))
    const clip = await page.evaluate(() => navigator.clipboard.readText())
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    assert.match(clip, /QuickIMS - Honeywell scanner report/)
    assert.match(clip, new RegExp(`Serial number: ${id.serial}`))
    assert.match(clip, /Beep on BEL: ok - BEL makes the scanner beep/)
    assert.match(clip, /Last 40 log lines:/)
    const d = await download(page, () => page.click(tid('lab-report-download')))
    assert.match(d.name, /-report-.*\.txt$/)
  })

  await step('lab: console - storage, prefix, ENQ, info text, hex, download, clear, confirmation', async () => {
    let sent = await consoleSend(page, 'BEPLVL?', '!')
    assert.deepEqual(sent, ['BEPLVL?!'])
    await waitText(page, 'console-status', /ACK/)
    assert.match(await text(page, 'console-reply'), /BEP\s+LVL\s+3/)
    assert.match(await text(page, 'console-log'), /BEPLVL\?!/)
    sent = await consoleSend(page, 'BEPLVL?', '.')
    assert.deepEqual(sent, ['BEPLVL?.'])
    sent = await consoleSend(page, 'BEPFQ1?', '')
    assert.deepEqual(sent, ['BEPFQ1?'], 'no storage character')
    await waitText(page, 'console-status', /ACK/)
    sent = await consoleSend(page, 'XYZABC?', '!')
    await waitText(page, 'console-status', /ENQ/)
    // history: arrow up brings back the commands sent before
    await page.fill(tid('console-input'), '')
    await page.press(tid('console-input'), 'ArrowUp')
    assert.equal(await page.inputValue(tid('console-input')), 'XYZABC?')
    await page.press(tid('console-input'), 'ArrowUp')
    assert.equal(await page.inputValue(tid('console-input')), 'BEPFQ1?')
    await page.press(tid('console-input'), 'ArrowDown')
    assert.equal(await page.inputValue(tid('console-input')), 'XYZABC?')
    // an example fills the input (temporary / active table)
    await page.click('button.mono:text-is("BEPFQ1*")')
    assert.equal(await page.inputValue(tid('console-input')), 'BEPFQ1*')
    assert.equal(await page.inputValue(tid('console-storage')), '!')
    assert.deepEqual(await consoleSend(page, 'BEPFQ1*'), ['BEPFQ1*!'])
    await waitText(page, 'console-reply', /400-9000/)
    sent = await consoleSend(page, 'REVINF', '!')
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    await waitText(page, 'console-reply', new RegExp(id.productName))
    assert.match(page.url(), /\/me\/scanner/, 'info text is not a scan')
    await page.uncheck(tid('console-prefix'))
    const t = Date.now()
    await consoleSend(page, 'BEPLVL?', '!')
    await waitText(page, 'console-status', /ACK/)
    assert.equal((await S.run(page, (t) => window.__qimsSim.commands.filter((c) => c.at >= t).map((c) => c.prefix), t))[0], false, 'sent without SYN M CR')
    await page.check(tid('console-prefix'))
    await page.check(tid('console-hex'))
    assert.match(await text(page, 'console-log'), /16 4D 0D/)
    await page.uncheck(tid('console-hex'))
    const d = await download(page, () => page.click(tid('console-download')))
    assert.match(d.text, /BEPLVL\?!/)
    await shot(page, '42-console', true)
    await page.click(tid('console-clear'))
    assert.match(await text(page, 'console-log'), /Nothing sent or received yet/)
    // a command that switches the interface asks first
    await page.fill(tid('console-input'), 'PAP124')
    await page.selectOption(tid('console-storage'), '.')
    const t2 = Date.now()
    await page.click(tid('console-send'))
    await answerDialog(page, false, /Send this command/)
    await sleep(300)
    assert.deepEqual(writes(await S.since(page, t2)), [])
  })

  await step('lab: photo command options', async () => {
    // QuickIMS's defaults: '!' and 2P (the research's advice); '.' and no P modifier stay as troubleshooting options
    assert.equal(await page.inputValue(tid('lab-photo-storage')), '!')
    assert.equal(await page.inputValue(tid('lab-photo-protocol')), '2')
    assert.match(await page.innerText(tid('lab-photo-storage')), /QuickIMS default/)
    let t = Date.now()
    await page.click(tid('lab-probe-photo'))
    await waitLab(page, 'photo', 'Done', 30000)
    await settle(page)
    let sent = await S.since(page, t)
    assert.ok(sent.some((c) => /IMGSHP6F50J2S2P!$/.test(c)), sent.join(' | '))
    await page.selectOption(tid('lab-photo-storage'), '.')
    await page.selectOption(tid('lab-photo-protocol'), '')
    t = Date.now()
    await page.click(tid('lab-probe-photo'))
    await waitLab(page, 'photo', 'Done', 30000)
    await settle(page)
    sent = await S.since(page, t)
    assert.ok(sent.some((c) => /IMGSHP6F50J2S\.$/.test(c)), sent.join(' | '))
    await page.selectOption(tid('lab-photo-storage'), '!')
    await page.selectOption(tid('lab-photo-protocol'), '2')
    // without the SYN M CR prefix
    await page.uncheck(tid('lab-photo-prefix'))
    assert.equal((await hwSettingsLS(page)).photo.prefix, false)
    const t2 = Date.now()
    await page.click(tid('lab-probe-photo'))
    await waitLab(page, 'photo', 'Done', 30000)
    await settle(page)
    const cmds = await S.run(page, (t) => window.__qimsSim.commands.filter((c) => c.at >= t && /^IMGSNP/.test(c.text)).map((c) => c.prefix), t2)
    assert.deepEqual(cmds, [false], 'photo command sent without the prefix')
    await page.check(tid('lab-photo-prefix'))
    assert.deepEqual(pick((await hwSettingsLS(page)).photo, ['storage', 'protocol', 'prefix']), { storage: '!', protocol: '2', prefix: true })
  })
}

// ================================================================================================
// Advanced tab
// ================================================================================================
async function strongConfirm(page, accept) {
  await page.waitForSelector(tid('maint-confirm-dialog'))
  assert.equal(await page.isDisabled(tid('maint-confirm')), true, 'needs the "I understand" check')
  if (!accept) {
    await page.click(tid('maint-cancel'))
  } else {
    await page.check(tid('maint-confirm-check'))
    assert.equal(await page.isDisabled(tid('maint-confirm')), false)
    await page.click(tid('maint-confirm'))
  }
  await page.waitForSelector(tid('maint-confirm-dialog'), { state: 'detached' })
}

async function advancedSection(page) {
  let exported = null
  await step('advanced: export the QuickIMS-managed settings', async () => {
    await fresh(page, '/me/scanner?tab=advanced')
    await page.waitForSelector(tid('profile-export'))
    await shot(page, '50-advanced', true)
    const d = await download(page, () => page.click(tid('profile-export')))
    assert.match(d.name, /-settings-.*\.json$/)
    exported = JSON.parse(d.text)
    assert.equal(exported.format, 'quickims-honeywell-settings')
    assert.equal(exported.settings.BEPLVL, '3')
    assert.ok(Object.keys(exported.settings).length >= 30, `${Object.keys(exported.settings).length} settings exported`)
    await waitText(page, 'advanced-notice', /Exported \d+ saved settings/)
  })

  await step('advanced: import and apply - the changes are shown first (cancel, apply)', async () => {
    const prof = JSON.parse(JSON.stringify(exported))
    Object.assign(prof.settings, { BEPLVL: '1', BEPRPT: '2', NOTAKEY: '5', BEPFQ1: '99999' })
    const file = path.join(TMP, 'profile-test.json')
    fs.writeFileSync(file, JSON.stringify(prof))
    const importFile = async () => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click(tid('profile-import'))])
      await chooser.setFiles(file)
      await page.waitForSelector(tid('profile-diff-dialog'))
    }
    await importFile()
    assert.ok(await count(page, tid('profile-diff-BEPLVL')))
    assert.ok(await count(page, tid('profile-diff-BEPRPT')))
    const dlg = await text(page, 'profile-diff-dialog')
    assert.match(dlg, /Volume[\s\S]*High[\s\S]*Low/)
    assert.match(dlg, /NOTAKEY/)
    assert.match(dlg, /invalid values/)
    await shot(page, '51-import-diff')
    let t = Date.now()
    await page.click(tid('profile-cancel'))
    await page.waitForSelector(tid('profile-diff-dialog'), { state: 'detached' })
    await sleep(200)
    assert.deepEqual(writes(await S.since(page, t)), [], 'cancel saves nothing')
    assert.equal(await S.get(page, 'BEPLVL', 'saved'), '3')
    await importFile()
    t = Date.now()
    await page.click(tid('profile-apply'))
    await waitText(page, 'profile-result', /2 of 2 settings saved/)
    await expectSaved(page, { BEPLVL: '1', BEPRPT: '2', BEPFQ1: '2700' })
    await page.click(tid('profile-cancel'))
    await page.waitForSelector(tid('profile-diff-dialog'), { state: 'detached' })
    // the same file again: nothing to change
    await importFile()
    await page.waitForSelector(tid('profile-nothing'))
    await page.click(tid('profile-cancel'))
    await page.waitForSelector(tid('profile-diff-dialog'), { state: 'detached' })
  })

  await step('advanced: apply the recommended settings (cancel, apply)', async () => {
    await S.run(page, () => window.__qimsSim.setOpt('suffix', ''))
    await page.click(tid('profile-recommended'))
    await page.waitForSelector(tid('profile-diff-dialog'))
    assert.ok(await count(page, tid('profile-action-VSUFCR')))
    assert.ok(await count(page, tid('profile-diff-MAXENA')))
    let t = Date.now()
    await page.click(tid('profile-cancel'))
    await page.waitForSelector(tid('profile-diff-dialog'), { state: 'detached' })
    assert.ok(!(await S.since(page, t)).some((c) => /^(VSUFCR|MAXENA1)/.test(c)), 'cancel sends nothing')
    await page.click(tid('profile-recommended'))
    await page.waitForSelector(tid('profile-diff-dialog'))
    t = Date.now()
    await page.click(tid('profile-apply'))
    await page.waitForSelector(tid('profile-result'))
    const sent = await S.since(page, t)
    assert.ok(sent.includes('VSUFCR.') && sent.includes('MAXENA1.'), sent.join(' | '))
    assert.equal(await S.get(page, 'MAXENA', 'saved'), '1')
    assert.equal((await S.state(page)).suffix, '990D')
    await page.click(tid('profile-cancel'))
    await waitText(page, 'advanced-notice', /Done/)
  })

  await step('advanced: full settings dump (saved, active)', async () => {
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    const d = await download(page, () => page.click(tid('settings-dump')))
    assert.match(d.name, /-saved-settings-.*\.txt$/)
    assert.match(d.text, /^BEPLVL=1$/m)
    assert.match(d.text, new RegExp(`# ${id.productName} · S/N ${id.serial}`))
    await page.selectOption(tid('settings-dump-table'), 'active')
    await S.run(page, () => window.__qimsSim.settings.set('BEPLVL', '2'))
    const d2 = await download(page, () => page.click(tid('settings-dump')))
    assert.match(d2.name, /-active-settings-/)
    assert.match(d2.text, /^BEPLVL=2$/m)
    await waitText(page, 'advanced-notice', /settings downloaded/)
    await S.run(page, () => window.__qimsSim.settings.set('BEPLVL', '1'))
  })

  await step('advanced: scanner information and the test menu', async () => {
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    await page.click(tid('maint-revinf'))
    await waitText(page, 'maint-info-output', new RegExp(id.productName))
    await page.click(tid('maint-plginf'))
    await waitText(page, 'maint-info-output', /List apps/)
    await page.waitForFunction(() => document.querySelector('[data-testid="maint-test-menu"]') && !document.querySelector('[data-testid="maint-test-menu"]').indeterminate)
    assert.equal(await page.isChecked(tid('maint-test-menu')), false)
    await page.check(tid('maint-test-menu'))
    await page.waitForFunction(() => window.__qimsSim.saved.get('TSTMNU') === '1')
    // with the test menu on, a programming code also reaches QuickIMS
    await S.run(page, () => window.__qimsSim.scanMenuCode('BEPLVL1'))
    await waitText(page, 'scanner-last-scan', /BEPLVL1/)
    await page.uncheck(tid('maint-test-menu'))
    await page.waitForFunction(() => window.__qimsSim.saved.get('TSTMNU') === '0')
  })

  await step('advanced: keyboard mode (cancel; confirm: the port goes away)', async () => {
    let t = Date.now()
    await page.click(tid('maint-keyboard-mode'))
    assert.match(await text(page, 'maint-confirm-dialog'), /serial port disappears/)
    await strongConfirm(page, false)
    await sleep(300)
    assert.deepEqual(writes(await S.since(page, t)), [])
    t = Date.now()
    await page.click(tid('maint-keyboard-mode'))
    await strongConfirm(page, true)
    await waitText(page, 'advanced-notice', /keyboard mode/)
    assert.ok((await S.since(page, t)).includes('PAP124.'))
    await waitEvents(page, 'interface', t)
    await waitStatus(page, 'Not connected')
    assert.equal(await page.isDisabled(tid('profile-export')), true, 'tools need the scanner')
    await page.waitForSelector(tid('advanced-not-ready'))
    await waitInView(page, 'advanced-notice')
    await shot(page, '52-keyboard-mode')
    await S.run(page, () => window.__qimsSim.reconnect()) // the "USB Serial" code scanned again
    await waitStatus(page, 'Ready')
    await settle(page)
  })

  await step('advanced: factory reset (cancel; export first, confirm: handled when the port goes away)', async () => {
    // what QuickIMS remembers about this scanner: a trigger mode it set, the CR suffix it added
    await openTab(page, 'scanning')
    await page.click(tid('trigger-mode-PAPTPR'))
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await openTab(page, 'connection')
    await page.click(tid('scanner-prepare'))
    await answerDialog(page, true)
    await waitText(page, 'scanner-prepare-result', /Done/)
    assert.ok(await count(page, `${tid('setup-step-prepare')}.done`))
    await openTab(page, 'advanced')
    let t = Date.now()
    await page.click(tid('maint-factory-reset'))
    assert.match(await text(page, 'maint-confirm-dialog'), /Every setting in the scanner is erased/)
    await strongConfirm(page, false)
    await sleep(300)
    assert.deepEqual(writes(await S.since(page, t)), [])
    await page.click(tid('maint-factory-reset'))
    await page.waitForSelector(tid('maint-confirm-dialog'))
    const d = await download(page, () => page.click(tid('maint-export-first')))
    assert.match(d.name, /-settings-.*\.json$/)
    assert.equal(JSON.parse(d.text).settings.BEPLVL, '1')
    t = Date.now()
    await strongConfirm(page, true)
    await waitText(page, 'advanced-notice', /Factory reset sent/, 15000)
    const sent = await S.since(page, t)
    assert.ok(sent.indexOf('DEFOVR.') >= 0 && sent.indexOf('DEFOVR.') < sent.indexOf('DEFALT.'), sent.join(' | '))
    await waitStatus(page, 'Not connected')
    assert.match(await text(page, 'advanced-notice'), /USB Serial/)
    assert.equal(await S.get(page, 'BEPLVL', 'saved'), '3', 'the scanner has its factory settings')
    await waitInView(page, 'advanced-notice') // the result is scrolled into view
    await shot(page, '53-factory-reset')
    await S.run(page, () => window.__qimsSim.reconnect())
    await waitStatus(page, 'Ready')
    await settle(page)
    // the reset erased the CR suffix and put back the factory trigger mode: QuickIMS shows that
    const st = await S.state(page)
    assert.deepEqual([st.suffix, st.triggerMode], ['', 'PAPHHF'])
    await openTab(page, 'connection')
    assert.equal(await count(page, `${tid('setup-step-prepare')}.done`), 0, '"Prepare the scanner" is to do again')
    await openTab(page, 'scanning')
    assert.match(await page.innerText(tid('trigger-mode-PAPHHF')), /Last set by QuickIMS/)
    assert.doesNotMatch(await page.innerText(tid('trigger-mode-PAPTPR')), /Last set by QuickIMS/)
    await openTab(page, 'advanced')
  })

  await step('advanced: reset the QuickIMS-side settings', async () => {
    await page.evaluate(() => {
      const v = JSON.parse(localStorage.getItem('qims.honeywell') || '{}')
      localStorage.setItem('qims.honeywell', JSON.stringify({ ...v, commandTimeoutMs: 2500 }))
    })
    await page.goto(BASE + '/me/scanner?tab=advanced')
    await waitReady(page)
    assert.equal((await hwSettingsLS(page)).commandTimeoutMs, 2500)
    await page.click(tid('adv-reset-local'))
    await answerDialog(page, false)
    assert.equal((await hwSettingsLS(page)).commandTimeoutMs, 2500)
    await page.click(tid('adv-reset-local'))
    await answerDialog(page, true)
    await sleep(200)
    assert.equal((await hwSettingsLS(page)).commandTimeoutMs, 1500)
  })
}

// ================================================================================================
// scan fields, links, device page
// ================================================================================================
async function elsewhereSection(page, item) {
  await step('scan field: the trigger button scans into the field', async () => {
    await fresh(page, '/scan')
    const btn = page.locator(`main ${tid('scanfield-trigger')}`).first()
    await btn.waitFor()
    assert.equal(await btn.getAttribute('title'), 'Trigger the scanner')
    await S.run(page, (c) => window.__qimsSim.queueTriggerScan(c), item.code)
    let t = Date.now()
    await btn.click()
    await waitEvents(page, 'trigger-on', t)
    await page.waitForSelector(`main a.list-item[href="/items/${item.id}"]`)
    assert.match(page.url(), /\/scan$/)
    // pressed twice: the second press stops the scan
    t = Date.now()
    await btn.click()
    assert.equal(await btn.getAttribute('aria-pressed'), 'true')
    await btn.click()
    await waitEvents(page, 'trigger-off', t)
    assert.equal(await btn.getAttribute('aria-pressed'), 'false')
  })

  await step('scan field: the top-bar trigger goes through the normal scan handling', async () => {
    await page.goto(BASE + '/')
    await waitReady(page)
    await settle(page)
    await S.run(page, (c) => window.__qimsSim.queueTriggerScan(c), item.code)
    await page.click(`header ${tid('scanfield-trigger')}`)
    await page.waitForURL(new RegExp(`/scan\\?code=${item.code}`))
    await page.waitForSelector(`main a.list-item[href="/items/${item.id}"]`)
  })

  await step('scan field: no trigger button when it is turned off', async () => {
    await page.goto(BASE + '/me/scanner?tab=connection')
    await waitReady(page)
    await page.uncheck(tid('conn-trigger-button'))
    await page.goto(BASE + '/scan')
    await waitReady(page)
    await sleep(500)
    assert.equal(await count(page, tid('scanfield-trigger')), 0)
    await page.goto(BASE + '/me/scanner?tab=connection')
    await waitReady(page)
    await page.check(tid('conn-trigger-button'))
  })

  await step('top bar and sidebar link to the scanner settings', async () => {
    await page.goto(BASE + '/')
    await waitReady(page)
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    // Ready comes with the first answer; the model and serial number follow from REVINF
    await page.waitForFunction((name) => (document.querySelector('[data-testid="topbar-scanner"]')?.getAttribute('title') || '').includes(name), `${id.productName} · S/N ${id.serial}`)
    assert.match(await page.getAttribute(tid('topbar-scanner'), 'title'), /^COM scanner: Ready\n/)
    await page.click(tid('topbar-scanner'))
    await page.waitForURL(/\/me\/scanner/)
    await page.goto(BASE + '/')
    await page.click(tid('nav-scanner'))
    await page.waitForURL(/\/me\/scanner/)
    await waitStatus(page, 'Ready')
  })

  await step('device page: the COM card shows the scanner and links to its settings', async () => {
    await page.goto(BASE + '/me')
    await waitText(page, 'device-scanner-status', /Ready/)
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    await waitText(page, 'device-scanner-identity', new RegExp(`Connected · USB 0c2e:0b61 \\(Honeywell\\) · ${id.productName} · S/N ${id.serial} · ${id.firmware}`))
    await shot(page, '60-device-page')
    await page.click(tid('device-scanner-settings'))
    await page.waitForURL(/\/me\/scanner/)
  })
}

// ================================================================================================
// a scanner with fewer features, and one that does not answer commands
// ================================================================================================
async function limitedSection(browser, state, item) {
  const { context, page } = await openPage(browser, { sim: { granted: true, customPitch: false, hostAck: true }, storageState: cookiesOnly(state) })
  current = page
  await step('limited scanner: custom pitches refused - only the three pitches are offered', async () => {
    await page.goto(BASE + '/me/scanner?tab=lab')
    await waitStatus(page, 'Ready')
    await settle(page)
    await page.click(tid('lab-probe-customPitch'))
    await waitLab(page, 'customPitch', 'Done')
    const sum = await text(page, 'lab-summary-customPitch')
    assert.match(sum, /Good-read pitch: 3000 Hz refused \(NAK\)/)
    assert.match(sum, /Error pitch: 3000 Hz refused \(NAK\)/)
    await settle(page)
    await expectActive(page, { BEPFQ1: '2700', BEPFQ2: '250' })
    await openTab(page, 'sounds')
    await page.click(tid('good-preset-custom'))
    await page.waitForSelector(tid('good-custom'))
    assert.equal(await page.getAttribute(tid('good-custom-pitch'), 'role'), 'group', 'only the preset pitches, no number input')
    assert.equal(await count(page, `input${tid('good-custom-pitch')}`), 0)
    assert.equal(await count(page, `input${tid('error-custom-pitch')}`), 0)
    assert.match(await text(page, 'good-custom'), /accepts only these three pitches/)
    await page.click(tid('good-custom-pitch-4200'))
    await page.click(tid('error-custom-pitch-3250'))
    const t = Date.now()
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    assert.ok(allEnd(await S.since(page, t), '.'))
    await expectSaved(page, { BEPFQ1: '4200', BEPFQ2: '3250' })
    await shot(page, '75-limited-pitches')
  })

  await step('limited scanner: Host ACK is known - reported, never turned on', async () => {
    await openTab(page, 'lab')
    await page.click(tid('lab-probe-hostAck'))
    await waitText(page, 'lab-summary-hostAck', /knows HSTACK/)
    assert.equal(await S.get(page, 'HSTACK'), '0')
  })

  await step('scanner without replies: commands need answers, scans and the trigger still work', async () => {
    await S.run(page, () => {
      const s = window.__qimsSim
      s.setOpt('respond', false)
      s.disconnect()
      s.reconnect()
    })
    await waitStatus(page, 'no replies', 15000)
    await page.waitForSelector(tid('lab-not-ready'))
    assert.equal(await page.isDisabled(tid('lab-run-auto')), true)
    assert.equal(await page.isDisabled(tid('lab-probe-bel')), true)
    assert.equal(await page.isDisabled(tid('lab-probe-commands')), false)
    await page.click(tid('lab-probe-commands'))
    await waitLab(page, 'commands', 'Failed')
    assert.match(await text(page, 'lab-summary-commands'), /does not answer commands/)
    await openTab(page, 'photo')
    await page.waitForSelector(tid('photo-not-ready'))
    assert.equal(await page.isDisabled(tid('photo-test')), true)
    await openTab(page, 'advanced')
    await page.waitForSelector(tid('advanced-not-ready'))
    assert.equal(await page.isDisabled(tid('maint-factory-reset')), true)
    assert.equal(await page.isDisabled(tid('profile-export')), true)
    await openTab(page, 'sounds')
    assert.equal(await page.isDisabled(tid('good-test')), true)
    assert.equal(await page.isDisabled(tid('sound-volume-1')), true)
    await openTab(page, 'scanning')
    // a raw trigger needs no reply, so it is still offered (whether this scanner reacts is unknown:
    // the simulator in this mode ignores everything QuickIMS sends)
    const t = Date.now()
    await page.click(tid('scanning-trigger'))
    await page.waitForFunction((t) => window.__qimsSim.txLog.some((e) => e.at >= t && e.text.includes('\x16T\r')), t)
    await S.scan(page, 'NO-REPLY-SCAN')
    await waitText(page, 'scanning-last-scan', /NO-REPLY-SCAN/)
    // scans work everywhere; no photo from this scanner
    await page.locator('a[href="/scan"]:visible').first().click()
    await page.waitForURL(/\/scan$/)
    await S.scan(page, item.code)
    await page.click(`main a.list-item[href="/items/${item.id}"]`)
    await page.waitForURL(new RegExp(`/items/${item.id}$`))
    await page.waitForSelector('text=Photos & documents')
    assert.equal(await count(page, tid('attach-from-scanner')), 0)
    // the device page explains it too
    await page.locator('a[href="/me"]:visible').first().click()
    await waitText(page, 'device-scanner-status', /no replies/)
    assert.match(await page.innerText('.card:has([data-testid="device-scanner-status"])'), /does not answer commands/)
    await S.run(page, () => {
      const s = window.__qimsSim
      s.setOpt('respond', true)
      s.disconnect()
      s.reconnect()
    })
    await waitText(page, 'device-scanner-status', /Ready/, 15000)
  })
  await context.close()
}

// ================================================================================================
// which port: another allowed serial device listed before the scanner
// ================================================================================================
const HONEYWELL_FILTERS = [{ usbVendorId: 0x0c2e }, { usbVendorId: 0x0536 }]
const CABLE = { usbVendorId: 0x10c4, usbProductId: 0xea60 } // a CP210x USB-UART cable allowed earlier
const storedPort = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('qims.serial.port') || 'null'))
const setSim = (page, key, value) => page.evaluate(([k, v]) => window.__qimsSim.setOpt(k, v), [key, value])

async function portsSection(browser, state) {
  const { context, page } = await openPage(browser, { sim: { granted: true, extraPorts: [{ ...CABLE, granted: true }] }, storageState: cookiesOnly(state) })
  current = page
  await step('ports: another allowed serial device listed first - QuickIMS opens the scanner, not it', async () => {
    await page.goto(BASE + '/me/scanner')
    await waitReady(page)
    await settle(page)
    const listed = await page.evaluate(async () => (await navigator.serial.getPorts()).map((p) => p.getInfo().usbVendorId))
    assert.deepEqual(listed, [0x10c4, 0x0c2e], 'the browser lists the cable first')
    assert.match(await text(page, 'scanner-port'), /USB 0c2e:0b61 \(Honeywell\)/)
    assert.equal((await S.events(page, 'foreign-open', 0)).length, 0, 'the cable stays closed')
    assert.equal((await S.events(page, 'port-open', 0)).at(-1).detail.bufferSize, 65536)
    assert.deepEqual(await storedPort(page), { usbVendorId: 0x0c2e, usbProductId: 0x0b61 })
  })

  await step('ports: Show all ports - the wrong device picked, the notice says so; Choose another port… picks the scanner', async () => {
    await openTab(page, 'connection')
    await setSim(page, 'pickPort', 0) // the user picks the cable in the list of every port
    let t = Date.now()
    await page.click(tid('conn-show-all-ports'))
    await waitStatus(page, 'no replies', 10000)
    assert.deepEqual((await S.events(page, 'port-request', t)).at(-1).detail.filters, [], 'every serial port listed')
    assert.match(await text(page, 'scanner-port'), /USB 10c4:ea60/)
    assert.equal((await S.events(page, 'foreign-open', t)).length, 1)
    assert.match(await text(page, 'scanner-wrong-port'), /The open port \(USB 10c4:ea60\) is not a Honeywell device: QuickIMS may be connected to the wrong port/)
    assert.deepEqual(await storedPort(page), CABLE)
    await shot(page, '64-wrong-port')
    // the same device opens again after a reload: it was picked last
    await page.reload()
    await waitStatus(page, 'no replies', 10000)
    assert.match(await text(page, 'scanner-port'), /USB 10c4:ea60/)
    await setSim(page, 'pickPort', 'scanner')
    t = Date.now()
    await page.click(tid('scanner-no-reply-choose'))
    await waitStatus(page, 'Ready')
    await settle(page)
    const asked = (await S.events(page, 'port-request', t)).at(-1).detail
    assert.deepEqual(asked.filters, HONEYWELL_FILTERS, 'Choose another port… lists Honeywell devices')
    assert.deepEqual(asked.listed, [], 'the cable is not in that list')
    assert.equal((await S.events(page, 'foreign-close', t)).length, 1, 'the cable was closed')
    assert.match(await text(page, 'scanner-port'), /USB 0c2e:0b61 \(Honeywell\)/)
    assert.deepEqual(await storedPort(page), { usbVendorId: 0x0c2e, usbProductId: 0x0b61 })
    await page.reload()
    await waitReady(page)
    assert.match(await text(page, 'scanner-port'), /USB 0c2e:0b61/)
  })

  await step('ports: the Honeywell list closed without a pick - Show all ports is offered, the port stays open', async () => {
    await setSim(page, 'requestPortCancel', true)
    await page.click(tid('scanner-choose-port'))
    await page.waitForSelector(`${tid('serial-problem')}[data-kind="not-picked"]`)
    assert.match(await text(page, 'serial-problem'), /No port picked\.[\s\S]*only Honeywell devices[\s\S]*Show all ports/)
    assert.equal(await text(page, 'scanner-status'), 'Ready', 'still connected')
    await shot(page, '65-not-picked')
    await setSim(page, 'requestPortCancel', false)
    const t = Date.now()
    await page.click(tid('serial-show-all'))
    await page.waitForSelector(tid('serial-problem'), { state: 'detached' })
    assert.deepEqual((await S.events(page, 'port-request', t)).at(-1).detail.filters, [])
    assert.equal((await S.events(page, 'port-close', t)).length, 0, 'the open port picked again: no reconnect')
  })

  await step('ports: unplugged and plugged in again (a new port object) - the scanner reconnects, not the cable', async () => {
    await setSim(page, 'newPortOnReconnect', true)
    await S.run(page, () => window.__qimsSim.disconnect())
    await waitStatus(page, 'Not connected')
    const t = Date.now()
    await S.run(page, () => window.__qimsSim.reconnect())
    await waitStatus(page, 'Ready')
    await settle(page)
    assert.equal((await S.events(page, 'foreign-open', t)).length, 0)
    assert.equal((await S.events(page, 'port-open', t)).length, 1)
    await setSim(page, 'newPortOnReconnect', false)
  })

  await step('ports: Forget this port - closed, the permission taken back; nothing opens by itself; Connect asks again', async () => {
    let t = Date.now()
    await page.click(tid('scanner-forget-port'))
    await waitStatus(page, 'Not connected')
    await expectToast(page, /QuickIMS forgot this port/)
    assert.equal((await S.events(page, 'port-forget', t)).length, 1)
    assert.deepEqual(await storedPort(page), { forgotten: true })
    await page.reload()
    await page.waitForSelector(tid('scanner-status'))
    await sleep(800)
    assert.equal(await text(page, 'scanner-status'), 'Not connected', 'the cable is not opened instead')
    assert.equal((await S.events(page, 'foreign-open', t)).length, 0)
    t = Date.now()
    await page.click(tid('scanner-connect'))
    await waitStatus(page, 'Ready')
    await settle(page)
    assert.deepEqual((await S.events(page, 'port-request', t)).at(-1).detail.filters, HONEYWELL_FILTERS)
  })

  await step('device page: Choose another port… and Forget this port on the COM card', async () => {
    await page.goto(BASE + '/me')
    await waitText(page, 'device-scanner-status', /Ready/)
    let t = Date.now()
    await page.click(tid('device-scanner-choose-port'))
    await page.waitForFunction((t) => window.__qimsSim.events.some((e) => e.type === 'port-request' && e.at >= t), t)
    assert.deepEqual((await S.events(page, 'port-request', t)).at(-1).detail.filters, HONEYWELL_FILTERS)
    await waitText(page, 'device-scanner-status', /Ready/)
    await shot(page, '66-device-ports')
    t = Date.now()
    await page.click(tid('device-scanner-forget-port'))
    await waitText(page, 'device-scanner-status', /Not connected/)
    assert.equal((await S.events(page, 'port-forget', t)).length, 1)
    await page.click(tid('device-scanner-connect'))
    await waitText(page, 'device-scanner-status', /Ready/)
  })
  await context.close()
}

// ================================================================================================
// a port the system does not open (Linux without the dialout group, or a port in use)
// ================================================================================================
// the system the browser reports (navigator.userAgentData.platform), as on that computer
const fakePlatform = (platform) => `Object.defineProperty(Navigator.prototype, 'userAgentData', { configurable: true, get: () => ({ platform: ${JSON.stringify(platform)}, mobile: false, brands: [] }) })`
// what the connection problem notice says: title, steps, browser message
const problemText = async (page) => ({
  title: await text(page, 'serial-problem-title'),
  steps: await page.locator(tid('serial-problem-step')).allInnerTexts(),
  details: await text(page, 'serial-problem-details'),
})

async function openErrorSection(browser, state) {
  for (const [platform, first, absent] of [['Linux', /group dialout/, null], ['Windows', /another program \(EZConfig/, /dialout/]]) {
    const { context, page } = await openPage(browser, { sim: { granted: true, openError: 'NetworkError' }, storageState: cookiesOnly(state), init: fakePlatform(platform) })
    current = page
    await step(`open error (${platform}): the Scanner page and This device show the same steps for this system`, async () => {
      await page.goto(BASE + '/me/scanner')
      await page.waitForSelector(`${tid('serial-problem')}[data-kind="open-failed"]`)
      assert.equal(await text(page, 'scanner-status'), 'Not connected')
      assert.equal(await text(page, 'serial-problem-title'), 'Could not open the serial port.')
      const steps = await page.locator(tid('serial-problem-step')).allInnerTexts()
      assert.match(steps[0], first)
      if (absent) assert.doesNotMatch(steps.join('\n'), absent)
      assert.match(steps.at(-1), /about:\/\/device-log/)
      assert.equal(await text(page, 'serial-problem-details'), 'Browser message: NetworkError: Failed to open serial port.')
      if (platform === 'Linux') {
        assert.equal(await text(page, 'serial-problem-command'), 'sudo usermod -aG dialout "$USER"')
        assert.match(steps[0], /log out and back in .*new login/)
        assert.match(steps[1], /Another QuickIMS tab or window, or another program/)
        assert.match(steps[2], /ModemManager/)
        // the copy button copies the command
        await page.click(`${tid('serial-problem')} .cmd button`)
        await expectToast(page, /Copied/)
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'sudo usermod -aG dialout "$USER"')
      }
      await shot(page, `67-open-error-${platform.toLowerCase()}`)
      const onScannerPage = await problemText(page)
      await page.goto(BASE + '/me')
      await page.waitForSelector(`${tid('serial-problem')}[data-kind="open-failed"]`)
      assert.deepEqual(await problemText(page), onScannerPage, 'the same wording on This device')
      await shot(page, `68-open-error-device-${platform.toLowerCase()}`)
      if (platform === 'Linux') {
        await page.click(tid('serial-problem-tips'))
        await page.waitForURL(/\/me\/scanner\?tab=connection&tips=1/)
        await page.waitForSelector(`${tid('scanner-tips')}[open]`)
        // scrolled to it: its start is on screen below the top bar (the list is taller than the window)
        await page.waitForFunction(() => {
          const r = document.querySelector('[data-testid="scanner-tips"]').getBoundingClientRect()
          return r.top >= document.querySelector('header.topbar').getBoundingClientRect().bottom - 1 && r.top < innerHeight / 2
        }, null, { timeout: 5000 })
        assert.match(await text(page, 'scanner-tips'), /ID_MM_DEVICE_IGNORE[\s\S]*raw-usb/)
      }
      // the cause is gone (the user is in dialout now, or the other program closed): Connect works, the notice goes
      await page.goto(BASE + '/me/scanner')
      await page.waitForSelector(tid('serial-problem'))
      await setSim(page, 'openError', '')
      await page.click(tid('scanner-connect'))
      await waitStatus(page, 'Ready')
      assert.equal(await count(page, tid('serial-problem')), 0)
    })
    await context.close()
  }
}

// ================================================================================================
// plain http:// at an address that is not localhost: the browser hides Web Serial
// ================================================================================================
async function insecureSection() {
  const base = new URL(BASE)
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(base.hostname)) {
    console.log(`  skip insecure: BASE is not http://127.0.0.1 or http://localhost`)
    return
  }
  // inv.test is resolved to the test server: a plain http:// address that is not "potentially trustworthy"
  const insecureBase = `http://inv.test:${base.port || 80}`
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP inv.test ${base.hostname === 'localhost' ? '127.0.0.1' : base.hostname}`] })
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    watchErrors(page)
    current = page
    await step('plain http:// (not localhost): the pages say HTTPS is needed; the Scanner entry stays', async () => {
      await page.goto(insecureBase + '/login?manual=1')
      await page.fill('#u', USER)
      await page.fill('#p', PASS)
      await page.click('button[type=submit]')
      await page.waitForURL((u) => !u.pathname.startsWith('/login'))
      assert.deepEqual(await page.evaluate(() => ({ secure: window.isSecureContext, serial: 'serial' in navigator })), { secure: false, serial: false })
      assert.equal(await count(page, tid('nav-scanner')), 1, 'the sidebar keeps the Scanner entry')
      assert.equal(await page.getAttribute(tid('topbar-scanner'), 'href'), '/me/scanner')
      await page.click(tid('nav-scanner'))
      await page.waitForSelector(tid('scanner-unsupported'))
      const said = await text(page, 'scanner-unavailable-reason')
      assert.match(said, /^Not available over plain http:\/\/ - the browser hides serial ports on addresses without HTTPS\. Open QuickIMS at its https:\/\/ address/)
      assert.doesNotMatch(said, /this browser has no Web Serial/)
      await shot(page, '82-insecure-scanner')
      await page.goto(insecureBase + '/me')
      assert.match(await text(page, 'device-scanner-unavailable'), /Not available over plain http:\/\//)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.locator('.bottomnav a', { hasText: 'More' }).click()
      assert.equal(await count(page, tid('menu-scanner')), 1, 'the phone menu keeps the Scanner entry')
      await shot(page, '83-insecure-menu')
    })
    await context.close()
  } finally {
    await browser.close()
  }
}

// ================================================================================================
// phone width, browsers without Web Serial
// ================================================================================================
async function mobileSection(browser, state) {
  const { context, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, sim: { granted: true }, storageState: cookiesOnly(state) })
  current = page
  await step('phone: More menu → Scanner settings; every tab fits the screen', async () => {
    await page.goto(BASE + '/')
    await waitReady(page)
    await page.locator('.bottomnav a', { hasText: 'More' }).click()
    await waitText(page, 'menu-scanner', /Ready/)
    await shot(page, '70-phone-menu')
    await page.click(tid('menu-scanner'))
    await page.waitForURL(/\/me\/scanner/)
    await waitStatus(page, 'Ready')
    await settle(page)
    for (const t of TABS) {
      await openTab(page, t)
      await noHScroll(page, `phone, ${t} tab`)
      const box = await page.locator(tid(`tab-${t}`)).boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= 391, `${t} tab visible in the tab strip`)
    }
  })
  await step('phone: scan-sound test panel and save bar', async () => {
    await openTab(page, 'sounds')
    await page.click(tid('good-preset-double'))
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    await shot(page, '71-phone-test-panel')
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await noHScroll(page, 'phone with the save bar')
    await shot(page, '72-phone-savebar')
    await page.click(tid('sounds-discard'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
  })
  await step('phone and narrow window: toasts appear above the save bar, never over its buttons', async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 800, height: 1000 }]) {
      await page.setViewportSize(viewport)
      await openTab(page, 'sounds')
      await page.click(tid('good-preset-double')) // a draft: the save bar appears
      await page.waitForSelector(tid('sounds-save'))
      await page.click(tid('good-preview-silent'))
      await expectToast(page, /Light only/)
      await page.click(tid('sound-volume-0'))
      await page.click(tid('good-preview'))
      await expectToast(page, /The volume is Off/)
      for (const id of ['sounds-save', 'sounds-discard']) {
        const free = await page.evaluate((sel) => {
          const el = document.querySelector(sel)
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        }, tid(id))
        assert.ok(free, `${viewport.width} px wide: a toast covers ${id}`)
      }
      await shot(page, `73-savebar-toasts-${viewport.width}`)
      await page.click(tid('sounds-discard'))
      await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    }
    await page.setViewportSize({ width: 390, height: 844 })
  })
  await context.close()
}

async function unsupportedSection(browser, state) {
  {
    const { context, page } = await openPage(browser, { sim: null, storageState: cookiesOnly(state), init: () => delete Navigator.prototype.serial })
    current = page
    await step('no Web Serial in this browser: the page explains, no scanner links', async () => {
      await page.goto(BASE + '/me/scanner')
      await page.waitForSelector(tid('scanner-unsupported'))
      assert.match(await text(page, 'scanner-unsupported'), /this browser has no Web Serial/)
      assert.equal(await count(page, tid('tab-sounds')), 0, 'tabs hidden')
      assert.equal(await count(page, tid('nav-scanner')), 0, 'no sidebar link')
      assert.equal(await page.getAttribute(tid('topbar-scanner'), 'href'), '/me')
      await shot(page, '80-unsupported')
    })
    await context.close()
  }
  {
    const policy = () => {
      const p = { allowsFeature: (f) => f !== 'serial' }
      Object.defineProperty(Document.prototype, 'permissionsPolicy', { configurable: true, get: () => p })
      Object.defineProperty(Document.prototype, 'featurePolicy', { configurable: true, get: () => p })
    }
    const { context, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, sim: { granted: true }, storageState: cookiesOnly(state), init: policy })
    current = page
    await step('inside the Nextcloud frame: the page explains how to open QuickIMS in its own tab', async () => {
      // A real frame, as Nextcloud's External sites shows QuickIMS: only a frame is embedded (?embedded=1 in a
      // tab of its own is a normal tab). The test serves the page around it on QuickIMS's origin, so the
      // session cookie and frame-ancestors 'self' let it in; the policy above blocks Web Serial in the frame.
      await page.route(BASE + '/e2e-nextcloud-frame', (route) => route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Nextcloud</title><body style="margin:0">'
          + '<iframe src="/me/scanner?embedded=1" style="border:0;display:block;width:100vw;height:100vh"></iframe></body>',
      }))
      await page.goto(BASE + '/e2e-nextcloud-frame')
      const frame = await (await page.waitForSelector('iframe')).contentFrame()
      await frame.waitForSelector(tid('scanner-unsupported'))
      assert.match(await text(frame, 'scanner-unsupported'), /blocked inside the Nextcloud frame/)
      assert.ok(await count(frame, 'text=Open QuickIMS in a new tab'))
      await noHScroll(frame, 'phone, unsupported')
    })
    await context.close()
  }
}

// ================================================================================================
// the core flow again, with the reply framing variant
// ================================================================================================
async function variantSection(browser, state, item) {
  const opts = { ...SIM_OPTS, ...VARIANT_OPTS }
  const { context, page } = await openPage(browser, { sim: { ...VARIANT_OPTS, granted: true }, storageState: cookiesOnly(state) })
  current = page
  const V = `variant ${JSON.stringify(VARIANT_OPTS)}:`
  console.log(`\n${V}`)
  await step('variant: connect - ready, identity, SYN M CR echoed, CR LF after replies', async () => {
    await page.goto(BASE + '/me/scanner')
    await waitStatus(page, 'Ready')
    await settle(page)
    const o = await S.run(page, () => window.__qimsSim.opts)
    for (const k of Object.keys(VARIANT_OPTS)) assert.deepEqual(o[k], opts[k], `simulator option ${k}`)
    const cmds = await S.since(page, 0)
    assert.deepEqual(cmds.slice(0, 2), ['BEPLVL?!', 'REVINF.'])
    assert.equal(await text(page, 'scanner-identity'), `${o.identity.productName} · S/N ${o.identity.serial} · ${o.identity.firmware}`)
    const rx = await S.run(page, () => window.__qimsSim.rxText())
    assert.ok(rx.includes('\x16M\rBEPLVL3\x06!\r\n'), 'the replies have the prefix and the CR LF')
  })

  await step('variant: sounds - test on the scanner, keep; error test restores', async () => {
    await openTab(page, 'sounds')
    await page.click(tid('sound-volume-1'))
    await page.click(tid('good-preset-double'))
    let t = Date.now()
    await page.click(tid('good-test'))
    await page.waitForSelector(tid('test-panel'))
    await settle(page)
    assert.ok(allEnd(await S.since(page, t), '!'))
    await expectActive(page, { BEPLVL: '1', ...GOOD_PRESETS.double })
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST')
    await page.waitForSelector(tid('test-keep'))
    assert.equal((await waitEvents(page, 'beep', t))[0].detail.count, 2)
    await page.click(tid('test-keep'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { BEPLVL: '1', ...GOOD_PRESETS.double })
    await page.click(tid('error-preset-high'))
    await page.click(tid('error-test'))
    await page.waitForSelector(`${tid('test-panel')}[data-kind="error"]`)
    await settle(page)
    await expectActive(page, { DFM_EN: '2', BEPFQ2: '4200' })
    t = Date.now()
    await S.scan(page, 'QIMS-SOUND-TEST', { symbology: 'qr' })
    await waitEvents(page, 'error-tone', t)
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await settle(page)
    await expectActive(page, { DFM_EN: '1', BEPFQ2: '250' })
    await page.click(tid('sounds-discard'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
  })

  await step('variant: scanning - save settings, trigger a scan', async () => {
    await openTab(page, 'scanning')
    await page.click(tid('trigger-mode-PAPHHS'))
    await page.click(tid('setting-DLYGRD-500'))
    await page.check(tid('setting-centering'))
    await page.click(tid('scanning-save'))
    await page.waitForSelector(tid('scanning-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { DLYGRD: '500', DECWIN: '1', DECTOP: '49' })
    assert.equal((await S.state(page)).triggerMode, 'PAPHHS')
    await S.run(page, () => window.__qimsSim.queueTriggerScan('VARIANT-TRIGGER'))
    await page.click(tid('scanning-trigger'))
    await waitText(page, 'scanning-last-scan', /VARIANT-TRIGGER/)
  })

  await step('variant: codes - save a symbology, AIM ID prefix on and off', async () => {
    await openTab(page, 'codes')
    await page.check(tid('setting-MAXENA'))
    await page.click(tid('codes-save'))
    await page.waitForSelector(tid('codes-savebar'), { state: 'detached' })
    await settle(page)
    assert.equal(await S.get(page, 'MAXENA', 'saved'), '1')
    for (const [id, body] of [['data-aim-on', 'PRECA2,BK2995C81.'], ['data-aim-off', 'PRECA2.']]) {
      const t = Date.now()
      await page.click(tid(id))
      await answerDialog(page, true)
      await waitText(page, `${id}-result`, /Done/)
      assert.deepEqual(await S.since(page, t), [body])
    }
    await S.scan(page, 'VARIANT-SCAN-1')
    await waitText(page, 'scanner-last-scan', /Last scan: VARIANT-SCAN-1\s*$/)
  })

  await step('variant: photo - right away and after the trigger', async () => {
    await openTab(page, 'photo')
    await photoNow(page)
    await photoAfterTrigger(page)
    await shot(page, '90-variant-photo')
  })

  await step('variant: attachments - photo from the scanner is attached', async () => {
    await page.goto(BASE + `/items/${item.id}`)
    await waitReady(page)
    await page.waitForSelector(tid('attach-from-scanner'))
    await settle(page)
    await attachFromScanner(page, item)
  })

  await step('variant: lab - automatic tests see the framing; console', async () => {
    await page.goto(BASE + '/me/scanner?tab=lab')
    await waitStatus(page, 'Ready')
    await settle(page)
    await labAuto(page)
    assert.match(await text(page, 'lab-summary-commands'), /prefix echoed/)
    assert.match(await text(page, 'lab-summary-commands'), /CRLF/)
    assert.deepEqual(await consoleSend(page, 'BEP?', '!'), ['BEP?!'])
    await waitText(page, 'console-status', /ACK/)
    await consoleSend(page, 'REVINF', '!')
    const id = await S.run(page, () => window.__qimsSim.opts.identity)
    await waitText(page, 'console-reply', new RegExp(id.productName))
  })

  await step('variant: advanced - export and settings dump', async () => {
    await openTab(page, 'advanced')
    const d = await download(page, () => page.click(tid('profile-export')))
    assert.equal(JSON.parse(d.text).settings.BEPLVL, '1')
    const dump = await download(page, () => page.click(tid('settings-dump')))
    assert.match(dump.text, /^BEPLVL=1$/m)
    assert.match(dump.text, /^MAXENA=1$/m)
  })

  await step('variant: scan page - confirmations beep on the scanner', async () => {
    await openTab(page, 'sounds')
    await page.selectOption(tid('confirm-mode'), 'scanner')
    await page.waitForFunction(() => window.__qimsSim.saved.get('BELBEP') === '1')
    await page.selectOption(tid('confirm-pattern-ok'), '2')
    await page.selectOption(tid('confirm-pattern-error'), '3')
    await scanFeedback(page, item)
  })
  await context.close()
}

// ================================================================================================
// Texts checked against the guide, presets, the console, leaving the page with unsaved changes
// ================================================================================================
const labelOf = (page, key) => page.innerText(`.field[data-setting="${key}"] > label`).then((s) => s.replace(/\s+/g, ' ').trim())

async function fixesSection(browser, state) {
  // not connected: the controls say their value was not read yet, with a space before it
  let { context, page } = await openPage(browser, { sim: { granted: false }, storageState: cookiesOnly(state) })
  current = page
  await step('fixes: "(not read yet)" after a label, with a space (select, pill, number and checkbox settings)', async () => {
    await page.goto(BASE + '/me/scanner?tab=sounds')
    await page.waitForSelector('.field[data-setting="BEPLVL"]')
    assert.equal(await labelOf(page, 'BEPLVL'), 'Good-read beep volume (not read yet)')
    assert.equal(await labelOf(page, 'BEPFQ2'), 'Error pitch (not read yet)')
    assert.equal(await labelOf(page, 'BEPERR'), 'Error beeps (not read yet)')
    await page.click(tid('tab-scanning'))
    await page.waitForSelector('.field[data-setting="SCNAIM"]')
    assert.equal(await labelOf(page, 'SCNAIM'), 'Aimer (not read yet)')
    assert.equal(await labelOf(page, 'DLYGRD'), 'Good read delay (ms) (not read yet)')
    assert.match((await page.innerText('.field[data-setting="SCNLED"] label')).replace(/\s+/g, ' '), /Illumination lights \(not read yet\)/)
  })
  await context.close()
  ;({ context, page } = await openPage(browser, { sim: { granted: true }, storageState: cookiesOnly(state) }))
  current = page

  await step('fixes: Scanning tab - trigger mode texts follow the guide (p. 240, 242, 89, 91)', async () => {
    await fresh(page, '/me/scanner?tab=scanning')
    const help = await text(page, 'trigger-mode-help')
    assert.doesNotMatch(help, /no query is documented/)
    assert.match(help, /either manual trigger mode \(User Guide p\. 242\)/)
    assert.match(help, /"What is the PAP sub command", without an example - p\. 240/)
    assert.doesNotMatch(await text(page, 'trigger-mode-PAPHHF'), /Needed/)
    assert.match(await text(page, 'trigger-mode-instand'), /stream while it is in the stand and use the manual trigger out of it \(p\. 91\)/)
    assert.equal(await count(page, tid('trigger-mode-read')), 0, 'not read: the Lab has not found that the ">" query works')
  })

  await step('fixes: Codes tab - prefix/suffix not read back, the suffix setting by its label', async () => {
    await openTab(page, 'codes')
    assert.match(await text(page, 'codes-data-format-help'), /QuickIMS does not read the prefix or suffix back \(the User Guide shows no example for it\)/)
    await page.click(tid('data-clear-suffix'))
    const dlg = await page.innerText('.modal[role=alertdialog]')
    assert.match(dlg, /"End a scan without CR after \(ms\)" on the Connection tab/)
    assert.doesNotMatch(dlg, /Idle flush/)
    await answerDialog(page, false)
  })

  await step('fixes: Sounds - "Light only" with the light off says so; picking it turns the light on; setup-code sound source', async () => {
    await S.run(page, () => {
      for (const t of [window.__qimsSim.settings, window.__qimsSim.saved]) {
        t.set('BEPBEP', '0')
        t.set('BEPLED', '0')
      }
    })
    await openTab(page, 'sounds')
    await page.click(tid('scanner-refresh')) // read both tables again
    await settle(page)
    await waitText(page, 'good-summary', /^No beep · no light$/)
    assert.equal(await pressed(page, 'good-preset-silent'), true, 'matched by the beep alone (no Custom box)')
    assert.match(await text(page, 'good-preset-silent'), /No beep · no light/)
    assert.equal(await count(page, tid('good-custom')), 0)
    await page.click(tid('good-preset-silent')) // "Light only" promises the light
    await waitText(page, 'good-summary', /^No beep · light only$/)
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { BEPBEP: '0', BEPLED: '1' })
    await page.click(tid('good-preset-double'))
    assert.match(await page.innerText(tid('good-section')), /"2 beeps" for a successful menu change, p\. 42\), without pitch or length; for the corded 1960g it gives no description/)
    await page.click(tid('good-preset-standard'))
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await settle(page)
    await expectSaved(page, { BEPBEP: '1', BEPLED: '1', BEPRPT: '1' })
  })

  await step('fixes: This device → Feedback is about the computer; the scanner card says what changes its beeps and which codes keep the computer read sound', async () => {
    await page.selectOption(tid('confirm-mode'), 'scanner')
    await page.waitForFunction(() => window.__qimsSim.saved.get('BELBEP') === '1')
    const modeHelp = (await page.innerText(`${tid('confirm-card')} .help`)).replace(/\s+/g, ' ')
    assert.match(modeHelp, /This device → Feedback → Computer sounds does not change these beeps/)
    assert.match(modeHelp, /the computer stays quiet, except for the read sound of a code from anywhere but the COM scanner: the camera, a keyboard-mode scanner, or typed into a scan field \(also in workflows and under This device\)\./)
    await page.click('nav.sidebar a[href="/me"]')
    await page.waitForSelector(tid('device-feedback-sound'))
    assert.equal((await page.innerText('label[for="device-feedback-sound"]')).trim(), 'Computer sounds')
    assert.match(await text(page, 'device-feedback-scanner-help'), /For this computer's speaker only\. Beeps that QuickIMS plays on a USB Serial scanner are set in Scanner settings → Sounds → QuickIMS confirmation on the scanner/)
    // the read sound follows where a code came from: the COM scanner beeps itself ("Every scan" 0 beeps), a code from a
    // keyboard-mode scanner gets the computer's read sound, in the scanner modes too
    await page.evaluate(() => document.activeElement?.blur())
    let n = await tones(page)
    await S.scan(page, 'SERIAL-ON-DEVICE')
    await page.waitForFunction(() => document.querySelector('main').innerText.includes('SERIAL-ON-DEVICE'))
    await sleep(250)
    assert.deepEqual(await tonesSince(page, n), [], 'a code the COM scanner read: no computer sound')
    n = await tones(page)
    await page.keyboard.type('KBD-ON-DEVICE-1')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('main').innerText.includes('KBD-ON-DEVICE-1'))
    await sleep(250)
    assert.deepEqual((await tonesSince(page, n)).map((x) => x.freq), [2600], 'a keyboard-mode scan: the computer read sound')
    // Test plays the computer sound of the event, not the scanner's beeps
    const t0 = Date.now()
    n = await tones(page)
    await page.selectOption(tid('device-feedback-test-kind'), 'ok')
    await page.click(tid('device-feedback-test'))
    await sleep(400)
    assert.deepEqual((await tonesSince(page, n)).map((x) => x.freq), [1760, 2349], 'the computer success sound')
    assert.equal(await page.evaluate((t) => window.__qimsSim.txLog.filter((e) => e.at >= t && e.text.includes('\x07')).length, t0), 0, 'no BEL for the test')
    await page.click(`${tid('device-feedback-scanner-help')} a`)
    await page.waitForURL(/\/me\/scanner\?tab=sounds/)
    await page.waitForSelector(tid('confirm-mode'))
    await page.selectOption(tid('confirm-mode'), 'computer')
  })

  await step('fixes: console - every interface or reset code asks first; a change shows on the other tabs', async () => {
    await openTab(page, 'lab')
    for (const body of ['PAP_AT', 'PAPSPH', 'PAPDFT&', 'PAPHHF,124', 'USBSPD1']) {
      await page.fill(tid('console-input'), body)
      const t = Date.now()
      await page.click(tid('console-send'))
      await answerDialog(page, false, /Send this command/)
      await sleep(150)
      assert.deepEqual(await S.since(page, t), [], `${body} not sent`)
    }
    // console writes update what the tabs show: Beep on BEL off -> the confirmations go to the computer
    await openTab(page, 'sounds')
    await page.selectOption(tid('confirm-mode'), 'scanner')
    await page.waitForFunction(() => window.__qimsSim.saved.get('BELBEP') === '1')
    await openTab(page, 'lab')
    await consoleSend(page, 'BELBEP0', '.')
    await waitText(page, 'console-status', /ACK/)
    await consoleSend(page, 'BEPLVL0', '.')
    await openTab(page, 'sounds')
    await waitText(page, 'confirm-bel-state', /Off/)
    const n = await tones(page)
    const t = Date.now()
    await page.click(tid('confirm-test-ok'))
    await sleep(400)
    assert.ok((await tones(page)) > n, 'Beep on BEL off: the computer plays the confirmation')
    assert.equal((await S.events(page, 'bel', t)).length, 0)
    assert.equal(await pressed(page, 'sound-volume-0'), true, 'the volume set in the console is shown')
    await page.click(tid('sound-volume-3'))
    await page.waitForSelector(tid('sounds-savebar'))
    await page.click(tid('sounds-save'))
    await page.waitForSelector(tid('sounds-savebar'), { state: 'detached' })
    await page.click(tid('confirm-bel-on'))
    await page.waitForFunction(() => window.__qimsSim.saved.get('BELBEP') === '1')
    await page.selectOption(tid('confirm-mode'), 'computer')
    await settle(page)
  })

  await step('fixes: Lab - the ">" trigger mode query runs on its own and reports what came back', async () => {
    await openTab(page, 'lab')
    assert.match(await page.innerText(tid('lab-row-triggerQuery')), /Experimental/)
    const t = Date.now()
    await page.click(tid('lab-probe-triggerQuery'))
    await waitLab(page, 'triggerQuery', 'Done')
    assert.deepEqual(await S.since(page, t), ['PAP>!', 'BEPLVL?!'], 'the query alone, then a check that commands still work')
    assert.match(await text(page, 'lab-summary-triggerQuery'), /Not supported \(ENQ\)/)
  })

  await step('fixes: leaving the page with unsaved changes says so; a reload asks first', async () => {
    await openTab(page, 'sounds')
    await page.click(tid('good-preset-double'))
    await page.waitForSelector(tid('sounds-savebar'))
    await page.click('nav.sidebar a[href="/items"]')
    await page.waitForURL(/\/items/)
    await expectToast(page, /1 unsaved scanner change \(Sounds\): kept until you save or discard it/)
    await page.click('.toast button:has-text("Back to scanner settings")')
    await page.waitForURL(/\/me\/scanner\?tab=sounds/)
    await page.waitForSelector(tid('sounds-savebar'))
    assert.equal(await pressed(page, 'good-preset-double'), true, 'the draft is still there')
    const before = page.beforeUnloads
    await page.reload()
    await waitReady(page)
    assert.equal(page.beforeUnloads, before + 1, 'the browser asked before the reload')
    await settle(page)
    // without changes: no question
    await page.reload()
    await waitReady(page)
    assert.equal(page.beforeUnloads, before + 1)
  })

  await step('fixes: a test value not put back yet shows on every tab, under This device and in the top bar', async () => {
    await openTab(page, 'sounds')
    await page.click(tid('error-test'))
    await page.waitForSelector(`${tid('test-panel')}[data-kind="error"]`)
    await settle(page)
    await expectActive(page, { DFM_EN: '2' })
    await S.run(page, () => window.__qimsSim.setOpt('respond', false)) // the scanner stops answering
    await page.click(tid('test-close'))
    await page.waitForSelector(tid('test-panel'), { state: 'detached' })
    await waitText(page, 'scanner-restore-notice', /may still reject every scan/, 10000)
    assert.equal(await count(page, tid('scanner-header-restore-notice')), 0, 'the Sounds tab shows its own notice')
    for (const t of ['connection', 'codes', 'lab', 'scanning']) {
      await page.click(tid(`tab-${t}`))
      await waitText(page, 'scanner-header-restore-notice', /may still reject every scan/)
      assert.equal(await count(page, tid('scanner-restore-notice')), 0, `${t}: shown once, at the top`)
    }
    await shot(page, '16-restore-notice-header')
    await page.click('nav.sidebar a[href="/me"]')
    await waitText(page, 'device-scanner-restore-notice', /may still reject every scan/)
    assert.match(await page.getAttribute(tid('topbar-scanner'), 'title'), /A test value is not put back yet/)
    await page.locator(tid('device-scanner-restore-notice')).scrollIntoViewIfNeeded()
    await shot(page, '17-restore-notice-device')
    // the scanner answers again: Try again now (or QuickIMS's next try, if that comes first) puts it back
    await S.run(page, () => window.__qimsSim.setOpt('respond', true))
    await page.locator(`${tid('device-scanner-restore-notice')} ${tid('scanner-restore-retry')}`).click({ timeout: 3000 }).catch(() => {})
    await page.waitForSelector(tid('device-scanner-restore-notice'), { state: 'detached', timeout: 15000 })
    await expectActive(page, { DFM_EN: '1' })
    assert.doesNotMatch(await page.getAttribute(tid('topbar-scanner'), 'title'), /not put back/)
  })
  await context.close()
}

// ================================================================================================
;(async () => {
  const browser = await chromium.launch()
  const started = Date.now()
  try {
    const { context, page } = await openPage(browser, { sim: { granted: false } })
    current = page
    let item = null
    await step('setup: sign in, finish the setup, create an item', async () => {
      item = await setup(page)
    })
    if (!item) throw new Error('setup failed')
    const state = await context.storageState()
    console.log(`simulator options: ${JSON.stringify({ latencyMs: 2, ...SIM_OPTS })}; item ${item.code}`)
    await connectSection(page)
    if (want('sounds')) {
      await soundsSection(page)
      await step('scan page: two scans 100 ms apart give two whole BEL patterns, 2 x the pause apart', () => belQueue(page, item))
      await step('scan page: confirmations beep on the scanner, not the computer', () => scanFeedback(page, item))
    }
    if (want('scanning')) await scanningSection(page)
    if (want('codes')) await codesSection(page)
    if (want('photo')) await photoSection(page)
    if (want('attachments')) await attachSection(page, item)
    if (want('lab')) await labSection(page)
    if (want('advanced')) await advancedSection(page)
    if (want('elsewhere')) await elsewhereSection(page, item)
    await context.close()
    if (want('limited')) await limitedSection(browser, state, item)
    if (want('ports')) await portsSection(browser, state)
    if (want('open-error')) await openErrorSection(browser, state)
    if (want('insecure')) await insecureSection()
    if (want('mobile')) await mobileSection(browser, state)
    if (want('unsupported')) await unsupportedSection(browser, state)
    if (want('fixes')) await fixesSection(browser, state)
    if (process.env.VARIANT !== '0' && want('variant')) await variantSection(browser, state, item)
  } catch (e) {
    results.push({ name: 'run', ok: false, error: e })
    console.log(`  FAIL ${e.message}`)
  } finally {
    await browser.close()
    fs.rmSync(TMP, { recursive: true, force: true })
  }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} steps passed in ${Math.round((Date.now() - started) / 1000)} s; page errors: ${errors.length}`)
  for (const e of errors) console.log(`  page error: ${e}`)
  if (failed.length || errors.length) {
    for (const f of failed) console.log(`  failed: ${f.name}`)
    console.log('SCANNER E2E FAILED')
    process.exit(1)
  }
  console.log('SCANNER E2E OK')
})()
