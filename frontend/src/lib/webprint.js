// BIXOLON Web Print SDK client for printers of kind "escpos_sdk" (pure, no imports, no Vue).
// The QuickIMS server builds the ESC/POS bytes; this module posts them to the Web Print SDK service
// on the user's own Windows/macOS computer, which writes them to the USB printer.
//
// Protocol, reproduced from BIXOLON's official sample code (Software_BIXOLON_Web_Print_SDK_Sample.zip:
// js/bxlcommon.js requestPrint() / checkResult() / makeResultInquiryData(), js/bxlpos.js getPosData() /
// setPosId() / checkPrinterStatus() / directPrintHex(), js/bxlasync.js; the same files ship inside
// Web Print SDK for Windows V2.2.8 and macOS V1.0.10) and the Web Print SDK API Reference Guide V1.31
// (2-7-2, 3-2, 3-3, 4-1, 4-2-3, 4-2-5, 5-2-3):
//   POST <sdk url><logical name>              print request
//        {"id":7,"functions":{"func0":{"checkPrinterStatus":[]},"func1":{"directPrintHex":["1b40.."]}}}
//     -> {"RequestID":7,"ResponseID":"..","Result":"ready"}   "ready"/"progress": poll; anything else is final
//   POST <sdk url><logical name>/checkStatus  result poll, repeated while "ready"/"progress"
//        {"RequestID":7,"ResponseID":"..","Timeout":30}
//     -> {"RequestID":7,"ResponseID":"..","Result":"success" | "printer cover open" | ...}
//   HTTP 404 = no printer with that logical name ("No printers" in bxlcommon.js).
// Both requests carry Content-Type application/x-www-form-urlencoded with the raw JSON as the body, as
// in the sample: a CORS "simple" request, so the browser sends no preflight. Web Print SDK for Windows
// V2.2.8 answers preflights with Access-Control-Allow-Methods / -Allow-Private-Network but without
// Access-Control-Allow-Headers, so any other header (or application/json) would get the request blocked.
// The SDK URL is case-sensitive (API ref 3-3).

export const DEFAULT_SDK_URL = 'http://127.0.0.1:18080/WebPrintSDK/'
export const MAX_CHUNK_BYTES = 64 * 1024 // bytes of ESC/POS per SDK request (see splitJob)
// Show before the first print when webprintPermission() says 'prompt' (Chrome/Edge Local Network Access).
export const PROMPT_HINT = "Your browser may ask to let QuickIMS access this computer's local services. Choose Allow."

const FORM = 'application/x-www-form-urlencoded' // bxlcommon.js setRequestHeader('Content-Type', ...)
const POLL_TIMEOUT_S = 30 // checkResult(): makeResultInquiryData(requestId, responseId, 30)
const POLL_DELAYS_MS = [100, 200, 400, 700] // bxlasync.js waits 700 ms between polls (the XHR sample: none)
const REQUEST_TIMEOUT_MS = 60000 // one HTTP request; the browser holds it while its permission prompt is open
const JOB_TIMEOUT_MS = 180000 // bxlasync.js maxPollMs
const PROBE_NAME = 'QuickIMS-SDK-check' // webprintAvailable(): a logical name nobody uses
const HEX = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16))

const NOT_RUNNING = 'Web Print SDK is not running on this computer.'
const DENIED = "The browser blocks QuickIMS from this computer's local services."
const DENIED_HINT = 'Open the site settings (the icon left of the address bar), allow local network / '
  + 'local device access for this site, reload the page and try again.'
const MAYBE_PRINTED = 'Check the printer before printing again: the label may already have printed.'
export const RELOAD_HINT = 'This printer was set up after this page was opened. Reload the page and try again.'

// Final "Result" values: the string table of Web Print SDK for Windows V2.2.8 (Web Print SDK.exe), which
// matches API ref 5-2-3 (success, error, printer open fail, printer paper empty, printer cover open,
// printer cutter jammed, printer tph over heat, ...). "ready"/"progress" mean "still working".
const RESULTS = {
  'printer cover open': ['printer', 'The printer cover is open. Close it and print again.'],
  'printer paper empty': ['printer', 'The printer is out of paper. Load a new roll and print again.'],
  'printer paper near end': ['printer', 'The printer reports that the paper roll is nearly empty.'],
  'printer paper to be taken': ['printer', 'Take the last label out of the printer, then print again.'],
  'printer cutter jammed': ['printer', 'The printer reports a cutter jam. Switch the printer off, clear the jam '
    + 'as described in the printer manual, then switch it on again.'],
  'printer tph over heat': ['printer', 'The print head is too hot. Wait a few minutes, then print again.'],
  'printer printing label': ['printer', 'The printer is still busy. Wait until it has finished, then print again.'],
  'printer gap error': ['printer', 'The printer reports a label gap error.'],
  'printer ribbon end': ['printer', 'The printer reports that the ribbon has run out.'],
  'presenter jammed': ['printer', 'The printer reports a paper jam in the presenter.'],
  'presenter paper in': ['printer', 'Take the paper out of the presenter, then print again.'],
  'printer open fail': ['printer', (p) => `The Web Print SDK cannot connect to printer "${p}". Check that it is `
    + 'switched on and connected to this computer.'],
  'not found match device': ['printer_not_found', null],
  timeout: ['timeout', 'The printer did not answer the Web Print SDK in time. Check the printer and print again.'],
  duplicated: ['duplicated', 'The Web Print SDK ignored this job as a repeat. Turn off "Check duplicated request" '
    + 'in the Web Print SDK settings, then print again.'],
  'invalid json data': ['sdk', 'The Web Print SDK rejected the print data. Please report this QuickIMS problem.'],
  'error json data': ['sdk', 'The Web Print SDK rejected the print data. Please report this QuickIMS problem.'],
  error: ['printer', 'The Web Print SDK reports a printer error. Check the printer (power, cable, paper, cover) '
    + 'and print again.'],
}

const isPending = (result) => result.includes('ready') || result.includes('progress') // bxlcommon.js search()

function fail(code, message, extra = {}) {
  return { ok: false, code, result: null, message, hint: '', ...extra }
}

function notFound(printer, result = null) {
  return fail('printer_not_found', `Printer "${printer}" not found in Web Print SDK.`, {
    result,
    hint: 'Open BIXOLON Web Print SDK on this computer and compare the printer\'s Logical name (it is '
      + 'case-sensitive) with the one in the QuickIMS printer settings.',
  })
}

// User-facing text for a final SDK "Result" ("success" -> ok).
export function describeResult(result, printer = '') {
  if (result === 'success') return { ok: true, code: 'ok', result, message: '', hint: '' }
  const known = RESULTS[result]
  if (!known) return fail('printer', `Web Print SDK error: ${result || 'no result'}.`, { result })
  if (known[0] === 'printer_not_found') return notFound(printer, result)
  const message = typeof known[1] === 'function' ? known[1](printer) : known[1]
  return fail(known[0], message, { result })
}

// Lowercase hex, as bxlcommon.js toHexBinary() and the API ref 4-2-5 example ("3132330a").
export function toHex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i]]
  return s
}

// The JSON of bxlpos.js getPosData(): {"id":<id>,"functions":{"func0":{<name>:[params]},"func1":...}}.
export function posData(id, calls) {
  const functions = {}
  calls.forEach(([name, params], i) => { functions['func' + i] = { [name]: params } })
  return JSON.stringify({ id, functions })
}

// bxlcommon.js makeResultInquiryData(requestId, responseId, timeout); Timeout is in seconds (API ref 3-3-2).
export function resultInquiry(requestId, responseId, timeout = POLL_TIMEOUT_S) {
  return '{"RequestID":' + requestId + ',"ResponseID":' + JSON.stringify(String(responseId)) + ',"Timeout":' + timeout + '}'
}

// The SDK is a service on the computer that prints (API ref: http(s)://127.0.0.1:18080/WebPrintSDK/), and the
// server puts each SDK printer's origin into the page's Content-Security-Policy, so only this computer's own
// addresses are accepted - the same rule as backend/app/labels/escpos.py (_sdk_parts, SDK_HOSTS).
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
export const LOOPBACK_MESSAGE = 'Web Print SDK runs on the computer that prints: use 127.0.0.1 (or localhost) in its '
  + 'address, for example ' + DEFAULT_SDK_URL

function parseSdkUrl(url) {
  const raw = String(url ?? '').trim() || DEFAULT_SDK_URL
  const bad = { url: null, error: 'Enter the Web Print SDK address, for example ' + DEFAULT_SDK_URL }
  let u
  try { u = new URL(raw) } catch { return bad }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.search || u.hash || u.username || u.password) return bad
  if (/[?#]/.test(raw)) return bad
  if (!LOOPBACK.has(u.hostname)) return { url: null, error: LOOPBACK_MESSAGE }
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/WebPrintSDK/'
  return { url: u.href.endsWith('/') ? u.href : u.href + '/', error: '' }
}

// '' when usable, else a message for the settings form. Blank means the default address.
export function sdkUrlError(url) {
  return parseSdkUrl(url).error
}

// The base URL with a trailing slash (requests are base + logical name), or null when unusable.
// A bare host:port gets the SDK's path /WebPrintSDK/ (bxlcommon.js localAddress).
export function normalizeSdkUrl(url) {
  return parseSdkUrl(url).url
}

function printerError(printer) {
  const name = typeof printer === 'string' ? printer.trim() : ''
  if (!name) return "Enter the printer's Logical name from the Web Print SDK."
  // The sample appends the name to the URL as it is; these characters would change the URL itself.
  // eslint-disable-next-line no-control-regex
  if (/[/?#%\\\x00-\x1f\x7f]/.test(name)) return 'The Logical name must not contain / ? # % or \\. Rename the printer in the Web Print SDK.'
  return ''
}

let lastId = 0
// setPosId(): a new id per request, so the SDK's optional duplicate check (API ref 2-7-2, off by default)
// never takes a new request for a repeat. Kept below 2^31 (the SDK formats it with %d).
function nextId() {
  if (!lastId) lastId = (Date.now() % 1000000) * 1000 + Math.floor(Math.random() * 1000)
  lastId = lastId >= 2147483000 ? 1 : lastId + 1
  return lastId
}

// Where a job may be split into several SDK requests. The stream is parsed with the command set that
// backend/app/labels/escpos.py build_job() writes (the same as its decode_job()). A new request only starts
// at a GS v 0 image that follows a finished piece or another image: never inside an image, never between
// an image and its cut, never inside a tall image the server split into 4095-row blocks. So if a later
// request fails, the printer is not left waiting for image data (GS v 0 takes exactly x*y data bytes,
// 1 <= y <= 4095, Command Manual V1.02 p.115-116: it would swallow the next job's ESC @ as pixels) and no
// printed label is left uncut in front of the blade. null = unknown data, do not split.
function splitPoints(b) {
  const points = []
  const n = b.length
  let i = 0
  let images = 0
  let afterFullImage = false
  while (i < n) {
    const c0 = b[i]
    const c1 = b[i + 1]
    const c2 = b[i + 2]
    let len
    let rows = 0
    if (c0 === 0x1b && c1 === 0x40) len = 2 // ESC @ initialize
    else if (c0 === 0x1b && c1 === 0x4a) len = 3 // ESC J n print and feed
    else if (c0 === 0x1d && c1 === 0x61) len = 3 // GS a n automatic status back
    else if (c0 === 0x1d && c1 === 0x56 && c2 === 0x41) len = 4 // GS V 65 n feed + partial cut
    else if (c0 === 0x08 && c1 === 0x56 && c2 === 0x42) len = 4 // BS V 66 n feed + full cut
    else if (c0 === 0x10 && c1 === 0x04) len = 3 // DLE EOT n status
    else if (c0 === 0x1d && c1 === 0x49) len = 3 // GS I n printer id
    else if (c0 === 0x1d && c1 === 0x76 && c2 === 0x30 && i + 8 <= n && (b[i + 3] === 0 || b[i + 3] === 48)) {
      rows = b[i + 6] | (b[i + 7] << 8) // GS v 0 m xL xH yL yH d1..dk
      len = 8 + (b[i + 4] | (b[i + 5] << 8)) * rows
      if (images++ && !afterFullImage) points.push(i)
    } else return null
    if (i + len > n) return null
    afterFullImage = rows === 4095 // MAX_RASTER_ROWS in escpos.py: the image goes on in the next block
    i += len
  }
  return points
}

// Parts of at most maxBytes where possible (see splitPoints; one big label stays one part). Unknown or
// truncated streams are never split.
export function splitJob(bytes, maxBytes = MAX_CHUNK_BYTES) {
  if (!(bytes.length > maxBytes)) return [bytes]
  const points = splitPoints(bytes)
  if (!points || !points.length) return [bytes]
  const parts = []
  let start = 0
  points.forEach((point, k) => {
    const next = k + 1 < points.length ? points[k + 1] : bytes.length
    if (next - start > maxBytes) {
      parts.push(bytes.subarray(start, point))
      start = point
    }
  })
  parts.push(bytes.subarray(start))
  return parts
}

async function toBytes(b) {
  if (b instanceof Uint8Array) return b
  if (b instanceof ArrayBuffer) return new Uint8Array(b)
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  if (Array.isArray(b)) return Uint8Array.from(b)
  if (typeof Blob !== 'undefined' && b instanceof Blob) return new Uint8Array(await b.arrayBuffer())
  return null
}

// Chrome/Edge Local Network Access: 'granted' | 'denied' | 'prompt' | 'unknown'. 'loopback-network' is the
// permission for 127.0.0.1 / localhost (split permissions, Chrome 145+). Never query 'local-network-access':
// in older Chrome versions that query crashes the renderer (developer.chrome.com LNA guidance).
export async function webprintPermission() {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return 'unknown'
    const status = await navigator.permissions.query({ name: 'loopback-network' })
    return status.state || 'unknown'
  } catch {
    return 'unknown'
  }
}

function isSafari(ua) {
  return /Safari\//.test(ua) && !/Chrome\/|Chromium\/|CriOS|Edg|OPR\/|Firefox\/|FxiOS/.test(ua)
}

function connectionHint(ctx, permission) {
  const hints = ['Start BIXOLON Web Print SDK on this computer and try again.']
  if (permission === 'prompt') hints.push("If the browser asks to let QuickIMS access this computer's local services, choose Allow.")
  else if (permission === 'unknown' && /Chrome\/|Edg\//.test(ctx.userAgent)) {
    hints.push("If the browser blocked this site's access to local services or devices, allow it in the site settings.")
  }
  if (ctx.base.startsWith('http:')) {
    if (ctx.pageProtocol === 'https:' && isSafari(ctx.userAgent)) {
      hints.push('Safari blocks this connection from secure pages: use Chrome, Edge or Firefox, or turn on the SSL '
        + 'certificate in the Web Print SDK, trust the BIXOLON certificate in Keychain Access and use '
        + 'https://127.0.0.1:18080/WebPrintSDK/ as the address.')
    } else {
      hints.push('If the SSL certificate option is on in the Web Print SDK (the macOS default), the address must be '
        + 'https://127.0.0.1:18080/WebPrintSDK/.')
    }
  } else {
    hints.push('With an https:// address the BIXOLON certificate of the Web Print SDK must be trusted by this computer.')
  }
  return hints.join(' ')
}

// A fetch the page's Content-Security-Policy forbids (QuickIMS lists the SDK address of each saved
// escpos_sdk printer in connect-src when the page loads) fails like a network error; the browser also
// fires a securitypolicyviolation event on the document, which tells the two apart.
function watchCsp() {
  const doc = globalThis.document
  const seen = []
  const onViolation = (e) => seen.push(e)
  doc?.addEventListener?.('securitypolicyviolation', onViolation)
  return {
    async blocked(base) {
      if (!doc?.addEventListener) return false
      await sleep(50) // the event is queued as a task
      const origin = new URL(base).origin
      return seen.some((e) => /connect-src|default-src/.test(e.effectiveDirective || e.violatedDirective || '')
        && String(e.blockedURI || '').startsWith(origin))
    },
    stop: () => doc?.removeEventListener?.('securitypolicyviolation', onViolation),
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done)
  })
}

function context(opts) {
  const base = normalizeSdkUrl(opts.url)
  if (!base) return { error: fail('config', sdkUrlError(opts.url)) }
  // opts.fetch / opts.permission / opts.pageProtocol / opts.userAgent exist for tests only.
  const fetchImpl = opts.fetch || ((...a) => globalThis.fetch(...a)) // unbound window.fetch would throw
  const query = opts.permission || webprintPermission
  return {
    base,
    fetch: fetchImpl,
    permission: async () => { try { return await query() } catch { return 'unknown' } },
    printing: false,
    pageProtocol: opts.pageProtocol ?? globalThis.location?.protocol ?? '',
    userAgent: opts.userAgent ?? globalThis.navigator?.userAgent ?? '',
    signal: opts.signal,
    pollDelays: opts.pollDelaysMs || POLL_DELAYS_MS,
    requestTimeout: opts.requestTimeoutMs || REQUEST_TIMEOUT_MS,
    deadline: Infinity,
    answered: false,
  }
}

// One POST to the SDK. {ok: true, data} for a parsed SDK answer, else a failure result.
async function post(ctx, url, body, printer) {
  const left = ctx.deadline - Date.now()
  if (left <= 0) return fail('timeout', 'The Web Print SDK did not finish in time.')
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ctl.abort() }, Math.min(ctx.requestTimeout, left, 2147483647))
  const onAbort = () => ctl.abort()
  ctx.signal?.addEventListener('abort', onAbort)
  const csp = watchCsp()
  try {
    if (ctx.signal?.aborted) throw new Error('aborted')
    // Only the sample's header; no credentials (the SDK sends no Access-Control-Allow-Credentials);
    // redirects are not followed, so the job is never re-posted elsewhere.
    const res = await ctx.fetch(url, {
      method: 'POST', headers: { 'Content-Type': FORM }, body, credentials: 'omit', redirect: 'manual', signal: ctl.signal,
    })
    ctx.answered = true
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return fail('config', 'The Web Print SDK redirected the request.', {
        hint: 'If its SSL certificate option is on, use https://127.0.0.1:18080/WebPrintSDK/ as the address.',
      })
    }
    if (res.status === 404) {
      const r = notFound(printer)
      if (!new URL(ctx.base).pathname.startsWith('/WebPrintSDK/')) {
        r.hint += ' The address must end in /WebPrintSDK/ (case-sensitive), as in ' + DEFAULT_SDK_URL
      }
      return r
    }
    if (!res.ok) return fail('http', `The Web Print SDK answered with HTTP status ${res.status}.`)
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { /* reported below */ }
    if (!data || typeof data !== 'object' || typeof data.Result !== 'string') {
      return fail('sdk', 'The Web Print SDK sent an answer QuickIMS does not understand.', { raw: text.slice(0, 200) })
    }
    return { ok: true, data }
  } catch {
    if (ctx.signal?.aborted) {
      return fail('aborted', 'Cancelled.', { hint: 'The Web Print SDK may still print what it had already received.' })
    }
    if (!timedOut && await csp.blocked(ctx.base)) {
      // The printer is always saved already (only saved printers can print); this page just predates it.
      return fail('reload', `This page does not allow connections to ${new URL(ctx.base).origin} yet.`, {
        hint: RELOAD_HINT,
      })
    }
    const permission = await ctx.permission()
    if (timedOut) {
      const hints = []
      if (permission === 'prompt') hints.push("If the browser asks to let QuickIMS access this computer's local services, choose Allow.")
      if (ctx.printing) hints.push(MAYBE_PRINTED)
      return fail('timeout', 'No answer from the Web Print SDK.', { hint: hints.join(' ') })
    }
    if (permission === 'denied') return fail('permission', DENIED, { hint: DENIED_HINT })
    if (ctx.answered) return fail('not_running', 'The connection to the Web Print SDK was lost.', { hint: connectionHint(ctx, permission) })
    return fail('not_running', NOT_RUNNING, { hint: connectionHint(ctx, permission) })
  } finally {
    clearTimeout(timer)
    ctx.signal?.removeEventListener('abort', onAbort)
    csp.stop()
  }
}

// requestPrint() + checkResult(): submit the functions, then poll checkStatus while ready/progress.
async function request(ctx, printer, calls, onWait) {
  const id = nextId()
  const sent = await post(ctx, ctx.base + printer, posData(id, calls), printer)
  if (!sent.ok) return sent
  const first = sent.data
  let data = first
  let polls = 0
  while (isPending(data.Result)) {
    if (first.ResponseID === undefined || first.ResponseID === null) {
      return fail('sdk', 'The Web Print SDK sent an answer QuickIMS does not understand.', { result: first.Result })
    }
    // checkResult() polls with the RequestID/ResponseID of the first answer.
    const requestId = Number.isSafeInteger(first.RequestID) ? first.RequestID : id
    if (polls > 0) await sleep(ctx.pollDelays[Math.min(polls - 1, ctx.pollDelays.length - 1)], ctx.signal)
    polls++
    onWait?.(polls, data.Result)
    const inquiry = resultInquiry(requestId, first.ResponseID)
    let r = await post(ctx, ctx.base + printer + '/checkStatus', inquiry, printer)
    if (!r.ok && r.code === 'not_running') { // a poll only reads the result: one retry is harmless
      await sleep(500, ctx.signal)
      r = await post(ctx, ctx.base + printer + '/checkStatus', inquiry, printer)
    }
    if (!r.ok) return r.code === 'timeout' && ctx.printing ? { ...r, hint: MAYBE_PRINTED } : r
    data = r.data
  }
  return describeResult(data.Result, printer)
}

const queues = new Map()
// One job at a time per printer (bxlasync.js printManySequential uses a queue too): the parts of two
// jobs must never interleave. Unexpected exceptions become a result: these functions never reject.
function serialize(key, task) {
  const guarded = () => Promise.resolve().then(task).catch((e) => fail('sdk', `Web Print SDK client error: ${e?.message || e}`))
  const run = (queues.get(key) || Promise.resolve()).then(guarded, guarded)
  const tail = run.then(() => {}, () => {})
  queues.set(key, tail)
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return run
}

// Is the Web Print SDK service answering? Probes a logical name nobody uses: the SDK answers 404
// ("No printers"), nothing listening gives a network error. Call it from a click (it may show the
// browser's local-network prompt).
export async function webprintAvailable(opts = {}) {
  const ctx = context(opts)
  if (ctx.error) return ctx.error
  ctx.deadline = Date.now() + (opts.timeoutMs || 15000)
  const r = await post(ctx, ctx.base + PROBE_NAME, posData(nextId(), [['checkPrinterStatus', []]]), PROBE_NAME)
  if (r.ok || r.code === 'printer_not_found' || r.code === 'http' || r.code === 'sdk') {
    return { ok: true, code: 'ok', result: r.data?.Result ?? null, message: 'Web Print SDK is running on this computer.', hint: '' }
  }
  return r
}

// checkPrinterStatus only (API ref 4-2-3): is the printer connected and free of errors? Prints nothing.
export async function webprintStatus(opts = {}) {
  const ctx = context(opts)
  if (ctx.error) return ctx.error
  const bad = printerError(opts.printer)
  if (bad) return fail('config', bad)
  const printer = opts.printer.trim()
  return serialize(ctx.base + printer, async () => {
    ctx.deadline = Date.now() + (opts.timeoutMs || 30000)
    const r = await request(ctx, printer, [['checkPrinterStatus', []]])
    return r.ok ? { ...r, message: `Printer "${printer}" is ready (Web Print SDK).` } : r
  })
}

// Send ESC/POS bytes (Uint8Array, ArrayBuffer, number[] or Blob) as built by the server. Each request is
// checkPrinterStatus + directPrintHex (API ref 4-2-3, 4-2-5): with a printer error the SDK does not send
// the data. cutPaper is never added: API ref 4-2-6 documents it only as "0: Cut in place, 1: Cut after
// feeding", not which bytes it sends, and the server's stream already ends every piece with the feed-and-cut
// commands of the Command Manual V1.02 (GS V 65 n p.102, BS V 66 n p.120-121); an extra in-place cut would
// cut through the label. A job above maxChunkBytes goes in several requests (splitJob); it stops at the
// first failure.
// Resolves {ok, code, result, message, hint, parts, partsDone, bytes, bytesDone}; never rejects.
export async function webprintSend(opts = {}) {
  const ctx = context(opts)
  if (ctx.error) return ctx.error
  const bad = printerError(opts.printer)
  if (bad) return fail('config', bad)
  const printer = opts.printer.trim()
  const data = await toBytes(opts.bytes).catch(() => null)
  if (!data || !data.length) return fail('config', 'Nothing to print.')
  const parts = splitJob(data, Math.max(64, Number(opts.maxChunkBytes) || MAX_CHUNK_BYTES))
  const total = data.length
  const progress = (p) => { try { opts.onProgress?.({ parts: parts.length, bytes: total, ...p }) } catch { /* UI callback */ } }
  ctx.printing = true
  return serialize(ctx.base + printer, async () => {
    ctx.deadline = Date.now() + (opts.timeoutMs || JOB_TIMEOUT_MS + 30000 * (parts.length - 1))
    let done = 0
    for (let k = 0; k < parts.length; k++) {
      progress({ phase: 'sending', part: k + 1, bytesDone: done })
      const calls = opts.checkStatus === false ? [] : [['checkPrinterStatus', []]]
      calls.push(['directPrintHex', [toHex(parts[k])]])
      const r = await request(ctx, printer, calls, (polls, result) => progress({ phase: 'waiting', part: k + 1, bytesDone: done, polls, result }))
      if (!r.ok) {
        const extra = { parts: parts.length, partsDone: k, bytes: total, bytesDone: done }
        if (k > 0) extra.hint = [r.hint, `Printing stopped after part ${k} of ${parts.length}.`].filter(Boolean).join(' ')
        return { ...r, ...extra }
      }
      done += parts[k].length
    }
    progress({ phase: 'done', part: parts.length, bytesDone: done })
    return {
      ok: true, code: 'ok', result: 'success', message: `Sent to ${printer} through Web Print SDK.`, hint: '',
      parts: parts.length, partsDone: parts.length, bytes: total, bytesDone: done,
    }
  })
}
