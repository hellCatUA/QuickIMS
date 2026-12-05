// node scripts/test-honeywell-sim.mjs - tests of the Honeywell scanner simulator (e2e/honeywell-sim.js) on its own:
// raw bytes in, raw bytes out, plus the mock navigator.serial in Node. No network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const file = fileURLToPath(new URL('../e2e/honeywell-sim.js', import.meta.url))
vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file })
const { createScanner, installMockSerial, keys } = globalThis.QimsHoneywellSim

const A = '\x06' // ACK
const E = '\x05' // ENQ
const N = '\x15' // NAK
const M = (body) => '\x16M\r' + body
const bin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff)
const str = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return s }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const tests = []
const test = (name, fn) => tests.push({ name, fn })
const sims = []

function rig(opts) {
  const sim = createScanner({ latencyMs: 1, ...opts })
  sims.push(sim)
  const chunks = []
  sim.onData((c) => chunks.push(c))
  const take = () => { const s = chunks.map(str).join(''); chunks.length = 0; return s }
  const send = async (s) => { chunks.length = 0; sim.feed(s); await sim.flush(); return take() }
  return { sim, chunks, take, send }
}
function jpegInfo(bytes, from = 0) {
  let soi = -1
  for (let i = from; i + 2 < bytes.length; i++) if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) { soi = i; break }
  let eoi = -1
  for (let i = bytes.length - 2; i > soi; i--) if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) { eoi = i + 2; break }
  let sof = -1
  for (let i = soi; i + 9 < bytes.length; i++) if (bytes[i] === 0xff && bytes[i + 1] === 0xc0) { sof = i; break }
  return {
    soi, eoi, components: bytes[sof + 9],
    height: (bytes[sof + 5] << 8) | bytes[sof + 6], width: (bytes[sof + 7] << 8) | bytes[sof + 8],
  }
}
function u8(s) { return bin(s) }
async function readUntil(reader, done, timeoutMs = 2000) {
  let text = ''
  const sizes = []
  const deadline = Date.now() + timeoutMs
  while (!done(text)) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('readUntil timeout; got ' + JSON.stringify(text))
    const r = await Promise.race([reader.read(), wait(left).then(() => ({ timeout: true }))])
    if (r.timeout) continue
    if (r.done) throw new Error('stream ended; got ' + JSON.stringify(text))
    sizes.push(r.value.length)
    text += str(r.value)
  }
  return { text, sizes }
}

// ---------------------------------------------------------------------------------------------------------------
test('guide query examples (PDF 259-260): cbrena*. cbrena^. cbrena?. cbr?.', async () => {
  const { send } = rig()
  assert.equal(await send(M('cbrena*.')), 'CBRENA0-1' + A + '.')
  assert.equal(await send(M('cbrena^.')), 'CBRENA1' + A + '.')
  assert.equal(await send(M('cbrena?.')), 'CBRENA1' + A + '.')
  // the guide's device had concatenation on and a minimum length of 2 (table defaults are CCT0, MIN4)
  assert.equal(await send(M('cbr?.')), ['CBRENA1', 'SSX0', 'CK20', 'CCT0', 'MIN4', 'MAX60', 'DFT'].join(A + ',') + A + '.')
  assert.equal(await send(M('CBRCCT1,MIN2.')), 'CBRCCT1' + A + ',MIN2' + A + '.')
  assert.equal(await send(M('cbr?.')), 'CBRENA1' + A + ',SSX0' + A + ',CK20' + A + ',CCT1' + A + ',MIN2' + A + ',MAX60' + A + ',DFT' + A + '.')
  // the guide's examples are typed without the SYN M CR prefix
  assert.equal(await send('cbrena?.'), 'CBRENA1' + A + '.')
})

test('guide layout: echoStorage false and one item per line', async () => {
  const { send } = rig({ echoStorage: false, initial: { CBRCCT: 1, CBRMIN: 2 } })
  assert.equal(await send(M('cbrena*.')), 'CBRENA0-1' + A) // printed in the guide exactly like this
  const one = rig({ itemSeparator: '\r\n', initial: { CBRCCT: 1, CBRMIN: 2 } })
  assert.equal(await one.send(M('cbr?.')), ['CBRENA1', 'SSX0', 'CK20', 'CCT1', 'MIN2', 'MAX60', 'DFT'].join(A + ',\r\n') + A + '.')
})

test('settings: echo with status before each punctuation mark, saved vs temporary tables', async () => {
  const { sim, send } = rig()
  assert.equal(await send(M('BEPLVL2.')), 'BEPLVL2' + A + '.')
  assert.equal(sim.settings.get('BEPLVL'), '2')
  assert.equal(sim.saved.get('BEPLVL'), '2')
  assert.equal(await send(M('BEPLVL1!')), 'BEPLVL1' + A + '!')
  assert.equal(sim.settings.get('BEPLVL'), '1')
  assert.equal(sim.saved.get('BEPLVL'), '2')
  assert.equal(await send(M('BEPLVL?!')), 'BEPLVL1' + A + '!')
  assert.equal(await send(M('BEPLVL?.')), 'BEPLVL2' + A + '.')
  assert.equal(await send(M('BEPLVL2,RPT2;BELBEP1.')), 'BEPLVL2' + A + ',RPT2' + A + ';BELBEP1' + A + '.')
  assert.equal(await send(M('beplfr50;BEPRPT3.')), 'BEPLFR50' + E + ';BEPRPT3' + A + '.') // ';' may repeat the tag
  assert.equal(await send(M('beprpt4.')), 'BEPRPT4' + A + '.') // case-insensitive, reply upper case
  assert.equal(await send(M('BEPLVL3!')), 'BEPLVL3' + A + '!')
  sim.powerCycle() // '!' is lost at power-off
  assert.equal(sim.settings.get('BEPLVL'), '2')
  assert.equal(sim.events.some((e) => e.type === 'power-up'), true)
  assert.deepEqual(sim.lastCommands(2), ['beprpt4.', 'BEPLVL3!'])
})

test('ENQ for unknown tag/subtag, NAK for out-of-range data, per item', async () => {
  const { send } = rig()
  assert.equal(await send(M('XYZABC1.')), 'XYZABC1' + E + '.')
  assert.equal(await send(M('BEPXYZ1.')), 'BEPXYZ1' + E + '.')
  assert.equal(await send(M('BEPLVL7.')), 'BEPLVL7' + N + '.')
  assert.equal(await send(M('BEPLVL.')), 'BEPLVL' + N + '.')
  assert.equal(await send(M('BEPRPT0.')), 'BEPRPT0' + N + '.')
  assert.equal(await send(M('BEPLVL2,RPT0,XYZ1;ZZZ.')), 'BEPLVL2' + A + ',RPT0' + N + ',XYZ1' + E + ';ZZZ' + E + '.')
  assert.equal(await send(M('PAPHHF1.')), 'PAPHHF1' + N + '.') // data on a command that takes none
  assert.equal(await send(M('SCNAIM1.')), 'SCNAIM1' + N + '.') // list 0|2
  assert.equal(await send(M('DLY2RR1500.')), 'DLY2RR1500' + N + '.')
  assert.equal(await send(M('DLY2RR2000.')), 'DLY2RR2000' + A + '.')
  assert.equal(await send(M('.')), E + '.')
})

test('queries: ? ^ * in Data, SubTag and Tag positions; storage picks the table', async () => {
  const { sim, send } = rig({ defaults: { BEPLVL: 1 } }) // 196xh default volume
  assert.equal(await send(M('BEPLVL^.')), 'BEPLVL1' + A + '.')
  assert.equal(await send(M('BEPLVL?.')), 'BEPLVL1' + A + '.')
  assert.equal(await send(M('BEPFQ1*.')), 'BEPFQ1400-9000' + A + '.')
  assert.equal(await send(M('BEPFQ2*.')), 'BEPFQ2200-9000' + A + '.')
  assert.equal(await send(M('SCNAIM*.')), 'SCNAIM0|2' + A + '.')
  assert.equal(await send(M('DLY2RR*!')), 'DLY2RR0|1000|2000|3000|4000' + A + '!')
  assert.equal(await send(M('BEPLVL?,RPT?;BELBEP?.')), 'BEPLVL1' + A + ',RPT1' + A + ';BELBEP0' + A + '.')
  assert.equal(await send(M('BEP?.')), ['BEPPWR1', 'TRG0', 'BEP1', 'LVL1', 'FQ12700', 'FQ2250', 'BIP0', 'LED1', 'RPT1', 'ERR1', 'SIN1', 'ISE1'].join(A + ',') + A + '.')
  assert.equal(await send(M('BEPRPT5!')), 'BEPRPT5' + A + '!')
  assert.match(await send(M('BEP?!')), /,RPT5\x06,/)
  assert.match(await send(M('BEP?.')), /,RPT1\x06,/)
  assert.equal(await send(M('BEPLVL3,?.')), 'BEPLVL3' + A + ',PWR1' + A + ',TRG0' + A + ',BEP1' + A + ',LVL3' + A + ',FQ12700' + A + ',FQ2250' + A + ',BIP0' + A + ',LED1' + A + ',RPT1' + A + ',ERR1' + A + ',SIN1' + A + ',ISE1' + A + '.')
  const dumpSaved = await send(M('?.'))
  const dumpActive = await send(M('?!'))
  assert.ok(dumpSaved.endsWith(A + '.') && dumpActive.endsWith(A + '!'))
  assert.match(dumpSaved, /;BEPPWR1\x06,TRG0\x06,BEP1\x06,LVL3\x06/)
  assert.match(dumpSaved, /;CBRENA1\x06,SSX0\x06,CK20\x06,CCT0\x06,MIN4\x06,MAX60\x06,DFT\x06;/)
  assert.match(dumpSaved, /;SUFBK2990D\x06/)
  assert.match(dumpActive, /,RPT5\x06,/)
  assert.ok(dumpSaved.startsWith('TRMUSB130' + A + ';'))
  assert.match(dumpSaved, /;DFM_EN1\x06,DEC0\x06;/)
  assert.match(dumpSaved, /;TRGTGM0\x06,TPC2\x06,TTI400\x06,TGT5\x06,STO30000\x06,CAM0\x06,PCK1\x06,SSW1\x06,PTO5000\x06;/)
  assert.ok(!/HSTACK|ACK0\x06,ATO/.test(dumpSaved))
  assert.equal((dumpSaved.match(/[\x05\x15]/g) || []).length, 0)
  assert.equal(await send(M('ZZZ?.')), 'ZZZ?' + E + '.')
  assert.equal(sim.settings.get('BEPRPT'), '5')
})

test('validation table: every key of spec section 2 plus the Codabar keys, with their factory defaults', async () => {
  const want = {
    BEPBEP: '1', BEPLVL: '3', BEPFQ1: '2700', BEPBIP: '0', BEPRPT: '1', BEPLED: '1', BEPFQ2: '250', BEPERR: '1', BEPPWR: '1',
    BEPTRG: '0', BELBEP: '0', DLYGRD: '0', DLYRRD: '750', DLY2RR: '0', TRGPTO: '5000', TRGSTO: '30000', TRGSSW: '1',
    SCNLED: '1', SCNAIM: '2', DECWIN: '0', DECLDI: '0', TRGPCK: '1', MAXENA: '0', QRCWEB: '1', QRCENA: '1', IDMENA: '1',
    PDFENA: '1', AZTENA: '1', MPDENA: '0', COMENA: '0', DOTENA: '0', DPMENA: '0', POSTAL: '0', RMVFNC: '0', TSTMNU: '0',
    CBRENA: '1', CBRSSX: '0', CBRCK2: '0', CBRCCT: '0', CBRMIN: '4', CBRMAX: '60', DFM_EN: '1', DFMDEC: '0',
  }
  const { sim, send } = rig()
  for (const [k, v] of Object.entries(want)) {
    assert.equal(sim.defaults.get(k), v, k)
    assert.equal(await send(M(k + '?.')), k + v + A + '.', k)
  }
  const ranges = { BEPLVL: '0-3', BEPRPT: '1-9', BEPERR: '1-9', DLYGRD: '0-30000', DLYRRD: '0-30000', TRGPTO: '0-300000', TRGSTO: '0-300000', DPMENA: '0-2', POSTAL: '0-30', DFM_EN: '0-4', CBRMIN: '2-60', CBRCK2: '0-2' }
  for (const [k, r] of Object.entries(ranges)) assert.equal(await send(M(k + '*.')), k + r + A + '.', k)
  for (const k of ['VSUFCR', 'SUFCA2', 'PRECA2', 'PAP124', 'PAP131', 'PAPHHF', 'PAPHHS', 'PAPTPR', 'PAPSPN', 'PAPSPE', 'DEFOVR', 'DEFALT', 'REVINF', 'PLGINF', 'IMGSNP', 'IMGSHP']) {
    assert.ok(keys().some((x) => x.key === k), k)
  }
  assert.equal(await send(M('POSTAL10.')), 'POSTAL10' + A + '.')
  assert.equal(await send(M('POSTAL31.')), 'POSTAL31' + N + '.')
  assert.equal(await send(M('TRGSTO300000!')), 'TRGSTO300000' + A + '!')
  assert.equal(await send(M('TRGSTO300001!')), 'TRGSTO300001' + N + '!')
  assert.equal(await send(M('BEPFQ10400!')), 'BEPFQ10400' + A + '!') // leading zero: stored as 400
  assert.equal(sim.settings.get('BEPFQ1'), '400')
})

test('guide command strings: single-code centering, DEFALT;VSUFCR, a 1960h-only healthcare code', async () => {
  const { sim, send } = rig()
  assert.equal(await send(M('DECWIN1;DECTOP49;DECBOT51;DECRGT51;DECLFT49.')), // PDF 274
    'DECWIN1' + A + ';DECTOP49' + A + ';DECBOT51' + A + ';DECRGT51' + A + ';DECLFT49' + A + '.')
  assert.deepEqual(['DECWIN', 'DECTOP', 'DECBOT', 'DECRGT', 'DECLFT'].map((k) => sim.saved.get(k)), ['1', '49', '51', '51', '49'])
  // healthcare LED codes are 1960h-only (PDF 133): unknown on this 1960g, the general BEP commands still apply
  assert.equal(await send(M('beplfn5;beplfr50;beppwr0;beplvl0;bepbip0;bepFQ12700;beplot0.')),
    'BEPLFN5' + E + ';BEPLFR50' + E + ';BEPPWR0' + A + ';BEPLVL0' + A + ';BEPBIP0' + A + ';BEPFQ12700' + A + ';BEPLOT0' + E + '.')
  sim.feed(M('DEFALT;VSUFCR.')) // "Activate Defaults and Add CR Suffix" (PDF 277)
  await sim.waitFor('disconnect')
  sim.reconnect()
  assert.deepEqual(['BEPLVL', 'DECWIN', 'SUFBK2', 'TRMUSB'].map((k) => sim.saved.get(k)), ['3', '0', '990D', '130'])
})

test('custom pitch: BEPFQ1/BEPFQ2 accept 400-9000 / 200-9000, or only the presets', async () => {
  const a = rig()
  assert.equal(await a.send(M('BEPFQ13000!')), 'BEPFQ13000' + A + '!')
  assert.equal(await a.send(M('BEPFQ1350!')), 'BEPFQ1350' + N + '!')
  assert.equal(await a.send(M('BEPFQ19001!')), 'BEPFQ19001' + N + '!')
  assert.equal(await a.send(M('BEPFQ2200!')), 'BEPFQ2200' + A + '!')
  const b = rig({ customPitch: false })
  assert.equal(await b.send(M('BEPFQ13000!')), 'BEPFQ13000' + N + '!')
  assert.equal(await b.send(M('BEPFQ14200!')), 'BEPFQ14200' + A + '!')
  assert.equal(await b.send(M('BEPFQ1*.')), 'BEPFQ11600|2700|4200' + A + '.')
  assert.equal(await b.send(M('BEPFQ2*.')), 'BEPFQ2250|3250|4200' + A + '.')
})

test('Host ACK is unknown (ENQ) unless opts.hostAck', async () => {
  const a = rig()
  assert.equal(await a.send(M('HSTACK?.')), 'HSTACK?' + E + '.')
  assert.equal(await a.send(M('HSTACK1.')), 'HSTACK1' + E + '.')
  assert.ok(!(await a.send(M('HST?.'))).includes('ACK0'))
  const b = rig({ hostAck: true })
  assert.equal(await b.send(M('HSTACK?.')), 'HSTACK0' + A + '.')
  assert.match(await b.send(M('HST?.')), /ACK0\x06,ATO10\x06/)
})

test('Host ACK mode: no beep until an escape command, error tone after HSTATO', async () => {
  const { sim, send, take } = rig({ hostAck: true })
  assert.equal(await send(M('HSTACK1,ATO1.')), 'HSTACK1' + A + ',ATO1' + A + '.')
  sim.scan('A1')
  await sim.flush()
  assert.equal(take(), 'A1\r')
  assert.equal(sim.events.filter((e) => e.type === 'beep').length, 0)
  sim.feed('\x1b7,')
  assert.equal(sim.events.filter((e) => e.type === 'beep' && e.detail.kind === 'good-read').length, 1)
  sim.feed('\x1ba,')
  assert.equal(sim.events.at(-1).type, 'menu-sound')
  sim.scan('A2')
  const tone = await sim.waitFor('error-tone', { timeoutMs: 2500 })
  assert.equal(tone.detail.reason, 'host-ack-timeout')
})

test('options: echoPrefix, trailer, chunkSize, replyLatencyMs', async () => {
  const p = rig({ echoPrefix: true, trailer: '\r\n' })
  assert.equal(await p.send(M('BEPLVL?!')), '\x16M\rBEPLVL3' + A + '!\r\n')
  assert.equal(await p.send('BEPLVL?!'), 'BEPLVL3' + A + '!\r\n') // no prefix to echo on a bare command
  const c = rig({ chunkSize: 1 })
  assert.equal(await c.send(M('BEPLVL?!')), 'BEPLVL3' + A + '!')
  c.sim.feed(M('BEPLVL?!'))
  await c.sim.flush()
  assert.equal(c.chunks.length, 'BEPLVL3?!'.length)
  assert.ok(c.chunks.every((x) => x.length === 1))
  const d = rig({ chunkSize: 4 })
  d.sim.scan('0123456789')
  await d.sim.flush()
  assert.deepEqual(d.chunks.map((x) => x.length), [4, 4, 3])
  const slow = rig({ latencyMs: 60 })
  const t1 = Date.now()
  slow.sim.scan('S')
  await slow.sim.flush()
  assert.ok(Date.now() - t1 >= 50)
  assert.equal(slow.take(), 'S\r')
  const crlf = rig({ suffix: '\r\n' })
  crlf.sim.scan('S2')
  await crlf.sim.flush()
  assert.equal(crlf.take(), 'S2\r\n')
  assert.equal(crlf.sim.saved.get('SUFBK2'), '990D0A')
  const late = rig({ replyLatencyMs: 120 })
  const t0 = Date.now()
  assert.equal(await late.send(M('BEPLVL?!')), 'BEPLVL3' + A + '!')
  assert.ok(Date.now() - t0 >= 100)
  late.sim.setOpt('trailer', '\r')
  late.sim.setOpt('replyLatencyMs', null)
  assert.equal(await late.send(M('BEPLVL?!')), 'BEPLVL3' + A + '!\r')
})

test('command framing: missing storage, CR terminator, split writes, several commands in one write, junk', async () => {
  const { sim, send, take } = rig({ commandIdleMs: 20 })
  assert.equal(await send(M('BEPLVL?')), 'BEPLVL3' + A) // processed after the idle time, no punctuation to echo
  assert.equal(await send(M('BEPLVL?\r')), 'BEPLVL3' + A)
  sim.feed(M('BEPL'))
  sim.feed('VL?!')
  await sim.flush()
  assert.equal(take(), 'BEPLVL3' + A + '!')
  assert.equal(await send(M('BEPLVL?!') + M('BEPRPT?!')), 'BEPLVL3' + A + '!BEPRPT1' + A + '!')
  assert.equal(await send('\x16Z\r\x16\x99' + M('BEPRPT?!')), 'BEPRPT1' + A + '!')
  assert.ok(sim.events.some((e) => e.type === 'junk'))
  assert.equal(await send('hello\r. ' + M('BEPRPT?!')), 'BEPRPT1' + A + '!') // text without a storage char is junk
  const strict = rig({ bareCommands: false })
  assert.equal(await strict.send('BEPLVL?!'), '')
  assert.equal(await strict.send(M('BEPLVL?!')), 'BEPLVL3' + A + '!')
  const mute = rig({ respond: false })
  assert.equal(await mute.send(M('BEPLVL?!')), '')
  assert.ok(mute.sim.scan('STILL-SCANS'))
  await mute.sim.flush()
  assert.equal(mute.take(), 'STILL-SCANS\r')
})

test('data edit actions: VSUFCR, SUFCA2, PREBK2 (AIM ID, Code ID, serial number), symbology entries, PRECA2', async () => {
  const { sim, send, take } = rig({ suffix: '' })
  const scan = async (text, o) => { take(); sim.scan(text, o); await sim.flush(); return take() }
  assert.equal(await scan('X1'), 'X1')
  assert.equal(await send(M('VSUFCR.')), 'VSUFCR' + A + '.')
  assert.equal(sim.saved.get('SUFBK2'), '990D')
  assert.equal(await scan('X2'), 'X2\r')
  assert.equal(await send(M('PRECA2,BK2995C81.')), 'PRECA2' + A + ',BK2995C81' + A + '.')
  assert.equal(await scan('X3'), ']C0X3\r')
  assert.equal(await scan('X4', { symbology: 'qr' }), ']Q1X4\r')
  assert.equal(await scan('X5', { symbology: 'gs1-datamatrix' }), ']d2X5\r')
  assert.equal(await send(M('PREBK2995C80.')), 'PREBK2995C80' + A + '.')
  assert.equal(await scan('X6'), 'jX6\r')
  assert.equal(await send(M('SUFBK2730A.')), 'SUFBK2730A' + A + '.') // QR only: LF instead of the "all" CR
  assert.equal(await scan('X7', { symbology: 'qr' }), 'sX7\n')
  assert.equal(await scan('X8'), 'jX8\r')
  assert.equal(await send(M('SUFCL273.')), 'SUFCL273' + A + '.')
  assert.equal(await scan('X9', { symbology: 'qr' }), 'sX9\r')
  assert.equal(await send(M('SUFBK2995C880D.')), 'SUFBK2995C880D' + A + '.')
  assert.equal(await scan('XA'), 'jXA24123B4567\r')
  assert.equal(await send(M('PREBK299.')), 'PREBK299' + N + '.')
  assert.equal(await send(M('PREBK299G1.')), 'PREBK299G1' + N + '.')
  assert.equal(await send(M('PRECA2;SUFCA2.')), 'PRECA2' + A + ';SUFCA2' + A + '.')
  assert.equal(await scan('XB'), 'XB')
  assert.equal(await send(M('VSUFCR!')), 'VSUFCR' + A + '!')
  assert.equal(sim.settings.get('SUFBK2'), '990D')
  assert.equal(sim.saved.get('SUFBK2'), '')
})

test('scan output: encodings, control characters (RMVFNC), disabled symbologies, QR web links', async () => {
  const { sim, send, take } = rig()
  const scan = async (text, o) => { take(); const ok = sim.scan(text, o); await sim.flush(); return ok ? take() : null }
  assert.deepEqual([...bin(await scan('Grüße'))], [0x47, 0x72, 0xc3, 0xbc, 0xc3, 0x9f, 0x65, 0x0d])
  assert.deepEqual([...bin(await scan('Grüß', { encoding: 'latin1' }))], [0x47, 0x72, 0xfc, 0xdf, 0x0d])
  assert.deepEqual([...bin(await scan('5€', { encoding: 'windows-1252' }))], [0x35, 0x80, 0x0d])
  assert.equal(await scan(Uint8Array.from([0x41, 0x1d, 0x42])), 'A\x1dB\r')
  assert.equal(await send(M('RMVFNC1.')), 'RMVFNC1' + A + '.')
  assert.equal(await scan('[)>\x1e01\x1d96\x04'), '[)>0196\r')
  assert.equal(await scan('MAXI', { symbology: 'maxicode' }), null) // MaxiCode is off by default
  assert.match(sim.events.at(-1).detail.reason, /MAXENA0/)
  assert.equal(await send(M('MAXENA1.')), 'MAXENA1' + A + '.')
  assert.equal(await scan('MAXI', { symbology: 'maxicode' }), 'MAXI\r')
  assert.equal(await scan('https://cloud.example.com/i/1', { symbology: 'qr' }), null)
  assert.equal(await send(M('QRCWEB0.')), 'QRCWEB0' + A + '.')
  assert.equal(await scan('https://cloud.example.com/i/1', { symbology: 'qr' }), 'https://cloud.example.com/i/1\r')
  assert.equal(await send(M('ALLENA0.')), 'ALLENA0' + A + '.')
  assert.equal(await scan('C128'), null)
  assert.equal(sim.settings.get('QRCENA'), '0')
  assert.equal(await send(M('128DFT.')), '128DFT' + A + '.')
  assert.equal(await scan('C128'), 'C128\r')
})

test('good-read beep event carries the current sound settings', async () => {
  const { sim, send } = rig()
  sim.scan('A')
  await sim.flush()
  let beep = sim.events.filter((e) => e.type === 'beep').at(-1).detail
  assert.deepEqual([beep.kind, beep.audible, beep.volume, beep.pitch, beep.short, beep.count, beep.light], ['good-read', true, 3, 2700, false, 1, true])
  assert.equal(await send(M('BEPRPT2,FQ14200,BIP1,LVL1.')), 'BEPRPT2' + A + ',FQ14200' + A + ',BIP1' + A + ',LVL1' + A + '.')
  sim.scan('B')
  await sim.flush()
  beep = sim.events.filter((e) => e.type === 'beep').at(-1).detail
  assert.deepEqual([beep.BEPRPT, beep.BEPFQ1, beep.BEPBIP, beep.BEPLVL, beep.count, beep.short], ['2', '4200', '1', '1', 2, true])
  assert.equal(await send(M('BEPBEP0.')), 'BEPBEP0' + A + '.')
  sim.scan('C')
  beep = sim.events.filter((e) => e.type === 'beep').at(-1).detail
  assert.equal(beep.audible, false)
  assert.equal(beep.light, true)
})

test('BEL: beeps only with BELBEP1 and opts.belBeep', async () => {
  const { sim, send } = rig()
  sim.feed('\x07')
  assert.equal(sim.belCount(), 0)
  assert.equal(await send(M('BELBEP1.')), 'BELBEP1' + A + '.')
  sim.feed('\x07\x07')
  assert.equal(sim.belCount(), 2)
  assert.equal(sim.events.at(-1).detail.audible, true)
  assert.equal(await send(M('BEPBEP0.')), 'BEPBEP0' + A + '.')
  sim.feed('\x07')
  assert.equal(sim.events.at(-1).detail.audible, true) // belWithGoodReadOff (default true)
  sim.setOpt('belWithGoodReadOff', false)
  sim.feed('\x07')
  assert.equal(sim.events.at(-1).detail.audible, false)
  assert.equal(await send(M('BEPBEP1,LVL0.')), 'BEPBEP1' + A + ',LVL0' + A + '.')
  sim.feed('\x07')
  assert.equal(sim.events.at(-1).detail.audible, false)
  assert.equal(sim.belCount(), 5)
  // BEL in the middle of commands
  assert.equal(await send(M('BEPLVL3.') + '\x07' + M('BEPLVL?!')), 'BEPLVL3' + A + '.BEPLVL3' + A + '!')
  assert.equal(sim.belCount(), 6)
  const off = rig({ belBeep: false, initial: { BELBEP: 1 } })
  off.sim.feed('\x07')
  assert.equal(off.sim.belCount(), 0)
})

test('Data Format Required (DFM_EN2): error tone and no data; DFMDEC1 silences it', async () => {
  const { sim, send, take } = rig()
  assert.equal(await send(M('DFM_EN2!')), 'DFM_EN2' + A + '!')
  assert.equal(sim.scan('NOPE'), false)
  await sim.flush()
  assert.equal(take(), '')
  const tone = sim.events.filter((e) => e.type === 'error-tone').at(-1)
  assert.deepEqual([tone.detail.reason, tone.detail.pitch, tone.detail.count], ['data-format', 250, 1])
  assert.equal(sim.events.some((e) => e.type === 'beep'), false)
  assert.equal(await send(M('DFMDEC1!')), 'DFMDEC1' + A + '!')
  const tones = sim.events.filter((e) => e.type === 'error-tone').length
  assert.equal(sim.scan('NOPE'), false)
  assert.equal(sim.events.filter((e) => e.type === 'error-tone').length, tones)
  assert.equal(await send(M('DFM_EN4,DEC0!')), 'DFM_EN4' + A + ',DEC0' + A + '!')
  sim.scan('NOPE')
  assert.equal(sim.events.filter((e) => e.type === 'error-tone').length, tones + 1)
  assert.equal(await send(M('DFM_EN1!')), 'DFM_EN1' + A + '!')
  assert.equal(sim.scan('YES'), true)
  await sim.flush()
  assert.equal(take(), 'YES\r')
})

test('serial trigger: SYN T CR + queued scan, SYN U CR cancels, read time-out, presentation mode ignores it', async () => {
  const { sim, send, take } = rig({ triggerScanDelayMs: 15 })
  sim.queueTriggerScan('TRIG-1')
  await wait(40)
  assert.equal(take(), '') // nothing without a trigger
  sim.feed('\x16T\r')
  await sim.waitFor((e) => e.type === 'scan' && e.detail.text === 'TRIG-1')
  await sim.flush()
  assert.equal(take(), 'TRIG-1\r')
  assert.equal(sim.state().triggerActive, false) // a good read ends the session
  sim.queueTriggerScan('TRIG-2')
  sim.feed('\x16T\r\x16U\r')
  await wait(40)
  assert.equal(take(), '')
  assert.deepEqual(sim.events.slice(-2).map((e) => e.type), ['trigger-on', 'trigger-off'])
  sim.feed('\x16T\r') // the queued code is still in front of the scanner
  await sim.waitFor((e) => e.type === 'scan' && e.detail.text === 'TRIG-2')
  await sim.flush()
  assert.equal(take(), 'TRIG-2\r')
  assert.equal(await send(M('TRGSTO60!')), 'TRGSTO60' + A + '!')
  sim.feed('\x16T\r')
  assert.equal((await sim.waitFor('trigger-timeout')).detail.ms, 60)
  assert.equal(await send(M('PAPTPR.')), 'PAPTPR' + A + '.')
  assert.equal(sim.settings.get('TRIGGER_MODE'), 'PAPTPR')
  sim.queueTriggerScan('TRIG-3')
  sim.feed('\x16T\r')
  assert.equal(sim.events.filter((e) => e.type === 'trigger-on').at(-1).detail.ignored, true)
  await wait(40)
  assert.equal(take(), '')
  assert.equal(await send(M('PAPHHS!')), 'PAPHHS' + A + '!')
  sim.feed('\x16T\r')
  await sim.waitFor((e) => e.type === 'scan' && e.detail.text === 'TRIG-3')
  await sim.flush()
  assert.equal(take(), 'TRIG-3\r')
  assert.equal(sim.saved.get('TRIGGER_MODE'), 'PAPTPR')
  // a hardware trigger press with a code in front reads it; BEPTRG1 adds a click
  assert.equal(await send(M('BEPTRG1.')), 'BEPTRG1' + A + '.')
  sim.queueTriggerScan('HW')
  assert.equal(sim.pullTrigger(), true)
  assert.ok(sim.events.some((e) => e.type === 'trigger-click'))
})

test('interface actions: PAP124 disconnects after the reply; reconnect() is USB Serial again', async () => {
  const { sim, send, take } = rig()
  assert.equal(await send(M('BEPRPT5!')), 'BEPRPT5' + A + '!')
  sim.feed(M('PAP124.'))
  const gone = await sim.waitFor('disconnect')
  assert.equal(gone.detail.reason, 'interface')
  assert.equal(take(), 'PAP124' + A + '.') // the reply came before the port went away
  const iface = sim.events.filter((e) => e.type === 'interface').at(-1)
  assert.deepEqual([iface.detail.terminal, iface.detail.via], ['124', 'PAP124'])
  assert.equal(sim.attached, false)
  assert.equal(sim.scan('LOST'), false)
  sim.reconnect()
  assert.equal(sim.attached, true)
  assert.equal(sim.settings.get('TRMUSB'), '130')
  assert.equal(sim.saved.get('TRMUSB'), '130')
  assert.equal(sim.settings.get('BEPRPT'), '5') // an interface switch is not a power cycle
  assert.equal(await send(M('TRMUSB130.')), 'TRMUSB130' + A + '.') // already USB Serial: nothing happens
  await wait(40)
  assert.equal(sim.attached, true)
  let since = sim.events.length
  sim.feed(M('PAP131.'))
  assert.equal((await sim.waitFor('interface', { since })).detail.terminal, '131') // emitted synchronously
  await sim.waitFor('disconnect', { since })
  sim.reconnect()
  since = sim.events.length
  sim.feed(M('TRMUSB134!'))
  await sim.waitFor('disconnect', { since })
  sim.reconnect()
  assert.equal(sim.settings.get('TRMUSB'), '130')
})

test('factory reset: DEFOVR then DEFALT; custom defaults; MNUCDP/MNUCDS', async () => {
  const { sim, send, take } = rig()
  assert.equal(await send(M('BEPLVL1,RPT4;VSUFCR.')), 'BEPLVL1' + A + ',RPT4' + A + ';VSUFCR' + A + '.')
  assert.equal(await send(M('DEFOVR.')), 'DEFOVR' + A + '.')
  sim.feed(M('DEFALT.'))
  await sim.waitFor('disconnect')
  assert.equal(take(), 'DEFALT' + A + '.')
  assert.equal(sim.events.filter((e) => e.type === 'reset').at(-1).detail.kind, 'factory')
  assert.equal(sim.events.filter((e) => e.type === 'interface').at(-1).detail.terminal, '124') // USB keyboard again
  sim.reconnect()
  assert.deepEqual(['BEPLVL', 'BEPRPT', 'SUFBK2', 'TRMUSB'].map((k) => sim.saved.get(k)), ['3', '1', '', '130'])
  const c = rig({ customDefaults: { TRMUSB: 130, BEPLVL: 1, SUFBK2: '990D' } })
  assert.equal(await c.send(M('BEPLVL3,RPT4.')), 'BEPLVL3' + A + ',RPT4' + A + '.')
  assert.equal(await c.send(M('DEFALT.')), 'DEFALT' + A + '.')
  await wait(30)
  assert.equal(c.sim.attached, true)
  assert.deepEqual(['BEPLVL', 'BEPRPT'].map((k) => c.sim.saved.get(k)), ['1', '1'])
  assert.equal(c.sim.events.filter((e) => e.type === 'reset').at(-1).detail.kind, 'custom')
  assert.equal(await c.send(M('MNUCDP.')), 'MNUCDP' + A + '.')
  assert.equal(await c.send(M('BEPLVL2.')), 'BEPLVL2' + A + '.')
  assert.equal(await c.send(M('MNUCDS.')), 'MNUCDS' + A + '.')
  assert.equal(await c.send(M('BEPLVL0.')), 'BEPLVL0' + A + '.')
  assert.equal(await c.send(M('DEFALT.')), 'DEFALT' + A + '.')
  assert.equal(c.sim.saved.get('BEPLVL'), '2')
  assert.equal(await c.send(M('CBRMIN10.')), 'CBRMIN10' + A + '.')
  assert.equal(await c.send(M('CBRDFT.')), 'CBRDFT' + A + '.')
  assert.equal(c.sim.saved.get('CBRMIN'), '4')
})

test('maintenance: TSTMNU, REVINF text then echo, PLGINF', async () => {
  const { sim, send, take } = rig({ plugins: ['QuickDecode 1.2'] })
  const rev = await send(M('REVINF.'))
  assert.ok(rev.endsWith('\r\nREVINF' + A + '.'))
  assert.match(rev, /^Product Name: Xenon Ultra 1960g\r\n/)
  assert.match(rev, /Serial Number: 24123B4567\r\n/)
  assert.match(rev, /Software Part Number: BF000123BAA\r\n/)
  assert.equal(await send(M('PLGINF.')), 'QuickDecode 1.2\r\nPLGINF' + A + '.')
  const p = rig({ echoPrefix: true, identity: { productName: 'Xenon Ultra 1960h', serial: 'S1' } })
  assert.match(await p.send(M('REVINF.')), /^\x16M\rProduct Name: Xenon Ultra 1960h\r\n.*Serial Number: S1\r\n.*REVINF\x06\.$/s)
  p.sim.setOpt('infoPrefixPosition', 'before-echo')
  assert.match(await p.send(M('REVINF.')), /^Product Name: .*\r\n\x16M\rREVINF\x06\.$/s)
  p.sim.setOpt('infoPrefixPosition', 'before-text')
  p.sim.setOpt('identity', { text: 'custom line\r\n' })
  assert.equal(await p.send(M('REVINF.')), '\x16M\rcustom line\r\nREVINF' + A + '.')
  // the echo first, then the text, then the status (the order of the Hyperion 1300g)
  p.sim.setOpt('infoOrder', 'echo-first')
  assert.equal(await p.send(M('REVINF.')), '\x16M\rREVINFcustom line\r\n' + A + '.')
  assert.equal(await p.send(M('PLGINF!')), '\x16M\rPLGINF' + A + '!', 'no apps: nothing between the echo and its status')
  assert.equal(await p.send(M('BEPLVL?!')), '\x16M\rBEPLVL3' + A + '!', 'other replies are not changed')
  // Test Menu: a scanned programming code is applied and its content is sent to the host
  assert.equal(sim.scanMenuCode('BEPLVL2'), true)
  await sim.flush()
  assert.equal(take(), '')
  assert.equal(sim.saved.get('BEPLVL'), '2')
  assert.equal(sim.events.filter((e) => e.type === 'menu-sound').at(-1).detail.ok, true)
  assert.equal(await send(M('TSTMNU1.')), 'TSTMNU1' + A + '.')
  sim.scanMenuCode('BEPLVL1')
  await sim.flush()
  assert.equal(take(), 'BEPLVL1\r')
  assert.equal(sim.settings.get('BEPLVL'), '1')
})

test('menuSoundOnCommand: programming-code sound for saved commands only', async () => {
  const { sim, send } = rig({ menuSoundOnCommand: 'saved' })
  await send(M('BEPLED1!'))
  await send(M('BEPLVL?.'))
  assert.equal(sim.events.filter((e) => e.type === 'menu-sound').length, 0)
  await send(M('BEPLED1.'))
  assert.equal(sim.events.filter((e) => e.type === 'menu-sound').at(-1).detail.ok, true)
  await send(M('BEPLED7.'))
  assert.equal(sim.events.filter((e) => e.type === 'menu-sound').at(-1).detail.ok, false)
  const all = rig({ menuSoundOnCommand: true })
  await all.send(M('BEPLED1!'))
  assert.equal(all.sim.events.filter((e) => e.type === 'menu-sound').length, 1)
  const none = rig()
  await none.send(M('BEPLED1.'))
  assert.equal(none.sim.events.filter((e) => e.type === 'menu-sound').length, 0)
})

test('photo: IMGSNP...;IMGSHP... ships a greyscale JPEG in each framing', async () => {
  const cmd = 'IMGSNP1P0T1L1B;IMGSHP6F80J'
  const echo = 'IMGSNP1P0T1L1B' + A + ';IMGSHP6F80J' + A + '.'
  const raw = rig()
  const r = bin(await raw.send(M(cmd + '.')))
  assert.equal(str(r.subarray(0, echo.length)), echo)
  const j = jpegInfo(r, echo.length)
  assert.deepEqual([j.soi, j.eoi, j.width, j.height, j.components], [echo.length, r.length, 64, 48, 1])
  const shipped = raw.sim.events.filter((e) => e.type === 'photo').map((e) => e.detail.phase)
  assert.deepEqual(shipped, ['captured', 'shipped'])
  assert.equal(raw.sim.events.find((e) => e.type === 'photo').detail.beep, true)
  const first = rig({ imageFraming: 'echo-first', echoPrefix: true, trailer: '\r\n' })
  const f = bin(await first.send(M(cmd + '.')))
  const fj = jpegInfo(f)
  assert.equal(fj.soi, 0)
  assert.equal(str(f.subarray(fj.eoi)), '\x16M\r' + echo + '\r\n')
  const syn = rig({ imageFraming: 'syn-fe-len' })
  const s = bin(await syn.send(M(cmd + '.')))
  assert.deepEqual([s[0], s[1], s[6]], [0x16, 0xfe, 0x0d])
  const len = new DataView(s.buffer, s.byteOffset).getUint32(2, true)
  const sj = jpegInfo(s)
  assert.deepEqual([sj.soi, sj.eoi - sj.soi], [7, len])
  assert.equal(str(s.subarray(7 + len)), echo)
  const pkt = rig({ imageFraming: 'syn-fe-packet' })
  const k = bin(await pkt.send(M(cmd + '.')))
  const klen = new DataView(k.buffer, k.byteOffset).getUint32(2, true)
  assert.deepEqual([k[0], k[1], k[6], str(k.subarray(7, 14))], [0x16, 0xfe, 0x0d, 'IMGSHP\x1d'])
  const kj = jpegInfo(k)
  assert.deepEqual([kj.soi, kj.eoi], [14, 7 + klen])
  assert.equal(str(k.subarray(7 + klen)), echo)
  // chunked delivery of the image
  const ch = rig({ chunkSize: 1 })
  const c = bin(await ch.send(M(cmd + '.')))
  assert.equal(jpegInfo(c, echo.length).eoi, c.length)
  assert.ok(ch.sim.rxLog.some((x) => x.kind === 'image'))
})

test('photo: 1T waits for pullTrigger(); separate IMGSNP and IMGSHP; cancel and time-out', async () => {
  const { sim, send, take } = rig({ busyWhileArmed: 'answer' })
  sim.feed(M('IMGSNP1P1T1L1B;IMGSHP6F50J.'))
  await sim.flush()
  await wait(30)
  assert.equal(take(), '')
  assert.equal(sim.events.filter((e) => e.type === 'photo').at(-1).detail.phase, 'armed')
  assert.equal(sim.state().photoPending, true)
  assert.equal(await send(M('BEPLVL?!')), 'BEPLVL3' + A + '!') // other commands keep working meanwhile
  assert.equal(sim.pullTrigger(), true)
  await sim.flush()
  const out = bin(take())
  const echo = 'IMGSNP1P1T1L1B' + A + ';IMGSHP6F50J' + A + '.'
  assert.equal(str(out.subarray(0, echo.length)), echo)
  assert.equal(jpegInfo(out, echo.length).eoi, out.length)
  assert.equal(sim.events.filter((e) => e.type === 'photo' && e.detail.phase === 'captured').at(-1).detail.source, 'trigger')
  // separate commands
  assert.equal(await send(M('IMGSNP1P0T.')), 'IMGSNP1P0T' + A + '.')
  const bmp = bin(await send(M('IMGSHP8F.')))
  const head = 'IMGSHP8F' + A + '.'
  assert.equal(str(bmp.subarray(0, head.length)), head)
  // IMGSNP with 1T alone is answered after the trigger, and a separate IMGSHP waits for that picture
  sim.feed(M('IMGSNP1P1T.'))
  sim.feed(M('IMGSHP6F.'))
  await sim.flush()
  assert.equal(take(), '')
  sim.pullTrigger()
  await sim.flush()
  const both = bin(take())
  const e1 = 'IMGSNP1P1T' + A + '.'
  const e2 = 'IMGSHP6F' + A + '.'
  assert.equal(str(both.subarray(0, e1.length + e2.length)), e1 + e2)
  assert.equal(jpegInfo(both).eoi, both.length)
  // a new IMGSNP replaces a waiting one: the old command is answered with NAK and no picture
  sim.feed(M('IMGSNP1P1T;IMGSHP6F.'))
  await sim.flush()
  assert.equal(await send(M('IMGSNP1P0T.')), 'IMGSNP1P1T' + N + ';IMGSHP6F' + N + '.IMGSNP1P0T' + A + '.')
  const t = rig({ photoTriggerTimeoutMs: 40 })
  t.sim.feed(M('IMGSNP1P1T;IMGSHP.'))
  assert.equal((await t.sim.waitFor((e) => e.type === 'photo' && e.detail.phase === 'cancelled')).detail.reason, 'timeout')
  await t.sim.flush()
  assert.equal(t.take(), 'IMGSNP1P1T' + N + ';IMGSHP' + N + '.')
  // a hardware trigger press without a pending photo just takes the picture that IMGSHP ships later
  assert.equal(t.sim.pullTrigger(), false)
  assert.equal(t.sim.state().lastImage, 'trigger')
})

test('photo: while 1T waits, later input waits for the trigger (queue, the default) or is lost (drop)', async () => {
  // the guide does not say whether the scanner answers anything while it waits for the trigger (PDF 235)
  const q = rig({ initial: { BELBEP: 1 } })
  assert.equal(q.sim.opts.busyWhileArmed, 'queue')
  q.sim.feed(M('IMGSNP1P1T1L1B;IMGSHP6F50J2P!'))
  await q.sim.flush()
  assert.equal(q.sim.state().photoPending, true)
  assert.equal(await q.send(M('TRGSSW1!')), '', 'no answer while the photo waits')
  q.sim.feed('\x07')
  await q.sim.flush()
  assert.equal(q.sim.events.filter((e) => e.type === 'bel').length, 0, 'a BEL waits as well')
  assert.equal(q.sim.settings.get('TRGSSW'), '1')
  q.sim.settings.set('TRGSSW', '0')
  assert.equal(q.sim.pullTrigger(), true)
  await q.sim.flush()
  const out = bin(q.take())
  const echo = 'IMGSNP1P1T1L1B' + A + ';IMGSHP6F50J2P' + A + '!'
  assert.equal(str(out.subarray(0, echo.length)), echo)
  const eoi = jpegInfo(out, echo.length).eoi
  assert.equal(str(out.subarray(eoi)), 'TRGSSW1' + A + '!', 'the waiting command is answered after the picture')
  assert.equal(q.sim.settings.get('TRGSSW'), '1')
  assert.equal(q.sim.events.filter((e) => e.type === 'bel').length, 1, 'then the BEL')
  assert.equal(await q.send(M('BEPLVL?!')), 'BEPLVL3' + A + '!')
  // drop: lost
  const d = rig({ busyWhileArmed: 'drop' })
  d.sim.feed(M('IMGSNP1P1T;IMGSHP6F.'))
  await d.sim.flush()
  assert.equal(await d.send(M('BEPLVL0!')), '')
  assert.ok(d.sim.events.some((e) => e.type === 'junk' && /busy/.test(e.detail.reason)))
  d.sim.pullTrigger()
  await d.sim.flush()
  assert.ok(!d.take().includes('BEPLVL'), 'never answered')
  assert.equal(d.sim.settings.get('BEPLVL'), '3')
  // a time-out of the scanner itself ends the wait in every mode; then the waiting input is handled
  const t = rig({ photoTriggerTimeoutMs: 40 })
  t.sim.feed(M('IMGSNP1P1T;IMGSHP.'))
  t.sim.feed(M('BEPLVL?!'))
  await t.sim.waitFor((e) => e.type === 'photo' && e.detail.phase === 'cancelled')
  await t.sim.flush()
  assert.equal(t.take(), 'IMGSNP1P1T' + N + ';IMGSHP' + N + '.BEPLVL3' + A + '!')
})

test('photo: formats and modifiers (BMP 8/1 bit, TIFF, raw, pixel ship, rotation, NAKs, in-stand sensor)', async () => {
  const { sim, send } = rig()
  const ship = async (mods) => {
    const out = bin(await send(M('IMGSHP' + mods + '.')))
    const echo = 'IMGSHP' + mods.toUpperCase() + A + '.'
    assert.equal(str(out.subarray(0, echo.length)), echo)
    return out.subarray(echo.length)
  }
  const bmp = await ship('8F')
  const dv = new DataView(bmp.buffer, bmp.byteOffset)
  assert.deepEqual([str(bmp.subarray(0, 2)), dv.getUint32(2, true), dv.getInt32(18, true), dv.getInt32(22, true), dv.getUint16(28, true)], ['BM', bmp.length, 64, 48, 8])
  const bmp1 = await ship('8F1D')
  assert.deepEqual([new DataView(bmp1.buffer, bmp1.byteOffset).getUint16(28, true), bmp1.length], [1, 14 + 40 + 8 + 8 * 48])
  const bmpRot = await ship('8F2S1ir')
  const rv = new DataView(bmpRot.buffer, bmpRot.byteOffset)
  assert.deepEqual([rv.getInt32(18, true), rv.getInt32(22, true)], [24, 32])
  const tiff = await ship('3F')
  const tv = new DataView(tiff.buffer, tiff.byteOffset)
  assert.equal(str(tiff.subarray(0, 4)), 'II*\0')
  const ifd = tv.getUint32(4, true)
  const tags = {}
  for (let i = 0; i < tv.getUint16(ifd, true); i++) tags[tv.getUint16(ifd + 2 + i * 12, true)] = tv.getUint32(ifd + 2 + i * 12 + 8, true) & 0xffff
  assert.deepEqual([tags[256], tags[257], tags[258]], [64, 48, 8])
  assert.equal((await ship('5F')).length, 64 * 48)
  assert.equal((await ship('4F')).length, 8 * 48)
  assert.equal((await ship('5F10L20R5T15B')).length, 10 * 10) // crop: columns 10-19, rows 5-14
  assert.equal((await ship('5F2M')).length, (64 - 5) * (48 - 5))
  for (const [mods, w, h] of [['6F', 64, 48], ['6F2S', 32, 24], ['6F3S', 22, 16], ['6F1ir', 48, 64], ['6F3ir', 48, 64], ['6F2ir', 64, 48], ['6F3S1ir', 16, 22]]) {
    const j = jpegInfo(await ship(mods))
    assert.deepEqual([j.width, j.height, j.components], [w, h, 1], mods)
  }
  assert.equal(await send(M('IMGSHP0F.')), 'IMGSHP0F' + N + '.') // KIM is not simulated
  assert.equal(await send(M('IMGSHP6F3P.')), 'IMGSHP6F3P' + N + '.') // Hmodem is not simulated
  assert.equal(await send(M('IMGSHP6F101J.')), 'IMGSHP6F101J' + N + '.')
  assert.equal(await send(M('IMGSHP6X.')), 'IMGSHP6X' + N + '.')
  assert.equal(await send(M('IMGSNP3P;IMGSHP.')), 'IMGSNP3P' + N + ';IMGSHP' + N + '.')
  assert.equal(await send(M('IMGBOX245W.')), 'IMGBOX245W' + N + '.') // width and height are required (PDF 247)
  assert.equal(await send(M('IMGBOX245w37h55y.')), 'IMGBOX245W37H55Y' + A + '.')
  assert.equal(await send(M('IMGFMT8.')), 'IMGFMT8' + A + '.') // imaging default: BMP without the F modifier
  assert.equal(str(bin(await send(M('IMGSHP.'))).subarray(('IMGSHP' + A + '.').length, ('IMGSHP' + A + '.').length + 2)), 'BM')
  assert.equal(await send(M('IMGDFT.')), 'IMGDFT' + A + '.')
  assert.equal(sim.saved.get('IMGFMT'), '6')
  const stand = rig({ inStand: true })
  assert.equal(await stand.send(M('IMGSNP1P0T;IMGSHP.')), 'IMGSNP1P0T' + N + ';IMGSHP' + N + '.')
  assert.equal(await stand.send(M('TRGSSW0!')), 'TRGSSW0' + A + '!')
  assert.equal(jpegInfo(bin(await stand.send(M('IMGSNP1P0T;IMGSHP.')))).width, 64)
})

test('logs, events, lastCommands, reset()', async () => {
  const { sim, send } = rig()
  await send(M('BEPLVL2.'))
  await send('BEPRPT?!')
  assert.deepEqual(sim.lastCommands(2), ['BEPLVL2.', 'BEPRPT?!'])
  assert.deepEqual([sim.commands.at(-2).prefix, sim.commands.at(-1).prefix], [true, false])
  assert.equal(sim.txText(), M('BEPLVL2.') + 'BEPRPT?!')
  assert.equal(sim.rxText(), 'BEPLVL2' + A + '.BEPRPT1' + A + '!')
  assert.equal(sim.rxLog[0].kind, 'reply')
  assert.equal(sim.visible(sim.rxText()), 'BEPLVL2⟨ACK⟩.BEPRPT1⟨ACK⟩!')
  const c = sim.events.find((e) => e.type === 'command')
  assert.deepEqual([c.detail.text, c.detail.status, c.detail.storage], ['BEPLVL2.', 'ack', '.'])
  const settingsRef = sim.settings
  sim.reset()
  assert.equal(sim.settings, settingsRef)
  assert.equal(sim.settings.get('BEPLVL'), '3')
  assert.deepEqual([sim.events.length, sim.txLog.length, sim.rxLog.length, sim.commands.length], [0, 0, 0, 0])
  assert.equal(await send(M('BEPLVL?.')), 'BEPLVL3' + A + '.')
})

test('persistence through a Storage-like object (page reloads keep the device state)', async () => {
  const data = new Map()
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) }
  const a = rig({ storage })
  await a.send(M('BEPLVL1.'))
  await a.send(M('BEPRPT3!'))
  a.sim.granted = true
  a.sim.destroy()
  const b = rig({ storage })
  assert.deepEqual([b.sim.get('BEPLVL'), b.sim.get('BEPLVL', 'saved'), b.sim.get('BEPRPT'), b.sim.get('BEPRPT', 'saved')], ['1', '1', '3', '1'])
  assert.equal(b.sim.granted, true)
  assert.ok(b.sim.events.some((e) => e.type === 'command' && e.detail.text === 'BEPRPT3!'))
  b.sim.reset()
  const c = rig({ storage })
  assert.equal(c.sim.get('BEPLVL'), '3')
})

test('mock navigator.serial in Node: permissions, open/read/write/close, signals, disconnect/reconnect, forget', async () => {
  const sim = installMockSerial({ navigatorObject: globalThis.navigator, latencyMs: 1 })
  try {
    assert.equal(globalThis.__qimsSim, sim)
    const serial = navigator.serial
    assert.equal(serial, sim.serial)
    const seen = []
    serial.addEventListener('connect', (e) => seen.push(['connect', e.target]))
    serial.addEventListener('disconnect', (e) => seen.push(['disconnect', e.target]))
    let handler = 0
    serial.ondisconnect = () => handler++
    assert.deepEqual(await serial.getPorts(), [])
    await assert.rejects(serial.requestPort({ filters: [{ usbVendorId: 0x1234 }] }), (e) => e.name === 'NotFoundError')
    const port = await serial.requestPort({ filters: [{ usbVendorId: 0x0c2e }] })
    assert.equal(port, sim.port)
    assert.deepEqual(await serial.getPorts(), [port])
    assert.deepEqual(port.getInfo(), { usbVendorId: 0x0c2e, usbProductId: 0x0b61 })
    assert.equal(port.readable, null)
    await assert.rejects(port.open({}), TypeError)
    for (const bad of [{ dataBits: 6 }, { stopBits: 3 }, { bufferSize: 0 }, { parity: 'mark' }, { flowControl: 'xon' }]) {
      await assert.rejects(port.open({ baudRate: 9600, ...bad }), TypeError, JSON.stringify(bad))
    }
    await assert.rejects(serial.requestPort({ filters: [{}] }), TypeError)
    await assert.rejects(serial.requestPort({ filters: [{ usbProductId: 1 }] }), TypeError)
    const opening = port.open({ baudRate: 115200 })
    await assert.rejects(port.open({ baudRate: 115200 }), (e) => e.name === 'InvalidStateError' && /in progress/.test(e.message))
    await opening
    await assert.rejects(port.open({ baudRate: 115200 }), (e) => e.name === 'InvalidStateError' && /already open/.test(e.message))
    assert.deepEqual(port.openOptions, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', bufferSize: 255, flowControl: 'none' })
    assert.deepEqual(port.signals, { dataTerminalReady: true, requestToSend: true, break: false })
    await port.setSignals({ dataTerminalReady: true, requestToSend: true })
    await assert.rejects(port.setSignals({}), TypeError)
    assert.equal((await port.getSignals()).clearToSend, true)
    assert.ok(sim.events.some((e) => e.type === 'port-open' && e.detail.baudRate === 115200))
    const reader = port.readable.getReader()
    const writer = port.writable.getWriter()
    await writer.write(u8(M('BEPLVL?!')))
    assert.equal((await readUntil(reader, (t) => t.endsWith('!'))).text, 'BEPLVL3' + A + '!')
    sim.scan('HELLO-1')
    assert.equal((await readUntil(reader, (t) => t.endsWith('\r'))).text, 'HELLO-1\r')
    await assert.rejects(port.close(), TypeError) // streams are still locked
    reader.releaseLock()
    writer.releaseLock()
    await port.close()
    assert.equal(port.readable, null)
    await assert.rejects(port.close(), (e) => e.name === 'InvalidStateError')
    sim.scan('WHILE-CLOSED') // nobody listens: the bytes are lost
    // ... once they are sent: the scanner sends after latencyMs, and on a busy machine the port.open() below
    // could otherwise finish first and receive them
    await sim.flush()
    // chunking and bufferSize: a read never returns more than bufferSize bytes
    sim.setOpt('chunkSize', 0)
    await port.open({ baudRate: 9600, bufferSize: 64 })
    const r2 = port.readable.getReader()
    const w2 = port.writable.getWriter()
    await w2.write(u8(M('IMGSNP1P0T;IMGSHP6F.')))
    const img = await readUntil(r2, (t) => t.endsWith('\xff\xd9'))
    assert.ok(img.sizes.every((n) => n <= 64) && img.sizes.length > 10)
    assert.ok(!img.text.includes('WHILE-CLOSED'))
    await assert.rejects(w2.write('text'), TypeError) // the real API only takes BufferSource
    // reader.cancel() ends that stream; port.readable then hands out a new one
    const first = port.readable
    await r2.cancel()
    r2.releaseLock()
    w2.releaseLock()
    assert.notEqual(port.readable, first)
    const r2b = port.readable.getReader()
    sim.scan('AFTER-CANCEL')
    assert.equal((await readUntil(r2b, (t) => t.endsWith('\r'))).text, 'AFTER-CANCEL\r')
    r2b.releaseLock()
    await port.close() // abort() on the writable errored by the bad write resolves, so close() works

    // unplug while reading
    sim.setOpt('chunkSize', 3)
    await port.open({ baudRate: 9600 })
    const r3 = port.readable.getReader()
    sim.scan('ABCDEFG')
    assert.deepEqual((await readUntil(r3, (t) => t.endsWith('\r'))).sizes, [3, 3, 2])
    const pending = r3.read()
    sim.disconnect()
    await assert.rejects(pending, (e) => e.name === 'NetworkError')
    assert.deepEqual(seen.at(-1), ['disconnect', port])
    assert.equal(handler, 1)
    assert.equal(port.connected, false)
    assert.deepEqual(await serial.getPorts(), [])
    assert.equal(port.readable, null)
    await assert.rejects(port.close(), (e) => e.name === 'InvalidStateError')
    await assert.rejects(port.open({ baudRate: 9600 }), (e) => e.name === 'NetworkError')
    await assert.rejects(serial.requestPort(), (e) => e.name === 'NotFoundError')
    sim.reconnect()
    assert.deepEqual(seen.at(-1), ['connect', port])
    assert.deepEqual(await serial.getPorts(), [port])
    await port.open({ baudRate: 9600 })
    const r4 = port.readable.getReader()
    const w4 = port.writable.getWriter()
    await w4.write(u8(M('BEPRPT?!')))
    assert.equal((await readUntil(r4, (t) => t.endsWith('!'))).text, 'BEPRPT1' + A + '!')
    r4.releaseLock()
    w4.releaseLock()
    await port.forget()
    assert.deepEqual(await serial.getPorts(), [])
    assert.equal(port.readable, null)
    assert.ok(sim.events.some((e) => e.type === 'port-forget'))
    // DTR handling and a new SerialPort object after re-plugging
    sim.setOpt('requireDtr', true)
    sim.setOpt('newPortOnReconnect', true)
    const p2 = await serial.requestPort()
    await p2.open({ baudRate: 9600 })
    await p2.setSignals({ dataTerminalReady: false })
    sim.scan('NO-DTR')
    await sim.flush()
    await p2.setSignals({ dataTerminalReady: true })
    sim.scan('DTR')
    const r5 = p2.readable.getReader()
    assert.equal((await readUntil(r5, (t) => t.endsWith('\r'))).text, 'DTR\r')
    r5.releaseLock()
    sim.powerCycle()
    assert.notEqual(sim.port, p2)
    assert.deepEqual(seen.at(-1), ['connect', sim.port])
    assert.equal(p2.readable, null)
  } finally {
    sim.uninstall()
  }
  assert.equal('serial' in navigator, false)
  assert.equal(globalThis.__qimsSim, undefined)
})

test('mock serial options: granted, requestPortCancel, USB IDs', async () => {
  const sim = installMockSerial({ navigatorObject: globalThis.navigator, latencyMs: 1, granted: true, usbVendorId: 0x1234, usbProductId: 0x5678 })
  try {
    assert.equal((await navigator.serial.getPorts()).length, 1)
    assert.deepEqual(sim.port.getInfo(), { usbVendorId: 0x1234, usbProductId: 0x5678 })
    assert.equal(await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x1234, usbProductId: 0x5678 }] }), sim.port)
    await assert.rejects(navigator.serial.requestPort({ filters: [{ usbVendorId: 0x1234, usbProductId: 0x1 }] }), (e) => e.name === 'NotFoundError')
    sim.setOpt('requestPortCancel', true)
    await assert.rejects(navigator.serial.requestPort(), (e) => e.name === 'NotFoundError')
  } finally {
    sim.uninstall()
  }
  const other = {}
  const s2 = installMockSerial({ navigatorObject: other })
  try {
    assert.equal(typeof other.serial.requestPort, 'function')
  } finally {
    s2.uninstall()
  }
  assert.equal('serial' in other, false)
})

// ---------------------------------------------------------------------------------------------------------------
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('ok   ' + t.name)
  } catch (err) {
    failed++
    console.log('FAIL ' + t.name + '\n     ' + String((err && err.stack) || err).split('\n').slice(0, 6).join('\n     '))
  } finally {
    while (sims.length) sims.pop().destroy()
  }
}
console.log(`honeywell simulator: ${tests.length - failed}/${tests.length} tests passed`)
process.exit(failed ? 1 : 0)
