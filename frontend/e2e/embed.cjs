// QuickIMS inside a frame on another origin, against a running QuickIMS that is set up (plain http is enough):
//   BASE=http://127.0.0.1:8000 QUICKIMS_USER=admin PASS=correct-horse-1 FRAME_PORT=8895 SHOTS=/tmp/shots node e2e/embed.cjs
// It serves a page on http://127.0.0.1:FRAME_PORT that frames BASE/?embedded=1 the way Nextcloud's External sites
// app does (an iframe without an allow attribute): another origin, the same site, so the session cookie still
// works in the frame. For the run it adds that origin to "Other sites allowed to embed QuickIMS" (restored at
// the end). Use the address of BASE's host for the page (127.0.0.1 for a server on this machine).
// Covers: the app starts when the browser denies storage (and shows a notice when starting fails anyway);
// embedded mode only inside a frame, "Open in new tab" without ?embedded=1; Copy buttons inside the frame;
// no "Permissions policy violation: serial" console errors when QuickIMS loads in the frame.
// Single sign-on inside Nextcloud on another site needs HTTPS and an identity provider (docs/nextcloud.md).
const http = require('http')
const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const USER = process.env.QUICKIMS_USER || 'admin'
const PASS = process.env.PASS || 'correct-horse-1'
const FRAME_PORT = Number(process.env.FRAME_PORT || 8895)
const FRAME_ORIGIN = `${new URL(BASE).protocol}//${new URL(BASE).hostname}:${FRAME_PORT}`
const SHOTS = process.env.SHOTS || ''
const log = (...a) => console.log('•', ...a)
const fail = (m) => {
  throw new Error(m)
}
const THROW_STORAGE = `Object.defineProperty(window, 'localStorage', { configurable: true, get() {
  throw new DOMException("Failed to read the 'localStorage' property from 'Window': Access is denied for this document.", 'SecurityError') } })`
const THROW_AT_START = `Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get() { throw new Error('fails while starting') } })`
/** fetch() as the signed-in user, with the CSRF token. */
const api = (page, method, url, body) => page.evaluate(async ({ method, url, body }) => {
  const me = await (await fetch('/api/me')).json()
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, json: await r.json().catch(() => null) }
}, { method, url, body })

;(async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><meta charset="utf-8"><title>Frame</title><body style="margin:0">
<iframe id="ifm" title="Inventory" src="${BASE}${req.url === '/' ? '/?embedded=1' : req.url}" style="width:100%;height:100vh;border:0" allowfullscreen></iframe></body>`)
  })
  await new Promise((ok) => server.listen(FRAME_PORT, new URL(FRAME_ORIGIN).hostname, ok))
  const browser = await chromium.launch()
  const shot = async (page, name) => {
    if (!SHOTS) return
    fs.mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(SHOTS, `embed-${name}.png`) })
  }
  const frameOf = (page) => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(BASE))
  const waitFrame = async (page, selector) => {
    for (let i = 0; i < 75; i++) {
      const f = frameOf(page)
      if (f && (await f.locator(selector).count())) return f
      await page.waitForTimeout(200)
    }
    fail(`no QuickIMS frame with ${selector}`)
  }
  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
  const adminPage = await adminCtx.newPage()
  let ctx = adminCtx
  let page = adminPage
  const errors = []
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  let restore = null
  try {
    await page.goto(`${BASE}/login?manual=1`)
    await page.fill('#u', USER)
    await page.fill('#p', PASS)
    await page.click('[data-testid=login-local] button[type=submit]')
    await page.waitForSelector('.topbar')
    const sys = await api(page, 'GET', '/api/admin/system')
    if (sys.status !== 200) fail(`GET /api/admin/system: ${sys.status} (the account must be an administrator)`)
    const before = sys.json.settings.embed_origins.value || ''
    restore = before
    const set = await api(page, 'PUT', '/api/admin/system', { changes: { embed_origins: [before, FRAME_ORIGIN].filter(Boolean).join(', ') } })
    if (set.status !== 200) fail(`could not allow ${FRAME_ORIGIN} to embed QuickIMS: ${set.status}`)

    // ---- embedded mode follows the frame, not ?embedded=1 -------------------------------------------------
    await page.goto(`${BASE}/?embedded=1`)
    await page.waitForSelector('.topbar')
    if (await page.locator('.app.embedded').count()) fail('a top-level tab at /?embedded=1 is in embedded mode')
    if (await page.locator('button[title^="Open in new tab"]').count()) fail('a top-level tab offers "Open in new tab"')
    const consoleLines = []
    page.on('console', (m) => consoleLines.push(m.text()))
    await page.goto(`${FRAME_ORIGIN}/`)
    const fr = await waitFrame(page, '.app.embedded .topbar')
    await page.waitForTimeout(1000)
    // the frame has no allow="serial": every navigator.serial call there is a Permissions Policy violation
    const serialNoise = consoleLines.filter((t) => /Permissions policy violation: serial/i.test(t))
    if (serialNoise.length) fail(`QuickIMS in the frame logs ${serialNoise.length} Web Serial Permissions Policy errors`)
    const tabP = ctx.waitForEvent('page')
    await fr.click('button[title^="Open in new tab"]')
    const tab = await tabP
    if (tab.url().includes('embedded')) fail(`"Open in new tab" kept ?embedded=1: ${tab.url()}`)
    await tab.close()
    log('embedded mode only inside the frame; "Open in new tab" drops ?embedded=1; no Web Serial policy errors')

    // ---- Copy inside the frame (no allow="clipboard-write" on the iframe) -------------------------------------
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: FRAME_ORIGIN })
    const boot = (await api(fr, 'GET', '/api/bootstrap')).json
    const item = (await api(fr, 'POST', '/api/items', { item_type_id: boot.item_types[0].id, attributes: { serial: `SN-EMBED-${Date.now()}` } })).json
    await fr.evaluate((id) => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(`/items/${id}`), item.id)
    await fr.waitForSelector('button[title="Copy code"]')
    const allowed = await fr.evaluate(() => (document.permissionsPolicy || document.featurePolicy)?.allowsFeature('clipboard-write'))
    await fr.click('button[title="Copy code"]')
    await fr.waitForSelector('.toast')
    const toasts = await fr.locator('.toast').allInnerTexts()
    const clip = await page.evaluate(() => navigator.clipboard.readText())
    if (!toasts.some((t) => t.includes('Copied')) || clip !== item.code) fail(`copy in the frame: ${JSON.stringify({ allowed, toasts, clip, code: item.code })}`)
    await shot(page, 'copy')
    log(`Copy code in the frame works (Clipboard API allowed there: ${allowed})`)

    // ---- storage denied (a browser that blocks QuickIMS's site data, e.g. inside a frame) --------------------
    ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(THROW_STORAGE)
    page = await ctx.newPage()
    page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
    await page.goto(`${BASE}/login?manual=1`)
    await page.waitForSelector('[data-testid=login-local]', { timeout: 15000 })
    if (errors.length) fail(`page errors with storage denied: ${errors.join(' | ')}`)
    log('the app starts when the browser denies storage')
    await ctx.close()

    // ---- starting fails anyway: a notice instead of a blank page ---------------------------------------------
    ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })
    await ctx.addInitScript(THROW_AT_START)
    page = await ctx.newPage()
    await page.goto(`${BASE}/login?manual=1`)
    await page.waitForSelector('[data-testid=boot-failed]', { timeout: 15000 })
    await page.goto(`${FRAME_ORIGIN}/login?manual=1`)
    const nf = await waitFrame(page, '[data-testid=boot-failed] a')
    const href = await nf.locator('[data-testid=boot-failed] a').getAttribute('href')
    if (!href.startsWith(BASE) || href.includes('embedded')) fail(`boot notice link in the frame: ${href}`)
    await shot(page, 'boot-failed')
    log('a start that fails shows a notice (in a frame: a link to QuickIMS in its own tab)')
  } finally {
    if (restore !== null) {
      await adminPage.goto(`${BASE}/`)
      const back = await api(adminPage, 'PUT', '/api/admin/system', { changes: { embed_origins: restore } })
      if (back.status !== 200) console.log(`! could not restore "Other sites allowed to embed QuickIMS" (${back.status}): ${restore}`)
    }
    await browser.close()
    server.close()
  }
  log('EMBED OK')
})().catch((e) => {
  console.error('FAILED:', e.message)
  process.exit(1)
})
