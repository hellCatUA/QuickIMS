// Operation queue. Every workflow action goes through here: it is stored on the device first,
// sent immediately when the server is reachable, and retried later when it is not. Each
// operation has a UUID, so the server never applies it twice.
import { reactive, watch } from 'vue'
import { api, net } from '../api'
import { uuid } from '../ui'
import { noteEntity } from './codeindex'
import { queueAll, queueDelete, queuePut } from './idb'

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

const waiters = new Map() // op id -> resolve
let retryTimer = null
let backoff = 5000

export async function loadQueue() {
  queue.items = await queueAll().catch(() => [])
}

/**
 * Store an operation and try to send it. Resolves with
 * {status: 'applied'|'duplicate'|'error'|'queued', result?, error?}.
 * "queued" means the server was unreachable - it will be sent automatically later.
 */
export async function submitOp(type, payload, label = '') {
  const op = {
    id: uuid(), type, payload, label, performed_at: new Date().toISOString(),
    created: Date.now() + Math.random() / 1000, status: 'pending', error: null, attempts: 0,
  }
  queue.items.push(op)
  await queuePut(op).catch(() => {})
  const done = new Promise((resolve) => waiters.set(op.id, resolve))
  flush()
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ status: 'queued' }), 15000))
  const outcome = await Promise.race([done, timeout])
  return { ...outcome, opId: op.id }
}

/** Current state of an operation: 'pending' | 'error' | 'applied' | null (unknown). */
export function opState(id) {
  const op = queue.items.find((o) => o.id === id)
  if (op) return { status: op.status, error: op.error }
  const done = queue.recent.find((o) => o.id === id)
  if (done) return { status: 'applied', result: done.result }
  return null
}

function settle(id, outcome) {
  const resolve = waiters.get(id)
  if (resolve) {
    waiters.delete(id)
    resolve(outcome)
  }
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
        for (const o of batch) settle(o.id, { status: 'queued', error: e.message })
        scheduleRetry()
        return
      }
      queue.authRequired = false
      backoff = 5000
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
          scheduleRetry()
          return
        } else {
          op.status = 'error'
          op.error = r.error
          op.attempts += 1
          queuePut(op).catch(() => {})
          settle(op.id, { status: 'error', error: r.error })
        }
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

export async function discardOp(id) {
  const i = queue.items.findIndex((o) => o.id === id)
  if (i >= 0) queue.items.splice(i, 1)
  await queueDelete(id).catch(() => {})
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
