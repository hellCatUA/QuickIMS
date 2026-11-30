// Scanning sessions and the "Already scanned" (double scan) sound (design F5).
// A session remembers what was scanned in one place - a Quick scan batch, a workflow run, the open item form, the audited
// location, the Free mode list - by keys, so a repeat is recognized and not acted on twice. What counts as "the same"
// is the place's choice: identity values (identityKey(kind, value), see lib/scan/materialize.js identityOf()), the
// resolved item, or the normalized text. Plain JavaScript; sessions live in memory (Quick scan rebuilds its own from
// the saved batch).
import { normalizeIdentifier } from '../codes.js'
import { feedback, feedbackSettings } from '../ui.js'

/** The key of one identity value: `${kind}:${normalized value}` (normalized as the server does for that kind). */
export function identityKey(kind, value) {
  return `${kind}:${normalizeIdentifier(String(value ?? ''), kind)}`
}

const listOf = (keys) => (Array.isArray(keys) ? keys : keys === null || keys === undefined || keys === '' ? [] : [keys]).filter((k) => k !== null && k !== undefined && k !== '')

/**
 * A new, empty session:
 * - check(keys) -> {count, ref} when one of the keys was noted before (the first such key in the given order), else
 *   null. A hit counts as a repeat: count = how often that ref has been scanned in this session, this scan included
 *   (2 on the first repeat).
 * - note(keys, ref): remember the keys for ref (a row key, an item id, ...); a key noted before for another ref moves.
 * - forget(ref): drop ref and all its keys (a removed row, a cleared field, a failed op).
 * - clear(): drop everything.
 * - size: the number of keys remembered.
 * keys: one key or an array of keys (strings).
 */
export function createScanSession() {
  const byKey = new Map() // key -> ref
  const counts = new Map() // ref -> scans of it in this session
  return {
    check(keys) {
      for (const key of listOf(keys)) {
        if (!byKey.has(key)) continue
        const ref = byKey.get(key)
        const count = (counts.get(ref) || 1) + 1
        counts.set(ref, count)
        return { count, ref }
      }
      return null
    },
    note(keys, ref) {
      for (const key of listOf(keys)) byKey.set(key, ref)
      if (!counts.has(ref)) counts.set(ref, 1)
    },
    forget(ref) {
      for (const [key, r] of [...byKey]) if (r === ref) byKey.delete(key)
      counts.delete(ref)
    },
    clear() {
      byKey.clear()
      counts.clear()
    },
    get size() {
      return byKey.size
    },
  }
}

/**
 * The sound of a repeat in a place: the double sound when This device → Feedback → "Play it in" has that place ticked,
 * else the sound the place played before (feedback[otherwise]; '' or null = none). The double sound replaces the
 * outcome sound of that scan. place: receive | workflows | audit | count (Free mode) | item_form | scan.
 * source: the scan bus name of the repeated scan. -> true when the double sound was asked for
 */
export function doubleScan(place, source = '', otherwise = 'ok') {
  if (feedbackSettings().double.where[place] !== false) {
    feedback.double(source)
    return true
  }
  if (otherwise && otherwise !== 'flash' && typeof feedback[otherwise] === 'function') feedback[otherwise](source)
  return false
}
