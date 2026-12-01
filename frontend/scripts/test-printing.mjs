// node scripts/test-printing.mjs - printLabels() of src/lib/printing.js against a fake QuickIMS server and a fake
// BIXOLON Web Print SDK (a fetch stub, no network): the request bodies (template_id, fallback_template_id and
// skip_errors only when given; no printer_id for a PDF, so PDFs keep ignoring printer default templates), the labels
// left out of a skip_errors job (/print's "skipped", the X-Skipped-Count / X-Skipped headers of a PDF or Web Print
// SDK job), and /api/labels/printed recording only the labels the SDK printed. No server, no browser.
import assert from 'node:assert/strict'
import { register } from 'node:module'

// Node shims: the app's modules import each other without file extensions (Vite style) and touch window,
// localStorage and URL.createObjectURL.
const HOOKS = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)
const opened = []
globalThis.window = {
  addEventListener() {}, removeEventListener() {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  open: (url) => (opened.push(url), {}),
}
window.self = window
window.top = window
URL.createObjectURL = () => 'blob:pdf'
URL.revokeObjectURL = () => {}

const calls = []
let answer = () => new Response('{}', { status: 404 })
globalThis.fetch = async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : null
  calls.push({ url: String(url), method: init.method, body })
  return answer(String(url), body)
}
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'x-quickims': '1', ...headers } })
const bytes = (headers = {}) => new Response(new Uint8Array([0x1b, 0x40]), { status: 200, headers: { 'content-type': 'application/octet-stream', ...headers } })

const { printLabels } = await import('../src/lib/printing.js')

const tests = []
const test = (name, fn) => tests.push({ name, fn })
const targets = [{ type: 'item', id: 1 }, { type: 'item', id: 2 }]
const srp = { id: 4, name: 'SRP-S300', kind: 'escpos_tcp', dpi: 203, options: {} }
const sdk = { id: 5, name: 'SRP on this computer', kind: 'escpos_sdk', dpi: 203, options: { sdk_url: 'http://127.0.0.1:18080/WebPrintSDK/', sdk_printer: 'Printer1' } }
const api = (path) => calls.filter((c) => c.url === path)

test('PDF: no printer_id, no new keys unless given, the labels count', async () => {
  calls.length = 0
  answer = () => new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf' } })
  const r = await printLabels({ printer: null, targets })
  assert.deepEqual(api('/api/labels/render')[0].body, { targets, format: 'pdf', copies: 1, dpi: 300 })
  assert.deepEqual(r, { pdf: true, labels: 2, skipped: [], skippedCount: 0, message: '' })
  assert.equal(opened.length, 1)
})

test('PDF with skip_errors and a fallback template: the X-Skipped headers', async () => {
  calls.length = 0
  answer = () => new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf', 'X-Skipped-Count': '1', 'X-Skipped': '[{"id":2,"code":"7K3M9QX"}]' } })
  const r = await printLabels({ printer: { kind: 'browser', dpi: 203 }, targets, template_id: null, fallback_template_id: 6, skip_errors: true, copies: 2 })
  assert.deepEqual(api('/api/labels/render')[0].body, { targets, fallback_template_id: 6, skip_errors: true, format: 'pdf', copies: 2, dpi: 203 })
  assert.deepEqual(r, { pdf: true, labels: 2, skipped: [{ id: 2, code: '7K3M9QX', error: '' }], skippedCount: 1, message: '' })
})

test('server printer: /print with the chosen template; its skipped list with the reasons', async () => {
  calls.length = 0
  answer = () => json({ ok: true, labels: 1, skipped: [{ type: 'item', id: 2, code: '7K3M9QX', error: "Code 128 for 'X' needs at least 33.0 mm" }] })
  const r = await printLabels({ printer: srp, targets, template_id: 3, skip_errors: true })
  assert.deepEqual(api('/api/labels/print')[0].body, { printer_id: 4, targets, template_id: 3, skip_errors: true, copies: 1 })
  assert.deepEqual(r.skipped, [{ type: 'item', id: 2, code: '7K3M9QX', error: "Code 128 for 'X' needs at least 33.0 mm" }])
  assert.equal(r.skippedCount, 1)
  assert.equal(r.labels, 1)
  assert.equal(r.message, 'Sent 1 label to SRP-S300 · 1 not printed')
})

test('server printer, a server without skip_errors (older version): as before', async () => {
  calls.length = 0
  answer = () => json({ ok: true, labels: 2 })
  const r = await printLabels({ printer: srp, targets })
  assert.deepEqual(api('/api/labels/print')[0].body, { printer_id: 4, targets, copies: 1 })
  assert.deepEqual(r, { pdf: false, labels: 2, skipped: [], skippedCount: 0, message: 'Sent 2 labels to SRP-S300' })
})

test('a failing print still throws with the server message', async () => {
  answer = () => json({ detail: 'No label template - create one in Settings -> Labels' }, 400)
  await assert.rejects(printLabels({ printer: srp, targets }), /No label template/)
})

test('Web Print SDK: the bytes go to the SDK, /printed records only the labels that were printed', async () => {
  calls.length = 0
  answer = (url, body) => {
    if (url === '/api/labels/escpos') return bytes({ 'X-Labels': '1', 'X-Skipped-Count': '1', 'X-Skipped': '[{"id":2,"code":"7K3M9QX"}]' })
    if (url.startsWith('http://127.0.0.1:18080/WebPrintSDK/Printer1')) return new Response(JSON.stringify({ RequestID: body.id, ResponseID: 'R1', Result: 'success' }), { status: 200 })
    if (url === '/api/labels/printed') return json({ ok: true, labels: 1 })
    return new Response('', { status: 404 })
  }
  const r = await printLabels({ printer: sdk, targets, skip_errors: true, fallback_template_id: 6 })
  assert.deepEqual(api('/api/labels/escpos')[0].body, { printer_id: 5, targets, fallback_template_id: 6, skip_errors: true, copies: 1 })
  assert.equal(calls.filter((c) => c.url.startsWith('http://127.0.0.1:18080/')).length, 1)
  assert.deepEqual(api('/api/labels/printed')[0].body, { printer_id: 5, targets: [targets[0]], fallback_template_id: 6, skip_errors: true, copies: 1 })
  assert.deepEqual(r, { pdf: false, labels: 1, skipped: [{ id: 2, code: '7K3M9QX', error: '' }], skippedCount: 1, message: 'Sent 1 label to SRP on this computer · 1 not printed' })
  // targets given by code are matched by code
  calls.length = 0
  await printLabels({ printer: sdk, targets: [{ type: 'item', code: '7k3m9qx' }, { type: 'item', code: 'AAA' }], skip_errors: true })
  assert.deepEqual(api('/api/labels/printed')[0].body.targets, [{ type: 'item', code: 'AAA' }])
})

let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('ok  ', t.name)
  } catch (e) {
    failed++
    console.log('FAIL', t.name)
    console.log(e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n') : e)
  }
}
console.log(`printing: ${tests.length} tests, ${failed} failed`)
process.exit(failed ? 1 : 0)
