// End-to-end smoke test against a running QuickIMS (fresh data directory).
//   BASE=http://127.0.0.1:8000 TOKEN=<setup token> SHOTS=/tmp/shots QR_VIDEO=<y4m dir> node e2e/smoke.cjs
// Covers: First Setup wizard, locations, items, a keyboard-mode scanner typing with a
// Ukrainian layout active, tracking numbers in the Ship workflow, the offline queue, Free
// mode, and (with QR_VIDEO) camera scanning with Chromium's fake camera.
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const BASE = process.env.BASE || 'http://127.0.0.1:8000'
const TOKEN = process.env.TOKEN
const SHOTS = process.env.SHOTS || ''
const QR_DIR = process.env.QR_VIDEO || ''
const log = (...a) => console.log('•', ...a)
const fail = (m) => {
  throw new Error(m)
}

// Ukrainian (ЙЦУКЕН) characters for each physical key - what the browser reports while that
// layout is active and a US-programmed scanner "types".
const UK = {
  KeyQ: 'й', KeyW: 'ц', KeyE: 'у', KeyR: 'к', KeyT: 'е', KeyY: 'н', KeyU: 'г', KeyI: 'ш', KeyO: 'щ', KeyP: 'з',
  KeyA: 'ф', KeyS: 'і', KeyD: 'в', KeyF: 'а', KeyG: 'п', KeyH: 'р', KeyJ: 'о', KeyK: 'л', KeyL: 'д',
  KeyZ: 'я', KeyX: 'ч', KeyC: 'с', KeyV: 'м', KeyB: 'и', KeyN: 'т', KeyM: 'ь', Minus: '-', Period: 'ю',
}
function keyFor(ch) {
  if (/[0-9]/.test(ch)) return { code: `Digit${ch}`, key: ch, shift: false, vk: ch.charCodeAt(0) }
  if (/[A-Za-z]/.test(ch)) {
    const code = `Key${ch.toUpperCase()}`
    const uk = UK[code]
    const upper = ch === ch.toUpperCase()
    return { code, key: upper ? uk.toUpperCase() : uk, shift: upper, vk: ch.toUpperCase().charCodeAt(0) }
  }
  if (ch === '-') return { code: 'Minus', key: '-', shift: false, vk: 189 }
  if (ch === '.') return { code: 'Period', key: 'ю', shift: false, vk: 190 }
  fail(`no key for ${ch}`)
}
/** Type like a HID scanner (fast, ends with Enter) while a Ukrainian keyboard layout is active. */
async function scannerType(page, text) {
  const cdp = await page.context().newCDPSession(page)
  for (const ch of text) {
    const k = keyFor(ch)
    const modifiers = k.shift ? 8 : 0
    if (k.shift) await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: 8 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k.key, code: k.code, text: k.key, unmodifiedText: k.key, windowsVirtualKeyCode: k.vk, modifiers })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers })
    if (k.shift) await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 })
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await cdp.detach()
}
async function shot(page, name) {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false })
}
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json().catch(() => null) }
  }, { method, url, body })
}

;(async () => {
  if (!TOKEN) fail('TOKEN (setup token) is required')
  const browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => m.type() === 'error' && !/401|ERR_INTERNET_DISCONNECTED/.test(m.text()) && errors.push(m.text()))

  // ---- First Setup -------------------------------------------------------------------
  await page.goto(BASE + '/')
  await page.waitForURL(/\/setup/)
  log('setup wizard shown')
  await page.fill('input.mono', TOKEN)
  const pw = page.locator('input[type=password]')
  await pw.nth(0).fill('correct-horse-1')
  await pw.nth(1).fill('correct-horse-1')
  await shot(page, '01-setup-admin')
  await page.click('button:has-text("Create and continue")')
  await page.waitForSelector('text=Addresses')
  // Opened at http://<ip>:<port>: the wizard proposes no QuickIMS address and says why (an https:// name)
  const address = page.locator('[data-testid=setup-public-url]')
  if (!(await address.inputValue())) {
    if (!(await page.locator('[data-testid=setup-opened-at]').count())) fail('no notice about the http:// or IP address')
    await address.fill(BASE)
    if (/^http:/.test(BASE) && !(await page.locator('[data-testid=setup-url-not-https-name]').count())) fail('no warning for an http:// address')
  }
  await page.fill('input[placeholder="https://cloud.example.com"]', 'https://cloud.example.com')
  await page.click('button:has-text("Save and continue")')
  await page.waitForSelector('text=Sign-in with Nextcloud')
  await shot(page, '02-setup-sso')
  await page.selectOption('select', 'none')
  await page.click('button:has-text("Save and continue")')
  await page.waitForSelector('text=Bixolon label printer')
  await page.click('button:has-text("Skip")')
  await page.click('button:has-text("Start using QuickIMS")')
  await page.waitForURL(BASE + '/')
  await page.waitForSelector('text=Workflows')
  log('setup completed, home page loaded')
  const csp = (await page.request.get(BASE + '/api/auth/config')).headers()['content-security-policy']
  if (!csp.includes('frame-ancestors \'self\' https://cloud.example.com')) fail('frame-ancestors not set: ' + csp)
  log('frame-ancestors allows Nextcloud')
  await shot(page, '03-home')

  // ---- Locations & items via the UI -------------------------------------------------------
  await page.goto(BASE + '/locations')
  await page.click('button:has-text("New")')
  await page.fill('.modal input[autofocus], .modal input >> nth=0', 'Main warehouse')
  await page.selectOption('.modal select', { label: 'Site' })
  await page.click('.modal button:has-text("Save")')
  await page.waitForURL(/\/locations\/\d+/)
  await page.click('button:has-text("Sub-location")')
  await page.locator('.modal input').first().fill('Shelf A')
  await page.selectOption('.modal select', { label: 'Shelf' })
  await page.click('.modal button:has-text("Save")')
  await page.waitForSelector('h1:has-text("Shelf A")')
  const shelfCode = (await page.locator('.code-tag').first().innerText()).trim()
  const shelfUrl = page.url()
  log('created Main warehouse / Shelf A', shelfCode)

  await page.click('a:has-text("Item here")')
  await page.waitForURL(/\/items\/new/)
  await page.selectOption('form select >> nth=0', { label: 'Device' })
  await page.fill('#f-manufacturer', 'Ubiquiti')
  await page.fill('#f-model', 'U6-Lite')
  await page.fill('#f-serial', 'SN-E2E-0001')
  await shot(page, '04-item-form')
  await page.click('button:has-text("Create")')
  await page.waitForURL(/\/items\/\d+$/)
  await page.waitForSelector('h1:has-text("Ubiquiti U6-Lite")')
  const itemCode = (await page.locator('.code-tag').first().innerText()).trim()
  const itemUrl = page.url()
  log('created item', itemCode)
  await shot(page, '05-item-detail')

  // ---- HID scanner with a Ukrainian keyboard layout --------------------------------------
  await page.goto(BASE + '/scan')
  await page.waitForSelector('h1:has-text("Scan")')
  await page.click('h1') // focus the page, not a text field
  await scannerType(page, itemCode)
  await page.waitForSelector(`.card .title:has-text("Ubiquiti U6-Lite")`, { timeout: 5000 })
  log('global keyboard-mode scan with Ukrainian layout found the item')
  await page.click('input[placeholder^="Scan with the scanner"]')
  await scannerType(page, 'SN-E2E-0001')
  await page.waitForSelector('text=matched serial', { timeout: 5000 })
  log('scan into a text field (Ukrainian layout) found the item by serial')
  await shot(page, '06-scan-results')

  // ---- Ship workflow with a UPS tracking number -------------------------------------------
  await page.goto(BASE + '/workflows')
  await page.click('.tile:has-text("Ship")')
  await page.waitForSelector('text=Start scanning items')
  await page.click('h1')
  await scannerType(page, '1Z5R89390357567127')
  await page.waitForSelector('.chip:has-text("UPS")', { timeout: 5000 })
  log('tracking barcode recognised as UPS')
  await page.click('button:has-text("Start scanning items")')
  await page.click('h1')
  await scannerType(page, itemCode)
  await page.waitForSelector('.result-row .state.ok', { timeout: 8000 })
  await shot(page, '07-ship-workflow')
  const res = await api(page, 'GET', `/api/lookup?code=1Z5R89390357567127`)
  if (res.json.matches[0]?.item?.status?.name !== 'Shipped') fail('item not shipped: ' + JSON.stringify(res.json))
  log('item shipped; scanning the tracking number finds it')

  // ---- Offline queue -------------------------------------------------------------------------
  const second = await api(page, 'POST', '/api/items', { item_type_id: 1, attributes: { manufacturer: 'Cisco', model: 'C9200', serial: 'SN-E2E-0002' } })
  const item2 = second.json.code
  await page.goto(BASE + '/workflows')
  await page.click('.tile:has-text("Move")')
  await page.waitForSelector('text=Destination')
  await page.waitForTimeout(800) // the app refreshed this device's code index on load
  await context.setOffline(true)
  log('browser offline')
  await page.click('h1')
  await scannerType(page, shelfCode)
  await page.waitForSelector(`button:has-text("Shelf A")`, { timeout: 5000 })
  await page.click('h1')
  await scannerType(page, item2)
  await page.waitForSelector('.result-row .state.wait', { timeout: 8000 })
  await shot(page, '08-offline-queued')
  log('move queued while offline')
  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.waitForSelector('.result-row .state.ok', { timeout: 20000 })
  const moved = await api(page, 'GET', `/api/items/${second.json.id}`)
  if (moved.json.location?.name !== 'Shelf A') fail('offline move not applied: ' + JSON.stringify(moved.json.location))
  log('queue sent after reconnect; item is on Shelf A')

  // ---- Free mode ------------------------------------------------------------------------------
  await page.goto(BASE + '/count')
  await page.click('h1')
  await scannerType(page, item2)
  await page.waitForTimeout(400)
  await scannerType(page, item2)
  await page.waitForTimeout(400)
  await scannerType(page, 'UNKNOWN-777')
  await page.waitForSelector('.chip.err:has-text("NEW")', { timeout: 5000 })
  const count = await page.locator('.counter-badge').first().innerText()
  if (!(await page.locator('.counter-badge', { hasText: '2' }).count())) fail('free mode did not count repeated scans, first badge=' + count)
  log('free mode counts repeated scans and flags unknown codes')
  await shot(page, '09-free-mode')

  // ---- dark theme & mobile ----------------------------------------------------------------------
  await page.goto(itemUrl)
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForSelector('h1')
  await shot(page, '10-item-dark')
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'light', storageState: await context.storageState() })
  const m = await mobile.newPage()
  await m.goto(shelfUrl)
  await m.waitForSelector('h1:has-text("Shelf A")')
  await shot(m, '11-mobile-location')
  await m.goto(BASE + '/')
  await m.waitForSelector('h2:has-text("Workflows")')
  await shot(m, '12-mobile-home')
  await mobile.close()

  // ---- camera with Chromium's fake device ---------------------------------------------------------
  if (QR_DIR) {
    const png = path.join(QR_DIR, 'qr.png')
    const y4m = path.join(QR_DIR, 'qr.y4m')
    execFileSync(process.env.PYTHON || 'python3', ['-c', `import segno,sys; segno.make_qr(sys.argv[1], error='m').save(sys.argv[2], scale=12, border=6)`, itemCode, png])
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', png, '-vf', 'scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2:white', '-t', '2', '-pix_fmt', 'yuv420p', y4m])
    const cam = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`] })
    const cctx = await cam.newContext({ storageState: await context.storageState(), permissions: ['camera'] })
    const cp = await cctx.newPage()
    cp.on('pageerror', (e) => errors.push('camera page: ' + e.message))
    await cp.goto(BASE + '/scan')
    await cp.click('button:has-text("Camera")')
    await cp.waitForSelector('.card .title:has-text("Ubiquiti U6-Lite")', { timeout: 20000 })
    const engine = await cp.locator('.cam-msg').innerText()
    log('camera scan decoded the QR label:', engine.replace(/\s+/g, ' '))
    await shot(cp, '13-camera-scan')
    await cam.close()
  }

  await browser.close()
  if (errors.length) {
    console.log('Browser errors:\n  ' + errors.join('\n  '))
    process.exit(1)
  }
  log('ALL GOOD')
})().catch((e) => {
  console.error('E2E FAILED:', e.message)
  process.exit(1)
})
