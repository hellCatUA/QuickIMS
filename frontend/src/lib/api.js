// Small fetch wrapper: JSON in/out, CSRF header, readable errors, offline detection.
import { reactive } from 'vue'

export const net = reactive({ online: navigator.onLine, lastError: null })
let csrfToken = null
let onUnauthorized = null

export function setCsrf(token) {
  csrfToken = token
}
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn
}

export class ApiError extends Error {
  constructor(status, message, fieldErrors = null) {
    super(message)
    this.status = status
    this.fieldErrors = fieldErrors
    this.offline = status === 0
  }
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
  let res
  try {
    res = await fetch(path, { method, headers: h, body: payload, credentials: 'same-origin', signal })
  } catch (e) {
    if (e.name === 'AbortError') throw e
    net.online = false
    throw new ApiError(0, 'No connection to the server')
  }
  net.online = true
  if (res.status === 401 && onUnauthorized && !path.startsWith('/api/auth/')) onUnauthorized()
  if (!res.ok) {
    let detail = null
    try {
      detail = (await res.json()).detail
    } catch {
      /* not JSON */
    }
    const fieldErrors = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail.errors || null : null
    throw new ApiError(res.status, messageFrom(detail, `${res.status} ${res.statusText}`), fieldErrors)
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
