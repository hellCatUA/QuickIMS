// node scripts/test-naming.mjs - automatic names in the browser (src/lib/fields/naming.js): previewName() with
// a store filled by hand (the code placeholder, the Required warning, asked values, the category short name),
// the asked values and the "Last:" values this device remembers (localStorage, also when storage is denied),
// the Name field's states (linked / typed / auto_name) as pure functions, the name-mode vectors shared with
// the server (backend/tests/data/template_cases.json), and the Escape stack of src/lib/layers.js that the
// naming sheets use. No server, no browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// store.js reaches api.js, which listens to window events when it loads; storage.js reads window.localStorage.
const memory = new Map()
let storageDenied = false
const fakeStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
}
const keyListeners = []
globalThis.window = {
  addEventListener(type, fn, capture) {
    if (type === 'keydown') keyListeners.push({ fn, capture: !!capture })
  },
  removeEventListener(type, fn, capture) {
    const i = keyListeners.findIndex((l) => l.fn === fn && l.capture === !!capture)
    if (type === 'keydown' && i >= 0) keyListeners.splice(i, 1)
  },
  get localStorage() {
    if (storageDenied) throw new Error('SecurityError: access to localStorage is denied')
    return fakeStorage
  },
}

const naming = await import('../src/lib/fields/naming.js')
const { store } = await import('../src/lib/store.js')
const { render } = await import('../src/lib/fields/template.js')
const { openLayer } = await import('../src/lib/layers.js')
const {
  previewName, askedInputs, askedInputsFor, lastInputs, lastInputsFor, rememberInputs, lastChip, cleanInputs, nextAskKey,
  defaultQuestion, formIdentifiers, nameFromContext, sampleNameContext, requiredWarning, nameState, autoNameAction, typedName,
  useAutoName, nameRequest, withoutBraces, BRACES_MESSAGE, CODE_PLACEHOLDER,
} = naming

const TEMPLATES = JSON.parse(readFileSync(new URL('../../backend/tests/data/template_cases.json', import.meta.url), 'utf8'))

// ---- a store filled by hand ---------------------------------------------------------------------------
const serial = { key: 'serial', label: 'Serial number', type: 'code', lookup: true }
const mac = { key: 'mac', label: 'MAC address', type: 'code', lookup: true }
Object.assign(store, {
  config: { org_name: 'Acme' },
  statuses: [
    { id: 1, name: 'Received', is_default: true },
    { id: 2, name: 'RMA', is_default: false },
  ],
  categories: [
    { id: 1, name: 'Network', parent_id: null, short_name: '', fields: [] },
    { id: 2, name: 'Wi-Fi', parent_id: 1, short_name: 'AP', fields: [] },
    { id: 3, name: 'Outdoor', parent_id: 2, short_name: '', fields: [] },
    { id: 4, name: 'Switches', parent_id: null, short_name: 'SW', fields: [{ key: 'site', label: 'Site', type: 'text' }] },
  ],
  itemTypes: [
    { id: 1, name: 'Device', category_id: 2, name_template: '{{f.manufacturer}} {{f.model}}', naming: { inputs: [] },
      fields: [{ key: 'manufacturer', label: 'Manufacturer', type: 'text' }, { key: 'model', label: 'Model', type: 'text' }, serial, mac] },
    { id: 2, name: 'AP', category_id: 2, name_template: '{{category.short|after:"-"}}{{ident.serial|required}}', naming: { inputs: [] }, fields: [serial] },
    { id: 3, name: 'Lot item', category_id: null, name_template: '{{input.prefix|after:"-"}}{{ident.serial|required}}',
      naming: { inputs: [{ key: 'prefix', label: 'Lot' }, { key: 'unused', label: 'Not in the rule' }] }, fields: [serial] },
    { id: 4, name: 'Coded', category_id: null, name_template: '{{type}} {{code}}', naming: { inputs: [] }, fields: [] },
    { id: 5, name: 'Consumable', category_id: null, name_template: '', naming: { inputs: [] }, fields: [{ key: 'part_number', label: 'Part number', type: 'text' }] },
    { id: 6, name: 'Long', category_id: null, name_template: '{{f.text}}', naming: { inputs: [] }, fields: [{ key: 'text', label: 'Text', type: 'text' }] },
    { id: 7, name: 'Multi', category_id: null, name_template: '{{input.lot}} {{input.prefix2|before:"/"}} {{f.site|or:"WH1"|after:"-"}}{{ident.serial}}',
      naming: { inputs: [{ key: 'lot', label: '' }] }, fields: [serial, { key: 'site', label: 'Site', type: 'text' }] },
    { id: 8, name: 'In RMA', category_id: null, default_status_id: 2, name_template: '{{status}}', naming: { inputs: [] }, fields: [] },
    { id: 9, name: 'Blank rule', category_id: null, name_template: '   ', naming: { inputs: [] }, fields: [] },
    { id: 10, name: 'Odd', category_id: null, name_template: '{{f.a|required|upper}}{{f.b}}', naming: { inputs: [] }, fields: [] },
  ],
})

const tests = []
const test = (name, fn) => tests.push({ name, fn })
const fieldsOf = (id) => store.itemTypes.find((t) => t.id === id).fields

// ---- previewName --------------------------------------------------------------------------------------
test('previewName: the seeded rule, whitespace, no rule, no type', () => {
  const p = previewName({ typeId: 1, attributes: { manufacturer: ' Ubiquiti  ', model: 'U6-Lite' } })
  assert.deepEqual(p, { name: 'Ubiquiti U6-Lite', usesCode: false, emptyRequired: '', codeUnknown: false, fallback: false, rule: true })
  assert.equal(previewName({ typeId: 1, attributes: { manufacturer: 'Ubiquiti', model: '' } }).name, 'Ubiquiti')
  const empty = previewName({ typeId: 1, attributes: {} })
  assert.deepEqual([empty.name, empty.fallback, empty.emptyRequired], ['Device', true, ''], 'an empty render without Required: the type name, no warning')
  assert.deepEqual(previewName({ typeId: 5 }), { name: 'Consumable', usesCode: false, emptyRequired: '', codeUnknown: false, fallback: true, rule: false })
  assert.equal(previewName({ typeId: 9 }).rule, false, 'a rule of spaces is no rule (has_rule() strips)')
  assert.deepEqual(previewName({ typeId: 99 }), { name: '', usesCode: false, emptyRequired: '', codeUnknown: false, fallback: false, rule: false })
  assert.equal(previewName().name, '')
  assert.equal(previewName(null).name, '')
})

test('previewName: category short name - the type category for a new item, inherited, none for a stored item', () => {
  const ids = formIdentifiers([], { serial: 'SN1' }, fieldsOf(2))
  assert.deepEqual(ids, [{ kind: 'serial', value: 'SN1' }])
  assert.equal(previewName({ typeId: 2, identifiers: ids }).name, 'AP-SN1', 'new item without a category: the type category (Wi-Fi)')
  assert.equal(previewName({ typeId: 2, categoryId: 3, identifiers: ids }).name, 'AP-SN1', 'Outdoor inherits AP from Wi-Fi')
  assert.equal(previewName({ typeId: 2, categoryId: 4, identifiers: ids }).name, 'SW-SN1')
  assert.equal(previewName({ typeId: 2, categoryId: 1, identifiers: ids }).name, 'SN1', 'Network has no short name: the part is left out')
  assert.equal(previewName({ typeId: 2, categoryId: null, identifiers: ids, stored: true }).name, 'SN1', 'a stored item without a category has none')
})

test('previewName: a Required part that is empty gives the type name and names the part', () => {
  const p = previewName({ typeId: 2, identifiers: [] })
  assert.deepEqual([p.name, p.fallback, p.emptyRequired], ['AP', true, 'ident.serial'])
  assert.equal(requiredWarning(p.emptyRequired, 2), 'Serial number is empty – the name will be “AP”.')
  assert.equal(requiredWarning('', 2), '')
  // a "custom" token (filters in another order) with required
  const odd = previewName({ typeId: 10, attributes: { b: 'x' } })
  assert.deepEqual([odd.name, odd.emptyRequired], ['Odd', 'f.a'])
  assert.equal(previewName({ typeId: 10, attributes: { a: 'q', b: 'x' } }).name, 'Qx')
  // a lookup field read through ident.<kind>: the attribute alone is enough for a new item (formIdentifiers)
  assert.equal(previewName({ typeId: 2, attributes: { serial: 'SN2' }, identifiers: formIdentifiers([], { serial: 'SN2' }, fieldsOf(2)) }).name, 'AP-SN2')
})

test('previewName: the code placeholder until the item is saved, a pre-printed code when one is scanned', () => {
  const p = previewName({ typeId: 4 })
  assert.deepEqual([p.name, p.usesCode, p.codeUnknown], [`Coded ${CODE_PLACEHOLDER}`, true, true])
  const q = previewName({ typeId: 4, code: ' 7K3M9QX ' })
  assert.deepEqual([q.name, q.usesCode, q.codeUnknown], ['Coded 7K3M9QX', true, false])
  assert.equal(previewName({ typeId: 1, attributes: { manufacturer: 'A' } }).usesCode, false)
})

test('previewName: asked values - trimmed, cut at 100, a missing one empty, unknown keys ignored, never the last value', () => {
  const ids = [{ kind: 'serial', value: 'SN1' }]
  assert.equal(previewName({ typeId: 3, identifiers: ids, input: { prefix: '  LOT7 ' } }).name, 'LOT7-SN1')
  assert.equal(previewName({ typeId: 3, identifiers: ids, input: {} }).name, 'SN1')
  assert.equal(previewName({ typeId: 3, identifiers: ids, input: { Prefix: 'X', other: 'Y' } }).name, 'SN1')
  const long = 'L'.repeat(150)
  assert.equal(previewName({ typeId: 3, identifiers: ids, input: { prefix: long } }).name, 'L'.repeat(100) + '-SN1')
  memory.set('qims.naming.last.3', JSON.stringify({ prefix: 'LOT7' }))
  assert.equal(previewName({ typeId: 3, identifiers: ids }).name, 'SN1', 'the last value is offered as a chip, never used by itself')
  memory.clear()
  assert.equal(previewName({ typeId: 7, identifiers: ids, input: { lot: 'L1', prefix2: 'P2' } }).name, 'L1 /P2 WH1-SN1')
  assert.equal(previewName({ typeId: 7, identifiers: ids, attributes: { site: 'S9' } }).name, 'S9-SN1')
})

test('previewName: the status - the type default or the global default for a new item, as given for a stored one', () => {
  assert.equal(previewName({ typeId: 8 }).name, 'RMA')
  assert.equal(previewName({ typeId: 8, statusId: 1 }).name, 'Received')
  assert.equal(previewName({ typeId: 8, statusId: null, stored: true }).name, 'In RMA')
  store.itemTypes.find((t) => t.id === 8).default_status_id = 77 // a status that no longer exists
  assert.equal(previewName({ typeId: 8 }).name, 'Received')
  store.itemTypes.find((t) => t.id === 8).default_status_id = 2
})

test('previewName: cut to 255 characters (code points), a space at the cut dropped', () => {
  const name = previewName({ typeId: 6, attributes: { text: 'a'.repeat(254) + ' b' + 'c'.repeat(20) } }).name
  assert.equal(name, 'a'.repeat(254))
  const emoji = previewName({ typeId: 6, attributes: { text: '😀'.repeat(300) } }).name
  assert.equal(Array.from(emoji).length, 255)
  assert.equal(emoji, '😀'.repeat(255))
})

test('nameFromContext: the name-mode vectors shared with the server (render_name)', () => {
  let n = 0
  for (const c of TEMPLATES.cases) {
    if (c.mode !== 'name') continue
    const out = nameFromContext(c.t, { ...TEMPLATES.base, ...(c.ctx || {}) }, 'Type')
    assert.equal(out.name, c.out || 'Type', c.id)
    assert.equal(out.fallback, !c.out, c.id)
    n++
  }
  assert.ok(n >= 10, `${n} name-mode vectors`)
})

test('formIdentifiers: the codes first, then the lookup fields in field order, as create_item stores them', () => {
  const fields = [serial, { key: 'model', label: 'Model', type: 'text' }, mac, { key: 'ports', label: 'Ports', type: 'multiselect', lookup: true }, { key: 'Bad Key', lookup: true }]
  const got = formIdentifiers(
    [{ kind: 'tracking', value: ' 1Z999 ' }, { kind: 'serial', value: '' }, { kind: 'Asset Tag', value: 'A1' }, { kind: 'x-y', value: 'B' }],
    { serial: 'SN1', model: 'M', mac: '00:11', ports: ['p1', '', 'p2'], 'Bad Key': 'K' },
    fields,
  )
  assert.deepEqual(got, [
    { kind: 'tracking', value: '1Z999' }, { kind: 'asset_tag', value: 'A1' }, { kind: 'other', value: 'B' },
    { kind: 'serial', value: 'SN1' }, { kind: 'mac', value: '00:11' }, { kind: 'ports', value: 'p1' }, { kind: 'ports', value: 'p2' },
    { kind: 'bad_key', value: 'K' },
  ], 'kinds are cleaned like clean_kind(): lower case, spaces to _, else other')
  assert.deepEqual(formIdentifiers(null, null, null), [])
  assert.deepEqual(formIdentifiers([{ kind: 'serial', value: 'S' }], { serial: 'S' }, [serial]), [{ kind: 'serial', value: 'S' }], 'the same code once')
})

test('sampleNameContext: the real type, category and status, sample fields, the code placeholder, LOT7', () => {
  const ctx = sampleNameContext(1)
  assert.equal(ctx.code, CODE_PLACEHOLDER)
  assert.deepEqual([ctx.type.name, ctx.category.name, ctx.category.short, ctx.status.name, ctx.org], ['Device', 'Wi-Fi', 'AP', 'Received', ''])
  assert.equal(nameFromContext('{{f.manufacturer}} {{f.model}}', ctx, 'Device').name, 'Manufacturer Model')
  assert.equal(render('{{ident.serial}}', ctx), 'SN123456789')
  assert.deepEqual(sampleNameContext(3).input, { prefix: 'LOT7' })
  assert.deepEqual(sampleNameContext(3, { input: { prefix: 'LOT9' } }).input, { prefix: 'LOT9' })
  assert.equal(sampleNameContext(2, { categoryId: 4 }).category.short, 'SW')
  assert.equal(sampleNameContext(null).type.name, '')
})

// ---- asked values -------------------------------------------------------------------------------------
test('askedInputs: the rule declares them, naming.inputs gives the questions', () => {
  assert.deepEqual(askedInputs(3), [{ key: 'prefix', label: 'Lot' }])
  assert.deepEqual(askedInputs(7), [{ key: 'lot', label: 'Lot' }, { key: 'prefix2', label: 'Name prefix 2' }])
  assert.deepEqual(askedInputs(1), [])
  assert.deepEqual(askedInputs(99), [])
  assert.deepEqual(askedInputs(null), [])
  assert.deepEqual(askedInputsFor([3, 7, 1]), [{ key: 'prefix', label: 'Lot' }, { key: 'lot', label: 'Lot' }, { key: 'prefix2', label: 'Name prefix 2' }])
  assert.deepEqual(['prefix', 'prefix3', 'serial_no', 'x'].map(defaultQuestion), ['Name prefix', 'Name prefix 3', 'Serial no', 'X'])
})

test('nextAskKey: prefix, prefix2, prefix3, then none', () => {
  assert.equal(nextAskKey([]), 'prefix')
  assert.equal(nextAskKey(['prefix']), 'prefix2')
  assert.equal(nextAskKey(['prefix', 'prefix3']), 'prefix2')
  assert.equal(nextAskKey(['lot']), 'prefix')
  assert.equal(nextAskKey(['prefix', 'prefix2', 'prefix3']), null)
  assert.equal(nextAskKey(['a', 'b', 'c']), null)
  assert.equal(nextAskKey(null), 'prefix')
})

test('cleanInputs: as the server reads name_input', () => {
  assert.deepEqual(cleanInputs({ prefix: ' A ', Bad: 'x', 'a-b': 'y', n: 5, b: true, z: null, o: { x: 1 } }), { prefix: 'A', n: '5', b: 'Yes', z: '' })
  assert.deepEqual(cleanInputs({ a: '', b: ' x ' }, { dropEmpty: true }), { b: 'x' })
  const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, 'v']))
  assert.equal(Object.keys(cleanInputs(many)).length, 10)
  assert.equal(cleanInputs({ a: 'x'.repeat(120) }).a.length, 100)
  assert.deepEqual(cleanInputs(null), {})
  assert.deepEqual(cleanInputs(['a']), {})
})

test('the Last: values - per type on this device, empty values keep the earlier one, never prefilled', () => {
  memory.clear()
  assert.deepEqual(lastInputs(3), {})
  assert.deepEqual(rememberInputs(3, { prefix: ' LOT7 ', unused: 'x', other: 'y' }), { prefix: 'LOT7' }, 'only the asked keys')
  assert.equal(memory.get('qims.naming.last.3'), '{"prefix":"LOT7"}')
  assert.deepEqual(lastInputs(3), { prefix: 'LOT7' })
  rememberInputs(3, { prefix: '' })
  assert.deepEqual(lastInputs(3), { prefix: 'LOT7' }, 'an empty value keeps the last one')
  rememberInputs(3, { prefix: 'LOT8' })
  assert.deepEqual(lastInputs(3), { prefix: 'LOT8' })
  assert.deepEqual(lastInputs(7), {})
  rememberInputs(7, { lot: 'L1' })
  assert.deepEqual(lastInputsFor([3, 7]), { prefix: 'LOT8', lot: 'L1' })
  assert.deepEqual(rememberInputs(null, { prefix: 'x' }), {})
  assert.deepEqual(lastInputs(undefined), {})
  memory.set('qims.naming.last.3', 'not json')
  assert.deepEqual(lastInputs(3), {})
  memory.set('qims.naming.last.3', JSON.stringify({ prefix: 7, Bad: 'x', e: '' }))
  assert.deepEqual(lastInputs(3), { prefix: '7' })
  // a type the store does not know (yet): every valid key is kept
  rememberInputs(123, { a: 'x' })
  assert.deepEqual(lastInputs(123), { a: 'x' })
})

test('the Last: values when the browser denies storage (Nextcloud frame): nothing breaks', () => {
  storageDenied = true
  try {
    assert.deepEqual(lastInputs(3), {})
    assert.deepEqual(rememberInputs(3, { prefix: 'LOT9' }), { prefix: 'LOT9' })
    assert.deepEqual(lastInputs(3), {})
  } finally {
    storageDenied = false
  }
})

test('lastChip: offered when there is a last value that is not already entered', () => {
  const last = { prefix: 'LOT7' }
  assert.equal(lastChip(last, 'prefix', ''), 'LOT7')
  assert.equal(lastChip(last, 'prefix', undefined), 'LOT7')
  assert.equal(lastChip(last, 'prefix', 'LOT7'), '')
  assert.equal(lastChip(last, 'prefix', ' LOT7 '), '')
  assert.equal(lastChip(last, 'prefix', 'LOT8'), 'LOT7')
  assert.equal(lastChip(last, 'lot', ''), '')
  assert.equal(lastChip(null, 'prefix', ''), '')
})

test('withoutBraces: text that becomes template text refuses {, } and |', () => {
  assert.deepEqual(withoutBraces('S/N '), { text: 'S/N ', caret: 4, refused: false })
  assert.deepEqual(withoutBraces('a{b|c}', 4), { text: 'abc', caret: 2, refused: true }, 'the caret after "a{b|" moves back by 2')
  assert.deepEqual(withoutBraces('{{x}}'), { text: 'x', caret: 1, refused: true })
  assert.deepEqual(withoutBraces(null), { text: '', caret: 0, refused: false })
  assert.deepEqual(withoutBraces('ab', 9), { text: 'ab', caret: 2, refused: false })
  assert.equal(BRACES_MESSAGE, 'Braces and | are not allowed here')
})

// ---- the Name field's states ----------------------------------------------------------------------------
test('nameState: linked / plain / typed / auto', () => {
  assert.equal(nameState({ hasRule: true }), 'linked')
  assert.equal(nameState({ hasRule: true, name: '  ' }), 'linked', 'spaces only: still linked')
  assert.equal(nameState({ hasRule: false }), 'plain')
  assert.equal(nameState({ hasRule: true, name: 'Mine' }), 'typed')
  assert.equal(nameState({ editing: true, hasRule: true, name: 'Old' }), 'typed')
  assert.equal(nameState({ editing: true, hasRule: true, name: 'AP-1', autoName: true }), 'auto')
  assert.equal(nameState(), 'plain')
})

test('the Auto-name button: no rule, new item, edit item online and offline', () => {
  assert.equal(autoNameAction({ hasRule: false }), 'no-rule')
  assert.equal(autoNameAction({ hasRule: false, editing: true }), 'no-rule')
  assert.equal(autoNameAction({ hasRule: true }), 'clear')
  assert.equal(autoNameAction({ hasRule: true, online: false }), 'clear', 'a new item is named when its op is applied: no connection needed')
  assert.equal(autoNameAction({ hasRule: true, editing: true }), 'confirm')
  assert.equal(autoNameAction({ hasRule: true, editing: true, online: false }), 'offline')
})

test('typing, Use it, and the save request', () => {
  assert.deepEqual(typedName('Mine'), { name: 'Mine', autoName: false })
  assert.deepEqual(typedName(null), { name: '', autoName: false })
  assert.deepEqual(useAutoName('AP-1'), { name: 'AP-1', autoName: true })
  // new item: linked -> name null; asked values without empty ones and without keys the type does not ask
  assert.deepEqual(nameRequest({ typeId: 3, name: '', inputs: { prefix: ' LOT7 ', unused: 'x' } }), { name: null, name_input: { prefix: 'LOT7' } })
  assert.deepEqual(nameRequest({ typeId: 3, name: ' Mine ', inputs: { prefix: '' } }), { name: 'Mine', name_input: {} })
  // edit item
  assert.deepEqual(nameRequest({ editing: true, typeId: 3, name: ' New name ' }), { name: 'New name' })
  assert.deepEqual(nameRequest({ editing: true, typeId: 3, autoName: true, inputs: { prefix: 'LOT7' }, recorded: { prefix: 'LOT7' } }), { auto_name: true })
  assert.deepEqual(nameRequest({ editing: true, typeId: 3, autoName: true, inputs: { prefix: 'LOT9' }, recorded: { prefix: 'LOT7' } }), { auto_name: true, name_input: { prefix: 'LOT9' } })
  assert.deepEqual(nameRequest({ editing: true, typeId: 3, autoName: true, inputs: { prefix: '' }, recorded: { prefix: 'LOT7' } }), { auto_name: true, name_input: { prefix: '' } }, 'an emptied value is sent')
  assert.deepEqual(nameRequest({ editing: true, typeId: 3, autoName: true, inputs: {}, recorded: {} }), { auto_name: true })
  assert.deepEqual(nameRequest({ editing: true, typeId: 1, autoName: true, inputs: { prefix: 'x' } }), { auto_name: true }, 'the type asks nothing')
})

// ---- layers (the naming sheets over dialogs) ----------------------------------------------------------
function escape() {
  const e = { key: 'Escape', isComposing: false, stopped: false, stopPropagation() { this.stopped = true } }
  for (const l of [...keyListeners]) if (l.capture) l.fn(e)
  return e
}

test('layers: Escape closes only the top-most layer, in the capture phase, and stops the event', () => {
  assert.equal(keyListeners.length, 0, 'no listener while no layer is open')
  const closed = []
  const releaseA = openLayer(() => closed.push('A'))
  const releaseB = openLayer(() => closed.push('B'))
  assert.deepEqual(keyListeners.map((l) => l.capture), [true], 'one capture listener on window')
  let e = escape()
  assert.deepEqual(closed, ['B'])
  assert.equal(e.stopped, true)
  releaseB()
  releaseB() // twice is harmless
  e = escape()
  assert.deepEqual(closed, ['B', 'A'])
  // a layer that keeps itself open (it asks first) stays the top one
  e = escape()
  assert.deepEqual(closed, ['B', 'A', 'A'])
  releaseA()
  assert.equal(keyListeners.length, 0, 'the listener goes with the last layer')
  e = escape()
  assert.equal(e.stopped, false)
  assert.deepEqual(closed, ['B', 'A', 'A'])
})

test('layers: other keys, typing in an IME, a close that throws, release out of order', () => {
  const closed = []
  const releaseA = openLayer(() => closed.push('A'))
  const releaseB = openLayer(() => closed.push('B'))
  const other = { key: 'Enter', stopPropagation() { this.stopped = true } }
  keyListeners[0].fn(other)
  assert.equal(other.stopped, undefined)
  const ime = { key: 'Escape', isComposing: true, stopPropagation() { this.stopped = true } }
  keyListeners[0].fn(ime)
  assert.deepEqual([closed, ime.stopped], [[], undefined])
  releaseA() // the lower one goes first
  escape()
  assert.deepEqual(closed, ['B'])
  releaseB()
  const quiet = console.error
  console.error = () => {}
  try {
    const release = openLayer(() => {
      throw new Error('boom')
    })
    assert.equal(escape().stopped, true)
    release()
  } finally {
    console.error = quiet
  }
  const release = openLayer()
  assert.equal(escape().stopped, true, 'a layer without close() still takes the Escape')
  release()
  assert.equal(keyListeners.length, 0)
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
console.log(`naming: ${tests.length} tests, ${failed} failed`)
process.exit(failed ? 1 : 0)
