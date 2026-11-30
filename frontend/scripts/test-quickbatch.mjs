// node scripts/test-quickbatch.mjs - what Quick scan in Receive stands on (design F2): the operation queue
// (lib/offline/queue.js: submitOps() with the caller's op ids, the monotonic `created`, discardOp() and queue.discarded),
// the offline code index (lib/offline/codeindex.js: the reserved codes, identifiers learned from receive results, the
// identity values of receive ops still queued, the batch lookup from this device's copy) and lookupMany() (lib/lookup.js).
// Plain node:assert against a fake server (fetch) and the in-memory IndexedDB fallback; no browser, no network.
import assert from 'node:assert/strict'
import { register } from 'node:module'

// ---- browser stand-ins, installed before any app module loads --------------------------------
const memory = new Map()
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
}
globalThis.window = { localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {} }

// The fake server: every request is recorded; `server.down` = the server cannot be reached (a failed fetch).
const server = { calls: [], down: false, hold: null, routes: {} }
globalThis.fetch = async (path, opts = {}) => {
  const call = { path: String(path), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined }
  server.calls.push(call)
  if (server.hold) await server.hold
  if (server.down) throw new TypeError('Failed to fetch')
  const route = Object.keys(server.routes).find((p) => call.path.startsWith(p))
  const out = route ? await server.routes[route](call) : { status: 404, body: { detail: 'Not found' } }
  return new Response(JSON.stringify(out.body ?? null), {
    status: out.status || 200,
    headers: { 'content-type': 'application/json', 'x-quickims': '1', ...(out.headers || {}) },
  })
}

// The app's modules import each other without file extensions (Vite style) and read the courier data through the Vite
// alias @couriers (lib/tracking.js); JSON files load as modules.
const COURIERS = new URL('../../backend/app/data/couriers/', import.meta.url).href
const HOOKS = `
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@couriers/')) return { url: ${JSON.stringify(COURIERS)} + specifier.slice(10), shortCircuit: true }
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}
export async function load(url, context, next) {
  if (url.endsWith('.json')) {
    const { readFile } = await import('node:fs/promises')
    return { format: 'module', source: 'export default ' + (await readFile(new URL(url), 'utf8')), shortCircuit: true }
  }
  return next(url, context)
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)

const { net } = await import('../src/lib/api.js')
const Q = await import('../src/lib/offline/queue.js')
const CI = await import('../src/lib/offline/codeindex.js')
const idb = await import('../src/lib/offline/idb.js')
const { lookupMany, lookupCode } = await import('../src/lib/lookup.js')
const { store } = await import('../src/lib/store.js')
const { identityKey } = await import('../src/lib/scanner/session.js')
const { queue, submitOp, submitOps, discardOp, discardedIds, loadQueue, opState } = Q
net.online = true

// ---- reference data: Device (serial + MAC code fields), Cable (by quantity), Phone (a custom unique serial `sn`) ----
store.categories = [{ id: 10, name: 'Network', parent_id: null, fields: [] }]
store.itemTypes = [
  { id: 1, name: 'Device', category_id: 10, tracking: 'unit', icon: 'router', color: '#123456', unit: 'pcs',
    fields: [{ key: 'serial', label: 'Serial number', type: 'code', lookup: true }, { key: 'mac', label: 'MAC address', type: 'code', lookup: true }, { key: 'model', label: 'Model', type: 'text' }] },
  { id: 2, name: 'Cable', category_id: null, tracking: 'bulk', icon: 'cable', color: '', unit: 'm', fields: [{ key: 'part_number', label: 'Part number', type: 'code', lookup: true }] },
  { id: 3, name: 'Phone', category_id: null, tracking: 'unit', icon: 'phone', color: '', unit: 'pcs', fields: [{ key: 'sn', label: 'S/N', type: 'code', lookup: true, unique: true }] },
]

// ---- tiny harness ---------------------------------------------------------------------------
const tests = []
const test = (name, fn) => tests.push({ name, fn })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let seq = 0
const opId = () => `op-test-${++seq}`

/** /api/ops answers: every op applied (a receive gets an item and its identifiers) unless `fail` names it. */
function opsServer({ fail = new Set(), retry = new Set() } = {}) {
  const applied = new Map()
  let nextItem = 100
  server.routes['/api/ops'] = ({ body }) => ({
    body: {
      results: body.ops.map((o) => {
        if (applied.has(o.id)) return { id: o.id, status: 'duplicate', result: applied.get(o.id) }
        if (fail.has(o.id)) return { id: o.id, status: 'error', error: `Bad ${o.id}` }
        if (retry.has(o.id)) return { id: o.id, status: 'error', error: 'Server error while applying this operation', retry: true }
        const id = nextItem++
        const result = { entity_type: 'item', item: { id, code: `C${id}`, name: `Item ${id}`, type: { id: 1 }, status: null, location: null, category: null, quantity: 1 } }
        applied.set(o.id, result)
        return { id: o.id, status: 'applied', result }
      }),
    },
  })
  return applied
}
const opsCalls = () => server.calls.filter((c) => c.path === '/api/ops')
async function resetQueue() {
  await Q.flush()
  queue.items.splice(0)
  queue.recent.splice(0)
  server.calls.length = 0
  server.down = false
  server.hold = null
}

// ================================================================================================
// queue.js
// ================================================================================================
test('submitOp: `created` strictly increases, also for ops made in the same millisecond', async () => {
  await resetQueue()
  opsServer()
  server.down = true
  const outs = await Promise.all([1, 2, 3, 4, 5].map((n) => submitOp('move', { n }, `Move ${n}`)))
  assert.deepEqual(outs.map((o) => o.status), ['queued', 'queued', 'queued', 'queued', 'queued'])
  const created = queue.items.map((o) => o.created)
  for (let i = 1; i < created.length; i++) assert.ok(created[i] > created[i - 1], `created ${created.join(', ')}`)
  // stored in that order: a reload sends them in the order they were made
  const stored = await idb.queueAll()
  assert.deepEqual(stored.map((o) => o.payload.n), [1, 2, 3, 4, 5])
  for (const o of [...queue.items]) await discardOp(o.id)
})

test('loadQueue: a new op is made after the newest stored one, even when the clock went back', async () => {
  await resetQueue()
  const future = Date.now() + 3_600_000 // stored by a device whose clock was an hour ahead
  await idb.queuePut({ id: 'op-future', type: 'move', payload: { n: 0 }, label: '', performed_at: new Date().toISOString(), created: future, status: 'pending', error: null, attempts: 0 })
  await loadQueue()
  assert.ok(queue.items.some((o) => o.id === 'op-future'))
  server.down = true
  await submitOp('move', { n: 1 }, 'later')
  const mine = queue.items.find((o) => o.payload.n === 1)
  assert.ok(mine.created > future, 'after the stored op')
  assert.deepEqual((await idb.queueAll()).map((o) => o.payload.n), [0, 1])
  for (const o of [...queue.items]) await discardOp(o.id)
})

test('submitOps: the caller\'s ids, stored in order (one write each), one flush, outcomes in list order', async () => {
  await resetQueue()
  const ids = [opId(), opId(), opId()]
  opsServer({ fail: new Set([ids[1]]) })
  const stored = []
  const results = []
  const out = await submitOps(ids.map((id, i) => ({ id, type: 'receive', payload: { item_type_id: 1, n: i }, label: `Row ${i}` })), {
    onStored: (id) => stored.push(id),
    onResult: (r) => results.push(r.opId),
  })
  assert.deepEqual(stored, ids, 'onStored once per op, in order')
  assert.deepEqual(out.map((o) => o.opId), ids)
  assert.deepEqual(out.map((o) => o.status), ['applied', 'error', 'applied'])
  assert.equal(out[1].error, `Bad ${ids[1]}`)
  assert.equal(out[0].result.item.code, 'C100')
  assert.deepEqual(new Set(results), new Set(ids), 'onResult for each')
  assert.equal(opsCalls().length, 1, 'one request')
  assert.deepEqual(opsCalls()[0].body.ops.map((o) => o.id), ids, 'sent with the given ids, in order')
  assert.deepEqual(queue.items.map((o) => o.id), [ids[1]], 'the failed one stays in the queue')
  assert.equal(opState(ids[0]).status, 'applied')
  assert.equal(opState(ids[1]).status, 'error')
  await discardOp(ids[1])
})

test('submitOps: 60 ops go 25 per request; nothing is sent twice; no sound is played', async () => {
  await resetQueue()
  opsServer()
  const list = Array.from({ length: 60 }, (_, i) => ({ id: opId(), type: 'receive', payload: { item_type_id: 1, n: i }, label: `Row ${i}` }))
  const out = await submitOps(list)
  assert.ok(out.every((o) => o.status === 'applied'))
  assert.deepEqual(opsCalls().map((c) => c.body.ops.length), [25, 25, 10])
  const sent = opsCalls().flatMap((c) => c.body.ops.map((o) => o.id))
  assert.deepEqual(sent, list.map((e) => e.id), 'every op once, in order')
  assert.equal(queue.items.length, 0)
})

test('submitOps: an id already queued is not stored twice; one applied in this session answers with its result', async () => {
  await resetQueue()
  opsServer()
  server.down = true
  const a = opId()
  const first = await submitOps([{ id: a, type: 'receive', payload: { item_type_id: 1 }, label: 'A' }], { timeoutMs: 2000 })
  assert.equal(first[0].status, 'queued', 'the server cannot be reached')
  assert.equal(queue.items.filter((o) => o.id === a).length, 1)
  // resume: the same id again (the batch did not hear the answer) -> waits for the stored op, not a second copy
  server.down = false
  const stored = []
  const again = await submitOps([{ id: a, type: 'receive', payload: { item_type_id: 1 }, label: 'A' }], { onStored: (id) => stored.push(id), timeoutMs: 2000 })
  assert.equal(again[0].status, 'applied')
  assert.deepEqual(stored, [a], 'already stored: reported as stored')
  assert.equal(opsCalls().filter((c) => c.body.ops.some((o) => o.id === a)).length, 2, 'sent once while down, once now')
  assert.equal((await idb.queueAll()).filter((o) => o.id === a).length, 0, 'gone from the device once applied')
  // applied in this session: answered from what the queue remembers, without a request
  const n = opsCalls().length
  const third = await submitOps([{ id: a, type: 'receive', payload: {}, label: 'A' }])
  assert.equal(third[0].status, 'applied')
  assert.equal(third[0].result.item.code, first[0].result?.item?.code || again[0].result.item.code)
  assert.equal(opsCalls().length, n)
})

test('submitOps: the same id twice in one list is one op; an op in the queue with an error answers error', async () => {
  await resetQueue()
  const a = opId()
  const b = opId()
  opsServer({ fail: new Set([b]) })
  const out = await submitOps([{ id: a, type: 'receive', payload: {} }, { id: b, type: 'receive', payload: {} }, { id: a, type: 'receive', payload: {} }])
  assert.deepEqual(out.map((o) => [o.opId, o.status]), [[a, 'applied'], [b, 'error'], [a, 'applied']])
  assert.equal(opsCalls()[0].body.ops.length, 2)
  const n = opsCalls().length
  const again = await submitOps([{ id: b, type: 'receive', payload: {} }])
  assert.equal(again[0].status, 'error', 'a failed op is retried under Sync, not here')
  assert.equal(opsCalls().length, n)
  await discardOp(b)
})

test('submitOps offline: every op hears "queued" at once, not after the time-out', async () => {
  await resetQueue()
  opsServer()
  server.down = true
  const t0 = Date.now()
  const list = Array.from({ length: 30 }, () => ({ id: opId(), type: 'receive', payload: { item_type_id: 1 } }))
  const out = await submitOps(list, { timeoutMs: 10_000 })
  assert.ok(Date.now() - t0 < 2000, `answered in ${Date.now() - t0} ms`)
  assert.ok(out.every((o) => o.status === 'queued'))
  assert.equal((await idb.queueAll()).length, 30, 'all stored on the device')
  // back online: the queue sends them (the next flush)
  server.down = false
  await Q.flush()
  assert.equal(queue.items.length, 0)
  assert.equal((await idb.queueAll()).length, 0)
})

test('submitOps: an answer that arrives while ops are still being stored is not missed', async () => {
  await resetQueue()
  opsServer()
  // a flush is already running (held at the server) when the new ops are stored
  let release
  server.hold = new Promise((r) => (release = r))
  const early = submitOp('move', { early: true }, 'early')
  await sleep(10)
  const ids = [opId(), opId()]
  const p = submitOps(ids.map((id) => ({ id, type: 'receive', payload: {} })), { timeoutMs: 3000 })
  await sleep(10)
  server.hold = null
  release()
  const out = await p
  assert.deepEqual(out.map((o) => o.status), ['applied', 'applied'])
  assert.equal((await early).status, 'applied')
})

test('a server that asks to retry one op: the rest of its answer is taken, the op goes again later', async () => {
  await resetQueue()
  const ids = [opId(), opId(), opId()]
  opsServer({ retry: new Set([ids[0]]) })
  const out = await submitOps(ids.map((id) => ({ id, type: 'receive', payload: {} })), { timeoutMs: 2000 })
  assert.deepEqual(out.map((o) => o.status), ['queued', 'applied', 'applied'])
  assert.deepEqual(queue.items.map((o) => o.id), [ids[0]], 'only the op to retry waits')
  await discardOp(ids[0])
})

test('discardOp: the id is remembered in queue.discarded (the last 500); sending it again takes it off', async () => {
  await resetQueue()
  server.down = true
  const a = opId()
  await submitOps([{ id: a, type: 'receive', payload: {} }], { timeoutMs: 1000 })
  await discardOp(a)
  assert.equal(queue.items.length, 0)
  assert.equal((await idb.queueAll()).length, 0)
  assert.ok((await discardedIds()).has(a))
  // Quick scan's "Send again" (same op id): stored again and no longer listed as discarded
  await submitOps([{ id: a, type: 'receive', payload: {} }], { timeoutMs: 1000 })
  assert.ok(!(await discardedIds()).has(a))
  assert.equal(queue.items.filter((o) => o.id === a).length, 1)
  await discardOp(a)
  // the list keeps the newest 500, also when many are discarded at once
  await Promise.all(Array.from({ length: 510 }, (_, i) => discardOp(`old-${i}`)))
  const list = await idb.kvGet('queue.discarded')
  assert.equal(list.length, 500)
  assert.equal(list.at(-1), 'old-509')
  assert.ok(!list.includes(a) && !list.includes('old-9') && list.includes('old-10'))
})

// ================================================================================================
// codeindex.js
// ================================================================================================
const INDEX = {
  etag: '"v1"',
  items: [[1, '7K3M9QX', 'AP-1', 1, 1, 20, 10, 1], [2, '8L4N2RT', 'Cable box', 2, 1, 20, null, 30]],
  locations: [[20, 'L-SHELF1', 'Shelf A-3', 21, 4], [21, 'L-RACK01', 'Rack A', null, 3]],
  identifiers: [['2236K0012345', 'item', 1, 'serial'], ['784558AABBCC', 'item', 1, 'mac'], ['00036000291452', 'item_type', 1, 'gtin']],
  reserved: ['9P7Q2WX', 'RES0001'],
}
function syncServer(data, { notModified = false } = {}) {
  server.routes['/api/sync/index'] = () => (notModified ? { status: 304, body: null } : { body: data, headers: { etag: data.etag } })
}
async function loadIndex(data) {
  syncServer(data)
  await CI.refreshIndex()
  assert.equal(CI.codeIndex.error, null)
}

test('codeindex: the reserved codes of the offline index; an index without them (older version) cannot tell', async () => {
  await resetQueue()
  await loadIndex(INDEX)
  assert.equal(CI.codeIndex.reservedKnown, true)
  assert.equal(CI.isReserved('9P7Q2WX'), true)
  assert.equal(CI.isReserved(' 9p7q2wx\r\n'), true, 'scanned with spaces and in lower case')
  assert.equal(CI.isReserved('7K3M9QX'), false, 'an item code')
  let res = CI.localLookup('9P7Q2WX')
  assert.equal(res.reserved_code, true)
  assert.equal(res.reserved_known, true)
  assert.equal(res.matches.length, 0)
  assert.equal(CI.localLookup('7K3M9QX').reserved_code, false)
  // an index saved by an older version: no "reserved" key
  const old = { ...INDEX, etag: '"old"' }
  delete old.reserved
  await loadIndex(old)
  assert.equal(CI.codeIndex.reservedKnown, false)
  assert.equal(CI.isReserved('9P7Q2WX'), null, 'not known')
  res = CI.localLookup('9P7Q2WX')
  assert.equal(res.reserved_code, false)
  assert.equal(res.reserved_known, false)
})

test('codeindex: a receive result teaches the index the new identifiers at once; its pre-printed code is used up', async () => {
  await resetQueue()
  await loadIndex(INDEX)
  assert.equal(CI.localLookup('E2E-SERIAL-9').matches.length, 0)
  CI.noteEntity({
    entity_type: 'item',
    item: { id: 81, code: 'RES0001', name: 'AP-E2E-SERIAL-9', type: { id: 1 }, status: { id: 1 }, location: { id: 20 }, category: { id: 10 }, quantity: 1 },
    identifiers: [['E2E-SERIAL-9', 'serial'], ['784558000002', 'mac'], ['1Z999AA10123456784', 'tracking']],
  })
  for (const scan of ['E2E-SERIAL-9', '78:45:58:00:00:02', '7845.5800.0002', '1Z999AA10123456784', 'RES0001']) {
    const m = CI.localLookup(scan).matches
    assert.equal(m.length, 1, scan)
    assert.equal(m[0].id, 81, scan)
  }
  assert.equal(CI.localLookup('78:45:58:00:00:02').matches[0].identifier_kind, 'mac')
  assert.equal(CI.isReserved('RES0001'), false, 'the pre-printed label is used now')
  // the same result again (a duplicate answer) adds nothing twice
  CI.noteEntity({ entity_type: 'item', item: { id: 81, code: 'RES0001', name: 'AP-E2E-SERIAL-9', quantity: 1 }, identifiers: [['E2E-SERIAL-9', 'serial']] })
  assert.equal(CI.localLookupMany(['E2E-SERIAL-9']).results['E2E-SERIAL-9'].items.length, 1)
})

test('codeindex: a refresh answered before our op was applied keeps what the op taught; the patched index is saved', async () => {
  await resetQueue()
  await loadIndex(INDEX)
  // the refresh request leaves; the op's result arrives before the answer (which does not know the new item yet)
  let release
  server.hold = new Promise((r) => (release = r))
  syncServer({ ...INDEX, etag: '"v2"' })
  const refreshing = CI.refreshIndex()
  await sleep(5)
  CI.noteEntity({ entity_type: 'item', item: { id: 90, code: 'NEW0090', name: 'New one', quantity: 1 }, identifiers: [['SNRACE1', 'serial']] })
  server.hold = null
  release()
  await refreshing
  assert.equal(CI.codeIndex.etag, '"v2"')
  assert.equal(CI.localLookup('SNRACE1').matches[0]?.id, 90, 'still known after the refresh')
  // saved for a reload without a connection (after a short pause)
  await sleep(2300)
  const saved = await idb.kvGet('codeindex')
  assert.ok(saved.items.some((r) => r[0] === 90), 'the new item is in the saved index')
  assert.ok(saved.identifiers.some((r) => r[0] === 'SNRACE1' && r[2] === 90))
  assert.deepEqual(saved.reserved, INDEX.reserved)
  // a later refresh that knows the item replaces the note's copy as usual
  syncServer({ ...INDEX, etag: '"v3"', items: [...INDEX.items, [90, 'NEW0090', 'Renamed', 1, 1, null, null, 1]], identifiers: [...INDEX.identifiers, ['SNRACE1', 'item', 90, 'serial']] })
  await CI.refreshIndex()
  assert.equal(CI.localLookup('NEW0090').matches[0].item.name, 'Renamed')
})

test('codeindex: queuedIdentities() - identity values of receive ops still waiting, by their own type', async () => {
  const ops = [
    { id: 'q1', type: 'receive', status: 'pending', label: 'Row 1', payload: { item_type_id: 1, attributes: { serial: 'sn-0001', mac: '78:45:58:00:00:09', model: 'U6' }, identifiers: [{ kind: 'tracking', value: '1Z999AA10123456784' }] } },
    { id: 'q2', type: 'receive', status: 'pending', label: 'Row 2', payload: { item_type_id: 1, attributes: {}, identifiers: [{ kind: 'serial', value: 'SN-0002' }, { kind: 'mpn', value: 'UAP-AC-PRO' }] } },
    { id: 'q3', type: 'receive', status: 'pending', label: 'Phone', payload: { item_type_id: 3, attributes: { sn: 'ph-1' } } },
    { id: 'q4', type: 'receive', status: 'pending', label: 'Custom key', payload: { item_type_id: 1, attributes: { imei2: '35-209900-176148-1' }, unique_kinds: ['imei2'] } },
    { id: 'q5', type: 'receive', status: 'error', label: 'Failed', payload: { item_type_id: 1, attributes: { serial: 'SN-FAILED' } } },
    { id: 'q6', type: 'move', status: 'pending', label: 'Move', payload: { attributes: { serial: 'SN-MOVE' } } },
  ]
  const map = CI.queuedIdentities(ops)
  assert.deepEqual([...map.keys()].sort(), [
    identityKey('imei2', '35-209900-176148-1'), identityKey('mac', '78:45:58:00:00:09'), identityKey('serial', 'SN-0001'),
    identityKey('serial', 'SN-0002'), identityKey('sn', 'ph-1'),
  ].sort())
  assert.equal(map.get(identityKey('serial', ' SN-0001 ')).opId, 'q1', 'normalized: stored in lower case, scanned in upper case')
  assert.equal(map.get(identityKey('mac', '784558000009')).opId, 'q1', 'a MAC in another format')
  assert.equal(map.get(identityKey('sn', 'PH-1')).label, 'Phone')
  assert.ok(![...map.keys()].some((k) => k.startsWith('tracking:') || k.startsWith('mpn:') || k.startsWith('model:')), 'never tracking, part numbers, models')
  assert.ok(!map.has(identityKey('serial', 'SN-FAILED')), 'a failed op does not wait to be sent')
  assert.equal(CI.queuedIdentities(null).size, 0)
})

test('codeindex: localLookupMany() answers like POST /api/lookup/batch', async () => {
  await resetQueue()
  await loadIndex(INDEX)
  const out = CI.localLookupMany(['7K3M9QX', '2236K0012345', '78-45-58-AA-BB-CC', 'L-SHELF1', '036000291452', '9P7Q2WX', 'NOPE', '7K3M9QX'])
  assert.equal(out.offline, true)
  assert.equal(out.reserved_known, true)
  const r = out.results
  assert.deepEqual(Object.keys(r), ['7K3M9QX', '2236K0012345', '78-45-58-AA-BB-CC', 'L-SHELF1', '036000291452', '9P7Q2WX', 'NOPE'], 'one entry per code, as given')
  assert.deepEqual(r['7K3M9QX'].items, [{ id: 1, code: '7K3M9QX', name: 'AP-1', kind: 'code' }])
  assert.deepEqual(r['2236K0012345'].items, [{ id: 1, code: '7K3M9QX', name: 'AP-1', kind: 'serial' }])
  assert.equal(r['78-45-58-AA-BB-CC'].items[0].kind, 'mac')
  assert.deepEqual(r['L-SHELF1'].location, { id: 20, code: 'L-SHELF1', name: 'Shelf A-3', path: 'Rack A / Shelf A-3' })
  assert.deepEqual(r['036000291452'].item_type, { id: 1, name: 'Device', icon: 'router', color: '#123456', tracking: 'unit', unit: 'pcs' })
  assert.equal(r['9P7Q2WX'].reserved, true)
  assert.deepEqual(r.NOPE, { items: [], location: null, item_type: null, reserved: false })
})

// ================================================================================================
// lookup.js
// ================================================================================================
test('lookupMany(): online in requests of 50 codes, merged; offline from this device\'s copy', async () => {
  await resetQueue()
  await loadIndex(INDEX)
  server.routes['/api/lookup/batch'] = ({ body }) => ({
    body: { results: Object.fromEntries(body.codes.map((c) => [c, { items: c === 'S-7' ? [{ id: 7, code: 'X7', name: 'Seven', kind: 'serial' }] : [], location: null, item_type: null, reserved: false }])) },
  })
  const codes = Array.from({ length: 120 }, (_, i) => `S-${i}`)
  let out = await lookupMany([...codes, 'S-7', ''])
  assert.equal(out.offline, false)
  assert.deepEqual(server.calls.filter((c) => c.path === '/api/lookup/batch').map((c) => c.body.codes.length), [50, 50, 20])
  assert.equal(Object.keys(out.results).length, 120)
  assert.equal(out.results['S-7'].items[0].name, 'Seven')
  // the server cannot be reached: answered from the index (and the app knows it is offline now)
  server.down = true
  out = await lookupMany(['2236K0012345', 'S-7'])
  assert.equal(out.offline, true)
  assert.equal(out.results['2236K0012345'].items[0].id, 1)
  assert.deepEqual(out.results['S-7'].items, [])
  assert.equal(net.online, false)
  // still offline: no request at all
  const n = server.calls.length
  out = await lookupMany(['9P7Q2WX'])
  assert.equal(out.results['9P7Q2WX'].reserved, true)
  assert.equal(server.calls.length, n)
  assert.deepEqual(await lookupMany([]), { results: {}, offline: true })
  // a lookup of one code offline reports the reserved list too
  const one = await lookupCode('9P7Q2WX')
  assert.equal(one.offline, true)
  assert.equal(one.reserved_code, true)
  net.online = true
  server.down = false
  // an error that is not "offline" is not hidden behind the local copy
  server.routes['/api/lookup/batch'] = () => ({ status: 422, body: { detail: 'Too many codes' } })
  await assert.rejects(lookupMany(['A']), /Too many codes/)
})

// ---- run ------------------------------------------------------------------------------------
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log(`ok   ${t.name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${t.name}\n     ${e?.stack || e}`)
  }
}
console.log(`\n${tests.length} tests, ${failed} failures`)
process.exit(failed ? 1 : 0)
