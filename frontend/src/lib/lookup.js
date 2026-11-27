import { get, net } from './api'
import { localLookup } from './offline/codeindex'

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
