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
  await sleep(5) // the notes of the test before are older than this test's refreshes (a note of the same ms is kept)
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

// ================================================================================================
// lib/receive/batch.js - Quick scan's batch (design F2)
// ================================================================================================
const B = await import('../src/lib/receive/batch.js')
const { printInChunks } = await import('../src/lib/receive/print.js')
const { COMMON_RULES } = await import('../src/lib/scan/rules.js')

const ruleOf = (id, extra = {}) => ({ id: COMMON_RULES.findIndex((r) => r.id === id) + 1, enabled: true, sort_order: 0, ...JSON.parse(JSON.stringify(COMMON_RULES.find((r) => r.id === id).rule)), ...extra })
const RULES = [ruleOf('gs1-serial'), ruleOf('named'), ruleOf('sn-after'), ruleOf('mac-after')]
const TRACKING = '1Z999AA10123456784' // a UPS sample number
const PROMPTS = [
  { key: 'inbound_tracking', label: 'Inbound tracking number', type: 'code', target: 'identifier', identifier_kind: 'tracking', scope: 'batch', required: false, options: [] },
  { key: 'po', label: 'Order number', type: 'text', target: 'note', identifier_kind: '', scope: 'batch', required: false, options: [] },
  { key: 'condition', label: 'Condition', type: 'text', target: 'attribute', identifier_kind: '', scope: 'item', required: false, options: [], default: 'new' },
]
function wfOf(options = {}) {
  return {
    id: 7, kind: 'receive', name: 'Receive',
    options: {
      item_type_ids: [], status_id: 5, location: { mode: 'ask', location_id: null }, code: 'ask', type_fields: 'all', prompts: PROMPTS,
      print: { mode: 'auto', template_id: null, copies: 1 }, merge_stock: true, quick: { enabled: true, default: 'one', key_ref: '' }, ...options,
    },
  }
}
// the offline index of these tests: AP-1 (serial 2236K0012345, MAC 78:45:58:AA:BB:CC), Device's and Cable's product
// barcodes, two shelves, two reserved pre-printed codes
const QINDEX = {
  ...INDEX,
  etag: '"quick"',
  identifiers: [...INDEX.identifiers, ['04006381333931', 'item_type', 2, 'gtin']],
}
function envOf(wf, { online = true, queued = new Map(), ownOps = new Set(), rules = RULES } = {}) {
  return {
    wf, rules, online, queued, ownOps,
    local: (raw) => CI.localLookup(raw),
    localMany: (codes) => CI.localLookupMany(codes).results,
    reserved: (raw) => CI.isReserved(raw),
  }
}
/** One scan the way QuickReceive handles it: classify, apply (a multi-line code that no rule reads: each line). */
function scanInto(batch, raw, env, opts = {}) {
  const cls = B.classifyScan(batch, raw, env, opts)
  if (cls.kind === 'split') return cls.lines.map((l) => scanInto(batch, l, env)).at(-1)
  return { cls, out: B.applyScan(batch, cls, { source: 'serial', env }) }
}
const rowBy = (batch, n) => batch.rows.find((r) => r.n === n)
const startBatch = (wf, current = {}) => B.newBatch({ wf, user: { id: 1, display_name: 'Admin' }, current: { type_id: 1, ...current } })

test('quick options: coerced like the server; offered for ask/auto with a unit type; the start mode', async () => {
  assert.deepEqual(B.quickOptions({ options: {} }), { enabled: true, default: 'one', key_ref: '' }, 'an older cached workflow')
  assert.deepEqual(B.quickOptions({ options: { quick: { enabled: false, default: 'x', key_ref: 'ignore' } } }), { enabled: false, default: 'one', key_ref: '' })
  assert.equal(B.quickOptions({ options: { quick: { key_ref: 'f.sn', default: 'quick' } } }).key_ref, 'f.sn')
  assert.deepEqual(B.quickOffer(wfOf()), { offered: true, help: '' })
  assert.deepEqual(B.quickOffer(wfOf({ code: 'scan' })), { offered: false, help: 'Quick scan generates QuickIMS codes – this workflow needs pre-printed labels.' })
  assert.equal(B.quickOffer(wfOf({ item_type_ids: [2] })).offered, false, 'only a type counted by quantity')
  assert.equal(B.quickOffer(wfOf({ quick: { enabled: false } })).offered, false)
  assert.equal(B.startMode(wfOf(), null), 'one')
  assert.equal(B.startMode(wfOf({ quick: { enabled: true, default: 'quick' } }), null), 'quick')
  assert.equal(B.startMode(wfOf(), 'quick'), 'quick', 'the mode used last on this device')
  assert.equal(B.startMode(wfOf({ code: 'scan' }), 'quick'), 'one', 'not offered: One by one whatever is stored')
  assert.deepEqual(B.unitTypes(wfOf()).map((t) => t.id), [1, 3])
  // the key field: the workflow's choice, else the type's first code field with Find by scanning, else the serial number
  assert.equal(B.keyRefFor(wfOf(), 1), 'ident.serial')
  assert.equal(B.keyRefFor(wfOf(), 3), 'ident.sn')
  assert.equal(B.keyRefFor(wfOf(), null), 'ident.serial', 'type set later')
  assert.equal(B.keyRefFor(wfOf({ quick: { key_ref: 'f.model' } }), 1), 'f.model')
})

test('classifyScan: QuickIMS codes, reserved, product barcodes, rules, tracking, key value - in that order', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf)
  const kind = (raw) => B.classifyScan(b, raw, env).kind
  assert.equal(kind('L-SHELF1'), 'location')
  assert.equal(B.classifyScan(b, 'L-SHELF1', envOf(wfOf({ location: { mode: 'none' } }))).kind, 'location-unused')
  assert.equal(kind('7K3M9QX'), 'item-label', 'the QuickIMS label of an existing item')
  assert.equal(kind(']Q19P7Q2WX'), 'reserved', 'a reserved pre-printed label (with an AIM id)')
  assert.equal(kind('036000291452'), 'type', 'the product barcode of Device')
  assert.equal(kind('4006381333931'), 'qty-type', 'the product barcode of Cable (counted by quantity)')
  assert.equal(B.classifyScan(b, '036000291452', envOf(wfOf({ item_type_ids: [3] }))).kind, 'type-other')
  assert.equal(kind(TRACKING), 'parcel')
  assert.equal(B.classifyScan(b, TRACKING, envOf(wfOf({ prompts: [] }))).kind, 'tracking-unused')
  assert.equal(kind('2236K0099999'), 'new')
  const named = B.classifyScan(b, 'SN:FOC1;MAC:00:11:22:33:44:55;PN:C9120AXI-B', env)
  assert.equal(named.kind, 'new')
  assert.deepEqual(named.values, { 'ident.serial': 'FOC1', 'ident.mac': '00:11:22:33:44:55', 'ident.mpn': 'C9120AXI-B' })
  assert.equal(named.via, 'rule')
  // an Ignore rule: nothing is saved
  const ignore = { id: 99, name: 'Ignore part numbers', enabled: true, type_ids: [], outputs: [{ ref: 'ignore', from: { kind: 'all' }, check: { kind: 'prefix', text: 'UAP-' } }] }
  const ig = B.classifyScan(b, 'UAP-AC-PRO', envOf(wf, { rules: [ignore, ...RULES] }))
  assert.equal(ig.kind, 'ignored')
  assert.equal(B.applyScan(b, ig, { env }).text, 'Not saved: UAP-AC-PRO')
  assert.equal(b.rows.length, 0)
  // a GS1 device label: a device (the rule reads AI 21), and AI 01 gives the row its type - not a product barcode
  const gs1 = B.classifyScan(B.newBatch({ wf, current: {} }), '(01)00036000291452(21)SN77', env)
  assert.equal(gs1.kind, 'new')
  assert.deepEqual(gs1.values, { 'ident.serial': 'SN77' })
  assert.equal(gs1.type_id, 1)
  // a multi-line code that no rule reads: each line on its own (installs without rules route as before)
  assert.deepEqual(B.classifyScan(b, 'LINE-A\r\nLINE-B', envOf(wf, { rules: [] })), { kind: 'split', lines: ['LINE-A', 'LINE-B'] })
  assert.equal(kind('   '), 'empty')
})

test('row assignment: serial only, serial + MAC, MAC first, QR after 1D, "serial A, serial B, MAC", a conflicting MAC', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf, { rules: [ruleOf('named'), ruleOf('sn-after'), ruleOf('mac-after'), ruleOf('mac-bare')] })
  const b = startBatch(wf)
  let r = scanInto(b, 'AB-0001', env)
  assert.equal(r.out.text, '#1 · AB-0001')
  assert.deepEqual([r.out.tone, r.out.sound], ['green', 'ok'])
  r = scanInto(b, 'SN:AB-0002;MAC:78:45:58:00:00:02', env)
  assert.equal(b.rows.length, 2, 'serial + MAC in one code: one new device')
  assert.deepEqual(rowBy(b, 2).values, { 'ident.serial': 'AB-0002', 'ident.mac': '78:45:58:00:00:02' })
  // MAC first, serial second: one device
  r = scanInto(b, 'MAC: 78:45:58:00:00:03', env)
  assert.equal(b.rows.length, 3)
  assert.equal(r.out.text, '#3 · MAC 78:45:58:00:00:03 – scan its serial number')
  assert.equal(r.out.tone, 'amber')
  assert.deepEqual(B.rowProblems(rowBy(b, 3), wf).warnings, ['Needs serial number'])
  r = scanInto(b, 'AB-0003', env)
  assert.equal(b.rows.length, 3, 'the serial completes the device')
  assert.equal(r.out.text, '#3 · AB-0003')
  assert.deepEqual(B.rowProblems(rowBy(b, 3), wf).warnings, [])
  // a QR after the 1D serial: its MAC is added to that device
  scanInto(b, 'AB-0004', env)
  r = scanInto(b, 'SN:AB-0004;MAC:78:45:58:00:00:04', env)
  assert.equal(b.rows.length, 4)
  assert.equal(r.out.text, '#4 · MAC address added')
  assert.equal(rowBy(b, 4).values['ident.mac'], '78:45:58:00:00:04')
  // serial A, serial B, then a MAC: the MAC goes to B
  scanInto(b, 'AB-000A', env)
  scanInto(b, 'AB-000B', env)
  scanInto(b, '78:45:58:00:00:0B', env)
  assert.equal(b.rows.length, 6)
  assert.equal(rowBy(b, 6).values['ident.mac'], '78:45:58:00:00:0B')
  assert.equal(rowBy(b, 5).values['ident.mac'], undefined)
  // a conflicting MAC for a device that has one: not changed
  r = scanInto(b, 'SN:AB-0002;MAC:78:45:58:00:00:99', env)
  assert.equal(r.out.text, '#2 has another MAC address – not changed')
  assert.equal(rowBy(b, 2).values['ident.mac'], '78:45:58:00:00:02')
  // a lone MAC while the newest device has one: a new device that needs its serial
  r = scanInto(b, '78:45:58:00:00:77', env)
  assert.equal(b.rows.length, 7)
  assert.equal(B.keyValue(rowBy(b, 7)), '')
  // codes of two devices in one scan: not added
  r = scanInto(b, 'SN:AB-0001;MAC:78:45:58:00:00:02', env)
  assert.equal(r.out.text, 'Matches #1 and #2 – not added')
  assert.equal(b.rows.length, 7)
})

test('doubles: the same identity value is not added again (×N); per-kind keys; two GS1 labels with one GTIN are two devices', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf)
  scanInto(b, 'S/N: E2E-1', env)
  let r = scanInto(b, 'S/N: E2E-1', env)
  assert.deepEqual([r.out.tone, r.out.sound, r.out.text], ['amber', 'double', 'Already scanned · #1'])
  r = scanInto(b, 'e2e-1', env)
  assert.equal(r.out.text, 'Already scanned · #1', 'normalized: case and the rule do not matter')
  assert.equal(rowBy(b, 1).repeats, 3)
  assert.equal(B.summary(b, wf).repeats, 2)
  assert.equal(b.rows.length, 1)
  // a serial and a MAC address with the same digits on one label: one device (keys are per kind)
  scanInto(b, '784558AA0001', env)
  r = scanInto(b, 'MAC 78:45:58:AA:00:01', env)
  assert.equal(b.rows.length, 2)
  assert.equal(r.out.text, '#2 · MAC address added')
  // two GS1 labels with the same GTIN and other serials: two devices, no double (a product barcode is no identity)
  const g = B.newBatch({ wf, current: {} })
  scanInto(g, '(01)00036000291452(21)SN-G1', env)
  r = scanInto(g, '(01)00036000291452(21)SN-G2', env)
  assert.equal(g.rows.length, 2)
  assert.equal(r.out.sound, 'ok')
  assert.deepEqual(g.rows.map((x) => x.type_id), [1, 1], 'both get the type of their GTIN')
})

test('In QuickIMS and waiting to be sent: across the checked kinds, from the offline index and this device\'s queue', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const queued = new Map([[identityKey('serial', 'QUEUED-1'), { opId: 'op-x', label: 'Device QUEUED-1' }]])
  const env = envOf(wf, { queued })
  const b = startBatch(wf)
  let r = scanInto(b, '2236K0012345', env)
  assert.deepEqual([r.out.tone, r.out.sound], ['red', 'error'])
  assert.equal(r.out.text, 'Already in QuickIMS · AP-1 (7K3M9QX)')
  assert.equal(rowBy(b, 1).check, 'exists')
  assert.equal(B.rowProblems(rowBy(b, 1), wf).skipped, 'In QuickIMS: AP-1 (7K3M9QX)')
  // a serial number that equals another device's MAC address is a hit too
  r = scanInto(b, '784558AABBCC', env)
  assert.equal(rowBy(b, 2).check, 'exists')
  assert.equal(rowBy(b, 2).exists.kind, 'mac')
  // a receive still waiting in this device's queue
  r = scanInto(b, 'queued-1', env)
  assert.equal(r.out.text, 'Already received – waiting to be sent')
  assert.equal(rowBy(b, 3).check, 'queued')
  assert.equal(B.rowProblems(rowBy(b, 3), wf).skipped, 'Waiting to be sent')
  // ... but not the batch's own operations
  const own = envOf(wf, { queued, ownOps: new Set(['op-x']) })
  assert.equal(B.classifyScan(startBatch(wf), 'QUEUED-1', own).queued, null)
  // an admin's Receive anyway: created, with allow_duplicate
  const row = rowBy(b, 1)
  row.allow_duplicate = true
  assert.equal(B.rowProblems(row, wf, { admin: true }).skipped, '')
  assert.equal(B.rowProblems(row, wf, { admin: false }).skipped, 'In QuickIMS: AP-1 (7K3M9QX)', 'only an administrator')
  assert.equal(B.rowPayload(row, wf, { admin: true }).allow_duplicate, true)
  assert.equal(B.rowPayload(row, wf, { admin: false }).allow_duplicate, false)
  // offline the new rows are "checked on this device only"
  const off = startBatch(wf)
  scanInto(off, 'NEW-OFF-1', envOf(wf, { online: false }))
  assert.equal(rowBy(off, 1).check, 'unchecked')
})

test('product barcodes, locations, a reserved label, a parcel (Undo – add as a device) and an EAN-looking serial', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf, { type_id: null })
  let r = scanInto(b, '036000291452', env)
  assert.deepEqual([r.out.tone, r.out.text], ['blue', 'Type: Device – for the next devices'])
  assert.equal(b.current.type_id, 1)
  assert.equal(r.out.action.id, 'undo')
  r = scanInto(b, '4006381333931', env)
  assert.equal(r.out.text, 'Cable is counted by quantity – use One by one')
  assert.equal(b.current.type_id, 1)
  r = scanInto(b, 'L-SHELF1', env)
  assert.equal(r.out.text, 'Location: Rack A / Shelf A-3 – for the next devices')
  assert.equal(b.current.location.id, 20)
  r = scanInto(b, '9P7Q2WX', env)
  assert.equal(r.out.text, 'Pre-printed QuickIMS label – use One by one to pair it')
  assert.equal(b.rows.length, 0, 'none of these is a device')
  // a parcel: for the next devices; Undo – add as a device turns it into one
  scanInto(b, 'PB-1', env)
  r = scanInto(b, TRACKING, env)
  assert.equal(r.out.text, 'New parcel · UPS 1Z999AA1… – for the next devices')
  assert.equal(b.current.parcel, 1)
  assert.equal(b.current.prompts.inbound_tracking, TRACKING)
  scanInto(b, 'PB-2', env)
  assert.equal(rowBy(b, 1).parcel, 0)
  assert.equal(rowBy(b, 2).parcel, 1)
  assert.equal(rowBy(b, 2).prompts.inbound_tracking, TRACKING, 'the row keeps the parcel it was scanned under')
  assert.equal(B.dividers(b).get(rowBy(b, 2).key)[0], 'Parcel 1 · UPS 1Z999AA1…')
  const b2 = startBatch(wf)
  r = scanInto(b2, TRACKING, env)
  assert.equal(b2.current.parcel, 1)
  assert.equal(B.undo(b2), `Parcel ${TRACKING}`)
  r = scanInto(b2, r.cls.text, env, { asDevice: true })
  assert.equal(b2.current.parcel, 0)
  assert.equal(b2.parcels.length, 0)
  assert.equal(B.keyValue(rowBy(b2, 1)), TRACKING, 'the number is a device\'s serial after all')
  // a numeric serial that looks like a product barcode is flagged, never dropped
  r = scanInto(b2, '96385074', env)
  assert.equal(r.out.text, '#2 · 96385074 looks like a product barcode')
  assert.equal(r.out.action.id, 'undo')
  assert.deepEqual(B.rowProblems(rowBy(b2, 2), wf).warnings, ['Looks like a product barcode'])
})

test('Change for all versus Only for new scans, the dividers, and Undo (20 steps)', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf, { category_id: null, status_id: null })
  scanInto(b, 'CX-1', env)
  scanInto(b, 'CX-2', env)
  B.changeContext(b, 'category_id', 10)
  scanInto(b, 'CX-3', env)
  assert.deepEqual(b.rows.map((r) => r.category_id), [null, null, 10], 'only the scans from now on')
  assert.deepEqual(B.dividers(b).get(rowBy(b, 3).key), ['From here: Network'])
  B.changeContext(b, 'status_id', 8, { all: true })
  assert.deepEqual(b.rows.map((r) => r.status_id), [8, 8, 8], 'every row')
  assert.equal(b.current.status_id, 8)
  assert.equal(B.undo(b), 'status_id')
  assert.deepEqual(b.rows.map((r) => r.status_id), [null, null, null])
  assert.equal(b.current.status_id, null)
  // Undo: the newest row, a code added, a context change - and at most 20 steps are kept
  assert.equal(B.undo(b), '#3 (CX-3)')
  assert.equal(b.rows.length, 2)
  for (let i = 0; i < 25; i++) scanInto(b, `UX-${i}`, env)
  assert.equal(b.undo.length, B.MAX_UNDO)
  let n = 0
  while (B.undo(b)) n++
  assert.equal(n, 20)
  assert.equal(b.rows.length, 7, '27 rows, 20 undone')
  // the next new row takes the number after the newest left
  scanInto(b, 'NX-1', env)
  assert.equal(b.rows.at(-1).n, 8)
  // a bulk change in the review is one step; removing rows too
  const keys = b.rows.slice(0, 3).map((r) => r.key)
  B.setRows(b, keys, 'category_id', 10, { label: 'Category for 3 devices' })
  B.removeRows(b, [keys[0]])
  assert.equal(b.rows.length, 7)
  assert.equal(B.undo(b), 'removing #1')
  assert.equal(b.rows[0].key, keys[0], 'back in its place')
  assert.equal(B.undo(b), 'Category for 3 devices')
  assert.deepEqual(b.rows.slice(0, 3).map((r) => r.category_id), [null, null, 10], 'as before: the third was scanned after the change')
  B.setRowsValue(b, keys, 'f.model', 'U6-Lite')
  assert.deepEqual(b.rows.slice(0, 3).map((r) => r.values['f.model']), ['U6-Lite', 'U6-Lite', 'U6-Lite'])
  B.undo(b)
  assert.equal(b.rows[0].values['f.model'], undefined)
})

test('the receive operation of a row: materialize, same-for-all, prompts, name_input, the duplicate guard', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  store.itemTypes[0].name_template = '{{input.prefix|after:"-"}}{{ident.serial|required}}'
  store.itemTypes[0].naming = { inputs: [{ key: 'prefix', label: 'Name prefix' }] }
  try {
    const wf = wfOf()
    const env = envOf(wf)
    const b = startBatch(wf, {
      category_id: 10, location: { id: 20, name: 'Shelf A-3', path: 'Rack A / Shelf A-3' }, input: { prefix: ' LOT7 ', other: 'x' },
      prompts: { inbound_tracking: TRACKING, po: 'PO-1' }, fields: { model: 'U6-Lite', manufacturer: 'Ubiquiti' },
    })
    scanInto(b, 'SN:SN-P01;MAC:78-45-58-00-00-01;PN:UAP-AC-PRO', envOf(wf, { rules: [ruleOf('named')] }))
    const row = rowBy(b, 1)
    const p = B.rowPayload(row, wf)
    assert.deepEqual(p, {
      workflow_id: 7, item_type_id: 1, category_id: 10, status_id: 5, location: { id: 20 }, code: null, name: null,
      name_input: { prefix: 'LOT7' },
      attributes: { model: 'U6-Lite', serial: 'SN-P01', mac: '78-45-58-00-00-01', condition: 'new' },
      identifiers: [{ kind: 'mpn', value: 'UAP-AC-PRO' }, { kind: 'tracking', value: TRACKING }],
      merge: false, unique_check: true, allow_duplicate: false, note: 'Order number: PO-1',
    }, 'manufacturer is no field of Device: not sent; the status is the workflow\'s')
    // a typed name, the row's own status, an offline location (by code)
    row.name = ' My AP '
    row.status_id = 6
    row.location = { id: null, name: 'L-NEW', path: 'L-NEW (offline)', code: 'L-NEW' }
    const q = B.rowPayload(row, wf)
    assert.equal(q.name, 'My AP')
    assert.equal(q.status_id, 6)
    assert.deepEqual(q.location, { code: 'L-NEW' })
    // a custom key field (Phone's unique S/N is checked anyway; a plain field is not): unique_kinds
    const plain = wfOf({ quick: { key_ref: 'ident.inv' } })
    const pb = startBatch(plain)
    scanInto(pb, 'INV-1', envOf(plain))
    assert.deepEqual(B.rowPayload(rowBy(pb, 1), plain).unique_kinds, ['inv'])
    assert.deepEqual(B.rowPayload(rowBy(pb, 1), plain).identifiers, [{ kind: 'inv', value: 'INV-1' }])
    const phone = startBatch(wf, { type_id: 3 })
    scanInto(phone, 'PH-1', env)
    assert.equal(rowBy(phone, 1).key_ref, 'ident.sn')
    const pp = B.rowPayload(rowBy(phone, 1), wf)
    assert.equal(pp.unique_kinds, undefined, 'sn is a unique field: checked anyway')
    assert.deepEqual(pp.attributes, { sn: 'PH-1', condition: 'new' })
  } finally {
    store.itemTypes[0].name_template = ''
    store.itemTypes[0].naming = { inputs: [] }
  }
})

test('the review: Type needed, Fill in, Choose a location; warnings do not block; what Confirm creates', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  store.itemTypes[0].fields[2] = { ...store.itemTypes[0].fields[2], required: true } // Model is required
  try {
    const wf = wfOf({ prompts: [...PROMPTS, { key: 'grade', label: 'Grade', type: 'text', target: 'attribute', scope: 'item', required: true, options: [] }] })
    const env = envOf(wf)
    const b = startBatch(wf, { type_id: null })
    scanInto(b, 'RV-1', env)
    let p = B.rowProblems(rowBy(b, 1), wf)
    assert.deepEqual(p.blocking, ['Type needed', 'Choose a location'])
    B.setRows(b, [rowBy(b, 1).key], 'type_id', 1)
    p = B.rowProblems(rowBy(b, 1), wf)
    assert.deepEqual(p.blocking, ['Fill in: Model, Grade', 'Choose a location'])
    B.setRowsValue(b, [rowBy(b, 1).key], 'f.model', 'U6')
    rowBy(b, 1).prompts.grade = 'A'
    B.setRows(b, [rowBy(b, 1).key], 'location', { id: 20, name: 'Shelf A-3', path: 'Rack A / Shelf A-3' })
    assert.deepEqual(B.rowProblems(rowBy(b, 1), wf).blocking, [])
    // same-for-all fields count for required fields
    b.current.type_id = 1
    b.current.fields = { model: 'U6-Lite' }
    b.current.location = { id: 20, name: 'Shelf A-3', path: 'Rack A / Shelf A-3' }
    b.current.prompts = { grade: 'B' }
    B.setRowsValue(b, [rowBy(b, 1).key], 'ident.mac', '78:45:58:00:00:41')
    scanInto(b, '2236K0012345', env) // #2: in QuickIMS
    B.setRowsValue(b, [rowBy(b, 2).key], 'ident.mac', '78:45:58:00:00:43')
    scanInto(b, '78:45:58:00:00:42', envOf(wf, { rules: [ruleOf('mac-bare')] })) // #3: a MAC address alone
    p = B.rowProblems(rowBy(b, 3), wf)
    assert.deepEqual(p.blocking, [])
    assert.deepEqual(p.warnings, ['Needs serial number'])
    const s = B.summary(b, wf)
    assert.deepEqual({ total: s.total, ready: s.ready, attention: s.attention, skipped: s.skipped, create: s.create, blocked: s.blocked }, { total: 3, ready: 1, attention: 1, skipped: 1, create: 2, blocked: 0 })
    assert.deepEqual(B.rowsToCreate(b, wf).map((r) => r.n), [1, 3])
  } finally {
    store.itemTypes[0].fields[2] = { key: 'model', label: 'Model', type: 'text' }
  }
})

test('the server check: late In QuickIMS, and a row that was a location, product barcode or pre-printed label', async () => {
  await resetQueue()
  await loadIndex({ ...QINDEX, etag: '"stale"', items: [], locations: [], identifiers: [], reserved: [] }) // a stale index
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf)
  for (const s of ['L-NEWSHELF', 'LATE-1', '00012345600012', 'RSV0001', 'NEW-1', '7K3M9QX']) scanInto(b, s, env)
  assert.equal(b.rows.length, 6)
  assert.ok(b.rows.every((r) => r.check === 'pending'))
  const { codes, rows } = B.checksToRun(b, wf)
  assert.equal(rows.length, 6)
  assert.ok(codes.includes('L-NEWSHELF') && codes.includes('LATE-1'))
  const none = { items: [], location: null, item_type: null, reserved: false }
  const results = Object.fromEntries(codes.map((c) => [c, { ...none }]))
  results['L-NEWSHELF'] = { ...none, location: { id: 31, code: 'L-NEWSHELF', name: 'Shelf B-1', path: 'Rack A / Shelf B-1' } }
  results['LATE-1'] = { ...none, items: [{ id: 5, code: 'X5', name: 'AP-LATE', kind: 'serial' }] }
  results['00012345600012'] = { ...none, item_type: { id: 1, name: 'Device' } }
  results.RSV0001 = { ...none, reserved: true }
  results['7K3M9QX'] = { ...none, items: [{ id: 1, code: '7K3M9QX', name: 'AP-1', kind: 'code' }] }
  const events = B.applyChecks(b, results, { rows, wf })
  assert.deepEqual(events.map((e) => e.text), [
    'That was the location label Shelf B-1 – removed #1',
    '#2 is already in QuickIMS · AP-LATE (X5)',
    'That was the product barcode of Device – removed #3',
    'That was a pre-printed QuickIMS label – removed #4',
    'That was the QuickIMS label of AP-1 (7K3M9QX) – removed #6',
  ])
  assert.deepEqual(b.rows.map((r) => [r.n, r.check]), [[2, 'exists'], [5, 'new']])
  assert.equal(b.current.location.id, 31, 'the location applies to the scans that follow')
  assert.equal(b.current.type_id, 1)
  // the check cannot run: the rows are "checked on this device only"
  scanInto(b, 'OFF-1', env)
  B.markUnchecked(b, B.checksToRun(b, wf).rows)
  assert.equal(b.rows.at(-1).check, 'unchecked')
})

test('saving and resuming: a v1 round trip; new and queued ops missing from the queue are sent again, discarded ones not', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf)
  const b = startBatch(wf, { prompts: { inbound_tracking: TRACKING } })
  for (const s of ['ST-1', 'ST-2', 'ST-3', 'ST-4', 'ST-5', 'ST-6']) scanInto(b, s, env)
  scanInto(b, 'ST-1', env)
  const stored = B.toStored(b)
  assert.equal(stored.v, 1)
  assert.equal(JSON.stringify(stored).includes('undefined'), false)
  // through IndexedDB (the in-memory fallback clones like it)
  await idb.kvSet(B.batchKey(wf.id), stored)
  const back = B.restoreBatch(await idb.kvGet(B.batchKey(wf.id)))
  assert.deepEqual(back.rows.map((r) => [r.n, B.keyValue(r), r.repeats]), b.rows.map((r) => [r.n, B.keyValue(r), r.repeats]))
  assert.deepEqual(back.current, b.current)
  assert.deepEqual(back.parcels, [{ n: 1, tracking: TRACKING }])
  assert.equal(back.undo.length, b.undo.length)
  assert.equal(B.restoreBatch({ v: 2, rows: [] }), null, 'a batch this version cannot read')
  assert.equal(B.restoreBatch(null), null)
  // ops: S1 applied in this session, S2 still in the queue, S3 failed in the queue, S4 discarded under Sync, S5 and S6 unknown
  const [r1, r2, r3, r4, r5, r6] = back.rows
  r1.op = { id: 'op-r1', status: 'queued', error: null, item: null }
  r2.op = { id: 'op-r2', status: 'queued', error: null, item: null }
  r3.op = { id: 'op-r3', status: 'queued', error: null, item: null }
  r4.op = { id: 'op-r4', status: 'queued', error: null, item: null }
  r5.op = { id: 'op-r5', status: 'new', error: null, item: null }
  r6.op = { id: 'op-r6', status: 'queued', error: null, item: null }
  const plan = B.resumePlan(back, {
    queue: new Map([['op-r2', { status: 'pending' }], ['op-r3', { status: 'error', error: 'Bad row' }]]),
    state: (id) => (id === 'op-r1' ? { status: 'applied', result: { item: { id: 81, code: 'C81', name: 'Device ST-1' } } } : null),
    discarded: new Set(['op-r4']),
  })
  assert.deepEqual(plan.follow, [r2.key])
  assert.deepEqual(plan.resend, [r5.key, r6.key])
  assert.deepEqual(plan.discarded, [r4.key])
  assert.deepEqual([r1.op.status, r1.op.item.code, r3.op.status, r3.op.error, r4.op.status], ['applied', 'C81', 'error', 'Bad row', 'discarded'])
  // re-sent with the same op ids through the real queue: the server answers duplicate for one applied before the reload
  opsServer()
  const out = await submitOps([r5, r6].map((r) => ({ id: r.op.id, type: 'receive', payload: B.rowPayload(r, wf), label: B.opLabel(r) })), { timeoutMs: 3000 })
  assert.deepEqual(out.map((o) => o.opId), ['op-r5', 'op-r6'])
  out.forEach((o, i) => B.applyOutcome([r5, r6][i], o))
  assert.deepEqual([r5.op.status, r6.op.status], ['applied', 'applied'])
  const sum = B.outcomes(back)
  assert.deepEqual([sum.applied.length, sum.waiting.length, sum.failed.length, sum.discarded.length], [3, 1, 1, 1])
})

test('the 500 limit: no new device after 500; a code for one of them is still added', async () => {
  await resetQueue()
  await loadIndex(QINDEX)
  const wf = wfOf()
  const env = envOf(wf, { rules: [ruleOf('named')] })
  const b = startBatch(wf)
  const t0 = Date.now()
  for (let i = 0; i < 500; i++) scanInto(b, `SN-L${String(i).padStart(4, '0')}`, env)
  const ms = Date.now() - t0
  assert.equal(b.rows.length, 500)
  assert.ok(ms < 20000, `500 scans took ${ms} ms`)
  let r = scanInto(b, 'SN-L9999', env)
  assert.deepEqual([r.out.tone, r.out.sound, r.out.text], ['red', 'error', 'This batch is full – review and confirm it'])
  assert.equal(b.rows.length, 500)
  r = scanInto(b, 'SN:SN-L0007;MAC:78:45:58:00:07:07', env)
  assert.equal(r.out.text, '#8 · MAC address added')
  r = scanInto(b, 'SN-L0123', env)
  assert.equal(r.out.text, 'Already scanned · #124')
})

// ================================================================================================
// lib/receive/print.js
// ================================================================================================
test('printInChunks: in scan order, 100 targets per job with skip_errors; skipped labels listed; a failing job stops', async () => {
  const calls = []
  const fake = async (job) => {
    calls.push(job)
    const skipped = job.targets.filter((t) => t.id % 50 === 7).map((t) => ({ type: 'item', id: t.id, code: `C${t.id}`, error: 'QR code too small' }))
    return { pdf: false, labels: (job.targets.length - skipped.length) * job.copies, skipped, skippedCount: skipped.length, message: 'ok' }
  }
  const ids = Array.from({ length: 250 }, (_, i) => i + 1)
  const out = await printInChunks({ printer: { id: 1, name: 'SRP-S300' }, ids, template_id: 4, copies: 1, print: fake })
  assert.deepEqual(calls.map((c) => c.targets.length), [100, 100, 50])
  assert.ok(calls.every((c) => c.skip_errors === true && c.template_id === 4 && !('fallback_template_id' in c)))
  assert.deepEqual(calls[0].targets.slice(0, 2), [{ type: 'item', id: 1 }, { type: 'item', id: 2 }])
  assert.deepEqual(out.skipped.map((s) => s.id), [7, 57, 107, 157, 207])
  assert.equal(out.labels, 245)
  assert.equal(out.printed.length, 245)
  assert.ok(!out.printed.includes(57))
  // the printer stops answering in the second job
  let n = 0
  const failing = async (job) => {
    if (++n === 2) throw new Error('Printer not reachable')
    return fake(job)
  }
  const half = await printInChunks({ printer: { id: 1 }, ids, print: failing })
  assert.equal(half.error.message, 'Printer not reachable')
  assert.equal(half.printed.length, 98)
  assert.deepEqual([half.rest[0], half.rest.length], [101, 150])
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
