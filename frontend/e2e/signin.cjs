// Sign-in and First Setup paths that must never be a dead end, against a running QuickIMS with a fresh data
// directory (it runs First Setup itself), opened at a plain http:// address:
//   BASE=http://127.0.0.1:8000 TOKEN=<setup token> SHOTS=/tmp/shots node e2e/signin.cjs
// Covers: an administrator that already exists when the wizard creates one -> sign-in form -> back to the
// wizard; no http://<ip> address proposed as the QuickIMS address; "groups" kept in Scopes; Sign out with
// "Sign in automatically" on stays signed out and shows the local form; the "Sign in with a local account"
// button during automatic sign-in; /login while signed in; scanned http:// codes encoded in the address.
// Single sign-on points to an unreachable provider (nothing listens on 127.0.0.1:9), which is enough here.
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')

const BASE = (process.env.BASE || 'http://127.0.0.1:8000').replace(/\/+$/, '')
const TOKEN = process.env.TOKEN
const SHOTS = process.env.SHOTS || ''
const USER = 'admin'
const PASS = 'correct-horse-1'
const log = (...a) => console.log('•', ...a)
const fail = (m) => {
  throw new Error(m)
}
const testid = (page, id) => page.locator(`[data-testid=${id}]`)

;(async () => {
  if (!TOKEN) fail('TOKEN (setup token) is required')
  const browser = await chromium.launch()
  const newPage = async () => (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 })).newPage()
  const shot = async (page, name) => {
    if (!SHOTS) return
    fs.mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(SHOTS, `signin-${name}.png`) })
  }
  const page = await newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  const ssoStarts = []
  page.on('request', (r) => new URL(r.url()).pathname === '/auth/login' && ssoStarts.push(r.url()))

  // ---- First Setup: the administrator already exists -------------------------------------------------
  await page.goto(BASE + '/setup')
  await page.waitForSelector('text=Create the administrator')
  // made elsewhere meanwhile (another device, or a first attempt that failed after storing the account); not with
  // this browser's cookies, so this browser is not signed in
  const made = await fetch(BASE + '/api/setup/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN, username: USER, password: PASS }) })
  if (made.status !== 200) fail(`could not create the administrator out of band: ${made.status}`)
  const inputs = page.locator('form.card input')
  await inputs.nth(0).fill(TOKEN)
  await inputs.nth(1).fill('someone-else')
  await inputs.nth(3).fill(PASS)
  await inputs.nth(4).fill(PASS)
  await page.click('button:has-text("Create and continue")')
  await page.waitForURL((u) => u.pathname === '/login' && u.searchParams.get('next') === '/setup', { timeout: 10000 })
    .catch(() => fail(`"An administrator already exists" did not lead to sign-in: ${page.url()}`))
  await page.fill('#u', USER)
  await page.fill('#p', PASS)
  await page.click('[data-testid=login-local] button[type=submit]')
  await page.waitForSelector('h2:text-is("Addresses")', { timeout: 10000 })
  log('administrator made elsewhere: sign-in form, then back to the wizard')

  const address = testid(page, 'setup-public-url')
  if (new URL(BASE).protocol === 'http:') {
    if (await address.inputValue()) fail(`the wizard proposed ${await address.inputValue()} as the QuickIMS address`)
    if (!(await testid(page, 'setup-opened-at').isVisible())) fail('no note about the http:// address')
    await address.fill(BASE)
    if (!(await testid(page, 'setup-url-not-https-name').isVisible())) fail('no warning for an http:// address')
    log('http:// address: not proposed, warned about')
  }
  await page.fill('input[placeholder="https://cloud.example.com"]', 'https://cloud.example.net')
  await shot(page, '1-addresses')
  await page.click('button:has-text("Save and continue")')
  await page.waitForSelector('text=Sign-in with Nextcloud')
  const scopes = page.locator('.field:has(label:text-is("Scopes")) input')
  if (!(await scopes.inputValue()).split(' ').includes('groups')) fail(`Scopes without "groups": ${await scopes.inputValue()}`)
  await page.locator('.field:has(label:text-is("Client ID")) input').fill('quickims')
  await page.locator('.field:has(label:text-is("Discovery URL")) input').fill('http://127.0.0.1:9/.well-known/openid-configuration')
  if (!(await page.locator('label.check:has-text("Sign in automatically") input').isChecked())) fail('"Sign in automatically" is not the default')
  await page.click('button:has-text("Save and continue")')
  await page.waitForSelector('text=Bixolon label printer')
  await page.click('button:has-text("Skip")')
  await page.click('button:has-text("Start using QuickIMS")')
  await page.waitForURL(BASE + '/')
  const sys = await page.evaluate(() => fetch('/api/admin/system').then((r) => r.json()))
  if (!sys.settings.oidc_scopes.value.split(' ').includes('groups')) fail(`saved scopes: ${sys.settings.oidc_scopes.value}`)
  log('setup done with single sign-on and "Sign in automatically"; Scopes kept "groups"')

  // ---- Sign out does not sign in again ---------------------------------------------------------------
  ssoStarts.length = 0
  await page.locator('a:has-text("Sign out")').first().click()
  await page.waitForSelector('[data-testid=login-signed-out]')
  await page.waitForTimeout(2500)
  if (ssoStarts.length) fail(`Sign out started single sign-on: ${ssoStarts}`)
  if (!page.url().includes('/login?manual=1')) fail(`after Sign out: ${page.url()}`)
  if (!(await testid(page, 'login-local').isVisible())) fail('no local form after Sign out')
  if ((await page.request.get(BASE + '/api/me')).status() !== 401) fail('still signed in after Sign out')
  await shot(page, '2-signed-out')
  await page.reload()
  await page.waitForTimeout(2500)
  if (ssoStarts.length || !page.url().includes('/login')) fail(`reload after Sign out started single sign-on: ${page.url()}`)
  log('Sign out: signed out, local form, no automatic sign-in (also after a reload)')

  // ---- another browser: the local account during automatic sign-in -----------------------------------
  const other = await newPage()
  await other.goto(BASE + '/items')
  await other.waitForSelector('[data-testid=login-use-local]', { timeout: 5000 })
  await shot(other, '3-automatic')
  await other.click('[data-testid=login-use-local]')
  await other.fill('#u', USER)
  await other.fill('#p', PASS)
  await other.click('[data-testid=login-local] button[type=submit]')
  await other.waitForURL(BASE + '/items', { timeout: 10000 }).catch(() => fail(`local sign-in during automatic sign-in: ${other.url()}`))
  log('"Sign in with a local account" during automatic sign-in works')

  // ---- /login while signed in; a scanned http:// code in the address -------------------------------------
  await other.goto(BASE + '/login?manual=1&next=%2Flocations')
  await other.waitForURL(BASE + '/locations', { timeout: 10000 }).catch(() => fail(`/login while signed in stayed at ${other.url()}`))
  await other.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'scan', query: { code: 'http://example.com/device/42' } }))
  await other.waitForURL(/\/scan\?/)
  if (other.url().includes('=http://')) fail(`raw http:// in the address (Nginx Proxy Manager "Block Common Exploits" answers 403): ${other.url()}`)
  log('/login while signed in goes on; scanned http:// codes are encoded in the address')

  if (errors.length) fail('JavaScript errors:\n' + errors.join('\n'))
  await browser.close()
  log('SIGN-IN OK')
})().catch((e) => {
  console.error('FAILED:', e.message)
  process.exit(1)
})
