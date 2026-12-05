import { get, net, post } from './api'
import { localLookup, localLookupMany } from './offline/codeindex'

/** Look a scanned code up on the server, or on this device when offline. */
export async function lookupCode(code) {
  if (net.online) {
    try {
      return await get('/api/lookup', { code })
    } catch (e) {
      if (!e.offline) throw e
    }
  }
  return localLookup(code)
}

const BATCH_MAX = 200 // the server takes 1-200 codes per request

/**
 * Look many scanned values up at once (Quick scan checks its rows this way): POST /api/lookup/batch with up to `chunk`
 * codes per request (50), or this device's copy when the server cannot be reached.
 * -> {results: {code: {items: [{id, code, name, kind}], location, item_type, reserved}}, offline}: one entry per
 * distinct code, keyed exactly as given; offline true = answered from this device's copy (then also reserved_known).
 */
export async function lookupMany(codes, { chunk = 50 } = {}) {
  const list = [...new Set((Array.isArray(codes) ? codes : []).filter((c) => typeof c === 'string' && c.trim()))]
  if (!list.length) return { results: {}, offline: !net.online }
  const size = Math.max(1, Math.min(BATCH_MAX, Math.round(Number(chunk)) || 50))
  if (net.online) {
    try {
      const results = {}
      for (let i = 0; i < list.length; i += size) {
        const res = await post('/api/lookup/batch', { codes: list.slice(i, i + size) })
        Object.assign(results, res?.results || {})
      }
      return { results, offline: false }
    } catch (e) {
      if (!e.offline) throw e
    }
  }
  return localLookupMany(list)
}

/** Resolve a scan to exactly one entity of the wanted kinds, or explain why not. */
export async function resolveOne(code, kinds = ['item', 'location']) {
  const res = await lookupCode(code)
  const hits = (res.matches || []).filter((m) => kinds.includes(m.entity_type))
  if (hits.length === 1) return { hit: hits[0], res }
  if (hits.length > 1) {
    const internal = hits.filter((m) => m.match === 'internal')
    if (internal.length === 1) return { hit: internal[0], res }
    return { error: `${code} matches ${hits.length} records - scan the QR label instead`, res }
  }
  return { error: null, res }
}
