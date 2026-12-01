// node scripts/test-lostcreate.mjs - the item form's "Check the Items list" after a Create whose answer was lost
// (src/lib/items/lostcreate.js): what the form looks up (identifying codes only - its QuickIMS label code, serial
// number, MAC address, IMEI, asset tag and fields marked unique - never part numbers, product barcodes or tracking
// numbers), what it searches for (an identity field without "Find by scanning"), what it compares when it has no
// identifying code (the items of its type made since the lost Create, with the same values and typed name), and how the
// answers of POST /api/lookup/batch and GET /api/items count. No server, no browser.
import assert from 'node:assert/strict'
import {
  checkPlan, foundByLookup, foundBySearch, foundRecent, mergeFound, recentSince, RECENT_SLACK_MS, uniqueKeys,
} from '../src/lib/items/lostcreate.js'

const KINDS = ['serial', 'mac', 'imei', 'asset']
const LABELS = { serial: 'Serial number', mac: 'MAC address', mpn: 'Part number', tracking: 'Tracking number', other: 'Other code' }
const label = (k) => LABELS[k] || k
const DEVICE = [
  { key: 'manufacturer', label: 'Manufacturer', type: 'text' },
  { key: 'model', label: 'Model', type: 'text' },
  { key: 'serial', label: 'Serial number', type: 'code', lookup: true },
  { key: 'mac', label: 'MAC address', type: 'code', lookup: true },
]
const CONSUMABLE = [{ key: 'part_number', label: 'Part number', type: 'code', lookup: true }, { key: 'length', label: 'Length', type: 'number' }]

let n = 0
let failed = 0
function test(name, fn) {
  n++
  try {
    fn()
  } catch (e) {
    failed++
    console.error(`FAIL ${name}\n  ${e.message.split('\n').join('\n  ')}`)
  }
}

test('uniqueKeys: the keys of fields marked unique in types and categories, each once', () => {
  const owners = [
    { fields: [{ key: 'sn', unique: true }, { key: 'model' }] },
    { fields: [{ key: 'sn', unique: true }, { key: 'Bad Key', unique: true }, { key: 'tag2', unique: true }] },
    null,
    {},
  ]
  assert.deepEqual(uniqueKeys(owners), ['sn', 'tag2'])
})

test('checkPlan: a device - its QuickIMS label code, serial number and MAC address are looked up; nothing else', () => {
  const plan = checkPlan({
    code: ' 7K3M9QX ', name: '',
    attributes: { manufacturer: 'Ubiquiti', model: 'U6-Lite', serial: 'SN-1', mac: '00:11:22:aa:bb:cc' },
    identifiers: [{ kind: 'mpn', value: 'U6-LITE-US' }, { kind: 'tracking', value: '1Z999AA10123456784' }, { kind: 'asset', value: 'A-77' }],
  }, DEVICE, KINDS, label)
  assert.deepEqual(plan.lookup, [
    { kind: 'code', value: '7K3M9QX', label: 'QuickIMS label code' },
    { key: 'serial', kind: 'serial', value: 'SN-1', label: 'Serial number' },
    { key: 'mac', kind: 'mac', value: '00:11:22:aa:bb:cc', label: 'MAC address' },
    { kind: 'asset', value: 'A-77', label: 'asset' },
  ])
  assert.deepEqual(plan.search, [])
  assert.equal(plan.recent, null, 'identifying codes: no comparison with recent items')
})

test('checkPlan: a serial number given twice (field and other code, other spelling) is looked up once', () => {
  const plan = checkPlan({ attributes: { serial: 'sn 1' }, identifiers: [{ kind: 'serial', value: 'SN1' }, { kind: 'serial', value: '' }] }, DEVICE, KINDS, label)
  assert.deepEqual(plan.lookup.map((e) => e.value), ['sn 1'])
})

test('checkPlan: an identity field without "Find by scanning" is searched for; a unique custom field counts', () => {
  const fields = [{ key: 'serial', label: 'Serial number', type: 'code', lookup: false }, { key: 'sn', label: 'Vendor S/N', type: 'text', lookup: true, unique: true }]
  const plan = checkPlan({ attributes: { serial: 'X1', sn: 'V-9' } }, fields, [...KINDS, 'sn'], label)
  assert.deepEqual(plan.lookup, [{ key: 'sn', kind: 'sn', value: 'V-9', label: 'Vendor S/N' }])
  assert.deepEqual(plan.search, [{ key: 'serial', kind: 'serial', value: 'X1', label: 'Serial number' }])
  assert.equal(plan.recent, null)
})

test('checkPlan: no identifying code (part number, length, a typed name) - the recent items of the type are compared', () => {
  const plan = checkPlan({ name: '  Cable  box ', attributes: { part_number: 'CAT6-2M', length: 2, color: '' }, identifiers: [{ kind: 'mpn', value: 'P-1' }] }, CONSUMABLE, KINDS, label)
  assert.deepEqual(plan.lookup, [])
  assert.deepEqual(plan.search, [])
  assert.deepEqual(plan.recent, {
    hint: 'CAT6-2M', name: 'Cable  box',
    values: [{ key: 'part_number', type: 'code', value: 'CAT6-2M' }, { key: 'length', type: 'number', value: 2 }],
  })
  assert.equal(checkPlan({ attributes: {}, identifiers: [{ kind: 'mpn', value: 'P-1' }] }, CONSUMABLE, KINDS, label).recent.hint, 'P-1', 'else the first other code')
  assert.equal(checkPlan({ name: 'Box', attributes: {} }, CONSUMABLE, KINDS, label).recent.hint, 'Box', 'else the typed name')
  assert.deepEqual(checkPlan({ attributes: {} }, CONSUMABLE, KINDS, label).recent, { hint: '', name: '', values: [] }, 'else the newest items of the type')
})

test('foundByLookup: a code finds its item only as a QuickIMS code; an identity value through any identity kind', () => {
  const lookup = [
    { kind: 'code', value: '7K3M9QX', label: 'QuickIMS label code' },
    { key: 'serial', kind: 'serial', value: 'SN-1', label: 'Serial number' },
  ]
  const results = {
    '7K3M9QX': { items: [{ id: 9, code: 'ZZZ', name: 'Serial equal to the code', kind: 'serial' }, { id: 5, code: '7K3M9QX', name: 'AP-1', kind: 'code' }] },
    'SN-1': { items: [
      { id: 5, code: '7K3M9QX', name: 'AP-1', kind: 'serial' }, // already found by its code: once
      { id: 6, code: 'Q2', name: 'Other device', kind: 'mac' }, // a MAC address equal to the serial number counts
      { id: 7, code: 'Q3', name: 'A model', kind: 'mpn' }, // a part number never does
      { id: 8, code: 'SN-1', name: 'Its code', kind: 'code' }, // nor another item's QuickIMS code
    ] },
  }
  assert.deepEqual(foundByLookup(results, lookup, KINDS), [
    { id: 5, code: '7K3M9QX', name: 'AP-1', label: 'QuickIMS label code', value: '7K3M9QX' },
    { id: 6, code: 'Q2', name: 'Other device', label: 'Serial number', value: 'SN-1' },
  ])
  assert.deepEqual(foundByLookup({}, lookup, KINDS), [], 'nothing found')
  assert.deepEqual(foundByLookup(undefined, lookup, KINDS), [], 'no answer')
})

test('foundBySearch: only items whose field holds the value (as the server compares codes), not a longer one', () => {
  const entry = { key: 'mac', kind: 'mac', value: '00:11:22:AA:BB:CC', label: 'MAC address' }
  const items = [
    { id: 1, code: 'A', name: 'One', attributes: { mac: '001122aabbcc' } },
    { id: 2, code: 'B', name: 'Two', attributes: { mac: '00:11:22:AA:BB:CD' } },
    { id: 3, code: 'C', name: 'Three', attributes: {} },
    { id: 4, code: 'D', name: 'Four', attributes: { mac: ['00:11:22:AA:BB:CC'] } },
  ]
  assert.deepEqual(foundBySearch(items, entry), [{ id: 1, code: 'A', name: 'One', label: 'MAC address', value: '00:11:22:AA:BB:CC' }])
  const sn = { key: 'serial', kind: 'serial', value: 'SN-1', label: 'Serial number' }
  assert.deepEqual(foundBySearch([{ id: 5, code: 'E', name: 'Five', attributes: { serial: 'SN-10' } }, { id: 6, code: 'F', name: 'Six', attributes: { serial: 'sn-1' } }], sn).map((f) => f.id), [6])
  assert.deepEqual(foundBySearch(null, sn), [])
})

test('recentSince: counted back from the server clock, so a device clock that is off does not matter', () => {
  const lostAt = 1_000_000
  // the phone's clock is 15 minutes ahead of the server's; the Create was sent 30 s ago
  const now = lostAt + 30_000
  const serverNow = now - 15 * 60_000
  assert.equal(recentSince({ lostAt, now, serverNow }), serverNow - 30_000 - RECENT_SLACK_MS)
  assert.equal(recentSince({ lostAt, now, serverNow: NaN }), lostAt - RECENT_SLACK_MS, 'no Date: this device clock')
  assert.equal(recentSince({ lostAt: 0, now, serverNow }), serverNow - RECENT_SLACK_MS, 'unknown send time: from now')
  assert.equal(recentSince({ lostAt: now + 5000, now, serverNow }), serverNow - RECENT_SLACK_MS, 'never in the future')
})

test('foundRecent: made since then, same values, same typed name', () => {
  const since = Date.parse('2026-12-01T10:40:00Z')
  const recent = { hint: 'CAT6-2M', name: 'Cable box', values: [{ key: 'part_number', type: 'code', value: 'cat6-2m' }, { key: 'length', type: 'number', value: '2' }] }
  const items = [
    { id: 1, code: 'A', name: 'cable  BOX', created_at: '2026-12-01T10:41:05+00:00', attributes: { part_number: 'CAT6-2M', length: 2 } },
    { id: 2, code: 'B', name: 'Cable box', created_at: '2026-12-01T10:39:59+00:00', attributes: { part_number: 'CAT6-2M', length: 2 } }, // older
    { id: 3, code: 'C', name: 'Cable box', created_at: '2026-12-01T10:42:00+00:00', attributes: { part_number: 'CAT6-2M', length: 3 } }, // other value
    { id: 4, code: 'D', name: 'Patch cable', created_at: '2026-12-01T10:42:00+00:00', attributes: { part_number: 'CAT6-2M', length: 2 } }, // other name
    { id: 5, code: 'E', name: 'Cable box', created_at: 'not a date', attributes: { part_number: 'CAT6-2M', length: 2 } },
  ]
  assert.deepEqual(foundRecent(items, recent, since), [{ id: 1, code: 'A', name: 'cable  BOX', created_at: '2026-12-01T10:41:05+00:00' }])
  assert.deepEqual(foundRecent(items, { ...recent, name: '' }, since).map((f) => f.id), [1, 4], 'an automatic name is not compared')
  const flags = { hint: '', name: '', values: [{ key: 'ports', type: 'multiselect', value: ['b', 'a'] }, { key: 'poe', type: 'boolean', value: true }] }
  const more = [
    { id: 6, code: 'F', name: 'X', created_at: '2026-12-01T10:41:00Z', attributes: { ports: ['a', 'b'], poe: true } },
    { id: 7, code: 'G', name: 'X', created_at: '2026-12-01T10:41:00Z', attributes: { ports: ['a'], poe: true } },
    { id: 8, code: 'H', name: 'X', created_at: '2026-12-01T10:41:00Z', attributes: { ports: ['a', 'b'] } },
  ]
  assert.deepEqual(foundRecent(more, flags, since).map((f) => f.id), [6], 'lists and checkboxes')
  assert.deepEqual(foundRecent(items, null, since), [])
})

test('mergeFound: each item once, the first entry wins', () => {
  assert.deepEqual(mergeFound([{ id: 1, why: 'a' }], [{ id: 1, why: 'b' }, { id: 2 }], null), [{ id: 1, why: 'a' }, { id: 2 }])
})

console.log(`lost create check: ${n} tests, ${failed} failed`)
if (failed) process.exit(1)
