// node scripts/test-fields.mjs - the field model in the browser: the template renderer and the
// context builders against the shared vectors of the Python implementation (the same JSON files as
// backend/tests/test_templating.py and test_fieldctx.py), parse/serialize, the field catalog, and
// the store's readers of bootstrap data cached by older versions. No server, no browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// store.js (imported by the catalog) reaches api.js, which listens to window events when it loads.
globalThis.window = globalThis.window || { addEventListener() {}, removeEventListener() {} }

const { render, check, refsOf, parse, serialize } = await import('../src/lib/fields/template.js')
const { itemContext, locationContext, sampleContext, storeLookups } = await import('../src/lib/fields/context.js')
const catalog = await import('../src/lib/fields/catalog.js')
const storeMod = await import('../src/lib/store.js')
const { store, categoryShortName, categoryTemplateId, loadBootstrap } = storeMod

const data = (name) => JSON.parse(readFileSync(new URL(`../../backend/tests/data/${name}`, import.meta.url), 'utf8'))
const TEMPLATES = data('template_cases.json')
const CONTEXTS = data('context_cases.json')

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// ---- the template renderer ----------------------------------------------------------------------
test('template vectors: every case renders like the Python renderer', () => {
  const fails = []
  for (const c of TEMPLATES.cases) {
    const got = render(c.t, { ...TEMPLATES.base, ...(c.ctx || {}) }, { mode: c.mode })
    if (got !== c.out) fails.push(`${c.id}: ${JSON.stringify(got)} != ${JSON.stringify(c.out)}`)
  }
  assert.deepEqual(fails, [])
  assert.ok(TEMPLATES.cases.filter((c) => c.id.startsWith('legacy-')).length >= 60)
})

test('template vectors: check() messages and refsOf()', () => {
  for (const c of TEMPLATES.checks) assert.deepEqual(check(c.t, { mode: c.mode }), c.messages, JSON.stringify(c.t))
  for (const c of TEMPLATES.refs) assert.deepEqual(refsOf(c.t), c.refs, JSON.stringify(c.t))
})

test('render: modes, defaults and odd input', () => {
  const ctx = { f: { a: ' x  y ' } }
  assert.equal(render('{{f.a}}', ctx, { mode: 'name' }), 'x y')
  assert.equal(render('{{f.a}}', ctx), 'x  y')
  assert.equal(render('{{f.a}}', ctx, 'name'), 'x y')
  assert.equal(render('', ctx), '')
  assert.equal(render(null, ctx), '')
  assert.equal(render('{{code}}', null), '')
  assert.deepEqual(check(''), [])
  assert.deepEqual(refsOf(null), [])
})

test('parse: canonical tokens become field parts, the rest custom or text', () => {
  const parts = parse('{{category.short|after:"-"}}{{ident.serial|required}} {{ not a token }}')
  assert.deepEqual(parts[0], {
    kind: 'field', path: 'category.short', or: null, case: '', required: false, before: '', after: '-',
    raw: '{{category.short|after:"-"}}', custom: false,
  })
  assert.equal(parts[1].path, 'ident.serial')
  assert.equal(parts[1].required, true)
  assert.deepEqual(parts[2], { kind: 'text', text: ' {{ not a token }}' })
  const full = parse('{{f.serial|or:ident.serial|upper|required|before:"S/N "|after:" ."}}')[0]
  assert.deepEqual([full.or, full.case, full.required, full.before, full.after, full.custom], [{ path: 'ident.serial' }, 'upper', true, 'S/N ', ' .', false])
  assert.deepEqual(parse('{{f.site|or:"WH1"}}')[0].or, { text: 'WH1' })
  // another order, a filter twice, a token that does not parse: custom
  assert.equal(parse('{{f.a|upper|or:"x"}}')[0].custom, true)
  assert.equal(parse('{{f.a|upper|lower}}')[0].custom, true)
  assert.equal(parse('{{f.a|before:"x"|before:"y"}}')[0].custom, true)
  const bad = parse('{{f.serial|upr}}')[0]
  assert.deepEqual([bad.kind, bad.path, bad.custom, bad.raw], ['field', 'f.serial', true, '{{f.serial|upr}}'])
  assert.deepEqual(parse('{{{f.serial}}}').map((p) => p.kind), ['text', 'field', 'text'])
  assert.deepEqual(parse(''), [])
})

test('serialize: untouched templates come back unchanged, edited parts in the canonical form', () => {
  for (const c of [...TEMPLATES.cases, ...TEMPLATES.checks, ...TEMPLATES.refs]) assert.equal(serialize(parse(c.t)), c.t, JSON.stringify(c.t))
  const parts = parse('{{ f.serial }}-{{ident.mac|upper}}')
  assert.equal(serialize(parts), '{{ f.serial }}-{{ident.mac|upper}}')
  parts[0].before = 'S/N '
  parts[2].case = ''
  parts[2].required = true
  assert.equal(serialize(parts), '{{f.serial|before:"S/N "}}-{{ident.mac|required}}')
  assert.equal(serialize([
    { kind: 'field', path: 'f.serial', or: { path: 'ident.serial' }, case: 'upper', required: true, before: 'S/N ', after: '' },
  ]), '{{f.serial|or:ident.serial|upper|required|before:"S/N "}}')
  // quotes and backslashes are escaped; braces cannot be written inside quotes
  const t = serialize([{ kind: 'field', path: 'f.a', or: { text: 'a"b\\c' }, case: '', required: false, before: '{x}', after: '' }])
  assert.equal(t, '{{f.a|or:"a\\"b\\\\c"|before:"x"}}')
  assert.equal(render(t, { f: {} }), 'xa"b\\c')
  assert.deepEqual(check(t), [])
  assert.equal(serialize([{ kind: 'text', text: 'WH1-' }, { kind: 'field', path: 'ident.serial', required: true }]), 'WH1-{{ident.serial|required}}')
  assert.equal(serialize(null), '')
})

// ---- the context builders -------------------------------------------------------------------------
const look = {
  types: CONTEXTS.look.types,
  statuses: CONTEXTS.look.statuses,
  categories: CONTEXTS.look.categories,
  locationTypes: CONTEXTS.look.location_types,
}

test('context vectors: item contexts like fieldctx.py', () => {
  for (const c of CONTEXTS.items) {
    const ctx = itemContext(c.values, look, { org: c.org, today: c.today })
    assert.deepEqual(Object.keys(ctx), CONTEXTS.item_keys, c.id)
    if (c.context) assert.deepEqual(ctx, c.context, c.id)
    for (const [path, want] of Object.entries(c.expect)) assert.equal(render(`{{${path}}}`, ctx), want, `${c.id}: ${path}`)
  }
})

test('context vectors: location contexts like fieldctx.py', () => {
  for (const c of CONTEXTS.locations) {
    const ctx = locationContext(c.values, look, { org: c.org, today: c.today })
    assert.deepEqual(Object.keys(ctx), CONTEXTS.location_keys, c.id)
    if (c.context) assert.deepEqual(ctx, c.context, c.id)
    for (const [path, want] of Object.entries(c.expect)) assert.equal(render(`{{${path}}}`, ctx), want, `${c.id}: ${path}`)
  }
})

test('context: today as a Date, defaults, the samples', () => {
  const ctx = itemContext({ code: 'A' }, look, { today: new Date(2026, 10, 30, 23, 59) })
  assert.equal(ctx.date, '2026-11-30')
  assert.equal(ctx.item.created, '2026-11-30')
  assert.equal(itemContext().code, '')
  for (const target of ['item', 'location', 'blank']) assert.deepEqual(JSON.parse(JSON.stringify(catalog.SAMPLES[target])), CONTEXTS.samples[target], target)
})

test('sampleContext: field samples, the sample merge, old values kept', () => {
  store.config = { org_name: 'Acme' }
  const fields = [
    { key: 'serial', label: 'Serial number', type: 'code', lookup: true },
    { key: 'mac', label: 'MAC address', type: 'code', lookup: true },
    { key: 'base_mac', label: 'Base MAC', type: 'code', lookup: false },
    { key: 'site', label: 'Site', type: 'text', default: 'WH1' },
    { key: 'warranty', label: 'Warranty until', type: 'date' },
  ]
  const ctx = sampleContext('item', { fields, sample: { f: { site: 'WH2' }, category: { short: 'SW' }, name: 'X' } })
  assert.deepEqual(ctx.f, { serial: 'SN123456789', model: 'U6-Lite', mac: '78:45:58:AA:BB:CC', base_mac: '78:45:58:AA:BB:CC', site: 'WH2', warranty: 'Warranty until' })
  assert.equal(ctx.ident.mac, '78:45:58:AA:BB:CC')
  assert.equal(ctx.ident.base_mac, undefined)
  assert.deepEqual(ctx.category, { _: 'Network / Wi-Fi', name: 'Wi-Fi', path: 'Network / Wi-Fi', short: 'SW' })
  assert.equal(ctx.name, 'X')
  assert.equal(ctx.org, 'Acme')
  assert.equal(render('{{type}} {{category}} {{status}} {{location}}', ctx), 'Access point Network / Wi-Fi Received Shelf A-3')
  assert.equal(render('{{type}} {{path}}', sampleContext('location')), 'Shelf Main warehouse / Rack A')
  assert.equal(render('{{code}} {{org}}', sampleContext('blank')), '7K3M9QX Acme')
  assert.equal(sampleContext('any').code, '7K3M9QX')
  assert.equal(catalog.SAMPLES.item.f.serial, 'SN123456789', 'the shared sample is not changed')
})

// ---- the catalog ----------------------------------------------------------------------------------
function seedStore() {
  const f = (key, label, type = 'text', lookup = false, extra = {}) => ({ key, label, type, lookup, required: false, list: false, help: '', unit: '', options: [], default: null, ...extra })
  store.statuses = [{ id: 1, name: 'Received', label_template_id: null }, { id: 3, name: 'RMA', label_template_id: 9 }]
  store.categories = [
    { id: 1, name: 'Equipment', parent_id: null, fields: [f('asset_note', 'Asset note')], short_name: 'EQ', label_template_id: 4 },
    { id: 2, name: 'Wi-Fi', parent_id: 1, fields: [], short_name: '', label_template_id: null },
    { id: 5, name: 'Consumables', parent_id: null, fields: [], short_name: '', label_template_id: null },
  ]
  store.itemTypes = [
    {
      id: 3, name: 'Device', category_id: 1, unit: 'pcs', name_template: '{{input.prefix|after:"-"}}{{ident.serial|required}}',
      naming: { inputs: [{ key: 'prefix', label: 'Name prefix' }] },
      fields: [f('manufacturer', 'Manufacturer'), f('model', 'Model'), f('serial', 'Serial number', 'code', true), f('mac', 'MAC address', 'code', true), f('ok', 'Tested', 'boolean')],
    },
    { id: 6, name: 'Consumable', category_id: 5, unit: 'pcs', name_template: '', naming: { inputs: [] }, fields: [f('part_number', 'Part number', 'code', true)] },
  ]
  store.locationTypes = [{ id: 4, name: 'Shelf', fields: [f('aisle', 'Aisle')] }]
  store.workflows = [{ id: 2, kind: 'transition', options: { prompts: [
    { key: 'rma_number', label: 'RMA number', type: 'text', target: 'attribute' },
    { key: 'rma_tracking', label: 'Tracking number to vendor', type: 'code', target: 'identifier' },
  ] } }]
  store.config = { org_name: 'QuickIMS' }
}

const paths = (sources, id) => (sources.find((s) => s.id === id)?.fields || []).map((x) => x.path)

test('catalog: item label sources', () => {
  seedStore()
  const s = catalog.sourcesFor({ target: 'item', use: 'label' })
  assert.deepEqual(s.map((x) => x.id), ['item', 'fields', 'codes', 'type', 'category', 'status', 'location', 'other'])
  for (const src of s) assert.ok(src.label && src.icon && src.fields.every((x) => x.path && x.label && typeof x.sample === 'string'), src.id)
  assert.deepEqual(paths(s, 'item'), ['name', 'code', 'quantity', 'unit', 'notes', 'assignee', 'item.created'])
  assert.deepEqual(paths(s, 'fields'), ['f.manufacturer', 'f.model', 'f.ok', 'f.asset_note', 'f.rma_number'])
  assert.deepEqual(s.find((x) => x.id === 'fields').fields.map((x) => x.group), ['Item types', 'Item types', 'Item types', 'Categories', 'Workflow answers'])
  assert.deepEqual(paths(s, 'codes'), ['ident.serial', 'ident.mac', 'ident.part_number', 'ident.mpn', 'ident.gtin', 'ident.asset', 'ident.imei', 'ident.tracking', 'ident.other'])
  assert.deepEqual(paths(s, 'category'), ['category.name', 'category.path', 'category.short'])
  assert.deepEqual(paths(s, 'other'), ['date', 'org'])
  const cat = s.find((x) => x.id === 'category')
  assert.deepEqual(cat.fields.map((x) => [x.label, x.sample]), [['Category', 'Wi-Fi'], ['Category path', 'Network / Wi-Fi'], ['Category short name', 'AP']])
  assert.equal(s.find((x) => x.id === 'codes').fields[0].sample, 'SN123456789')
  assert.equal(s.find((x) => x.id === 'codes').fields[1].sample, '78:45:58:AA:BB:CC')
  // with a type: its effective fields, grouped
  const d = catalog.sourcesFor({ target: 'item', use: 'label', typeId: 3 })
  assert.deepEqual(d.find((x) => x.id === 'fields').fields.map((x) => [x.path, x.group]), [
    ['f.manufacturer', 'This type'], ['f.model', 'This type'], ['f.ok', 'This type'], ['f.asset_note', 'Categories'], ['f.rma_number', 'Workflow answers']])
  assert.deepEqual(paths(d, 'codes').slice(0, 3), ['ident.serial', 'ident.mac', 'ident.mpn'])
})

test('catalog: name, rule, location and blank sources', () => {
  seedStore()
  const n = catalog.sourcesFor({ target: 'item', use: 'name', typeId: 3 })
  assert.deepEqual(n.map((x) => x.id), ['item', 'fields', 'codes', 'type', 'category', 'status', 'location', 'other', 'input'])
  assert.deepEqual(paths(n, 'item'), ['code', 'quantity', 'unit', 'notes', 'assignee', 'item.created'])
  assert.equal(n[0].fields[0].sample, '•••••••')
  assert.deepEqual(paths(n, 'fields'), ['f.manufacturer', 'f.model', 'f.ok', 'f.asset_note'])
  assert.deepEqual(paths(n, 'other'), ['date'])
  assert.deepEqual(n.find((x) => x.id === 'input').fields, [{ path: 'input.prefix', label: 'Name prefix', sample: 'LOT7' }])
  const w = catalog.sourcesFor({ target: 'item', use: 'write' })
  assert.deepEqual(w.map((x) => x.id), ['fields', 'codes', 'ignore'])
  assert.deepEqual(paths(w, 'fields'), ['f.manufacturer', 'f.model', 'f.asset_note'], 'no boolean fields for scanned text')
  assert.deepEqual(paths(w, 'ignore'), ['ignore'])
  for (const src of w) for (const x of src.fields) assert.ok(catalog.isWritable(x.path), x.path)
  const loc = catalog.sourcesFor({ target: 'location', use: 'label' })
  assert.deepEqual(loc.map((x) => x.id), ['location', 'location_fields', 'other'])
  assert.deepEqual(paths(loc, 'location'), ['name', 'code', 'type.name', 'path', 'full_path', 'parent'])
  assert.deepEqual(loc[0].fields.map((x) => x.label), ['Name', 'QuickIMS code', 'Location type', 'Parent path', 'Full path', 'Parent'])
  assert.deepEqual(paths(loc, 'location_fields'), ['f.aisle'])
  const blank = catalog.sourcesFor({ target: 'blank', use: 'label' })
  assert.deepEqual(blank.map((x) => [x.id, x.fields.map((y) => y.path)]), [['label', ['code']], ['other', ['date', 'org']]])
})

test('catalog: describe() for v2 paths, legacy flat names and unknown paths', () => {
  seedStore()
  const d = (p, o) => {
    const r = catalog.describe(p, o)
    return r && [r.source, r.label]
  }
  assert.deepEqual(d('category.short'), ['Category', 'Category short name'])
  assert.deepEqual(d('category'), ['Category', 'Category path'])
  assert.deepEqual(d('type'), ['Type', 'Type'])
  assert.deepEqual(d('status'), ['Status', 'Status'])
  assert.deepEqual(d('location'), ['Location', 'Location'])
  assert.deepEqual(d('location_path'), ['Location', 'Location path'])
  assert.deepEqual(d('location_code'), ['Location', 'Location code'])
  assert.deepEqual(d('qr'), ['Item', 'QuickIMS code'])
  assert.deepEqual(d('name'), ['Item', 'Name'])
  assert.deepEqual(d('item.created'), ['Item', 'Date added'])
  assert.deepEqual(d('f.model'), ['Fields', 'Model'])
  assert.deepEqual(d('f.rma_number'), ['Fields', 'RMA number'])
  assert.deepEqual(d('ident.serial'), ['Codes', 'Serial number'])
  assert.deepEqual(d('ident.part_number'), ['Codes', 'Part number'])
  assert.deepEqual(d('ident_new.tracking'), ['Codes', 'Tracking number (newest)'])
  assert.deepEqual(d('ident.imei'), ['Codes', 'IMEI'])
  assert.deepEqual(d('input.prefix', { typeId: 3 }), ['Asked when scanning', 'Name prefix'])
  assert.deepEqual(d('date'), ['Other', "Today's date"])
  assert.deepEqual(d('org'), ['Other', 'Organization name'])
  assert.deepEqual(d('ignore'), ['Ignore', 'Ignore (do not store)'])
  assert.equal(catalog.describe('f.colour').unknown, true)
  assert.deepEqual(d('f.colour'), ['Fields', 'colour'])
  assert.equal(catalog.describe('bogus.path'), null)
  assert.equal(catalog.describe(''), null)
  assert.deepEqual(d('type', { target: 'location' }), ['Location', 'Location type'])
  assert.deepEqual(d('full_path', { target: 'location' }), ['Location', 'Full path'])
  assert.deepEqual(d('f.aisle', { target: 'location' }), ['Location fields', 'Aisle'])
  assert.deepEqual(d('code', { target: 'blank' }), ['Label', 'QuickIMS code'])
  assert.equal(catalog.describe('name', { target: 'blank' }), null)
  const r = catalog.describe('category.short')
  assert.equal(r.icon, 'folder')
  assert.equal(r.id, 'category')
})

test('catalog: constants and isWritable()', () => {
  assert.deepEqual([...catalog.IDENTITY_KINDS], ['serial', 'mac', 'imei', 'asset'])
  assert.deepEqual(Object.keys(catalog.KIND_LABELS), ['serial', 'mac', 'mpn', 'gtin', 'asset', 'imei', 'tracking', 'other'])
  assert.equal(catalog.KIND_LABELS.gtin, 'Product barcode (EAN/UPC)')
  assert.deepEqual(catalog.GS1_LABELS.map((x) => x.ai), ['21', '01', '240', '241', '10', '11', '17', '250', '8004'])
  assert.equal(catalog.GS1_LABELS[2].label, 'Additional product ID (part number)')
  for (const ok of ['f.serial', 'f.a_b9', 'ident.serial', 'ident.' + 'a'.repeat(32), 'ignore', 'f.' + 'a'.repeat(64)]) assert.ok(catalog.isWritable(ok), ok)
  for (const bad of ['f.Serial', 'f.', 'ident.' + 'a'.repeat(33), 'f.' + 'a'.repeat(65), 'ident_new.serial', 'code', 'category.short', 'ignore.x', '', null]) assert.ok(!catalog.isWritable(bad), String(bad))
  assert.throws(() => { catalog.SAMPLES.item.code = 'X' })
})

// ---- the store --------------------------------------------------------------------------------------
test('store: a bootstrap cached by an older version reads with the v2 defaults', async () => {
  const old = {
    me: { id: 1, role: 'admin', csrf_token: 't' }, config: {},
    statuses: [{ id: 1, name: 'Received' }],
    categories: [{ id: 1, name: 'Equipment', parent_id: null }, { id: 2, name: 'Wi-Fi', parent_id: 1 }],
    item_types: [{ id: 3, name: 'Device', fields: [], name_template: '{{f.manufacturer}} {{f.model}}' }, { id: 4, name: 'X', naming: null, fields: [] }],
    location_types: [], workflows: [], label_templates: [], printers: [],
  }
  globalThis.fetch = async () => new Response(JSON.stringify(old), { status: 200, headers: { 'content-type': 'application/json' } })
  assert.equal(await loadBootstrap(), true)
  assert.deepEqual(store.scanRules, [])
  assert.deepEqual(store.itemTypes.map((t) => t.naming), [{ inputs: [] }, { inputs: [] }])
  assert.deepEqual(store.categories.map((c) => [c.short_name, c.label_template_id]), [['', null], ['', null]])
  assert.equal(store.statuses[0].label_template_id, null)
  assert.equal(categoryShortName(2), '')
  assert.equal(categoryTemplateId(2), null)
  assert.equal(render('{{category.short}}', itemContext({ typeId: 3, categoryId: 2 }, storeLookups())), '')
  // a v2 bootstrap
  const v2 = {
    ...old,
    statuses: [{ id: 1, name: 'RMA', label_template_id: 7 }],
    categories: [
      { id: 1, name: 'Equipment', parent_id: null, short_name: 'EQ', label_template_id: 4 },
      { id: 2, name: 'Wi-Fi', parent_id: 1, short_name: '', label_template_id: null },
      { id: 3, name: 'Outdoor', parent_id: 2, short_name: 'AP', label_template_id: 8 },
      { id: 8, name: 'Loop', parent_id: 9, short_name: '', label_template_id: null },
      { id: 9, name: 'Loop 2', parent_id: 8, short_name: '', label_template_id: null },
    ],
    item_types: [{ id: 3, name: 'Device', fields: [], naming: { inputs: [{ key: 'prefix', label: 'Name prefix' }] } }],
    scan_rules: [{ id: 1, name: 'Serial number in GS1 codes (AI 21)', enabled: true, sort_order: 0, type_ids: [], outputs: [] }],
  }
  globalThis.fetch = async () => new Response(JSON.stringify(v2), { status: 200, headers: { 'content-type': 'application/json' } })
  assert.equal(await loadBootstrap(), true)
  assert.equal(store.scanRules.length, 1)
  assert.deepEqual(store.itemTypes[0].naming, { inputs: [{ key: 'prefix', label: 'Name prefix' }] })
  assert.equal(categoryShortName(2), 'EQ')
  assert.equal(categoryShortName(3), 'AP')
  assert.equal(categoryShortName(1), 'EQ')
  assert.equal(categoryShortName(99), '')
  assert.equal(categoryShortName(null), '')
  assert.equal(categoryShortName(8), '', 'a cycle ends')
  assert.equal(categoryTemplateId(2), 4)
  assert.equal(categoryTemplateId(3), 8)
  assert.equal(categoryTemplateId(8), null)
  assert.equal(store.statuses[0].label_template_id, 7)
  assert.equal(render('{{category.short|after:"-"}}{{f.serial}}', itemContext({ typeId: 3, categoryId: 2, attributes: { serial: 'S1' } }, storeLookups())), 'EQ-S1')
})

// ---- run ----------------------------------------------------------------------------------------------
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('ok  ', t.name)
  } catch (e) {
    failed++
    console.log('FAIL', t.name)
    console.log(e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n') : e)
  }
}
console.log(`fields: ${tests.length} tests, ${failed} failed`)
process.exit(failed ? 1 : 0)
