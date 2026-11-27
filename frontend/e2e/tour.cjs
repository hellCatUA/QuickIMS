// (A 502 from label printing is expected: the tour configures an unreachable printer.)
// Visits every screen of an already set-up QuickIMS, runs the Receive / Audit / Consume workflows
// and the CSV import, and fails on any JavaScript error.
//   BASE=http://127.0.0.1:8000 USER=admin PASS=… SHOTS=/tmp/shots node e2e/tour.cjs
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')

const BASE = process.env.BASE || 'http://127.0.0.1:8000'
const SHOTS = process.env.SHOTS || ''
const log = (...a) => console.log('•', ...a)

;(async () => {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && !/401|ERR_INTERNET|502/.test(m.text()) && errors.push(`${page.url()}: ${m.text()}`))
  const shot = async (name) => {
    if (!SHOTS) return
    fs.mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: path.join(SHOTS, `tour-${name}.png`) })
  }

  await page.goto(BASE + '/login')
  await page.fill('#u', process.env.USER || 'admin')
  await page.fill('#p', process.env.PASS || 'correct-horse-1')
  await page.click('button[type=submit]')
  await page.waitForURL(BASE + '/')
  log('signed in')

  for (const [route, text] of [
    ['/items', 'Items'], ['/locations', 'Locations'], ['/workflows', 'Workflows'], ['/labels', 'Pre-printed QR labels'],
    ['/activity', 'Activity'], ['/queue', 'Sync'], ['/me', 'This device'], ['/count', 'Free mode'],
    ['/settings/system', 'Addresses'], ['/settings/statuses', 'lifecycle'], ['/settings/categories', 'Categories'],
    ['/settings/item-types', 'item type'], ['/settings/location-types', 'Kinds of places'], ['/settings/workflows', 'Workflows are'],
    ['/settings/labels', 'millimetres'], ['/settings/printers', 'Network label printers'], ['/settings/users', 'People appear'],
    ['/settings/import', 'Import items'], ['/settings/backup', 'Backup'],
  ]) {
    await page.goto(BASE + route)
    await page.waitForSelector(`text=${text}`, { timeout: 8000 })
  }
  log('all pages render')

  // item type editor with fields and product barcode
  await page.goto(BASE + '/settings/item-types')
  await page.click('.list-item:has-text("Device") button >> nth=0')
  await page.waitForSelector('text=Product barcodes')
  await page.fill('input[placeholder="Scan or type the product barcode"]', '0036000291452')
  await page.click('.modal button:text-is("Add")')
  await page.waitForSelector('.chip:has-text("0036000291452")')
  await shot('item-type-editor')
  await page.click('.modal-foot button:has-text("Close")')
  log('item type editor + product barcode')

  // workflow editor
  await page.goto(BASE + '/settings/workflows')
  await page.click('.list-item:has-text("RMA") button >> nth=0')
  await page.waitForSelector('text=Questions')
  await shot('workflow-editor')
  await page.click('.modal-foot button:has-text("Save")')
  await page.waitForSelector('text=Workflow saved')
  log('workflow editor saves')

  // label template editor live preview
  await page.goto(BASE + '/settings/labels')
  await page.click('.list-item:has-text("Item 50x25") button >> nth=1')
  await page.waitForSelector('.label-preview img', { timeout: 8000 })
  await shot('label-editor')
  await page.click('.modal-foot button:has-text("Close")')
  log('label editor preview')

  // printer with an unreachable address: check reports it
  await page.goto(BASE + '/settings/printers')
  await page.click('button:has-text("Printer")')
  await page.fill('.modal input.mono', '127.0.0.1')
  await page.locator('.modal input[type=number]').first().fill('9')
  await page.click('.modal-foot button:has-text("Save")')
  await page.waitForSelector('text=Printer saved')
  await page.click('.modal-foot button:has-text("Close")')
  await page.click('.list-item button:has-text("Check")')
  await page.waitForSelector('.toast.err')
  log('printer check reports an unreachable printer')

  // Receive workflow: scan a location, then save an item
  const shelf = await page.evaluate(async () => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch('/api/locations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: JSON.stringify({ name: 'Inbound shelf', location_type_id: 4 }) })
    return r.json()
  })
  await page.goto(BASE + '/workflows')
  await page.click('.tile:has-text("Receive")')
  await page.waitForSelector('text=Start receiving')
  await page.click('button:has-text("Scan the location label or choose")')
  await page.fill('.modal input', 'Inbound')
  await page.click('.modal .list-item:has-text("Inbound shelf")')
  await page.selectOption('.card select >> nth=0', { label: 'Device' })
  await page.click('button:has-text("Start receiving")')
  await page.fill('#f-manufacturer', 'Zebra')
  await page.fill('#f-model', 'TC52')
  await page.fill('#f-serial', 'SN-TOUR-1')
  await page.click('button:has-text("Save item")')
  await page.waitForSelector('.result-row .state.ok', { timeout: 10000 })
  await shot('receive')
  log('receive workflow created an item at', shelf.code)

  // Audit the shelf: scan the received item via the input
  await page.goto(BASE + '/workflows')
  await page.click('.tile:has-text("Audit")')
  await page.click('button:has-text("Scan the shelf / box label or choose")')
  await page.fill('.modal input', 'Inbound')
  await page.click('.modal .list-item:has-text("Inbound shelf")')
  await page.waitForSelector('text=Expected here')
  await page.fill('input[placeholder="Scan everything you find here"]', 'SN-TOUR-1')
  await page.press('input[placeholder="Scan everything you find here"]', 'Enter')
  await page.waitForSelector('.chip.ok:has-text("1 / 1 found")', { timeout: 8000 })
  await page.click('button:has-text("Finish audit")')
  await page.waitForSelector('text=Audit: 1 found, 0 missing', { timeout: 8000 })
  await shot('audit')
  log('audit finished: 1 found, 0 missing')

  // Consumables: receive 10 by API, consume 3 in the workflow
  const cons = await page.evaluate(async (shelfId) => {
    const me = await (await fetch('/api/me')).json()
    const r = await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf_token }, body: JSON.stringify({ item_type_id: 2, quantity: 10, location_id: shelfId, attributes: { part_number: 'CAT6-TOUR' } }) })
    return r.json()
  }, shelf.id)
  await page.goto(BASE + '/workflows')
  await page.click('.tile:has-text("Consume")')
  await page.fill('input[placeholder="Scan the item label or product barcode"]', cons.code)
  await page.press('input[placeholder="Scan the item label or product barcode"]', 'Enter')
  await page.fill('.modal input[type=number]', '3')
  await page.click('.modal-foot button:has-text("Take out")')
  await page.waitForSelector('.result-row .state.ok', { timeout: 8000 })
  const after = await page.evaluate(async (id) => (await (await fetch(`/api/items/${id}`)).json()).quantity, cons.id)
  if (after !== 7) throw new Error(`expected 7 left, got ${after}`)
  log('consume workflow: 10 - 3 = 7')

  // Import a small CSV
  await page.goto(BASE + '/settings/import')
  const csv = path.join(require('os').tmpdir(), 'qims-tour.csv')
  fs.writeFileSync(csv, 'Name;Type;Status;Location;Serial number\nImported AP;Device;Received;Site X / Shelf 9;SN-IMP-TOUR\n')
  await page.setInputFiles('input[type=file]', csv)
  await page.waitForSelector('text=column mapping')
  await page.click('button:has-text("Test import")')
  await page.waitForSelector('text=Test: would create')
  await page.click('button:text-is("Import")')
  await page.waitForSelector('text=Imported: 1 new')
  await shot('import')
  log('CSV import')

  // Items list with filters and bulk selection
  await page.goto(BASE + '/items?q=sn-')
  await page.waitForSelector('table tbody tr')
  await page.click('table thead input[type=checkbox]')
  await page.waitForSelector('.selbar')
  await shot('items-bulk')
  log('items list + bulk bar')

  await browser.close()
  if (errors.length) {
    console.log('JavaScript errors:\n  ' + errors.join('\n  '))
    process.exit(1)
  }
  log('TOUR OK')
})().catch((e) => {
  console.error('TOUR FAILED:', e.message)
  process.exit(1)
})
