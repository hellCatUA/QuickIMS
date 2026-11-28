// Minimal IndexedDB helpers. Falls back to memory when IndexedDB is unavailable
// (e.g. some private-browsing modes) so the app still works, just without persistence.
const DB_NAME = 'quickims'
const VERSION = 1
let dbPromise = null
const memory = { kv: new Map(), queue: new Map() }

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null)
      let req
      try {
        req = indexedDB.open(DB_NAME, VERSION)
      } catch {
        return resolve(null)
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv')
        if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    })
  }
  return dbPromise
}

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const s = t.objectStore(store)
    const req = fn(s)
    t.oncomplete = () => resolve(req?.result)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  })
}

export async function kvGet(key) {
  const db = await open()
  if (!db) return memory.kv.get(key)
  return tx(db, 'kv', 'readonly', (s) => s.get(key))
}
export async function kvSet(key, value) {
  const db = await open()
  if (!db) return void memory.kv.set(key, value)
  return tx(db, 'kv', 'readwrite', (s) => s.put(value, key))
}
export async function queuePut(op) {
  const db = await open()
  if (!db) return void memory.queue.set(op.id, op)
  return tx(db, 'queue', 'readwrite', (s) => s.put(JSON.parse(JSON.stringify(op))))
}
export async function queueDelete(id) {
  const db = await open()
  if (!db) return void memory.queue.delete(id)
  return tx(db, 'queue', 'readwrite', (s) => s.delete(id))
}
export async function queueAll() {
  const db = await open()
  const rows = db ? await tx(db, 'queue', 'readonly', (s) => s.getAll()) : [...memory.queue.values()]
  return (rows || []).sort((a, b) => a.created - b.created)
}
export async function storageIsPersistent() {
  return !!(await open())
}
