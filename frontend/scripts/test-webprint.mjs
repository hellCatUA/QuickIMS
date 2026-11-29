// node scripts/test-webprint.mjs - tests of src/lib/webprint.js (BIXOLON Web Print SDK client) against a
// fake Web Print SDK: a Node HTTP server on 127.0.0.1 (a free port in 8850-8899, or in PORTS=from-to, e.g.
// PORTS=9205-9209 when other test servers run on this machine) that speaks the protocol of
// BIXOLON's official sample JS (bxlcommon.js requestPrint/checkResult, bxlpos.js getPosData): POST
// /WebPrintSDK/<logical name> with {"id":n,"functions":{"func0":{..}}}, "ready"/"progress" answers, POST
// .../checkStatus polling with {"RequestID":n,"ResponseID":"..","Timeout":30}, 404 for unknown printers and the
// real SDK's final Result strings. It rejects anything the official code would not send. Then the same module
// runs in Chromium (Playwright, if installed): cross-origin without a CORS preflight, the page's CSP
// connect-src, and Local Network Access from a page with a public address.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import * as wp from '../src/lib/webprint.js'

const FORM = 'application/x-www-form-urlencoded'
const [PORT_LO, PORT_HI] = (process.env.PORTS || '8850-8899').split('-').map(Number)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const fast = { pollDelaysMs: [5, 10] }

// ---- ESC/POS test streams (the commands backend/app/labels/escpos.py build_job() writes) -------------------
const INIT = [0x1b, 0x40]
const ASB_OFF = [0x1d, 0x61, 0x00]
const partialCut = (n) => [0x1d, 0x56, 0x41, n]
const fullCut = (n) => [0x08, 0x56, 0x42, n]
const feed = (n) => [0x1b, 0x4a, n]
function raster(xb, rows, seed) {
  const head = [0x1d, 0x76, 0x30, 0x00, xb & 0xff, xb >> 8, rows & 0xff, rows >> 8]
  const data = Array.from({ length: xb * rows }, (_, i) => (i * 7 + seed * 13) & 0xff) // includes 10 04 / 1b 40 patterns
  return [...head, ...data]
}
function job(labels, { xb = 72, rows = 40, cut = partialCut(16) } = {}) {
  const out = [...INIT, ...ASB_OFF]
  for (let i = 0; i < labels; i++) out.push(...raster(xb, rows, i), ...cut)
  return Uint8Array.from(out)
}
// Mirror of escpos.py decode_job() lengths: proves every request carried whole commands only.
function commands(bytes) {
  const ops = []
  let i = 0
  while (i < bytes.length) {
    const [a, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]]
    let len
    if (a === 0x1b && b === 0x40) len = 2
    else if ((a === 0x1b && b === 0x4a) || (a === 0x1d && b === 0x61)) len = 3
    else if ((a === 0x1d && b === 0x56 && c === 0x41) || (a === 0x08 && b === 0x56 && c === 0x42)) len = 4
    else if (a === 0x1d && b === 0x76 && c === 0x30) len = 8 + (bytes[i + 4] | (bytes[i + 5] << 8)) * (bytes[i + 6] | (bytes[i + 7] << 8))
    else throw new Error(`not a command boundary at ${i}: ${a}`)
    if (i + len > bytes.length) throw new Error(`command cut in two at ${i}`)
    ops.push(a === 0x1d && b === 0x76 ? 'raster' : a === 0x1b && b === 0x40 ? 'init' : 'other')
    i += len
  }
  return ops
}

// ---- fake Web Print SDK --------------------------------------------------------------------------------
function createFakeSdk() {
  const sdk = {
    printers: new Map(), requests: [], violations: [], jobs: new Map(), preflights: 0, ids: [], counter: 0,
    mode: { readyPolls: 1, progressPolls: 1 },
  }
  sdk.reset = (mode = {}) => {
    sdk.printers.clear(); sdk.requests.length = 0; sdk.violations.length = 0; sdk.jobs.clear(); sdk.preflights = 0
    sdk.ids.length = 0; sdk.mode = { readyPolls: 1, progressPolls: 1, ...mode }
    return sdk
  }
  sdk.addPrinter = (name, opts = {}) => {
    const p = { state: 'ok', received: [], cuts: [], paperOutAfter: null, ...opts }
    sdk.printers.set(name, p)
    return p
  }
  sdk.bytes = (name) => Buffer.concat(sdk.printers.get(name).received)
  sdk.submits = () => sdk.requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/checkStatus'))
  sdk.polls = () => sdk.requests.filter((r) => r.path.endsWith('/checkStatus'))

  const violation = (msg) => { sdk.violations.push(msg); return msg }
  // bxlpos.js getPosData() = JSON.stringify({id, functions: {func0: {name: [params]}, ...}})
  function parseSubmit(body) {
    const data = JSON.parse(body)
    if (JSON.stringify(data) !== body) throw new Error('not JSON.stringify output')
    if (Object.keys(data).join() !== 'id,functions') throw new Error('top-level keys ' + Object.keys(data))
    if (!Number.isSafeInteger(data.id) || data.id < 0 || data.id > 2147483647) throw new Error('id ' + data.id)
    const calls = Object.entries(data.functions).map(([key, fn], i) => {
      if (key !== 'func' + i) throw new Error('function key ' + key)
      const entries = Object.entries(fn)
      if (entries.length !== 1 || !Array.isArray(entries[0][1])) throw new Error('function shape ' + key)
      const [name, params] = entries[0]
      if (name === 'checkPrinterStatus' && params.length === 0) return [name, params]
      if (name === 'directPrintHex' && params.length === 1 && /^(?:[0-9a-f]{2})+$/.test(params[0])) return [name, params]
      if (name === 'cutPaper' && params.length === 1 && (params[0] === 0 || params[0] === 1)) return [name, params]
      throw new Error(`unexpected function ${name}(${JSON.stringify(params)})`)
    })
    if (!calls.length) throw new Error('no functions')
    return { id: data.id, calls }
  }
  // Functions run in order; after checkPrinterStatus finds an error nothing else is processed (API ref 4-2-3).
  function execute(printer, job) {
    for (const [name, params] of job.calls) {
      if (name === 'checkPrinterStatus' && printer.state !== 'ok') return printer.state
      if (name === 'directPrintHex') {
        printer.received.push(Buffer.from(params[0], 'hex'))
        const total = printer.received.reduce((n, b) => n + b.length, 0)
        if (printer.paperOutAfter !== null && total >= printer.paperOutAfter) printer.state = 'printer paper empty'
      }
      if (name === 'cutPaper') printer.cuts.push(params[0])
    }
    return printer.finalResult || 'success'
  }
  function handle(req, res, body) {
    const send = (status, payload, headers = {}) => {
      res.writeHead(status, { Server: 'Web Print SDK/2.0', 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/html', ...headers })
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
    }
    sdk.requests.push({ method: req.method, path: req.url, headers: req.headers, body })
    if (req.method === 'OPTIONS') { // what Web Print SDK V2.2.8 answers to a preflight: no Allow-Headers
      sdk.preflights++
      res.writeHead(200, {
        Server: 'Web Print SDK/2.0', 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST,GET,OPTIONS', 'Access-Control-Allow-Private-Network': 'true',
      })
      return res.end()
    }
    if (sdk.mode.hang) return undefined // keep the socket open, never answer
    if (sdk.mode.http500) return send(500, 'Internal Server Error')
    if (sdk.mode.redirect) return send(302, '', { Location: 'https://127.0.0.1:18080' + req.url })
    if (req.method !== 'POST') return send(405, '')
    const m = /^\/WebPrintSDK\/([^/]+)(\/checkStatus)?$/.exec(req.url)
    const printer = m && sdk.printers.get(decodeURIComponent(m[1]))
    if (!printer) return send(404, '') // bxlcommon.js: status 404 -> "No printers"
    if (req.headers['content-type'] !== FORM) {
      violation('content-type ' + req.headers['content-type'])
      return send(400, '')
    }
    for (const h of Object.keys(req.headers)) {
      if (/^x-|^authorization$|^cookie$/.test(h)) violation('header ' + h)
    }
    if (sdk.mode.garbage) return send(200, '<html><h1>Web Print SDK</h1></html>')
    if (m[2]) { // checkStatus: exactly makeResultInquiryData(requestId, responseId, 30)
      let q
      try {
        q = JSON.parse(body)
        if (JSON.stringify(q) !== body || Object.keys(q).join() !== 'RequestID,ResponseID,Timeout') throw new Error('shape')
        if (!Number.isSafeInteger(q.RequestID) || typeof q.ResponseID !== 'string' || q.Timeout !== 30) throw new Error('types')
      } catch (e) {
        violation('checkStatus body ' + body + ' ' + e.message)
        return send(200, { RequestID: 0, Result: 'invalid json data' })
      }
      const j = sdk.jobs.get(q.ResponseID)
      if (!j || j.id !== q.RequestID) {
        violation('unknown job ' + body)
        return send(200, { RequestID: q.RequestID, ResponseID: q.ResponseID, Result: 'error' })
      }
      j.polls++
      let result = j.final
      if (!result) {
        if (sdk.mode.stuck || j.polls <= sdk.mode.readyPolls + sdk.mode.progressPolls) {
          result = !sdk.mode.stuck && j.polls <= sdk.mode.readyPolls ? 'ready' : 'progress'
        } else result = j.final = execute(printer, j)
      }
      return send(200, { RequestID: j.id, ResponseID: j.rid, Result: result })
    }
    let parsed
    try {
      parsed = parseSubmit(body)
    } catch (e) {
      violation('submit ' + e.message)
      return send(200, { RequestID: 0, Result: 'invalid json data' }) // template {"RequestID":%d,"Result":"%@"}
    }
    if (sdk.mode.duplicateCheck && sdk.ids.includes(parsed.id)) return send(200, { RequestID: parsed.id, Result: 'duplicated' })
    sdk.ids.push(parsed.id)
    if (sdk.mode.duplicated) return send(200, { RequestID: parsed.id, Result: 'duplicated' })
    const j = { id: parsed.id, rid: `R${++sdk.counter}-${Date.now().toString(36)}`, calls: parsed.calls, polls: 0, final: null }
    sdk.jobs.set(j.rid, j)
    if (sdk.mode.immediate) j.final = execute(printer, j)
    return send(200, { RequestID: j.id, ResponseID: j.rid, Result: j.final || 'ready' })
  }
  sdk.server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  return sdk
}

async function listenInRange(server, from = PORT_LO, to = PORT_HI) {
  const step = from <= to ? 1 : -1
  for (let port = from; step > 0 ? port <= to : port >= to; port += step) {
    const ok = await new Promise((resolve) => {
      const onError = () => { server.off('listening', onListening); resolve(false) }
      const onListening = () => { server.off('error', onError); resolve(true) }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    })
    if (ok) return port
  }
  throw new Error(`no free port in ${from}-${to}`)
}
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) })

// ---- tests ---------------------------------------------------------------------------------------------
const tests = []
const test = (name, fn) => tests.push({ name, fn })
let browserChecks = 0
const sdk = createFakeSdk()
let url = ''
let deadUrl = '' // a port in the range with nothing listening

test('helpers reproduce the official strings', () => {
  assert.equal(wp.posData(5, [['checkPrinterStatus', []], ['directPrintHex', ['1b40']]]),
    '{"id":5,"functions":{"func0":{"checkPrinterStatus":[]},"func1":{"directPrintHex":["1b40"]}}}')
  assert.equal(wp.resultInquiry(5, 'R1-x'), '{"RequestID":5,"ResponseID":"R1-x","Timeout":30}')
  assert.equal(wp.toHex(Uint8Array.from([0, 15, 16, 171, 255])), '000f10abff')
  assert.equal(wp.normalizeSdkUrl(''), 'http://127.0.0.1:18080/WebPrintSDK/')
  assert.equal(wp.normalizeSdkUrl('http://127.0.0.1:18080'), 'http://127.0.0.1:18080/WebPrintSDK/')
  assert.equal(wp.normalizeSdkUrl(' https://127.0.0.1:18080/WebPrintSDK '), 'https://127.0.0.1:18080/WebPrintSDK/')
  assert.equal(wp.normalizeSdkUrl('ftp://127.0.0.1/'), null)
  assert.equal(wp.normalizeSdkUrl('http://127.0.0.1:18080/WebPrintSDK/?x=1'), null)
  assert.equal(wp.normalizeSdkUrl('http://127.0.0.1:18080/WebPrintSDK/?'), null)
  assert.equal(wp.sdkUrlError('nonsense'), 'Enter the Web Print SDK address, for example http://127.0.0.1:18080/WebPrintSDK/')
  // only this computer (the server puts the origin into every page's CSP; backend escpos._sdk_parts)
  assert.equal(wp.normalizeSdkUrl('http://localhost:18080'), 'http://localhost:18080/WebPrintSDK/')
  assert.equal(wp.normalizeSdkUrl('http://[::1]:18080/WebPrintSDK/'), 'http://[::1]:18080/WebPrintSDK/')
  for (const remote of ['http://192.168.1.10:18080/WebPrintSDK/', 'https://evil.example.com/x/', 'http://127.0.0.1.example.com/']) {
    assert.equal(wp.normalizeSdkUrl(remote), null, remote)
    assert.equal(wp.sdkUrlError(remote), wp.LOOPBACK_MESSAGE, remote)
  }
  assert.match(wp.LOOPBACK_MESSAGE, /use 127\.0\.0\.1 \(or localhost\)/)
  assert.equal(wp.sdkUrlError('http://127.0.0.1:18080/WebPrintSDK/'), '')
  assert.equal(wp.describeResult('printer cover open').code, 'printer')
  assert.equal(wp.describeResult('something new').message, 'Web Print SDK error: something new.')
  assert.equal(wp.describeResult('not found match device', 'P1').message, 'Printer "P1" not found in Web Print SDK.')
})

test('status check: exact request format, headers, polling URL', async () => {
  sdk.reset().addPrinter('Printer1')
  const r = await wp.webprintStatus({ url, printer: 'Printer1', ...fast })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.message, 'Printer "Printer1" is ready (Web Print SDK).')
  const [submit, ...polls] = sdk.requests
  assert.equal(submit.method, 'POST')
  assert.equal(submit.path, '/WebPrintSDK/Printer1')
  assert.match(submit.body, /^\{"id":\d+,"functions":\{"func0":\{"checkPrinterStatus":\[\]\}\}\}$/)
  const id = JSON.parse(submit.body).id
  const rid = [...sdk.jobs.values()][0].rid
  assert.equal(polls.length, 3) // ready (first answer) -> ready -> progress -> success
  for (const p of polls) {
    assert.equal(p.path, '/WebPrintSDK/Printer1/checkStatus')
    assert.equal(p.body, `{"RequestID":${id},"ResponseID":"${rid}","Timeout":30}`)
  }
  for (const q of sdk.requests) assert.equal(q.headers['content-type'], FORM)
  assert.equal(sdk.preflights, 0)
  assert.deepEqual(sdk.violations, [])
})

test('send: bytes arrive unchanged as lowercase hex after checkPrinterStatus, no cutPaper', async () => {
  sdk.reset().addPrinter('Printer1')
  const bytes = job(2, { cut: fullCut(16) })
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes, ...fast })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.message, 'Sent to Printer1 through Web Print SDK.')
  assert.deepEqual([r.parts, r.partsDone, r.bytes, r.bytesDone], [1, 1, bytes.length, bytes.length])
  assert.deepEqual(sdk.bytes('Printer1'), Buffer.from(bytes))
  const fns = JSON.parse(sdk.submits()[0].body).functions
  assert.deepEqual(Object.keys(fns), ['func0', 'func1'])
  assert.deepEqual(fns.func0, { checkPrinterStatus: [] })
  assert.equal(fns.func1.directPrintHex[0], Buffer.from(bytes).toString('hex'))
  assert.deepEqual(sdk.printers.get('Printer1').cuts, [])
  assert.deepEqual(sdk.violations, [])
})

test('polling with the default delays, progress callback', async () => {
  sdk.reset({ readyPolls: 2, progressPolls: 2 }).addPrinter('Printer1')
  const events = []
  const t0 = Date.now()
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), onProgress: (e) => events.push(e) })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(sdk.polls().length, 5)
  assert.ok(Date.now() - t0 >= 100 + 200 + 400 + 700 - 50, 'waits between polls')
  assert.deepEqual(events.map((e) => e.phase), ['sending', 'waiting', 'waiting', 'waiting', 'waiting', 'waiting', 'done'])
  assert.deepEqual(events.filter((e) => e.phase === 'waiting').map((e) => e.result), ['ready', 'ready', 'ready', 'progress', 'progress'])
  assert.equal(events.at(-1).bytesDone, job(1).length)
})

test('printer errors stop the job before any byte is written', async () => {
  const cases = {
    'printer cover open': /cover is open/,
    'printer paper empty': /out of paper/,
    'printer cutter jammed': /cutter jam/,
    'printer tph over heat': /print head is too hot/,
    'printer paper to be taken': /Take the last label/,
    'printer open fail': /cannot connect to printer "Printer1"/,
    error: /printer error/,
  }
  for (const [state, rx] of Object.entries(cases)) {
    sdk.reset().addPrinter('Printer1', { state })
    const r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), ...fast })
    assert.equal(r.ok, false, state)
    assert.equal(r.code, 'printer', state)
    assert.equal(r.result, state)
    assert.match(r.message, rx)
    assert.equal(r.partsDone, 0)
    assert.equal(sdk.bytes('Printer1').length, 0, state)
  }
})

test('unknown logical name -> HTTP 404 -> printer not found', async () => {
  sdk.reset().addPrinter('Printer1')
  const r = await wp.webprintSend({ url, printer: 'printer1', bytes: job(1), ...fast })
  assert.equal(r.code, 'printer_not_found')
  assert.equal(r.message, 'Printer "printer1" not found in Web Print SDK.')
  assert.match(r.hint, /case-sensitive/)
})

test('SDK not running -> clear message, hints', async () => {
  const r = await wp.webprintSend({ url: deadUrl, printer: 'Printer1', bytes: job(1), ...fast })
  assert.equal(r.code, 'not_running')
  assert.equal(r.message, 'Web Print SDK is not running on this computer.')
  assert.match(r.hint, /Start BIXOLON Web Print SDK/)
  assert.match(r.hint, /https:\/\/127\.0\.0\.1:18080\/WebPrintSDK\//)
  const safari = await wp.webprintStatus({
    url: deadUrl, printer: 'Printer1', pageProtocol: 'https:',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
  })
  assert.match(safari.hint, /Safari blocks this connection/)
  const a = await wp.webprintAvailable({ url: deadUrl })
  assert.equal(a.code, 'not_running')
})

test('browser permission states change the message', async () => {
  const blocked = async () => { throw new TypeError('Failed to fetch') }
  const denied = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), fetch: blocked, permission: async () => 'denied' })
  assert.equal(denied.code, 'permission')
  assert.equal(denied.message, "The browser blocks QuickIMS from this computer's local services.")
  assert.match(denied.hint, /site settings/)
  const prompt = await wp.webprintStatus({ url, printer: 'Printer1', fetch: blocked, permission: async () => 'prompt' })
  assert.equal(prompt.code, 'not_running')
  assert.match(prompt.hint, /choose Allow/)
  const broken = await wp.webprintStatus({ url, printer: 'Printer1', fetch: blocked, permission: async () => { throw new Error('x') } })
  assert.equal(broken.code, 'not_running')
})

test('large job: split between whole commands, every part checks the printer first', async () => {
  sdk.reset().addPrinter('Printer1')
  const bytes = job(5, { rows: 100 }) // 5 x (7208 + 4) bytes
  const events = []
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes, maxChunkBytes: 16000, onProgress: (e) => events.push(e), ...fast })
  assert.equal(r.ok, true, JSON.stringify(r))
  const submits = sdk.submits()
  assert.equal(submits.length, 3)
  assert.equal(r.parts, 3)
  const parts = submits.map((s) => {
    const fns = JSON.parse(s.body).functions
    assert.deepEqual(fns.func0, { checkPrinterStatus: [] })
    return Buffer.from(fns.func1.directPrintHex[0], 'hex')
  })
  for (const p of parts) { assert.ok(p.length <= 16000); commands(p) }
  assert.deepEqual(parts.map((p) => commands(p).filter((o) => o === 'raster').length), [2, 2, 1])
  for (const p of parts.slice(1)) assert.deepEqual([...p.subarray(0, 3)], [0x1d, 0x76, 0x30]) // starts with an image
  for (const p of parts) assert.deepEqual([...p.subarray(-4)], partialCut(16)) // each label keeps its cut
  assert.deepEqual(Buffer.concat(parts), Buffer.from(bytes))
  assert.deepEqual(sdk.bytes('Printer1'), Buffer.from(bytes))
  assert.deepEqual(events.filter((e) => e.phase === 'sending').map((e) => e.part), [1, 2, 3])
  assert.deepEqual(wp.splitJob(bytes, Infinity), [bytes])
})

test('paper runs out during a job: stops after the finished part, printer state stays clean', async () => {
  const bytes = job(4, { rows: 100 })
  const first = wp.splitJob(bytes, 16000)[0]
  const p = sdk.reset().addPrinter('Printer1', { paperOutAfter: first.length })
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes, maxChunkBytes: 16000, ...fast })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'printer')
  assert.equal(r.result, 'printer paper empty')
  assert.deepEqual([r.partsDone, r.parts, r.bytesDone], [1, 2, first.length])
  assert.match(r.hint, /Printing stopped after part 1 of 2/)
  assert.deepEqual(Buffer.concat(p.received), Buffer.from(first))
  commands(Buffer.concat(p.received))
})

test('unknown or truncated streams are never split', async () => {
  sdk.reset().addPrinter('Printer1')
  const unknown = Uint8Array.from([...job(3, { rows: 100 }), 0x1b, 0x21, 0x00]) // ESC ! is not ours
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes: unknown, maxChunkBytes: 1000, ...fast })
  assert.equal(r.ok, true)
  assert.equal(sdk.submits().length, 1)
  const truncated = job(3, { rows: 100 }).subarray(0, 20000)
  assert.equal(wp.splitJob(truncated, 1000).length, 1)
  const oneBig = job(1, { rows: 1000 }) // one 72 kB image is one part even above the limit
  assert.deepEqual(wp.splitJob(oneBig, 16000).map((x) => x.length), [oneBig.length])
})

test('tall images and strips: never split inside a label or before its cut', () => {
  // escpos.py raster() splits an image above 4095 rows into blocks; those blocks stay together.
  const tall = Uint8Array.from([...INIT, ...ASB_OFF, ...raster(8, 4095, 1), ...raster(8, 50, 2), ...feed(32), ...partialCut(0),
    ...raster(8, 100, 3), ...partialCut(16)])
  const parts = wp.splitJob(tall, 4000)
  assert.deepEqual(parts.map((p) => commands(p)), [['init', 'other', 'raster', 'raster', 'other', 'other'], ['raster', 'other']])
  // cut_each false: one strip of images, a single cut at the end; parts start at an image.
  const strip = Uint8Array.from([...INIT, ...ASB_OFF, ...raster(72, 50, 1), ...raster(72, 50, 2), ...raster(72, 50, 3), ...fullCut(16)])
  const sp = wp.splitJob(strip, 4000)
  assert.equal(sp.length, 3)
  assert.deepEqual(Buffer.concat(sp), Buffer.from(strip))
  assert.deepEqual([...sp[2].subarray(-4)], fullCut(16))
  // only an ESC @ / cut job (Feed & cut): nothing to split
  assert.equal(wp.splitJob(Uint8Array.from([...INIT, ...ASB_OFF, ...partialCut(16)]), 64).length, 1)
})

test('SDK results: duplicated, timeout, immediate answer, garbage, HTTP 500, redirect', async () => {
  sdk.reset({ duplicated: true }).addPrinter('Printer1')
  let r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), ...fast })
  assert.equal(r.code, 'duplicated')
  assert.match(r.message, /Check duplicated request/)

  sdk.reset().addPrinter('Printer1', { finalResult: 'timeout' })
  r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), ...fast })
  assert.equal(r.code, 'timeout')
  assert.equal(r.result, 'timeout')

  sdk.reset({ immediate: true }).addPrinter('Printer1')
  r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), ...fast })
  assert.equal(r.ok, true)
  assert.equal(sdk.requests.length, 1)

  sdk.reset({ garbage: true }).addPrinter('Printer1')
  r = await wp.webprintStatus({ url, printer: 'Printer1', ...fast })
  assert.equal(r.code, 'sdk')

  sdk.reset({ http500: true }).addPrinter('Printer1')
  r = await wp.webprintStatus({ url, printer: 'Printer1', ...fast })
  assert.equal(r.code, 'http')
  assert.match(r.message, /HTTP status 500/)

  sdk.reset({ redirect: true }).addPrinter('Printer1')
  r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), ...fast })
  assert.equal(r.code, 'config')
  assert.match(r.hint, /https:\/\/127\.0\.0\.1:18080/)
  assert.equal(sdk.requests.length, 1, 'the redirect is not followed')
})

test('timeouts: job stuck in progress, SDK that never answers', async () => {
  sdk.reset({ stuck: true }).addPrinter('Printer1')
  let r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), timeoutMs: 400, ...fast })
  assert.equal(r.code, 'timeout')
  assert.match(r.hint, /may already have printed/)

  sdk.reset({ hang: true }).addPrinter('Printer1')
  r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), requestTimeoutMs: 300 })
  assert.equal(r.code, 'timeout')
  assert.equal(r.message, 'No answer from the Web Print SDK.')
  assert.match(r.hint, /may already have printed/)
  r = await wp.webprintStatus({ url, printer: 'Printer1', requestTimeoutMs: 300 })
  assert.equal(r.code, 'timeout')
  assert.doesNotMatch(r.hint, /printed/)
})

test('cancel while waiting for the result', async () => {
  sdk.reset({ stuck: true }).addPrinter('Printer1')
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 150)
  const r = await wp.webprintSend({ url, printer: 'Printer1', bytes: job(1), signal: ctl.signal, ...fast })
  assert.equal(r.code, 'aborted')
})

test('two jobs at once are sent one after the other, ids are unique', async () => {
  sdk.reset({ duplicateCheck: true }).addPrinter('Printer1')
  const a = job(4, { rows: 100 })
  const b = Uint8Array.from(job(4, { rows: 100 }).map((x, i) => (i > 20 ? x ^ 0x5a : x)))
  const [ra, rb] = await Promise.all([
    wp.webprintSend({ url, printer: 'Printer1', bytes: a, maxChunkBytes: 16000, ...fast }),
    wp.webprintSend({ url, printer: 'Printer1', bytes: b, maxChunkBytes: 16000, ...fast }),
  ])
  assert.equal(ra.ok && rb.ok, true, JSON.stringify([ra, rb]))
  assert.deepEqual(sdk.bytes('Printer1'), Buffer.concat([Buffer.from(a), Buffer.from(b)]))
  assert.equal(new Set(sdk.ids).size, sdk.ids.length)
})

test('availability probe, inputs, names with spaces, checkStatus off, bad settings', async () => {
  sdk.reset().addPrinter('SRP S300 (USB)')
  const a = await wp.webprintAvailable({ url })
  assert.equal(a.ok, true)
  assert.equal(a.message, 'Web Print SDK is running on this computer.')
  assert.equal(sdk.requests[0].path, '/WebPrintSDK/QuickIMS-SDK-check')

  const bytes = job(1)
  for (const input of [bytes.buffer, Array.from(bytes), new Blob([bytes]), Buffer.from(bytes)]) {
    sdk.reset().addPrinter('SRP S300 (USB)')
    const r = await wp.webprintSend({ url, printer: ' SRP S300 (USB) ', bytes: input, checkStatus: false, ...fast })
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(sdk.submits()[0].path, '/WebPrintSDK/SRP%20S300%20(USB)')
    assert.deepEqual(Object.keys(JSON.parse(sdk.submits()[0].body).functions.func0), ['directPrintHex'])
    assert.deepEqual(sdk.bytes('SRP S300 (USB)'), Buffer.from(bytes))
  }
  sdk.reset()
  assert.equal((await wp.webprintSend({ url: 'ftp://x/', printer: 'P', bytes })).code, 'config')
  assert.equal((await wp.webprintSend({ url, printer: '', bytes })).message, "Enter the printer's Logical name from the Web Print SDK.")
  assert.equal((await wp.webprintSend({ url, printer: 'a/b', bytes })).code, 'config')
  assert.equal((await wp.webprintSend({ url, printer: 'P', bytes: new Uint8Array(0) })).message, 'Nothing to print.')
  assert.equal(sdk.requests.length, 0)
})

// ---- the same module in Chromium -----------------------------------------------------------------------
async function browserTests() {
  let chromium
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright'))
  } catch {
    console.log('SKIP browser tests: playwright is not installed')
    return 0
  }
  const lib = readFileSync(fileURLToPath(new URL('../src/lib/webprint.js', import.meta.url)), 'utf8')
  const page = http.createServer((req, res) => {
    if (req.url === '/webprint.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      return res.end(lib)
    }
    // like backend/app/main.py: connect-src 'self' + the SDK origins of saved escpos_sdk printers
    const csp = req.url === '/csp-block' ? { 'Content-Security-Policy': "connect-src 'self'" }
      : req.url === '/csp-allow' ? { 'Content-Security-Policy': `connect-src 'self' ${new URL(url).origin}` } : {}
    res.writeHead(200, { 'Content-Type': 'text/html', ...csp })
    res.end('<!doctype html><meta charset="utf-8"><title>t</title><script type="module">'
      + 'import * as wp from "/webprint.js"; window.wp = wp; window.ready = true</script>')
  })
  const pagePort = await listenInRange(page)
  const origin = `http://127.0.0.1:${pagePort}`
  const browser = await chromium.launch()
  let failed = 0
  const run = async (name, fn) => {
    browserChecks++
    try { await fn(); console.log('ok   - browser: ' + name) } catch (e) { failed++; console.log('FAIL - browser: ' + name + '\n' + (e.stack || e)) }
  }
  try {
    console.log(`     chromium ${browser.version()}, page ${origin}, sdk ${url}`)
    const ctx = await browser.newContext()
    const tab = await ctx.newPage()
    await tab.goto(origin + '/')
    await tab.waitForFunction(() => window.ready)

    await run('cross-origin print without a CORS preflight', async () => {
      sdk.reset().addPrinter('Printer1')
      const bytes = Array.from(job(3, { rows: 60 }))
      const r = await tab.evaluate(([u, b]) => window.wp.webprintSend({ url: u, printer: 'Printer1', bytes: b, maxChunkBytes: 9000 }), [url, bytes])
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(r.parts, 2)
      assert.equal(sdk.preflights, 0)
      assert.deepEqual(sdk.bytes('Printer1'), Buffer.from(bytes))
      for (const q of sdk.requests) {
        assert.equal(q.headers.origin, origin)
        assert.equal(q.headers['content-type'], FORM)
        assert.equal(q.headers.cookie, undefined)
      }
      assert.deepEqual(sdk.violations, [])
    })

    await run('control: a JSON content type needs a preflight, which the SDK answer does not allow', async () => {
      sdk.reset().addPrinter('Printer1')
      const outcome = await tab.evaluate(async (u) => {
        try {
          await fetch(u + 'Printer1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          return 'sent'
        } catch (e) { return e.name }
      }, url)
      assert.equal(outcome, 'TypeError')
      assert.equal(sdk.preflights, 1)
      assert.equal(sdk.requests.filter((q) => q.method === 'POST').length, 0)
    })

    await run('status check and "not found" from the page', async () => {
      sdk.reset().addPrinter('Printer1', { state: 'printer cover open' })
      const r = await tab.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Printer1' }), url)
      assert.equal(r.code, 'printer')
      assert.equal(r.result, 'printer cover open')
      const nf = await tab.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Nope' }), url)
      assert.equal(nf.code, 'printer_not_found')
      const dead = await tab.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Printer1' }), deadUrl)
      assert.equal(dead.code, 'not_running')
    })

    await run('page CSP without the SDK origin -> "reload", with it -> works', async () => {
      sdk.reset().addPrinter('Printer1')
      await tab.goto(origin + '/csp-block')
      await tab.waitForFunction(() => window.ready)
      const blocked = await tab.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Printer1' }), url)
      assert.equal(blocked.code, 'reload', JSON.stringify(blocked))
      assert.equal(blocked.message, `This page does not allow connections to ${new URL(url).origin} yet.`)
      // also shown to editors in the print dialog: the printer is saved already, only the reload helps
      assert.equal(blocked.hint, wp.RELOAD_HINT)
      assert.match(blocked.hint, /Reload the page/)
      assert.doesNotMatch(blocked.hint, /save/i)
      assert.equal(sdk.requests.length, 0)
      const avail = await tab.evaluate((u) => window.wp.webprintAvailable({ url: u }), url)
      assert.equal(avail.code, 'reload')
      await tab.goto(origin + '/csp-allow')
      await tab.waitForFunction(() => window.ready)
      const allowed = await tab.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Printer1' }), url)
      assert.equal(allowed.ok, true, JSON.stringify(allowed))
    })
    await ctx.close()

    // QuickIMS on a public HTTPS site -> 127.0.0.1 needs the user's permission (Chrome 142+ Local Network
    // Access). Chromium's test flag makes the page's address public; headless dismisses the prompt itself.
    await run('Local Network Access: public page needs the permission', async () => {
      const lnaBrowser = await chromium.launch({ args: [`--ip-address-space-overrides=127.0.0.1:${pagePort}=public`] })
      try {
        const lna = await lnaBrowser.newContext()
        const t = await lna.newPage()
        await t.goto(origin + '/')
        await t.waitForFunction(() => window.ready)
        sdk.reset().addPrinter('Printer1')
        const state = await t.evaluate(() => window.wp.webprintPermission())
        const before = await t.evaluate((u) => window.wp.webprintStatus({ url: u, printer: 'Printer1', requestTimeoutMs: 5000 }), url)
        console.log(`     without permission: loopback-network=${state}, code=${before.code}, SDK requests=${sdk.requests.length}`)
        if (state === 'unknown') { // a browser without Local Network Access: nothing is gated
          assert.equal(before.ok, true, JSON.stringify(before))
          return
        }
        assert.equal(before.ok, false)
        assert.equal(sdk.requests.length, 0, 'blocked before anything reached the SDK')
        if (state === 'prompt') {
          assert.equal(before.code, 'not_running')
          assert.match(before.hint, /choose Allow/)
        } else assert.equal(before.code, 'permission')
        await lna.grantPermissions(['local-network-access'], { origin })
        assert.equal(await t.evaluate(() => window.wp.webprintPermission()), 'granted')
        const after = await t.evaluate((u) => window.wp.webprintSend({ url: u, printer: 'Printer1', bytes: [0x1b, 0x40] }), url)
        assert.equal(after.ok, true, JSON.stringify(after))
        assert.deepEqual([...sdk.bytes('Printer1')], [0x1b, 0x40])
      } finally {
        await lnaBrowser.close()
      }
    })
  } finally {
    await browser.close()
    await close(page)
  }
  return failed
}

// ---- run -----------------------------------------------------------------------------------------------
const port = await listenInRange(sdk.server)
url = `http://127.0.0.1:${port}/WebPrintSDK/`
const spare = http.createServer()
const deadPort = await listenInRange(spare, PORT_HI, port + 1) // from the top: the other servers take low ports
await close(spare) // nothing listens there now
deadUrl = `http://127.0.0.1:${deadPort}/WebPrintSDK/`

let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('ok   - ' + t.name)
  } catch (e) {
    failed++
    console.log('FAIL - ' + t.name + '\n' + (e.stack || e))
  }
}
try {
  failed += await browserTests()
} catch (e) {
  failed++
  console.log('FAIL - browser tests\n' + (e.stack || e))
}
await close(sdk.server)
console.log(`webprint: ${tests.length} node tests + ${browserChecks} browser checks, ${failed} failed`)
process.exit(failed ? 1 : 0)
