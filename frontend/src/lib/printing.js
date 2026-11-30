// Printing for every printer kind, in one place. Every print button in the app goes through here.
//   zpl_tcp, escpos_tcp, escpos_usb  the QuickIMS server sends the job (POST /api/labels/print, ...)
//   escpos_sdk   the server only builds the ESC/POS bytes (/api/labels/escpos, ?bytes=1, format "escpos");
//                this browser sends them to BIXOLON Web Print SDK on this computer (lib/webprint.js)
//   browser, or no printer   a PDF sized to the label opens in a new tab
// The functions throw on failure (ApiError from lib/api.js, PrintError for Web Print SDK problems, both with
// a readable message); toastPrintError() / errorText() show them with the next steps.
import { api, post } from './api'
import { isFramed } from './embedded'
import { toast } from './ui'
import { PROMPT_HINT, webprintPermission, webprintSend, webprintStatus } from './webprint'

export { rollFit, rollLayout, stillCalibrated } from './rollfit'

export const ESCPOS_KINDS = ['escpos_tcp', 'escpos_usb', 'escpos_sdk']
export const SERVER_KINDS = ['zpl_tcp', 'escpos_tcp', 'escpos_usb'] // the QuickIMS server sends the job

export const KIND_LABELS = {
  escpos_tcp: 'BIXOLON SRP receipt/linerless printer - network (ESC/POS, port 9100)',
  escpos_usb: 'BIXOLON SRP receipt/linerless printer - USB on the QuickIMS server',
  escpos_sdk: 'BIXOLON SRP receipt/linerless printer - USB (or serial on Windows) on this computer (BIXOLON Web Print SDK)',
  zpl_tcp: 'Label printer - network (ZPL, port 9100)',
  browser: 'Browser / PDF',
}
// For the Connection select: the words that tell the kinds apart come first, so a closed select on a
// phone still shows which one is chosen; the groups carry the rest (KIND_GROUPS).
export const SHORT_KIND_LABELS = {
  escpos_tcp: 'Network (port 9100)',
  escpos_usb: 'USB on the QuickIMS server',
  escpos_sdk: 'USB on this computer (Web Print SDK)',
  zpl_tcp: 'Label printer - network (ZPL, port 9100)',
  browser: 'Browser / PDF',
}
export const KIND_GROUPS = [
  { label: 'BIXOLON SRP receipt/linerless printer (ESC/POS)', kinds: ['escpos_tcp', 'escpos_usb', 'escpos_sdk'] },
  { label: 'Other printers', kinds: ['zpl_tcp', 'browser'] },
]

/** BIXOLON SRP (ESC/POS raster) printer. */
export const isEscpos = (p) => !!p && ESCPOS_KINDS.includes(p.kind)
/** Prints by itself (not a PDF): the server sends the job, or this browser through Web Print SDK. */
export const printsDirectly = (p) => !!p && (SERVER_KINDS.includes(p.kind) || p.kind === 'escpos_sdk')
/** This browser sends the job (BIXOLON Web Print SDK on this computer). */
export const printsFromBrowser = (p) => p?.kind === 'escpos_sdk'

/** Where the printer is, in a few words: "192.168.1.50:9100", "USB on the server (/dev/usb/lp0)", ... */
export function printerPlace(p) {
  if (!p) return 'PDF'
  const o = p.options || {}
  if (p.kind === 'zpl_tcp' || p.kind === 'escpos_tcp') return `${p.host}:${p.port}`
  if (p.kind === 'escpos_usb') return `USB on the server (${o.device || '/dev/usb/lp0'})`
  if (p.kind === 'escpos_sdk') return `USB on this computer ("${o.sdk_printer || ''}" in Web Print SDK)`
  return 'PDF'
}

/** One line for printer lists: place, language, roll width. */
export function printerSummary(p) {
  if (!p) return ''
  if (p.kind === 'zpl_tcp') return `${printerPlace(p)} · ZPL`
  if (isEscpos(p)) return `${printerPlace(p)} · ESC/POS · ${(p.options || {}).paper_mm || 40} mm roll`
  return 'PDF via browser'
}

export class PrintError extends Error {
  constructor(message, { hint = '', code = '' } = {}) {
    super(message)
    this.hint = hint
    this.code = code
  }
}

/** The message plus the next steps, if the error has any (Web Print SDK errors do). */
export function errorText(e) {
  const message = e?.message || String(e)
  return e?.hint ? `${message} ${e.hint}` : message
}

/** Error toast; when the page must be reloaded first (Web Print SDK address), it gets a Reload button. */
export function toastPrintError(e, prefix = '') {
  const text = (prefix ? `${prefix}: ` : '') + errorText(e)
  const action = e?.code === 'reload' ? { label: 'Reload', run: () => location.reload() } : null
  return toast(text, 'err', { action, duration: e?.hint ? 12000 : 6000 })
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

function openInNewTab(url) {
  const a = document.createElement('a')
  a.href = url
  a.target = '_blank'
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function openPdf(path, body) {
  const res = await api('POST', path, body, { raw: true })
  const url = URL.createObjectURL(await res.blob())
  if (!window.open(url, '_blank')) {
    // Inside a frame on another site (Nextcloud) Chrome opens a blob: address as noopener, so window.open()
    // gives null although the PDF did open - no way to tell that from a blocked pop-up there.
    if (isFramed()) toast('Label PDF opened in a new tab', '', { action: { label: 'Open again', run: () => openInNewTab(url) }, duration: 10000 })
    else toast('Allow pop-ups to open the label PDF', 'warn')
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000)
  return res
}

// The response holds the ESC/POS bytes built by the server; send them through Web Print SDK.
// Call only from a click (Chrome may ask for local network access on the first request). When the browser
// may ask, PROMPT_HINT goes to onPrompt (a dialog shows it next to its busy button) or else into a toast.
async function sendFromBrowser(printer, res, { onPrompt } = {}) {
  const o = printer.options || {}
  const bytes = await res.arrayBuffer()
  if ((await webprintPermission()) === 'prompt') {
    if (onPrompt) onPrompt(PROMPT_HINT)
    else toast(PROMPT_HINT, '', { duration: 8000 })
  }
  const r = await webprintSend({ url: o.sdk_url, printer: o.sdk_printer, bytes, checkStatus: o.status_check !== false })
  if (!r.ok) throw new PrintError(r.message, { hint: r.hint, code: r.code })
  return r
}

/** The labels the server left out of a skip_errors job, from its headers X-Skipped-Count and X-Skipped
 * (ASCII JSON [{"id":90,"code":"7K3M9QX"}], at most 20 entries) -> {list: [{id, code, error}], count}. */
function skippedFromHeaders(res) {
  const count = Number(res?.headers?.get('X-Skipped-Count')) || 0
  let list = []
  try {
    const raw = JSON.parse(res?.headers?.get('X-Skipped') || '[]')
    if (Array.isArray(raw)) {
      list = raw.filter((x) => x && typeof x === 'object').map((x) => ({ id: x.id ?? null, code: String(x.code || ''), error: String(x.error || '') }))
    }
  } catch {
    /* no list: only the count is known */
  }
  return { list, count: Math.max(count, list.length) }
}

/** The targets that were printed: all but the skipped ones (matched by id, or by code for targets given by code). */
function printedTargets(targets, skipped) {
  if (!skipped.length) return targets
  const ids = new Set(skipped.map((s) => s.id).filter((id) => id !== null && id !== undefined))
  const codes = new Set(skipped.map((s) => String(s.code || '').toUpperCase()).filter(Boolean))
  return targets.filter((t) => !(t.id !== null && t.id !== undefined ? ids.has(t.id) : codes.has(String(t.code || '').toUpperCase())))
}

/**
 * Print labels for items / locations.
 *   template_id: the template chosen in the print dialog or by a workflow - it wins over everything; null =
 *     Automatic (the item's status, category or type template, ...).
 *   fallback_template_id: this device's default template ("Use as default on this device"); it ranks below
 *     status and category templates. Automatic prints (workflows, the item form) send none.
 *   skip_errors: print the other labels when one cannot be printed (not found, no template, does not render
 *     or fit); the skipped ones are returned. Without it one bad label fails the whole job, as before.
 * Network and server-USB printers print from the server; Web Print SDK printers from this browser (then the
 * printed labels are recorded with /api/labels/printed); without a direct printer a PDF opens, which sends no
 * printer_id, so PDFs keep ignoring printer default templates.
 * @param {{printer: object|null, targets: {type: string, id?: number, code?: string}[], template_id?: number|null,
 *   fallback_template_id?: number|null, copies?: number, skip_errors?: boolean, onPrompt?: (hint: string) => void}} job
 * @returns {Promise<{pdf: boolean, labels: number, skipped: {id: number|null, code: string, error: string}[],
 *   skippedCount: number, message: string}>} labels: labels printed (copies included); skipped: the labels left
 *   out (error '' when the server names only the code: PDF and Web Print SDK jobs); skippedCount: how many
 *   were left out (the server lists at most 20 of them in a PDF or Web Print SDK job)
 */
export async function printLabels({ printer, targets, template_id = null, fallback_template_id = null, copies = 1, skip_errors = false, onPrompt = null }) {
  const choice = { template_id: template_id || undefined }
  if (fallback_template_id) choice.fallback_template_id = fallback_template_id
  if (skip_errors) choice.skip_errors = true
  const done = (pdf, labels, list, count, message) => {
    const more = count ? ` · ${count} not printed` : ''
    return { pdf, labels, skipped: list, skippedCount: count, message: message ? message + more : '' }
  }
  if (!printsDirectly(printer)) {
    const res = await openPdf('/api/labels/render', { targets, ...choice, format: 'pdf', copies, dpi: printer?.dpi || 300 })
    const { list, count } = skippedFromHeaders(res)
    return done(true, Math.max(0, targets.length - count) * copies, list, count, '')
  }
  const body = { printer_id: printer.id, targets, ...choice, copies }
  let labels
  let list = []
  let count = 0
  if (printsFromBrowser(printer)) {
    const res = await api('POST', '/api/labels/escpos', body, { raw: true })
    ;({ list, count } = skippedFromHeaders(res))
    labels = Number(res.headers.get('X-Labels')) || Math.max(0, targets.length - count) * copies
    await sendFromBrowser(printer, res, { onPrompt })
    // The Web Print SDK printed it: only now does the item history record the print, of the labels that were
    // printed. Recording is best effort - a print that is done must not turn into an error.
    const printed = printedTargets(targets, list)
    if (printed.length) await post('/api/labels/printed', { ...body, targets: printed }).catch(() => {})
  } else {
    const r = await post('/api/labels/print', body)
    labels = r.labels
    list = (Array.isArray(r.skipped) ? r.skipped : []).map((s) => ({ ...s, id: s.id ?? null, code: String(s.code || ''), error: String(s.error || '') }))
    count = list.length
  }
  return done(false, labels, list, count, `Sent ${plural(labels, 'label')} to ${printer.name}`)
}

/**
 * Pre-printed labels with new, reserved codes.
 * @param {{printer: object|null, count: number, template_id?: number, item_type_id?: number, location_type_id?: number, prefix?: string}} job
 * @returns {Promise<{pdf: boolean, batch: string|null, codes: string[]|null, labels: number, message: string}>}
 */
export async function printBlank({ printer, ...body }) {
  if (!printsDirectly(printer)) {
    const res = await openPdf('/api/labels/blank', { ...body, format: 'pdf', dpi: 300 })
    return { pdf: true, batch: res.headers.get('X-Batch'), codes: null, labels: body.count, message: '' }
  }
  if (printsFromBrowser(printer)) {
    const res = await api('POST', '/api/labels/blank', { ...body, printer_id: printer.id, format: 'escpos' }, { raw: true })
    const labels = Number(res.headers.get('X-Labels')) || body.count
    const batch = res.headers.get('X-Batch')
    await sendFromBrowser(printer, res)
    return { pdf: false, batch, codes: null, labels, message: `${plural(labels, 'label')} sent to ${printer.name}` }
  }
  const r = await post('/api/labels/blank', { ...body, printer_id: printer.id })
  return { pdf: false, batch: r.batch, codes: r.codes, labels: r.codes.length, message: `${plural(r.codes.length, 'label')} sent to ${printer.name}` }
}

const ACTIONS = { test: 'Test label', calibrate: 'Alignment print', 'feed-cut': 'Feed & cut' }

/**
 * Printer maintenance prints: 'test' (sample of the default template), 'calibrate' (alignment frame, ESC/POS
 * only) or 'feed-cut' (feed to the cutter and cut, ESC/POS only).
 * @returns {Promise<{ok: true, status: object|null, message: string}>}
 */
export async function printerAction(printer, action, { onPrompt = null } = {}) {
  if (!ACTIONS[action]) throw new Error(`Unknown printer action ${action}`)
  let status = null
  if (printsFromBrowser(printer)) {
    const res = await api('POST', `/api/printers/${printer.id}/${action}?bytes=1`, undefined, { raw: true })
    await sendFromBrowser(printer, res, { onPrompt })
  } else {
    status = (await post(`/api/printers/${printer.id}/${action}`))?.status ?? null
  }
  return { ok: true, status, message: `${ACTIONS[action]} sent to ${printer.name}` }
}

/**
 * Is the printer reachable and ready? Prints nothing.
 * Server printers: {ok, message, reachable?, status?, model?, firmware?}; Web Print SDK: {ok, message, hint, code}.
 */
export async function checkPrinter(printer) {
  if (printsFromBrowser(printer)) {
    const o = printer.options || {}
    const r = await webprintStatus({ url: o.sdk_url, printer: o.sdk_printer })
    return { ok: r.ok, message: r.message, hint: r.hint || '', code: r.code, browser: true }
  }
  return post(`/api/printers/${printer.id}/check`)
}

/** The DLE EOT status of a check as words: "ready", "cover open, out of paper", ... (null = unknown). */
export function statusText(st) {
  if (!st) return null
  const out = []
  if (st.cover_open) out.push('cover open')
  if (st.paper_end) out.push('out of paper')
  if (st.cutter_error) out.push('cutter error')
  if (st.error && !out.length) out.push('error')
  if (st.feed_button) out.push('paper is being fed with the FEED button')
  return out.length ? out.join(', ') : 'ready'
}

