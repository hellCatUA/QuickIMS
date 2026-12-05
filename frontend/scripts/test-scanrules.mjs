// node scripts/test-scanrules.mjs - the scan rules engine and what uses its results (design F3a, §3.4):
// lib/scan/rules.js (prepareScan, applyRules, testRule, suggestRules, describeRule, COMMON_RULES),
// lib/scan/materialize.js (materialize, identityOf) and lib/scanner/burst.js (joinBursts).
// Plain node:assert, no browser, no network. Every sample is invented.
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
const tones = []
class FakeAudioContext {
  constructor() {
    this.state = 'running'
    this.currentTime = 0
    this.destination = {}
  }
  resume() {
    return Promise.resolve()
  }
  createOscillator() {
    const o = { type: 'sine', frequency: { value: 0 }, connect() {}, stop() {}, start: () => tones.push(o.frequency.value) }
    return o
  }
  createGain() {
    return { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
  }
}
globalThis.window = { AudioContext: FakeAudioContext, localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {} }
const HOOKS = `
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier)) return next(specifier + '.js', context)
    throw e
  }
}`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)
const R = await import('../src/lib/scan/rules.js')
const M = await import('../src/lib/scan/materialize.js')
const { joinBursts } = await import('../src/lib/scanner/burst.js')
const { store } = await import('../src/lib/store.js')
const ui = await import('../src/lib/ui.js')
const { prepareScan, applyRules, testRule, suggestRules, describeRule, COMMON_RULES } = R
const { materialize, identityOf } = M

// ---- tiny harness ---------------------------------------------------------------------------
const tests = []
const test = (name, fn) => tests.push({ name, fn })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const GS = '\x1d'

// ---- fixtures: the seeded Device plus two invented types -----------------------------------------
const field = (key, label, type = 'text', extra = {}) => ({ key, label, type, required: false, lookup: type === 'code', list: false, help: '', unit: '', options: [], default: null, ...extra })
const DEVICE = { id: 1, name: 'Device', category_id: null, fields: [field('manufacturer', 'Manufacturer'), field('model', 'Model'), field('serial', 'Serial number', 'code'), field('mac', 'MAC address', 'code')] }
const SWITCH = { id: 2, name: 'Switch', category_id: null, fields: [field('sn', 'Switch serial', 'code', { unique: true }), field('site', 'Site')] }
const CABLE = { id: 3, name: 'Cable', category_id: null, tracking: 'bulk', fields: [field('part_number', 'Part number', 'code')] }
store.itemTypes = [DEVICE, SWITCH, CABLE]
store.categories = []

/** One output in the stored shape (defaults like services/scan_rules.py fill them). */
const o = (ref, from, extra = {}) => ({ ref, from, ...extra })
const rule = (name, outputs, extra = {}) => ({ id: name, name, enabled: true, sort_order: 0, type_ids: [], outputs, ...extra })
const values = (scan, rules, opts) => applyRules(prepareScan(scan), rules, opts)?.values ?? null
const one = (scan, output, opts) => testRule(rule('t', [output]), prepareScan(scan), opts)
const common = (id) => COMMON_RULES.find((c) => c.id === id).rule
const byRank = () => [...COMMON_RULES].sort((a, b) => a.rank - b.rank).map((c) => c.rule)

// =================================================================================================
// prepareScan
// =================================================================================================
test('prepareScan: AIM id removed, ends trimmed, control characters out of text, lines split at CR/LF', () => {
  const p = prepareScan(`  ]Q1SN:FOC1234X0YZ${GS}MAC:00:11:22:33:44:55\r\n`)
  assert.equal(p.aim, ']Q1')
  assert.equal(p.body, `SN:FOC1234X0YZ${GS}MAC:00:11:22:33:44:55`)
  assert.equal(p.text, 'SN:FOC1234X0YZMAC:00:11:22:33:44:55')
  assert.deepEqual(p.lines, [`SN:FOC1234X0YZ${GS}MAC:00:11:22:33:44:55`])
  assert.deepEqual(p.pairs, { SN: 'FOC1234X0YZ', MAC: '00:11:22:33:44:55' }, 'GS separates named values')
  assert.equal(p.raw, `  ]Q1SN:FOC1234X0YZ${GS}MAC:00:11:22:33:44:55\r\n`)
  const m = prepareScan('\r\nSN:E2E-2\r\n\r\n  MAC:78:45:58:00:00:02 \n')
  assert.equal(m.aim, null)
  assert.deepEqual(m.lines, ['SN:E2E-2', 'MAC:78:45:58:00:00:02'], 'empty lines dropped, each trimmed')
  assert.equal(m.text, 'SN:E2E-2  MAC:78:45:58:00:00:02', 'control characters removed, the spaces between stay')
  assert.equal(prepareScan(']C0FOC1').text, 'FOC1', 'AIM ]C0 removed (a Code 128 label)')
  assert.equal(prepareScan('').text, '')
  assert.equal(prepareScan(null).body, '')
})

test('prepareScan: GS1 with the ]C1 AIM id and GS, without AIM id but with GS, and in parentheses', () => {
  assert.deepEqual(prepareScan(`]C1010081788202134521SN77${GS}240C9120AXI-B`).gs1, { '01': '00817882021345', 21: 'SN77', 240: 'C9120AXI-B' })
  assert.deepEqual(prepareScan(`01008178820213452117${GS}10LOT1`).gs1, { '01': '00817882021345', 21: '17', 10: 'LOT1' }, 'GS alone marks GS1 data')
  assert.deepEqual(prepareScan('(01)00817882021345(21)SN77').gs1, { '01': '00817882021345', 21: 'SN77' })
  assert.deepEqual(prepareScan('0100817882021345').gs1, {}, 'digits without an AIM id or GS are not GS1')
})

test('prepareScan: named values from JSON, a URL query, SN:…;MAC:… and PID:… VID:… SN:…', () => {
  assert.deepEqual(prepareScan('{"sn":"FOC1","dev":{"mac":"00:11:22:33:44:55","port":5},"ok":true,"list":[1]}').pairs, { SN: 'FOC1', DEVMAC: '00:11:22:33:44:55', DEVPORT: '5' }, 'flattened strings and numbers')
  assert.deepEqual(prepareScan('https://example.com/d?sn=FOC9&mac=0011.2233.4455&s%2Fn=X').pairs, { SN: 'FOC9', MAC: '0011.2233.4455' }, 'the first of two names that normalize the same wins')
  assert.deepEqual(prepareScan('https://example.com/device/FOC9').pairs, {}, 'a URL without a query')
  assert.deepEqual(prepareScan('SN:FOC1;MAC:00:11:22:33:44:55;PN:C9120AXI-B').pairs, { SN: 'FOC1', MAC: '00:11:22:33:44:55', PN: 'C9120AXI-B' })
  assert.deepEqual(prepareScan('PID:C9120AXI-B VID:V01 SN:FOC1234X0YZ').pairs, { PID: 'C9120AXI-B', VID: 'V01', SN: 'FOC1234X0YZ' })
  assert.deepEqual(prepareScan('S/N: FOC1234X5YZ').pairs, { SN: 'FOC1234X5YZ' }, 'S/N = SN')
  assert.deepEqual(prepareScan('Serial Number = 22X|P/N=AB-1,mac=1&x=2').pairs, { SERIALNUMBER: '22X', PN: 'AB-1', MAC: '1', X: '2' })
  assert.deepEqual(prepareScan('{not json: 1}').pairs, { JSON: '1}' }, 'a body that only starts with { is matched by the pattern')
  assert.deepEqual(prepareScan('FOC1234X0YZ').pairs, {})
})

// =================================================================================================
// Where it is
// =================================================================================================
test('from all: the cleaned text', () => {
  assert.deepEqual(one(']C0 FOC 1234 ', o('ident.serial', { kind: 'all' })).values, { 'ident.serial': 'FOC1234' }, 'spaces removed by default')
  assert.deepEqual(one('FOC 1234', o('ident.serial', { kind: 'all' }, { clean: { nospace: false } })).values, { 'ident.serial': 'FOC 1234' })
})

test('from after: first line with a text, at the start or after a non-alphanumeric character, case-insensitive', () => {
  const after = (scan, texts, stop = 'end', clean) => one(scan, o('ident.serial', { kind: 'after', texts, stop }, clean ? { clean } : {})).values['ident.serial'] ?? null
  assert.equal(after('S/N: FOC1234X5YZ', ['S/N']), 'FOC1234X5YZ')
  assert.equal(after('s/n FOC1', ['S/N']), 'FOC1', 'case-insensitive')
  assert.equal(after('SN=FOC1', ['SN']), 'FOC1')
  assert.equal(after('SN#FOC1', ['SN']), 'FOC1')
  assert.equal(after('SN.FOC1', ['SN']), 'FOC1')
  assert.equal(after('SN :  FOC1', ['SN']), 'FOC1', 'spaces around the separator')
  assert.equal(after('Model X; S/N: FOC1', ['S/N']), 'FOC1', 'after a space')
  assert.equal(after('MSN:FOC1', ['SN']), null, 'not inside a word')
  assert.equal(after('Line 1\r\nSerial: FOC2 rev B\r\nS/N: FOC3', ['S/N', 'Serial']), 'FOC2revB', 'the first line where one occurs; spaces removed by default')
  assert.equal(after('Serial: FOC2 rev B', ['Serial'], 'space'), 'FOC2', 'Stop at the first space')
  assert.equal(after('Serial: FOC2 rev B', ['Serial'], 'end', { nospace: false }), 'FOC2 rev B')
  assert.equal(after('SN S/N: FOC9', ['S/N', 'SN']), 'S/N:FOC9', 'the earliest occurrence wins')
  assert.equal(after('S/N:', ['S/N']), null, 'nothing after it')
  assert.equal(after('Part (x): A1', ['Part (x)']), 'A1', 'texts are literal, not patterns')
})

test('from gs1, key and part', () => {
  const v = (scan, from, extra) => one(scan, o('ident.serial', from, extra)).values['ident.serial'] ?? null
  assert.equal(v('(01)00817882021345(21)SN77', { kind: 'gs1', ai: '21' }), 'SN77')
  assert.equal(v('(01)00817882021345(21)SN77', { kind: 'gs1', ai: '240' }), null)
  assert.equal(v('SN:FOC1;MAC:00:11', { kind: 'key', key: 's/n' }), 'FOC1', 'the rule names a value the way the label does')
  assert.equal(v('PID:C9120 VID:V01', { kind: 'key', key: 'vid' }), 'V01')
  // parts: Automatic = the first of New line ; | , Tab that occurs, else runs of spaces
  assert.equal(v('A1;B2|C3', { kind: 'part', index: 2, sep: 'auto' }), 'B2|C3', '; before |')
  assert.equal(v('A1|B2,C3', { kind: 'part', index: 2, sep: 'auto' }), 'B2,C3', '| before ,')
  assert.equal(v('A1,B2\tC3', { kind: 'part', index: 2, sep: 'auto' }), 'B2\tC3'.replace('\t', ''), ', before Tab (the Tab is a control character)')
  assert.equal(v('A1;B2\r\nC3;D4', { kind: 'part', index: 2, sep: 'auto' }), 'C3;D4', 'New line first')
  assert.equal(v('A1  B2   C3', { kind: 'part', index: 3, sep: 'auto' }), 'C3', 'runs of spaces')
  assert.equal(v('A1  B2   C3', { kind: 'part', index: -1, sep: 'space' }), 'C3', 'from the end')
  assert.equal(v('A1;B2;C3', { kind: 'part', index: -3, sep: ';' }), 'A1')
  assert.equal(v('A1;B2;C3', { kind: 'part', index: 4, sep: ';' }), null, 'out of range')
  assert.equal(v('A1;;C3', { kind: 'part', index: 2, sep: ';' }), null, 'an empty part is not found')
  assert.equal(v('A1/B2', { kind: 'part', index: 2, sep: '/' }), 'B2')
  assert.equal(v('A1\tB2', { kind: 'part', index: 2, sep: 'tab' }), 'B2')
  assert.equal(v('A1,B2', { kind: 'part', index: 1, sep: ',' }), 'A1')
  assert.equal(v('A1\nB2', { kind: 'part', index: 2, sep: 'newline' }), 'B2')
})

test('from regex: group 1 or the whole match; case-insensitive unless Match case; a broken pattern is skipped', () => {
  const v = (scan, pattern, extra = {}) => one(scan, o('ident.serial', { kind: 'regex', pattern, ...extra })).values['ident.serial'] ?? null
  assert.equal(v('Model U6 serial ab-123 rev', 'serial\\s+([a-z]{2}-\\d+)'), 'ab-123')
  assert.equal(v('XX FOC1234 YY', 'FOC\\d+'), 'FOC1234', 'the whole match without a group')
  assert.equal(v('xx foc1234', 'FOC\\d+'), 'foc1234', 'flag i')
  assert.equal(v('xx foc1234', 'FOC\\d+', { case: true }), null, 'Match case')
  assert.equal(v('A1', '(x)?A1'), null, 'group 1 did not take part: not found')
  const warn = console.warn
  const warned = []
  console.warn = (...a) => warned.push(a.join(' '))
  try {
    assert.equal(v('ABC', '(unclosed'), null)
    assert.equal(v('ABC', '(unclosed'), null)
    assert.equal(warned.length, 1, 'warned once per pattern')
    assert.equal(v('A'.repeat(10), 'A'.repeat(201)), null, 'patterns are at most 200 characters')
  } finally {
    console.warn = warn
  }
})

// =================================================================================================
// Clean up and check
// =================================================================================================
test('clean up: spaces, - : ., UPPERCASE, MAC formats (only for 12 hex digits)', () => {
  const c = (scan, clean) => one(scan, o('ident.mac', { kind: 'all' }, { clean })).values['ident.mac'] ?? null
  assert.equal(c('00 11 22', { nospace: true }), '001122')
  assert.equal(c('a-b:c.d', { nosep: true }), 'abcd')
  assert.equal(c('abc', { upper: true }), 'ABC')
  assert.equal(c('00:11:22:aa:bb:cc', { mac: 'colon' }), '00:11:22:AA:BB:CC')
  assert.equal(c('0011.22aa.bbcc', { mac: 'colon' }), '00:11:22:AA:BB:CC')
  assert.equal(c('00-11-22-aa-bb-cc', { mac: 'plain' }), '001122AABBCC')
  assert.equal(c('001122AABBCC', { mac: 'dot' }), '0011.22aa.bbcc')
  assert.equal(c('00:11:22:aa:bb:cc', { mac: '' }), '00:11:22:aa:bb:cc', 'As scanned')
  assert.equal(c('FOC1234', { mac: 'colon' }), 'FOC1234', 'not a MAC: unchanged')
  assert.equal(c('00:11:22:AA:BB:CC', { nosep: true, mac: 'colon' }), '00:11:22:AA:BB:CC', 'separators removed, then formatted')
})

test('check: MAC address, digits, letters and digits, starts with, length (0 = no bound); clean-up runs first', () => {
  const ok = (scan, check, clean) => one(scan, o('ident.serial', { kind: 'all' }, { check, ...(clean ? { clean } : {}) })).fits
  assert.equal(ok('00:11:22:33:44:55', { kind: 'mac' }), true)
  assert.equal(ok('0011.2233.4455', { kind: 'mac' }), true)
  assert.equal(ok('00112233445', { kind: 'mac' }), false, '11 hex digits')
  assert.equal(ok('0011223344GG', { kind: 'mac' }), false)
  assert.equal(ok('12345', { kind: 'digits' }), true)
  assert.equal(ok('12A45', { kind: 'digits' }), false)
  assert.equal(ok('FOC123', { kind: 'alnum' }), true)
  assert.equal(ok('FOC-123', { kind: 'alnum' }), false)
  assert.equal(ok('FOC-123', { kind: 'alnum' }, { nosep: true }), true, 'Remove - : . before the check')
  assert.equal(ok('foc123', { kind: 'prefix', text: 'FOC' }), true, 'case-insensitive')
  assert.equal(ok('XFOC123', { kind: 'prefix', text: 'FOC' }), false)
  assert.equal(ok('ABCDE', { kind: 'any', min: 5, max: 5 }), true)
  assert.equal(ok('ABCD', { kind: 'any', min: 5, max: 0 }), false)
  assert.equal(ok('ABCDEF', { kind: 'any', min: 0, max: 5 }), false)
  assert.equal(ok('A', { kind: 'any', min: 0, max: 0 }), true)
})

// =================================================================================================
// Fit, order, type filter
// =================================================================================================
test('fit: every required value found and passing; all-optional rules fit with one value; missing says why', () => {
  const r = rule('Cisco label', [
    o('ident.serial', { kind: 'key', key: 'SN' }),
    o('ident.mac', { kind: 'key', key: 'MAC' }, { check: { kind: 'mac' } }),
    o('ident.mpn', { kind: 'key', key: 'PN' }, { optional: true }),
  ])
  let t = testRule(r, prepareScan('SN:FOC1;MAC:00:11:22:33:44:55'))
  assert.equal(t.fits, true)
  assert.deepEqual(t.values, { 'ident.serial': 'FOC1', 'ident.mac': '00:11:22:33:44:55' })
  assert.deepEqual(t.missing, [])
  assert.deepEqual(t.results.map((x) => [x.ref, x.ok, x.why]), [['ident.serial', true, ''], ['ident.mac', true, ''], ['ident.mpn', false, 'not found']])
  t = testRule(r, prepareScan('SN:FOC1;MAC:nope'))
  assert.equal(t.fits, false)
  assert.deepEqual(t.missing, [{ index: 1, ref: 'ident.mac', why: 'check' }])
  assert.deepEqual(t.values, { 'ident.serial': 'FOC1' }, 'what was found is still reported (for the test boxes)')
  const opt = rule('all optional', [o('ident.serial', { kind: 'key', key: 'SN' }, { optional: true }), o('ident.mac', { kind: 'key', key: 'MAC' }, { optional: true })])
  assert.equal(testRule(opt, prepareScan('MAC:AA')).fits, true)
  assert.equal(testRule(opt, prepareScan('PN:AA')).fits, false, 'none of them')
  assert.equal(testRule(rule('empty', []), prepareScan('X')).fits, false, 'a rule without values never fits')
  assert.equal(testRule(rule('bad ref', [o('Serial', { kind: 'all' })]), prepareScan('X')).missing[0].why, 'ref')
  // two values for the same field: the first found wins
  const twice = rule('twice', [o('ident.serial', { kind: 'key', key: 'SN' }, { optional: true }), o('ident.serial', { kind: 'all' }, { optional: true })])
  assert.deepEqual(testRule(twice, prepareScan('SN:A1')).values, { 'ident.serial': 'A1' })
})

test('order: the first enabled rule that fits wins; disabled rules are skipped; no rules -> null', () => {
  const a = rule('a', [o('ident.serial', { kind: 'after', texts: ['SN'] })])
  const b = rule('b', [o('ident.mac', { kind: 'all' }, { check: { kind: 'mac' } })])
  const c = rule('c', [o('f.site', { kind: 'all' })])
  assert.deepEqual(values('SN FOC1', [a, b, c]), { 'ident.serial': 'FOC1' })
  assert.deepEqual(values('001122AABBCC', [a, b, c]), { 'ident.mac': '001122AABBCC' })
  assert.deepEqual(values('WH1', [a, b, c]), { 'f.site': 'WH1' })
  assert.deepEqual(values('001122AABBCC', [c, b]), { 'f.site': '001122AABBCC' }, 'list order, not specificity')
  assert.deepEqual(values('001122AABBCC', [{ ...c, enabled: false }, b]), { 'ident.mac': '001122AABBCC' })
  assert.equal(applyRules(prepareScan('X'), []), null)
  assert.equal(applyRules(prepareScan('X'), null), null)
  assert.equal(applyRules(prepareScan(''), [c]), null, 'an empty scan')
  assert.equal(applyRules(prepareScan('A'.repeat(2001)), [c]), null, 'longer than 2000 characters')
  assert.deepEqual(applyRules(prepareScan('A'.repeat(2000)), [c]).values, { 'f.site': 'A'.repeat(2000) })
  assert.equal(applyRules('SN FOC1', [a]).rule, a, 'a raw string is prepared first')
})

test('type filter: rules for other types are skipped; an unknown type runs every rule; f.<key> must be a field of the type', () => {
  const onlySwitch = rule('switch', [o('f.sn', { kind: 'after', texts: ['SN'] })], { type_ids: [2] })
  const anyType = rule('serial', [o('ident.serial', { kind: 'after', texts: ['SN'] })])
  const rules = [onlySwitch, anyType]
  assert.deepEqual(values('SN FOC1', rules, { typeId: 2 }), { 'f.sn': 'FOC1' })
  assert.deepEqual(values('SN FOC1', rules, { typeId: '2' }), { 'f.sn': 'FOC1' }, 'a type id from a select')
  assert.deepEqual(values('SN FOC1', rules, { typeId: 1 }), { 'ident.serial': 'FOC1' }, 'not for Device')
  assert.deepEqual(values('SN FOC1', rules, { typeId: null }), { 'f.sn': 'FOC1' }, 'type not known yet (Set later): every enabled rule runs')
  // a rule for every type that writes a field the current type does not have does not fit (cannot misfire)
  const site = rule('site', [o('f.site', { kind: 'after', texts: ['Site'] })])
  assert.deepEqual(values('Site WH1', [site], { typeId: 2 }), { 'f.site': 'WH1' })
  assert.equal(values('Site WH1', [site], { typeId: 1 }), null, 'Device has no Site field')
  assert.deepEqual(values('Site WH1', [site]), { 'f.site': 'WH1' }, 'unknown type: kept (an extra field until the type is chosen)')
  assert.equal(values('Site WH1', [site], { typeId: 2, fields: [] }), null, 'the fields given win over the type\'s own')
  const optional = rule('optional site', [o('ident.serial', { kind: 'all' }), o('f.site', { kind: 'all' }, { optional: true })])
  assert.deepEqual(values('X1', [optional], { typeId: 1 }), { 'ident.serial': 'X1' }, 'an optional value for a missing field is dropped')
  // ident.<kind> always applies
  assert.deepEqual(values('SN FOC1', [anyType], { typeId: 3 }), { 'ident.serial': 'FOC1' })
})

test('common rules: GS1 (01)+(21) is a serial; a bare MAC only with its rule; named values in one scan', () => {
  const rules = byRank()
  assert.deepEqual(values('(01)00817882021345(21)SN77', rules), { 'ident.serial': 'SN77' }, 'a device label, not a product barcode')
  assert.deepEqual(values(`]C1010081788202134521SN77${GS}240C9120AXI-B`, rules), { 'ident.serial': 'SN77' }, 'the first rule wins')
  assert.deepEqual(values(`]C10100817882021345240C9120AXI-B`, rules), { 'ident.mpn': 'C9120AXI-B' })
  assert.deepEqual(values('SN:FOC1;MAC:00:11:22:33:44:55;PN:C9120AXI-B', rules), { 'ident.serial': 'FOC1', 'ident.mac': '00:11:22:33:44:55', 'ident.mpn': 'C9120AXI-B' })
  assert.deepEqual(values('SN:E2E-2\r\nMAC:78:45:58:00:00:02', rules), { 'ident.serial': 'E2E-2', 'ident.mac': '78:45:58:00:00:02' }, 'a two-line code (joined COM lines)')
  assert.deepEqual(values('S/N: FOC1234X5YZ', rules), { 'ident.serial': 'FOC1234X5YZ' })
  assert.deepEqual(values('S/N FOC1234X5YZ', rules), { 'ident.serial': 'FOC1234X5YZ' }, 'Text after (no : or =)')
  assert.deepEqual(values('MAC 78:45:58:AA:BB:CC', rules), { 'ident.mac': '78:45:58:AA:BB:CC' })
  assert.deepEqual(values('Part U6-LITE-US', rules), { 'ident.mpn': 'U6-LITE-US' })
  assert.deepEqual(values('78:45:58:AA:BB:CC', rules), { 'ident.mac': '78:45:58:AA:BB:CC' })
  const withoutBareMac = COMMON_RULES.filter((c) => c.id !== 'mac-bare').map((c) => c.rule)
  assert.equal(values('784558AABBCC', withoutBareMac), null, 'a bare 12-hex value is no MAC without that rule')
  assert.equal(values('2236K0012345', rules), null, 'a plain serial: no rule (Quick scan saves it as the key value)')
  assert.equal(values('0817882021345', rules), null, 'a product barcode: no rule')
})

test('COMMON_RULES: the sheet lines in order, rules in the stored shape, multi-value rules added first', () => {
  assert.deepEqual(COMMON_RULES.map((c) => c.label), [
    'Serial number in GS1 codes (AI 21)', 'Part number in GS1 codes (AI 240)', '“S/N”, “SN” or “Serial” before the serial number',
    '“MAC” before the MAC address', 'A bare MAC address (12 hex digits)', '“P/N”, “PN” or “Part” before the part number',
    'Several values with names (SN:…;MAC:…;PN:…)',
  ])
  assert.match(COMMON_RULES.find((c) => c.id === 'mac-bare').help, /use the MAC address as the serial number/)
  assert.equal(common('gs1-serial').name, 'Serial number in GS1 codes (AI 21)', 'the name of the rule fresh installs get')
  const keys = { ref: 1, from: 1, check: 1, clean: 1, optional: 1 }
  for (const c of COMMON_RULES) {
    assert.deepEqual(Object.keys(c.rule).sort(), ['enabled', 'name', 'outputs', 'type_ids'])
    assert.ok(c.rule.name.length <= 150 && c.rule.outputs.length >= 1 && c.rule.outputs.length <= 10)
    for (const out of c.rule.outputs) {
      assert.deepEqual(Object.keys(out).sort(), Object.keys(keys).sort())
      assert.deepEqual(Object.keys(out.from).sort(), ['ai', 'case', 'index', 'key', 'kind', 'pattern', 'sep', 'stop', 'texts'])
      assert.deepEqual(Object.keys(out.check).sort(), ['kind', 'max', 'min', 'text'])
      assert.deepEqual(Object.keys(out.clean).sort(), ['mac', 'nosep', 'nospace', 'upper'])
    }
  }
  assert.deepEqual(common('named').outputs.map((x) => [x.ref, x.from.key, x.optional]), [['ident.serial', 'SN', true], ['ident.mac', 'MAC', true], ['ident.mpn', 'PN', true]])
  const rank = Object.fromEntries(COMMON_RULES.map((c) => [c.id, c.rank]))
  assert.ok(rank.named < rank['sn-after'] && rank.named < rank['mac-after'] && rank.named < rank['pn-after'], 'named values before Text after')
  assert.equal(new Set(Object.values(rank)).size, COMMON_RULES.length)
})

// =================================================================================================
// describeRule and suggestRules
// =================================================================================================
test('describeRule: where → field per value, then the types', () => {
  assert.equal(describeRule(common('sn-after')), 'Text after “S/N”, “SN” or “Serial” → Serial number · all types')
  assert.equal(describeRule(common('gs1-serial')), 'GS1 element 21 → Serial number · all types')
  assert.equal(describeRule(common('named')), 'Named value “SN” → Serial number · Named value “MAC” → MAC address · Named value “PN” → Part number · all types')
  assert.equal(describeRule(rule('x', [o('f.sn', { kind: 'part', index: -2, sep: ';' })], { type_ids: [2, 99] })), 'Part 2 from the end (split at “;”) → Switch serial · Switch')
  assert.equal(describeRule(rule('x', [o('ident.serial', { kind: 'part', index: -1 }), o('ignore', { kind: 'regex', pattern: 'x' }, { optional: true })], { type_ids: [1, 2] })), 'The last part → Serial number · Pattern → Ignore (optional) · Device, Switch')
  assert.equal(describeRule(rule('x', [o('ident.mac', { kind: 'after', texts: ['MAC'], stop: 'space' })], { type_ids: [99] })), 'Text after “MAC” up to a space → MAC address · deleted types only')
  assert.equal(describeRule(rule('x', [o('f.unknown_key', { kind: 'all' })])), 'Whole scan → unknown_key · all types')
  assert.equal(describeRule({}), 'No values · all types')
})

test('suggestRules: one suggestion per kind of label, each fitting its own sample', () => {
  const s = (scan) => suggestRules(prepareScan(scan))
  const check = (scan, expected) => {
    const [first] = s(scan)
    assert.ok(first, scan)
    assert.equal(first.enabled, true)
    assert.deepEqual(first.type_ids, [])
    const t = testRule(first, prepareScan(scan))
    assert.equal(t.fits, true, `${scan}: the suggestion fits its sample`)
    assert.deepEqual(t.values, expected, scan)
    return first
  }
  let r = check('(01)00817882021345(21)SN77', { 'ident.serial': 'SN77', ignore: '00817882021345' })
  assert.deepEqual(r.outputs.map((x) => [x.ref, x.from.kind, x.from.ai, x.optional]), [['ident.serial', 'gs1', '21', false], ['ignore', 'gs1', '01', true]])
  assert.equal(r.name, 'Serial number from GS1 element 21')
  r = check('PID:C9120AXI-B VID:V01 SN:FOC1234X0YZ', { 'ident.mpn': 'C9120AXI-B', ignore: 'V01', 'ident.serial': 'FOC1234X0YZ' })
  assert.deepEqual(r.outputs.map((x) => [x.ref, x.from.key]), [['ident.mpn', 'PID'], ['ignore', 'VID'], ['ident.serial', 'SN']])
  r = check('SN:E2E-2\r\nMAC:78:45:58:00:00:02\r\nModel:U6-Lite', { 'ident.serial': 'E2E-2', 'ident.mac': '78:45:58:00:00:02', 'f.model': 'U6-Lite' })
  assert.equal(r.name, 'Serial number, MAC address and Model from named values')
  r = check('FOC123ABC,78:45:58:AA:BB:CC,4006381333931', { 'ident.serial': 'FOC123ABC', 'ident.mac': '78:45:58:AA:BB:CC', ignore: '4006381333931' })
  assert.deepEqual(r.outputs.map((x) => [x.ref, x.from.kind, x.from.index, x.from.sep, x.check.kind]), [
    ['ident.serial', 'part', 1, ',', 'alnum'], ['ident.mac', 'part', 2, ',', 'mac'], ['ignore', 'part', 3, ',', 'any'],
  ])
  r = check('U6-Lite\nFOC1234X0YZ', { 'ident.serial': 'FOC1234X0YZ', ignore: 'U6-Lite' })
  assert.equal(r.outputs[1].from.sep, 'newline', 'letters and digits only is preferred')
  check('E2E-9\nU6 Lite', { 'ident.serial': 'E2E-9', ignore: 'U6Lite' })
  r = check('S/N FOC1234X5YZ', { 'ident.serial': 'FOC1234X5YZ' })
  assert.deepEqual([r.name, r.outputs[0].from.kind, r.outputs[0].from.texts], ['Serial number after S/N', 'after', ['S/N']])
  r = check('MAC 78:45:58:AA:BB:CC', { 'ident.mac': '78:45:58:AA:BB:CC' })
  assert.equal(r.outputs[0].check.kind, 'mac')
  r = check('784558aabbcc', { 'ident.mac': '784558aabbcc' })
  assert.equal(r.name, 'MAC address from the whole scan')
  r = check('4006381333931', { ignore: '4006381333931' })
  assert.equal(r.name, 'Ignore product barcodes (13 digits)', 'a product barcode is not learned as a serial number')
  r = check('2236K0012345', { 'ident.serial': '2236K0012345' })
  assert.deepEqual(r.outputs[0].check, { kind: 'alnum', text: '', min: 12, max: 12 })
  r = check('E2E-1', { 'ident.serial': 'E2E-1' })
  assert.deepEqual(r.outputs[0].check, { kind: 'any', text: '', min: 5, max: 5 })
  assert.equal(testRule(r, prepareScan('E2E-12')).fits, false, 'the learned length')
  assert.deepEqual(s(''), [])
  assert.deepEqual(s('   '), [])
})

// =================================================================================================
// materialize and identityOf
// =================================================================================================
test('materialize: ident -> a code or text field of that key (or an identifier); f.<key> -> attributes; ignore dropped', () => {
  const fields = [...DEVICE.fields, field('asset', 'Asset tag', 'text', { lookup: false }), field('imei', 'IMEI', 'number')]
  const r = materialize({ 'ident.serial': ' FOC1 ', 'ident.mac': '00:11:22:33:44:55', 'ident.mpn': 'C9120', 'ident.asset': 'A-7', 'ident.imei': '356938035643809', 'f.site': 'WH1', 'f.model': 'U6-Lite', ignore: 'x', 'f.empty': '', 'ident.empty': null, 'bad ref': 'y' }, fields)
  assert.deepEqual(r.attributes, { site: 'WH1', model: 'U6-Lite', serial: 'FOC1', mac: '00:11:22:33:44:55', asset: 'A-7' })
  assert.deepEqual(r.identifiers, [
    { kind: 'mpn', value: 'C9120' }, // no Part number field: an identifier
    { kind: 'asset', value: 'A-7' }, // a text field without "Find by scanning": also an identifier, so a scan finds it
    { kind: 'imei', value: '356938035643809' }, // a number field is not a code field: an identifier
  ])
  assert.deepEqual(materialize({ 'ident.serial': 'FOC1' }, []), { attributes: {}, identifiers: [{ kind: 'serial', value: 'FOC1' }] }, 'no type fields')
  assert.deepEqual(materialize({ 'f.serial': 'A1', 'ident.serial': 'B2' }, DEVICE.fields), { attributes: { serial: 'A1' }, identifiers: [{ kind: 'serial', value: 'B2' }] }, 'a field value wins; the other serial is kept as an identifier')
  assert.deepEqual(materialize({ 'ident.serial': 'A1', 'f.serial': 'A1' }, DEVICE.fields), { attributes: { serial: 'A1' }, identifiers: [] })
  assert.deepEqual(materialize({ 'f.unknown': 'x', 'f.flag': true, 'f.ports': ['a', 'b'] }, DEVICE.fields).attributes, { unknown: 'x', flag: true, ports: ['a', 'b'] }, 'extra fields and non-text values kept')
  assert.deepEqual(materialize({ 'ident.sn': 'S1' }, [field('sn', 'Serial', 'code', { lookup: undefined })]), { attributes: { sn: 'S1' }, identifiers: [] }, 'a code field mirrors by default')
  assert.deepEqual(materialize(null, null), { attributes: {}, identifiers: [] })
})

test('identityOf: only identity kinds (serial, mac, imei, asset, unique fields, extra kinds), never mpn/gtin/model/other/tracking', () => {
  const v = {
    'ident.serial': ' foc 1 ', 'f.serial': 'FOC1', 'ident.mac': '00:11:22:aa:bb:cc', 'ident.mpn': 'C9120', 'ident.gtin': '00817882021345',
    'f.model': 'U6', 'ident.other': 'X', 'ident.tracking': '1Z999AA10123456784', 'ident.imei': '356938035643809', 'f.asset': 'A-7',
    'f.sn': 'sw-1', 'ident.part_number': 'P1', 'f.site': 'WH1', ignore: 'x',
  }
  assert.deepEqual(identityOf(v, DEVICE.fields), [
    { kind: 'serial', value: 'foc 1', key: 'serial:FOC1' },
    { kind: 'mac', value: '00:11:22:aa:bb:cc', key: 'mac:001122AABBCC' },
    { kind: 'imei', value: '356938035643809', key: 'imei:356938035643809' },
    { kind: 'asset', value: 'A-7', key: 'asset:A-7' },
  ], 'f.serial = ident.serial after normalization: one key')
  assert.deepEqual(identityOf(v, SWITCH.fields).map((x) => x.key), ['serial:FOC1', 'mac:001122AABBCC', 'imei:356938035643809', 'asset:A-7', 'sn:SW-1'], 'a field marked unique')
  assert.deepEqual(identityOf(v, DEVICE.fields, { extraKinds: ['part_number', 'tracking', 'mpn', 'Bad Kind'] }).map((x) => x.kind), ['serial', 'mac', 'imei', 'asset', 'part_number'], "Quick scan's key kind; never tracking or mpn")
  assert.deepEqual(identityOf({ 'ident.serial': '001122AABBCC', 'ident.mac': '00:11:22:AA:BB:CC' }, []).map((x) => x.key), ['serial:001122AABBCC', 'mac:001122AABBCC'], 'per kind: a serial and a MAC with the same digits stay two keys')
  assert.deepEqual(identityOf({ 'ident.serial': '', 'ident.mac': null, 'f.serial': ['a'] }, []), [])
  assert.deepEqual(identityOf(null), [])
})

// =================================================================================================
// joinBursts
// =================================================================================================
function collector() {
  const got = []
  const h = (scan) => {
    got.push({ value: scan.value, source: scan.source, at: performance.now(), extra: scan.extra })
  }
  return { got, h }
}

test('joinBursts: COM lines less than 60 ms apart become one scan when a rule fits it joined', async () => {
  store.scanRules = [common('named')]
  const { got, h } = collector()
  const j = joinBursts(h)
  j({ value: 'SN:E2E-2', source: 'serial', extra: 1 })
  await sleep(15)
  j({ value: 'MAC:78:45:58:00:00:02', source: 'serial' })
  assert.deepEqual(got, [], 'waits for the end of the code')
  await sleep(100)
  assert.deepEqual(got.map((g) => [g.value, g.source, g.extra]), [['SN:E2E-2\nMAC:78:45:58:00:00:02', 'serial', 1]], 'one scan, the first line\'s other keys kept')
  // a single line is handled as it came, after the pause
  got.length = 0
  const t0 = performance.now()
  j({ value: 'FOC1', source: 'serial' })
  await sleep(100)
  assert.deepEqual(got.map((g) => g.value), ['FOC1'])
  assert.ok(got[0].at - t0 >= 55, 'after the 60 ms window')
  // lines further apart are separate scans
  got.length = 0
  j({ value: 'A1', source: 'serial' })
  await sleep(90)
  j({ value: 'B2', source: 'serial' })
  await sleep(90)
  assert.deepEqual(got.map((g) => g.value), ['A1', 'B2'])
  store.scanRules = []
})

test('joinBursts: a joined scan that no rule fits is split back into its lines, in order (no rules = as before)', async () => {
  store.scanRules = []
  const { got, h } = collector()
  const j = joinBursts(h)
  for (const line of ['L1', 'L2', 'L3']) j({ value: line, source: 'serial' })
  await sleep(100)
  assert.deepEqual(got.map((g) => [g.value, g.source]), [['L1', 'serial'], ['L2', 'serial'], ['L3', 'serial']])
  // a rule for another type does not keep it joined when the type is known
  store.scanRules = [rule('switch only', [o('f.sn', { kind: 'key', key: 'SN' })], { type_ids: [2] })]
  got.length = 0
  const forDevice = joinBursts(h, { typeId: () => 1 })
  forDevice({ value: 'SN:A', source: 'serial' })
  forDevice({ value: 'X:B', source: 'serial' })
  await sleep(100)
  assert.deepEqual(got.map((g) => g.value), ['SN:A', 'X:B'])
  got.length = 0
  const forSwitch = joinBursts(h, { typeId: 2 })
  forSwitch({ value: 'SN:A', source: 'serial' })
  forSwitch({ value: 'X:B', source: 'serial' })
  await sleep(100)
  assert.deepEqual(got.map((g) => g.value), ['SN:A\nX:B'])
  // fits() decides when given
  got.length = 0
  const custom = joinBursts(h, { fits: (text) => text.startsWith('KEEP'), ms: 20 })
  custom({ value: 'KEEP1', source: 'serial' })
  custom({ value: 'KEEP2', source: 'serial' })
  await sleep(60)
  custom({ value: 'DROP1', source: 'serial' })
  custom({ value: 'DROP2', source: 'serial' })
  await sleep(60)
  assert.deepEqual(got.map((g) => g.value), ['KEEP1\nKEEP2', 'DROP1', 'DROP2'], 'a shorter window works too')
  store.scanRules = []
})

test('joinBursts: keyboard, camera and typed scans pass at once, after any COM lines still waiting', async () => {
  const { got, h } = collector()
  const j = joinBursts(h)
  for (const source of ['keyboard', 'camera', 'manual']) {
    j({ value: `X-${source}`, source })
    assert.deepEqual(got.at(-1).value, `X-${source}`, `${source}: handled synchronously`)
  }
  got.length = 0
  j({ value: 'COM-1', source: 'serial' })
  j({ value: 'KEY-1', source: 'keyboard' })
  assert.deepEqual(got.map((g) => g.value), ['COM-1', 'KEY-1'], 'the waiting line first, then the keyboard scan, at once')
  await sleep(100)
  assert.equal(got.length, 2, 'nothing more')
  // flush() and cancel()
  got.length = 0
  j({ value: 'F1', source: 'serial' })
  await j.flush()
  assert.deepEqual(got.map((g) => g.value), ['F1'])
  j({ value: 'C1', source: 'serial' })
  j.cancel()
  await sleep(100)
  assert.deepEqual(got.map((g) => g.value), ['F1'], 'canceled: dropped')
})

test('joinBursts: a failing handler is reported like the bus does (error sound and a toast); the next lines still run', async () => {
  store.scanRules = []
  const errors = []
  const consoleError = console.error
  console.error = (...a) => errors.push(a)
  try {
    const seen = []
    const j = joinBursts((scan) => {
      seen.push(scan.value)
      if (scan.value === 'BAD') throw new Error('Broken handler')
      if (scan.value === 'ASYNC') return Promise.reject(new Error('Async failure'))
      return undefined
    })
    tones.length = 0
    ui.toasts.splice(0)
    j({ value: 'BAD', source: 'serial' })
    j({ value: 'OK', source: 'serial' })
    await sleep(100)
    assert.deepEqual(seen, ['BAD', 'OK'], 'split back: the second line still runs')
    assert.deepEqual(ui.toasts.map((t) => [t.message, t.kind]), [['Broken handler', 'err']])
    assert.deepEqual(tones, [220, 180], 'the error sound')
    const done = j({ value: 'ASYNC', source: 'keyboard' })
    assert.equal(await done, undefined, 'resolves, never rejects')
    assert.deepEqual(ui.toasts.map((t) => t.message), ['Broken handler', 'Async failure'])
    assert.equal(errors.length, 2)
    assert.equal(errors[0][0], 'Scan handler failed')
  } finally {
    console.error = consoleError
    ui.toasts.splice(0)
  }
})

// ---- what the rule editor and the test box show (B3) ------------------------------------------------------
test('showControls(): GS, CR, LF and Tab by name, other control characters as hex; text unchanged', () => {
  assert.equal(R.showControls(']Q1SN:FOC1\x1dMAC:00:11\r\nPN:X\tY\x1c'), ']Q1SN:FOC1⟨GS⟩MAC:00:11⟨CR⟩⟨LF⟩PN:X⟨TAB⟩Y⟨0x1c⟩')
  assert.equal(R.showControls('плата-7'), 'плата-7')
  assert.equal(R.showControls(null), '')
})

test('sampleSources(): the places of a sample a value can come from, each ready to use as "Where it is"', () => {
  const p = R.prepareScan('S/N: FOC1234X5YZ')
  const s = R.sampleSources(p)
  assert.deepEqual(s.map((x) => x.label), ['Whole scan', 'Text after “S/N:”', 'SN = FOC1234X5YZ', 'Part 1: S/N:', 'Part 2: FOC1234X5YZ'])
  const after = s[1]
  assert.equal(after.value, 'FOC1234X5YZ')
  assert.equal(R.testRule({ outputs: [{ ref: 'ident.serial', from: after.from }] }, p).values['ident.serial'], 'FOC1234X5YZ', 'the chip reads what it says')
  // named values, GS1 elements, parts, lines
  const named = R.sampleSources('SN:FOC1;MAC:00:11:22:33:44:55;PN:C9120AXI-B').map((x) => x.label)
  assert.ok(named.includes('SN = FOC1') && named.includes('MAC = 00:11:22:33:44:55') && named.includes('PN = C9120AXI-B'), named.join(' | '))
  assert.ok(named.includes('Part 2: MAC:00:11:22:33:44:55'), 'parts at the separator')
  const gs1 = R.sampleSources(']C10100036000291452' + '21SN77\x1d10LOT1')
  assert.ok(gs1.some((x) => x.label === 'GS1 21: SN77' && x.from.kind === 'gs1' && x.from.ai === '21'))
  assert.ok(gs1.some((x) => x.label === 'GS1 10: LOT1'))
  const lines = R.sampleSources('FOC9\r\nMAC:00:11:22:33:44:66')
  assert.ok(lines.some((x) => x.label === 'Line 2: MAC:00:11:22:33:44:66' && x.from.kind === 'part' && x.from.sep === 'newline' && x.from.index === 2))
  assert.ok(lines.some((x) => x.label === 'Text after “MAC:”'))
  // every chip reads the value it shows
  const sample = 'SN:FOC1;MAC:00:11:22:33:44:55'
  for (const x of R.sampleSources(sample)) {
    const t = R.testRule({ outputs: [{ ref: 'ident.other', from: x.from }] }, sample)
    assert.equal(t.values['ident.other'], x.value.replace(/\s+/g, ''), `${x.label} reads its value`)
  }
  assert.deepEqual(R.sampleSources(''), [])
})

test('sameRule: rules that do the same, whatever their names; a hand-made rule named like a common one is not it', () => {
  const sn = common('sn-after')
  // as the server stores it: every key filled, in its own key order, another name, switched off
  const stored = {
    id: 9, name: 'Serials', enabled: false, sort_order: 3, type_ids: [],
    outputs: [{
      optional: false, ref: 'ident.serial',
      clean: { mac: '', nosep: false, upper: false, nospace: true },
      check: { max: 0, min: 0, text: '', kind: 'any' },
      from: { case: false, pattern: '', sep: 'auto', index: 1, key: '', ai: '', stop: 'end', texts: ['serial', 'S/N', 'sn'], kind: 'after' },
    }],
  }
  assert.ok(R.sameRule(stored, sn), 'the same values, texts in another order and case')
  // the rule editor names a hand-made "Text after S/N" rule like the common rule, but it reads only "S/N"
  const handMade = { name: sn.name, enabled: true, type_ids: [], outputs: [{ ref: 'ident.serial', from: { kind: 'after', texts: ['S/N'] } }] }
  assert.equal(handMade.name, sn.name)
  assert.ok(!R.sameRule(handMade, sn), 'same name, other texts: not the same rule')
  assert.ok(!R.sameRule({ ...stored, type_ids: [2] }, sn), 'only for one type: not the same rule')
  assert.ok(!R.sameRule({ ...stored, outputs: [{ ...stored.outputs[0], optional: true }] }, sn), 'an optional value: not the same rule')
  assert.ok(R.sameRule(common('named'), JSON.parse(JSON.stringify(common('named')))))
  assert.ok(!R.sameRule(common('mac-after'), common('mac-bare')))
})

// ---- run ------------------------------------------------------------------------------------------
let failed = 0
const started = Date.now()
for (const t of tests) {
  try {
    await t.fn()
    console.log(`ok   ${t.name}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${t.name}\n     ${e?.stack || e}`)
  }
}
console.log(`\nscan rules tests: ${tests.length}, failures: ${failed} (${Date.now() - started} ms)`)
process.exit(failed ? 1 : 0)
