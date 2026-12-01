// Operation queue. Every workflow action goes through here: it is stored on the device first,
// sent immediately when the server is reachable, and retried later when it is not. Each
// operation has a UUID, so the server never applies it twice.
import { reactive, watch } from 'vue'
import { api, net } from '../api'
import { uuid } from '../ui'
import { noteEntity } from './codeindex'
import { kvGet, kvSet, queueAll, queueDelete, queuePut } from './idb'

export const queue = reactive({
  items: [], // ops not yet applied: status 'pending' | 'error'
  recent: [], // last applied ops (this session)
  flushing: false,
  authRequired: false,
  lastError: null,
  get pending() {
    return this.items.filter((o) => o.status === 'pending').length
  },
  get errors() {
    return this.items.filter((o) => o.status === 'error').length
  },
})

const SUBMIT_TIMEOUT_MS = 15000 // a caller waits this long for the first answer, then hears 'queued'
const DISCARDED_KEY = 'queue.discarded' // IndexedDB kv: ids of ops discarded under Sync (Quick scan does not re-send them)
const DISCARDED_MAX = 500

const waiters = new Map() // op id -> [resolve]
const discardedHere = new Set() // ops discarded under Sync since this page loaded (opState() says so)
let retryTimer = null
let backoff = 5000

// `created` orders the queue (queueAll() sorts by it), so it strictly increases on this device - also across a reload:
// it starts above the newest stored op. Ops are then sent in the order they were made.
let lastCreated = 0
function nextCreated() {
  lastCreated = Math.max(Date.now(), lastCreated + 0.001)
  return lastCreated
}

export async function loadQueue() {
  const stored = await queueAll().catch(() => [])
  for (const o of stored) if (Number(o.created) > lastCreated) lastCreated = Number(o.created)
  // an op submitted while the stored ones were read stays (it is stored too, or about to be)
  const ids = new Set(stored.map((o) => o.id))
  queue.items = [...stored, ...queue.items.filter((o) => !ids.has(o.id))]
}

function newOp({ id, type, payload, label = '', performed_at }) {
  return {
    id: id || uuid(), type, payload, label: label || '', performed_at: performed_at || new Date().toISOString(),
    created: nextCreated(), status: 'pending', error: null, attempts: 0,
  }
}

/** The first outcome of an op ({status, result?, error?}), or {status: 'queued'} after `ms`. Registered before the op is
 * stored, so an answer that arrives early (a flush that was already running) is not missed. */
function waitFor(id, ms = SUBMIT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let timer = null
    const done = (outcome) => {
      clearTimeout(timer)
      resolve(outcome)
    }
    if (!waiters.has(id)) waiters.set(id, [])
    waiters.get(id).push(done)
    timer = setTimeout(() => {
      const list = waiters.get(id)
      const i = list ? list.indexOf(done) : -1
      if (i >= 0) list.splice(i, 1)
      if (list && !list.length) waiters.delete(id)
      resolve({ status: 'queued' })
    }, ms)
  })
}

function settle(id, outcome) {
  const list = waiters.get(id)
  if (!list) return
  waiters.delete(id)
  for (const done of list) done(outcome)
}

/**
 * Store an operation and try to send it. Resolves with
 * {status: 'applied'|'duplicate'|'error'|'queued', result?, error?, opId}.
 * "queued" means the server was unreachable - it will be sent automatically later.
 */
export async function submitOp(type, payload, label = '') {
  const op = newOp({ type, payload, label })
  const done = waitFor(op.id)
  queue.items.push(op)
  await queuePut(op).catch(() => {})
  flush()
  const outcome = await done
  return { ...outcome, opId: op.id }
}

/**
 * Store several operations with ids the caller chose (and saved first, e.g. Quick scan's batch) and send them: one
 * IndexedDB write per op, strictly increasing `created` in list order, one flush (25 ops per request). Plays no sound.
 * list: [{id, type, payload, label, performed_at?}]. An id that is already in the queue is not stored again (its
 * outcome is awaited); one that was applied in this session answers 'applied' with its result; one in the queue with an
 * error answers 'error' (Retry is under Sync). Re-sending an id discarded under Sync takes it off that list.
 * Options: onStored(opId) once an op is stored on this device; onResult({opId, status, result?, error?}) as each first
 * outcome arrives; timeoutMs (15 s).
 * -> [{opId, status: 'applied'|'duplicate'|'error'|'queued', result?, error?}] in list order, once every op has an
 *    outcome or after timeoutMs ('queued' for the rest).
 */
export async function submitOps(list, { onStored, onResult, timeoutMs = SUBMIT_TIMEOUT_MS } = {}) {
  const entries = (Array.isArray(list) ? list : []).filter((e) => e && typeof e === 'object')
  const outcomes = new Array(entries.length)
  const report = (i, outcome) => {
    outcomes[i] = outcome
    try {
      onResult?.(outcome)
    } catch (e) {
      console.error('submitOps: onResult failed', e)
    }
  }
  const stored = (id) => {
    try {
      onStored?.(id)
    } catch (e) {
      console.error('submitOps: onStored failed', e)
    }
  }
  const inQueue = new Map(queue.items.map((o) => [o.id, o]))
  const first = new Map() // op id -> {at: index of its first entry, done: settles with that entry} (an id given twice is one op)
  const waits = []
  const fresh = []
  entries.forEach((e, i) => {
    const id = String(e.id || '') || uuid()
    if (first.has(id)) {
      const { at, done } = first.get(id)
      waits.push(done.then(() => report(i, { ...outcomes[at] })))
      return
    }
    const waiting = inQueue.get(id)
    const applied = waiting ? null : queue.recent.find((o) => o.id === id)
    let done = Promise.resolve()
    if (applied) report(i, { opId: id, status: 'applied', result: applied.result })
    else if (waiting?.status === 'error') report(i, { opId: id, status: 'error', error: waiting.error })
    else {
      done = waitFor(id, timeoutMs).then((o) => report(i, { ...o, opId: id }))
      waits.push(done)
      if (waiting) stored(id)
      else fresh.push(newOp({ id, type: e.type, payload: e.payload, label: e.label, performed_at: e.performed_at }))
    }
    first.set(id, { at: i, done })
  })
  if (fresh.length) {
    for (const op of fresh) queue.items.push(op)
    const ids = new Set(fresh.map((op) => op.id))
    for (const id of ids) discardedHere.delete(id)
    await Promise.all([
      ...fresh.map((op) => queuePut(op).catch(() => {}).then(() => stored(op.id))),
      updateDiscarded((old) => (old.some((x) => ids.has(x)) ? old.filter((x) => !ids.has(x)) : null)),
    ])
  }
  if (waits.length) flush()
  await Promise.all(waits)
  return outcomes
}

/** Current state of an operation: 'pending' | 'error' | 'applied' | 'discarded' (under Sync, since this page loaded) |
 * null (unknown). */
export function opState(id) {
  const op = queue.items.find((o) => o.id === id)
  if (op) return { status: op.status, error: op.error }
  const done = queue.recent.find((o) => o.id === id)
  if (done) return { status: 'applied', result: done.result }
  if (discardedHere.has(id)) return { status: 'discarded' }
  return null
}

let flushPromise = null
export function flush() {
  if (flushPromise) {
    // run again after the current pass so newly added ops are not missed
    return flushPromise.then(() => (queue.pending ? flush() : undefined))
  }
  flushPromise = doFlush().finally(() => {
    flushPromise = null
  })
  return flushPromise
}

async function doFlush() {
  queue.flushing = true
  try {
    for (;;) {
      const batch = queue.items.filter((o) => o.status === 'pending').slice(0, 25)
      if (!batch.length) break
      let res
      try {
        res = await api('POST', '/api/ops', {
          ops: batch.map((o) => ({ id: o.id, type: o.type, payload: o.payload, performed_at: o.performed_at })),
        })
      } catch (e) {
        queue.lastError = e.message
        if (e.status === 401) queue.authRequired = true
        // nothing is sent now: every op that waits hears so at once (not only this request's 25)
        for (const o of queue.items) if (o.status === 'pending') settle(o.id, { status: 'queued', error: e.message })
        scheduleRetry()
        return
      }
      queue.authRequired = false
      backoff = 5000
      let retry = false
      for (const r of res.results) {
        const op = queue.items.find((o) => o.id === r.id)
        if (!op) continue
        if (r.status === 'applied' || r.status === 'duplicate') {
          queue.items.splice(queue.items.indexOf(op), 1)
          queueDelete(op.id).catch(() => {})
          queue.recent.unshift({ ...op, status: 'applied', result: r.result, appliedAt: new Date().toISOString() })
          if (queue.recent.length > 50) queue.recent.pop()
          noteEntity(r.result)
          settle(op.id, { status: r.status, result: r.result })
        } else if (r.retry) {
          op.attempts += 1
          settle(op.id, { status: 'queued', error: r.error })
          retry = true
        } else {
          op.status = 'error'
          op.error = r.error
          op.attempts += 1
          queuePut(op).catch(() => {})
          settle(op.id, { status: 'error', error: r.error })
        }
      }
      if (retry) {
        // the rest of this answer is taken; the op the server asked to retry goes again later, not in a tight loop
        scheduleRetry()
        return
      }
    }
  } finally {
    queue.flushing = false
  }
}

function scheduleRetry() {
  clearTimeout(retryTimer)
  retryTimer = setTimeout(() => flush(), backoff)
  backoff = Math.min(backoff * 2, 60000)
}

export async function retryOp(id) {
  const op = queue.items.find((o) => o.id === id)
  if (!op) return
  op.status = 'pending'
  op.error = null
  await queuePut(op).catch(() => {})
  return flush()
}

// queue.discarded: read-modify-write of one kv entry, serialized so two discards in a row both count.
let discardChain = Promise.resolve()
function updateDiscarded(change) {
  discardChain = discardChain
    .then(async () => {
      const old = await kvGet(DISCARDED_KEY).catch(() => null)
      const next = change(Array.isArray(old) ? old.filter((x) => typeof x === 'string') : [])
      if (next) await kvSet(DISCARDED_KEY, next.slice(-DISCARDED_MAX))
    })
    .catch(() => {})
  return discardChain
}

/** Ids of the operations discarded under Sync on this device (the last 500). -> Set */
export async function discardedIds() {
  await discardChain
  const list = await kvGet(DISCARDED_KEY).catch(() => null)
  return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [])
}

/** Drop an operation without sending it; its id is remembered in queue.discarded (Quick scan's resume reads it). */
export async function discardOp(id) {
  const i = queue.items.findIndex((o) => o.id === id)
  if (i >= 0) queue.items.splice(i, 1)
  discardedHere.add(id)
  await queueDelete(id).catch(() => {})
  await updateDiscarded((old) => [...old.filter((x) => x !== id), id])
}

export function startAutoSync() {
  window.addEventListener('online', () => flush())
  // back from "server unreachable" (QuickIMS restarted behind the proxy): send what waits right away
  watch(() => net.online, (on) => on && queue.pending && flush())
  setInterval(() => {
    if (queue.pending && net.online) flush()
  }, 30000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && queue.pending) flush()
  })
}
