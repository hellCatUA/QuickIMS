// QuickIMS behind a reverse proxy while QuickIMS itself is down (an update, a restart): the proxy
// answers with its own 502/503/504 page. The app must treat that like "offline" - scans are looked up
// on this device and queued, then sent once QuickIMS is back; a reload opens the saved app - while
// QuickIMS's own errors (a printer 502 with a JSON detail) stay normal errors. Error pages without a
// JSON detail get readable messages (HTTP/2 has no status text).
//   BASE=https://inv.test QUICKIMS_USER=admin PASS=correct-horse-1 SHOTS=/tmp/shots node e2e/proxy-down.cjs
// Needs an instance that is set up, and a browser that trusts its certificate (a service worker needs
// a valid one). Without DOWN_CMD the proxy's answers are imitated in the browser. With DOWN_CMD and
// UP_CMD - shell commands that stop and start QuickIMS behind the real proxy - the real proxy answers.
// CHROME_ARGS: extra Chromium arguments, e.g. --host-resolver-rules="MAP inv.test 127.0.0.1".
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const SHOTS = process.env.SHOTS || ''
const DOWN_CMD = process.env.DOWN_CMD || ''
const UP_CMD = process.env.UP_CMD || ''
const REAL = !!(DOWN_CMD && UP_CMD)
const RUN = Date.now().toString(36).toUpperCase()
const NPM_502 = '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>openresty</center>\r\n</body>\r\n</html>\r\n'
const log = (...a) => console.log('•', ...a)
const fail = (m) => {
  throw new Error(m)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, json: await r.json().catch(() => null) }
  }, { method, url, body })
}
/** This device's IndexedDB: does the code index know these codes, how many operations wait. */
function idb(page, codes = []) {
  return page.evaluate((codes) => new Promise((resolve) => {
    const req = indexedDB.open('quickims')
    req.onerror = () => resolve({ indexed: false, queued: -1 })
    req.onsuccess = () => {
      const db = req.result
      try {
        const t = db.transaction(['kv', 'queue'])
        const index = t.objectStore('kv').get('codeindex')
        const count = t.objectStore('queue').count()
        t.oncomplete = () => {
          const all = JSON.stringify(index.result || {})
          resolve({ indexed: codes.every((c) => all.includes(c)), queued: count.result })
          db.close()
        }
      } catch {
        resolve({ indexed: false, queued: -1 })
      }
    }
  }), codes)
}
async function waitFor(what, fn, timeout = 30000) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) fail(`timed out waiting for ${what}`)
    await sleep(300)
  }
}
/** Status of /healthz as the browser gets it (the service worker leaves /healthz alone). */
const health = (page) => page.evaluate(() => fetch('/healthz', { cache: 'no-store' }).then((r) => r.status, () => 0))
/** Text of a leaf element that is nothing but a status code - what the app used to show. */
const bareNumbers = (page) => page.evaluate(() => [...document.querySelectorAll('body *')]
  .filter((e) => !e.children.length && /^\s*\d{3}\s*$/.test(e.textContent) && e.offsetParent !== null).map((e) => e.textContent.trim()))
async function shot(page, name) {
  if (!SHOTS) return
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS, `proxy-down-${name}.png`) })
}

;(async () => {
  const args = (process.env.CHROME_ARGS || '').match(/(?:[^\s"]+|"[^"]*")+/g)?.map((a) => a.replace(/"/g, '')) || []
  const browser = await chromium.launch({ args })
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))

  // ---- signed in, with a shelf and two items this device knows ------------------------------
  await page.goto(BASE + '/login?manual=1')
  await page.fill('#u', USER)
  await page.fill('#p', PASS)
  await page.click('form button[type=submit]')
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 })
  const shelf = await api(page, 'POST', '/api/locations', { name: `Proxy shelf ${RUN}` })
  if (shelf.status !== 200) fail('could not create the shelf: ' + JSON.stringify(shelf))
  const items = []
  for (const n of [1, 2]) {
    const r = await api(page, 'POST', '/api/items', { item_type_id: 1, attributes: { manufacturer: 'Proxy', model: `Down ${n}`, serial: `SN-PROXY-${RUN}-${n}` } })
    if (r.status !== 200) fail('could not create an item: ' + JSON.stringify(r))
    items.push(r.json)
  }
  const wf = (await api(page, 'GET', '/api/workflows')).json.find((w) => w.kind === 'move' && w.is_active !== false)
  if (!wf) fail('no Move workflow')
  await page.goto(BASE + `/workflows/${wf.id}`)
  await waitFor('the service worker', () => page.evaluate(() => !!navigator.serviceWorker?.controller), 20000)
  await page.reload()
  await waitFor('the code index', async () => (await idb(page, [shelf.json.code, ...items.map((i) => i.code)])).indexed, 20000)
  await page.waitForSelector('text=Destination')
  await page.fill('input[placeholder^="Scan the destination"]', shelf.json.code)
  await page.keyboard.press('Enter')
  await page.waitForSelector(`button:has-text("Proxy shelf ${RUN}")`, { timeout: 8000 })
  log('Move workflow open, destination set, service worker in control, codes on this device')

  // ---- QuickIMS goes down; the proxy answers 502 ------------------------------------------------
  let imitated = 0
  const proxyDown = async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.pathname.startsWith('/api/') || u.pathname === '/healthz' || req.resourceType() === 'document') {
      imitated++
      return route.fulfill({ status: 502, contentType: 'text/html', body: NPM_502 })
    }
    return route.continue()
  }
  if (REAL) execSync(DOWN_CMD, { stdio: 'inherit' })
  else await context.route('**/*', proxyDown)
  const down = await health(page)
  if (down < 500) fail('QuickIMS still answers: ' + down)
  log(REAL ? `QuickIMS stopped, the proxy answers ${down}` : `proxy answers imitated: ${down} text/html`)

  for (const it of items) {
    await page.fill('input[placeholder="Scan what goes there"]', it.code)
    await page.keyboard.press('Enter')
    await sleep(400)
  }
  await waitFor('two queued rows', async () => (await page.locator('.result-row .state.wait').count()) === 2, 20000)
  const queuedText = await page.locator('.result-row').first().innerText()
  if (!queuedText.includes('Saved on this device - will be sent when online')) fail('row text: ' + queuedText)
  const q = await idb(page)
  if (q.queued !== 2) fail(`IndexedDB queue holds ${q.queued} operations, not 2`)
  if (!(await page.locator('a[title="Offline"]').count())) fail('no Offline indicator')
  const bare = await bareNumbers(page)
  if (bare.length) fail('bare status numbers on screen: ' + bare.join(', '))
  await shot(page, '1-queued')
  log('both scans looked up on this device and queued; Offline shown; no bare "502"')

  // ---- a reload while QuickIMS is down opens the saved app ---------------------------------------
  const before = imitated
  const resp = await page.reload()
  await page.waitForSelector('text=Offline - showing saved data', { timeout: 15000 })
  const title = await page.title()
  if (/502|Bad Gateway/i.test(title + (await page.locator('body').innerText()))) fail('the proxy error page is shown')
  if (!resp?.fromServiceWorker()) fail('the reload was not answered by the service worker')
  if (!REAL && imitated === before) log('note: the browser did not route the service worker\'s own fetch; the real proxy run covers that')
  await shot(page, '2-reload-saved-app')
  log(`reload answered by the service worker with the saved app (status ${resp.status()}), "Offline - showing saved data"`)

  // ---- QuickIMS is back: the queue is sent without a reload --------------------------------------
  if (REAL) {
    execSync(UP_CMD, { stdio: 'inherit' })
    await waitFor('QuickIMS behind the proxy', async () => (await health(page)) === 200, 60000)
  } else {
    await context.unroute('**/*', proxyDown)
  }
  await waitFor('the queue to be sent', async () => (await idb(page)).queued === 0, 60000)
  for (const it of items) {
    const r = await api(page, 'GET', `/api/items/${it.id}`)
    if (r.json?.location?.name !== `Proxy shelf ${RUN}`) fail(`${it.code} not moved: ` + JSON.stringify(r.json?.location))
  }
  await waitFor('Online again', async () => !(await page.locator('a[title="Offline"]').count()), 30000)
  log('QuickIMS back: both moves applied from the queue, Online again')

  // ---- QuickIMS's own errors stay errors; other error pages get readable messages ----------------
  const cases = [
    { status: 502, json: { detail: 'Could not reach printer Front desk at 10.0.0.9:9100' }, mark: true, expect: 'Could not reach printer Front desk at 10.0.0.9:9100', offline: false },
    { status: 502, html: NPM_502, expect: 'Offline - the item list needs a connection. Scanning still works.', offline: true },
    { status: 504, html: '<html><head><title>504 Gateway Time-out</title></head></html>', expect: 'Offline - the item list needs a connection.', offline: true },
    { status: 500, text: 'Internal Server Error', expect: 'Server error (500). Details are in the server log: docker compose logs quickims', offline: false },
    { status: 403, html: '<html><head><title>403 Forbidden</title></head></html>', expect: 'The reverse proxy blocked this request (403)', offline: false },
    { status: 413, html: '<html><head><title>413 Request Entity Too Large</title></head></html>', expect: 'The file is too large for the server or the reverse proxy (413)', offline: false },
  ]
  for (const c of cases) {
    const handler = (route) => route.fulfill({
      status: c.status,
      headers: c.mark ? { 'x-quickims': 'test' } : {},
      contentType: c.json ? 'application/json' : c.html ? 'text/html' : 'text/plain',
      body: c.json ? JSON.stringify(c.json) : c.html || c.text,
    })
    await context.route('**/api/items?**', handler)
    await page.goto(BASE + '/items')
    await page.waitForSelector(`text=${c.expect}`, { timeout: 10000 })
    const offline = (await page.locator('a[title="Offline"]').count()) > 0
    if (offline !== c.offline) fail(`${c.status} ${c.json ? 'JSON' : 'page'}: Offline shown = ${offline}`)
    const bareNow = await bareNumbers(page)
    if (bareNow.length) fail('bare status numbers on screen: ' + bareNow.join(', '))
    await context.unroute('**/api/items?**', handler)
    if (c.offline) await waitFor('Online again', async () => !(await page.locator('a[title="Offline"]').count()), 45000)
    log(`${c.status} ${c.json ? 'JSON from QuickIMS' : c.html ? 'HTML page' : 'text'} -> "${c.expect}"${c.offline ? ' (offline)' : ''}`)
  }
  await shot(page, '3-messages')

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
