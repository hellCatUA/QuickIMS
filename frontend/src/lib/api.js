// Small fetch wrapper: JSON in/out, CSRF header, readable errors, offline detection.
import { reactive } from 'vue'

export const net = reactive({ online: navigator.onLine, lastError: null })
let csrfToken = null
let onUnauthorized = null

// A reverse proxy (Nginx Proxy Manager) answers 502/503/504 itself while QuickIMS is stopped, restarting
// or updating. That is "server unreachable", like a failed connection: lookups use this device's copy,
// operations wait in the queue. QuickIMS marks its own responses with X-QuickIMS - its own 502 (a printer
// that cannot be reached) carries a JSON detail and stays a normal error.
const GATEWAY_ERRORS = [502, 503, 504]
// Requests are numbered as they start. An answer puts the app back online only when its request started after the
// newest one that found QuickIMS unreachable: a slow answer to an older request (sent before QuickIMS went away) says
// nothing about now, and would hide the Offline indicator that a newer failure has just shown.
let started = 0
let failedAt = 0

export function setCsrf(token) {
  csrfToken = token
}
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn
}

export class ApiError extends Error {
  constructor(status, message, fieldErrors = null, httpStatus = status) {
    super(message)
    this.status = status
    this.fieldErrors = fieldErrors
    this.offline = status === 0
    this.httpStatus = httpStatus // what the proxy answered when status is 0 (502 ...), else = status
  }
}

/** A readable message for an error without a QuickIMS JSON detail. HTTP/2 has no status text. */
function statusMessage(status, type) {
  if (status === 500) return 'Server error (500). Details are in the server log: docker compose logs quickims'
  if (GATEWAY_ERRORS.includes(status)) return `QuickIMS server is not reachable through the proxy (${status}) - it may be restarting`
  if (status === 413) return 'The file is too large for the server or the reverse proxy (413)'
  if (status === 403 && type.includes('html')) return 'The reverse proxy blocked this request (403)'
  if (status === 429) return 'Too many requests (429) - wait a moment and try again'
  return `Request failed (HTTP ${status})`
}

// While QuickIMS cannot be reached, ask /healthz now and then: the first answer from QuickIMS itself
// puts the app back online, so lookups and the queue use the server again without a reload.
let watchTimer = null
function watchServer() {
  if (watchTimer) return
  let delay = 3000
  const tick = async () => {
    try {
      if (navigator.onLine !== false) {
        const r = await fetch('/healthz', { cache: 'no-store', credentials: 'same-origin' })
        if (r.ok && r.headers.has('x-quickims')) {
          watchTimer = null
          net.online = true
          return
        }
      }
    } catch {
      /* still unreachable */
    }
    delay = Math.min(delay * 2, 30000)
    watchTimer = setTimeout(tick, delay)
  }
  watchTimer = setTimeout(tick, delay)
}

function unreachable(message, httpStatus = 0, at = started) {
  failedAt = Math.max(failedAt, at)
  net.online = false
  watchServer()
  return new ApiError(0, message, null, httpStatus)
}

function messageFrom(detail, fallback) {
  if (!detail) return fallback
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail.map((d) => `${(d.loc || []).filter((p) => p !== 'body').join('.')}: ${d.msg}`).join('; ')
  }
  if (detail.message) return detail.message
  return fallback
}

export function qs(params) {
  if (!params) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) v.forEach((x) => sp.append(k, x))
    else sp.append(k, v)
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export async function api(method, path, body, { raw = false, headers = {}, signal } = {}) {
  const h = { ...headers }
  let payload
  if (body instanceof FormData) payload = body
  else if (body !== undefined) {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  if (method !== 'GET' && csrfToken) h['X-CSRF-Token'] = csrfToken
  const at = ++started
  let res
  try {
    res = await fetch(path, { method, headers: h, body: payload, credentials: 'same-origin', signal })
  } catch (e) {
    if (e.name === 'AbortError') throw e
    throw unreachable('No connection to the server', 0, at)
  }
  if (GATEWAY_ERRORS.includes(res.status) && !res.headers.has('x-quickims')) {
    // the proxy's own error page (HTML), not QuickIMS
    throw unreachable(`QuickIMS server is not reachable (the proxy answered ${res.status}) - it may be restarting`, res.status, at)
  }
  if (at > failedAt) net.online = true
  if (res.status === 401 && onUnauthorized && !path.startsWith('/api/auth/')) onUnauthorized()
  if (!res.ok && !(raw && res.status === 304)) {
    const type = res.headers.get('content-type') || ''
    let detail = null
    try {
      detail = (await res.json()).detail
    } catch {
      /* not JSON: an error page of the server or of the reverse proxy */
    }
    const fieldErrors = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail.errors || null : null
    throw new ApiError(res.status, messageFrom(detail, statusMessage(res.status, type)), fieldErrors)
  }
  if (raw) return res
  if (res.status === 204) return null
  const type = res.headers.get('content-type') || ''
  return type.includes('application/json') ? res.json() : res.text()
}

export const get = (path, params, opts) => api('GET', path + qs(params), undefined, opts)
export const post = (path, body, opts) => api('POST', path, body ?? {}, opts)
export const put = (path, body, opts) => api('PUT', path, body ?? {}, opts)
export const patch = (path, body, opts) => api('PATCH', path, body ?? {}, opts)
export const del = (path, opts) => api('DELETE', path, undefined, opts)

export async function blobOf(method, path, body) {
  const res = await api(method, path, body, { raw: true })
  return res.blob()
}

window.addEventListener('online', () => (net.online = true))
window.addEventListener('offline', () => (net.online = false))
