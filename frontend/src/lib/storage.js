// This browser's localStorage without exceptions.
// Inside a frame on another site (QuickIMS in Nextcloud) the browser can deny QuickIMS all site data: a
// cookie exception for the site, Firefox's "All third-party cookies", or all cookies blocked. Then merely
// reading window.localStorage throws a SecurityError, and one such read while the app starts kept the whole
// app from starting (a blank frame). Here reads give the fallback and writes do nothing: preferences are
// just not remembered in that frame.

function area() {
  try {
    return window.localStorage || null
  } catch {
    return null
  }
}

/** The stored string, or null (nothing stored, or no storage here). */
export function readLocal(key) {
  try {
    const s = area()
    return s ? s.getItem(key) : null
  } catch {
    return null
  }
}

/** Store a string. -> false when the browser denies storage (or it is full). */
export function writeLocal(key, value) {
  try {
    const s = area()
    if (!s) return false
    s.setItem(key, String(value))
    return true
  } catch {
    return false
  }
}

/** A stored JSON value, or ``fallback`` when there is none or it does not parse. */
export function readLocalJSON(key, fallback) {
  const raw = readLocal(key)
  if (raw === null || raw === '') return fallback
  try {
    const value = JSON.parse(raw)
    return value === null || value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

export function writeLocalJSON(key, value) {
  return writeLocal(key, JSON.stringify(value))
}
