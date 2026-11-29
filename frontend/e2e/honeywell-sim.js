// Honeywell Xenon Ultra 1960g simulator (USB Serial / COM mode) and mock Web Serial API, for tests.
//
// Classic script (no import/export). It defines
//   globalThis.QimsHoneywellSim = { createScanner(opts), installMockSerial(opts), keys(), symbologies, version }
// Node 22:   vm.runInThisContext(readFileSync('e2e/honeywell-sim.js', 'utf8'))
// Browser:   page.addInitScript({ path }) then page.addInitScript((o) => QimsHoneywellSim.installMockSerial(o), opts)
//
// Written from the Honeywell "Xenon Ultra 196X Series User Guide" (XEN196X-EN-UG-01 Rev E) and independently of
// src/lib/scanner, so that the app and the simulator can catch each other's mistakes. "PDF n" = page n of that PDF.
// Where the guide is silent (does the reply repeat SYN M CR? CR/LF after it? how is a shipped image framed? what
// does REVINF print? which tone does BEL use?) the behaviour is an option instead of a guess.
//
// createScanner(opts) -> sim (no DOM). Options (defaults in SIM_DEFAULTS below):
//   echoPrefix      replies start with SYN M CR (only when the command had it)
//   trailer         '' | '\r\n' | '\r' sent after every reply
//   echoStorage     false = drop the final '.'/'!' from replies, as the guide prints them ('CBRENA0-1[ACK]')
//   itemSeparator   text after each ',' / ';' of a reply ('\r\n' = one item per line, like the guide's cbr?. example)
//   chunkSize       0 = each reply / scan / image in one chunk, n = chunks of n bytes; chunkGapMs = delay between chunks
//   imageStall      null | { after, ms }: a shipped picture stops after `after` bytes for `ms` ms, then the rest
//                   follows (a transfer that stalls - for tests of the host side; nothing the guide describes). Output
//                   stays in order: what the scanner sends meanwhile (replies, scans) comes after the picture.
//   latencyMs       delay before device output; replyLatencyMs overrides it for command replies (late replies)
//   customPitch     BEPFQ1/BEPFQ2 accept any Hz in 400-9000 / 200-9000 (false: only the three presets)
//   hostAck         the scanner knows HSTACK/HSTATO and the [ESC]x, commands (documented for the cordless 1962 only)
//   belBeep         BEL (0x07) beeps when BELBEP1; belWithGoodReadOff = BEL still beeps with BEPBEP0
//   suffix          suffix the scanner is programmed with at start ('\r' = "Prepare scanner for QuickIMS" done)
//   imageFraming    'raw' = echo+ACK then image | 'syn-fe-len' = SYN 0xFE uint32-LE length CR image, then echo+ACK |
//                   'echo-first' = image then echo+ACK (the name is the contract's; the echo comes last) |
//                   'syn-fe-packet' = SYN 0xFE length CR 'IMGSHP' GS image, then echo+ACK (layout of Honeywell's
//                   Xenon 1900 SDK sample ScannerHandler.cs; the length counts the bytes after the 7-byte header)
//   menuSoundOnCommand  false | 'saved' | 'temporary' | true: menu commands make the programming-code sound
//   bareCommands    accept commands without the SYN M CR prefix (the guide's examples omit it)
//   respond         false = ignore everything the host sends (a scanner that is not in a command-capable mode)
//   commandIdleMs   a command without '.'/'!' is processed after this much silence (or at CR/LF/SYN)
//   triggerScanDelayMs, captureMs, photoTriggerTimeoutMs (0 = wait for pullTrigger() forever), inStand
//   busyWhileArmed  what happens to input while an IMGSNP...1T photo waits for its trigger - not documented (the
//                   guide only says 1T "waits for a trigger press, then takes the image", PDF 235): 'queue' (default:
//                   the input is handled in order, so commands wait until the trigger pull - the research reads 1T
//                   as blocking) | 'answer' (handled at once) | 'drop' (lost)
//   identity        { productName, serial, firmware, boot, revision, text } -> REVINF output; plugins: [] -> PLGINF
//   infoLineEnd, infoPrefixPosition ('before-text' | 'before-echo'), encoding ('utf-8' | 'latin1' | 'windows-1252')
//   infoOrder       'text-first' (REVINF/PLGINF text, then the echo) | 'echo-first' (the echo, the text, then the
//                   status: the order of the Hyperion 1300g); the guide does not say which (PDF 253-254)
//   defaultSymbology ('code128'), defaults {KEY: value} (factory defaults), initial {KEY: value} (start values),
//   customDefaults {KEY: value}, storage + persistKey (Storage-like object to keep the device state across reloads),
//   timers { setTimeout, clearTimeout, now }, usbVendorId, usbProductId
// sim: settings (Map, active table), saved (Map), defaults (Map), events, txLog, rxLog, commands,
//   scan(text|bytes, { symbology, aim, codeId, encoding }), queueTriggerScan(text, scanOpts), pullTrigger(),
//   scanMenuCode(body), feed(bytes|string), onData(fn), on([type,] fn), waitFor(type|fn, { timeoutMs, since }),
//   flush(), belCount(), lastCommands(n), reset(), disconnect({ powerOff }), reconnect(), powerCycle(),
//   setOpt(k, v), get(key, table), state(), txText(), rxText(), visible(x), note(type, detail), destroy()
// Event types: command bel beep error-tone menu-sound scan trigger-on trigger-off trigger-timeout trigger-pull
//   trigger-click photo image-stall reset interface power-up connect disconnect esc led junk, and from the mock port:
//   port-request port-open port-close port-forget signals, and from other serial devices (extraPorts):
//   foreign-open foreign-close foreign-forget ({ index }).
//
// installMockSerial(opts) -> sim, plus: port, serial, foreignPorts, uninstall(). Extra options: granted (getPorts()
// returns the port before any requestPort()), requireUserGesture (browser default true: requestPort() needs user
// activation; Playwright clicks and page.evaluate() count as one), requestPortCancel, inputSignals, signalsAfterOpen,
// requireDtr, newPortOnReconnect, navigatorObject, persist (browser default true: the device state survives page
// reloads through sessionStorage, like a real scanner; sim.reset() clears it), and:
//   extraPorts    [{ usbVendorId, usbProductId, granted }]: other serial devices (a USB-UART cable, a modem) that
//                 never send anything and swallow what they get. getPorts() lists the granted ones BEFORE the
//                 scanner, as a browser may; requestPort() lists those its filters match.
//   pickPort      what the user picks in the browser's port list: 'scanner' (default) or the index of an extra
//                 port; a pick that is not in the (filtered) list is a cancel (NotFoundError).
//   maxBufferSize open() with a larger bufferSize fails with QuotaExceededError, as when the browser cannot set up
//                 its buffers (0 = no limit below the 16 MiB maximum).
//   openError     '' or an error name: open() of the scanner's port fails with "Failed to open serial port." and that
//                 name (Chrome: NetworkError both for a port without access rights and for one in use).
// The 'port-request' event says { result, filters, listed: extra port indexes, scanner: listed?, picked }.
// sim.addForeignPort(info) adds another device at run time, sim.removeForeignPorts() removes them all, and
// sim.plugInForeign(index) fires 'connect' for one, as when it is plugged in.
//
// Behaviour notes:
//   - Tables: settings/saved/defaults map 6-character keys to data strings. '.' writes both tables, '!' (or no
//     storage character) only the active one; queries read the saved table with '.', the active one otherwise.
//     PREBK2/SUFBK2 hold the prefix/suffix setup as '<symbology hex><character hex>' entries joined by '/'
//     ('990D' = CR for all symbologies); the write-only trigger mode is kept under the internal key TRIGGER_MODE.
//   - disconnect() = USB unplug (power is lost: the '!' table is reloaded from the saved one at reconnect()),
//     reconnect() = plugged in again as USB Serial. PAP124/PAP131/TRMUSB<other>/a factory DEFALT reply first, then
//     emit 'interface' and disconnect without losing power.
//   - A command with IMGSNP...1T is answered only after pullTrigger(). What is sent meanwhile waits, is answered or is
//     lost (busyWhileArmed); an IMGSHP sent separately waits for that picture. photoTriggerTimeoutMs cancels it (NAK,
//     no image), and so does a new IMGSNP with busyWhileArmed 'answer'.
//   - waitFor() only looks at events from the moment it is called unless { since } is given.
;(function () {
  'use strict'

  const SYN = 0x16
  const CR = 0x0d
  const LF = 0x0a
  const BEL = 0x07
  const ESC = 0x1b
  const STATUS_CHAR = { ack: '\x06', enq: '\x05', nak: '\x15' }
  const QUERY_CHARS = '?^*'
  const MENU_PREFIX = '\x16M\r'

  // ---------------------------------------------------------------------------------------------------------------
  // Settings table, typed from the menu command tables (PDF 262-293) and the pages they point to.
  // Row: [key, factory default on a 1960g, range, flags]
  //   key    TAG(3) + SubTag(3) as printed ('POSTAL' = tag POS + subtag TAL, 'DFM_EN' = DFM + _EN, '128ENA' = 128 + ENA)
  //   range  'a-b' number range | 'a|b' list | pitch1 | pitch2 | presuf | symid | action | info | snap | ship | box |
  //          allOff
  //   flags  sym = symbology enable (ALLENA0 turns it off); listed = action shown in tag queries (the guide's cbr?.
  //          reply ends with DFT); hostAck = only with opts.hostAck (Host ACK is documented for the 1962 cordless)
  const TABLE = [
    // Product defaults (PDF 262, 293)
    ['MNUCDP', null, 'action'], ['MNUCDS', null, 'action'], ['DEFALT', null, 'action'], ['DEFOVR', null, 'action'],
    // Interfaces (PDF 262): everything except USB Serial makes the serial port go away
    ['PAP_AT', null, 'action'], ['PAPLTD', null, 'action'], ['PAP232', null, 'action'], ['PAPSPH', null, 'action'],
    ['PAPSPT', null, 'action'], ['PAP124', null, 'action'], ['PAP125', null, 'action'], ['PAP131', null, 'action'],
    // Trigger modes (PDF 272-274), write-only
    ['PAPHHF', null, 'action'], ['PAPHHS', null, 'action'], ['PAPTPR', null, 'action'], ['PAPSPN', null, 'action'],
    ['PAPSPE', null, 'action'],
    // USB terminal IDs (PDF 150); factory interface = USB PC keyboard (PDF 21)
    ['TRMUSB', '124', '124|125|128|129|130|131|134'],
    ['USBCTS', '0', '0-1'], ['USBACK', '0', '0-1'], ['USBSPD', '0', '0-1'],
    // Host ACK (PDF 91-93, 271)
    ['HSTACK', '0', '0-1', 'hostAck'], ['HSTATO', '10', '1-90', 'hostAck'],
    // Character activation / deactivation (PDF 274); HSTCGD has no default marked in the guide
    ['HSTCEN', '0', '0-1'], ['HSTACH', '12', '0-255'], ['HSTCGD', '0', '0-1'], ['HSTCDT', '30000', '1-300000'],
    ['HSTDEN', '0', '0-1'], ['HSTDCH', '14', '0-255'],
    // Input/output selections (PDF 271-276)
    ['BEPPWR', '1', '0-1'], ['BELBEP', '0', '0-1'], ['BEPTRG', '0', '0-1'], ['BEPBEP', '1', '0-1'],
    ['BEPLVL', '3', '0-3'], ['BEPFQ1', '2700', 'pitch1'], ['BEPFQ2', '250', 'pitch2'], ['BEPBIP', '0', '0-1'],
    ['BEPLED', '1', '0-1'], ['BEPRPT', '1', '1-9'], ['BEPERR', '1', '1-9'], ['BEPSIN', '1', '0-1'], ['BEPISE', '1', '0-1'],
    ['DLYGRD', '0', '0-30000'], ['DLYRRD', '750', '0-30000'], ['DLY2RR', '0', '0|1000|2000|3000|4000'],
    ['DLYCHR', '0', '0-5000'], ['DLYFNC', '0', '0-5000'], ['DLYMSG', '0', '0-5000'], ['DLYADD', '120', '0-500'],
    ['TRGTGM', '0', '0|1|3'], ['TRGTPC', '2', '2-4'], ['TRGTTI', '400', '50-2000'], ['TRGTGT', '5', '0-65'],
    ['TRGSTO', '30000', '0-300000'], ['TRGCAM', '0', '0-1'], ['TRGPCK', '1', '0-1'], ['TRGSSW', '1', '0-1'],
    ['TRGPTO', '5000', '0-300000'],
    ['AOSRNG', '1', '1|2'], ['AOSCGD', '0', '0-1'],
    ['PDCLED', '1', '0-1'], ['PDCWIN', '0', '0-1'], ['PDCLFT', '40', '0-100'], ['PDCRGT', '60', '0-100'],
    ['PDCTOP', '40', '0-100'], ['PDCBOT', '60', '0-100'],
    ['DECWIN', '0', '0-1'], ['DECLFT', '40', '0-100'], ['DECRGT', '60', '0-100'], ['DECTOP', '40', '0-100'],
    ['DECBOT', '60', '0-100'], ['DECLDI', '0', '0-1'], ['DECBND', '0', '0-1'],
    ['SCNLED', '1', '0-1'], ['SCNDLY', '0', '0-4000'], ['SCNAIM', '2', '0|2'],
    // Data edit and data formatter (PDF 277-278)
    ['VSUFCR', null, 'action'],
    ['PREBK2', '', 'presuf'], ['PRECL2', null, 'symid'], ['PRECA2', null, 'action'],
    ['SUFBK2', '', 'presuf'], ['SUFCL2', null, 'symid'], ['SUFCA2', null, 'action'],
    ['RMVFNC', '0', '0-1'],
    ['DFMDF3', null, 'action'], ['DFMCA3', null, 'action'], ['DFM_EN', '1', '0-4'], ['DFMDEC', '0', '0-1'],
    // Symbologies (PDF 279-290)
    ['ALLENA', null, 'allOff'],
    ['CBRENA', '1', '0-1', 'sym'], ['CBRSSX', '0', '0-1'], ['CBRCK2', '0', '0-2'], ['CBRCCT', '0', '0-2'],
    ['CBRMIN', '4', '2-60'], ['CBRMAX', '60', '2-60'], ['CBRDFT', null, 'action', 'listed'],
    ['C39ENA', '1', '0-1', 'sym'], ['C39SSX', '0', '0-1'], ['C39CK2', '0', '0-2'], ['C39MIN', '0', '0-48'],
    ['C39MAX', '48', '0-48'], ['C39APP', '0', '0-1'], ['C39B32', '0', '0-1'], ['C39ASC', '0', '0-1'],
    ['C39SCC', '1', '0-1'], ['C39DFT', null, 'action', 'listed'],
    ['I25ENA', '1', '0-1', 'sym'], ['I25CK2', '0', '0-2'], ['I25MIN', '6', '2-80'], ['I25MAX', '80', '2-80'],
    ['I25PAY', '0', '0-1'], ['I25DFT', null, 'action', 'listed'],
    ['128ENA', '1', '0-1', 'sym'], ['128VOT', '0', '0-10'], ['128MIN', '0', '0-80'], ['128MAX', '80', '0-80'],
    ['128APP', '0', '0-1'], ['128DFT', null, 'action', 'listed'], ['ISBENA', '0', '0-1'],
    ['GS1ENA', '1', '0-1', 'sym'], ['GS1MIN', '1', '1-80'], ['GS1MAX', '80', '0-80'], ['GS1DLE', '0', '0-1'],
    ['GS1DFT', null, 'action', 'listed'],
    ['UPBENA', '1', '0-1', 'sym'],
    ['UPACKX', '1', '0-1'], ['UPANSX', '1', '0-1'], ['UPAAD2', '0', '0-1'], ['UPAAD5', '0', '0-1'],
    ['UPAARQ', '0', '0-1'], ['UPAADS', '1', '0-1'], ['UPAENA', '1', '0-1'], ['UPADFT', null, 'action', 'listed'],
    ['E13ENA', '1', '0-1', 'sym'], ['E13CKX', '1', '0-1'], ['E13AD2', '0', '0-1'], ['E13AD5', '0', '0-1'],
    ['E13ARQ', '0', '0-1'], ['E13ADS', '1', '0-1'], ['E13ISB', '0', '0-1'], ['E13DFT', null, 'action', 'listed'],
    ['EA8ENA', '1', '0-1', 'sym'], ['EA8CKX', '1', '0-1'], ['EA8AD2', '0', '0-1'], ['EA8AD5', '0', '0-1'],
    ['EA8ARQ', '0', '0-1'], ['EA8ADS', '1', '0-1'], ['EA8DFT', null, 'action', 'listed'],
    ['RSSENA', '1', '0-1', 'sym'], ['RSSDFT', null, 'action', 'listed'],
    ['RSLENA', '1', '0-1', 'sym'], ['RSLDFT', null, 'action', 'listed'],
    ['RSEENA', '1', '0-1', 'sym'], ['RSEMIN', '4', '4-74'], ['RSEMAX', '74', '4-74'], ['RSEDFT', null, 'action', 'listed'],
    ['PDFENA', '1', '0-1', 'sym'], ['PDFMIN', '1', '1-2750'], ['PDFMAX', '2750', '1-2750'], ['PDFMAC', '1', '0-1'],
    ['PDFDMI', '0', '0-1'], ['PDFDFT', null, 'action', 'listed'],
    ['MPDENA', '0', '0-1', 'sym'], ['MPDMIN', '1', '1-366'], ['MPDMAX', '366', '1-366'], ['MPDDFT', null, 'action', 'listed'],
    ['COMENA', '0', '0-1', 'sym'], ['COMUPC', '0', '0-1'], ['COMMIN', '1', '1-2435'], ['COMMAX', '2435', '1-2435'],
    ['QRCENA', '1', '0-1', 'sym'], ['QRCMIN', '1', '1-7089'], ['QRCMAX', '7089', '1-7089'], ['QRCAPP', '1', '0-3'],
    ['QRCWEB', '1', '0-1'], ['QRCDFT', null, 'action', 'listed'],
    ['DOTENA', '0', '0-1', 'sym'], ['DOTEXS', '0', '0-1'], ['DOTMIN', '1', '1-2400'], ['DOTMAX', '2400', '1-2400'],
    ['DOTDFT', null, 'action', 'listed'],
    ['IDMENA', '1', '0-1', 'sym'], ['IDMMIN', '1', '1-3116'], ['IDMMAX', '3116', '1-3116'], ['IDMDFT', null, 'action', 'listed'],
    ['DPMENA', '0', '0-2', 'sym'],
    ['MAXENA', '0', '0-1', 'sym'], ['MAXMIN', '1', '1-150'], ['MAXMAX', '150', '1-150'], ['MAXDFT', null, 'action', 'listed'],
    ['AZTENA', '1', '0-1', 'sym'], ['AZTMIN', '1', '1-3832'], ['AZTMAX', '3832', '1-3832'], ['AZTAPP', '1', '0-1'],
    ['AZTDFT', null, 'action', 'listed'],
    ['HX_ENA', '0', '0-1', 'sym'], ['HX_MIN', '1', '1-7833'], ['HX_MAX', '7833', '1-7833'], ['HX_DFT', null, 'action', 'listed'],
    ['POSTAL', '0', '0-30', 'sym'], ['PLNCKX', '0', '0-1'], ['NETCKX', '0', '0-1'], ['AUSINT', '0', '0-3'],
    // Imaging commands and imaging defaults (PDF 233-252, 290-292)
    ['IMGSNP', null, 'snap'], ['IMGSHP', null, 'ship'], ['IMGBOX', null, 'box'],
    ['IMGINF', '0', '0-1'], ['IMGCOR', '0', '0-1'], ['IMGBPP', '8', '1|8'], ['IMGEDG', '0', '0-23'],
    ['IMGFMT', '6', '0|1|2|3|4|5|6|8'], ['IMGHIS', '0', '0-1'], ['IMGFSP', '0', '0-1'], ['IMGROT', '0', '0-3'],
    ['IMGJQF', '50', '0-100'], ['IMGGAM', '0', '0-1000'], ['IMGWNL', '0', '0-843'], ['IMGWNR', '843', '0-843'],
    ['IMGWNT', '0', '0-639'], ['IMGWNB', '639', '0-639'], ['IMGMAR', '0', '0-238'], ['IMGXFR', '2', '0|2|3|4'],
    ['IMGSUB', '1', '1-3'], ['IMGUSH', '0', '0-255'], ['IMGHST', '0', '0-1'], ['IMGVGA', '0', '0-1'],
    ['IMGDFT', null, 'action', 'listed'],
    ['SNPSTY', '1', '0-2'], ['SNPBEP', '0', '0-1'], ['SNPTRG', '0', '0-1'], ['SNPLED', '0', '0-1'],
    ['SNPEXP', '7874', '1-7874'], ['SNPGAN', '1', '1|2|4|8'], ['SNPWHT', '125', '0-255'], ['SNPDEL', '25', '0-255'],
    ['SNPTRY', '6', '0-10'], ['SNPPCT', '50', '1-99'],
    // Utilities (PDF 253-256, 292-293)
    ['REVINF', null, 'info'], ['TSTMNU', '0', '0-1'], ['PLGDCE', '1', '0-1'], ['PLGFOE', '1', '0-1'], ['PLGINF', null, 'info'],
  ]

  // IMGSNP / IMGSHP / IMGBOX modifiers: value + letter (PDF 234-251). The same letter means different things in
  // IMGSNP and IMGSHP (L, T, P, E, W, D, U, B), so each command has its own table.
  const SNAP_MODS = { P: '0-2', T: '0-1', L: '0-1', B: '0-1', E: '1-7874', G: '1|2|4|8', W: '0-255', D: '0-255', U: '0-10', '%': '1-99' }
  const SHIP_MODS = {
    A: '0-1', C: '0-1', D: '1|8', E: '0-24', F: '0|1|2|3|4|5|6|8|15', H: '0-1', IX: '0-1', IY: '0-1', IF: '0-1',
    IR: '0-3', J: '0-100', K: '0-1000', L: '0-843', R: '0-843', T: '0-639', B: '0-639', M: '0-238', P: '0|2|3|4',
    S: '1-3', U: '0-255', V: '0-1', W: '0-1',
  }
  const BOX_MODS = {
    A: '0-9999', B: '0-9999', D: '1|8', F: '0|1|2|3|4|5|6|7|8', H: '1-9999', K: '0-255', R: '0-99999', S: '0-9999',
    W: '1-9999', X: '-9999-9999', Y: '-9999-9999',
  }

  const TRIGGER_MODES = { PAPHHF: 'Manual trigger - normal', PAPHHS: 'Manual trigger - enhanced', PAPTPR: 'Presentation',
    PAPSPN: 'Streaming presentation - normal', PAPSPE: 'Streaming presentation - enhanced' }
  const INTERFACES = { PAP124: '124', PAP125: '125', PAP131: '131', PAPSPH: '128', PAPSPT: '129', PAP232: '000', PAP_AT: '002', PAPLTD: '002' }
  const TERMINALS = { '124': 'USB keyboard (PC)', '125': 'USB keyboard (Mac)', '128': 'USB IBM SurePos handheld',
    '129': 'USB IBM SurePos tabletop', '130': 'USB Serial', '131': 'USB HID POS', '134': 'USB keyboard (Japanese)',
    '000': 'RS232 serial port', '002': 'Keyboard wedge' }

  // AIM IDs and Honeywell Code IDs from the symbology charts (PDF 313-315)
  const SYMBOLOGIES = {
    code128: { aim: ']C0', id: 'j', hex: '6A', enable: '128ENA' },
    'gs1-128': { aim: ']C1', id: 'I', hex: '49', enable: 'GS1ENA' },
    code39: { aim: ']A0', id: 'b', hex: '62', enable: 'C39ENA' },
    codabar: { aim: ']F0', id: 'a', hex: '61', enable: 'CBRENA' },
    i25: { aim: ']I0', id: 'e', hex: '65', enable: 'I25ENA' },
    ean13: { aim: ']E0', id: 'd', hex: '64', enable: 'E13ENA' },
    ean8: { aim: ']E4', id: 'D', hex: '44', enable: 'EA8ENA' },
    upca: { aim: ']E0', id: 'c', hex: '63', enable: 'UPBENA' },
    databar: { aim: ']e0', id: 'y', hex: '79', enable: 'RSSENA' },
    composite: { aim: ']e1', id: 'y', hex: '79', enable: 'COMENA' },
    qr: { aim: ']Q1', id: 's', hex: '73', enable: 'QRCENA' },
    datamatrix: { aim: ']d1', id: 'w', hex: '77', enable: 'IDMENA' },
    'gs1-datamatrix': { aim: ']d2', id: 'w', hex: '77', enable: 'IDMENA' },
    dpm: { aim: ']d1', id: 'w', hex: '77', enable: 'DPMENA' },
    pdf417: { aim: ']L0', id: 'r', hex: '72', enable: 'PDFENA' },
    micropdf417: { aim: ']L0', id: 'R', hex: '52', enable: 'MPDENA' },
    aztec: { aim: ']z0', id: 'z', hex: '7A', enable: 'AZTENA' },
    maxicode: { aim: ']U0', id: 'x', hex: '78', enable: 'MAXENA' },
    dotcode: { aim: ']J0', id: '.', hex: '2E', enable: 'DOTENA' },
    hanxin: { aim: ']h0', id: 'H', hex: '48', enable: 'HX_ENA' },
    'postal-imb': { aim: ']X0', id: 'M', hex: '4D', enable: 'POSTAL' },
  }

  const SIM_DEFAULTS = {
    echoPrefix: false, trailer: '', echoStorage: true, itemSeparator: '', chunkSize: 0, chunkGapMs: 0, imageStall: null,
    latencyMs: 3, replyLatencyMs: null, customPitch: true, hostAck: false, belBeep: true, belWithGoodReadOff: true, suffix: '\r',
    imageFraming: 'raw', menuSoundOnCommand: false, bareCommands: true, respond: true, commandIdleMs: 50,
    triggerScanDelayMs: 50, captureMs: 20, photoTriggerTimeoutMs: 0, inStand: false, interfaceSwitchDelayMs: 20,
    busyWhileArmed: 'queue', infoOrder: 'text-first',
    usbVendorId: 0x0c2e, usbProductId: 0x0b61,
    identity: { productName: 'Xenon Ultra 1960g', serial: '24123B4567', firmware: 'BF000123BAA' },
    plugins: [], infoLineEnd: '\r\n', infoPrefixPosition: 'before-text', encoding: 'utf-8', defaultSymbology: 'code128',
    defaults: null, initial: null, customDefaults: null, storage: null, persistKey: 'qims.honeywellSim', timers: null,
    maxEvents: 2000, maxLog: 2000, granted: false, requireUserGesture: false, requestPortCancel: false,
    inputSignals: { dataCarrierDetect: true, clearToSend: true, ringIndicator: false, dataSetReady: true },
    signalsAfterOpen: { dataTerminalReady: true, requestToSend: true }, requireDtr: false, newPortOnReconnect: false,
    extraPorts: [], pickPort: 'scanner', maxBufferSize: 0, openError: '',
  }

  const ENTRIES = TABLE.map(([key, def, range, flags]) => ({
    key, tag: key.slice(0, 3), sub: key.slice(3), def, range, kind: kindOf(range), flags: (flags || '').split(' ').filter(Boolean),
  }))
  const BY_KEY = new Map(ENTRIES.map((e) => [e.key, e]))
  const TAG_ORDER = []
  const BY_TAG = new Map()
  for (const e of ENTRIES) {
    if (!BY_TAG.has(e.tag)) { BY_TAG.set(e.tag, []); TAG_ORDER.push(e.tag) }
    BY_TAG.get(e.tag).push(e)
  }
  // like the guide's cbr?. reply, the DFT entry of a tag comes last
  for (const list of BY_TAG.values()) list.sort((a, b) => (a.sub === 'DFT') - (b.sub === 'DFT'))
  const STORED = new Set(['range', 'list', 'pitch1', 'pitch2', 'presuf'])
  const PITCH = { pitch1: [400, 9000, ['1600', '2700', '4200']], pitch2: [200, 9000, ['250', '3250', '4200']] }

  function kindOf(range) {
    if (/^\d+-\d+$/.test(range)) return 'range'
    if (/^\d+(\|\d+)*$/.test(range)) return 'list'
    return range
  }

  // Greyscale baseline JPEGs (mode 'L', 1 component, SOF0) made with Pillow from basePixel() below: keep every
  // step-th pixel starting at 0 (IMGSHP 1S/2S/3S), turn by 90 degrees to the right for key '<step>-1' (1ir/3ir),
  // save with quality=50, optimize=True. Key = '<step>-<0|1>'. If basePixel() changes, regenerate them the same way.
  const JPEGS = {
    '1-0': { width: 64, height: 48, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCAAwAEABAREA/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAQFAwH/xABFEAAAAwQGAgsOBQUAAAAAAAAB' +
      'AgQAAwUREhMUFSExMlEGFiIzQUVSVIPR8CQ0NURTYXOBgpOyttLhJjZCofFDRmWS4v/aAAgBAQAAPwCincQpLAkytYlTAQHLsTnF' +
      'yBhmIAE8pjiLa0YHdd5WZLZPKWcOVRylPPzMUYHdd5WZLZPKWcOVRylPPzNskRwpakIqTI0p3J50TVABOQyyEJ5g2t1w/mCX3Jep' +
      'i64fzBL7kvUxdcP5gl9yXqZWJw1C7has5ESYpiuTiBgdFAQGiOOTcLYdrCe9O9Kh1WaWostHHOTSflHt0m+dpMfKPbpN87SZuF26' +
      '8HV1/l3Gr0dQz0t3pz/hmgufbH/lPb5H+uiyaba3dq2o713Fo3zXuc8c9TCna3dqKv713dn3zXussc9bWIv4JW+gP8IsoWw7WE96' +
      'd6VDqs0tRZaOOcmk/KPbpN87SY+Ue3Sb52kzcLt14Orr/LuNXo6hnpbvTn/DVbQsvGosPcvOa4NU9HPPBsXSyJGTPjvIVQeko1bu' +
      '0FGsmOOPBJh6siRUzk7uFU3p6VY7tBQq5DhjwzbeLeCFvoD/AAi2SJKnWwFInVkpuTuHdIsxCcgAQyxzBp12LL0u2p/Dvk6Qcmln' +
      'Onp+f9mLsWXpdtT+HfJ0g5NLOdPT8/7NqmTxNFGypUhaEDJOiWZRlMsxxHdaY9gahZ1l419u7l5tUhqlpZ54ti6RxIqZ8R5Fab09' +
      'GreWcoVchxw4ZsPUcSMmckdxWg9JSrHlnKNZMcMOCTbxbwQt9Af4RZE8QurYq4W1VbVuHW4pUZzohnIdbSXezmnxdLp/+Wad7Laf' +
      'iUul+zNO9kFPxWXSfZmncUp/0Ze19madqKf6JetmnbunwyZONEq4WuLOcnB/hFoz0yGI7F3SA8STODHcugEROURKIURlKYapNHd7' +
      'G4eT+4Eo+ov1s07g8PJx4lH1l+pmnaOHk44Sj7RfqZp3d5ONUo+2XrZp2sh5OMUo9KXrZp3GIeTx5KPTF62UjEVQv4csAixMJjuT' +
      'gBQelERGiIN//9k=' },
    '1-1': { width: 48, height: 64, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCABAADABAREA/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAQFAwIB/8QAPxAAAAMFBQMFDgYDAAAAAAAA' +
      'AQIEAAMFERITFBUhMTJRYRYiU7LwBiQzNDVBUlRzg5O2wtEmNmOhwfFlgpL/2gAIAQEAAD8AaK9gcOhaA8RcpyGfOSiBhT1CYQKE' +
      'xyAd7Mw00BitpcU6V7ZSr72plOctQDcLMq0cKRJDqlKNKRySVRrABlMZaAE9RbGmB4XiV2S3TpLuHpU6SnrwYpgeF4ldkt06S7h6' +
      'VOkp68GyUOIUqgSlWjSphILl4JDg5AozABCekwzBoHdQ7rhED4OB6pGb7gXdF/42f1M9FL9iD3FPy7labO4JbPP25f0ynyj2954T' +
      'tJj5R7e88J2k1Y1x5MKML8UsHtntbjT2s9ZtFjbuuEQbg4+kjN9xzui+caPqbSKX7EHuKfl3K02dwS2efty/plPlHt7zwnaTHyj2' +
      '954TtJqxrjyYUYX4pYPbPa3GntZ6zaetd1wiFcHAdUrN9zjui88af5bxSnia2NmSqy1wM8qizKE5FmGYc7bDsDZYYsxTDbH8O9HU' +
      'Ho1azr2+P7MYYsxTDbH8O9HUHo1azr2+P7NRWpU6KAq06QlDkjh5SWYjKYCI656iydnXCIbwcF6pWbhLui14y/ltVN8xFHYeK8+8' +
      'abubrnruYTXzEVlv4rzLvpu52meu9lJRnk7/AJT/AE9P/nZZyLeSFvsD9UWwRO64Qg4OCdUGbTO6KuMmUWu3JozDDvH9D0lrZu6B' +
      'G0mXPPzSYRO3JYzEzu39b09laO6BCzkXLPzzadd0XIywv/evrNiPST2ddcmsRbyQt9gfqi3cFd1whHwcO+qDNvHdEuLSlrxyWMww' +
      'jxxW9Pa2bysQs5Fzy882ETxyaMxMjtxQ9JZWjysRtJlyy80mnXhFyMt7h3r6tbD0ktrXXNrEW8kLfYH6osvCYsjcQtIQVyYhgckA' +
      'xReFmAgUMmaPGELyVUQSjL9Uv3bnFYf6+l+MX7sYrD/X0vxi/djFYf6+l+MX7srE4kheQtWQi1MYxnJwAoPSiIjSOWrf/9k=' },
    '2-0': { width: 32, height: 24, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCAAYACABAREA/8QAGAAAAwEBAAAAAAAAAAAAAAAAAwQFAAb/xAAxEAABAgMFBQUJAAAAAAAAAAAC' +
      'AQMEESEABRITFCIxMkFRFRYzUsEjJDRTYWNkwsP/2gAIAQEAAD8AKAQ7EJCe5wDmZCAtWkVwDVPEc6NJzLfOxIYoU4loDuuFMCFA' +
      'IWodFNTn4op8joVmSbu9CJNHdNCcSrgouyk67O/qnJK1saFhLviCNNFdy4RBfZYTXaSddlJJ0XmlaWQKHeOAu0wZEgKHabEmxVTU' +
      '1Sgu/Y8yW0Ow83ENGbUSIC+jZE0KoaHPhH8XolqhanEUtbLE5KWTKUtmX06c58VLGhc3EebqJYQlm5cpyrLDz6zpPdS3PPd4Mi7+' +
      'yfhtG3i8PilXirulZmH7xUzv5+lqkPraZ36+ln9nKTzzt//Z' },
    '2-1': { width: 24, height: 32, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCAAgABgBAREA/8QAGAAAAwEBAAAAAAAAAAAAAAAAAgMEBQD/xAAwEAABAgQDBQYHAQAAAAAAAAAC' +
      'AQMEERIxABMhBRQiQVEVJTNSYvAWJCYyU2FjZP/aAAgBAQAAPwAs1r4t7L7M2fu3myEr8Oq9r/rD4koUIl0A2XCgAioCLsOiGhz8' +
      'Uk/B1LCzCHfhIv5OAby4Q10aRHDNE8Rvq0vIrzw7d/rDOl7y5YGIYeciHTBqJICfVsSdFVNTn9pf5eqY4Yd4IDaRmyIgMO62ROCq' +
      'Ghomotfw8qY1t37yzpe6ZYGot8lUct6lLPSUsm1PT03nxWxI6RLsiKqI17uFeJ9HNaT105+qy8rY3OCiy14k3Ys/MrCWdmSy0nKi' +
      'mU+vOd5aWxJGQxQ+yIuowKUFl8LaBqIlrpyWdrJyvj//2Q==' },
    '3-0': { width: 22, height: 16, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCAAQABYBAREA/8QAFwABAAMAAAAAAAAAAAAAAAAABQIDBP/EACYQAAICAgAFBAMBAAAAAAAAAAEC' +
      'AxEEIQASIjFBBQYTUSQyYbH/2gAIAQEAAD8AjHHDhY+PkZONjNA0MclSwIAQECt1KGY9TqSSLugAQSQlBj4fwY4fEwzIbSQtCgJZ' +
      'ZFQ6sUdnQsWdE65ivcMOOPRo5YoMZH+ZBzQxqujHzV0k+T9/XfRNkWXIiwRJ6HPJUEX5ULMhfoXdqO42t32sdiRwziSM6opwp4FT' +
      '9V52AAsGq1rVV4Gu2uMPvKFIfRIORmNzrYZyxFIR5P8AP9Pnj//Z' },
    '3-1': { width: 16, height: 22, b64:
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19i' +
      'Z2hnPk1xeXBkeFxlZ2P/wAALCAAWABABAREA/8QAFwAAAwEAAAAAAAAAAAAAAAAAAQMEBf/EACoQAAICAQIEAwkAAAAAAAAAAAEC' +
      'AxEEEiEABSJBFDFCBhMVJDJRYdHw/9oACAEBAAA/ABhxK8vOElx8ZvdzCLG+Xj6CzMorbc/TV7fcgWeBJHDm4+RkY2NjLAsMklRQ' +
      'IQAUKr1MFYdSMQQLuwQAATtRYio+YXj1rNKupd6ILb3QNjfceR77XxPkwxfD8pzjVJ4aQiSQyOwOgd3Xz6iLu6UDtSpn9ruWTRqv' +
      'h8paZWJ0IbIIPc/j9cQTc+5acOaKGPJ1vC0SkxRqN1VfTR9I/gAP/9k=' },
  }

  // ---------------------------------------------------------------------------------------------------------------
  // byte helpers
  const CP1252_HIGH = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f' +
    '\u0090‘’“”•–—˜™š›œ\u009džŸ'
  const CONTROL_NAMES = { 0x00: 'NUL', 0x02: 'STX', 0x03: 'ETX', 0x04: 'EOT', 0x05: 'ENQ', 0x06: 'ACK', 0x07: 'BEL', 0x09: 'TAB',
    0x0a: 'LF', 0x0d: 'CR', 0x15: 'NAK', 0x16: 'SYN', 0x1b: 'ESC', 0x1c: 'FS', 0x1d: 'GS', 0x1e: 'RS', 0x1f: 'US' }

  function latin1(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : toBytes(bytes)
    let s = ''
    for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode.apply(null, b.subarray(i, i + 4096))
    return s
  }
  function latin1Bytes(s) {
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
    return out
  }
  function toBytes(x) {
    if (x instanceof Uint8Array) return x
    if (typeof x === 'string') return latin1Bytes(x)
    if (x instanceof ArrayBuffer) return new Uint8Array(x)
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength)
    if (Array.isArray(x)) return Uint8Array.from(x)
    throw new TypeError('expected bytes (Uint8Array, ArrayBuffer, array of numbers or a latin1 string)')
  }
  function concatBytes(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let off = 0
    for (const p of parts) { out.set(p, off); off += p.length }
    return out
  }
  function encodeText(s, encoding) {
    const enc = String(encoding || 'utf-8').toLowerCase()
    if (enc === 'utf-8' || enc === 'utf8') return new TextEncoder().encode(s)
    const out = []
    for (const ch of s) {
      const c = ch.codePointAt(0)
      if (c < 0x80 || (c >= 0xa0 && c <= 0xff)) out.push(c)
      else if (enc !== 'latin1' && enc !== 'iso-8859-1' && CP1252_HIGH.includes(ch)) out.push(0x80 + CP1252_HIGH.indexOf(ch))
      else if (c <= 0xff) out.push(c)
      else out.push(0x3f)
    }
    return Uint8Array.from(out)
  }
  function visible(x) {
    const b = typeof x === 'string' ? latin1Bytes(x) : toBytes(x)
    let s = ''
    for (const c of b) {
      if (c >= 0x20 && c < 0x7f) s += String.fromCharCode(c)
      else s += '⟨' + (CONTROL_NAMES[c] || '0x' + c.toString(16).toUpperCase().padStart(2, '0')) + '⟩'
    }
    return s
  }
  function b64Bytes(b64) {
    const bin = atob(b64)
    return latin1Bytes(bin)
  }
  function hex2(n) { return (n & 0xff).toString(16).toUpperCase().padStart(2, '0') }
  function specOk(spec, n) {
    if (spec.includes('|')) return spec.split('|').map(Number).includes(n)
    const m = /^(-?\d+)-(-?\d+)$/.exec(spec)
    return !!m && n >= Number(m[1]) && n <= Number(m[2])
  }
  function reportError(err) { globalThis.setTimeout(() => { throw err }, 0) }

  // ---------------------------------------------------------------------------------------------------------------
  // images. The simulated "image in memory" is 64 x 48 greyscale; JPEG output uses the embedded Pillow-made files,
  // the other formats are rendered from the same picture.
  const W0 = 64
  const H0 = 48
  const TEXT_ROWS = [8, 9, 14, 15, 20, 21, 26, 27]
  function basePixel(x, y) {
    if (x === 0 || x === W0 - 1 || y === 0 || y === H0 - 1) return 40
    if (x >= 6 && x < 30 && y >= 6 && y < 30) return (((x - 6) >> 2) + ((y - 6) >> 2)) % 2 === 0 ? 20 : 235
    if (x >= 34 && x < 58 && TEXT_ROWS.includes(y)) return (x - 34) % 6 < 4 ? 30 : 220
    if (y >= 36 && y < 44 && x >= 6 && x < 58) return (x - 6) * 5
    return 215
  }
  function rotate(px, rot) {
    const { w, h, data } = px
    if (!rot) return px
    if (rot === 2) {
      const out = new Uint8Array(w * h)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = data[(h - 1 - y) * w + (w - 1 - x)]
      return { w, h, data: out }
    }
    const out = new Uint8Array(w * h)
    for (let ny = 0; ny < w; ny++) {
      for (let nx = 0; nx < h; nx++) {
        // 1 = 90 degrees right (clockwise), 3 = 90 degrees left
        out[ny * h + nx] = rot === 1 ? data[(h - 1 - nx) * w + ny] : data[nx * w + (w - 1 - ny)]
      }
    }
    return { w: h, h: w, data: out }
  }
  function makeBmp(px, depth) {
    const { w, h, data } = px
    const rowBytes = depth === 1 ? ((w + 31) >> 5) << 2 : (w + 3) & ~3
    const colors = depth === 1 ? 2 : 256
    const offset = 14 + 40 + colors * 4
    const out = new Uint8Array(offset + rowBytes * h)
    const dv = new DataView(out.buffer)
    out[0] = 0x42
    out[1] = 0x4d
    dv.setUint32(2, out.length, true)
    dv.setUint32(10, offset, true)
    dv.setUint32(14, 40, true)
    dv.setInt32(18, w, true)
    dv.setInt32(22, h, true)
    dv.setUint16(26, 1, true)
    dv.setUint16(28, depth, true)
    dv.setUint32(34, rowBytes * h, true)
    dv.setInt32(38, 2835, true)
    dv.setInt32(42, 2835, true)
    dv.setUint32(46, colors, true)
    for (let i = 0; i < colors; i++) {
      const v = depth === 1 ? i * 255 : i
      out.set([v, v, v, 0], 54 + i * 4)
    }
    for (let y = 0; y < h; y++) {
      const row = offset + (h - 1 - y) * rowBytes // bottom-up rows
      for (let x = 0; x < w; x++) {
        const v = data[y * w + x]
        if (depth === 1) { if (v >= 128) out[row + (x >> 3)] |= 0x80 >> (x & 7) } else out[row + x] = v
      }
    }
    return out
  }
  function pack1(px) {
    const { w, h, data } = px
    const rowBytes = (w + 7) >> 3
    const out = new Uint8Array(rowBytes * h)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[y * w + x] >= 128) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7)
    return out
  }
  function makeTiff(px, bits) {
    const { w, h } = px
    const pixels = bits === 1 ? pack1(px) : px.data
    const tags = [[256, 3, w], [257, 3, h], [258, 3, bits], [259, 3, 1], [262, 3, 1], [273, 4, 0], [277, 3, 1],
      [278, 3, h], [279, 4, pixels.length], [282, 5, 0], [283, 5, 0], [296, 3, 2]]
    const ifd = 8
    const res = ifd + 2 + tags.length * 12 + 4
    const dataOff = res + 16
    const out = new Uint8Array(dataOff + pixels.length)
    const dv = new DataView(out.buffer)
    out.set([0x49, 0x49, 0x2a, 0x00])
    dv.setUint32(4, ifd, true)
    dv.setUint16(ifd, tags.length, true)
    tags.forEach(([tag, type, value], i) => {
      const at = ifd + 2 + i * 12
      if (tag === 273) value = dataOff
      if (tag === 282) value = res
      if (tag === 283) value = res + 8
      dv.setUint16(at, tag, true)
      dv.setUint16(at + 2, type, true)
      dv.setUint32(at + 4, 1, true)
      if (type === 3) dv.setUint16(at + 8, value, true)
      else dv.setUint32(at + 8, value, true)
    })
    dv.setUint32(res, 72, true)
    dv.setUint32(res + 4, 1, true)
    dv.setUint32(res + 8, 72, true)
    dv.setUint32(res + 12, 1, true)
    out.set(pixels, dataOff)
    return out
  }
  const jpegCache = {}
  function jpegVariant(step, rot) {
    const key = step + '-' + (rot % 2)
    const v = JPEGS[key] || JPEGS['1-0']
    if (!jpegCache[key]) jpegCache[key] = b64Bytes(v.b64)
    return { bytes: jpegCache[key].slice(), width: v.width, height: v.height }
  }

  // ---------------------------------------------------------------------------------------------------------------
  function createScanner(userOpts) {
    const given = userOpts || {}
    const opts = Object.assign({}, SIM_DEFAULTS, given)
    opts.identity = Object.assign({}, SIM_DEFAULTS.identity, given.identity || {})
    const T = {
      set: (given.timers && given.timers.setTimeout) || ((fn, ms) => globalThis.setTimeout(fn, ms)),
      clear: (given.timers && given.timers.clearTimeout) || ((h) => globalThis.clearTimeout(h)),
      now: (given.timers && given.timers.now) || (() => Date.now()),
    }

    const defaults = new Map()
    const settings = new Map()
    const saved = new Map()
    const events = []
    const txLog = []
    const rxLog = []
    const commands = []
    const dataListeners = new Set()
    const eventListeners = new Set()
    const triggerQueue = []
    const outQueue = []
    const live = new Set()
    const hooks = { attach: null, detach: null, uninstall: null }
    const trig = { active: false, scanTimer: null, timeoutTimer: null }
    let customDefaults = null
    let customDraft = null
    let attached = true
    let poweredOff = false
    let granted = !!opts.granted
    let destroyed = false
    let restoring = false
    let inbuf = []
    let inputTimer = null
    let deliveryTimer = null
    let lastDue = 0
    let pendingCapture = null
    let lastImage = { source: 'power-up', at: 0 }
    let hostAckTimer = null
    let switching = false

    function later(fn, ms, unref) {
      const h = T.set(() => { live.delete(h); if (!destroyed) fn() }, Math.max(0, ms || 0))
      live.add(h)
      if (unref && h && typeof h.unref === 'function') h.unref()
      return h
    }
    function cancel(h) {
      if (h == null) return
      T.clear(h)
      live.delete(h)
    }

    // ---- tables
    function entryFor(key) {
      const e = BY_KEY.get(key)
      if (!e || (e.flags.includes('hostAck') && !opts.hostAck)) return null
      return e
    }
    function available(e) { return !e.flags.includes('hostAck') || opts.hostAck }
    function listedEntries(tag) {
      const all = (BY_TAG.get(tag) || []).filter(available)
      if (!all.length) return null
      return all.filter((e) => STORED.has(e.kind) || e.flags.includes('listed'))
    }
    function presufFromText(s) {
      if (!s) return ''
      let hex = '99'
      for (const ch of String(s)) hex += hex2(ch.charCodeAt(0))
      return hex
    }
    function fill(map, from) {
      const copy = [...from]
      map.clear()
      for (const [k, v] of copy) map.set(k, v)
    }
    function upperKeys(obj) {
      return Object.entries(obj || {}).map(([k, v]) => [k.toUpperCase(), String(v)])
    }
    function factoryTable() {
      const m = new Map()
      for (const e of ENTRIES) if (e.def !== null) m.set(e.key, e.def)
      m.set('TRIGGER_MODE', 'PAPHHF')
      for (const [k, v] of upperKeys(opts.defaults)) m.set(k, v)
      return m
    }
    function initState() {
      fill(defaults, factoryTable())
      const init = new Map(defaults)
      init.set('TRMUSB', '130')
      init.set('SUFBK2', presufFromText(opts.suffix))
      for (const [k, v] of upperKeys(opts.initial)) init.set(k, v)
      fill(settings, init)
      fill(saved, init)
      customDefaults = opts.customDefaults ? new Map(upperKeys(opts.customDefaults)) : null
      customDraft = null
    }

    // ---- events, logs, persistence
    function ev(type, detail) {
      const e = { type, detail: detail || {}, at: T.now() }
      events.push(e)
      if (events.length > opts.maxEvents) events.splice(0, events.length - opts.maxEvents)
      for (const fn of [...eventListeners]) {
        try { fn(e) } catch (err) { reportError(err) }
      }
      persist()
      return e
    }
    function logBytes(log, bytes, extra) {
      log.push(Object.assign({ at: T.now(), bytes, text: latin1(bytes) }, extra || {}))
      if (log.length > opts.maxLog) log.splice(0, log.length - opts.maxLog)
    }
    function persist() {
      if (!opts.storage || restoring || destroyed) return
      try {
        opts.storage.setItem(opts.persistKey, JSON.stringify({
          v: 1, active: [...settings], saved: [...saved], custom: customDefaults ? [...customDefaults] : null,
          granted, attached, poweredOff, events: events.slice(-500),
        }))
      } catch (err) { /* storage full or blocked: the simulator keeps working without it */ }
    }
    function restore() {
      if (!opts.storage) return false
      let s = null
      try { s = JSON.parse(opts.storage.getItem(opts.persistKey) || 'null') } catch (err) { return false }
      if (!s || s.v !== 1) return false
      restoring = true
      fill(settings, new Map(s.active))
      fill(saved, new Map(s.saved))
      customDefaults = s.custom ? new Map(s.custom) : null
      granted = !!s.granted
      attached = s.attached !== false
      poweredOff = !!s.poweredOff
      events.length = 0
      for (const e of s.events || []) events.push(e)
      restoring = false
      return true
    }

    // ---- device -> host
    function push(item, delay) {
      const due = Math.max(T.now() + Math.max(0, delay || 0), lastDue)
      lastDue = due
      item.due = due
      outQueue.push(item)
      pump()
    }
    function pump() {
      if (deliveryTimer != null || !outQueue.length) return
      deliveryTimer = later(() => {
        deliveryTimer = null
        const t = T.now()
        while (outQueue.length && outQueue[0].due <= t) {
          const it = outQueue.shift()
          if (it.fn) it.fn()
          else deliver(it.bytes)
        }
        pump()
      }, outQueue[0].due - T.now())
    }
    function deliver(bytes) {
      for (const fn of [...dataListeners]) {
        try { fn(bytes.slice()) } catch (err) { reportError(err) }
      }
    }
    function emit(bytes, kind, latency) {
      if (!attached || !bytes.length) return
      logBytes(rxLog, bytes, { kind })
      const size = opts.chunkSize > 0 ? opts.chunkSize : bytes.length
      const lat = latency != null ? latency : opts.latencyMs
      const st = opts.imageStall
      const stallAt = kind === 'image' && st && st.ms > 0 && st.after > 0 && st.after < bytes.length ? st.after : -1
      let i = 0
      const send = (part, delay) => {
        for (let off = 0; off < part.length; off += size, i++) push({ bytes: part.slice(off, off + size) }, delay + i * (opts.chunkGapMs || 0))
      }
      if (stallAt < 0) return send(bytes, lat)
      send(bytes.subarray(0, stallAt), lat)
      push({ fn: () => ev('image-stall', { after: stallAt, ms: st.ms, bytes: bytes.length }) }, 0)
      send(bytes.subarray(stallAt), lat + st.ms)
    }
    function afterOutput(fn) { push({ fn }, 0) }
    function replyLatency() { return opts.replyLatencyMs != null ? opts.replyLatencyMs : opts.latencyMs }

    // ---- host -> device
    function feed(data) {
      const bytes = toBytes(data)
      logBytes(txLog, bytes)
      if (!attached || destroyed || !opts.respond) return
      for (const b of bytes) inbuf.push(b)
      parseInput(false)
    }
    function junk(bytes, reason) { if (bytes.length) ev('junk', { hex: [...bytes].map(hex2).join(' '), reason: reason || 'unknown input' }) }
    function isDigit(b) { return b >= 0x30 && b <= 0x39 }
    function parseInput(idle) {
      cancel(inputTimer)
      inputTimer = null
      if (pendingCapture && opts.busyWhileArmed !== 'answer') {
        // busy with a photo that waits for its trigger: the input waits for it (queue) or is lost (drop)
        if (opts.busyWhileArmed === 'drop') junk(inbuf.splice(0), 'busy with a photo that waits for the trigger')
        return
      }
      while (inbuf.length) {
        const b = inbuf[0]
        if (b === SYN) {
          if (inbuf.length < 3) {
            if (idle) { junk(inbuf.splice(0)); continue }
            break
          }
          if (inbuf[1] === 0x4d && inbuf[2] === CR) { // SYN M CR: menu command (PDF 257)
            const end = findCommandEnd(3, idle)
            if (!end) break
            takeCommand(3, end, true)
            continue
          }
          if (inbuf[1] === 0x54 && inbuf[2] === CR) { inbuf.splice(0, 3); triggerOn(); continue } // SYN T CR (PDF 260)
          if (inbuf[1] === 0x55 && inbuf[2] === CR) { inbuf.splice(0, 3); triggerOff(); continue } // SYN U CR
          junk(inbuf.splice(0, 1))
          continue
        }
        if (b === BEL) { inbuf.shift(); onBel(); continue }
        if (opts.hostAck && (b === ESC || (isDigit(b) && inbuf[1] === ESC))) {
          if (!parseEsc(idle)) break
          continue
        }
        if (b === CR || b === LF || b === 0) { inbuf.shift(); continue }
        if (opts.bareCommands && b > 0x20 && b < 0x7f) {
          // without the SYN M CR prefix only text that ends with a storage character counts as a command
          const end = findCommandEnd(0, idle)
          if (!end) break
          if (end.storage && end.end > 0) takeCommand(0, end, false)
          else junk(inbuf.splice(0, Math.max(1, end.next)))
          continue
        }
        junk(inbuf.splice(0, 1))
      }
      if (inbuf.length) inputTimer = later(() => { inputTimer = null; parseInput(true) }, opts.commandIdleMs)
    }
    function findCommandEnd(start, idle) {
      // a command ends at its storage character; without one, at CR/LF, at the next SYN or BEL, or after silence
      for (let i = start; i < inbuf.length; i++) {
        const b = inbuf[i]
        if (b === 0x2e || b === 0x21) return { end: i, storage: String.fromCharCode(b), next: i + 1 }
        if (b === CR || b === LF) return { end: i, storage: '', next: i + 1 }
        if (b === SYN || b === BEL) return { end: i, storage: '', next: i }
      }
      return idle ? { end: inbuf.length, storage: '', next: inbuf.length } : null
    }
    function takeCommand(start, r, prefix) {
      const body = latin1(Uint8Array.from(inbuf.slice(start, r.end)))
      inbuf.splice(0, r.next)
      runCommand(body, r.storage, { prefix })
    }
    function parseEsc(idle) {
      const lead = isDigit(inbuf[0]) ? 1 : 0
      if (inbuf.length < lead + 3) {
        if (idle) { junk(inbuf.splice(0)); return true }
        return false
      }
      const seq = inbuf.splice(0, lead + 3)
      if (seq[lead + 2] !== 0x2c) { junk(seq); return true }
      onEsc(String.fromCharCode(seq[lead + 1]), lead ? seq[0] - 0x30 : 0)
      return true
    }

    // ---- menu commands (PDF 257-260)
    const SUSPEND = {}
    function splitItems(body) {
      const parts = []
      let cur = ''
      let sep = ''
      for (const ch of body) {
        if (ch === ',' || ch === ';') { parts.push({ sep, raw: cur }); sep = ch; cur = '' } else cur += ch
      }
      parts.push({ sep, raw: cur })
      let tag = null
      for (const it of parts) {
        const up = it.raw.toUpperCase()
        it.up = up
        it.showTag = it.sep !== ','
        let rest = up
        if (it.showTag) {
          if (up && QUERY_CHARS.includes(up[0])) { it.scope = 'all'; it.query = up[0]; tag = null; continue }
          it.tag = up.slice(0, 3)
          rest = up.slice(3)
          tag = it.tag
        } else it.tag = tag
        if (!it.tag || it.tag.length < 3) { it.scope = 'bad'; continue }
        if (rest && QUERY_CHARS.includes(rest[0])) { it.scope = 'tag'; it.query = rest[0]; continue }
        if (rest.length < 3) { it.scope = 'bad'; continue }
        it.sub = rest.slice(0, 3)
        it.data = rest.slice(3)
        if (it.data && QUERY_CHARS.includes(it.data[0])) { it.scope = 'key'; it.query = it.data[0] } else it.scope = 'set'
      }
      return parts
    }
    function runCommand(body, storage, ro) {
      const cmd = {
        at: T.now(), text: body + storage, body, storage, prefix: !!(ro && ro.prefix), silent: !!(ro && ro.silent),
        items: splitItems(body), segments: [], texts: [], images: [], post: [], captureFailed: false,
      }
      cmd.record = { at: cmd.at, text: cmd.text, body, storage, prefix: cmd.prefix, source: cmd.silent ? 'barcode' : 'serial', status: 'pending', items: [] }
      commands.push(cmd.record)
      if (commands.length > opts.maxLog) commands.splice(0, commands.length - opts.maxLog)
      runItems(cmd, 0)
      return cmd
    }
    function runItems(cmd, from) {
      for (let i = from; i < cmd.items.length; i++) {
        const r = processItem(cmd, cmd.items[i], i)
        if (r === SUSPEND) return
        for (const seg of r) cmd.segments.push(seg)
      }
      finishCommand(cmd)
    }
    function tableFor(storage) { return storage === '.' ? saved : settings }
    function processItem(cmd, it, index) {
      const one = (status, text) => [{ sep: it.sep, text: text != null ? text : it.up, status }]
      if (it.scope === 'bad') return one('enq')
      if (it.scope === 'all') return queryAll(cmd, it)
      if (it.scope === 'tag') return queryTag(cmd, it)
      const e = entryFor(it.tag + it.sub)
      if (!e) return one('enq')
      if (it.scope === 'key') return one('ack', (it.showTag ? it.tag : '') + it.sub + queryValue(e, it.query, tableFor(cmd.storage)))
      return applyItem(cmd, it, e, index, one)
    }
    function queryValue(e, q, table) {
      if (!STORED.has(e.kind)) return ''
      if (q === '?') return table.has(e.key) ? table.get(e.key) : ''
      if (q === '^') return defaults.has(e.key) ? defaults.get(e.key) : ''
      if (e.kind === 'range' || e.kind === 'list') return e.range
      if (PITCH[e.kind]) return opts.customPitch ? PITCH[e.kind][0] + '-' + PITCH[e.kind][1] : PITCH[e.kind][2].join('|')
      return ''
    }
    function queryTag(cmd, it) {
      const list = listedEntries(it.tag)
      if (!list) return [{ sep: it.sep, text: it.up, status: 'enq' }]
      if (!list.length) return [{ sep: it.sep, text: it.up, status: 'ack' }]
      const table = tableFor(cmd.storage)
      return list.map((e, i) => ({
        sep: i ? ',' : it.sep, text: (i === 0 && it.showTag ? e.tag : '') + e.sub + queryValue(e, it.query, table), status: 'ack',
      }))
    }
    function queryAll(cmd, it) {
      const table = tableFor(cmd.storage)
      const out = []
      for (const tag of TAG_ORDER) {
        const list = listedEntries(tag)
        if (!list) continue
        list.forEach((e, i) => {
          const sep = !out.length ? it.sep : i ? ',' : ';'
          out.push({ sep, text: (i ? '' : e.tag) + e.sub + queryValue(e, it.query, table), status: 'ack' })
        })
      }
      return out
    }
    function normalize(e, data) {
      if (!/^\d{1,7}$/.test(data)) return null
      const n = parseInt(data, 10)
      const s = String(n)
      if (e.kind === 'range' || e.kind === 'list') return specOk(e.range, n) ? s : null
      const p = PITCH[e.kind]
      if (opts.customPitch) return n >= p[0] && n <= p[1] ? s : null
      return p[2].includes(s) ? s : null
    }
    function write(cmd, key, value) {
      settings.set(key, value)
      if (cmd.storage === '.') saved.set(key, value)
      if (customDraft) customDraft.set(key, value)
    }
    function applyItem(cmd, it, e, index, one) {
      const data = it.data
      switch (e.kind) {
        case 'range': case 'list': case 'pitch1': case 'pitch2': {
          const v = normalize(e, data)
          if (v == null) return one('nak')
          write(cmd, e.key, v)
          if (e.key === 'TRMUSB' && v !== '130') cmd.post.push({ type: 'interface', via: 'TRMUSB' })
          if (e.key === 'HSTACK' && v !== '1') { cancel(hostAckTimer); hostAckTimer = null }
          return one('ack')
        }
        case 'presuf': return one(addPresuf(cmd, e.key, data) ? 'ack' : 'nak')
        case 'symid': {
          if (!/^[0-9A-F]{2}$/.test(data)) return one('nak')
          const key = e.tag + 'BK2'
          const entries = presufEntries(settings.get(key))
          entries.delete(data)
          write(cmd, key, presufValue(entries))
          return one('ack')
        }
        case 'allOff':
          if (data !== '0') return one('nak')
          for (const x of ENTRIES) if (x.flags.includes('sym')) write(cmd, x.key, '0')
          return one('ack')
        case 'info': {
          if (data) return one('nak')
          const text = infoText(e.key)
          cmd.texts.push(text)
          if (!cmd.infoAt) cmd.infoAt = new Map()
          cmd.infoAt.set(cmd.segments.length, text) // the index of this item's echo segment (echo-first replies)
          return one('ack')
        }
        case 'snap': return imgSnap(cmd, it, index, one)
        case 'ship': return imgShip(cmd, it, index, one)
        case 'box': return imgBox(it, one)
        case 'action':
          if (data) return one('nak')
          return one(runAction(cmd, e))
      }
      return one('enq')
    }
    function presufEntries(value) {
      const m = new Map()
      for (const part of String(value || '').split('/')) if (part.length >= 2) m.set(part.slice(0, 2), part.slice(2))
      return m
    }
    function presufValue(m) {
      return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([s, h]) => s + h).join('/')
    }
    function addPresuf(cmd, key, data) {
      // PREBK2 / SUFBK2: symbology hex ID (99 = all, PDF 313-315) + character hex pairs; 5C80 Code ID, 5C81 AIM ID,
      // 5C88 serial number, 5C5C backslash (PDF 142). A symbology entry replaces that symbology's previous one.
      if (!/^[0-9A-F]{4,}$/.test(data) || data.length % 2) return false
      const entries = presufEntries(settings.get(key))
      entries.set(data.slice(0, 2), data.slice(2))
      const value = presufValue(entries)
      if (value.length > 200) return false // "maximum size of a prefix or suffix configuration is 200 characters"
      write(cmd, key, value)
      return true
    }
    function runAction(cmd, e) {
      const k = e.key
      if (k === 'VSUFCR') { write(cmd, 'SUFBK2', '990D'); return 'ack' } // clears all suffixes, then CR (PDF 143)
      if (k === 'SUFCA2') { write(cmd, 'SUFBK2', ''); return 'ack' }
      if (k === 'PRECA2') { write(cmd, 'PREBK2', ''); return 'ack' }
      if (k === 'DEFOVR') { customDefaults = null; ev('reset', { kind: 'remove-custom-defaults' }); return 'ack' }
      if (k === 'DEFALT') { activateDefaults(cmd); return 'ack' }
      if (k === 'MNUCDP') { customDraft = new Map(customDefaults || []); return 'ack' }
      if (k === 'MNUCDS') {
        if (customDraft) customDefaults = customDraft
        customDraft = null
        return 'ack'
      }
      if (TRIGGER_MODES[k]) {
        write(cmd, 'TRIGGER_MODE', k)
        if (!isManual()) stopTriggerSession()
        return 'ack'
      }
      if (INTERFACES[k]) {
        write(cmd, 'TRMUSB', INTERFACES[k])
        cmd.post.push({ type: 'interface', via: k })
        return 'ack'
      }
      if (e.sub === 'DFT') {
        const tags = e.tag === 'IMG' ? ['IMG', 'SNP'] : [e.tag]
        for (const t of tags) for (const x of BY_TAG.get(t) || []) if (STORED.has(x.kind) && defaults.has(x.key)) write(cmd, x.key, defaults.get(x.key))
        ev('reset', { kind: 'tag', tag: e.tag })
      }
      return 'ack' // DFMDF3 / DFMCA3: no data formats are simulated, so there is nothing to clear
    }
    function activateDefaults(cmd) {
      // DEFALT = Activate Custom Defaults; without custom defaults it resets to factory defaults (PDF 261)
      const base = new Map(defaults)
      if (customDefaults) for (const [k, v] of customDefaults) base.set(k, v)
      fill(settings, base)
      if (cmd.storage === '.') fill(saved, base)
      stopTriggerSession()
      ev('reset', { kind: customDefaults ? 'custom' : 'factory', storage: cmd.storage })
      if (settings.get('TRMUSB') !== '130') cmd.post.push({ type: 'interface', via: 'DEFALT' })
    }
    function infoText(key) {
      const nl = opts.infoLineEnd
      if (key === 'PLGINF') return (opts.plugins || []).map((p) => String(p) + nl).join('')
      const id = opts.identity
      if (id.text != null) return String(id.text)
      // The guide does not document the REVINF output (PDF 253); this layout is a stand-in for parser tests.
      return [
        'Product Name: ' + id.productName,
        'Boot Revision: ' + (id.boot || 'BF000045BAB'),
        'Software Part Number: ' + id.firmware,
        'Software Revision: ' + (id.revision || '20240|/tags/' + id.firmware),
        'Serial Number: ' + id.serial,
        'Supported IF: ' + (id.supportedIf || 'Standard'),
        'PCB Assembly ID: ' + (id.pcb || '0'),
      ].map((l) => l + nl).join('')
    }
    function itemsSummary(segments) {
      return segments.length <= 60 ? segments.map((s) => ({ text: s.text, status: s.status })) : undefined
    }
    function overall(segments) {
      const set = new Set(segments.map((s) => s.status))
      return set.size === 1 ? [...set][0] : set.size ? 'mixed' : 'enq'
    }
    function finishCommand(cmd) {
      cmd.status = overall(cmd.segments)
      cmd.record.status = cmd.status
      cmd.record.items = cmd.segments.map((s) => ({ text: s.text, status: s.status }))
      if (!cmd.silent) sendReply(cmd)
      ev('command', {
        text: cmd.text, prefix: cmd.prefix, storage: cmd.storage, status: cmd.status, source: cmd.record.source,
        items: itemsSummary(cmd.segments), itemCount: cmd.segments.length,
      })
      menuSound(cmd)
      for (const p of cmd.post) postAction(p)
      persist()
    }
    function sendReply(cmd) {
      const echoFirst = opts.infoOrder === 'echo-first'
      let body = ''
      cmd.segments.forEach((s, i) => {
        if (i) body += s.sep + (opts.itemSeparator || '')
        const info = echoFirst && cmd.infoAt && cmd.infoAt.has(i) ? cmd.infoAt.get(i) : ''
        body += s.text + info + STATUS_CHAR[s.status] // status directly before each punctuation mark (PDF 259)
      })
      if (cmd.storage && opts.echoStorage) body += cmd.storage
      const prefix = opts.echoPrefix && cmd.prefix ? MENU_PREFIX : ''
      const info = echoFirst ? '' : cmd.texts.join('')
      const head = opts.infoPrefixPosition === 'before-echo' ? info + prefix : prefix + info
      const echo = latin1Bytes(head + body + (opts.trailer || ''))
      const lat = replyLatency()
      if (!cmd.images.length) return emit(echo, 'reply', lat)
      const extra = opts.captureMs || 0
      if (opts.imageFraming === 'raw') {
        emit(echo, 'reply', lat + extra)
        for (const img of cmd.images) emit(img.bytes, 'image', lat)
        return
      }
      for (const img of cmd.images) emit(frameImage(img.bytes), 'image', lat + extra)
      emit(echo, 'reply', lat)
    }
    function frameImage(bytes) {
      if (opts.imageFraming === 'syn-fe-len') return frameSynFe(bytes)
      if (opts.imageFraming === 'syn-fe-packet') return frameSynFe(concatBytes(latin1Bytes('IMGSHP\x1d'), bytes))
      return bytes
    }
    function frameSynFe(bytes) {
      const head = new Uint8Array(7)
      head[0] = SYN
      head[1] = 0xfe
      new DataView(head.buffer).setUint32(2, bytes.length, true)
      head[6] = CR
      return concatBytes(head, bytes)
    }
    function menuSound(cmd) {
      const changes = cmd.items.filter((it) => it.scope === 'set' && !/^(REVINF|PLGINF|IMGSNP|IMGSHP|IMGBOX)$/.test(it.tag + it.sub))
      if (!changes.length) return
      const m = opts.menuSoundOnCommand
      const on = cmd.silent || m === true || m === 'always' || (m === 'saved' && cmd.storage === '.') || (m === 'temporary' && cmd.storage === '!')
      if (on) ev('menu-sound', { ok: cmd.status === 'ack', storage: cmd.storage, source: cmd.record.source })
    }
    function postAction(p) {
      if (p.type !== 'interface' || switching || settings.get('TRMUSB') === '130') return
      switching = true
      const terminal = settings.get('TRMUSB')
      ev('interface', { terminal, name: TERMINALS[terminal] || terminal, via: p.via })
      afterOutput(() => later(() => {
        switching = false
        if (settings.get('TRMUSB') !== '130') disconnect({ powerOff: false, reason: 'interface' })
      }, opts.interfaceSwitchDelayMs))
    }

    // ---- imaging (PDF 233-252)
    function parseMods(data, specs) {
      const mods = {}
      const re = /(-?\d+)(IR|IF|IX|IY|[A-Z%])/y
      let i = 0
      while (i < data.length) {
        re.lastIndex = i
        const m = re.exec(data)
        if (!m) return null
        const spec = specs[m[2]]
        const n = parseInt(m[1], 10)
        if (!spec || !specOk(spec, n)) return null
        mods[m[2]] = n
        i = re.lastIndex
      }
      return mods
    }
    function num(mods, letter, key) { return mods[letter] != null ? mods[letter] : Number(settings.get(key)) }
    function imgSnap(cmd, it, index, one) {
      const mods = parseMods(it.data, SNAP_MODS)
      const refuse = (error) => {
        cmd.captureFailed = true // a chained IMGSHP is refused too instead of shipping an older picture
        ev('photo', { phase: 'error', error, command: it.up })
        return one('nak')
      }
      if (!mods) return refuse('invalid IMGSNP modifier')
      if (opts.inStand && settings.get('TRGSSW') === '1') return refuse('In-Stand Sensor Mode is on (TRGSSW1); it must be off to take images')
      const style = num(mods, 'P', 'SNPSTY')
      // Wait for Trigger only exists in Photo Style; LEDs are not available in Decoding Style (PDF 235)
      const snap = {
        style, waitForTrigger: style === 1 && num(mods, 'T', 'SNPTRG') === 1, lights: style !== 0 && num(mods, 'L', 'SNPLED') === 1,
        beep: num(mods, 'B', 'SNPBEP') === 1, mods,
      }
      if (pendingCapture) completeCapture('replaced')
      if (snap.waitForTrigger) {
        pendingCapture = { snap, waiters: [{ cmd, index, kind: 'snap', it }], timer: null }
        if (opts.photoTriggerTimeoutMs > 0) pendingCapture.timer = later(() => completeCapture('timeout'), opts.photoTriggerTimeoutMs, true)
        ev('photo', { phase: 'armed', style, lights: snap.lights, beep: snap.beep, mods })
        return SUSPEND
      }
      capture(snap, 'command')
      return one('ack')
    }
    function capture(snap, source) {
      lastImage = { source, at: T.now() }
      ev('photo', { phase: 'captured', source, style: snap.style, lights: snap.lights, beep: snap.beep })
    }
    function completeCapture(outcome) {
      const pc = pendingCapture
      if (!pc) return
      pendingCapture = null
      cancel(pc.timer)
      if (outcome === 'captured') capture(pc.snap, 'trigger')
      else ev('photo', { phase: 'cancelled', reason: outcome })
      if (outcome === 'dropped') return
      for (const w of pc.waiters) {
        if (outcome !== 'captured') w.cmd.captureFailed = true
        if (w.kind === 'snap') {
          w.cmd.segments.push({ sep: w.it.sep, text: w.it.up, status: outcome === 'captured' ? 'ack' : 'nak' })
          runItems(w.cmd, w.index + 1)
        } else runItems(w.cmd, w.index)
      }
      if (inbuf.length && attached && !destroyed) parseInput(false) // what waited while the photo was armed
    }
    function imgShip(cmd, it, index, one) {
      const mods = parseMods(it.data, SHIP_MODS)
      if (!mods) { ev('photo', { phase: 'error', error: 'invalid IMGSHP modifier', command: it.up }); return one('nak') }
      if (pendingCapture) { pendingCapture.waiters.push({ cmd, index, kind: 'ship', it }); return SUSPEND }
      if (cmd.captureFailed) return one('nak')
      const img = renderImage(mods)
      if (img.error) { ev('photo', { phase: 'error', error: img.error, command: it.up }); return one('nak') }
      cmd.images.push(img)
      ev('photo', { phase: 'shipped', format: img.format, width: img.width, height: img.height, bytes: img.bytes.length, framing: opts.imageFraming, mods, source: lastImage.source })
      return one('ack')
    }
    function imgBox(it, one) {
      const mods = parseMods(it.data, BOX_MODS)
      if (!mods || mods.W == null || mods.H == null) return one('nak') // NAK unless width and height are given (PDF 247)
      lastImage = { source: 'imgbox', at: T.now() }
      ev('photo', { phase: 'captured', source: 'imgbox', mods })
      return one('ack')
    }
    function renderImage(mods) {
      const format = num(mods, 'F', 'IMGFMT')
      const protocol = num(mods, 'P', 'IMGXFR')
      if (protocol === 3 || protocol === 4) return { error: 'Hmodem protocol (' + protocol + 'P) is not simulated' }
      const step = num(mods, 'S', 'IMGSUB')
      const rot = num(mods, 'IR', 'IMGROT')
      if (format === 6) {
        const j = jpegVariant(step, rot) // the embedded JPEGs honour S and the 90-degree turns; other modifiers are ignored
        return { format: 'jpeg', bytes: j.bytes, width: j.width, height: j.height }
      }
      if (![1, 3, 4, 5, 8].includes(format)) return { error: 'file format ' + format + 'F is not simulated' }
      const px = pixels(mods, step, rot)
      if (format === 8) return { format: 'bmp', bytes: makeBmp(px, num(mods, 'D', 'IMGBPP') === 1 ? 1 : 8), width: px.w, height: px.h }
      if (format === 5) return { format: 'raw-grey', bytes: px.data, width: px.w, height: px.h }
      if (format === 4) return { format: 'raw-binary', bytes: pack1(px), width: px.w, height: px.h }
      return { format: 'tiff', bytes: makeTiff(px, format === 1 ? 1 : 8), width: px.w, height: px.h }
    }
    function pixels(mods, step, rot) {
      // crop in image-in-memory coordinates (R and B are exclusive edges, PDF 242-243), clamped to the 64 x 48 frame
      let x0 = num(mods, 'L', 'IMGWNL')
      let x1 = num(mods, 'R', 'IMGWNR')
      let y0 = num(mods, 'T', 'IMGWNT')
      let y1 = num(mods, 'B', 'IMGWNB')
      const margin = num(mods, 'M', 'IMGMAR')
      if (margin > 0) {
        x0 = Math.max(x0, margin)
        y0 = Math.max(y0, margin)
        x1 = Math.min(x1, W0 - margin - 1)
        y1 = Math.min(y1, H0 - margin - 1)
      }
      x0 = Math.min(Math.max(x0, 0), W0 - 1)
      y0 = Math.min(Math.max(y0, 0), H0 - 1)
      x1 = Math.min(Math.max(x1, x0 + 1), W0)
      y1 = Math.min(Math.max(y1, y0 + 1), H0)
      const w = Math.ceil((x1 - x0) / step)
      const h = Math.ceil((y1 - y0) / step)
      const data = new Uint8Array(w * h)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = basePixel(x0 + x * step, y0 + y * step)
      let px = rotate({ w, h, data }, rot)
      if (mods.IX || mods.IY) {
        const out = new Uint8Array(px.data.length)
        for (let y = 0; y < px.h; y++) {
          for (let x = 0; x < px.w; x++) {
            const sy = mods.IX ? px.h - 1 - y : y
            const sx = mods.IY ? px.w - 1 - x : x
            out[y * px.w + x] = px.data[sy * px.w + sx]
          }
        }
        px = { w: px.w, h: px.h, data: out }
      }
      if (num(mods, 'H', 'IMGHIS') === 1) {
        let lo = 255
        let hi = 0
        for (const v of px.data) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
        if (hi > lo) for (let i = 0; i < px.data.length; i++) px.data[i] = Math.round((px.data[i] - lo) * 255 / (hi - lo))
      }
      return px
    }

    // ---- scanning, beeps, trigger
    function isManual() { return /^PAPHH[FS]$/.test(settings.get('TRIGGER_MODE') || 'PAPHHF') }
    function presufFor(key, sym) {
      const entries = presufEntries(settings.get(key))
      return entries.has(sym.hex) ? entries.get(sym.hex) : entries.get('99') || ''
    }
    function renderPresuf(hex, sym) {
      let out = ''
      for (let i = 0; i + 1 < hex.length; i += 2) {
        const pair = hex.slice(i, i + 2)
        const next = hex.slice(i + 2, i + 4)
        if (pair === '5C' && next.length === 2) {
          const special = { 80: sym.id, 81: sym.aim, 88: opts.identity.serial, '5C': '\\' }[next]
          if (special != null) { out += special; i += 2; continue }
        }
        out += String.fromCharCode(parseInt(pair, 16))
      }
      return out
    }
    function soundDetail() {
      const s = (k) => settings.get(k)
      return {
        BEPBEP: s('BEPBEP'), BEPLVL: s('BEPLVL'), BEPFQ1: s('BEPFQ1'), BEPBIP: s('BEPBIP'), BEPRPT: s('BEPRPT'), BEPLED: s('BEPLED'),
        audible: s('BEPBEP') === '1' && s('BEPLVL') !== '0', volume: Number(s('BEPLVL')), pitch: Number(s('BEPFQ1')),
        short: s('BEPBIP') === '1', count: Number(s('BEPRPT')), light: s('BEPLED') === '1',
      }
    }
    function goodReadBeep() { ev('beep', Object.assign({ kind: 'good-read' }, soundDetail())) }
    function errorTone(reason) {
      const s = (k) => settings.get(k)
      ev('error-tone', { reason, BEPFQ2: s('BEPFQ2'), BEPERR: s('BEPERR'), pitch: Number(s('BEPFQ2')), count: Number(s('BEPERR')), volume: Number(s('BEPLVL')) })
    }
    function scan(input, so) {
      so = so || {}
      const symName = so.symbology || opts.defaultSymbology
      const sym = Object.assign({}, SYMBOLOGIES[symName] || SYMBOLOGIES.code128)
      if (so.aim) sym.aim = so.aim
      if (so.codeId) sym.id = so.codeId
      let data = typeof input === 'string' ? encodeText(input, so.encoding || opts.encoding) : toBytes(input).slice()
      const text = typeof input === 'string' ? input : latin1(data)
      const base = { text, symbology: symName }
      const refuse = (reason) => { ev('scan', Object.assign(base, { sent: false, reason })); return false }
      if (!attached || destroyed) return refuse('disconnected')
      if (settings.get(sym.enable) === '0') return refuse('symbology disabled (' + sym.enable + '0)')
      if (symName === 'qr' && settings.get('QRCWEB') === '1' && /(https?:\/\/|www\.)/i.test(text)) return refuse('QR code with a web link is prohibited (QRCWEB1)')
      const dfm = settings.get('DFM_EN')
      if (dfm === '2' || dfm === '4') {
        // "Data Format Required": data that matches no data format is not transmitted and gives an error tone
        // unless DFMDEC1 (PDF 163-164). The simulator has no data formats, so every code is a non-match.
        if (settings.get('DFMDEC') !== '1') errorTone('data-format')
        return refuse('no matching data format (DFM_EN' + dfm + ')')
      }
      if (settings.get('RMVFNC') === '1') data = data.filter((b) => b >= 0x20)
      const out = concatBytes(latin1Bytes(renderPresuf(presufFor('PREBK2', sym), sym)), data, latin1Bytes(renderPresuf(presufFor('SUFBK2', sym), sym)))
      emit(out, 'scan')
      if (opts.hostAck && settings.get('HSTACK') === '1') {
        // Host ACK: no beep until the host answers with an escape command, error tone after HSTATO seconds (PDF 92)
        cancel(hostAckTimer)
        hostAckTimer = later(() => { hostAckTimer = null; errorTone('host-ack-timeout') }, Number(settings.get('HSTATO') || 10) * 1000, true)
      } else goodReadBeep()
      ev('scan', Object.assign(base, { sent: true, bytes: out.length, output: latin1(out) }))
      stopTriggerSession()
      return true
    }
    function scanMenuCode(body, mo) {
      if (!attached || destroyed) return false
      const testMenu = settings.get('TSTMNU') === '1'
      runCommand(String(body), (mo && mo.storage) || '.', { prefix: false, silent: true })
      if (testMenu) {
        // Test Menu On: the content of a scanned programming code is also sent to the host (PDF 253)
        const suffix = renderPresuf(presufEntries(settings.get('SUFBK2')).get('99') || '', SYMBOLOGIES.code128)
        emit(latin1Bytes(String(body) + suffix), 'scan')
        ev('scan', { text: String(body), symbology: 'programming code', sent: true, testMenu: true })
      }
      return true
    }
    function onBel() {
      if (!opts.belBeep || settings.get('BELBEP') !== '1') return
      const d = soundDetail()
      ev('bel', { audible: d.volume > 0 && (d.BEPBEP === '1' || !!opts.belWithGoodReadOff), volume: d.volume, pitch: d.pitch, short: d.short })
    }
    function onEsc(code, group) {
      if (settings.get('HSTACK') !== '1') { ev('esc', { code, group, ignored: true }); return }
      cancel(hostAckTimer)
      hostAckTimer = null
      ev('esc', { code, group })
      if (code === '7') goodReadBeep()
      else if (code === '8') errorTone('host-ack')
      else if (code === 'a') ev('menu-sound', { ok: true, source: 'host-ack' })
      else if (code === 'b') ev('menu-sound', { ok: false, source: 'host-ack' })
      else if ('456'.includes(code)) ev('beep', Object.assign({ kind: 'host-ack', tone: { 4: 'low', 5: 'medium', 6: 'high' }[code] }, soundDetail()))
      else if ('123'.includes(code)) ev('led', { ms: { 1: 135, 2: 2000, 3: 5000 }[code] })
    }
    function triggerOn() {
      const manual = isManual()
      ev('trigger-on', { mode: settings.get('TRIGGER_MODE'), ignored: !manual })
      if (!manual) return // serial trigger needs Manual Trigger mode (PDF 260)
      stopTriggerSession()
      trig.active = true
      const timeout = Number(settings.get('TRGSTO'))
      if (timeout > 0) {
        trig.timeoutTimer = later(() => {
          trig.timeoutTimer = null
          stopTriggerSession()
          ev('trigger-timeout', { ms: timeout })
        }, timeout, true)
      }
      scheduleTriggerScan()
    }
    function triggerOff() {
      ev('trigger-off', { active: trig.active })
      stopTriggerSession()
    }
    function stopTriggerSession() {
      trig.active = false
      cancel(trig.scanTimer)
      cancel(trig.timeoutTimer)
      trig.scanTimer = null
      trig.timeoutTimer = null
    }
    function scheduleTriggerScan() {
      if (!trig.active || !triggerQueue.length || trig.scanTimer != null) return
      trig.scanTimer = later(() => {
        trig.scanTimer = null
        if (!trig.active || !triggerQueue.length) return
        const q = triggerQueue.shift()
        scan(q.text, q.opts)
      }, opts.triggerScanDelayMs)
    }
    function queueTriggerScan(text, so) {
      triggerQueue.push({ text, opts: so })
      scheduleTriggerScan()
      return triggerQueue.length
    }
    function pullTrigger() {
      if (!attached || destroyed) return false
      ev('trigger-pull', {})
      if (settings.get('BEPTRG') === '1') ev('trigger-click', {})
      if (pendingCapture) { completeCapture('captured'); return true }
      lastImage = { source: 'trigger', at: T.now() } // "An image is taken whenever the hardware trigger is pressed"
      if (triggerQueue.length) {
        const q = triggerQueue.shift()
        return scan(q.text, q.opts)
      }
      return false
    }

    // ---- lifecycle
    function clearRuntime() {
      outQueue.length = 0
      cancel(deliveryTimer)
      deliveryTimer = null
      lastDue = 0
      inbuf = []
      cancel(inputTimer)
      inputTimer = null
      stopTriggerSession()
      if (pendingCapture) completeCapture('dropped')
      cancel(hostAckTimer)
      hostAckTimer = null
      switching = false
    }
    function disconnect(dopts) {
      if (!attached) return sim
      const powerOff = !dopts || dopts.powerOff !== false
      clearRuntime()
      attached = false
      if (powerOff) poweredOff = true
      ev('disconnect', { reason: (dopts && dopts.reason) || 'unplugged', powerOff })
      if (hooks.detach) hooks.detach()
      return sim
    }
    function reconnect() {
      if (attached || destroyed) return sim
      attached = true
      if (poweredOff) {
        poweredOff = false
        fill(settings, saved) // the volatile ('!') table is lost with power
        lastImage = { source: 'power-up', at: T.now() }
        ev('power-up', { beep: settings.get('BEPPWR') === '1' })
      }
      if (settings.get('TRMUSB') !== '130' || saved.get('TRMUSB') !== '130') {
        // coming back as a serial port means someone scanned the "USB Serial" code (PDF 30) again
        settings.set('TRMUSB', '130')
        saved.set('TRMUSB', '130')
        ev('interface', { terminal: '130', name: TERMINALS['130'], via: 'reconnect' })
      }
      ev('connect', {})
      if (hooks.attach) hooks.attach()
      return sim
    }
    function powerCycle() {
      disconnect({ powerOff: true, reason: 'power-cycle' })
      return reconnect()
    }
    function reset() {
      clearRuntime()
      initState()
      events.length = 0
      txLog.length = 0
      rxLog.length = 0
      commands.length = 0
      triggerQueue.length = 0
      lastImage = { source: 'power-up', at: 0 }
      poweredOff = false
      if (opts.storage) {
        try { opts.storage.removeItem(opts.persistKey) } catch (err) { /* ignore */ }
      }
      persist()
      return sim
    }
    function destroy() {
      if (destroyed) return
      destroyed = true
      clearRuntime()
      for (const h of live) T.clear(h)
      live.clear()
      dataListeners.clear()
      eventListeners.clear()
      if (hooks.uninstall) hooks.uninstall()
    }

    // ---- test helpers
    function onData(fn) {
      dataListeners.add(fn)
      return () => dataListeners.delete(fn)
    }
    function on(type, fn) {
      const listener = typeof type === 'function' ? type : (e) => { if (e.type === type) fn(e) }
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    }
    function waitFor(what, wo) {
      const timeoutMs = (wo && wo.timeoutMs) || 3000
      const since = wo && wo.since != null ? wo.since : events.length
      const test = typeof what === 'function' ? what : (e) => e.type === what
      for (let i = since; i < events.length; i++) if (test(events[i])) return Promise.resolve(events[i])
      return new Promise((resolve, reject) => {
        let timer = null
        const off = on((e) => {
          if (!test(e)) return
          off()
          cancel(timer)
          resolve(e)
        })
        timer = later(() => { off(); reject(new Error('timeout waiting for ' + (typeof what === 'string' ? what : 'event'))) }, timeoutMs)
      })
    }
    function flush(timeoutMs) {
      const limit = T.now() + (timeoutMs || 10000)
      return new Promise((resolve, reject) => {
        const tick = () => {
          if (!outQueue.length && inputTimer == null && trig.scanTimer == null) return resolve()
          if (T.now() > limit) return reject(new Error('flush timeout'))
          later(tick, 1)
        }
        tick()
      })
    }
    function setOpt(key, value) {
      if (key === 'identity') opts.identity = Object.assign({}, SIM_DEFAULTS.identity, value || {})
      else opts[key] = value
      if (key === 'granted') granted = !!value
      if (key === 'suffix') {
        const cfg = presufFromText(value)
        settings.set('SUFBK2', cfg)
        saved.set('SUFBK2', cfg)
      }
      persist()
      return sim
    }
    function get(key, table) {
      const k = String(key).toUpperCase()
      return (table === 'saved' ? saved : table === 'default' || table === 'defaults' ? defaults : settings).get(k)
    }
    function state() {
      return {
        attached, poweredOff, granted, triggerMode: settings.get('TRIGGER_MODE'), interface: settings.get('TRMUSB'),
        prefix: settings.get('PREBK2'), suffix: settings.get('SUFBK2'), triggerActive: trig.active, triggerQueue: triggerQueue.length,
        photoPending: !!pendingCapture, lastImage: lastImage.source, customDefaults: !!customDefaults,
      }
    }

    const sim = {
      get opts() { return opts },
      settings, saved, defaults, events, txLog, rxLog, commands,
      get attached() { return attached },
      get granted() { return granted },
      set granted(v) { granted = !!v; persist() },
      scan, queueTriggerScan, pullTrigger, scanMenuCode, feed, onData, on, waitFor, flush,
      belCount: () => events.filter((e) => e.type === 'bel').length,
      lastCommands: (n) => commands.slice(-(n || 1)).map((c) => c.text),
      reset, disconnect, reconnect, powerCycle, setOpt, get, state, destroy,
      txText: () => txLog.map((e) => e.text).join(''),
      rxText: () => rxLog.map((e) => e.text).join(''),
      visible,
      note: (type, detail) => ev(type, detail),
      _hooks: hooks,
    }
    initState()
    restore()
    return sim
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Mock Web Serial API (navigator.serial + one SerialPort), modelled on Chrome's behaviour.
  function sleep(ms) { return new Promise((resolve) => globalThis.setTimeout(resolve, Math.max(0, ms || 0))) }
  function domError(message, name) {
    try { return new DOMException(message, name) } catch (err) {
      const e = new Error(message)
      e.name = name
      return e
    }
  }
  function fire(target, type, port) {
    const ev = new Event(type)
    try { Object.defineProperty(ev, 'target', { configurable: true, enumerable: true, get: () => port }) } catch (err) { /* ignore */ }
    try { target.dispatchEvent(ev) } catch (err) { reportError(err) }
    const handler = target['on' + type]
    if (typeof handler === 'function') {
      try { handler.call(target, ev) } catch (err) { reportError(err) }
    }
  }

  class MockSerialPort extends EventTarget {
    constructor(hub) {
      super()
      this._hub = hub
      this.onconnect = null
      this.ondisconnect = null
      this._state = 'closed'
      this._readable = null
      this._rc = null
      this._writable = null
      this._wc = null
      this._pending = []
      this._pendingBytes = 0
      this._bufferSize = 255
      this._signals = { dataTerminalReady: false, requestToSend: false, break: false }
      this.openOptions = null
      this.stats = { delivered: 0, dropped: 0 }
    }
    get connected() { return this._hub.sim.attached }
    getInfo() {
      const o = this._hub.sim.opts
      return { usbVendorId: o.usbVendorId, usbProductId: o.usbProductId }
    }
    get signals() { return Object.assign({}, this._signals) }
    get readable() {
      if (this._state !== 'opened') return null
      if (!this._readable) {
        const port = this
        const rs = new ReadableStream({
          type: 'bytes',
          start(c) { port._rc = c },
          cancel() {
            if (port._readable === rs) { port._readable = null; port._rc = null }
          },
        })
        this._readable = rs
        const pending = this._pending
        this._pending = []
        this._pendingBytes = 0
        for (const p of pending) this._rc.enqueue(p)
      }
      return this._readable
    }
    get writable() {
      if (this._state !== 'opened') return null
      if (!this._writable) {
        const port = this
        const ws = new WritableStream({
          start(c) { port._wc = c },
          write(chunk) {
            let bytes
            if (chunk instanceof ArrayBuffer) bytes = new Uint8Array(chunk.slice(0))
            else if (ArrayBuffer.isView(chunk)) bytes = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength))
            else throw new TypeError("Failed to execute 'write' on 'UnderlyingSinkBase': The provided value is not of type '(ArrayBuffer or ArrayBufferView)'.")
            port._hub.sim.feed(bytes)
          },
          close() { if (port._writable === ws) { port._writable = null; port._wc = null } },
          abort() { if (port._writable === ws) { port._writable = null; port._wc = null } },
        })
        this._writable = ws
      }
      return this._writable
    }
    async open(options) {
      const sim = this._hub.sim
      if (!options || options.baudRate === undefined) {
        throw new TypeError("Failed to execute 'open' on 'SerialPort': Failed to read the 'baudRate' property from 'SerialOptions': Required member is undefined.")
      }
      // argument checks and messages as in Chromium's serial_port.cc
      const bad = (msg) => new TypeError("Failed to execute 'open' on 'SerialPort': " + msg)
      if (this._state === 'opening') throw domError('A call to open() is already in progress.', 'InvalidStateError')
      if (this._state !== 'closed') throw domError('The port is already open.', 'InvalidStateError')
      const baudRate = Number(options.baudRate)
      if (!(baudRate > 0)) throw bad('Requested baud rate must be greater than zero.')
      const dataBits = options.dataBits === undefined ? 8 : Number(options.dataBits)
      if (dataBits !== 7 && dataBits !== 8) throw bad('Requested number of data bits must be 7 or 8.')
      const stopBits = options.stopBits === undefined ? 1 : Number(options.stopBits)
      if (stopBits !== 1 && stopBits !== 2) throw bad('Requested number of stop bits must be 1 or 2.')
      const bufferSize = options.bufferSize === undefined ? 255 : Number(options.bufferSize)
      if (!(bufferSize > 0)) throw bad('Requested buffer size (' + bufferSize + ' bytes) must be greater than zero.')
      if (bufferSize > 16 * 1024 * 1024) throw bad('Requested buffer size (' + bufferSize + ' bytes) is greater than the maximum allowed (16777216 bytes).')
      quotaCheck(sim.opts, bufferSize)
      if (sim.opts.openError) throw domError('Failed to open serial port.', String(sim.opts.openError))
      const parity = options.parity === undefined ? 'none' : String(options.parity)
      if (!['none', 'even', 'odd'].includes(parity)) throw bad("The provided value '" + parity + "' is not a valid enum value of type ParityType.")
      const flowControl = options.flowControl === undefined ? 'none' : String(options.flowControl)
      if (!['none', 'hardware'].includes(flowControl)) throw bad("The provided value '" + flowControl + "' is not a valid enum value of type FlowControlType.")
      if (!sim.attached) throw domError('Failed to open serial port.', 'NetworkError')
      this._state = 'opening'
      await sleep(Math.min(20, sim.opts.latencyMs))
      if (!sim.attached) {
        this._state = 'closed'
        throw domError('Failed to open serial port.', 'NetworkError')
      }
      this._state = 'opened'
      this._bufferSize = Math.floor(bufferSize)
      this._signals = Object.assign({ dataTerminalReady: false, requestToSend: false, break: false }, sim.opts.signalsAfterOpen || {})
      this.openOptions = { baudRate, dataBits, stopBits, parity, bufferSize: this._bufferSize, flowControl }
      sim.note('port-open', Object.assign({}, this.openOptions))
    }
    async close() {
      if (this._state === 'closing') throw domError('A call to close() is already in progress.', 'InvalidStateError')
      if (this._state !== 'opened') throw domError('The port is already closed.', 'InvalidStateError')
      const r = this._readable
      const w = this._writable
      if ((r && r.locked) || (w && w.locked)) throw new TypeError("Failed to execute 'close' on 'SerialPort': Cannot cancel a locked stream")
      this._state = 'closing'
      await Promise.allSettled([r ? r.cancel() : null, w ? w.abort(domError('The port is closed.', 'InvalidStateError')) : null])
      if (this._state !== 'closing') return // unplugged meanwhile
      this._closed()
      this._hub.sim.note('port-close', {})
    }
    async forget() {
      if (this._state === 'opened') {
        try { await this.close() } catch (err) {
          this._fail(domError('The port was forgotten.', 'NetworkError'))
          this._closed()
        }
      }
      this._hub.sim.granted = false
      this._hub.sim.note('port-forget', {})
    }
    async setSignals(signals) {
      if (this._state !== 'opened') throw domError('The port is closed.', 'InvalidStateError')
      const s = signals || {}
      if (s.dataTerminalReady === undefined && s.requestToSend === undefined && s.break === undefined) {
        throw new TypeError("Failed to execute 'setSignals' on 'SerialPort': Signals dictionary is empty.")
      }
      for (const k of ['dataTerminalReady', 'requestToSend', 'break']) if (s[k] !== undefined) this._signals[k] = !!s[k]
      this._hub.sim.note('signals', this.signals)
    }
    async getSignals() {
      if (this._state !== 'opened') throw domError('The port is closed.', 'InvalidStateError')
      return Object.assign({ dataCarrierDetect: false, clearToSend: false, ringIndicator: false, dataSetReady: false }, this._hub.sim.opts.inputSignals || {})
    }
    _deliver(chunk) {
      const o = this._hub.sim.opts
      if (this._state !== 'opened' || (o.requireDtr && !this._signals.dataTerminalReady)) { this.stats.dropped += chunk.length; return }
      // like Chrome, one read returns at most bufferSize bytes
      for (let off = 0; off < chunk.length; off += this._bufferSize) {
        const part = chunk.slice(off, off + this._bufferSize)
        if (this._rc) {
          try { this._rc.enqueue(part); this.stats.delivered += part.length } catch (err) { this.stats.dropped += part.length }
        } else if (this._pendingBytes < 1 << 20) {
          this._pending.push(part)
          this._pendingBytes += part.length
        } else this.stats.dropped += part.length
      }
    }
    _fail(err) {
      if (this._rc) { try { this._rc.error(err) } catch (e) { /* already closed */ } }
      if (this._wc) { try { this._wc.error(err) } catch (e) { /* already closed */ } }
    }
    _closed() {
      this._state = 'closed'
      this._readable = null
      this._writable = null
      this._rc = null
      this._wc = null
      this._pending = []
      this._pendingBytes = 0
    }
    _lose() {
      // USB unplug: pending reads reject with NetworkError, and the port counts as closed (it can be opened again
      // once the device is back; close() now rejects with InvalidStateError)
      this._fail(domError('The device has been lost.', 'NetworkError'))
      this._closed()
    }
  }

  // opts.maxBufferSize: the browser cannot allocate buffers this large (Chrome: QuotaExceededError)
  function quotaCheck(o, bufferSize) {
    if (o.maxBufferSize > 0 && bufferSize > o.maxBufferSize) throw domError('Failed to allocate the serial port buffers.', 'QuotaExceededError')
  }

  // Another serial device (opts.extraPorts): silent, swallows writes. Enough of SerialPort for an app that
  // opens the wrong port: open/close, streams, signals, forget().
  class MockForeignPort extends EventTarget {
    constructor(hub, index, info) {
      super()
      this._hub = hub
      this._index = index
      this._info = { usbVendorId: info.usbVendorId, usbProductId: info.usbProductId }
      this.granted = info.granted !== false
      this.onconnect = null
      this.ondisconnect = null
      this._state = 'closed'
      this._readable = null
      this._writable = null
      this.openOptions = null
      this.received = 0
    }
    get index() { return this._index }
    get connected() { return true }
    getInfo() { return Object.assign({}, this._info) }
    get readable() {
      if (this._state !== 'opened') return null
      if (!this._readable) {
        const port = this
        const rs = new ReadableStream({ cancel() { if (port._readable === rs) port._readable = null } })
        this._readable = rs
      }
      return this._readable
    }
    get writable() {
      if (this._state !== 'opened') return null
      if (!this._writable) {
        const port = this
        const ws = new WritableStream({
          write(chunk) { port.received += (chunk && (chunk.byteLength || chunk.length)) || 0 },
          close() { if (port._writable === ws) port._writable = null },
          abort() { if (port._writable === ws) port._writable = null },
        })
        this._writable = ws
      }
      return this._writable
    }
    async open(options) {
      if (!options || options.baudRate === undefined) {
        throw new TypeError("Failed to execute 'open' on 'SerialPort': Failed to read the 'baudRate' property from 'SerialOptions': Required member is undefined.")
      }
      if (this._state !== 'closed') throw domError('The port is already open.', 'InvalidStateError')
      quotaCheck(this._hub.sim.opts, options.bufferSize === undefined ? 255 : Number(options.bufferSize))
      this._state = 'opened'
      this.openOptions = Object.assign({}, options)
      this._hub.sim.note('foreign-open', { index: this._index, options: Object.assign({}, options) })
    }
    async close() {
      if (this._state !== 'opened') throw domError('The port is already closed.', 'InvalidStateError')
      const r = this._readable
      const w = this._writable
      if ((r && r.locked) || (w && w.locked)) throw new TypeError("Failed to execute 'close' on 'SerialPort': Cannot cancel a locked stream")
      await Promise.allSettled([r ? r.cancel() : null, w ? w.abort() : null])
      this._state = 'closed'
      this._readable = null
      this._writable = null
      this._hub.sim.note('foreign-close', { index: this._index })
    }
    async forget() {
      if (this._state === 'opened') {
        try { await this.close() } catch (err) { this._state = 'closed' }
      }
      this.granted = false
      this._hub.savePorts()
      this._hub.sim.note('foreign-forget', { index: this._index })
    }
    async setSignals() {
      if (this._state !== 'opened') throw domError('The port is closed.', 'InvalidStateError')
    }
    async getSignals() {
      if (this._state !== 'opened') throw domError('The port is closed.', 'InvalidStateError')
      return { dataCarrierDetect: false, clearToSend: false, ringIndicator: false, dataSetReady: false }
    }
  }

  class MockSerial extends EventTarget {
    constructor(hub) {
      super()
      this._hub = hub
      this.onconnect = null
      this.ondisconnect = null
    }
    async getPorts() {
      const sim = this._hub.sim
      const others = this._hub.foreign.filter((f) => f.granted)
      return others.concat(sim.granted && sim.attached ? [this._hub.port] : [])
    }
    async requestPort(options) {
      const sim = this._hub.sim
      const o = sim.opts
      const ua = typeof navigator !== 'undefined' ? navigator.userActivation : null
      if (o.requireUserGesture && ua && !ua.isActive) {
        sim.note('port-request', { result: 'no-user-gesture' })
        throw domError('Must be handling a user gesture to show a permission request.', 'SecurityError')
      }
      const filters = (options && options.filters) || []
      for (const f of filters) {
        const prefix = "Failed to execute 'requestPort' on 'Serial': "
        if (!f || (f.usbVendorId === undefined && f.usbProductId === undefined && f.bluetoothServiceClassId === undefined)) throw new TypeError(prefix + 'A filter must provide a property to filter by.')
        if (f.usbProductId !== undefined && f.usbVendorId === undefined) throw new TypeError(prefix + 'A filter containing a usbProductId must also specify a usbVendorId.')
      }
      const matches = (info) => !filters.length || filters.some((f) => f && f.bluetoothServiceClassId === undefined &&
        (f.usbVendorId === undefined || f.usbVendorId === info.usbVendorId) && (f.usbProductId === undefined || f.usbProductId === info.usbProductId))
      const scanner = sim.attached && matches({ usbVendorId: o.usbVendorId, usbProductId: o.usbProductId })
      const listed = this._hub.foreign.filter((f) => matches(f.getInfo()))
      // the user's pick: the scanner, or another device by its index (a pick that is not listed = cancel)
      let picked = null
      if (!o.requestPortCancel) {
        if (typeof o.pickPort === 'number') picked = listed.find((f) => f.index === o.pickPort) || null
        else if (scanner) picked = this._hub.port
      }
      const detail = { filters: JSON.parse(JSON.stringify(filters)), listed: listed.map((f) => f.index), scanner }
      if (!picked) {
        sim.note('port-request', Object.assign({ result: 'none' }, detail))
        throw domError('No port selected by the user.', 'NotFoundError')
      }
      if (picked === this._hub.port) sim.granted = true
      else {
        picked.granted = true
        this._hub.savePorts()
      }
      sim.note('port-request', Object.assign({ result: 'granted', picked: picked === this._hub.port ? 'scanner' : picked.index }, detail))
      return picked
    }
  }

  let installed = null
  function installMockSerial(userOpts) {
    const o = Object.assign({}, userOpts || {})
    const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined'
    if (o.requireUserGesture === undefined) o.requireUserGesture = inBrowser
    if (o.storage === undefined) {
      o.storage = null
      if (inBrowser && o.persist !== false) {
        try { o.storage = window.sessionStorage } catch (err) { o.storage = null }
      }
    }
    if (installed) installed.destroy()
    const sim = createScanner(o)
    const hub = { sim, port: null, serial: null, foreign: [], savePorts: () => {} }
    hub.port = new MockSerialPort(hub)
    hub.serial = new MockSerial(hub)
    // other serial devices; their permission survives reloads like the scanner's (o.storage)
    const portsKey = (o.persistKey || 'qims.honeywellSim') + '.ports'
    let savedGrants = null
    try { savedGrants = o.storage ? JSON.parse(o.storage.getItem(portsKey) || 'null') : null } catch (err) { savedGrants = null }
    hub.foreign = (Array.isArray(o.extraPorts) ? o.extraPorts : []).map((info, i) => {
      const f = new MockForeignPort(hub, i, info || {})
      if (Array.isArray(savedGrants) && typeof savedGrants[i] === 'boolean') f.granted = savedGrants[i]
      return f
    })
    hub.savePorts = () => {
      try { if (o.storage) o.storage.setItem(portsKey, JSON.stringify(hub.foreign.map((f) => f.granted))) } catch (err) { /* ignore */ }
    }
    sim.onData((chunk) => hub.port._deliver(chunk))
    sim._hooks.detach = () => {
      const port = hub.port
      port._lose()
      fire(port, 'disconnect', port)
      fire(hub.serial, 'disconnect', port)
    }
    sim._hooks.attach = () => {
      if (sim.opts.newPortOnReconnect) hub.port = new MockSerialPort(hub)
      const port = hub.port
      fire(port, 'connect', port)
      fire(hub.serial, 'connect', port)
    }
    const restorers = []
    const define = (obj, prop) => {
      const old = Object.getOwnPropertyDescriptor(obj, prop)
      try {
        Object.defineProperty(obj, prop, { configurable: true, enumerable: true, get: () => hub.serial })
        restorers.push(() => { if (old) Object.defineProperty(obj, prop, old); else delete obj[prop] })
      } catch (err) { /* non-configurable: leave it */ }
    }
    if (inBrowser && typeof Navigator !== 'undefined' && Navigator.prototype) define(Navigator.prototype, 'serial')
    const nav = o.navigatorObject || (typeof navigator !== 'undefined' ? navigator : null)
    if (nav) define(nav, 'serial')
    const hadGlobal = Object.prototype.hasOwnProperty.call(globalThis, '__qimsSim')
    const oldGlobal = globalThis.__qimsSim
    globalThis.__qimsSim = sim
    Object.defineProperty(sim, 'port', { configurable: true, enumerable: true, get: () => hub.port })
    sim.serial = hub.serial
    sim.foreignPorts = hub.foreign
    sim.addForeignPort = (info) => {
      const f = new MockForeignPort(hub, hub.foreign.length, info || {})
      hub.foreign.push(f)
      hub.savePorts()
      return f
    }
    sim.removeForeignPorts = () => {
      hub.foreign.splice(0, hub.foreign.length)
      hub.savePorts()
    }
    sim.plugInForeign = (index) => {
      const f = hub.foreign[index]
      if (!f) return false
      fire(f, 'connect', f)
      if (f.granted) fire(hub.serial, 'connect', f) // the browser tells the page only about ports it may use
      return true
    }
    sim._hooks.uninstall = () => {
      while (restorers.length) restorers.pop()()
      if (globalThis.__qimsSim === sim) {
        if (hadGlobal && oldGlobal !== sim) globalThis.__qimsSim = oldGlobal
        else delete globalThis.__qimsSim
      }
      if (installed === sim) installed = null
    }
    sim.uninstall = () => sim.destroy()
    installed = sim
    return sim
  }

  globalThis.QimsHoneywellSim = {
    version: 1,
    createScanner,
    installMockSerial,
    keys: () => ENTRIES.map((e) => ({ key: e.key, default: e.def, range: e.range, flags: e.flags.slice() })),
    symbologies: Object.keys(SYMBOLOGIES),
    visible,
  }
})()
